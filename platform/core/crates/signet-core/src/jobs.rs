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
mod retention;

parent_kernels! {
    "job.applyDocumentChunk", apply_document_chunk_in_tx, ApplyDocumentChunkPayload, MemoryRevision, "job.applyDocumentChunk", apply_document_chunk_parent;
    "job.purgeDocument", purge_document_in_tx, DocumentDeletion, DomainProgress, "purge_document", purge_document;
    "job.cancelBoardProjection", cancel_board_projection_in_tx, BoardProjectionDeletion, ChangedRows, "cancel_board_projection", board::cancel;
}

pub(crate) fn require_job_project(permit: &Permit, project: Option<&str>) -> Result<()> {
    if project.is_none()
        && permit
            .principal()
            .is_some_and(crate::isolation_authorization::Authority::project_required)
    {
        return Err(Error::Isolation(
            crate::isolation_contract::IsolationErrorCode::ProjectNotPermitted,
        ));
    }
    Ok(())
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
    require_job_project(permit, scope.project.as_deref())?;
    let auth = permit.principal().ok_or(Error::AuthorityChanged)?;
    let read = require_principal_in_tx(tx, &input.scope.principal, Some(permit.now()))?;
    if input.write_scope.agent_id != scope.agent_id
        || input.write_scope.session_key != scope.session_key
        || input.write_scope.source_id != input.connector_id.as_deref().unwrap_or(&input.id)
        || input.author.user_id.as_deref() != auth.write_author_user_id()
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

fn document_witness<'a>(permit: &'a Permit<'_>) -> Result<&'a LeaseWitness> {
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
    let scope = permit.scope_or_workspace()?;
    let workspace = scope.is_none();
    let rows = tx.query(
        "UPDATE memory_jobs SET status='leased',leased_at=?1,updated_at=?1,lease_token=?2,
         lease_expires_at=?3,lease_generation=lease_generation+1,settled_request_id=NULL
         WHERE id=(SELECT j.id FROM memory_jobs j JOIN documents d ON d.id=j.document_id
         WHERE j.job_type='document_ingest' AND j.status='pending' AND j.attempts<j.max_attempts
         AND d.status NOT IN ('done','completed','deleted') AND length(trim(d.agent_id))>0
         AND NOT EXISTS(SELECT 1 FROM agent_write_fence f WHERE f.agent_id=d.agent_id)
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

fn authorize_document_chunk(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &ApplyDocumentChunkPayload,
) -> Result<()> {
    let lease = document_witness(permit)?;
    let scope = permit.scope()?;
    let chunk = &payload.input;
    let width = chunk.end_offset.checked_sub(chunk.start_offset);
    if chunk.content.trim().is_empty()
        || chunk.content.len() > 2_000_000
        || width.map(u64::from) != Some(chunk.content.encode_utf16().count() as u64)
        || crate::normalization::normalize_and_hash_content(chunk.content.clone()).content_hash
            != chunk.content_hash
    {
        return Err(invalid("Invalid document chunk or offsets"));
    }
    if tx.query(
        "SELECT 1 FROM documents WHERE id=? AND agent_id=? AND project IS ? AND compartment_id IS ? AND status='indexing' AND chunk_count>?",
        Params::Positional(&[lease.target_id.as_str().into(), scope.agent_id.as_str().into(), scope.project.as_deref().into(), scope.compartment_id.into(), i64::from(chunk.ordinal).into()]),
    )?.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

fn apply_document_chunk_parent(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &ApplyDocumentChunkPayload,
) -> Result<MemoryRevision> {
    authorize_document_chunk(tx, permit, payload)?;
    apply_document_chunk(tx, permit, payload)
}

fn apply_document_chunk(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &ApplyDocumentChunkPayload,
) -> Result<MemoryRevision> {
    permit.require_fresh()?;
    let doc = document_witness(permit)?.target_id.as_str();
    let scope = permit.scope()?;
    let chunk = &payload.input;
    let compartment = tx.portable_compartment(
        &crate::compartments::CompartmentWriteScope {
            agent_id: &scope.agent_id,
            source_id: Some(doc),
            session_key: scope.session_key.as_deref(),
            parent_compartment: scope.compartment_id,
            ..Default::default()
        },
        permit.now(),
    )?;
    let prior = tx.query(
        "SELECT m.id,m.version,EXISTS(SELECT 1 FROM document_memories own WHERE own.document_id=?1 AND own.memory_id=m.id) AS linked
         FROM documents d JOIN memories m ON m.agent_id=d.agent_id AND m.project IS d.project
          AND m.author_user_id IS d.author_user_id AND m.compartment_id IS ?2 AND m.content_hash=?3
          AND m.visibility='private' AND m.is_deleted=0 AND m.type='document_chunk' AND m.source_type='document' AND m.scope IS NULL
         WHERE d.id=?1 ORDER BY linked DESC,m.id LIMIT 1",
        Params::Positional(&[doc.into(),compartment.into(),chunk.content_hash.as_str().into()]),
    )?;
    let revision = if let Some(id) = text(&prior, "id") {
        let linked = prior.first("linked").and_then(Value::as_i64) == Some(1);
        let revision = MemoryRevision {
            id,
            version: prior
                .first("version")
                .and_then(Value::as_i64)
                .and_then(|value| u64::try_from(value).ok())
                .ok_or(Error::AuthorityChanged)?,
            embedded: false,
            content: None,
            r#type: (!linked).then(|| "document_chunk".into()),
            tags: None,
            pinned: None,
            importance: None,
        };
        if linked {
            return Ok(revision);
        }
        revision
    } else {
        let rows = tx.query("SELECT lower(hex(randomblob(16))) AS id", Params::None)?;
        let id = text(&rows, "id").ok_or(Error::AuthorityChanged)?;
        crate::memory_write::write_document_memory_in_tx(tx, permit, doc, &id, chunk)?
    };
    tx.execute(
        "INSERT INTO document_memories(document_id,memory_id,chunk_index) VALUES (?,?,?)",
        Params::Positional(&[
            doc.into(),
            revision.id.as_str().into(),
            i64::from(chunk.ordinal).into(),
        ]),
    )?;
    Ok(revision)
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

fn hint_witness<'a>(permit: &'a Permit<'_>) -> Result<&'a LeaseWitness> {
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
    require_job_project(permit, scope.project.as_deref())?;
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
    let project_bound = permit
        .principal()
        .ok_or(Error::AuthorityChanged)?
        .allowed_projects()
        .is_some();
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
           WHERE d.id=?1 AND linked.agent_id=d.agent_id AND (NOT ?4 OR linked.project IS d.project)
             AND linked.compartment_id IS d.compartment_id
             AND linked.is_deleted=0 AND linked.visibility<>'archived'
         ) UPDATE memories SET is_deleted=1,deleted_at=?2,updated_at=?2,updated_by=?3,version=version+1
         WHERE id IN (
           SELECT id FROM candidates
           EXCEPT SELECT other.memory_id FROM document_memories other JOIN documents live ON live.id=other.document_id
           WHERE live.id<>?1 AND live.status<>'deleted' AND other.memory_id IN (SELECT id FROM candidates)
         ) RETURNING id",
        Params::Positional(&[id.into(), now.into(), payload.changed_by.as_str().into(), i64::from(project_bound).into()]),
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

fn purge_document(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &DocumentDeletion,
) -> Result<DomainProgress> {
    permit.require_fresh()?;
    let scope = permit.scope()?;
    require_job_project(permit, scope.project.as_deref())?;
    if input.document_id.trim().is_empty()
        || input.document_id.len() > 4096
        || !(1..=1000).contains(&input.page.limit)
        || input.page.cursor.is_some()
        || scope.session_key.is_some()
    {
        return Err(invalid("Invalid document purge fence"));
    }
    let id = input.document_id.as_str();
    let document = tx.query(
        "SELECT d.agent_id,d.project,d.compartment_id,
           EXISTS(SELECT 1 FROM document_memories l WHERE l.document_id=d.id) AS linked,
           COALESCE((SELECT MAX(lease_generation) FROM memory_jobs j WHERE j.document_id=d.id),0) AS generation
         FROM documents d WHERE d.id=?",
        Params::Positional(&[id.into()]),
    )?;
    if document.is_empty() {
        return Ok(DomainProgress {
            changed: 0,
            cursor: None,
            complete: true,
        });
    }
    if document.first("agent_id").and_then(Value::as_str) != Some(scope.agent_id.as_str())
        || document.first("project").and_then(Value::as_str) != scope.project.as_deref()
        || document.first("compartment_id").and_then(Value::as_i64) != scope.compartment_id
        || document
            .first("generation")
            .and_then(Value::as_i64)
            .and_then(|value| u64::try_from(value).ok())
            != Some(input.generation)
    {
        return Err(Error::AuthorityChanged);
    }
    if document.first("linked").and_then(Value::as_i64) != Some(0) {
        return Err(invalid("Document still owns memory"));
    }
    let limit = i64::from(input.page.limit);
    let jobs = tx.query(
        "SELECT count(*) AS n FROM (SELECT 1 FROM memory_jobs WHERE document_id=? LIMIT ?)",
        Params::Positional(&[id.into(), (limit + 1).into()]),
    )?;
    if jobs
        .first("n")
        .and_then(Value::as_i64)
        .is_none_or(|count| count > limit)
    {
        return Err(invalid("Document purge job budget exceeded"));
    }
    tx.execute(
        "DELETE FROM memory_jobs WHERE document_id=?",
        Params::Positional(&[id.into()]),
    )?;
    tx.execute(
        "DELETE FROM documents WHERE id=?",
        Params::Positional(&[id.into()]),
    )?;
    Ok(DomainProgress {
        changed: 1,
        cursor: None,
        complete: true,
    })
}

pub(crate) fn authorize_enqueue_hints(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &EnqueueHintJobPayload,
) -> Result<()> {
    let scope = permit.scope()?;
    require_job_project(permit, scope.project.as_deref())?;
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

pub(crate) fn enqueue_hints(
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
    let scope = permit.scope_or_workspace()?;
    let row=tx.query(
        "UPDATE memory_jobs SET status='leased',leased_at=?1,updated_at=?1,lease_token=?2,lease_expires_at=?3,lease_generation=lease_generation+1,settled_request_id=NULL,attempts=attempts+1,
         payload=CASE WHEN json_valid(payload) THEN json_set(payload,'$.leaseVersion',(SELECT version FROM memories WHERE id=memory_jobs.memory_id)) ELSE payload END
         WHERE id=(SELECT j.id FROM memory_jobs j JOIN memories m ON m.id=j.memory_id
         WHERE j.job_type='prospective_index' AND j.status='pending' AND j.attempts<j.max_attempts
         AND (j.failed_at IS NULL OR unixepoch(?1)-unixepoch(j.failed_at)>MIN((1 << MIN(j.attempts,5))*5,120))
         AND m.is_deleted=0 AND m.superseded_by IS NULL AND m.visibility<>'archived' AND trim(m.agent_id)<>''
         AND NOT EXISTS(SELECT 1 FROM agent_write_fence f WHERE f.agent_id=m.agent_id)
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
    let scope = permit.scope_or_workspace()?;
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

#[derive(Clone, Copy)]
enum RepairAction {
    Requeue,
    Cancel,
    Prune,
}

impl RepairAction {
    fn label(self) -> &'static str {
        match self {
            Self::Requeue => "requeueDeadJobs",
            Self::Cancel => "cancelObsoleteJobs",
            Self::Prune => "pruneTerminalJobs",
        }
    }
}

struct RepairInput<'a> {
    audit: &'a JobRepairAudit,
    page: &'a DomainPage,
    kind: Option<&'a MemoryJobKind>,
    filter: Option<&'a JobRepairFilter>,
    cutoff: Option<&'a str>,
}

fn repair_cutoff(
    action: RepairAction,
    data: &RepairInput<'_>,
    now: &str,
) -> Result<Option<String>> {
    if let Some(explicit) = data.cutoff {
        let time = chrono::DateTime::parse_from_rfc3339(explicit)
            .map_err(|_| invalid("Invalid repair cutoff"))?;
        return Ok(Some(
            time.to_utc()
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        ));
    }
    const DAY: u64 = 24 * 60 * 60 * 1000;
    let older = data.filter.and_then(|filter| filter.older_than_ms);
    let age = match action {
        RepairAction::Requeue => older,
        RepairAction::Cancel => Some(older.unwrap_or(30 * DAY)),
        RepairAction::Prune => Some(data.filter.and_then(|f| f.retention_ms).unwrap_or(90 * DAY)),
    };
    age.filter(|age| *age > 0)
        .map(|age| {
            let now = chrono::DateTime::parse_from_rfc3339(now)
                .map_err(|_| invalid("Invalid repair clock"))?;
            let elapsed = i64::try_from(age)
                .ok()
                .and_then(chrono::Duration::try_milliseconds)
                .ok_or_else(|| invalid("Invalid repair age"))?;
            let point = now
                .checked_sub_signed(elapsed)
                .ok_or_else(|| invalid("Invalid repair age"))?;
            Ok(point
                .to_utc()
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        })
        .transpose()
}

pub fn authorize_job_retention(
    _: &mut Tx<'_>,
    _: &Permit,
    input: &RetainMemoryPagePayload,
) -> Result<()> {
    if !matches!(
        input.phase,
        RetentionPhase::CompletedJobs
            | RetentionPhase::DeadJobs
            | RetentionPhase::CompletedCaptures
            | RetentionPhase::DeadCaptures
            | RetentionPhase::Tombstones
            | RetentionPhase::History
    ) || input.cold.is_some()
        || !(1..=10_000).contains(&input.page.limit)
        || input
            .page
            .cursor
            .as_ref()
            .is_some_and(|cursor| cursor.is_empty() || cursor.len() > 4096)
    {
        return Err(invalid("Invalid job retention page"));
    }
    chrono::DateTime::parse_from_rfc3339(&input.cutoff)
        .map_err(|_| invalid("Invalid job retention cutoff"))?;
    Ok(())
}

pub fn retain_job_page(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RetainMemoryPagePayload,
) -> Result<RetentionPageResult> {
    use RetentionPhase::{
        CompletedCaptures, CompletedJobs, DeadCaptures, DeadJobs, History, Tombstones,
    };
    if matches!(input.phase, Tombstones | History) {
        return retention::retain_memory_page(tx, permit, input);
    }
    let (from, agent, project, compartment, session) = if matches!(
        input.phase,
        CompletedJobs | DeadJobs
    ) {
        (
            "memory_jobs j LEFT JOIN documents d ON j.job_type='document_ingest' AND d.id=j.document_id
              LEFT JOIN memories m ON j.job_type<>'document_ingest' AND m.id=j.memory_id",
            "COALESCE(d.agent_id,m.agent_id)", "COALESCE(d.project,m.project)",
            "COALESCE(d.compartment_id,m.compartment_id)", "NULL",
        )
    } else {
        (
            "transcript_capture_jobs j",
            "j.agent_id",
            "j.project",
            "j.compartment_id",
            "j.session_key",
        )
    };
    let predicate = match input.phase {
        CompletedJobs | CompletedCaptures => "j.status='completed' AND j.completed_at<?1",
        DeadJobs => "j.status='dead' AND j.failed_at<?1",
        DeadCaptures => "j.status IN ('dead','dropped') AND j.updated_at<?1",
        _ => return Err(invalid("Invalid job retention phase")),
    };
    let scope = permit.scope_or_workspace()?;
    let rows = tx.query(
        &format!("SELECT j.id FROM {from} WHERE {predicate} AND j.id>COALESCE(?2,'')
           AND (?3 IS NULL OR ({agent}=?3 AND {project} IS ?4 AND {compartment} IS ?5 AND {session} IS ?6))
           AND NOT EXISTS(SELECT 1 FROM agent_write_fence f WHERE f.agent_id={agent})
           AND NOT EXISTS(SELECT 1 FROM session_transcript_deletions s WHERE s.agent_id={agent}
               AND s.session_key IN ({session}, CASE WHEN substr({session},1,8)='session:' THEN substr({session},9) END)
               AND s.blocked=1 AND s.phase<>'complete')
           ORDER BY j.id LIMIT ?7"),
        Params::Positional(&[
            input.cutoff.as_str().into(), input.page.cursor.as_deref().into(),
            scope.map(|scope| scope.agent_id.as_str()).into(), scope.and_then(|scope| scope.project.as_deref()).into(),
            scope.and_then(|scope| scope.compartment_id).into(), scope.and_then(|scope| scope.session_key.as_deref()).into(),
            i64::from(input.page.limit + 1).into(),
        ]),
    )?;
    let limit = input.page.limit as usize;
    let ids = rows
        .rows
        .iter()
        .take(limit)
        .map(|row| {
            row.first()
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)
        })
        .collect::<Result<Vec<_>>>()?;
    let changed =
        u32::try_from(ids.len()).map_err(|_| invalid("Invalid job retention page size"))?;
    if !ids.is_empty() {
        let ids_json = serde_json::to_string(&ids).map_err(|err| invalid(&err.to_string()))?;
        let table = if matches!(input.phase, CompletedJobs | DeadJobs) {
            "memory_jobs"
        } else {
            "transcript_capture_jobs"
        };
        tx.execute(
            &format!("DELETE FROM {table} WHERE id IN (SELECT value FROM json_each(?))"),
            Params::Positional(&[ids_json.into()]),
        )?;
    }
    let complete = rows.len() <= limit;
    let count = u64::from(changed);
    Ok(RetentionPageResult {
        progress: DomainProgress {
            changed,
            cursor: ids.last().filter(|_| !complete).map(|id| (*id).to_owned()),
            complete,
        },
        completed_jobs_purged: matches!(input.phase, CompletedJobs).then_some(count),
        dead_jobs_purged: matches!(input.phase, DeadJobs).then_some(count),
        completed_transcript_capture_jobs_purged: matches!(input.phase, CompletedCaptures)
            .then_some(count),
        dead_transcript_capture_jobs_purged: matches!(input.phase, DeadCaptures).then_some(count),
        session_recall_events_purged: None,
        graph_links_purged: None,
        embeddings_purged: None,
        tombstones_purged: None,
        history_purged: None,
    })
}

fn repair_cursor(page: &DomainPage) -> Result<Option<(String, String)>> {
    page.cursor
        .as_deref()
        .map(|cursor| {
            if cursor.len() > 8192 {
                return Err(invalid("Invalid job repair cursor"));
            }
            let (created, id): (String, String) =
                serde_json::from_str(cursor).map_err(|_| invalid("Invalid job repair cursor"))?;
            if created.is_empty() || id.is_empty() || id.len() > 4096 {
                return Err(invalid("Invalid job repair cursor"));
            }
            Ok((created, id))
        })
        .transpose()
}

fn authorize_repair(permit: &Permit, data: &RepairInput<'_>, action: RepairAction) -> Result<()> {
    if data.page.limit > 1000
        || data.audit.actor.trim().is_empty()
        || data.audit.actor.len() > 4096
        || data.audit.reason.trim().is_empty()
        || data.audit.reason.len() > 4096
        || permit
            .scope()
            .ok()
            .is_some_and(|scope| scope.session_key.is_some())
        || data.filter.is_some_and(|f| {
            f.ids.as_ref().is_some_and(|ids| {
                ids.len() > 1000 || ids.iter().any(|id| id.trim().is_empty() || id.len() > 4096)
            }) || f
                .error_pattern
                .as_ref()
                .is_some_and(|pattern| pattern.len() > 4096)
                || f.max_batch.is_some_and(|limit| limit > 1000)
                || f.tables.as_ref().is_some_and(|tables| {
                    tables
                        .iter()
                        .any(|table| !matches!(table, JobRepairTable::Memory))
                })
        })
    {
        return Err(invalid("Invalid memory job repair request"));
    }
    let authority = permit.job_operator(
        data.filter
            .is_some_and(|filter| filter.read_scope.is_some()),
    )?;
    let actor = data.audit.actor.as_str();
    let credential = authority.credential();
    let matches_actor = authority.user_id() == Some(actor)
        || credential.strip_prefix("token:") == Some(actor)
        || credential
            .strip_prefix("api_key:")
            .is_some_and(|id| actor.strip_prefix("api-key:") == Some(id));
    if !authority.local() && !matches_actor {
        return Err(Error::AuthorityChanged);
    }
    repair_cutoff(action, data, permit.now())?;
    repair_cursor(data.page)?;
    Ok(())
}

fn repair_scope(
    tx: &mut Tx<'_>,
    permit: &Permit,
    data: &RepairInput<'_>,
    where_sql: &mut String,
    args: &mut Vec<Value>,
) -> Result<()> {
    if let Ok(scope) = permit.scope() {
        require_job_project(permit, scope.project.as_deref())?;
        where_sql.push_str(" AND ((j.job_type='document_ingest' AND d.agent_id=? AND d.project IS ? AND d.compartment_id IS ?) OR (j.job_type<>'document_ingest' AND m.agent_id=? AND m.project IS ? AND m.compartment_id IS ?))");
        for _ in 0..2 {
            args.extend([
                scope.agent_id.as_str().into(),
                scope.project.as_deref().into(),
                scope.compartment_id.into(),
            ]);
        }
    }
    if let Some(filter) = data.filter.and_then(|f| f.read_scope.as_ref()) {
        let mut input = filter.clone();
        input.now = permit.now().to_owned();
        let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
        let reader = require_principal_in_tx(tx, &input.principal, Some(permit.now()))?;
        if authority.kind() != reader.kind()
            || authority.user_id() != reader.user_id()
            || authority.credential() != reader.credential()
        {
            return Err(Error::AuthorityChanged);
        }
        let scope = resolve_scope_in_tx(tx, authority, &input)?;
        let predicate = scope_kind_sql("m", &scope, ScopeKind::Memory, &ScopeColumns::default())?;
        where_sql.push_str(" AND m.id IS NOT NULL");
        where_sql.push_str(&predicate.sql);
        args.extend(predicate.params);
        let sources = [
            ("memory", "memories", "id", ScopeColumns::default()),
            (
                "transcript",
                "session_transcripts",
                "session_key",
                ScopeColumns {
                    visibility: Some(None),
                    memory: Some(None),
                    session: Some(Some("session_key")),
                    source: Some(Some("source_id")),
                    ..ScopeColumns::default()
                },
            ),
            (
                "artifact",
                "memory_artifacts",
                "source_path",
                ScopeColumns {
                    visibility: Some(None),
                    memory: Some(None),
                    session: Some(Some("session_key")),
                    source: Some(Some("source_id")),
                    ..ScopeColumns::default()
                },
            ),
            (
                "summary",
                "session_summaries",
                "id",
                ScopeColumns {
                    visibility: Some(None),
                    memory: Some(None),
                    session: Some(Some("session_key")),
                    source: Some(None),
                    ..ScopeColumns::default()
                },
            ),
            (
                "attribute",
                "entity_attributes",
                "id",
                ScopeColumns {
                    visibility: Some(None),
                    memory: Some(None),
                    session: Some(None),
                    source: Some(Some("source_id")),
                    ..ScopeColumns::default()
                },
            ),
        ];
        where_sql.push_str(" AND NOT EXISTS(WITH RECURSIVE evidence(kind,id,agent) AS (SELECT evidence_kind,evidence_id,agent_id FROM evidence_citations WHERE derived_kind='memory' AND derived_id=m.id AND agent_id=m.agent_id UNION SELECT c.evidence_kind,c.evidence_id,c.agent_id FROM evidence_citations c JOIN evidence e ON c.derived_kind=e.kind AND c.derived_id=e.id AND c.agent_id=e.agent) SELECT 1 FROM evidence e WHERE CASE");
        for (kind, table, key, columns) in sources {
            if kind == "attribute" && scope.projects().is_some() {
                continue;
            }
            let citation = crate::read_scope::read_scope_sql("cited", &scope, &columns)?;
            where_sql.push_str(&format!(" WHEN e.kind='{kind}' THEN NOT EXISTS(SELECT 1 FROM {table} cited WHERE cited.{key}=e.id AND cited.agent_id=e.agent{})",citation.sql));
            args.extend(citation.params);
        }
        where_sql.push_str(" ELSE 1 END)");
    } else if permit.scope().ok().is_some() {
        where_sql.push_str(" AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.derived_kind='memory' AND c.derived_id=m.id AND c.agent_id=m.agent_id)");
    }
    Ok(())
}

fn repair_jobs(
    tx: &mut Tx<'_>,
    permit: &Permit,
    data: &RepairInput<'_>,
    action: RepairAction,
) -> Result<JobRepairResult> {
    let mut result = JobRepairResult {
        affected: 0,
        preview: Vec::new(),
        total_matching: 0,
        captures_affected: None,
        cursor: None,
    };
    let filter = data.filter;
    if filter
        .and_then(|f| f.tables.as_ref())
        .is_some_and(Vec::is_empty)
    {
        return Ok(result);
    }
    let mut from = String::from(
        " FROM memory_jobs j LEFT JOIN memories m ON m.id=j.memory_id LEFT JOIN documents d ON d.id=j.document_id WHERE ",
    );
    from.push_str(match action {
        RepairAction::Requeue => "j.status='dead' AND j.job_type<>'extract' AND COALESCE(d.status,'')<>'deleted' AND COALESCE(m.is_deleted,0)=0 AND NOT EXISTS(SELECT 1 FROM agent_write_fence WHERE agent_id=COALESCE(d.agent_id,m.agent_id))",
        RepairAction::Cancel => "j.status IN ('dead','completed')",
        RepairAction::Prune => "j.status IN ('dead','cancelled','completed')",
    });
    let mut args = Vec::new();
    if let Some(kind) = data.kind {
        from.push_str(" AND j.job_type=?");
        args.push(
            match kind {
                MemoryJobKind::DocumentIngest => "document_ingest",
                MemoryJobKind::ProspectiveIndex => "prospective_index",
            }
            .into(),
        );
    }
    repair_scope(tx, permit, data, &mut from, &mut args)?;
    if let Some(ids) = filter.and_then(|f| f.ids.as_ref()) {
        from.push_str(" AND j.id IN (SELECT value FROM json_each(?))");
        args.push(
            serde_json::to_string(ids)
                .map_err(|_| invalid("Invalid repair IDs"))?
                .into(),
        );
    }
    if let Some(pattern) = filter
        .and_then(|f| f.error_pattern.as_deref())
        .filter(|value| !value.is_empty())
    {
        from.push_str(" AND j.error LIKE ?");
        args.push(format!("%{pattern}%").into());
    }
    if let Some(cutoff) = repair_cutoff(action, data, permit.now())? {
        from.push_str(" AND j.created_at<?");
        args.push(cutoff.into());
    }
    let total = tx.query(
        &format!("SELECT count(*) AS n{from}"),
        Params::Positional(&args),
    )?;
    result.total_matching = total
        .first("n")
        .and_then(Value::as_i64)
        .and_then(|n| u64::try_from(n).ok())
        .ok_or_else(|| invalid("Invalid repair row count"))?;
    if let Some((created, id)) = repair_cursor(data.page)? {
        from.push_str(" AND (j.created_at,j.id)>(?,?)");
        args.extend([created.into(), id.into()]);
    }
    let limit = data
        .page
        .limit
        .min(filter.and_then(|f| f.max_batch).unwrap_or(1000));
    if limit == 0 {
        return Ok(result);
    }
    args.push((i64::from(limit) + 1).into());
    let rows = tx.query(
        &format!("SELECT j.id,j.created_at{from} ORDER BY j.created_at,j.id LIMIT ?"),
        Params::Positional(&args),
    )?;
    let page_len = rows.len().min(limit as usize);
    let ids = (0..page_len)
        .map(|i| {
            rows.value(i, "id")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)
        })
        .collect::<Result<Vec<_>>>()?;
    let ids_json = serde_json::to_string(&ids).map_err(|_| invalid("Invalid repair page"))?;
    if rows.len() > page_len {
        let updated = rows
            .value(page_len - 1, "created_at")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        result.cursor = Some(
            serde_json::to_string(&(updated, ids[page_len - 1]))
                .map_err(|_| invalid("Invalid repair cursor"))?,
        );
    }
    let dry = filter.is_some_and(|f| f.dry_run == Some(true));
    result.preview = ids
        .iter()
        .take(100)
        .filter_map(|id| match action {
            RepairAction::Requeue if dry => Some((*id).to_owned()),
            RepairAction::Requeue => None,
            _ => Some(format!("memory_jobs:{id}")),
        })
        .collect();
    if dry || ids.is_empty() {
        return Ok(result);
    }
    let actor_type = match data.audit.actor_type {
        JobRepairActor::Operator => "operator",
        JobRepairActor::Agent => "agent",
        JobRepairActor::Daemon => "daemon",
    };
    let snapshot = "json_object('id',id,'memory_id',memory_id,'document_id',document_id,'job_type',job_type,'status',status,'payload',payload,'result',result,'attempts',attempts,'max_attempts',max_attempts,'leased_at',leased_at,'completed_at',completed_at,'failed_at',failed_at,'error',error,'created_at',created_at,'updated_at',updated_at,'lease_token',lease_token,'lease_generation',lease_generation,'lease_expires_at',lease_expires_at,'settled_request_id',settled_request_id)";
    let now = permit.now();
    let reason = data.audit.reason.as_str();
    let actor = data.audit.actor.as_str();
    let id_arg = ids_json.as_str();
    match action {
        RepairAction::Requeue => {
            tx.execute("UPDATE memory_jobs SET status='pending',attempts=0,updated_at=?2,leased_at=NULL,lease_token=NULL,lease_expires_at=NULL,settled_request_id=NULL,failed_at=NULL,completed_at=NULL,lease_generation=lease_generation+1 WHERE id IN (SELECT value FROM json_each(?1))",Params::Positional(&[id_arg.into(), now.into()]))?;
        }
        RepairAction::Cancel => {
            tx.execute(&format!("INSERT INTO job_cancellations(id,source_table,source_id,status_before,payload_json,reason,actor,actor_type,created_at,request_id) SELECT lower(hex(randomblob(16))),'memory_jobs',id,status,{snapshot},?2,?3,?4,?5,?6 FROM memory_jobs WHERE id IN (SELECT value FROM json_each(?1))"),Params::Positional(&[id_arg.into(),reason.into(),actor.into(),actor_type.into(),now.into(),permit.request_id().into()]))?;
            tx.execute("UPDATE memory_jobs SET status='cancelled',updated_at=?2,leased_at=NULL,lease_token=NULL,lease_expires_at=NULL,settled_request_id=NULL,lease_generation=lease_generation+1 WHERE id IN (SELECT value FROM json_each(?1))",Params::Positional(&[id_arg.into(),now.into()]))?;
        }
        RepairAction::Prune => {
            tx.execute(&format!("INSERT INTO job_archive(id,source_table,source_id,status,payload_json,archived_at,archived_by,reason,created_at) SELECT lower(hex(randomblob(16))),'memory_jobs',id,status,{snapshot},?2,?3,?4,?2 FROM memory_jobs WHERE id IN (SELECT value FROM json_each(?1))"),Params::Positional(&[id_arg.into(),now.into(),actor.into(),reason.into()]))?;
            tx.execute(
                "DELETE FROM memory_jobs WHERE id IN (SELECT value FROM json_each(?))",
                Params::Positional(&[id_arg.into()]),
            )?;
        }
    }
    result.affected = page_len as u64;
    let message = match action {
        RepairAction::Requeue => format!("requeued {page_len} dead memory job(s) to pending"),
        RepairAction::Cancel => format!("cancelled {page_len} obsolete job(s)"),
        RepairAction::Prune => format!("pruned {page_len} terminal job(s)"),
    };
    tx.execute("INSERT INTO memory_history(id,memory_id,event,changed_by,reason,metadata,created_at,actor_type,request_id) VALUES(lower(hex(randomblob(16))),'system','none',?1,?2,json_object('repairAction',?3,'affected',?4,'message',?5),?6,?7,?8)",Params::Positional(&[actor.into(),reason.into(),action.label().into(),(page_len as i64).into(),message.into(),now.into(),actor_type.into(),permit.request_id().into()]))?;
    Ok(result)
}

macro_rules! job_repair {
    ($payload:ty, $authorize:ident, $apply:ident, $operation:ident) => {
        impl<'a> From<&'a $payload> for RepairInput<'a> {
            fn from(input: &'a $payload) -> Self {
                Self {
                    audit: &input.audit,
                    page: &input.page,
                    kind: input.kind.as_ref(),
                    filter: input.filter.as_ref(),
                    cutoff: input.cutoff.as_deref(),
                }
            }
        }
        pub(crate) fn $authorize(
            tx: &mut Tx<'_>,
            permit: &Permit,
            payload: &$payload,
        ) -> Result<()> {
            let input = RepairInput::from(payload);
            authorize_repair(permit, &input, RepairAction::$operation)?;
            repair_scope(tx, permit, &input, &mut String::new(), &mut Vec::new())
        }
        pub(crate) fn $apply(
            tx: &mut Tx<'_>,
            permit: &Permit,
            payload: &$payload,
        ) -> Result<JobRepairResult> {
            repair_jobs(
                tx,
                permit,
                &RepairInput::from(payload),
                RepairAction::$operation,
            )
        }
    };
}

job_repair!(
    RequeueDomainJobsPayload,
    authorize_requeue,
    requeue,
    Requeue
);
job_repair!(CancelDomainJobsPayload, authorize_cancel, cancel, Cancel);
job_repair!(PruneDomainJobsPayload, authorize_prune, prune, Prune);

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
    domain_registration!(
        Write,
        DomainWriteOperation,
        ApplyDocumentChunk,
        MemoryRevision,
        "domain_job",
        authorize_document_chunk,
        apply_document_chunk
    ),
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
    domain_registration!(
        Write,
        DomainWriteOperation,
        CancelDomainJobs,
        JobRepairResult,
        "operator_job",
        authorize_cancel,
        cancel
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RequeueDomainJobs,
        JobRepairResult,
        "operator_job",
        authorize_requeue,
        requeue
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        PruneDomainJobs,
        JobRepairResult,
        "operator_job",
        authorize_prune,
        prune
    ),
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
