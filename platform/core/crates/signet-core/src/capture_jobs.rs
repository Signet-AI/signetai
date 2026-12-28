use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Result};

pub(crate) fn authorize_lease_capture_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &LeaseCaptureJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn lease_capture_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &LeaseCaptureJobPayload,
) -> Result<Option<CaptureLease>> {
    Err(Error::Unsupported("capture.lease".into()))
}

pub(crate) fn authorize_enqueue_capture_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &EnqueueCaptureJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn enqueue_capture_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &EnqueueCaptureJobPayload,
) -> Result<JobAdmission> {
    Err(Error::Unsupported("capture.enqueue".into()))
}

pub(crate) fn authorize_enqueue_hook_capture(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &EnqueueHookCapturePayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn enqueue_hook_capture(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &EnqueueHookCapturePayload,
) -> Result<JobAdmission> {
    Err(Error::Unsupported("capture.enqueueHook".into()))
}

pub(crate) fn authorize_record_live_prompt(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecordLivePromptPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn record_live_prompt(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecordLivePromptPayload,
) -> Result<JobAdmission> {
    Err(Error::Unsupported("capture.recordLivePrompt".into()))
}

pub(crate) fn authorize_promote_deferred_captures(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &PromoteDeferredCapturesPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn promote_deferred_captures(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &PromoteDeferredCapturesPayload,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("capture.promote".into()))
}

pub(crate) fn authorize_schedule_live_capture_index(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ScheduleLiveCaptureIndexPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn schedule_live_capture_index(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ScheduleLiveCaptureIndexPayload,
) -> Result<JobAdmission> {
    Err(Error::Unsupported("capture.scheduleLiveIndex".into()))
}

pub(crate) fn authorize_drop_conflicting_capture(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &DropConflictingCapturePayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn drop_conflicting_capture(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &DropConflictingCapturePayload,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("capture.dropConflictingTurn".into()))
}

pub(crate) fn authorize_recover_capture_jobs(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecoverCaptureJobsPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn recover_capture_jobs(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecoverCaptureJobsPayload,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("capture.recover".into()))
}

pub(crate) fn authorize_settle_capture_upload(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SettleCaptureUploadPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn settle_capture_upload(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SettleCaptureUploadPayload,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("capture.settleUpload".into()))
}

pub(crate) fn authorize_requeue_quarantined_captures(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RequeueQuarantinedCapturesPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn requeue_quarantined_captures(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RequeueQuarantinedCapturesPayload,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("capture.requeueQuarantined".into()))
}

pub(crate) fn authorize_retry_dead_capture(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RetryDeadCapturePayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn retry_dead_capture(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RetryDeadCapturePayload,
) -> Result<JobSettlement> {
    Err(Error::Unsupported("capture.retryDead".into()))
}

pub(crate) fn authorize_finish_capture_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &FinishCaptureJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn finish_capture_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &FinishCaptureJobPayload,
) -> Result<JobSettlement> {
    Err(Error::Unsupported("capture.finish".into()))
}

pub(crate) fn authorize_fail_capture_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &FailCaptureJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn fail_capture_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &FailCaptureJobPayload,
) -> Result<JobSettlement> {
    Err(Error::Unsupported("capture.fail".into()))
}

pub(crate) fn authorize_release_capture_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ReleaseCaptureJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn release_capture_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ReleaseCaptureJobPayload,
) -> Result<JobSettlement> {
    Err(Error::Unsupported("capture.release".into()))
}

pub(crate) fn authorize_drop_capture_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &DropCaptureJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn drop_capture_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &DropCaptureJobPayload,
) -> Result<JobSettlement> {
    Err(Error::Unsupported("capture.drop".into()))
}

pub(crate) fn authorize_defer_capture_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &DeferCaptureJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn defer_capture_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &DeferCaptureJobPayload,
) -> Result<JobSettlement> {
    Err(Error::Unsupported("capture.defer".into()))
}

pub(crate) fn authorize_scrub_capture_jobs(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ScrubCaptureJobsPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn scrub_capture_jobs(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ScrubCaptureJobsPayload,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("capture.scrub".into()))
}

pub fn purge_capture_session_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &TranscriptDeletion,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("purge_capture_session".into()))
}

pub(crate) fn authorize_commit_live_capture_turn(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &CommitLiveCaptureTurnPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn commit_live_capture_turn(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &CommitLiveCaptureTurnPayload,
) -> Result<JobSettlement> {
    Err(Error::Unsupported("capture.commitLiveTurn".into()))
}
