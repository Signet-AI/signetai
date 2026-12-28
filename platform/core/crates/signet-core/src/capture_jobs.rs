use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_parent::parent_kernels;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::isolation_contract::IsolationErrorCode;
use crate::{Error, Params, Result, Value};
use sha2::{Digest, Sha256};

parent_kernels! {
    "capture.purgeSession", purge_capture_session_in_tx, TranscriptDeletion, DomainProgress, "purge_capture_session";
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

fn page_params(permit: &Permit, page: &DomainPage) -> Vec<Value> {
    let scope = match permit.target() {
        DomainTarget::Workspace => [Value::Null, Value::Null, Value::Null, Value::Null],
        DomainTarget::Agent { scope } => [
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
    params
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
    let mut params = page_params(permit, &input.page);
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

fn recover(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RecoverCaptureJobsPayload,
) -> Result<DomainProgress> {
    let params = page_params(permit, &input.page);
    let rows = tx.query(
        "SELECT id, agent_id, status, attempts, max_attempts, error FROM transcript_capture_jobs j
         WHERE (status='processing' OR (status='dead' AND failure_phase='pre_processing'))
           AND agent_id<>'' AND (?1 IS NULL OR (agent_id=?1 AND project IS ?2 AND compartment_id IS ?3 AND session_key IS ?4))
           AND (?5 IS NULL OR id>?5)
           AND NOT EXISTS(SELECT 1 FROM agent_purge_progress p WHERE p.agent_id=j.agent_id)
           AND NOT EXISTS(SELECT 1 FROM agents a WHERE a.id=j.agent_id AND a.archived_at IS NOT NULL)
           AND NOT EXISTS(SELECT 1 FROM session_transcript_deletions d WHERE d.agent_id=j.agent_id AND d.session_key=j.session_key AND d.blocked<>0)
         ORDER BY id LIMIT ?6",
        Params::Positional(&params),
    )?;
    let limit = input.page.limit as usize;
    let mut last = None;
    for idx in 0..rows.len().min(limit) {
        let text = |key| rows.value(idx, key).and_then(Value::as_str);
        let id = text("id").ok_or(Error::AuthorityChanged)?;
        if text("status") == Some("dead") {
            let retry_at = chrono::DateTime::parse_from_rfc3339(permit.now())
                .map_err(|_| Error::Invalid("Invalid capture recovery time".into()))?
                .checked_add_signed(chrono::TimeDelta::seconds(5))
                .ok_or_else(|| Error::Invalid("Invalid capture recovery time".into()))?
                .to_utc()
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            tx.execute(
                "UPDATE transcript_capture_jobs SET status='pending', attempts=MAX(0, MIN(attempts-1,max_attempts-1)), updated_at=?, next_attempt_at=?, lease_token=NULL, lease_expires_at=NULL, settled_request_id=NULL WHERE id=?",
                Params::Positional(&[permit.now().into(), retry_at.into(), id.into()]),
            )?;
            restore_upload_receipts(tx, text("agent_id").ok_or(Error::AuthorityChanged)?, id)?;
        } else {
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
        }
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
    };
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
             AND NOT EXISTS(SELECT 1 FROM agent_purge_progress p WHERE p.agent_id=j.agent_id)
             AND NOT EXISTS(SELECT 1 FROM agents a WHERE a.id=j.agent_id AND a.archived_at IS NOT NULL)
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

fn capture_witness(permit: &Permit) -> Result<&LeaseWitness> {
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
        EnqueueCaptureJob,
        Option<String>,
        "transcript_capture_enqueue"
    ),
    domain_registration!(
        EnqueueHookCapture,
        Option<String>,
        "transcript_capture_enqueue"
    ),
    domain_registration!(
        RecordLivePrompt,
        Option<LiveCaptureAdmission>,
        "transcript_capture_transition"
    ),
    domain_registration!(
        PromoteDeferredCaptures,
        DomainProgress,
        "transcript_capture_transition"
    ),
    domain_registration!(
        ScheduleLiveCaptureIndex,
        (),
        "transcript_capture_transition"
    ),
    domain_registration!(
        DropConflictingCapture,
        Option<CaptureDropReason>,
        "transcript_capture_transition"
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
        SettleCaptureUpload,
        DomainProgress,
        "transcript_capture_transition"
    ),
    domain_registration!(
        RequeueQuarantinedCaptures,
        JobRepairResult,
        "transcript_capture_transition"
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
    domain_registration!(CommitLiveCaptureTurn, u32, "transcript_capture_transition"),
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
