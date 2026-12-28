use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_parent::parent_kernels;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::isolation_admission::{CompartmentWriteScope, classifications_for_write_in_tx};
use crate::isolation_authorization::require_principal_in_tx;
use crate::isolation_scope::resolve_scope_in_tx;
use crate::read_scope::{ScopeColumns, ScopeKind, scope_kind_sql};
use crate::{Error, Params, Result, Rows, Value};

mod board;

parent_kernels! {
    "job.applyDocumentChunk", apply_document_chunk_in_tx, ApplyDocumentChunkPayload, MemoryRevision, "job.applyDocumentChunk";
    "job.purgeDocument", purge_document_in_tx, DocumentDeletion, DomainProgress, "purge_document";
    "job.cancelBoardProjection", cancel_board_projection_in_tx, BoardProjectionDeletion, ChangedRows, "cancel_board_projection", board::cancel;
}

fn invalid(message: &str) -> Error {
    Error::Invalid(message.into())
}

fn text(row: &Rows, key: &str) -> Option<String> {
    row.first(key).and_then(Value::as_str).map(str::to_owned)
}

fn count(row: &Rows, key: &str) -> Result<u32> {
    row.first(key)
        .and_then(Value::as_i64)
        .and_then(|value| u32::try_from(value).ok())
        .ok_or_else(|| invalid("Invalid persisted job counter"))
}

fn document_status(status: Option<&str>) -> Result<DocumentStatus> {
    match status {
        Some("queued") => Ok(DocumentStatus::Queued),
        Some("fetching") => Ok(DocumentStatus::Fetching),
        Some("extracting") => Ok(DocumentStatus::Extracting),
        Some("chunking" | "embedding" | "indexing") => Ok(DocumentStatus::Indexing),
        Some("done" | "completed") => Ok(DocumentStatus::Done),
        Some("failed") => Ok(DocumentStatus::Failed),
        Some("deleted") => Ok(DocumentStatus::Deleted),
        _ => Err(invalid("Invalid stored document status")),
    }
}

fn admission_labels(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &DocumentAdmissionInput,
) -> Result<Vec<String>> {
    let scope = permit.scope()?;
    let auth = permit.principal().ok_or(Error::AuthorityChanged)?;
    let read = require_principal_in_tx(tx, &input.scope.principal, Some(permit.now()))?;
    if input.write_scope.agent_id != scope.agent_id
        || input.write_scope.session_key != scope.session_key
        || input.write_scope.source_id != input.connector_id.as_deref().unwrap_or(&input.id)
        || input.author.user_id.as_deref() != auth.user_id()
        || input.author.credential != auth.credential()
        || read.kind() != auth.kind()
        || read.user_id() != auth.user_id()
        || read.credential() != auth.credential()
    {
        return Err(Error::AuthorityChanged);
    }
    classifications_for_write_in_tx(
        tx,
        &CompartmentWriteScope {
            agent_id: &scope.agent_id,
            session_key: scope.session_key.as_deref(),
            source_id: Some(&input.write_scope.source_id),
            parent_compartment: scope.compartment_id,
            principal_user_id: auth.audience_user(),
            ..CompartmentWriteScope::default()
        },
    )
}

fn authorize_admit(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &AdmitDocumentJobPayload,
) -> Result<()> {
    let input = &payload.input;
    let source_valid = match &input.source {
        DocumentSource::Url { url, .. } => !url.is_empty() && url.len() <= 8192,
        DocumentSource::Text { content, .. } => content.len() <= 8_000_000,
    };
    if input.id.trim().is_empty()
        || input.id.len() > 4096
        || !source_valid
        || input.attempt_cap.is_none_or(|cap| !(1..=25).contains(&cap))
    {
        return Err(invalid("Invalid document admission or attempt cap"));
    }
    admission_labels(tx, permit, input)?;
    Ok(())
}

fn admit(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &AdmitDocumentJobPayload,
) -> Result<DocumentAdmission> {
    let input = &payload.input;
    let scope = permit.scope()?;
    let labels = admission_labels(tx, permit, input)?;
    let compartment = tx.compartment_for(&labels, permit.now())?;
    let (kind, url, content) = match &input.source {
        DocumentSource::Url { url, .. } => ("url", Some(url.as_str()), None),
        DocumentSource::Text { content, .. } => ("text", None, Some(content.as_str())),
    };
    let mut result = DocumentAdmission {
        id: input.id.clone(),
        status: DocumentStatus::Queued,
        deduplicated: false,
        job_id: None,
    };
    if let Some(url) = url {
        let mut reader = input.scope.clone();
        reader.now = permit.now().into();
        let reader = resolve_scope_in_tx(
            tx,
            permit.principal().ok_or(Error::AuthorityChanged)?,
            &reader,
        )?;
        let access = scope_kind_sql(
            "d",
            &reader,
            ScopeKind::Evidence,
            &ScopeColumns {
                memory: Some(None),
                session: Some(None),
                source: Some(Some("id")),
                ..ScopeColumns::default()
            },
        )?;
        let mut params = vec![
            url.into(),
            scope.agent_id.as_str().into(),
            scope.project.as_deref().into(),
            compartment.into(),
        ];
        params.extend(access.params);
        let rows=tx.query(&format!("SELECT d.id,d.status FROM documents d WHERE d.source_url=? AND d.status NOT IN ('failed','deleted') AND d.agent_id=? AND d.project IS ? AND d.compartment_id IS ?{} ORDER BY d.id LIMIT 1",access.sql),Params::Positional(&params))?;
        if let Some(id) = text(&rows, "id") {
            result.id = id;
            result.status = document_status(rows.first("status").and_then(Value::as_str))?;
            result.deduplicated = true;
        }
    }
    if !result.deduplicated {
        tx.execute(
            "INSERT INTO documents(id,source_url,source_type,content_type,title,raw_content,status,connector_id,chunk_count,memory_count,metadata_json,agent_id,project,created_at,updated_at,author_user_id,compartment_id)
             VALUES(?,?,?,?,?,?,'queued',?,0,0,?,?,?,?,?,?,?)",
            Params::Positional(&[input.id.as_str().into(),url.into(),kind.into(),input.content_type.as_deref().into(),input.title.as_deref().into(),content.into(),input.connector_id.as_deref().into(),input.metadata_json.as_deref().into(),scope.agent_id.as_str().into(),scope.project.as_deref().into(),permit.now().into(),permit.now().into(),input.author.user_id.as_deref().into(),compartment.into()]),
        )?;
        tx.execute(
            "INSERT INTO audit_events(id,at,actor_user_id,actor_credential,action,target_kind,target_id,agent_id,outcome) VALUES(?,?,?,?,'document.created','document',?,?,'ok')",
            Params::Positional(&[format!("document.created:{}",input.id).into(),permit.now().into(),input.author.user_id.as_deref().into(),input.author.credential.as_str().into(),input.id.as_str().into(),scope.agent_id.as_str().into()]),
        )?;
    }
    if !matches!(result.status, DocumentStatus::Done) {
        let job_id = format!("document:{}", input.id);
        let rows = tx.query(
            "INSERT INTO memory_jobs(id,document_id,job_type,status,attempts,max_attempts,created_at,updated_at)
             SELECT ?,?,'document_ingest','pending',0,?,?,? WHERE NOT EXISTS
             (SELECT 1 FROM memory_jobs WHERE document_id=? AND job_type='document_ingest' AND status IN ('pending','leased')) RETURNING id",
            Params::Positional(&[job_id.as_str().into(),result.id.as_str().into(),i64::from(input.attempt_cap.ok_or_else(|| invalid("Missing attempt cap"))?).into(),permit.now().into(),permit.now().into(),result.id.as_str().into()]),
        )?;
        result.job_id = text(&rows, "id");
    }
    Ok(result)
}

fn check_lease(lease: &LeaseInput, now: &str) -> Result<()> {
    let time = |value: &str| {
        chrono::DateTime::parse_from_rfc3339(value).map_err(|_| invalid("Invalid job lease time"))
    };
    let duration = time(&lease.expires_at)? - time(now)?;
    if lease.token.trim().is_empty()
        || lease.token.len() > 4096
        || duration.num_milliseconds() <= 0
        || duration > chrono::Duration::minutes(30)
    {
        return Err(invalid("Invalid job lease"));
    }
    Ok(())
}

fn authorize_document_lease(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &LeaseDocumentJobPayload,
) -> Result<()> {
    check_lease(&payload.lease, permit.now())
}

fn load_document(tx: &mut Tx<'_>, id: &str) -> Result<Option<DocumentLease>> {
    let row = tx.query(
        "SELECT j.id,j.attempts,j.max_attempts,j.created_at,j.payload,j.lease_token,j.lease_generation,
         d.id AS document_id,d.source_type,d.source_url,d.raw_content,d.title,d.connector_id,d.content_type,d.metadata_json,d.status,d.error,d.agent_id,d.project,d.compartment_id,d.author_user_id
         FROM memory_jobs j JOIN documents d ON d.id=j.document_id WHERE j.id=? AND j.job_type='document_ingest' AND j.status='leased'",
        Params::Positional(&[id.into()]),
    )?;
    if row.is_empty() {
        return Ok(None);
    }
    let id_field = |key| text(&row, key).ok_or(Error::AuthorityChanged);
    let target_id = id_field("document_id")?;
    let source = match row.first("source_type").and_then(Value::as_str) {
        Some("url") => DocumentSource::Url {
            url: id_field("source_url")?,
            content: (),
        },
        Some("text") => DocumentSource::Text {
            url: (),
            content: text(&row, "raw_content").unwrap_or_default(),
        },
        _ => return Err(invalid("Invalid stored document source")),
    };
    Ok(Some(DocumentLease {
        lease: LeaseWitness {
            job_id: id.into(),
            lease_token: id_field("lease_token")?,
            target_id: target_id.clone(),
            generation: row
                .first("lease_generation")
                .and_then(Value::as_i64)
                .and_then(|n| u64::try_from(n).ok())
                .ok_or(Error::AuthorityChanged)?,
        },
        scope: DomainScope {
            agent_id: id_field("agent_id")?,
            project: text(&row, "project"),
            compartment_id: row.first("compartment_id").and_then(Value::as_i64),
            session_key: None,
        },
        document: DocumentInput {
            id: target_id,
            source,
            title: text(&row, "title"),
            connector_id: text(&row, "connector_id"),
            content_type: text(&row, "content_type"),
            metadata_json: text(&row, "metadata_json"),
        },
        attempts: count(&row, "attempts")?,
        attempt_cap: count(&row, "max_attempts")?,
        created_at: text(&row, "created_at"),
        payload: text(&row, "payload"),
        status: Some(document_status(
            row.first("status").and_then(Value::as_str),
        )?),
        error: text(&row, "error"),
        author_user_id: text(&row, "author_user_id"),
    }))
}

fn document_witness(permit: &Permit) -> Result<&LeaseWitness> {
    match permit.continuation() {
        Some(DomainContinuation::Document { lease }) => Ok(lease),
        _ => Err(Error::AuthorityChanged),
    }
}

fn rehydrate_document(tx: &mut Tx<'_>, permit: &Permit) -> Result<Option<DocumentLease>> {
    load_document(tx, &document_witness(permit)?.job_id)
}

fn lease_document(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &LeaseDocumentJobPayload,
) -> Result<Option<DocumentLease>> {
    let (workspace, scope) = match permit.target() {
        DomainTarget::Workspace => (true, None),
        DomainTarget::Agent { scope } => (false, Some(scope)),
    };
    let rows = tx.query(
        "UPDATE memory_jobs SET status='leased',leased_at=?1,updated_at=?1,lease_token=?2,
         lease_expires_at=?3,lease_generation=lease_generation+1,settled_request_id=NULL
         WHERE id=(SELECT j.id FROM memory_jobs j JOIN documents d ON d.id=j.document_id
         WHERE j.job_type='document_ingest' AND j.status='pending' AND j.attempts<j.max_attempts
         AND d.status NOT IN ('done','completed','deleted') AND length(trim(d.agent_id))>0
         AND NOT EXISTS(SELECT 1 FROM agents WHERE id=d.agent_id AND archived_at IS NOT NULL)
         AND NOT EXISTS(SELECT 1 FROM agent_purge_progress WHERE agent_id=d.agent_id)
         AND (?4 OR (d.agent_id=?5 AND d.project IS ?6 AND d.compartment_id IS ?7 AND ?8 IS NULL))
         ORDER BY j.created_at, j.id LIMIT 1) RETURNING id",
        Params::Positional(&[
            permit.now().into(),
            payload.lease.token.as_str().into(),
            payload.lease.expires_at.as_str().into(),
            i64::from(workspace).into(),
            scope.map(|s| s.agent_id.as_str()).into(),
            scope.and_then(|s| s.project.as_deref()).into(),
            scope.and_then(|s| s.compartment_id).into(),
            scope.and_then(|s| s.session_key.as_deref()).into(),
        ]),
    )?;
    let Some(id) = text(&rows, "id") else {
        if workspace {
            tx.execute(
                "UPDATE memory_jobs SET status='dead',attempts=attempts+1,error='missing document',failed_at=?1,updated_at=?1,
                 leased_at=NULL,lease_token=NULL,lease_expires_at=NULL,settled_request_id=NULL
                 WHERE id=(SELECT j.id FROM memory_jobs j WHERE j.job_type='document_ingest' AND j.status='pending'
                   AND NOT EXISTS(SELECT 1 FROM documents d WHERE d.id=j.document_id)
                   ORDER BY j.created_at,j.id LIMIT 1)",
                Params::Positional(&[permit.now().into()]),
            )?;
        }
        return Ok(None);
    };
    tx.execute(
        "UPDATE memory_jobs SET attempts=attempts+1 WHERE id=?",
        Params::Positional(&[id.as_str().into()]),
    )?;
    load_document(tx, &id)
}

fn authorize_advance_document(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &AdvanceDocumentJobPayload,
) -> Result<()> {
    document_witness(permit)?;
    if let DocumentStage::Indexing {
        raw_content,
        content_hash,
        chunk_count,
        ..
    } = &payload.stage
    {
        if raw_content.is_empty()
            || raw_content.len() > 8_000_000
            || *chunk_count == 0
            || *chunk_count > 20_000
        {
            return Err(invalid("Invalid document index input"));
        }
        let actual = crate::normalization::normalize_and_hash_content(raw_content.clone());
        if &actual.content_hash != content_hash {
            return Err(invalid("Document index content hash mismatch"));
        }
    }
    Ok(())
}

fn advance_document(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &AdvanceDocumentJobPayload,
) -> Result<ChangedRows> {
    let lease = document_witness(permit)?;
    let now = permit.now();
    let id = lease.target_id.as_str();
    let rows=match &payload.stage {
        DocumentStage::Fetching {} | DocumentStage::Extracting {} => {
            let status=if matches!(payload.stage,DocumentStage::Fetching {}) {"fetching"}else{"extracting"};
            tx.query("UPDATE documents SET status=?,updated_at=? WHERE id=? RETURNING id",Params::Positional(&[status.into(),now.into(),id.into()]))?
        }
        DocumentStage::Indexing { raw_content,content_hash,chunk_count,fetched_title }=>tx.query(
            "UPDATE documents SET status='indexing',raw_content=?,content_hash=?,chunk_count=?,title=COALESCE(NULLIF(title,'') , NULLIF(?,''),title),updated_at=? WHERE id=? RETURNING id",
            Params::Positional(&[raw_content.as_str().into(),content_hash.as_str().into(),i64::from(*chunk_count).into(),fetched_title.as_deref().into(),now.into(),id.into()]),
        )?,
    };
    Ok(ChangedRows {
        changed: u32::from(!rows.is_empty()),
    })
}

fn authorize_settle_document(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &SettleDocumentJobPayload,
) -> Result<()> {
    document_witness(permit)?;
    if let DocumentOutcome::Failed { reason, .. } = &payload.outcome
        && (reason.trim().is_empty() || reason.len() > 4096)
    {
        return Err(invalid("Invalid document failure reason"));
    }
    Ok(())
}

fn settle_document(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &SettleDocumentJobPayload,
) -> Result<JobSettlement> {
    let lease = document_witness(permit)?;
    let now = permit.now();
    let (status, reason) = match &payload.outcome {
        DocumentOutcome::Completed { chunk_count, .. } => {
            tx.execute(
                "UPDATE documents SET status='done',chunk_count=?,memory_count=(SELECT count(*) FROM document_memories WHERE document_id=?),completed_at=?,updated_at=?,error=NULL WHERE id=?",
                Params::Positional(&[i64::from(*chunk_count).into(),lease.target_id.as_str().into(),now.into(),now.into(),lease.target_id.as_str().into()]),
            )?;
            tx.execute(
                "UPDATE memory_jobs SET status='completed',completed_at=?1,updated_at=?1,leased_at=NULL,lease_token=NULL,lease_expires_at=NULL,error=NULL WHERE id=?2",
                Params::Positional(&[now.into(),lease.job_id.as_str().into()]),
            )?;
            (DomainJobStatus::Completed, None)
        }
        DocumentOutcome::Failed { reason, permanent } => {
            let row = tx.query(
                "UPDATE memory_jobs SET status=CASE WHEN ?1 OR attempts>=max_attempts THEN 'dead' ELSE 'pending' END,
                 error=?2,failed_at=?3,updated_at=?3,leased_at=NULL,lease_token=NULL,lease_expires_at=NULL WHERE id=?4 RETURNING status",
                Params::Positional(&[i64::from(*permanent).into(),reason.as_str().into(),now.into(),lease.job_id.as_str().into()]),
            )?;
            tx.execute(
                "UPDATE documents SET status='failed',error=?,updated_at=? WHERE id=?",
                Params::Positional(&[
                    reason.as_str().into(),
                    now.into(),
                    lease.target_id.as_str().into(),
                ]),
            )?;
            let status = if row.first("status").and_then(Value::as_str) == Some("dead") {
                DomainJobStatus::Dead
            } else {
                DomainJobStatus::Pending
            };
            (status, Some(reason.to_owned()))
        }
    };
    Ok(JobSettlement {
        job_id: lease.job_id.clone(),
        status,
        next_attempt_at: None,
        reason,
    })
}

fn hint_witness(permit: &Permit) -> Result<&LeaseWitness> {
    match permit.continuation() {
        Some(DomainContinuation::Hints { lease }) => Ok(lease),
        _ => Err(Error::AuthorityChanged),
    }
}

fn authorize_delete_document(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &DeleteDocumentJobPayload,
) -> Result<()> {
    let scope = permit.scope()?;
    if scope.session_key.is_some()
        || payload.reason.trim().is_empty()
        || payload.reason.len() > 4096
        || payload.changed_by.trim().is_empty()
        || payload.changed_by.len() > 4096
    {
        return Err(invalid("Invalid document deletion"));
    }
    let row = tx.query(
        "SELECT id FROM documents WHERE id=? AND agent_id=? AND project IS ? AND compartment_id IS ?",
        Params::Positional(&[payload.document_id.as_str().into(),scope.agent_id.as_str().into(),scope.project.as_deref().into(),scope.compartment_id.into()]),
    )?;
    if row.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

fn delete_document(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &DeleteDocumentJobPayload,
) -> Result<ChangedRows> {
    let id = payload.document_id.as_str();
    let now = permit.now();
    let reason = format!("Document deleted: {}", payload.reason);
    tx.execute(
        "UPDATE documents SET status='deleted',error=?,updated_at=? WHERE id=?",
        Params::Positional(&[payload.reason.as_str().into(), now.into(), id.into()]),
    )?;
    tx.execute(
        "UPDATE memory_jobs SET status='completed',error=?1,completed_at=?2,updated_at=?2,leased_at=NULL,lease_token=NULL,
           lease_expires_at=NULL,settled_request_id=NULL,lease_generation=lease_generation+1
         WHERE job_type='document_ingest' AND memory_id IS NULL AND document_id=?3 AND status IN ('pending','leased')",
        Params::Positional(&[reason.as_str().into(), now.into(), id.into()]),
    )?;
    let rows = tx.query(
        "WITH candidates AS MATERIALIZED (
           SELECT linked.id FROM document_memories dm JOIN documents d ON d.id=dm.document_id
           JOIN memories linked ON linked.id=dm.memory_id
           WHERE d.id=?1 AND linked.agent_id=d.agent_id AND linked.project IS d.project
             AND linked.compartment_id IS d.compartment_id AND linked.author_user_id IS d.author_user_id
             AND linked.is_deleted=0 AND linked.visibility<>'archived'
         ) UPDATE memories SET is_deleted=1,deleted_at=?2,updated_at=?2,updated_by=?3,version=version+1
         WHERE id IN (
           SELECT id FROM candidates
           EXCEPT SELECT other.memory_id FROM document_memories other JOIN documents live ON live.id=other.document_id
           WHERE live.id<>?1 AND live.status<>'deleted' AND other.memory_id IN (SELECT id FROM candidates)
         ) RETURNING id",
        Params::Positional(&[id.into(), now.into(), payload.changed_by.as_str().into()]),
    )?;
    let ids = (0..rows.len())
        .map(|index| {
            rows.value(index, "id")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)
        })
        .collect::<Result<Vec<_>>>()?;
    if !ids.is_empty() {
        let ids = serde_json::to_string(&ids).map_err(|_| invalid("Invalid deleted memory IDs"))?;
        tx.execute(
            "INSERT INTO memory_history(id,memory_id,event,changed_by,reason,created_at)
             SELECT lower(hex(randomblob(16))),value,'deleted',?2,?3,?4 FROM json_each(?1)",
            Params::Positional(&[
                ids.into(),
                payload.changed_by.as_str().into(),
                reason.as_str().into(),
                now.into(),
            ]),
        )?;
    }
    Ok(ChangedRows {
        changed: u32::try_from(rows.len()).map_err(|_| invalid("Invalid deleted memory count"))?,
    })
}

fn authorize_enqueue_hints(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &EnqueueHintJobPayload,
) -> Result<()> {
    let scope = permit.scope()?;
    if scope.session_key.is_some() || !(1..=25).contains(&payload.attempt_cap) {
        return Err(invalid("Invalid hint admission scope or cap"));
    }
    let rows = tx.query(
        "SELECT id FROM memories WHERE id=? AND version=? AND agent_id=? AND project IS ? AND compartment_id IS ? AND is_deleted=0 AND superseded_by IS NULL AND visibility<>'archived'",
        Params::Positional(&[payload.memory.id.as_str().into(),i64::try_from(payload.memory.version).map_err(|_|invalid("Invalid memory version"))?.into(),scope.agent_id.as_str().into(),scope.project.as_deref().into(),scope.compartment_id.into()]),
    )?;
    if rows.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

fn enqueue_hints(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &EnqueueHintJobPayload,
) -> Result<JobAdmission> {
    let id = payload.memory.id.as_str();
    let current = tx.query("SELECT id,status FROM memory_jobs WHERE memory_id=? AND job_type='prospective_index' AND status IN ('pending','leased') ORDER BY created_at,id LIMIT 1",Params::Positional(&[id.into()]))?;
    if let Some(job_id) = text(&current, "id") {
        let status = if current.first("status").and_then(Value::as_str) == Some("leased") {
            DomainJobStatus::Leased
        } else {
            DomainJobStatus::Pending
        };
        return Ok(JobAdmission {
            job_id,
            reused: true,
            status,
        });
    }
    let rows = tx.query(
        "INSERT INTO memory_jobs(id,memory_id,job_type,status,payload,attempts,max_attempts,created_at,updated_at)
         SELECT lower(hex(randomblob(16))),id,'prospective_index','pending',json_object('memoryId',id,'content',content),0,?1,?2,?2 FROM memories WHERE id=?3 RETURNING id",
        Params::Positional(&[i64::from(payload.attempt_cap).into(),permit.now().into(),id.into()]),
    )?;
    Ok(JobAdmission {
        job_id: text(&rows, "id").ok_or(Error::AuthorityChanged)?,
        reused: false,
        status: DomainJobStatus::Pending,
    })
}

fn authorize_hint_lease(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &LeaseHintJobPayload,
) -> Result<()> {
    check_lease(&payload.lease, permit.now())
}

fn job_scope(permit: &Permit) -> Option<&DomainScope> {
    match permit.target() {
        DomainTarget::Workspace => None,
        DomainTarget::Agent { scope } => Some(scope),
    }
}

fn load_hint(tx: &mut Tx<'_>, id: &str) -> Result<HintLease> {
    let row=tx.query(
        "SELECT j.lease_token,j.lease_generation,j.payload,j.attempts,j.max_attempts,m.id,m.version,m.content,m.agent_id,m.project,m.compartment_id
         FROM memory_jobs j JOIN memories m ON m.id=j.memory_id WHERE j.id=? AND j.job_type='prospective_index' AND j.status='leased'",
        Params::Positional(&[id.into()]),
    )?;
    let required = |name| text(&row, name).ok_or(Error::AuthorityChanged);
    let number = |name| {
        row.first(name)
            .and_then(Value::as_i64)
            .and_then(|value| u64::try_from(value).ok())
            .ok_or(Error::AuthorityChanged)
    };
    Ok(HintLease {
        lease: LeaseWitness {
            job_id: id.into(),
            target_id: required("id")?,
            lease_token: required("lease_token")?,
            generation: number("lease_generation")?,
        },
        scope: DomainScope {
            agent_id: required("agent_id")?,
            project: text(&row, "project"),
            compartment_id: row.first("compartment_id").and_then(Value::as_i64),
            session_key: None,
        },
        memory: MemoryVersion {
            id: required("id")?,
            version: number("version")?,
        },
        content: required("content")?,
        attempts: count(&row, "attempts")?,
        attempt_cap: count(&row, "max_attempts")?,
        payload: text(&row, "payload"),
    })
}

fn rehydrate_hint(tx: &mut Tx<'_>, permit: &Permit) -> Result<Option<HintLease>> {
    let lease = load_hint(tx, &hint_witness(permit)?.job_id)?;
    require_hint_version(tx, permit)?;
    Ok(Some(lease))
}

fn lease_hint(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &LeaseHintJobPayload,
) -> Result<Option<HintLease>> {
    let scope = job_scope(permit);
    let row=tx.query(
        "UPDATE memory_jobs SET status='leased',leased_at=?1,updated_at=?1,lease_token=?2,lease_expires_at=?3,lease_generation=lease_generation+1,settled_request_id=NULL,attempts=attempts+1,
         payload=CASE WHEN json_valid(payload) THEN json_set(payload,'$.leaseVersion',(SELECT version FROM memories WHERE id=memory_jobs.memory_id)) ELSE payload END
         WHERE id=(SELECT j.id FROM memory_jobs j JOIN memories m ON m.id=j.memory_id
         WHERE j.job_type='prospective_index' AND j.status='pending' AND j.attempts<j.max_attempts
         AND (j.failed_at IS NULL OR unixepoch(?1)-unixepoch(j.failed_at)>MIN((1 << MIN(j.attempts,5))*5,120))
         AND m.is_deleted=0 AND m.superseded_by IS NULL AND m.visibility<>'archived' AND trim(m.agent_id)<>''
         AND NOT EXISTS(SELECT 1 FROM agents WHERE id=m.agent_id AND archived_at IS NOT NULL)
         AND NOT EXISTS(SELECT 1 FROM agent_purge_progress WHERE agent_id=m.agent_id)
         AND (?4 IS NULL OR (m.agent_id=?4 AND m.project IS ?5 AND m.compartment_id IS ?6 AND ?7 IS NULL))
         ORDER BY j.created_at,j.id LIMIT 1) RETURNING id",
        Params::Positional(&[permit.now().into(),payload.lease.token.as_str().into(),payload.lease.expires_at.as_str().into(),scope.map(|s|s.agent_id.as_str()).into(),scope.and_then(|s|s.project.as_deref()).into(),scope.and_then(|s|s.compartment_id).into(),scope.and_then(|s|s.session_key.as_deref()).into()]),
    )?;
    text(&row, "id").map(|id| load_hint(tx, &id)).transpose()
}

fn require_hint_version(tx: &mut Tx<'_>, permit: &Permit) -> Result<()> {
    let row=tx.query(
        "SELECT 1 FROM memory_jobs j JOIN memories m ON m.id=j.memory_id WHERE j.id=? AND m.visibility<>'archived' AND m.version=CASE WHEN json_valid(j.payload) THEN json_extract(j.payload,'$.leaseVersion') END",
        Params::Positional(&[hint_witness(permit)?.job_id.as_str().into()]),
    )?;
    if row.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

fn authorize_renew_hint(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &RenewHintJobPayload,
) -> Result<()> {
    let witness = hint_witness(permit)?;
    check_lease(
        &LeaseInput {
            token: witness.lease_token.clone(),
            expires_at: payload.expires_at.clone(),
        },
        permit.now(),
    )?;
    require_hint_version(tx, permit)
}

fn renew_hint(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &RenewHintJobPayload,
) -> Result<ChangedRows> {
    let row=tx.query("UPDATE memory_jobs SET lease_expires_at=?1,updated_at=?2 WHERE id=?3 AND julianday(lease_expires_at)<julianday(?1) RETURNING id",
        Params::Positional(&[payload.expires_at.as_str().into(),permit.now().into(),hint_witness(permit)?.job_id.as_str().into()]))?;
    Ok(ChangedRows {
        changed: u32::from(!row.is_empty()),
    })
}

fn authorize_settle_hint(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &SettleHintJobPayload,
) -> Result<()> {
    if payload.hints.len() > 64
        || payload
            .hints
            .iter()
            .any(|hint| hint.trim().is_empty() || hint.len() > 1_200)
    {
        return Err(invalid("Invalid generated hints"));
    }
    require_hint_version(tx, permit)
}

fn settle_hint(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &SettleHintJobPayload,
) -> Result<JobSettlement> {
    let lease = hint_witness(permit)?;
    let scope = permit.scope()?;
    let labels = classifications_for_write_in_tx(
        tx,
        &CompartmentWriteScope {
            agent_id: &scope.agent_id,
            memory_id: Some(&lease.target_id),
            parent_compartment: scope.compartment_id,
            ..CompartmentWriteScope::default()
        },
    )?;
    let compartment = tx.compartment_for(&labels, permit.now())?;
    let hints =
        serde_json::to_string(&payload.hints).map_err(|_| invalid("Invalid generated hints"))?;
    tx.execute("INSERT OR IGNORE INTO memory_hints(id,memory_id,agent_id,hint,created_at,compartment_id) SELECT lower(hex(randomblob(16))),?1,?2,value,?3,?4 FROM json_each(?5)",
        Params::Positional(&[lease.target_id.as_str().into(),scope.agent_id.as_str().into(),permit.now().into(),compartment.into(),hints.into()]))?;
    tx.execute("UPDATE memory_jobs SET status='completed',completed_at=?1,updated_at=?1,leased_at=NULL,lease_token=NULL,lease_expires_at=NULL WHERE id=?2",Params::Positional(&[permit.now().into(),lease.job_id.as_str().into()]))?;
    Ok(JobSettlement {
        job_id: lease.job_id.clone(),
        status: DomainJobStatus::Completed,
        next_attempt_at: None,
        reason: None,
    })
}

fn authorize_hint_reason(permit: &Permit, reason: &str) -> Result<()> {
    hint_witness(permit)?;
    if reason.trim().is_empty() || reason.len() > 4096 {
        return Err(invalid("Invalid hint job reason"));
    }
    Ok(())
}

fn authorize_fail_hint(_tx: &mut Tx<'_>, permit: &Permit, p: &FailHintJobPayload) -> Result<()> {
    authorize_hint_reason(permit, &p.reason)
}
fn authorize_release_hint(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    p: &ReleaseHintJobPayload,
) -> Result<()> {
    authorize_hint_reason(permit, &p.reason)
}

fn finish_hint(
    tx: &mut Tx<'_>,
    permit: &Permit,
    reason: &str,
    failed: bool,
) -> Result<JobSettlement> {
    let job_id = hint_witness(permit)?.job_id.clone();
    let row=tx.query(
        "UPDATE memory_jobs SET status=CASE WHEN attempts>=max_attempts THEN 'dead' ELSE 'pending' END,
         leased_at=NULL,lease_token=NULL,lease_expires_at=NULL,updated_at=?1,error=?2,
         failed_at=CASE WHEN ?3 OR attempts>=max_attempts THEN ?1 ELSE failed_at END,
         payload=CASE WHEN ?3 AND json_valid(payload) THEN json_set(payload,'$.lastError',?2) ELSE payload END
         WHERE id=?4 RETURNING status,attempts",
        Params::Positional(&[permit.now().into(),reason.into(),i64::from(failed).into(),job_id.as_str().into()]),
    )?;
    let dead = row.first("status").and_then(Value::as_str) == Some("dead");
    let next_attempt_at = if failed && !dead {
        let now = chrono::DateTime::parse_from_rfc3339(permit.now())
            .map_err(|_| invalid("Invalid hint clock"))?;
        let delay = ((1_i64 << count(&row, "attempts")?.min(5)) * 5).min(120) + 1;
        Some(
            (now + chrono::Duration::seconds(delay))
                .to_utc()
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        )
    } else {
        None
    };
    Ok(JobSettlement {
        job_id,
        status: if dead {
            DomainJobStatus::Dead
        } else {
            DomainJobStatus::Pending
        },
        next_attempt_at,
        reason: Some(reason.into()),
    })
}

fn fail_hint(tx: &mut Tx<'_>, permit: &Permit, p: &FailHintJobPayload) -> Result<JobSettlement> {
    finish_hint(tx, permit, &p.reason, true)
}
fn release_hint(
    tx: &mut Tx<'_>,
    permit: &Permit,
    p: &ReleaseHintJobPayload,
) -> Result<JobSettlement> {
    finish_hint(tx, permit, &p.reason, false)
}

fn authorize_recover_hint(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    payload: &RecoverHintJobsPayload,
) -> Result<()> {
    if !(1..=100).contains(&payload.page.limit)
        || payload
            .page
            .cursor
            .as_ref()
            .is_some_and(|cursor| cursor.len() > 4096)
    {
        return Err(invalid("Invalid hint recovery page"));
    }
    Ok(())
}

fn recover_hint(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &RecoverHintJobsPayload,
) -> Result<DomainProgress> {
    let scope = job_scope(permit);
    let rows=tx.query(
        "UPDATE memory_jobs SET status=CASE WHEN attempts>=max_attempts THEN 'dead' ELSE 'pending' END,
         leased_at=NULL,lease_token=NULL,lease_expires_at=NULL,settled_request_id=NULL,updated_at=?1,
         failed_at=CASE WHEN attempts>=max_attempts THEN ?1 ELSE failed_at END,
         error=CASE WHEN attempts>=max_attempts THEN COALESCE(error,'lease expired before completion') ELSE error END
         WHERE id IN (SELECT j.id FROM memory_jobs j JOIN memories m ON m.id=j.memory_id WHERE j.job_type='prospective_index' AND j.status='leased'
         AND (j.lease_expires_at IS NULL OR julianday(j.lease_expires_at)<=julianday(?1))
         AND (?2 IS NULL OR (m.agent_id=?2 AND m.project IS ?3 AND m.compartment_id IS ?4 AND ?5 IS NULL))
         AND (?6 IS NULL OR j.id>?6) ORDER BY j.id LIMIT ?7) RETURNING id",
        Params::Positional(&[permit.now().into(),scope.map(|s|s.agent_id.as_str()).into(),scope.and_then(|s|s.project.as_deref()).into(),scope.and_then(|s|s.compartment_id).into(),scope.and_then(|s|s.session_key.as_deref()).into(),payload.page.cursor.as_deref().into(),i64::from(payload.page.limit).into()]),
    )?;
    let changed = u32::try_from(rows.len()).map_err(|_| invalid("Invalid hint recovery count"))?;
    let complete = changed < payload.page.limit;
    let cursor = (!complete)
        .then(|| {
            (0..rows.len())
                .filter_map(|i| rows.value(i, "id").and_then(Value::as_str))
                .max()
                .map(str::to_owned)
        })
        .flatten();
    Ok(DomainProgress {
        changed,
        cursor,
        complete,
    })
}

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
    domain_registration!(
        Write,
        DomainWriteOperation,
        AdmitDocumentJob,
        DocumentAdmission,
        "document_admission",
        authorize_admit,
        admit
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        LeaseDocumentJob,
        Option<DocumentLease>,
        "domain_job",
        authorize_document_lease,
        lease_document,
        rehydrate_document
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        AdvanceDocumentJob,
        ChangedRows,
        "domain_job",
        authorize_advance_document,
        advance_document
    ),
    domain_registration!(ApplyDocumentChunk, MemoryRevision, "domain_job"),
    domain_registration!(
        Write,
        DomainWriteOperation,
        SettleDocumentJob,
        JobSettlement,
        "domain_job",
        authorize_settle_document,
        settle_document
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        DeleteDocumentJob,
        ChangedRows,
        "domain_job",
        authorize_delete_document,
        delete_document
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        EnqueueHintJob,
        JobAdmission,
        "domain_job",
        authorize_enqueue_hints,
        enqueue_hints
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        LeaseHintJob,
        Option<HintLease>,
        "domain_job",
        authorize_hint_lease,
        lease_hint,
        rehydrate_hint
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RenewHintJob,
        ChangedRows,
        "domain_job",
        authorize_renew_hint,
        renew_hint
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        SettleHintJob,
        JobSettlement,
        "domain_job",
        authorize_settle_hint,
        settle_hint
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        ReleaseHintJob,
        JobSettlement,
        "domain_job",
        authorize_release_hint,
        release_hint
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        FailHintJob,
        JobSettlement,
        "domain_job",
        authorize_fail_hint,
        fail_hint
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RecoverHintJobs,
        DomainProgress,
        "domain_job",
        authorize_recover_hint,
        recover_hint
    ),
    domain_registration!(CancelDomainJobs, JobRepairResult, "operator_job"),
    domain_registration!(RequeueDomainJobs, JobRepairResult, "operator_job"),
    domain_registration!(PruneDomainJobs, JobRepairResult, "operator_job"),
    domain_registration!(
        Write,
        DomainWriteOperation,
        LeaseBoardProjection,
        Option<BoardLease>,
        "domain_job",
        board::authorize_lease,
        board::lease,
        board::rehydrate
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        ApplyBoardRecipient,
        ChangedRows,
        "domain_job",
        board::authorize_recipient,
        board::apply
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        SettleBoardProjection,
        JobSettlement,
        "domain_job",
        board::authorize_settle,
        board::settle
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RecoverBoardProjections,
        DomainProgress,
        "domain_job",
        board::authorize_recover,
        board::recover
    ),
];
