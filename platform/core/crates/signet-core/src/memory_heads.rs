use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Result};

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

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
    domain_registration!(CommitMemoryHead, HeadCommitResult, "memory_head"),
    domain_registration!(AckHeadPublication, ChangedRows, "memory_head"),
    domain_registration!(ReadMemoryHead, HeadRevision, "memory_head"),
    domain_registration!(InspectMemoryHead, HeadInspection, "memory_head"),
    domain_registration!(
        PlanHeadPublication,
        Option<HeadPublicationPlan>,
        "memory_head"
    ),
];
