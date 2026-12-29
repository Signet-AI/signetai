use crate::domain_authority::{
    MixedParent, Permit, authorize_capture_repair_parent_in_tx, authorize_dispatch_in_tx,
    authorize_parent_in_tx, authorize_write_in_tx,
};
use crate::domain_contract::*;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::isolation_contract::IsolationErrorCode;
use crate::{Error, Result};

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", content = "input", deny_unknown_fields)]
pub enum DomainParentOperation {
    #[serde(rename = "memory.applySemanticEffect")]
    ProposalEffect(ProposalMemoryEffect),
    #[serde(rename = "memory.answerReflection")]
    AnswerReflection(AnswerReflectionPayload),
    #[serde(rename = "memory.insert")]
    InsertMemory(MemoryInsert),
    #[serde(rename = "memory.forget")]
    ForgetMemory(ParentForgetMemory),
    #[serde(rename = "memory.supersede")]
    SupersedeMemory(ParentSupersedeMemory),
    #[serde(rename = "memory.recordAccess")]
    RecordMemoryAccess(RecordMemoryAccessPayload),
    #[serde(rename = "memory.setEmbeddingModel")]
    SetEmbeddingModel(SetMemoryEmbeddingModelPayload),
    #[serde(rename = "memory.historyAppend")]
    AppendMemoryHistory(MemoryHistory),
    #[serde(rename = "memory.commitCompaction")]
    CommitCompaction(CommitMemoryCompactionPayload),
    #[serde(rename = "lineage.link")]
    LinkPremises(EvidenceLink),
    #[serde(rename = "lineage.temporal")]
    WriteTemporal(TemporalMemory),
    #[serde(rename = "lineage.deleteSource")]
    DeleteSourceLineage(SourceDeletion),
    #[serde(rename = "lineage.detachTranscript")]
    DetachTranscript(TranscriptDeletion),
    #[serde(rename = "memory.purge")]
    PurgeMemory(MemoryVersion),
    #[serde(rename = "memory.purgeCold")]
    PurgeColdMemory(MemoryVersion),
    #[serde(rename = "lineage.purgeSummary")]
    PurgeSummary(SummaryDeletion),
    #[serde(rename = "head.finalizeDreaming")]
    FinalizeDreaming(DreamingHeadEffects),
    #[serde(rename = "head.upsertThread")]
    UpsertThread(ThreadHead),
    #[serde(rename = "head.unlinkThread")]
    UnlinkThread(ThreadNode),
    #[serde(rename = "job.enqueueHints")]
    EnqueueHints(EnqueueHintJobPayload),
    #[serde(rename = "job.applyDocumentChunk")]
    ApplyDocumentChunk(ApplyDocumentChunkPayload),
    #[serde(rename = "job.purgeDocument")]
    PurgeDocument(DocumentDeletion),
    #[serde(rename = "job.cancel")]
    CancelJobRepair(CancelDomainJobsPayload),
    #[serde(rename = "job.requeue")]
    RequeueJobRepair(RequeueDomainJobsPayload),
    #[serde(rename = "job.prune")]
    PruneJobRepair(PruneDomainJobsPayload),
    #[serde(rename = "job.cancelBoardProjection")]
    CancelBoardProjection(BoardProjectionDeletion),
    #[serde(rename = "capture.purgeSession")]
    PurgeCaptureSession(TranscriptDeletion),
    #[serde(rename = "capture.requeueQuarantined")]
    RequeueQuarantinedCaptures(RequeueQuarantinedCapturesPayload),
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DomainParentCommand {
    pub header: DomainWriteHeader,
    pub operation: DomainParentOperation,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ParentMutationAudit {
    pub actor_type: Option<String>,
    pub author: Option<DomainWriteAuthor>,
    pub pass_id: Option<String>,
    pub session_id: Option<String>,
    pub request_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ParentForgetMemory {
    pub mutation: ForgetMemoryPayload,
    pub audit: ParentMutationAudit,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ParentSupersedeMemory {
    pub mutation: SupersedeMemoryPayload,
    pub audit: ParentMutationAudit,
}

macro_rules! parent_kernels {
    ($($op:literal, $function:ident, $input:ty, $output:ty, $error:literal $(, $run:path)?;)*) => {
        pub(crate) const PARENT_KERNELS: &[(&str, bool)] = &[$(($op, parent_kernels!(@wired $($run)?))),*];
        $(pub fn $function(tx: &mut Tx<'_>, permit: &Permit, input: &$input) -> Result<$output> {
            parent_kernels!(@call $error, tx, permit, input $(, $run)?)
        })*
    };
    (@wired $run:path) => { true };
    (@wired) => { false };
    (@call $op:literal, $tx:ident, $permit:ident, $input:ident, $run:path) => { $run($tx, $permit, $input) };
    (@call $op:literal, $tx:ident, $permit:ident, $input:ident) => {{
        let _ = ($tx, $permit, $input);
        Err($crate::Error::Unsupported($op.into()))
    }};
}

pub(crate) use parent_kernels;

pub fn enabled_kernels() -> impl Iterator<Item = &'static str> {
    [
        crate::memory_write::PARENT_KERNELS,
        crate::memory_lineage::PARENT_KERNELS,
        crate::memory_heads::PARENT_KERNELS,
        crate::jobs::PARENT_KERNELS,
        crate::capture_jobs::PARENT_KERNELS,
    ]
    .into_iter()
    .flatten()
    .filter_map(|(name, wired)| wired.then_some(*name))
    .chain([
        "memory.setEmbeddingModel",
        "memory.forget",
        "memory.supersede",
        "memory.recordAccess",
    ])
}

fn principal(tx: &mut Tx<'_>, header: &DomainWriteHeader, parent: MixedParent) -> Result<Permit> {
    let DomainActor::Principal { principal } = &header.actor else {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    };
    let DomainTarget::Agent { scope } = &header.target else {
        return Err(Error::Isolation(IsolationErrorCode::AgentRequired));
    };
    authorize_parent_in_tx(tx, parent, principal, scope, &header.now)
}

fn result<T: serde::Serialize>(value: Result<T>) -> Result<serde_json::Value> {
    serde_json::to_value(value?).map_err(|error| Error::Invalid(error.to_string()))
}

pub fn invoke(tx: &mut Tx<'_>, command: DomainParentCommand) -> Result<serde_json::Value> {
    use DomainParentOperation::*;
    let header = command.header;
    match command.operation {
        ProposalEffect(input) => {
            let permit = principal(tx, &header, MixedParent::Proposal)?;
            result(crate::memory_write::apply_proposal_effect_in_tx(
                tx, &permit, &input,
            ))
        }
        AnswerReflection(input) => {
            let permit = principal(tx, &header, MixedParent::Reflection)?;
            result(crate::memory_write::answer_reflection_in_tx(
                tx, &permit, &input,
            ))
        }
        InsertMemory(input) => {
            let permit = principal(tx, &header, MixedParent::Compaction)?;
            result(crate::memory_write::insert_memory_in_tx(
                tx, &permit, &input,
            ))
        }
        ForgetMemory(input) => {
            let operation = DomainWriteOperation::ForgetMemory(input.mutation.clone());
            let permit = authorize_dispatch_in_tx(tx, &operation, &header)?;
            result(crate::memory_write::forget_from_parent(tx, &permit, &input))
        }
        SupersedeMemory(input) => {
            let operation = DomainWriteOperation::SupersedeMemory(input.mutation.clone());
            let permit = authorize_dispatch_in_tx(tx, &operation, &header)?;
            result(crate::memory_write::supersede_from_parent(
                tx, &permit, &input,
            ))
        }
        RecordMemoryAccess(input) => {
            let permit = authorize_write_in_tx(tx, DomainOperation::RecordMemoryAccess, &header)?;
            crate::memory_write::authorize_record_access(tx, &permit, &input)?;
            result(crate::memory_write::record_access(tx, &permit, &input))
        }
        SetEmbeddingModel(input) => {
            let permit =
                authorize_write_in_tx(tx, DomainOperation::SetMemoryEmbeddingModel, &header)?;
            crate::memory_write::authorize_set_embedding_model(tx, &permit, &input)?;
            result(crate::memory_write::set_embedding_model_in_tx(
                tx,
                &permit,
                &input,
                header.deadline_ms,
            ))
        }
        AppendMemoryHistory(input) => {
            let permit = principal(tx, &header, MixedParent::Proposal)?;
            result(crate::memory_write::append_history_in_tx(
                tx, &permit, &input,
            ))
        }
        CommitCompaction(input) => {
            let permit = principal(tx, &header, MixedParent::Compaction)?;
            result(crate::memory_lineage::commit_memory_compaction_in_tx(
                tx, &permit, &input,
            ))
        }
        LinkPremises(input) => {
            let permit = principal(tx, &header, MixedParent::Proposal)?;
            result(crate::memory_lineage::link_premises_in_tx(
                tx, &permit, &input,
            ))
        }
        WriteTemporal(input) => {
            let permit = principal(tx, &header, MixedParent::Proposal)?;
            result(crate::memory_lineage::write_temporal_in_tx(
                tx, &permit, &input,
            ))
        }
        DeleteSourceLineage(input) => {
            let permit = principal(tx, &header, MixedParent::SourceDeletion)?;
            result(crate::memory_lineage::delete_source_lineage_in_tx(
                tx, &permit, &input,
            ))
        }
        DetachTranscript(input) => {
            let permit = principal(tx, &header, MixedParent::TranscriptDeletion)?;
            result(crate::memory_lineage::detach_transcript_in_tx(
                tx, &permit, &input,
            ))
        }
        PurgeMemory(input) => {
            let permit = principal(tx, &header, MixedParent::SourceDeletion)?;
            result(crate::memory_lineage::purge_memory_in_tx(
                tx, &permit, &input,
            ))
        }
        PurgeColdMemory(input) => {
            let permit = principal(tx, &header, MixedParent::SourceDeletion)?;
            result(crate::memory_lineage::purge_cold_memory_in_tx(
                tx, &permit, &input,
            ))
        }
        PurgeSummary(input) => {
            let permit = principal(tx, &header, MixedParent::TranscriptDeletion)?;
            result(crate::memory_lineage::purge_summary_in_tx(
                tx, &permit, &input,
            ))
        }
        FinalizeDreaming(input) => {
            let permit = principal(tx, &header, MixedParent::Dreaming)?;
            result(crate::memory_heads::finalize_dreaming_heads_in_tx(
                tx, &permit, &input,
            ))
        }
        UpsertThread(input) => {
            let permit = principal(tx, &header, MixedParent::Dreaming)?;
            result(crate::memory_heads::upsert_thread_in_tx(
                tx, &permit, &input,
            ))
        }
        UnlinkThread(input) => {
            let permit = principal(tx, &header, MixedParent::TranscriptDeletion)?;
            result(crate::memory_heads::unlink_thread_in_tx(
                tx, &permit, &input,
            ))
        }
        EnqueueHints(input) => {
            let permit = authorize_write_in_tx(tx, DomainOperation::EnqueueHintJob, &header)?;
            crate::jobs::authorize_enqueue_hints(tx, &permit, &input)?;
            result(crate::jobs::enqueue_hints(tx, &permit, &input))
        }
        ApplyDocumentChunk(input) => {
            let permit = authorize_write_in_tx(tx, DomainOperation::ApplyDocumentChunk, &header)?;
            result(crate::jobs::apply_document_chunk_in_tx(tx, &permit, &input))
        }
        PurgeDocument(input) => {
            let permit = principal(tx, &header, MixedParent::SourceDeletion)?;
            result(crate::jobs::purge_document_in_tx(tx, &permit, &input))
        }
        CancelJobRepair(input) => {
            let permit = authorize_write_in_tx(tx, DomainOperation::CancelDomainJobs, &header)?;
            crate::jobs::authorize_cancel(tx, &permit, &input)?;
            result(crate::jobs::cancel(tx, &permit, &input))
        }
        RequeueJobRepair(input) => {
            let permit = authorize_write_in_tx(tx, DomainOperation::RequeueDomainJobs, &header)?;
            crate::jobs::authorize_requeue(tx, &permit, &input)?;
            result(crate::jobs::requeue(tx, &permit, &input))
        }
        PruneJobRepair(input) => {
            let permit = authorize_write_in_tx(tx, DomainOperation::PruneDomainJobs, &header)?;
            crate::jobs::authorize_prune(tx, &permit, &input)?;
            result(crate::jobs::prune(tx, &permit, &input))
        }
        CancelBoardProjection(input) => {
            let permit = principal(tx, &header, MixedParent::BoardDeletion)?;
            result(crate::jobs::cancel_board_projection_in_tx(
                tx, &permit, &input,
            ))
        }
        RequeueQuarantinedCaptures(input) => {
            let permit = authorize_capture_repair_parent_in_tx(tx, &header)?;
            result(crate::capture_jobs::requeue_quarantined_in_tx(
                tx, &permit, &input,
            ))
        }
        PurgeCaptureSession(input) => {
            let permit = principal(tx, &header, MixedParent::TranscriptDeletion)?;
            result(crate::capture_jobs::purge_capture_session_in_tx(
                tx, &permit, &input,
            ))
        }
    }
}
