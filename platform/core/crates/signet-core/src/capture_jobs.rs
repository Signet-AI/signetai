use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_parent::parent_kernels;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::isolation_contract::{IsolationErrorCode, RequestedReach};
use crate::jobs::require_job_project;
use crate::{Error, Params, Result, Value};
use sha2::{Digest, Sha256};

parent_kernels! {
    "capture.purgeSession", purge_capture_session_in_tx, TranscriptDeletion, DomainProgress, "purge_capture_session", purge_session;
    "capture.requeueQuarantined", requeue_quarantined_in_tx, RequeueQuarantinedCapturesPayload, JobRepairResult, "requeue_quarantined", requeue_quarantined_parent;
}

fn purge_session(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &TranscriptDeletion,
) -> Result<DomainProgress> {
    validate_page(&input.page)?;
    let scope = permit.scope()?;
    let session = scope
        .session_key
        .as_deref()
        .ok_or(Error::AuthorityChanged)?;
    if session != input.session_key
        || session.starts_with("session:")
        || input.page.cursor.is_some()
        || input.admit_hard.is_some()
    {
        return Err(Error::AuthorityChanged);
    }
    require_job_project(permit, scope.project.as_deref())?;
    let generation = i64::try_from(input.generation).map_err(|_| Error::AuthorityChanged)?;
    let agent = scope.agent_id.as_str();
    let project = scope.project.as_deref();
    let receipt = tx.query(
        "SELECT hard FROM session_transcript_deletions WHERE agent_id=?1 AND session_key=?2
         AND generation=?3 AND receipt_generation=?3 AND project IS ?4 AND blocked=1 AND phase='cleanup'",
        Params::Positional(&[agent.into(), session.into(), generation.into(), project.into()]),
    )?;
    let hard = receipt
        .first("hard")
        .and_then(Value::as_i64)
        .ok_or(Error::AuthorityChanged)?
        == 1;
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    if !permit.transcript_purge() {
        use crate::isolation_contract::IsolationPermission::{Admin, Forget};
        crate::isolation_authorization::require_permission(
            actor,
            if hard { Admin } else { Forget },
        )?;
    }
    let rows = tx.query(
        "SELECT id,audit_path,project,compartment_id FROM transcript_capture_jobs
         WHERE agent_id=?1 AND session_key IN (?2,'session:'||?2)
           AND (project IS ?3 OR (?4 AND project IS NULL)) AND (?5 IS NULL OR compartment_id IS ?5)
         ORDER BY id LIMIT ?6",
        Params::Positional(&[
            agent.into(),
            session.into(),
            project.into(),
            i64::from(actor.allowed_projects().is_none()).into(),
            scope.compartment_id.into(),
            i64::from(input.page.limit + 1).into(),
        ]),
    )?;
    let limit = input.page.limit as usize;
    for index in 0..rows.len().min(limit) {
        let id = rows
            .value(index, "id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        permit.for_transcript_memory(
            tx,
            rows.value(index, "project")
                .and_then(Value::as_str)
                .map(str::to_owned),
            rows.value(index, "compartment_id").and_then(Value::as_i64),
        )?;
        if let Some(path) = rows
            .value(index, "audit_path")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
        {
            tx.execute(
                "INSERT OR IGNORE INTO session_transcript_delete_files(agent_id,session_key,generation,path) VALUES (?,?,?,?)",
                Params::Positional(&[agent.into(), session.into(), generation.into(), path.into()]),
            )?;
        }
        tx.execute(
            "DELETE FROM transcript_capture_jobs WHERE id=? AND agent_id=?",
            Params::Positional(&[id.into(), agent.into()]),
        )?;
    }
    Ok(maintenance_progress(&rows, input.page.limit, None))
}

fn authorize_retry_dead(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RetryDeadCapturePayload,
) -> Result<()> {
    if input.job_id.trim().is_empty()
        || input.job_id.len() > 4096
        || input.expected_reason.len() > 65536
    {
        return Err(Error::Invalid("Invalid capture retry input".into()));
    }
    let scope = permit.scope()?;
    require_job_project(permit, scope.project.as_deref())?;
    let row = tx.query(
        "SELECT EXISTS(SELECT 1 FROM session_transcript_deletions d
                     WHERE d.agent_id=j.agent_id AND d.session_key=j.session_key AND d.blocked<>0) AS blocked
         FROM transcript_capture_jobs j WHERE id=? AND agent_id=? AND project IS ? AND compartment_id IS ? AND session_key IS ?",
        Params::Positional(&[
            input.job_id.as_str().into(),
            scope.agent_id.as_str().into(),
            scope.project.as_deref().map_or(Value::Null, Value::from),
            scope.compartment_id.map_or(Value::Null, Value::from),
            scope.session_key.as_deref().map_or(Value::Null, Value::from),
        ]),
    )?;
    if row.is_empty() {
        return Err(Error::Isolation(IsolationErrorCode::NotFound));
    }
    if row.first("blocked").and_then(Value::as_i64) != Some(0) {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

fn retry_dead(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RetryDeadCapturePayload,
) -> Result<JobSettlement> {
    let job_id = input.job_id.as_str();
    let changed = tx.query(
        "UPDATE transcript_capture_jobs
         SET status='pending', attempts=0, error=NULL, failure_phase=NULL, next_attempt_at=NULL,
             lease_token=NULL, lease_expires_at=NULL, settled_request_id=NULL, updated_at=?
         WHERE id=? AND status='dead' AND error=? COLLATE BINARY RETURNING id",
        Params::Positional(&[
            permit.now().into(),
            job_id.into(),
            input.expected_reason.as_str().into(),
        ]),
    )?;
    if changed.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    restore_upload_receipts(tx, &permit.scope()?.agent_id, job_id)?;
    Ok(JobSettlement {
        job_id: input.job_id.clone(),
        status: DomainJobStatus::Pending,
        next_attempt_at: None,
        reason: None,
    })
}

fn restore_upload_receipts(tx: &mut Tx<'_>, agent_id: &str, job_id: &str) -> Result<()> {
    for statement in [
        "UPDATE hook_transcript_receipts SET result_json=json_remove(json_set(result_json,'$.queued',json('true')),'$.captureFailed') WHERE agent_id=? AND json_extract(result_json,'$.transcriptCaptureJobId')=?",
        "UPDATE hook_transcript_uploads SET result_json=json_remove(json_set(result_json,'$.queued',json('true')),'$.captureFailed') WHERE agent_id=? AND json_extract(result_json,'$.transcriptCaptureJobId')=?",
    ] {
        tx.execute(
            statement,
            Params::Positional(&[agent_id.into(), job_id.into()]),
        )?;
    }
    Ok(())
}

fn authorize_recovery(_: &mut Tx<'_>, _: &Permit, input: &RecoverCaptureJobsPayload) -> Result<()> {
    validate_page(&input.page)
}

fn validate_page(page: &DomainPage) -> Result<()> {
    if !(1..=64).contains(&page.limit)
        || page
            .cursor
            .as_ref()
            .is_some_and(|cursor| cursor.is_empty() || cursor.len() > 4096)
    {
        return Err(Error::Invalid("Invalid capture maintenance page".into()));
    }
    Ok(())
}

fn page_params(permit: &Permit, page: &DomainPage) -> Result<Vec<Value>> {
    let scope = match permit.scope_or_workspace()? {
        None => [Value::Null, Value::Null, Value::Null, Value::Null],
        Some(scope) => [
            scope.agent_id.as_str().into(),
            scope.project.as_deref().map_or(Value::Null, Value::from),
            scope.compartment_id.map_or(Value::Null, Value::from),
            scope
                .session_key
                .as_deref()
                .map_or(Value::Null, Value::from),
        ],
    };
    let mut params = Vec::from(scope);
    params.extend([
        page.cursor.as_deref().map_or(Value::Null, Value::from),
        i64::from(page.limit + 1).into(),
    ]);
    Ok(params)
}

fn authorize_scrub(_: &mut Tx<'_>, _: &Permit, input: &ScrubCaptureJobsPayload) -> Result<()> {
    validate_page(&input.page)?;
    if let Some(cutoff) = &input.cutoff {
        chrono::DateTime::parse_from_rfc3339(cutoff)
            .map_err(|_| Error::Invalid("Invalid capture scrub cutoff".into()))?;
    }
    Ok(())
}

fn scrub(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ScrubCaptureJobsPayload,
) -> Result<DomainProgress> {
    let mut params = page_params(permit, &input.page)?;
    params.push(input.cutoff.as_deref().map_or(Value::Null, Value::from));
    let ids = tx.query(
        "SELECT id FROM transcript_capture_jobs
         WHERE status='completed' AND (length(CAST(transcript AS BLOB))>0 OR raw_transcript IS NOT NULL)
           AND (?1 IS NULL OR (agent_id=?1 AND project IS ?2 AND compartment_id IS ?3 AND session_key IS ?4))
           AND (?5 IS NULL OR id>?5) AND (?7 IS NULL OR julianday(completed_at)<=julianday(?7))
         ORDER BY id LIMIT ?6",
        Params::Positional(&params),
    )?;
    let limit = input.page.limit as usize;
    let mut last = None;
    for idx in 0..ids.len().min(limit) {
        let id = ids
            .value(idx, "id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        tx.execute(
            "UPDATE transcript_capture_jobs SET transcript='', raw_transcript=NULL, updated_at=? WHERE id=?",
            Params::Positional(&[permit.now().into(), id.into()]),
        )?;
        last = Some(id);
    }
    Ok(maintenance_progress(&ids, input.page.limit, last))
}

fn maintenance_progress(
    rows: &crate::storage::Rows,
    limit: u32,
    last: Option<&str>,
) -> DomainProgress {
    let complete = rows.len() <= limit as usize;
    DomainProgress {
        changed: if complete { rows.len() as u32 } else { limit },
        cursor: last.filter(|_| !complete).map(str::to_owned),
        complete,
    }
}

pub(crate) fn relabel_job(tx: &mut Tx<'_>, rowid: i64, compartment: Option<i64>) -> Result<()> {
    tx.execute(
        "UPDATE transcript_capture_jobs SET compartment_id=?1,
         status=CASE WHEN status='processing' THEN 'pending' ELSE status END,
         attempts=CASE WHEN status='processing' THEN MAX(0,attempts-1) ELSE attempts END,
         lease_token=NULL,lease_expires_at=NULL,settled_request_id=NULL
         WHERE rowid=?2 AND compartment_id IS NOT ?1",
        Params::Positional(&[compartment.into(), rowid.into()]),
    )?;
    Ok(())
}

fn recover(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RecoverCaptureJobsPayload,
) -> Result<DomainProgress> {
    let params = page_params(permit, &input.page)?;
    let rows = tx.query(
        "SELECT id, attempts, max_attempts, error FROM transcript_capture_jobs j
         WHERE status='processing'
           AND agent_id<>'' AND (?1 IS NULL OR (agent_id=?1 AND project IS ?2 AND compartment_id IS ?3 AND session_key IS ?4))
           AND (?5 IS NULL OR id>?5)
           AND NOT EXISTS(SELECT 1 FROM agent_write_fence f WHERE f.agent_id=j.agent_id)
           AND NOT EXISTS(SELECT 1 FROM session_transcript_deletions d WHERE d.agent_id=j.agent_id AND d.session_key=j.session_key AND d.blocked<>0)
         ORDER BY id LIMIT ?6",
        Params::Positional(&params),
    )?;
    let limit = input.page.limit as usize;
    let mut last = None;
    for idx in 0..rows.len().min(limit) {
        let text = |key| rows.value(idx, key).and_then(Value::as_str);
        let id = text("id").ok_or(Error::AuthorityChanged)?;
        let crashes = text("error")
            .and_then(|error| error.strip_prefix("crashed_daemon ("))
            .and_then(|error| error.split_once('/'))
            .and_then(|(count, _)| count.parse::<u32>().ok())
            .unwrap_or(0)
            .saturating_add(1);
        let quarantined = crashes >= 2
            || rows.value(idx, "attempts").and_then(Value::as_i64)
                >= rows.value(idx, "max_attempts").and_then(Value::as_i64);
        let status = if quarantined { "quarantined" } else { "failed" };
        let suffix = if quarantined {
            "; quarantined until an operator retries it"
        } else {
            ""
        };
        let reason = format!(
            "crashed_daemon ({crashes}/2): the daemon exited while this capture was processing{suffix}"
        );
        tx.execute(
            "UPDATE transcript_capture_jobs SET status=?, error=?, updated_at=?, next_attempt_at=NULL, lease_token=NULL, lease_expires_at=NULL, settled_request_id=NULL WHERE id=?",
            Params::Positional(&[status.into(), reason.into(), permit.now().into(), id.into()]),
        )?;
        last = Some(id);
    }
    Ok(maintenance_progress(&rows, input.page.limit, last))
}

fn authorize_lease(_: &mut Tx<'_>, _: &Permit, input: &LeaseCaptureJobPayload) -> Result<()> {
    if input.lease.token.trim().is_empty() || input.lease.token.len() > 4096 {
        return Err(Error::Invalid("Invalid capture lease".into()));
    }
    Ok(())
}

fn parse_time(time: &str) -> Result<chrono::DateTime<chrono::FixedOffset>> {
    chrono::DateTime::parse_from_rfc3339(time)
        .map_err(|_| Error::Invalid("Invalid capture time".into()))
}

fn lease(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &LeaseCaptureJobPayload,
) -> Result<Option<CaptureLease>> {
    let duration = parse_time(&input.lease.expires_at)? - parse_time(permit.now())?;
    if duration <= chrono::TimeDelta::zero() || duration > chrono::TimeDelta::minutes(30) {
        return Err(Error::Invalid("Invalid capture lease duration".into()));
    }
    let scope = match permit.target() {
        DomainTarget::Agent { scope } => Some(scope),
        DomainTarget::Workspace => None,
        DomainTarget::Memory { .. } => return Err(Error::AuthorityChanged),
    };
    promote(
        tx,
        permit,
        &PromoteDeferredCapturesPayload {
            page: DomainPage {
                limit: 32,
                cursor: None,
            },
        },
    )?;
    let rows = tx.query(
        "WITH candidate AS (
           SELECT j.id FROM transcript_capture_jobs j
           WHERE j.agent_id<>'' AND j.attempts<j.max_attempts
             AND (?4 IS NULL OR (j.agent_id=?4 AND j.project IS ?5 AND j.compartment_id IS ?6 AND j.session_key IS ?7))
             AND (j.next_attempt_at IS NULL OR julianday(j.next_attempt_at)<=julianday(?1))
             AND (j.status='pending' OR (j.status='failed' AND (j.next_attempt_at IS NOT NULL
               OR instr(j.error,'crashed_daemon (')=1
               OR (julianday(?1)-julianday(j.updated_at))*86400000>=MIN(60000,1000<<MIN(j.attempts,6)))))
             AND (NOT (COALESCE(j.source_identity,'')>='live-index:' AND COALESCE(j.source_identity,'')<'live-index;') OR MIN(
               julianday(j.updated_at)+(CASE WHEN j.ended_at IS NULL THEN 30 ELSE 2 END)/86400.0,
               julianday(j.created_at)+60/86400.0)<=julianday(?1))
             AND NOT EXISTS(SELECT 1 FROM agent_write_fence f WHERE f.agent_id=j.agent_id)
             AND NOT EXISTS(SELECT 1 FROM session_transcript_deletions d WHERE d.agent_id=j.agent_id AND d.session_key=j.session_key AND d.blocked<>0)
             AND NOT (COALESCE(j.source_identity,'')>='live-turns:' AND COALESCE(j.source_identity,'')<'live-turns;' AND EXISTS (
               SELECT 1 FROM transcript_capture_jobs earlier
               WHERE earlier.agent_id=j.agent_id AND earlier.session_key IS j.session_key
                 AND earlier.source_identity>='live-turns:' AND earlier.source_identity<'live-turns;'
                 AND (earlier.created_at,earlier.id)<(j.created_at,j.id)
                 AND (earlier.status IN ('processing','deferred') OR (earlier.status IN ('pending','failed') AND earlier.attempts<earlier.max_attempts))))
           ORDER BY CASE
             WHEN j.source_identity>='live-turns:' AND j.source_identity<'live-turns;'
             AND NOT EXISTS (SELECT 1 FROM transcript_capture_jobs bulk
               WHERE bulk.agent_id=j.agent_id AND bulk.session_key IS j.session_key
                 AND NOT (bulk.source_identity>='live-turns:' AND bulk.source_identity<'live-turns;')
                 AND NOT (bulk.source_identity>='live-index:' AND bulk.source_identity<'live-index;')
                 AND bulk.created_at<=j.created_at
                 AND (bulk.status='processing' OR (bulk.status IN ('pending','failed') AND bulk.attempts<bulk.max_attempts)))
             THEN 0 ELSE 1 END, j.created_at, j.id LIMIT 1
         ) UPDATE transcript_capture_jobs
         SET status='processing', attempts=attempts+1, updated_at=?1, next_attempt_at=NULL, failure_phase=NULL,
             source_identity=COALESCE(NULLIF(source_identity,''),'legacy:'||id),
             lifecycle_token=COALESCE(NULLIF(lifecycle_token,''),lower(hex(randomblob(16)))),
             lease_token=?2, lease_expires_at=?3, lease_generation=lease_generation+1, settled_request_id=NULL,
             error=CASE WHEN instr(error,'crashed_daemon (')=1 THEN error ELSE NULL END
         WHERE id=(SELECT id FROM candidate) RETURNING id",
        Params::Positional(&[
            permit.now().into(), input.lease.token.as_str().into(), input.lease.expires_at.as_str().into(),
            scope.map(|s|s.agent_id.as_str()).into(), scope.and_then(|s|s.project.as_deref()).into(),
            scope.and_then(|s|s.compartment_id).into(), scope.and_then(|s|s.session_key.as_deref()).into(),
        ]),
    )?;
    let Some(id) = rows.first("id").and_then(Value::as_str) else {
        return Ok(None);
    };
    load_lease(tx, id).map(Some)
}

fn capture_witness<'a>(permit: &'a Permit<'_>) -> Result<&'a LeaseWitness> {
    match permit.continuation() {
        Some(DomainContinuation::Capture { lease, .. }) => Ok(lease),
        _ => Err(Error::AuthorityChanged),
    }
}

fn rehydrate_lease(tx: &mut Tx<'_>, permit: &Permit) -> Result<Option<CaptureLease>> {
    load_lease(tx, &capture_witness(permit)?.job_id).map(Some)
}

fn load_lease(tx: &mut Tx<'_>, id: &str) -> Result<CaptureLease> {
    let row = tx.query(
        "SELECT id, agent_id, project, compartment_id, session_key, source_identity, source_sha256, source_size_bytes,
         source_mtime_ms, lifecycle_token, lease_token, lease_generation, harness, session_id, transcript,
         raw_transcript, transcript_path, captured_at, ended_at, attempts, max_attempts, completed_at
         FROM transcript_capture_jobs WHERE id=? AND status='processing'",
        Params::Positional(&[id.into()]),
    )?;
    let text = |key| row.first(key).and_then(Value::as_str).map(str::to_owned);
    let required = |key| text(key).ok_or(Error::AuthorityChanged);
    let integer = |key| row.first(key).and_then(Value::as_i64);
    let unsigned = |key| integer(key).and_then(|n| u64::try_from(n).ok());
    let count = |key| {
        unsigned(key)
            .and_then(|n| u32::try_from(n).ok())
            .ok_or(Error::AuthorityChanged)
    };
    let scope = DomainScope {
        agent_id: required("agent_id")?,
        project: text("project"),
        compartment_id: integer("compartment_id"),
        session_key: text("session_key"),
    };
    let source = CaptureSourceVersion {
        source_sha256: text("source_sha256"),
        source_size_bytes: unsigned("source_size_bytes"),
        source_mtime_ms: row.first("source_mtime_ms").and_then(|v| match v {
            Value::Real(n) => Some(*n),
            Value::Integer(n) => Some(*n as f64),
            _ => None,
        }),
    };
    let lifecycle_token = required("lifecycle_token")?;
    let target_id = required("source_identity")?;
    Ok(CaptureLease {
        lease: LeaseWitness {
            job_id: id.into(),
            lease_token: required("lease_token")?,
            target_id: target_id.clone(),
            generation: unsigned("lease_generation").ok_or(Error::AuthorityChanged)?,
        },
        capture: CaptureJobRow {
            id: id.into(),
            agent_id: scope.agent_id.clone(),
            project: scope.project.clone(),
            session_key: scope.session_key.clone(),
            harness: required("harness")?,
            session_id: required("session_id")?,
            transcript: required("transcript")?,
            raw_transcript: text("raw_transcript").unwrap_or_default(),
            transcript_path: text("transcript_path"),
            source_identity: Some(target_id),
            source_sha256: source.source_sha256.clone(),
            source_size_bytes: source.source_size_bytes,
            source_mtime_ms: source.source_mtime_ms,
            captured_at: required("captured_at")?,
            ended_at: text("ended_at"),
            attempts: count("attempts")?,
            max_attempts: count("max_attempts")?,
            previously_completed: text("completed_at").is_some(),
            lifecycle_token: lifecycle_token.clone(),
        },
        scope,
        source,
        lifecycle_token,
    })
}

fn authorize_release(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ReleaseCaptureJobPayload,
) -> Result<()> {
    authorize_settlement(tx, permit, input)?;
    if let Some(at) = &input.retry_at {
        parse_time(at)?;
    }
    if input
        .reason
        .as_ref()
        .is_some_and(|reason| reason.len() > 65536)
    {
        return Err(Error::Invalid("Invalid capture obstruction reason".into()));
    }
    Ok(())
}

fn release(tx: &mut Tx<'_>, permit: &Permit, input: &ReleaseCaptureJobPayload) -> Result<u32> {
    if let Some(at) = &input.retry_at {
        let duration = parse_time(at)? - parse_time(permit.now())?;
        if duration <= chrono::TimeDelta::zero() || duration > chrono::TimeDelta::minutes(30) {
            return Err(Error::Invalid("Invalid capture retry delay".into()));
        }
    }
    let id = &capture_witness(permit)?.job_id;
    tx.execute(
        "UPDATE transcript_capture_jobs SET status='pending', attempts=MAX(attempts-1,0), updated_at=?1,
         next_attempt_at=?2, failure_phase=CASE WHEN ?3 IS NOT NULL THEN 'pre_processing' WHEN ?2 IS NOT NULL THEN 'lock_contention' END,
         error=CASE WHEN instr(error,'crashed_daemon (')=1 THEN error ELSE ?3 END,
         lease_token=NULL, lease_expires_at=NULL WHERE id=?4",
        Params::Positional(&[permit.now().into(), input.retry_at.as_deref().into(), input.reason.as_deref().into(), id.as_str().into()]),
    )?;
    Ok(1)
}

fn authorize_settlement<T>(tx: &mut Tx<'_>, permit: &Permit, _: &T) -> Result<()> {
    let Some(session) = permit.scope()?.session_key.as_deref() else {
        return Ok(());
    };
    if !tx.query(
        "SELECT 1 FROM session_transcript_deletions WHERE agent_id=? AND session_key=? AND blocked<>0",
        Params::Positional(&[permit.scope()?.agent_id.as_str().into(), session.into()]),
    )?.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

fn authorize_defer(tx: &mut Tx<'_>, permit: &Permit, input: &DeferCaptureJobPayload) -> Result<()> {
    authorize_release(
        tx,
        permit,
        &ReleaseCaptureJobPayload {
            reason: input.reason.clone(),
            retry_at: input.retry_at.clone(),
        },
    )
}

fn defer(tx: &mut Tx<'_>, permit: &Permit, input: &DeferCaptureJobPayload) -> Result<u32> {
    release(
        tx,
        permit,
        &ReleaseCaptureJobPayload {
            reason: input.reason.clone(),
            retry_at: input.retry_at.clone(),
        },
    )
}

fn drop_capture(tx: &mut Tx<'_>, permit: &Permit, _: &DropCaptureJobPayload) -> Result<u32> {
    tx.execute(
        "DELETE FROM transcript_capture_jobs WHERE id=?",
        Params::Positional(&[capture_witness(permit)?.job_id.as_str().into()]),
    )?;
    Ok(1)
}

fn fail(tx: &mut Tx<'_>, permit: &Permit, input: &FailCaptureJobPayload) -> Result<u32> {
    let id = capture_witness(permit)?.job_id.as_str();
    let now = permit.now();
    let changed = tx.query(
        "UPDATE transcript_capture_jobs SET status=CASE WHEN ?1 OR attempts>=max_attempts THEN 'dead' ELSE 'failed' END,
         error=substr(?2,1,2000), updated_at=?3, failure_phase='processing', lease_token=NULL, lease_expires_at=NULL,
         next_attempt_at=CASE WHEN NOT (?1 OR attempts>=max_attempts)
           THEN strftime('%Y-%m-%dT%H:%M:%fZ',?3,'+'||MIN(60,1<<MIN(attempts,6))||' seconds') END
         WHERE id=?4 RETURNING status",
        Params::Positional(&[i64::from(input.terminal).into(), input.error.as_str().into(), now.into(), id.into()]),
    )?;
    if changed.first("status").and_then(Value::as_str) == Some("dead") {
        settle_upload(tx, &permit.scope()?.agent_id, id, true)?;
    }
    Ok(1)
}

fn authorize_finish(_: &mut Tx<'_>, permit: &Permit, _: &FinishCaptureJobPayload) -> Result<()> {
    capture_witness(permit).map(|_| ())
}

fn finish(tx: &mut Tx<'_>, permit: &Permit, input: &FinishCaptureJobPayload) -> Result<u32> {
    let id = capture_witness(permit)?.job_id.as_str();
    let scope = permit.scope()?;
    let outcome = &input.outcome;
    if outcome.supersedes_live_index == Some(true)
        && let Some(session) = &scope.session_key
    {
        tx.execute(
            "DELETE FROM transcript_capture_jobs WHERE agent_id=?1 AND session_key=?2 AND source_identity='live-index:'||?2
             AND project IS ?4 AND compartment_id IS ?5
             AND id<>?3 AND status<>'processing' AND updated_at<(SELECT updated_at FROM transcript_capture_jobs WHERE id=?3)",
            Params::Positional(&[scope.agent_id.as_str().into(), session.as_str().into(), id.into(), scope.project.as_deref().into(), scope.compartment_id.into()]),
        )?;
    }
    tx.execute(
        "UPDATE transcript_capture_jobs SET status='completed', completed_at=?1, updated_at=?1, error=NULL, transcript='',
         raw_transcript=NULL, audit_path=?2, source_format=?3, source_sha256=?4, source_size_bytes=?5, source_mtime_ms=?6,
         failure_phase=NULL, next_attempt_at=NULL, lease_token=NULL, lease_expires_at=NULL WHERE id=?7",
        Params::Positional(&[
            permit.now().into(), outcome.audit_path.as_deref().into(), outcome.source_format.as_deref().into(),
            outcome.source_sha256.as_str().into(), outcome.source_size_bytes.map(i64::try_from).transpose()
                .map_err(|_| Error::Invalid("Invalid capture source size".into()))?.into(),
            outcome.source_mtime_ms.map_or(Value::Null, Value::Real), id.into(),
        ]),
    )?;
    settle_upload(tx, &scope.agent_id, id, false)?;
    tx.execute(
        "DELETE FROM transcript_capture_jobs WHERE id=? AND (source_identity LIKE 'live-turns:%' OR source_identity LIKE 'live-index:%')",
        Params::Positional(&[id.into()]),
    )?;
    Ok(1)
}

fn settle_upload(tx: &mut Tx<'_>, agent: &str, job: &str, dead: bool) -> Result<u32> {
    let args = [agent.into(), job.into()];
    if dead {
        for sql in [
            "UPDATE hook_transcript_receipts SET result_json=json_set(result_json,'$.queued',json('false'),'$.captureFailed',json('true')) WHERE agent_id=? AND json_extract(result_json,'$.transcriptCaptureJobId')=?",
            "UPDATE hook_transcript_uploads SET result_json=json_set(result_json,'$.queued',json('false'),'$.captureFailed',json('true')) WHERE agent_id=? AND json_extract(result_json,'$.transcriptCaptureJobId')=?",
        ] {
            tx.execute(sql, Params::Positional(&args))?;
        }
        let proof = tx.query(
            "SELECT substr(CAST(t.content AS BLOB),1,h.size_bytes) AS content,h.size_bytes,h.sha256
             FROM hook_transcript_heads h JOIN hook_transcript_uploads u ON u.agent_id=h.agent_id AND u.id=h.upload_id
             JOIN session_transcripts t ON t.agent_id=h.agent_id AND t.session_key=h.session_key
             WHERE h.agent_id=? AND json_extract(u.result_json,'$.transcriptCaptureJobId')=? LIMIT 1",
            Params::Positional(&args),
        )?;
        let Some(Value::Blob(bytes)) = proof.first("content") else {
            return Ok(0);
        };
        let size = proof
            .first("size_bytes")
            .and_then(Value::as_i64)
            .and_then(|n| usize::try_from(n).ok());
        let mut digest = Sha256::new();
        digest.update(bytes);
        if size == bytes.len().checked_add(1) {
            digest.update(b"\n");
        } else if size != Some(bytes.len()) {
            return Ok(0);
        }
        let hash = format!("{:x}", digest.finalize());
        if proof.first("sha256").and_then(Value::as_str) != Some(&hash) {
            return Ok(0);
        }
    }
    let uploads = tx.query(
        "SELECT id FROM hook_transcript_uploads u WHERE agent_id=? AND json_extract(result_json,'$.transcriptCaptureJobId')=?
           AND storage_state='consumed' AND (reserved_bytes>0 OR NOT EXISTS (
             SELECT 1 FROM hook_transcript_heads h WHERE h.agent_id=u.agent_id AND h.upload_id=u.id AND h.closed=0
           )) ORDER BY id LIMIT 16",
        Params::Positional(&args),
    )?;
    for idx in 0..uploads.len() {
        let id = uploads
            .value(idx, "id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        for sql in [
            "DELETE FROM hook_transcript_chunks WHERE agent_id=? AND file_id=?",
            "UPDATE hook_transcript_uploads SET reserved_bytes=0 WHERE agent_id=? AND id=?",
            "DELETE FROM hook_transcript_uploads WHERE agent_id=? AND id=? AND NOT EXISTS (
              SELECT 1 FROM hook_transcript_heads h WHERE h.agent_id=hook_transcript_uploads.agent_id AND h.upload_id=hook_transcript_uploads.id AND h.closed=0)",
        ] {
            tx.execute(sql, Params::Positional(&[agent.into(), id.into()]))?;
        }
    }
    u32::try_from(uploads.len()).map_err(|_| Error::AuthorityChanged)
}

fn authorize_upload_page(
    _: &mut Tx<'_>,
    _: &Permit,
    input: &SettleCaptureUploadPayload,
) -> Result<()> {
    validate_page(&input.page)?;
    if let Some(at) = &input.idle_before {
        parse_time(at)?;
    }
    Ok(())
}

fn reconcile_uploads(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SettleCaptureUploadPayload,
) -> Result<DomainProgress> {
    let scope = match permit.target() {
        DomainTarget::Agent { scope } => Some(scope),
        DomainTarget::Workspace => None,
        DomainTarget::Memory { .. } => return Err(Error::AuthorityChanged),
    };
    let rows = tx.query(
        "SELECT u.id,u.agent_id,u.session_key,j.id AS job_id,j.status,
          (?2 IS NOT NULL AND julianday(u.updated_at)<=julianday(?2) AND h.closed=0 AND j.status='completed') AS idle
         FROM hook_transcript_uploads u JOIN transcript_capture_jobs j ON j.agent_id=u.agent_id AND j.id=json_extract(u.result_json,'$.transcriptCaptureJobId')
         LEFT JOIN hook_transcript_heads h ON h.agent_id=u.agent_id AND h.upload_id=u.id AND h.session_key=u.session_key
         WHERE u.id>?1 AND u.storage_state='consumed' AND j.status IN ('completed','dead')
           AND (?3 IS NULL OR (j.agent_id=?3 AND j.project IS ?4 AND j.compartment_id IS ?5 AND j.session_key IS ?6))
           AND NOT EXISTS (SELECT 1 FROM agent_write_fence f WHERE f.agent_id=j.agent_id)
           AND NOT EXISTS (SELECT 1 FROM session_transcript_deletions d WHERE d.agent_id=j.agent_id AND d.session_key=j.session_key AND d.blocked<>0)
           AND (j.status<>'dead' OR json_extract(u.result_json,'$.captureFailed') IS NOT 1)
           AND (u.reserved_bytes>0 OR h.closed IS NOT 0 OR
             (?2 IS NOT NULL AND julianday(u.updated_at)<=julianday(?2) AND j.status='completed'))
         ORDER BY u.id LIMIT ?7",
        Params::Positional(&[input.page.cursor.as_deref().unwrap_or("").into(),input.idle_before.as_deref().into(),
          scope.map(|s|s.agent_id.as_str()).into(),scope.and_then(|s|s.project.as_deref()).into(),
          scope.and_then(|s|s.compartment_id).into(),scope.and_then(|s|s.session_key.as_deref()).into(),i64::from(input.page.limit).into()]),
    )?;
    let mut changed = 0;
    let mut cursor = None;
    for i in 0..rows.len() {
        let text = |column| {
            rows.value(i, column)
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)
        };
        let id = text("id")?;
        let agent = text("agent_id")?;
        let session = text("session_key")?;
        if rows.value(i, "idle").and_then(Value::as_i64) == Some(1) {
            tx.execute("UPDATE session_transcripts SET completed_at=?3,updated_at=?3 WHERE agent_id=?1 AND session_key=?2 AND completed_at IS NULL",
                Params::Positional(&[agent.into(),session.into(),permit.now().into()]))?;
            tx.execute("UPDATE session_transcript_deletions SET ended=1,pending_start=0,lifecycle_intent_seq=MAX(lifecycle_intent_seq,
                CAST(ROUND((julianday(?3)-2440587.5)*86400000) AS INTEGER)*1024)+1 WHERE agent_id=?1 AND session_key=?2",
                Params::Positional(&[agent.into(),session.into(),permit.now().into()]))?;
            tx.execute("UPDATE hook_transcript_heads SET closed=1 WHERE agent_id=?1 AND session_key=?2 AND upload_id=?3",
                Params::Positional(&[agent.into(),session.into(),id.into()]))?;
        }
        changed += settle_upload(tx, agent, text("job_id")?, text("status")? == "dead")?;
        cursor = Some(id.to_owned());
    }
    let complete = rows.len() < input.page.limit as usize;
    Ok(DomainProgress {
        changed,
        cursor: if complete { None } else { cursor },
        complete,
    })
}

fn authorize_enqueue(
    _: &mut Tx<'_>,
    permit: &Permit,
    payload: &EnqueueCaptureJobPayload,
) -> Result<()> {
    let scope = permit.scope()?;
    require_job_project(permit, scope.project.as_deref())?;
    let p = &payload.prepared;
    let input = &p.input;
    if input.agent_id != scope.agent_id
        || input.session_key != scope.session_key
        || input.project != scope.project
    {
        return Err(Error::AuthorityChanged);
    }
    if p.id.trim().is_empty()
        || p.id.len() > 512
        || p.source_identity.trim().is_empty()
        || p.source_identity.len() > 4096
        || p.source_identity.starts_with("live-turns:")
        || p.source_identity.starts_with("live-index:")
        || !(1..=20).contains(&p.max_attempts)
        || input.harness.trim().is_empty()
        || input.session_id.trim().is_empty()
        || input.upload.is_some()
        || p.source
            .as_ref()
            .is_some_and(|source| source.path.starts_with("signet-upload:"))
    {
        return Err(Error::Invalid("Invalid snapshot capture enqueue".into()));
    }
    parse_time(&input.captured_at)?;
    parse_time(&p.created_at)?;
    Ok(())
}

fn enqueue_snapshot(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &EnqueueCaptureJobPayload,
) -> Result<Option<String>> {
    let mut scope = permit.scope()?.clone();
    let p = &payload.prepared;
    let session = scope.session_key.as_deref().unwrap_or(&p.input.session_id);
    if !capture_session_open(tx, &scope.agent_id, session, &p.input.captured_at, false)? {
        return Ok(None);
    }
    scope.compartment_id = tx.portable_compartment(
        &crate::compartments::CompartmentWriteScope {
            agent_id: &scope.agent_id,
            session_key: scope.session_key.as_deref(),
            parent_compartment: scope.compartment_id,
            principal_user_id: permit
                .principal()
                .and_then(|authority| authority.audience_user()),
            ..Default::default()
        },
        permit.now(),
    )?;
    enqueue_row(tx, &scope, p)
}

fn authorize_hook_enqueue(
    _: &mut Tx<'_>,
    permit: &Permit,
    payload: &EnqueueHookCapturePayload,
) -> Result<()> {
    let scope = permit.scope()?;
    require_job_project(permit, scope.project.as_deref())?;
    let p = &payload.prepared;
    let input = &p.input;
    let upload = input.upload.as_ref().ok_or(Error::AuthorityChanged)?;
    let source = p.source.as_ref().ok_or(Error::AuthorityChanged)?;
    if input.agent_id != scope.agent_id
        || input.session_key != scope.session_key
        || input.project != scope.project
        || upload.agent_id != scope.agent_id
        || Some(upload.session_key.as_str()) != scope.session_key.as_deref()
        || upload.harness != input.harness
        || source.path != format!("signet-upload:{}", upload.file_id)
        || p.source_identity.starts_with("live-turns:")
        || p.source_identity.starts_with("live-index:")
        || !(1..=20).contains(&p.max_attempts)
        || p.id.trim().is_empty()
        || p.source_identity.trim().is_empty()
    {
        return Err(Error::AuthorityChanged);
    }
    parse_time(&input.captured_at)?;
    parse_time(&p.created_at)?;
    Ok(())
}

fn enqueue_hook(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &EnqueueHookCapturePayload,
) -> Result<Option<String>> {
    let mut scope = permit.scope()?.clone();
    let p = &payload.prepared;
    let upload = p.input.upload.as_ref().ok_or(Error::AuthorityChanged)?;
    let source = p.source.as_ref().ok_or(Error::AuthorityChanged)?;
    let sha = p.source_sha256.as_deref().ok_or(Error::AuthorityChanged)?;
    let bind = [
        upload.file_id.as_str().into(),
        upload.agent_id.as_str().into(),
        upload.principal_id.as_str().into(),
        upload.credential_kind.as_str().into(),
        upload.credential_id.as_str().into(),
        upload.harness.as_str().into(),
        upload.session_key.as_str().into(),
    ];
    let rows = tx.query("SELECT u.storage_state,u.result_json,u.boundary,u.base_offset,u.base_sha256,u.sha256,u.upload_size,u.upload_generation,
      h.generation AS head_generation,h.upload_id AS head_upload_id,h.size_bytes AS head_size,h.sha256 AS head_sha,h.principal_id AS head_principal,h.harness AS head_harness
      FROM hook_transcript_uploads u LEFT JOIN hook_transcript_heads h ON h.agent_id=u.agent_id AND h.session_key=u.session_key
      WHERE u.id=?1 AND u.agent_id=?2 AND u.principal_id=?3 AND u.credential_kind=?4 AND u.credential_id=?5 AND u.harness=?6 AND u.session_key=?7",
      Params::Positional(&bind))?;
    let text = |name| rows.first(name).and_then(Value::as_str);
    let int = |name| rows.first(name).and_then(Value::as_i64);
    if let Some(receipt) = text("result_json") {
        let receipt: serde_json::Value =
            serde_json::from_str(receipt).map_err(|_| Error::AuthorityChanged)?;
        return Ok(receipt
            .get("transcriptCaptureJobId")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned));
    }
    let base = int("base_offset").ok_or(Error::AuthorityChanged)?;
    let size = int("upload_size")
        .and_then(|n| n.checked_add(base))
        .ok_or(Error::AuthorityChanged)?;
    let generation = int("head_generation")
        .unwrap_or(0)
        .checked_add(1)
        .ok_or(Error::AuthorityChanged)?;
    if text("storage_state") != Some("sealed")
        || Some(source.size_bytes) != u64::try_from(size).ok()
        || source.mtime_ms != generation as f64
        || (base == 0 && text("sha256") != Some(sha))
        || (base > 0 && (int("head_size") != Some(base) || text("head_sha") != text("base_sha256")))
        || int("head_generation").is_some()
            && (text("head_principal") != Some(upload.principal_id.as_str())
                || text("head_harness") != Some(upload.harness.as_str()))
        || p.snapshot_base_id
            .as_deref()
            .is_some_and(|expected| text("head_upload_id") != Some(expected))
    {
        return Err(Error::AuthorityChanged);
    }
    if !capture_session_open(
        tx,
        &scope.agent_id,
        &upload.session_key,
        &p.input.captured_at,
        false,
    )? {
        return Ok(None);
    }
    scope.compartment_id = tx.portable_compartment(
        &crate::compartments::CompartmentWriteScope {
            agent_id: &scope.agent_id,
            session_key: scope.session_key.as_deref(),
            parent_compartment: scope.compartment_id,
            principal_user_id: permit
                .principal()
                .and_then(|authority| authority.audience_user()),
            ..Default::default()
        },
        permit.now(),
    )?;
    let id = enqueue_row(tx, &scope, p)?.ok_or(Error::AuthorityChanged)?;
    let mut receipt = serde_json::json!({"memoriesSaved":0,"queued":true,"preserveFinalizedHistory":p.preserve_finalized_history==Some(true),
        "transcriptOffset":size,"transcriptSha256":sha,"transcriptCaptureJobId":&id});
    if p.canonical_base == Some(true) {
        receipt["canonicalBase"] = true.into();
    }
    if let Some(base) = &p.snapshot_base_id {
        receipt["baseUploadId"] = base.as_str().into();
    }
    let params = [
        bind.as_slice(),
        &[size.into(), sha.into(), receipt.to_string().into()],
    ]
    .concat();
    let changed = tx.query("UPDATE hook_transcript_uploads SET snapshot_generation=upload_generation,snapshot_size=?8,snapshot_sha256=?9,
      content_hash=?9,size_bytes=?8,storage_state='consumed',result_json=?10,
      reserved_bytes=(SELECT COALESCE(SUM(length(content)),0) FROM hook_transcript_chunks WHERE file_id=?1 AND agent_id=?2), updated_at=datetime('now')
      WHERE id=?1 AND agent_id=?2 AND principal_id=?3 AND credential_kind=?4 AND credential_id=?5 AND harness=?6 AND session_key=?7
      AND storage_state='sealed' RETURNING id",Params::Positional(&params))?;
    if changed.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    tx.execute("INSERT INTO hook_transcript_heads(agent_id,session_key,principal_id,harness,upload_id,size_bytes,sha256,generation,closed)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(agent_id,session_key) DO UPDATE SET upload_id=excluded.upload_id,size_bytes=excluded.size_bytes,
      sha256=excluded.sha256,generation=excluded.generation,closed=excluded.closed",
      Params::Positional(&[upload.agent_id.as_str().into(),upload.session_key.as_str().into(),upload.principal_id.as_str().into(),upload.harness.as_str().into(),
          upload.file_id.as_str().into(),size.into(),sha.into(),generation.into(),i64::from(text("boundary")==Some("final")).into()]))?;
    Ok(Some(id))
}

fn enqueue_row(tx: &mut Tx<'_>, scope: &DomainScope, p: &CaptureEnqueue) -> Result<Option<String>> {
    let input = &p.input;
    let old = tx.query("SELECT id,status,source_size_bytes,source_mtime_ms,source_sha256,completed_at,ended_at,session_key,project,compartment_id
      FROM transcript_capture_jobs WHERE agent_id=? AND source_identity=? ORDER BY created_at,id LIMIT 1",
      Params::Positional(&[scope.agent_id.as_str().into(),p.source_identity.as_str().into()]))?;
    let text = |name| old.first(name).and_then(Value::as_str);
    let status = text("status");
    if !old.is_empty()
        && (text("session_key") != scope.session_key.as_deref()
            || text("project") != scope.project.as_deref()
            || old.first("compartment_id").and_then(Value::as_i64) != scope.compartment_id)
    {
        return Err(Error::AuthorityChanged);
    }
    let prior = text("id");
    let id = prior.unwrap_or(&p.id);
    let size = p
        .source
        .as_ref()
        .map(|s| i64::try_from(s.size_bytes))
        .transpose()
        .map_err(|_| Error::Invalid("Invalid snapshot size".into()))?;
    let mtime = p.source.as_ref().map(|s| s.mtime_ms);
    let old_mtime = old.first("source_mtime_ms").and_then(|v| match v {
        Value::Real(n) => Some(*n),
        Value::Integer(n) => Some(*n as f64),
        _ => None,
    });
    let same = prior.is_some()
        && if p.source.is_some() {
            matches!(status, Some("pending" | "processing"))
                && old.first("source_size_bytes").and_then(Value::as_i64) == size
                && old_mtime == mtime
        } else {
            text("source_sha256") == p.source_sha256.as_deref()
        };
    if status == Some("dead") || same {
        return Ok(Some(id.to_owned()));
    }
    let raw = input.raw_transcript.as_ref().and_then(|t| t.as_deref());
    let canonical = input.transcript.trim().is_empty()
        && raw.is_none_or(|s| s.trim().is_empty())
        && p.stored.as_ref().is_some_and(|s| !s.content.is_empty());
    let (transcript, raw) = if p.source.is_some() || canonical {
        ("", None)
    } else {
        (input.transcript.as_str(), raw)
    };
    let payload_bytes = transcript.len() + raw.map_or(0, str::len);
    if payload_bytes > 4 * 1024 * 1024 {
        return Err(Error::Invalid(
            "inline transcript capture exceeds 4194304 bytes; provide transcriptPath".into(),
        ));
    }
    let budget = tx.query("SELECT COALESCE(SUM(length(CAST(transcript AS BLOB))+length(CAST(COALESCE(raw_transcript,'') AS BLOB))),0) AS bytes
      FROM transcript_capture_jobs WHERE agent_id=?1 AND id<>?2 AND (status IN ('pending','deferred','processing') OR (status='failed' AND attempts<max_attempts))",
      Params::Positional(&[scope.agent_id.as_str().into(),id.into()]))?;
    if usize::try_from(
        budget
            .first("bytes")
            .and_then(Value::as_i64)
            .ok_or(Error::AuthorityChanged)?,
    )
    .unwrap_or(usize::MAX)
    .saturating_add(payload_bytes)
        > 64 * 1024 * 1024
    {
        return Err(Error::Invalid(
            "inline transcript capture budget exceeded (67108864 bytes)".into(),
        ));
    }
    let completed = if p.source.is_some() && (input.upload.is_none() || text("ended_at").is_some())
    {
        text("completed_at")
    } else {
        None
    };
    let rows = tx.query("INSERT INTO transcript_capture_jobs(id,agent_id,harness,session_key,session_id,project,compartment_id,transcript,raw_transcript,transcript_path,
      source_identity,source_sha256,source_size_bytes,source_mtime_ms,captured_at,ended_at,status,max_attempts,created_at,updated_at,lifecycle_token)
      VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,'pending',?17,?18,?18,
        lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)),2) || '-' ||
          substr('89ab',1+(random() & 3),1) || substr(hex(randomblob(2)),2) || '-' || hex(randomblob(6))))
      ON CONFLICT(id) DO UPDATE SET harness=excluded.harness,session_id=excluded.session_id,transcript=excluded.transcript,raw_transcript=excluded.raw_transcript,
        transcript_path=excluded.transcript_path,source_sha256=excluded.source_sha256,source_size_bytes=excluded.source_size_bytes,source_mtime_ms=excluded.source_mtime_ms,
        source_format=NULL,audit_path=NULL,captured_at=excluded.captured_at,ended_at=excluded.ended_at,summary_status='not_requested',
        status=CASE WHEN status='quarantined' THEN status ELSE 'pending' END, attempts=CASE WHEN status='quarantined' THEN attempts ELSE 0 END,
        max_attempts=excluded.max_attempts,completed_at=?19,next_attempt_at=NULL,failure_phase=NULL,lease_token=NULL,lease_expires_at=NULL,settled_request_id=NULL,
        error=CASE WHEN instr(error,'crashed_daemon (')=1 THEN error END,updated_at=excluded.updated_at
      WHERE agent_id=excluded.agent_id AND source_identity=excluded.source_identity AND session_key IS excluded.session_key AND project IS excluded.project AND compartment_id IS excluded.compartment_id RETURNING id",
      Params::Positional(&[id.into(),scope.agent_id.as_str().into(),input.harness.as_str().into(),scope.session_key.as_deref().into(),input.session_id.as_str().into(),scope.project.as_deref().into(),scope.compartment_id.into(),
         transcript.into(),raw.into(),p.source.as_ref().map(|s|s.path.as_str()).into(),p.source_identity.as_str().into(),p.source_sha256.as_deref().into(),size.into(),mtime.map_or(Value::Null,Value::Real),
         input.captured_at.as_str().into(),input.ended_at.as_deref().into(),i64::from(p.max_attempts).into(),p.created_at.as_str().into(),completed.into()]))?;
    if rows.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    Ok(Some(id.to_owned()))
}

fn live_session(scope: &DomainScope) -> Result<&str> {
    scope
        .session_key
        .as_deref()
        .ok_or_else(|| Error::Invalid("Live capture requires a session".into()))
}

fn live_session_open(tx: &mut Tx<'_>, scope: &DomainScope, at: &str) -> Result<bool> {
    capture_session_open(tx, &scope.agent_id, live_session(scope)?, at, true)
}

fn capture_session_open(
    tx: &mut Tx<'_>,
    agent: &str,
    session: &str,
    at: &str,
    live: bool,
) -> Result<bool> {
    let normalized = session
        .trim()
        .strip_prefix("session:")
        .unwrap_or(session.trim());
    let row = tx.query(
        "SELECT blocked=0 AND (?5=0 OR ended=0) AND phase='complete' AND julianday(?3)>julianday(watermark)
          AND julianday(?3)>=julianday(opened_at) AS allowed FROM session_transcript_deletions
          WHERE agent_id=?1 AND session_key IN (?2,?4) ORDER BY session_key=?2 DESC LIMIT 1",
        Params::Positional(&[agent.into(),session.into(),at.into(),normalized.into(),i64::from(live).into()]),
    )?;
    Ok(row.is_empty() || row.first("allowed").and_then(Value::as_i64) == Some(1))
}

fn capture_hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn promote_agent(
    tx: &mut Tx<'_>,
    agent: &str,
    scope: Option<&DomainScope>,
    at: &str,
    limit: u32,
) -> Result<u32> {
    let rows = tx.query(
        "WITH active AS (
           SELECT session_key,COUNT(*) AS n FROM transcript_capture_jobs WHERE agent_id=?1
             AND source_identity>='live-turns:' AND source_identity<'live-turns;'
             AND (status='processing' OR (status IN ('pending','failed') AND attempts<max_attempts)) GROUP BY session_key
         ), candidates AS (
           SELECT j.id,j.created_at,ROW_NUMBER() OVER (PARTITION BY j.session_key ORDER BY j.created_at,j.id) AS pos,
             COALESCE(a.n,0) AS load FROM transcript_capture_jobs j LEFT JOIN active a ON a.session_key IS j.session_key
           WHERE j.agent_id=?1 AND j.status='deferred' AND j.source_identity>='live-turns:' AND j.source_identity<'live-turns;'
             AND (?4=0 OR (j.project IS ?5 AND j.compartment_id IS ?6 AND j.session_key IS ?7))
             AND NOT EXISTS(SELECT 1 FROM agent_write_fence f WHERE f.agent_id=j.agent_id)
             AND NOT EXISTS(SELECT 1 FROM session_transcript_deletions d WHERE d.agent_id=j.agent_id AND d.session_key=j.session_key AND d.blocked<>0)
         ) UPDATE transcript_capture_jobs SET status='pending',updated_at=?2 WHERE id IN (
           SELECT id FROM candidates WHERE pos+load<=32 ORDER BY created_at,id
           LIMIT MAX(0,MIN(?3,128-COALESCE((SELECT SUM(n) FROM active),0)))
         ) RETURNING id",
        Params::Positional(&[agent.into(),at.into(),i64::from(limit).into(),i64::from(scope.is_some()).into(),
            scope.and_then(|s|s.project.as_deref()).into(),scope.and_then(|s|s.compartment_id).into(),scope.and_then(|s|s.session_key.as_deref()).into()]),
    )?;
    u32::try_from(rows.len()).map_err(|_| Error::AuthorityChanged)
}

fn authorize_promote(
    _: &mut Tx<'_>,
    _: &Permit,
    input: &PromoteDeferredCapturesPayload,
) -> Result<()> {
    validate_page(&input.page)
}

fn promote(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &PromoteDeferredCapturesPayload,
) -> Result<DomainProgress> {
    let page = &input.page;
    let scope = match permit.target() {
        DomainTarget::Agent { scope } => Some(scope),
        DomainTarget::Workspace => None,
        DomainTarget::Memory { .. } => return Err(Error::AuthorityChanged),
    };
    if let Some(scope) = scope {
        let changed = promote_agent(
            tx,
            &scope.agent_id,
            Some(scope),
            permit.now(),
            page.limit.min(32),
        )?;
        return Ok(DomainProgress {
            changed,
            cursor: None,
            complete: true,
        });
    }
    let rows = tx.query(
        "WITH RECURSIVE ids(id) AS (
           SELECT (SELECT MIN(agent_id) FROM transcript_capture_jobs WHERE agent_id>?1)
           UNION ALL SELECT (SELECT MIN(agent_id) FROM transcript_capture_jobs WHERE agent_id>ids.id) FROM ids
           WHERE ids.id IS NOT NULL LIMIT 4096
         ) SELECT id FROM ids WHERE id IS NOT NULL AND EXISTS(SELECT 1 FROM transcript_capture_jobs j WHERE j.agent_id=ids.id
           AND j.status='deferred' AND j.source_identity>='live-turns:' AND j.source_identity<'live-turns;')
           AND (SELECT COUNT(*) FROM transcript_capture_jobs j WHERE j.agent_id=ids.id AND j.source_identity>='live-turns:'
             AND j.source_identity<'live-turns;' AND (j.status='processing' OR (j.status IN ('pending','failed') AND j.attempts<j.max_attempts)))<128
           ORDER BY (SELECT MIN(created_at) FROM transcript_capture_jobs j WHERE j.agent_id=ids.id AND j.status='deferred'
             AND j.source_identity>='live-turns:' AND j.source_identity<'live-turns;'),id LIMIT ?2",
        Params::Positional(&[page.cursor.as_deref().unwrap_or("").into(),i64::from(page.limit.min(32)).into()]),
    )?;
    let mut processed = 0;
    for i in 0..rows.len() {
        let agent = rows
            .value(i, "id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        processed += promote_agent(tx, agent, None, permit.now(), 32)?;
    }
    Ok(DomainProgress {
        changed: processed,
        cursor: None,
        complete: true,
    })
}

fn authorize_prompt(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &RecordLivePromptPayload,
) -> Result<()> {
    let input = &payload.input;
    authorize_live_capture(
        tx,
        permit,
        &input.author,
        &input.harness,
        input
            .user_message
            .len()
            .saturating_add(input.last_assistant_message.as_ref().map_or(0, String::len)),
    )
}

fn authorize_prepared_live_capture(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &RecordPreparedLiveCapturePayload,
) -> Result<()> {
    let input = &payload.input;
    parse_time(&input.captured_at)?;
    if input.turns.is_empty() || input.turns.len() > 64 {
        return Err(Error::Invalid("Invalid prepared live turn count".into()));
    }
    authorize_live_capture(
        tx,
        permit,
        &input.author,
        &input.harness,
        input
            .turns
            .iter()
            .fold(0usize, |sum, turn| sum.saturating_add(turn.content.len())),
    )
}

fn authorize_live_capture(
    tx: &mut Tx<'_>,
    permit: &Permit,
    evidence_author: &DomainWriteAuthor,
    harness: &str,
    bytes: usize,
) -> Result<()> {
    let scope = permit.scope()?;
    require_job_project(permit, scope.project.as_deref())?;
    let session = live_session(scope)?;
    let author = permit.principal().ok_or(Error::AuthorityChanged)?;
    if author.write_author_user_id() != evidence_author.user_id.as_deref()
        || (evidence_author.credential == "local" && !author.local())
    {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    let labels = crate::isolation_admission::classifications_for_write_in_tx(
        tx,
        &crate::compartments::CompartmentWriteScope {
            agent_id: &scope.agent_id,
            session_key: Some(session),
            parent_compartment: scope.compartment_id,
            principal_user_id: author.audience_user(),
            ..Default::default()
        },
    )?;
    let actual = if labels.is_empty() {
        None
    } else {
        let row = tx.query(
            "SELECT id FROM compartments WHERE key=?",
            Params::Positional(&[labels.join(",").into()]),
        )?;
        Some(
            row.first("id")
                .and_then(Value::as_i64)
                .ok_or(Error::AuthorityChanged)?,
        )
    };
    if actual != scope.compartment_id {
        return Err(Error::AuthorityChanged);
    }
    if harness.trim().is_empty()
        || harness.len() > 256
        || evidence_author.credential.is_empty()
        || bytes > 64 * 1024 * 1024
    {
        return Err(Error::Invalid("Invalid live prompt capture".into()));
    }
    Ok(())
}

fn record_prompt(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &RecordLivePromptPayload,
) -> Result<Option<LiveCaptureAdmission>> {
    let mut scope = permit.scope()?.clone();
    let at = permit.now();
    if !live_session_open(tx, &scope, at)? {
        return Ok(None);
    }
    if scope.project.is_none()
        && scope.compartment_id.is_none()
        && permit
            .principal()
            .is_some_and(|principal| principal.local() && !principal.organization_mode())
    {
        let rows = tx.query(
            "SELECT project FROM session_transcripts WHERE agent_id=?1 AND session_key=?2
             AND compartment_id IS NULL AND speaker_user_id IS NULL",
            Params::Positional(&[scope.agent_id.as_str().into(), live_session(&scope)?.into()]),
        )?;
        scope.project = rows
            .first("project")
            .and_then(Value::as_str)
            .map(str::to_owned);
    }
    promote_agent(tx, &scope.agent_id, Some(&scope), at, 32)?;
    let input = &payload.input;
    let mut turns = Vec::with_capacity(2);
    let mut transcript = String::new();
    if let Some(assistant) = &input.last_assistant_message
        && !assistant.is_empty()
    {
        turns.push(serde_json::json!({"role":"assistant","content":assistant}));
        transcript.push_str("Assistant: ");
        transcript.push_str(assistant);
        transcript.push('\n');
    }
    turns.push(serde_json::json!({"role":"user","content":&input.user_message}));
    transcript.push_str("User: ");
    transcript.push_str(&input.user_message);
    let outcome = store_live_capture(
        tx,
        &scope,
        at,
        LiveCaptureRecord {
            author: &input.author,
            harness: &input.harness,
            captured_at: at,
            inline: false,
            turns,
            transcript,
        },
    )?;
    Ok(Some(match outcome {
        PreparedLiveCaptureAdmission::Pending { id } => LiveCaptureAdmission {
            id,
            captured: LiveCaptureAdmissionState::Pending,
        },
        PreparedLiveCaptureAdmission::Dropped { id, .. } => LiveCaptureAdmission {
            id,
            captured: LiveCaptureAdmissionState::Dropped,
        },
        PreparedLiveCaptureAdmission::Reserved { .. } => return Err(Error::AuthorityChanged),
    }))
}

fn record_prepared_live_capture(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &RecordPreparedLiveCapturePayload,
) -> Result<Option<PreparedLiveCaptureAdmission>> {
    let input = &payload.input;
    if !live_session_open(tx, permit.scope()?, &input.captured_at)? {
        return Ok(None);
    }
    let mut transcript = String::new();
    for turn in &input.turns {
        if !transcript.is_empty() {
            transcript.push('\n');
        }
        transcript.push_str(match turn.role {
            LiveCaptureRole::User => "User: ",
            LiveCaptureRole::Assistant => "Assistant: ",
        });
        transcript.push_str(&turn.content);
    }
    let turns = input
        .turns
        .iter()
        .map(|turn| serde_json::json!(turn))
        .collect();
    store_live_capture(
        tx,
        permit.scope()?,
        permit.now(),
        LiveCaptureRecord {
            author: &input.author,
            harness: &input.harness,
            captured_at: &input.captured_at,
            inline: matches!(input.mode, LiveCaptureMode::Inline),
            turns,
            transcript,
        },
    )
    .map(Some)
}

struct LiveCaptureRecord<'a> {
    author: &'a DomainWriteAuthor,
    harness: &'a str,
    captured_at: &'a str,
    inline: bool,
    turns: Vec<serde_json::Value>,
    transcript: String,
}

fn store_live_capture(
    tx: &mut Tx<'_>,
    scope: &DomainScope,
    at: &str,
    record: LiveCaptureRecord<'_>,
) -> Result<PreparedLiveCaptureAdmission> {
    let LiveCaptureRecord {
        author,
        harness,
        captured_at,
        inline,
        mut turns,
        mut transcript,
    } = record;
    let session = live_session(scope)?;
    let mut raw =
        serde_json::json!({"schema":"signet.live-turns.v1","author":author,"turns":turns})
            .to_string();
    let admission = tx.query(
        "SELECT lower(hex(randomblob(16))) AS token,
            (SELECT COALESCE(SUM(length(CAST(transcript AS BLOB))+length(CAST(COALESCE(raw_transcript,'') AS BLOB))),0)
             FROM transcript_capture_jobs WHERE agent_id=?1 AND (status IN ('pending','deferred','processing') OR (status='failed' AND attempts<max_attempts))) AS bytes,
            (SELECT COUNT(*) FROM transcript_capture_jobs WHERE agent_id=?1 AND source_identity>='live-turns:' AND source_identity<'live-turns;'
             AND (status='processing' OR (status IN ('pending','failed') AND attempts<max_attempts)))>=128 OR
            (SELECT COUNT(*) FROM transcript_capture_jobs WHERE agent_id=?1 AND session_key=?2 AND source_identity>='live-turns:' AND source_identity<'live-turns;'
             AND (status='processing' OR (status IN ('pending','failed') AND attempts<max_attempts)))>=32 OR
            EXISTS(SELECT 1 FROM transcript_capture_jobs WHERE agent_id=?1 AND session_key=?2 AND source_identity>='live-turns:' AND source_identity<'live-turns;' AND status='deferred') AS deferred",
        Params::Positional(&[scope.agent_id.as_str().into(),session.into()]),
    )?;
    let token = admission
        .first("token")
        .and_then(Value::as_str)
        .ok_or(Error::AuthorityChanged)?;
    let bytes = admission
        .first("bytes")
        .and_then(Value::as_i64)
        .ok_or(Error::AuthorityChanged)?;
    let dropped = usize::try_from(bytes)
        .unwrap_or(usize::MAX)
        .saturating_add(transcript.len() + raw.len())
        > 64 * 1024 * 1024;
    let error = if dropped {
        transcript.clear();
        for turn in &mut turns {
            turn["content"] = serde_json::Value::String(String::new());
        }
        raw = serde_json::json!({"schema":"signet.live-turns.v1","author":author,"turns":turns,"dropped":"backlog_full"}).to_string();
        Some("transcript capture backlog full: the turn was not captured")
    } else {
        None
    };
    let id = format!("tcj_{token}");
    let status = if admission.first("deferred").and_then(Value::as_i64) == Some(1) {
        "deferred"
    } else if inline && !dropped {
        "processing"
    } else {
        "pending"
    };
    let expires = if status == "processing" {
        Some(
            (parse_time(at)? + chrono::TimeDelta::minutes(30))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        )
    } else {
        None
    };
    tx.execute(
        "WITH latest AS (SELECT MAX(captured_at) AS captured,MAX(created_at) AS created FROM transcript_capture_jobs
         WHERE agent_id=?2 AND session_key=?3 AND source_identity>='live-turns:' AND source_identity<'live-turns;')
         INSERT INTO transcript_capture_jobs(id,agent_id,session_key,session_id,harness,project,compartment_id,transcript,raw_transcript,
           source_identity,source_sha256,captured_at,created_at,updated_at,status,max_attempts,error,lifecycle_token,
           lease_token,lease_generation,lease_expires_at)
         SELECT ?1,?2,?3,?3,?4,?5,?6,?7,?8,?9,?10,
           CASE WHEN captured>=?11 THEN strftime('%Y-%m-%dT%H:%M:%fZ',captured,'+0.001 seconds') ELSE ?11 END,
           CASE WHEN created>=?12 THEN strftime('%Y-%m-%dT%H:%M:%fZ',created,'+0.001 seconds') ELSE ?12 END,
           ?12,?13,5,?14,lower(hex(randomblob(16))),CASE WHEN ?15 IS NULL THEN NULL ELSE lower(hex(randomblob(16))) END,
           CASE WHEN ?15 IS NULL THEN 0 ELSE 1 END,?15 FROM latest",
        Params::Positional(&[id.as_str().into(),scope.agent_id.as_str().into(),session.into(),harness.into(),
            scope.project.as_deref().into(),scope.compartment_id.into(),transcript.as_str().into(),raw.into(),
            format!("live-turns:{token}").into(),capture_hash(&transcript).into(),captured_at.into(),at.into(),status.into(),error.into(),expires.as_deref().into()]),
    )?;
    if dropped {
        Ok(PreparedLiveCaptureAdmission::Dropped {
            id,
            reason: CaptureDropReason::BacklogFull,
        })
    } else if expires.is_some() {
        let CaptureLease {
            lease,
            scope,
            source,
            capture,
            lifecycle_token,
        } = load_lease(tx, &id)?;
        Ok(PreparedLiveCaptureAdmission::Reserved {
            grant: Box::new(PreparedLiveCaptureGrant {
                lease,
                scope,
                source,
                captured_at: capture.captured_at,
                lifecycle_token,
            }),
        })
    } else {
        Ok(PreparedLiveCaptureAdmission::Pending { id })
    }
}

fn authorize_index(
    _: &mut Tx<'_>,
    permit: &Permit,
    input: &ScheduleLiveCaptureIndexPayload,
) -> Result<()> {
    let scope = permit.scope()?;
    require_job_project(permit, scope.project.as_deref())?;
    live_session(scope)?;
    parse_time(&input.activity_at)?;
    if input.harness.trim().is_empty() || input.harness.len() > 256 {
        return Err(Error::Invalid("Invalid live index harness".into()));
    }
    Ok(())
}

fn set_live_index(
    tx: &mut Tx<'_>,
    scope: &DomainScope,
    harness: &str,
    at: &str,
    answered: bool,
) -> Result<()> {
    let session = live_session(scope)?;
    let identity = format!("live-index:{session}");
    let hash = capture_hash(format!("{}\0{identity}", scope.agent_id));
    let id = format!("tcj_{}", &hash[..32]);
    let rows = tx.query(
        "INSERT INTO transcript_capture_jobs(id,agent_id,session_key,session_id,harness,project,compartment_id,transcript,
            source_identity,source_format,captured_at,ended_at,created_at,updated_at,status,attempts,max_attempts,lifecycle_token)
         VALUES(?1,?2,?3,?3,?4,?5,?6,'',?7,'live',?8,?9,?8,?8,'pending',0,5,lower(hex(randomblob(16))))
         ON CONFLICT(id) DO UPDATE SET harness=excluded.harness,captured_at=excluded.captured_at,ended_at=excluded.ended_at,
           status=CASE WHEN status='quarantined' THEN status ELSE 'pending' END,
           attempts=CASE WHEN status='quarantined' THEN attempts ELSE 0 END,
           error=CASE WHEN instr(error,'crashed_daemon (')=1 THEN error END,
           created_at=CASE WHEN status IN ('pending','failed','quarantined') THEN created_at ELSE excluded.created_at END,
           updated_at=excluded.updated_at,lease_token=NULL,lease_expires_at=NULL,settled_request_id=NULL
         WHERE agent_id=excluded.agent_id AND session_key=excluded.session_key AND project IS excluded.project AND compartment_id IS excluded.compartment_id
         RETURNING id",
        Params::Positional(&[id.into(),scope.agent_id.as_str().into(),session.into(),harness.into(),scope.project.as_deref().into(),
            scope.compartment_id.into(),identity.into(),at.into(),answered.then_some(at).into()]),
    )?;
    if rows.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

fn schedule_index(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ScheduleLiveCaptureIndexPayload,
) -> Result<()> {
    let scope = permit.scope()?;
    if !live_session_open(tx, scope, &input.activity_at)? {
        return Err(Error::AuthorityChanged);
    }
    set_live_index(
        tx,
        scope,
        &input.harness,
        &input.activity_at,
        input.answered,
    )
}

fn authorize_live_commit(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &CommitLiveCaptureTurnPayload,
) -> Result<()> {
    if permit.replay_only() {
        return Ok(());
    }
    let scope = permit.scope()?;
    let session = live_session(scope)?;
    let index = &input.outcome.index;
    let projection = &input.outcome.projection;
    if index.agent_id != scope.agent_id
        || projection.agent_id != scope.agent_id
        || index.session_key != session
        || projection.session_key != session
        || index.project != scope.project
        || projection.project != scope.project
        || index.harness != projection.harness
        || !capture_witness(permit)?
            .target_id
            .starts_with("live-turns:")
        || !live_session_open(tx, scope, permit.now())?
    {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

fn commit_live(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &CommitLiveCaptureTurnPayload,
) -> Result<u32> {
    let scope = permit.scope()?;
    let session = live_session(scope)?;
    let id = &capture_witness(permit)?.job_id;
    let at = permit.now();
    let outcome = &input.outcome;
    let projection = &outcome.projection;
    let job = tx.query(
        "SELECT raw_transcript,transcript FROM transcript_capture_jobs WHERE id=?",
        Params::Positional(&[id.as_str().into()]),
    )?;
    let raw: Option<serde_json::Value> = job
        .first("raw_transcript")
        .and_then(Value::as_str)
        .and_then(|s| serde_json::from_str(s).ok());
    let drop_reason = raw
        .as_ref()
        .and_then(|v| v.get("dropped"))
        .and_then(serde_json::Value::as_str);
    let drop_error = match drop_reason {
        Some("backlog_full") => Some("transcript capture backlog full: the turn was not captured"),
        Some("speaker_conflict") => Some(
            "transcript capture speaker conflict: the session belongs to another speaker, so the turn was not captured",
        ),
        _ => None,
    };
    if let Some(error) = drop_error {
        tx.execute("UPDATE transcript_capture_jobs SET status='dropped',error=?2,updated_at=?3,lease_token=NULL,lease_expires_at=NULL WHERE id=?1",
            Params::Positional(&[id.as_str().into(),error.into(),at.into()]))?;
        return Ok(0);
    }
    let stored = tx.query("SELECT content,completed_at,speaker_user_id,project,compartment_id FROM session_transcripts WHERE agent_id=? AND session_key=?",
        Params::Positional(&[scope.agent_id.as_str().into(),session.into()]))?;
    let existing = stored
        .first("content")
        .and_then(Value::as_str)
        .unwrap_or("");
    let rebuild = outcome.rebuild.as_ref().filter(|r| r.from == existing);
    let mut index_scope = scope.clone();
    if rebuild.is_some() || !(outcome.present || outcome.superseded == Some(true)) {
        let persisted_author = raw
            .as_ref()
            .and_then(|v| v.get("author"))
            .cloned()
            .and_then(|v| serde_json::from_value::<DomainWriteAuthor>(v).ok());
        let author = persisted_author
            .as_ref()
            .or(projection.author.as_ref())
            .ok_or(Error::AuthorityChanged)?;
        let speaker = stored.first("speaker_user_id").and_then(Value::as_str);
        if speaker.is_some_and(|s| Some(s) != author.user_id.as_deref())
            || (!stored.is_empty()
                && stored.first("compartment_id").and_then(Value::as_i64) != scope.compartment_id)
        {
            return Err(Error::AuthorityChanged);
        }
        let previous_project = stored.first("project").and_then(Value::as_str);
        if !stored.is_empty() && previous_project != scope.project.as_deref() {
            let assistant_stop = raw
                .as_ref()
                .and_then(|v| v.get("turns"))
                .and_then(serde_json::Value::as_array)
                .is_some_and(|turns| {
                    turns.len() == 1
                        && turns[0].get("role").and_then(serde_json::Value::as_str)
                            == Some("assistant")
                });
            let local = persisted_author
                .as_ref()
                .is_some_and(|a| a.user_id.is_none() && a.credential == "local");
            if !assistant_stop
                || !local
                || speaker.is_some()
                || scope.compartment_id.is_some()
                || stored
                    .first("completed_at")
                    .and_then(Value::as_str)
                    .is_some()
                || crate::isolation_authorization::organization_agent_in_tx(tx)?.is_some()
                || !crate::isolation_admission::classifications_for_write_in_tx(
                    tx,
                    &crate::compartments::CompartmentWriteScope {
                        agent_id: &scope.agent_id,
                        session_key: Some(session),
                        ..Default::default()
                    },
                )?
                .is_empty()
            {
                return Err(Error::AuthorityChanged);
            }
            index_scope.project = scope
                .project
                .clone()
                .or_else(|| previous_project.map(str::to_owned));
            if index_scope.project.as_deref() != previous_project {
                tx.execute("UPDATE transcript_capture_jobs SET project=?4 WHERE agent_id=?1 AND session_key=?2 AND project IS ?3 AND compartment_id IS NULL AND source_identity=?5",
                    Params::Positional(&[scope.agent_id.as_str().into(),session.into(),previous_project.into(),index_scope.project.as_deref().into(),format!("live-index:{session}").into()]))?;
            }
        }
        let own = job
            .first("transcript")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        if own != projection.transcript {
            return Err(Error::AuthorityChanged);
        }
        let completed = rebuild.and_then(|_| stored.first("completed_at").and_then(Value::as_str));
        let retained = if let Some(rebuild) = rebuild {
            rebuild.to.trim_end().to_owned()
        } else {
            [existing.trim_end(), own.trim()]
                .into_iter()
                .filter(|s| !s.trim().is_empty())
                .collect::<Vec<_>>()
                .join("\n")
        };
        if retained.trim().is_empty() && rebuild.is_none() {
            return Err(Error::AuthorityChanged);
        }
        tx.execute("INSERT INTO session_transcripts(agent_id,session_key,content,harness,project,compartment_id,speaker_user_id,created_at,updated_at,completed_at,content_hash)
          VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8,?9,?10)
          ON CONFLICT(agent_id,session_key) DO UPDATE SET content=excluded.content,harness=excluded.harness,project=excluded.project,
            speaker_user_id=COALESCE(session_transcripts.speaker_user_id,excluded.speaker_user_id),
            updated_at=CASE WHEN session_transcripts.content_hash IS excluded.content_hash OR session_transcripts.content=excluded.content THEN session_transcripts.updated_at ELSE excluded.updated_at END,
            completed_at=CASE WHEN session_transcripts.content_hash IS excluded.content_hash OR session_transcripts.content=excluded.content THEN session_transcripts.completed_at ELSE excluded.completed_at END,
            content_hash=excluded.content_hash",
            Params::Positional(&[scope.agent_id.as_str().into(),session.into(),retained.as_str().into(),projection.harness.as_str().into(),
                index_scope.project.as_deref().into(),scope.compartment_id.into(),author.user_id.as_deref().into(),at.into(),completed.into(),capture_hash(&retained).into()]))?;
        crate::isolation_shards::synchronize_fts_writes_in_tx(tx)?;
    }
    set_live_index(
        tx,
        &index_scope,
        &outcome.index.harness,
        at,
        outcome.index.answered,
    )?;
    tx.execute(
        "DELETE FROM transcript_capture_jobs WHERE id=?",
        Params::Positional(&[id.as_str().into()]),
    )?;
    Ok(0)
}

fn authorize_conflict(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &DropConflictingCapturePayload,
) -> Result<()> {
    if permit.continuation().is_some() && capture_witness(permit)?.job_id != input.job_id {
        return Err(Error::AuthorityChanged);
    }
    let scope = permit.scope()?;
    require_job_project(permit, scope.project.as_deref())?;
    let session = live_session(scope)?;
    let row = tx.query(
        "SELECT 1 FROM transcript_capture_jobs WHERE id=? AND agent_id=? AND session_key=? AND project IS ? AND compartment_id IS ?
         AND source_identity>='live-turns:' AND source_identity<'live-turns;'",
        Params::Positional(&[input.job_id.as_str().into(), scope.agent_id.as_str().into(), session.into(),
            scope.project.as_deref().into(), scope.compartment_id.into()]),
    )?;
    if row.is_empty() || !live_session_open(tx, scope, permit.now())? {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

fn drop_conflicting_turn(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &DropConflictingCapturePayload,
) -> Result<Option<CaptureDropReason>> {
    drop_speaker_conflict(tx, permit.scope()?, &input.job_id)
}

fn drop_speaker_conflict(
    tx: &mut Tx<'_>,
    scope: &DomainScope,
    id: &str,
) -> Result<Option<CaptureDropReason>> {
    let row = tx.query(
        "SELECT j.raw_transcript,t.speaker_user_id FROM transcript_capture_jobs j
         LEFT JOIN session_transcripts t ON t.agent_id=j.agent_id AND t.session_key=j.session_key
           AND t.project IS j.project AND t.compartment_id IS j.compartment_id
         WHERE j.id=? AND j.agent_id=? AND j.session_key IS ? AND j.project IS ? AND j.compartment_id IS ?
           AND j.source_identity>='live-turns:' AND j.source_identity<'live-turns;' AND j.status IN ('pending','processing','deferred','failed')",
        Params::Positional(&[id.into(),scope.agent_id.as_str().into(),scope.session_key.as_deref().into(),scope.project.as_deref().into(),scope.compartment_id.into()]),
    )?;
    let Some(mut raw) = row
        .first("raw_transcript")
        .and_then(Value::as_str)
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
    else {
        return Ok(None);
    };
    match raw.get("dropped").and_then(serde_json::Value::as_str) {
        Some("backlog_full") => return Ok(Some(CaptureDropReason::BacklogFull)),
        Some("speaker_conflict") => return Ok(Some(CaptureDropReason::SpeakerConflict)),
        _ => {}
    }
    let Some(speaker) = row.first("speaker_user_id").and_then(Value::as_str) else {
        return Ok(None);
    };
    let Some(author) = raw
        .get("author")
        .cloned()
        .and_then(|a| serde_json::from_value::<DomainWriteAuthor>(a).ok())
    else {
        return Ok(None);
    };
    if author.user_id.as_deref() == Some(speaker) {
        return Ok(None);
    }
    let turns = raw
        .get("turns")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(
            |t| match t.get("role").and_then(serde_json::Value::as_str) {
                Some(role @ ("user" | "assistant")) => {
                    Some(serde_json::json!({"role":role,"content":""}))
                }
                _ => None,
            },
        )
        .collect::<Vec<_>>();
    let turns = if turns.is_empty() {
        vec![serde_json::json!({"role":"user","content":""})]
    } else {
        turns
    };
    raw = serde_json::json!({"schema":"signet.live-turns.v1","author":author,"dropped":"speaker_conflict","turns":turns});
    tx.execute(
        "UPDATE transcript_capture_jobs SET transcript='',raw_transcript=?2 WHERE id=?1",
        Params::Positional(&[id.into(), raw.to_string().into()]),
    )?;
    Ok(Some(CaptureDropReason::SpeakerConflict))
}

fn authorize_quarantine_repair(
    _: &mut Tx<'_>,
    permit: &Permit,
    input: &RequeueQuarantinedCapturesPayload,
) -> Result<()> {
    if !(1..=1000).contains(&input.page.limit)
        || input
            .page
            .cursor
            .as_ref()
            .is_some_and(|cursor| cursor.is_empty() || cursor.len() > 4096)
        || !(1..=1000).contains(&input.max_batch)
        || input.ids.as_ref().is_some_and(|ids| {
            ids.len() > 1000 || ids.iter().any(|id| id.is_empty() || id.len() > 512)
        })
        || input.projects.as_ref().is_some_and(|projects| {
            projects.len() > 256 || projects.iter().any(|project| project.len() > 4096)
        })
        || input
            .error_pattern
            .as_ref()
            .is_some_and(|pattern| pattern.len() > 2000)
    {
        return Err(Error::Invalid(
            "Invalid capture quarantine repair filter".into(),
        ));
    }
    permit.job_operator(input.read_scope.is_some())?;
    if let Some(at) = &input.older_than {
        parse_time(at)?;
    }
    Ok(())
}

fn requeue_quarantined_parent(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RequeueQuarantinedCapturesPayload,
) -> Result<JobRepairResult> {
    authorize_quarantine_repair(tx, permit, input)?;
    requeue_quarantined(tx, permit, input)
}

fn requeue_quarantined(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RequeueQuarantinedCapturesPayload,
) -> Result<JobRepairResult> {
    use crate::isolation_authorization::require_principal_in_tx;
    use crate::isolation_scope::resolve_reader_in_tx;
    use crate::read_scope::{ScopeColumns, read_scope_sql};
    let mut clauses = vec!["j.status='quarantined'".to_owned(),
        "NOT EXISTS(SELECT 1 FROM agent_write_fence f WHERE f.agent_id=j.agent_id)".into(),
        "NOT EXISTS(SELECT 1 FROM session_transcript_deletions d WHERE d.agent_id=j.agent_id AND d.session_key=j.session_key AND d.blocked<>0)".into()];
    let mut params = Vec::new();
    if let DomainTarget::Agent { scope } = permit.target() {
        require_job_project(permit, scope.project.as_deref())?;
        clauses.push(
            "j.agent_id=? AND j.project IS ? AND j.compartment_id IS ? AND j.session_key IS ?"
                .into(),
        );
        params.extend([
            scope.agent_id.as_str().into(),
            scope.project.as_deref().into(),
            scope.compartment_id.into(),
            scope.session_key.as_deref().into(),
        ]);
    }
    if let Some(reader) = &input.read_scope {
        let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
        let read_actor = require_principal_in_tx(tx, &reader.principal, Some(permit.now()))?;
        if actor.kind() != read_actor.kind()
            || actor.user_id() != read_actor.user_id()
            || actor.credential() != read_actor.credential()
        {
            return Err(Error::Isolation(IsolationErrorCode::Permission));
        }
        let mut reader = reader.clone();
        reader.now = permit.now().to_owned();
        let scope = resolve_reader_in_tx(tx, &reader)?;
        if let Some(projects) = scope.projects() {
            clauses.push("j.project IN (SELECT value FROM json_each(?))".into());
            params.push(serde_json::json!(projects).to_string().into());
        }
        let columns = ScopeColumns {
            visibility: Some(None),
            memory: Some(None),
            session: Some(Some("session_key")),
            source: Some(None),
            ..Default::default()
        };
        let stored = read_scope_sql("t", &scope, &columns)?;
        let session_row = "FROM session_transcripts t WHERE t.agent_id=j.agent_id AND t.session_key=j.session_key";
        params.extend(stored.params);
        if matches!(
            scope.compartments(),
            crate::isolation_scope::Compartments::All
        ) && matches!(
            scope.reach(),
            RequestedReach::Own { .. } | RequestedReach::All
        ) {
            let pending = read_scope_sql("j", &scope, &columns)?;
            clauses.push(format!(
                "(EXISTS(SELECT 1 {session_row}{}) OR (NOT EXISTS(SELECT 1 {session_row}){}))",
                stored.sql, pending.sql
            ));
            params.extend(pending.params);
        } else {
            clauses.push(format!("EXISTS(SELECT 1 {session_row}{})", stored.sql));
        }
        if let Some(session) = &reader.session_key {
            clauses.push("j.session_key=?".into());
            params.push(session.as_str().into());
        }
    }
    if let Some(ids) = input.ids.as_ref().filter(|ids| !ids.is_empty()) {
        clauses.push("j.id IN (SELECT value FROM json_each(?))".into());
        params.push(serde_json::json!(ids).to_string().into());
    }
    if let Some(projects) = &input.projects {
        clauses.push("j.project IN (SELECT value FROM json_each(?))".into());
        params.push(serde_json::json!(projects).to_string().into());
    }
    if let Some(at) = &input.older_than {
        clauses.push("julianday(j.updated_at)<julianday(?)".into());
        params.push(at.as_str().into());
    }
    if let Some(pattern) = input
        .error_pattern
        .as_ref()
        .filter(|pattern| !pattern.is_empty())
    {
        clauses.push("j.error LIKE ?".into());
        params.push(format!("%{pattern}%").into());
    }
    let filter = clauses.join(" AND ");
    let count = tx.query(
        &format!("SELECT COUNT(*) AS total FROM transcript_capture_jobs j WHERE {filter}"),
        Params::Positional(&params),
    )?;
    let total_matching = count
        .first("total")
        .and_then(Value::as_i64)
        .and_then(|n| u64::try_from(n).ok())
        .ok_or(Error::AuthorityChanged)?;
    if let Some(cursor) = &input.page.cursor {
        let (at, id): (String, String) = serde_json::from_str(cursor)
            .map_err(|_| Error::Invalid("Invalid capture repair cursor".into()))?;
        params.extend([at.into(), id.into()]);
    }
    let cursor_filter = if input.page.cursor.is_some() {
        " AND (j.updated_at,j.id)>(?,?)"
    } else {
        ""
    };
    let limit = input.max_batch.min(input.page.limit);
    params.push(i64::from(limit + 1).into());
    let rows = tx.query(&format!("SELECT j.id,j.updated_at FROM transcript_capture_jobs j WHERE {filter}{cursor_filter} ORDER BY j.updated_at,j.id LIMIT ?"),Params::Positional(&params))?;
    let mut ids = Vec::new();
    let mut cursor = None;
    for i in 0..rows.len().min(limit as usize) {
        let id = rows
            .value(i, "id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        let at = rows
            .value(i, "updated_at")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        ids.push(id.to_owned());
        if rows.len() > limit as usize {
            cursor = Some(serde_json::json!([at, id]).to_string());
        }
    }
    let affected = if input.dry_run || ids.is_empty() {
        0
    } else {
        tx.query("UPDATE transcript_capture_jobs SET status='pending',attempts=0,error=NULL,failure_phase=NULL,next_attempt_at=NULL,lease_token=NULL,lease_expires_at=NULL,settled_request_id=NULL,updated_at=? WHERE id IN (SELECT value FROM json_each(?)) AND status='quarantined' RETURNING id",
            Params::Positional(&[permit.now().into(),serde_json::json!(ids).to_string().into()]))?.len() as u64
    };
    Ok(JobRepairResult {
        affected,
        preview: if input.dry_run { ids } else { Vec::new() },
        total_matching,
        captures_affected: Some(affected),
        cursor,
    })
}

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
    domain_registration!(
        Write,
        DomainWriteOperation,
        LeaseCaptureJob,
        Option<CaptureLease>,
        "transcript_capture_transition",
        authorize_lease,
        lease,
        rehydrate_lease
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        EnqueueCaptureJob,
        Option<String>,
        "transcript_capture_enqueue",
        authorize_enqueue,
        enqueue_snapshot
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        EnqueueHookCapture,
        Option<String>,
        "transcript_capture_enqueue",
        authorize_hook_enqueue,
        enqueue_hook
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RecordLivePrompt,
        Option<LiveCaptureAdmission>,
        "transcript_capture_transition",
        authorize_prompt,
        record_prompt
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RecordPreparedLiveCapture,
        Option<PreparedLiveCaptureAdmission>,
        "transcript_capture_transition",
        authorize_prepared_live_capture,
        record_prepared_live_capture
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        PromoteDeferredCaptures,
        DomainProgress,
        "transcript_capture_transition",
        authorize_promote,
        promote
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        ScheduleLiveCaptureIndex,
        (),
        "transcript_capture_transition",
        authorize_index,
        schedule_index
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        DropConflictingCapture,
        Option<CaptureDropReason>,
        "transcript_capture_transition",
        authorize_conflict,
        drop_conflicting_turn
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RecoverCaptureJobs,
        DomainProgress,
        "transcript_capture_transition",
        authorize_recovery,
        recover
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        SettleCaptureUpload,
        DomainProgress,
        "transcript_capture_transition",
        authorize_upload_page,
        reconcile_uploads
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RequeueQuarantinedCaptures,
        JobRepairResult,
        "transcript_capture_transition",
        authorize_quarantine_repair,
        requeue_quarantined
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RetryDeadCapture,
        JobSettlement,
        "transcript_capture_transition",
        authorize_retry_dead,
        retry_dead
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        CommitLiveCaptureTurn,
        u32,
        "transcript_capture_transition",
        authorize_live_commit,
        commit_live
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        FinishCaptureJob,
        u32,
        "transcript_capture_transition",
        authorize_finish,
        finish
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        FailCaptureJob,
        u32,
        "transcript_capture_transition",
        authorize_settlement,
        fail
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        ReleaseCaptureJob,
        u32,
        "transcript_capture_transition",
        authorize_release,
        release
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        DropCaptureJob,
        u32,
        "transcript_capture_transition",
        authorize_settlement,
        drop_capture
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        DeferCaptureJob,
        u32,
        "transcript_capture_transition",
        authorize_defer,
        defer
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        ScrubCaptureJobs,
        DomainProgress,
        "transcript_capture_transition",
        authorize_scrub,
        scrub
    ),
];
