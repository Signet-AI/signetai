use crate::Result;
use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_parent::parent_kernels;
use crate::domain_types::*;
use crate::executor::Tx;

parent_kernels! {
    "head.finalizeDreaming", finalize_dreaming_heads_in_tx, DreamingHeadEffects, Option<HeadRevision>, "finalize_dreaming_heads";
    "head.upsertThread", upsert_thread_in_tx, ThreadHead, ChangedRows, "upsert_thread";
    "head.unlinkThread", unlink_thread_in_tx, ThreadNode, ChangedRows, "unlink_thread";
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
