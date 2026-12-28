use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_parent::parent_kernels;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::isolation_contract::IsolationErrorCode;
use crate::{Error, Params, Result, Value};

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

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
    domain_registration!(
        LeaseCaptureJob,
        Option<CaptureLease>,
        "transcript_capture_transition"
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
    domain_registration!(FinishCaptureJob, u32, "transcript_capture_transition"),
    domain_registration!(FailCaptureJob, u32, "transcript_capture_transition"),
    domain_registration!(ReleaseCaptureJob, u32, "transcript_capture_transition"),
    domain_registration!(DropCaptureJob, u32, "transcript_capture_transition"),
    domain_registration!(DeferCaptureJob, u32, "transcript_capture_transition"),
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
