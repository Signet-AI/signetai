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
        "SELECT 1 FROM transcript_capture_jobs WHERE id=? AND agent_id=? AND project IS ? AND compartment_id IS ? AND session_key IS ?",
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
    for statement in [
        "UPDATE hook_transcript_receipts SET result_json=json_remove(json_set(result_json,'$.queued',json('true')),'$.captureFailed') WHERE agent_id=? AND json_extract(result_json,'$.transcriptCaptureJobId')=?",
        "UPDATE hook_transcript_uploads SET result_json=json_remove(json_set(result_json,'$.queued',json('true')),'$.captureFailed') WHERE agent_id=? AND json_extract(result_json,'$.transcriptCaptureJobId')=?",
    ] {
        tx.execute(
            statement,
            Params::Positional(&[permit.scope()?.agent_id.as_str().into(), job_id.into()]),
        )?;
    }
    Ok(JobSettlement {
        job_id: input.job_id.clone(),
        status: DomainJobStatus::Pending,
        next_attempt_at: None,
        reason: None,
    })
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
        RecoverCaptureJobs,
        DomainProgress,
        "transcript_capture_transition"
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
        ScrubCaptureJobs,
        DomainProgress,
        "transcript_capture_transition"
    ),
];
