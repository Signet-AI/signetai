use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Result};

pub fn purge_capture_session_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &TranscriptDeletion,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("purge_capture_session".into()))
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
        RetryDeadCapture,
        JobSettlement,
        "transcript_capture_transition"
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
