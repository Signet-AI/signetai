use crate::Result;
use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_parent::parent_kernels;
use crate::domain_types::*;
use crate::executor::Tx;

parent_kernels! {
    "job.applyDocumentChunk", apply_document_chunk_in_tx, ApplyDocumentChunkPayload, MemoryRevision, "job.applyDocumentChunk";
    "job.purgeDocument", purge_document_in_tx, DocumentDeletion, DomainProgress, "purge_document";
    "job.cancelBoardProjection", cancel_board_projection_in_tx, BoardProjectionDeletion, ChangedRows, "cancel_board_projection";
}

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
    domain_registration!(AdmitDocumentJob, DocumentAdmission, "document_admission"),
    domain_registration!(LeaseDocumentJob, Option<DocumentLease>, "domain_job"),
    domain_registration!(AdvanceDocumentJob, ChangedRows, "domain_job"),
    domain_registration!(ApplyDocumentChunk, MemoryRevision, "domain_job"),
    domain_registration!(SettleDocumentJob, JobSettlement, "domain_job"),
    domain_registration!(DeleteDocumentJob, ChangedRows, "domain_job"),
    domain_registration!(EnqueueHintJob, JobAdmission, "domain_job"),
    domain_registration!(LeaseHintJob, Option<HintLease>, "domain_job"),
    domain_registration!(RenewHintJob, ChangedRows, "domain_job"),
    domain_registration!(SettleHintJob, JobSettlement, "domain_job"),
    domain_registration!(ReleaseHintJob, JobSettlement, "domain_job"),
    domain_registration!(FailHintJob, JobSettlement, "domain_job"),
    domain_registration!(RecoverHintJobs, DomainProgress, "domain_job"),
    domain_registration!(CancelDomainJobs, JobRepairResult, "operator_job"),
    domain_registration!(RequeueDomainJobs, JobRepairResult, "operator_job"),
    domain_registration!(PruneDomainJobs, JobRepairResult, "operator_job"),
    domain_registration!(LeaseBoardProjection, Option<BoardLease>, "domain_job"),
    domain_registration!(ApplyBoardRecipient, ChangedRows, "domain_job"),
    domain_registration!(SettleBoardProjection, JobSettlement, "domain_job"),
    domain_registration!(RecoverBoardProjections, DomainProgress, "domain_job"),
];
