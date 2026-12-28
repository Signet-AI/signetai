use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Result};

pub(crate) fn authorize_admit_document_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &AdmitDocumentJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn admit_document_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &AdmitDocumentJobPayload,
) -> Result<DocumentAdmission> {
    Err(Error::Unsupported("job.admitDocument".into()))
}

pub(crate) fn authorize_lease_document_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &LeaseDocumentJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn lease_document_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &LeaseDocumentJobPayload,
) -> Result<Option<DocumentLease>> {
    Err(Error::Unsupported("job.leaseDocument".into()))
}

pub(crate) fn authorize_advance_document_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &AdvanceDocumentJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn advance_document_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &AdvanceDocumentJobPayload,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("job.advanceDocument".into()))
}

pub(crate) fn authorize_apply_document_chunk(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ApplyDocumentChunkPayload,
) -> Result<()> {
    Ok(())
}

pub fn apply_document_chunk_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ApplyDocumentChunkPayload,
) -> Result<MemoryRevision> {
    Err(Error::Unsupported("job.applyDocumentChunk".into()))
}

pub(crate) fn authorize_settle_document_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SettleDocumentJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn settle_document_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SettleDocumentJobPayload,
) -> Result<JobSettlement> {
    Err(Error::Unsupported("job.settleDocument".into()))
}

pub(crate) fn authorize_delete_document_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &DeleteDocumentJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn delete_document_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &DeleteDocumentJobPayload,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("job.deleteDocument".into()))
}

pub(crate) fn authorize_enqueue_hint_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &EnqueueHintJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn enqueue_hint_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &EnqueueHintJobPayload,
) -> Result<JobAdmission> {
    Err(Error::Unsupported("job.enqueueHints".into()))
}

pub(crate) fn authorize_lease_hint_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &LeaseHintJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn lease_hint_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &LeaseHintJobPayload,
) -> Result<Option<HintLease>> {
    Err(Error::Unsupported("job.leaseHints".into()))
}

pub(crate) fn authorize_renew_hint_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RenewHintJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn renew_hint_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RenewHintJobPayload,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("job.renewHints".into()))
}

pub(crate) fn authorize_settle_hint_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SettleHintJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn settle_hint_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SettleHintJobPayload,
) -> Result<JobSettlement> {
    Err(Error::Unsupported("job.settleHints".into()))
}

pub(crate) fn authorize_release_hint_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ReleaseHintJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn release_hint_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ReleaseHintJobPayload,
) -> Result<JobSettlement> {
    Err(Error::Unsupported("job.releaseHints".into()))
}

pub(crate) fn authorize_fail_hint_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &FailHintJobPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn fail_hint_job(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &FailHintJobPayload,
) -> Result<JobSettlement> {
    Err(Error::Unsupported("job.failHints".into()))
}

pub(crate) fn authorize_recover_hint_jobs(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecoverHintJobsPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn recover_hint_jobs(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecoverHintJobsPayload,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("job.recoverHints".into()))
}

pub(crate) fn authorize_cancel_domain_jobs(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &CancelDomainJobsPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn cancel_domain_jobs(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &CancelDomainJobsPayload,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("job.cancel".into()))
}

pub(crate) fn authorize_requeue_domain_jobs(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RequeueDomainJobsPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn requeue_domain_jobs(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RequeueDomainJobsPayload,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("job.requeue".into()))
}

pub(crate) fn authorize_prune_domain_jobs(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &PruneDomainJobsPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn prune_domain_jobs(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &PruneDomainJobsPayload,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("job.prune".into()))
}

pub(crate) fn authorize_lease_board_projection(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &LeaseBoardProjectionPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn lease_board_projection(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &LeaseBoardProjectionPayload,
) -> Result<Option<BoardLease>> {
    Err(Error::Unsupported("job.leaseBoardProjection".into()))
}

pub(crate) fn authorize_apply_board_recipient(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ApplyBoardRecipientPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn apply_board_recipient(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ApplyBoardRecipientPayload,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("job.applyBoardRecipient".into()))
}

pub(crate) fn authorize_settle_board_projection(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SettleBoardProjectionPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn settle_board_projection(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SettleBoardProjectionPayload,
) -> Result<JobSettlement> {
    Err(Error::Unsupported("job.settleBoardProjection".into()))
}

pub(crate) fn authorize_recover_board_projections(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecoverBoardProjectionsPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn recover_board_projections(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecoverBoardProjectionsPayload,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("job.recoverBoardProjections".into()))
}

pub fn purge_document_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SourceDeletion,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("purge_document".into()))
}

pub fn cancel_board_projection_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &BoardProjectionDeletion,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("cancel_board_projection".into()))
}
