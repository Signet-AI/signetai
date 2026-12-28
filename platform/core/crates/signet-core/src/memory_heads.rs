use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Result};

pub(crate) fn authorize_commit_memory_head(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &CommitMemoryHeadPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn commit_memory_head(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &CommitMemoryHeadPayload,
) -> Result<HeadRevision> {
    Err(Error::Unsupported("head.commit".into()))
}

pub(crate) fn authorize_read_memory_head(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ReadMemoryHeadPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn read_memory_head(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ReadMemoryHeadPayload,
) -> Result<Option<HeadRevision>> {
    Err(Error::Unsupported("head.read".into()))
}

pub(crate) fn authorize_inspect_memory_head(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &InspectMemoryHeadPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn inspect_memory_head(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &InspectMemoryHeadPayload,
) -> Result<Option<HeadInspection>> {
    Err(Error::Unsupported("head.inspect".into()))
}

pub(crate) fn authorize_plan_head_publication(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &PlanHeadPublicationPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn plan_head_publication(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &PlanHeadPublicationPayload,
) -> Result<Option<HeadRevision>> {
    Err(Error::Unsupported("head.publicationPlan".into()))
}

pub(crate) fn authorize_ack_head_publication(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &AckHeadPublicationPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn ack_head_publication(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &AckHeadPublicationPayload,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("head.ackPublication".into()))
}

pub fn finalize_dreaming_heads_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &DreamingHeadEffects,
) -> Result<Option<HeadRevision>> {
    Err(Error::Unsupported("finalize_dreaming_heads".into()))
}

pub fn upsert_thread_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ThreadHead,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("upsert_thread".into()))
}

pub fn unlink_thread_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ThreadNode,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("unlink_thread".into()))
}
