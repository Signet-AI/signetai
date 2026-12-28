use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_parent::parent_kernels;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::isolation_admission::{CompartmentWriteScope, classifications_for_write_in_tx};
use crate::isolation_authorization::require_principal_in_tx;
use crate::isolation_scope::{Compartments, resolve_scope_in_tx};
use crate::{Error, Params, Result, Rows, Value};

mod board;

parent_kernels! {
    "job.applyDocumentChunk", apply_document_chunk_in_tx, ApplyDocumentChunkPayload, MemoryRevision, "job.applyDocumentChunk";
    "job.purgeDocument", purge_document_in_tx, DocumentDeletion, DomainProgress, "purge_document";
    "job.cancelBoardProjection", cancel_board_projection_in_tx, BoardProjectionDeletion, ChangedRows, "cancel_board_projection";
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
        let reads_compartment = match reader.compartments() {
            Compartments::All => true,
            Compartments::Only(ids) => compartment.is_none_or(|id| ids.contains(&id)),
        };
        let reads_project = reader.projects().is_none_or(|projects| {
            scope
                .project
                .as_ref()
                .is_some_and(|id| projects.contains(id))
        });
        if reads_compartment && reads_project {
            let rows = tx.query(
                "SELECT id,status FROM documents WHERE source_url=? AND status NOT IN ('failed','deleted') AND agent_id=? AND project IS ? AND compartment_id IS ? ORDER BY id LIMIT 1",
                Params::Positional(&[url.into(), scope.agent_id.as_str().into(), scope.project.as_deref().into(), compartment.into()]),
            )?;
            if let Some(id) = text(&rows, "id") {
                result.id = id;
                result.status = document_status(rows.first("status").and_then(Value::as_str))?;
                result.deduplicated = true;
            }
        }
    }
    if !result.deduplicated {
        tx.execute(
            "INSERT INTO documents(id,source_url,source_type,content_type,title,raw_content,status,connector_id,chunk_count,memory_count,metadata_json,agent_id,project,created_at,updated_at,author_user_id,compartment_id)
             VALUES(?,?,?,?,?,?,'queued',?,0,0,?,?,?,?,?,?,?)",
            Params::Positional(&[input.id.as_str().into(),url.into(),kind.into(),input.content_type.as_deref().into(),input.title.as_deref().into(),content.into(),input.connector_id.as_deref().into(),input.metadata_json.as_deref().into(),scope.agent_id.as_str().into(),scope.project.as_deref().into(),permit.now().into(),permit.now().into(),input.author.user_id.as_deref().into(),compartment.into()]),
        )?;
        if let Some(user) = input.author.user_id.as_deref() {
            tx.execute(
                "INSERT INTO audit_events(id,at,actor_user_id,actor_credential,action,target_kind,target_id,agent_id,outcome) VALUES(?,?,?,?,'document.created','document',?,?,'ok')",
                Params::Positional(&[format!("document.created:{}",input.id).into(),permit.now().into(),user.into(),input.author.credential.as_str().into(),input.id.as_str().into(),scope.agent_id.as_str().into()]),
            )?;
        }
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
        return Ok(None);
    };
    tx.execute(
        "UPDATE memory_jobs SET attempts=attempts+1 WHERE id=?",
        Params::Positional(&[id.as_str().into()]),
    )?;
    load_document(tx, &id)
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
    domain_registration!(AdvanceDocumentJob, ChangedRows, "domain_job"),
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
    domain_registration!(DeleteDocumentJob, ChangedRows, "domain_job"),
    domain_registration!(EnqueueHintJob, JobAdmission, "domain_job"),
    domain_registration!(LeaseHintJob, Option<HintLease>, "domain_job"),
    domain_registration!(RenewHintJob, ChangedRows, "domain_job"),
    domain_registration!(SettleHintJob, JobSettlement, "domain_job"),
    domain_registration!(ReleaseHintJob, JobSettlement, "domain_job"),
    domain_registration!(FailHintJob, JobSettlement, "domain_job"),
    domain_registration!(RecoverHintJobs, DomainProgress, "domain_job"),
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
