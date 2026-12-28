use crate::domain_authority::{DomainPolicy, Permit};
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Result};

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RememberMemoryPayload {
    pub input: MemoryInput,
    pub transcript: Option<RememberTranscript>,
    pub supersede: Option<RememberSupersede>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModifyMemoryPayload {
    pub memory: MemoryVersion,
    pub patch: MemoryPatch,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForgetMemoryPayload {
    pub memory: MemoryVersion,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoverMemoryPayload {
    pub memory: MemoryVersion,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SupersedeMemoryPayload {
    pub memory: MemoryVersion,
    pub replacement: MemoryVersion,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordMemoryAccessPayload {
    pub memory_ids: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApplyMemoryEmbeddingPayload {
    pub items: Vec<EmbeddingUpdate>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeduplicateMemoryPayload {
    pub keeper: MemoryVersion,
    pub duplicates: Vec<MemoryVersion>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForgetStaleMemoryBatchPayload {
    pub memories: Vec<MemoryVersion>,
    pub reason: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetMemoryEmbeddingModelPayload {
    pub memories: Vec<MemoryVersion>,
    pub model: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetireLegacyExtractionPayload {
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AnswerReflectionPayload {
    pub reflection_id: String,
    pub answer: MemoryInput,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvalidateMemoryLineagePayload {
    pub evidence: EvidenceRef,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordSessionCandidatesPayload {
    pub candidates: Vec<SessionCandidate>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrackSessionFtsPayload {
    pub memory_ids: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordSessionFeedbackPayload {
    pub memory_id: String,
    pub feedback: SessionFeedback,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveAggregateMemoryPayload {
    pub query: String,
    pub input: MemoryInput,
    pub premises: Vec<EvidenceRef>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitMemoryCompactionPayload {
    pub input: CompactionInput,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PurgeAuthoredMemoryPagePayload {
    pub author_user_id: Option<String>,
    pub classification_id: Option<String>,
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitMemoryHeadPayload {
    pub input: HeadCommit,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadMemoryHeadPayload {
    pub revision: Option<u64>,
    pub pass_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InspectMemoryHeadPayload {
    pub content: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanHeadPublicationPayload {
    pub revision: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AckHeadPublicationPayload {
    pub revision: u64,
    pub content_hash: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetAgentArchivedPayload {
    pub archived: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArchiveAndRemoveAgentPayload {
    pub reason: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BeginAgentPurgePayload {
    pub job_id: String,
    pub remove_roster: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NextAgentPurgePayload {
    pub job_id: String,
    pub generation: u64,
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FinishAgentPurgePayload {
    pub job_id: String,
    pub generation: u64,
    pub removed_artifacts: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FailAgentPurgePayload {
    pub job_id: String,
    pub generation: u64,
    pub reason: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadAgentPurgePayload {
    pub job_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetainMemoryPagePayload {
    pub cutoff: String,
    pub cold: bool,
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdmitDocumentJobPayload {
    pub input: DocumentInput,
    pub attempt_cap: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaseDocumentJobPayload {
    pub lease: LeaseInput,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdvanceDocumentJobPayload {
    pub stage: DocumentStage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApplyDocumentChunkPayload {
    pub input: DomainDocumentChunk,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettleDocumentJobPayload {
    pub outcome: DocumentOutcome,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteDocumentJobPayload {
    pub document_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnqueueHintJobPayload {
    pub memory: MemoryVersion,
    pub attempt_cap: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaseHintJobPayload {
    pub lease: LeaseInput,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenewHintJobPayload {
    pub expires_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettleHintJobPayload {
    pub hints: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReleaseHintJobPayload {
    pub reason: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FailHintJobPayload {
    pub reason: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoverHintJobsPayload {
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CancelDomainJobsPayload {
    pub kind: MemoryJobKind,
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequeueDomainJobsPayload {
    pub kind: MemoryJobKind,
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PruneDomainJobsPayload {
    pub kind: MemoryJobKind,
    pub cutoff: String,
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaseBoardProjectionPayload {
    pub lease: LeaseInput,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApplyBoardRecipientPayload {
    pub recipient_agent_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettleBoardProjectionPayload {
    pub outcome: BoardOutcome,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoverBoardProjectionsPayload {
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaseCaptureJobPayload {
    pub lease: LeaseInput,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnqueueCaptureJobPayload {
    pub input: CaptureInput,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnqueueHookCapturePayload {
    pub input: HookCaptureInput,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordLivePromptPayload {
    pub input: LiveCaptureInput,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PromoteDeferredCapturesPayload {
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScheduleLiveCaptureIndexPayload {
    pub activity_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DropConflictingCapturePayload {
    pub source_identity: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoverCaptureJobsPayload {
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettleCaptureUploadPayload {
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequeueQuarantinedCapturesPayload {
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetryDeadCapturePayload {
    pub job_id: String,
    pub expected_reason: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FinishCaptureJobPayload {
    pub outcome: CaptureCompletion,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FailCaptureJobPayload {
    pub reason: String,
    pub permanent: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReleaseCaptureJobPayload {
    pub reason: String,
    pub retry_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DropCaptureJobPayload {
    pub reason: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeferCaptureJobPayload {
    pub reason: String,
    pub retry_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScrubCaptureJobsPayload {
    pub cutoff: String,
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DomainWriteRequest {
    pub request_id: String,
    pub now: String,
    pub deadline_ms: u64,
    pub actor: DomainActor,
    pub target: DomainTarget,
    pub operation: DomainWriteOperation,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", content = "input", deny_unknown_fields)]
pub enum DomainWriteOperation {
    #[serde(rename = "memory.remember")]
    RememberMemory(RememberMemoryPayload),
    #[serde(rename = "memory.modify")]
    ModifyMemory(ModifyMemoryPayload),
    #[serde(rename = "memory.forget")]
    ForgetMemory(ForgetMemoryPayload),
    #[serde(rename = "memory.recover")]
    RecoverMemory(RecoverMemoryPayload),
    #[serde(rename = "memory.supersede")]
    SupersedeMemory(SupersedeMemoryPayload),
    #[serde(rename = "memory.recordAccess")]
    RecordMemoryAccess(RecordMemoryAccessPayload),
    #[serde(rename = "memory.applyEmbedding")]
    ApplyMemoryEmbedding(ApplyMemoryEmbeddingPayload),
    #[serde(rename = "memory.deduplicate")]
    DeduplicateMemory(DeduplicateMemoryPayload),
    #[serde(rename = "memory.forgetStaleBatch")]
    ForgetStaleMemoryBatch(ForgetStaleMemoryBatchPayload),
    #[serde(rename = "memory.setEmbeddingModel")]
    SetMemoryEmbeddingModel(SetMemoryEmbeddingModelPayload),
    #[serde(rename = "memory.retireLegacyExtraction")]
    RetireLegacyExtraction(RetireLegacyExtractionPayload),
    #[serde(rename = "memory.answerReflection")]
    AnswerReflection(AnswerReflectionPayload),
    #[serde(rename = "lineage.invalidate")]
    InvalidateMemoryLineage(InvalidateMemoryLineagePayload),
    #[serde(rename = "lineage.recordSessionCandidates")]
    RecordSessionCandidates(RecordSessionCandidatesPayload),
    #[serde(rename = "lineage.trackFts")]
    TrackSessionFts(TrackSessionFtsPayload),
    #[serde(rename = "lineage.sessionFeedback")]
    RecordSessionFeedback(RecordSessionFeedbackPayload),
    #[serde(rename = "memory.saveAggregate")]
    SaveAggregateMemory(SaveAggregateMemoryPayload),
    #[serde(rename = "memory.commitCompaction")]
    CommitMemoryCompaction(CommitMemoryCompactionPayload),
    #[serde(rename = "memory.purgeAuthoredPage")]
    PurgeAuthoredMemoryPage(PurgeAuthoredMemoryPagePayload),
    #[serde(rename = "head.commit")]
    CommitMemoryHead(CommitMemoryHeadPayload),
    #[serde(rename = "head.ackPublication")]
    AckHeadPublication(AckHeadPublicationPayload),
    #[serde(rename = "agent.setArchived")]
    SetAgentArchived(SetAgentArchivedPayload),
    #[serde(rename = "agent.archiveAndRemove")]
    ArchiveAndRemoveAgent(ArchiveAndRemoveAgentPayload),
    #[serde(rename = "agent.purgeBegin")]
    BeginAgentPurge(BeginAgentPurgePayload),
    #[serde(rename = "agent.purgeNext")]
    NextAgentPurge(NextAgentPurgePayload),
    #[serde(rename = "agent.purgeFinish")]
    FinishAgentPurge(FinishAgentPurgePayload),
    #[serde(rename = "agent.purgeFail")]
    FailAgentPurge(FailAgentPurgePayload),
    #[serde(rename = "memory.retentionPage")]
    RetainMemoryPage(RetainMemoryPagePayload),
    #[serde(rename = "job.admitDocument")]
    AdmitDocumentJob(AdmitDocumentJobPayload),
    #[serde(rename = "job.leaseDocument")]
    LeaseDocumentJob(LeaseDocumentJobPayload),
    #[serde(rename = "job.advanceDocument")]
    AdvanceDocumentJob(AdvanceDocumentJobPayload),
    #[serde(rename = "job.applyDocumentChunk")]
    ApplyDocumentChunk(ApplyDocumentChunkPayload),
    #[serde(rename = "job.settleDocument")]
    SettleDocumentJob(SettleDocumentJobPayload),
    #[serde(rename = "job.deleteDocument")]
    DeleteDocumentJob(DeleteDocumentJobPayload),
    #[serde(rename = "job.enqueueHints")]
    EnqueueHintJob(EnqueueHintJobPayload),
    #[serde(rename = "job.leaseHints")]
    LeaseHintJob(LeaseHintJobPayload),
    #[serde(rename = "job.renewHints")]
    RenewHintJob(RenewHintJobPayload),
    #[serde(rename = "job.settleHints")]
    SettleHintJob(SettleHintJobPayload),
    #[serde(rename = "job.releaseHints")]
    ReleaseHintJob(ReleaseHintJobPayload),
    #[serde(rename = "job.failHints")]
    FailHintJob(FailHintJobPayload),
    #[serde(rename = "job.recoverHints")]
    RecoverHintJobs(RecoverHintJobsPayload),
    #[serde(rename = "job.cancel")]
    CancelDomainJobs(CancelDomainJobsPayload),
    #[serde(rename = "job.requeue")]
    RequeueDomainJobs(RequeueDomainJobsPayload),
    #[serde(rename = "job.prune")]
    PruneDomainJobs(PruneDomainJobsPayload),
    #[serde(rename = "job.leaseBoardProjection")]
    LeaseBoardProjection(LeaseBoardProjectionPayload),
    #[serde(rename = "job.applyBoardRecipient")]
    ApplyBoardRecipient(ApplyBoardRecipientPayload),
    #[serde(rename = "job.settleBoardProjection")]
    SettleBoardProjection(SettleBoardProjectionPayload),
    #[serde(rename = "job.recoverBoardProjections")]
    RecoverBoardProjections(RecoverBoardProjectionsPayload),
    #[serde(rename = "capture.lease")]
    LeaseCaptureJob(LeaseCaptureJobPayload),
    #[serde(rename = "capture.enqueue")]
    EnqueueCaptureJob(EnqueueCaptureJobPayload),
    #[serde(rename = "capture.enqueueHook")]
    EnqueueHookCapture(EnqueueHookCapturePayload),
    #[serde(rename = "capture.recordLivePrompt")]
    RecordLivePrompt(RecordLivePromptPayload),
    #[serde(rename = "capture.promote")]
    PromoteDeferredCaptures(PromoteDeferredCapturesPayload),
    #[serde(rename = "capture.scheduleLiveIndex")]
    ScheduleLiveCaptureIndex(ScheduleLiveCaptureIndexPayload),
    #[serde(rename = "capture.dropConflictingTurn")]
    DropConflictingCapture(DropConflictingCapturePayload),
    #[serde(rename = "capture.recover")]
    RecoverCaptureJobs(RecoverCaptureJobsPayload),
    #[serde(rename = "capture.settleUpload")]
    SettleCaptureUpload(SettleCaptureUploadPayload),
    #[serde(rename = "capture.requeueQuarantined")]
    RequeueQuarantinedCaptures(RequeueQuarantinedCapturesPayload),
    #[serde(rename = "capture.retryDead")]
    RetryDeadCapture(RetryDeadCapturePayload),
    #[serde(rename = "capture.commitLiveTurn")]
    CommitLiveCaptureTurn(CommitLiveCaptureTurnPayload),
    #[serde(rename = "capture.finish")]
    FinishCaptureJob(FinishCaptureJobPayload),
    #[serde(rename = "capture.fail")]
    FailCaptureJob(FailCaptureJobPayload),
    #[serde(rename = "capture.release")]
    ReleaseCaptureJob(ReleaseCaptureJobPayload),
    #[serde(rename = "capture.drop")]
    DropCaptureJob(DropCaptureJobPayload),
    #[serde(rename = "capture.defer")]
    DeferCaptureJob(DeferCaptureJobPayload),
    #[serde(rename = "capture.scrub")]
    ScrubCaptureJobs(ScrubCaptureJobsPayload),
}

impl DomainWriteRequest {
    pub fn header(&self) -> DomainWriteHeader {
        DomainWriteHeader {
            request_id: self.request_id.clone(),
            now: self.now.clone(),
            deadline_ms: self.deadline_ms,
            actor: self.actor.clone(),
            target: self.target.clone(),
        }
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DomainReadRequest {
    pub reader: crate::isolation_contract::ReaderInput,
    pub target: DomainScope,
    pub operation: DomainReadOperation,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", content = "input", deny_unknown_fields)]
pub enum DomainReadOperation {
    #[serde(rename = "head.read")]
    ReadMemoryHead(ReadMemoryHeadPayload),
    #[serde(rename = "head.inspect")]
    InspectMemoryHead(InspectMemoryHeadPayload),
    #[serde(rename = "head.publicationPlan")]
    PlanHeadPublication(PlanHeadPublicationPayload),
    #[serde(rename = "agent.purgeStatus")]
    ReadAgentPurge(ReadAgentPurgePayload),
}

impl DomainReadRequest {
    pub fn header(&self) -> DomainReadHeader {
        DomainReadHeader {
            reader: self.reader.clone(),
            target: self.target.clone(),
        }
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[derive(Copy, PartialEq, Eq)]
pub enum DomainOperation {
    #[serde(rename = "memory.remember")]
    RememberMemory,
    #[serde(rename = "memory.modify")]
    ModifyMemory,
    #[serde(rename = "memory.forget")]
    ForgetMemory,
    #[serde(rename = "memory.recover")]
    RecoverMemory,
    #[serde(rename = "memory.supersede")]
    SupersedeMemory,
    #[serde(rename = "memory.recordAccess")]
    RecordMemoryAccess,
    #[serde(rename = "memory.applyEmbedding")]
    ApplyMemoryEmbedding,
    #[serde(rename = "memory.deduplicate")]
    DeduplicateMemory,
    #[serde(rename = "memory.forgetStaleBatch")]
    ForgetStaleMemoryBatch,
    #[serde(rename = "memory.setEmbeddingModel")]
    SetMemoryEmbeddingModel,
    #[serde(rename = "memory.retireLegacyExtraction")]
    RetireLegacyExtraction,
    #[serde(rename = "memory.answerReflection")]
    AnswerReflection,
    #[serde(rename = "lineage.invalidate")]
    InvalidateMemoryLineage,
    #[serde(rename = "lineage.recordSessionCandidates")]
    RecordSessionCandidates,
    #[serde(rename = "lineage.trackFts")]
    TrackSessionFts,
    #[serde(rename = "lineage.sessionFeedback")]
    RecordSessionFeedback,
    #[serde(rename = "memory.saveAggregate")]
    SaveAggregateMemory,
    #[serde(rename = "memory.commitCompaction")]
    CommitMemoryCompaction,
    #[serde(rename = "memory.purgeAuthoredPage")]
    PurgeAuthoredMemoryPage,
    #[serde(rename = "head.commit")]
    CommitMemoryHead,
    #[serde(rename = "head.read")]
    ReadMemoryHead,
    #[serde(rename = "head.inspect")]
    InspectMemoryHead,
    #[serde(rename = "head.publicationPlan")]
    PlanHeadPublication,
    #[serde(rename = "head.ackPublication")]
    AckHeadPublication,
    #[serde(rename = "agent.setArchived")]
    SetAgentArchived,
    #[serde(rename = "agent.archiveAndRemove")]
    ArchiveAndRemoveAgent,
    #[serde(rename = "agent.purgeBegin")]
    BeginAgentPurge,
    #[serde(rename = "agent.purgeNext")]
    NextAgentPurge,
    #[serde(rename = "agent.purgeFinish")]
    FinishAgentPurge,
    #[serde(rename = "agent.purgeFail")]
    FailAgentPurge,
    #[serde(rename = "agent.purgeStatus")]
    ReadAgentPurge,
    #[serde(rename = "memory.retentionPage")]
    RetainMemoryPage,
    #[serde(rename = "job.admitDocument")]
    AdmitDocumentJob,
    #[serde(rename = "job.leaseDocument")]
    LeaseDocumentJob,
    #[serde(rename = "job.advanceDocument")]
    AdvanceDocumentJob,
    #[serde(rename = "job.applyDocumentChunk")]
    ApplyDocumentChunk,
    #[serde(rename = "job.settleDocument")]
    SettleDocumentJob,
    #[serde(rename = "job.deleteDocument")]
    DeleteDocumentJob,
    #[serde(rename = "job.enqueueHints")]
    EnqueueHintJob,
    #[serde(rename = "job.leaseHints")]
    LeaseHintJob,
    #[serde(rename = "job.renewHints")]
    RenewHintJob,
    #[serde(rename = "job.settleHints")]
    SettleHintJob,
    #[serde(rename = "job.releaseHints")]
    ReleaseHintJob,
    #[serde(rename = "job.failHints")]
    FailHintJob,
    #[serde(rename = "job.recoverHints")]
    RecoverHintJobs,
    #[serde(rename = "job.cancel")]
    CancelDomainJobs,
    #[serde(rename = "job.requeue")]
    RequeueDomainJobs,
    #[serde(rename = "job.prune")]
    PruneDomainJobs,
    #[serde(rename = "job.leaseBoardProjection")]
    LeaseBoardProjection,
    #[serde(rename = "job.applyBoardRecipient")]
    ApplyBoardRecipient,
    #[serde(rename = "job.settleBoardProjection")]
    SettleBoardProjection,
    #[serde(rename = "job.recoverBoardProjections")]
    RecoverBoardProjections,
    #[serde(rename = "capture.lease")]
    LeaseCaptureJob,
    #[serde(rename = "capture.enqueue")]
    EnqueueCaptureJob,
    #[serde(rename = "capture.enqueueHook")]
    EnqueueHookCapture,
    #[serde(rename = "capture.recordLivePrompt")]
    RecordLivePrompt,
    #[serde(rename = "capture.promote")]
    PromoteDeferredCaptures,
    #[serde(rename = "capture.scheduleLiveIndex")]
    ScheduleLiveCaptureIndex,
    #[serde(rename = "capture.dropConflictingTurn")]
    DropConflictingCapture,
    #[serde(rename = "capture.recover")]
    RecoverCaptureJobs,
    #[serde(rename = "capture.settleUpload")]
    SettleCaptureUpload,
    #[serde(rename = "capture.requeueQuarantined")]
    RequeueQuarantinedCaptures,
    #[serde(rename = "capture.retryDead")]
    RetryDeadCapture,
    #[serde(rename = "capture.commitLiveTurn")]
    CommitLiveCaptureTurn,
    #[serde(rename = "capture.finish")]
    FinishCaptureJob,
    #[serde(rename = "capture.fail")]
    FailCaptureJob,
    #[serde(rename = "capture.release")]
    ReleaseCaptureJob,
    #[serde(rename = "capture.drop")]
    DropCaptureJob,
    #[serde(rename = "capture.defer")]
    DeferCaptureJob,
    #[serde(rename = "capture.scrub")]
    ScrubCaptureJobs,
}

macro_rules! route_domain {
    ($( $variant:ident => $wire:literal, $policy:ident; )*) => {
        impl DomainOperation {
            pub const ALL: &[Self] = &[$(Self::$variant),*];
            pub fn from_name(name: &str) -> Option<Self> {
                match name {
                    $($wire => Some(Self::$variant),)*
                    _ => None,
                }
            }
            pub fn name(self) -> &'static str {
                match self { $(Self::$variant => $wire,)* }
            }
            pub(crate) fn policy(self) -> DomainPolicy {
                match self { $(Self::$variant => DomainPolicy::$policy,)* }
            }
            pub fn mutating(self) -> bool { self.policy() != DomainPolicy::Read }
        }
    }
}

route_domain! {
    RememberMemory => "memory.remember", Remember;
    ModifyMemory => "memory.modify", Modify;
    ForgetMemory => "memory.forget", Forget;
    RecoverMemory => "memory.recover", Recover;
    SupersedeMemory => "memory.supersede", Modify;
    RecordMemoryAccess => "memory.recordAccess", Recall;
    ApplyMemoryEmbedding => "memory.applyEmbedding", Remember;
    DeduplicateMemory => "memory.deduplicate", Admin;
    ForgetStaleMemoryBatch => "memory.forgetStaleBatch", Admin;
    SetMemoryEmbeddingModel => "memory.setEmbeddingModel", Admin;
    RetireLegacyExtraction => "memory.retireLegacyExtraction", Admin;
    AnswerReflection => "memory.answerReflection", Remember;
    InvalidateMemoryLineage => "lineage.invalidate", Modify;
    RecordSessionCandidates => "lineage.recordSessionCandidates", Recall;
    TrackSessionFts => "lineage.trackFts", Recall;
    RecordSessionFeedback => "lineage.sessionFeedback", Recall;
    SaveAggregateMemory => "memory.saveAggregate", Remember;
    CommitMemoryCompaction => "memory.commitCompaction", Remember;
    PurgeAuthoredMemoryPage => "memory.purgeAuthoredPage", Admin;
    CommitMemoryHead => "head.commit", Local;
    ReadMemoryHead => "head.read", Read;
    InspectMemoryHead => "head.inspect", Read;
    PlanHeadPublication => "head.publicationPlan", Read;
    AckHeadPublication => "head.ackPublication", Admin;
    SetAgentArchived => "agent.setArchived", Admin;
    ArchiveAndRemoveAgent => "agent.archiveAndRemove", Local;
    BeginAgentPurge => "agent.purgeBegin", Admin;
    NextAgentPurge => "agent.purgeNext", Admin;
    FinishAgentPurge => "agent.purgeFinish", Admin;
    FailAgentPurge => "agent.purgeFail", Admin;
    ReadAgentPurge => "agent.purgeStatus", Read;
    RetainMemoryPage => "memory.retentionPage", Scheduler;
    AdmitDocumentJob => "job.admitDocument", Documents;
    LeaseDocumentJob => "job.leaseDocument", Scheduler;
    AdvanceDocumentJob => "job.advanceDocument", Document;
    ApplyDocumentChunk => "job.applyDocumentChunk", Document;
    SettleDocumentJob => "job.settleDocument", Document;
    DeleteDocumentJob => "job.deleteDocument", Documents;
    EnqueueHintJob => "job.enqueueHints", Admin;
    LeaseHintJob => "job.leaseHints", Scheduler;
    RenewHintJob => "job.renewHints", Hints;
    SettleHintJob => "job.settleHints", Hints;
    ReleaseHintJob => "job.releaseHints", Hints;
    FailHintJob => "job.failHints", Hints;
    RecoverHintJobs => "job.recoverHints", Scheduler;
    CancelDomainJobs => "job.cancel", Admin;
    RequeueDomainJobs => "job.requeue", Admin;
    PruneDomainJobs => "job.prune", Admin;
    LeaseBoardProjection => "job.leaseBoardProjection", Scheduler;
    ApplyBoardRecipient => "job.applyBoardRecipient", Board;
    SettleBoardProjection => "job.settleBoardProjection", Board;
    RecoverBoardProjections => "job.recoverBoardProjections", Scheduler;
    LeaseCaptureJob => "capture.lease", Scheduler;
    EnqueueCaptureJob => "capture.enqueue", Remember;
    EnqueueHookCapture => "capture.enqueueHook", Remember;
    RecordLivePrompt => "capture.recordLivePrompt", Remember;
    PromoteDeferredCaptures => "capture.promote", Scheduler;
    ScheduleLiveCaptureIndex => "capture.scheduleLiveIndex", Remember;
    DropConflictingCapture => "capture.dropConflictingTurn", Remember;
    RecoverCaptureJobs => "capture.recover", Scheduler;
    SettleCaptureUpload => "capture.settleUpload", Scheduler;
    RequeueQuarantinedCaptures => "capture.requeueQuarantined", Admin;
    RetryDeadCapture => "capture.retryDead", Admin;
    CommitLiveCaptureTurn => "capture.commitLiveTurn", Capture;
    FinishCaptureJob => "capture.finish", Capture;
    FailCaptureJob => "capture.fail", Capture;
    ReleaseCaptureJob => "capture.release", Capture;
    DropCaptureJob => "capture.drop", Capture;
    DeferCaptureJob => "capture.defer", Capture;
    ScrubCaptureJobs => "capture.scrub", Scheduler;
}

fn decode<T: serde::de::DeserializeOwned>(payload: serde_json::Value) -> Result<T> {
    serde_json::from_value(payload).map_err(|error| Error::Invalid(error.to_string()))
}

#[derive(Debug)]
pub enum DomainRequest {
    Write(Box<DomainWriteRequest>),
    Read(Box<DomainReadRequest>),
}

impl DomainRequest {
    pub fn decode(
        operation: DomainOperation,
        payload: serde_json::Value,
        request_id: Option<&str>,
    ) -> Result<Self> {
        let request = if operation.mutating() {
            let request: DomainWriteRequest = decode(payload)?;
            if request_id != Some(request.request_id.as_str())
                || operation != request.operation.operation()
            {
                return Err(Error::Invalid(
                    "Envelope and domain command disagree".into(),
                ));
            }
            Self::Write(Box::new(request))
        } else {
            let request: DomainReadRequest = decode(payload)?;
            if request_id.is_some() || operation != request.operation.operation() {
                return Err(Error::Invalid("Envelope and domain read disagree".into()));
            }
            Self::Read(Box::new(request))
        };
        Ok(request)
    }
}

macro_rules! route_handlers {
    ($kind:ident; $( $variant:ident => $module:ident::$authorize:ident, $run:ident; )*) => {
        impl $kind {
            pub fn operation(&self) -> DomainOperation {
                match self { $(Self::$variant(_) => DomainOperation::$variant,)* }
            }
            pub fn authorize(&self, tx: &mut Tx<'_>, permit: &Permit) -> Result<()> {
                match self { $(Self::$variant(input) => crate::$module::$authorize(tx, permit, input),)* }
            }
            pub fn execute(&self, tx: &mut Tx<'_>, permit: &Permit) -> Result<serde_json::Value> {
                match self {
                    $(Self::$variant(input) => serde_json::to_value(crate::$module::$run(tx, permit, input)?)
                        .map_err(|error| Error::Invalid(error.to_string())),)*
                }
            }
        }
    }
}

route_handlers! { DomainWriteOperation;
    RememberMemory => memory_write::authorize_remember_memory, remember_memory;
    ModifyMemory => memory_write::authorize_modify_memory, modify_memory;
    ForgetMemory => memory_write::authorize_forget_memory, forget_memory;
    RecoverMemory => memory_write::authorize_recover_memory, recover_memory;
    SupersedeMemory => memory_write::authorize_supersede_memory, supersede_memory;
    RecordMemoryAccess => memory_write::authorize_record_memory_access, record_memory_access;
    ApplyMemoryEmbedding => memory_write::authorize_apply_memory_embedding, apply_memory_embedding;
    DeduplicateMemory => memory_write::authorize_deduplicate_memory, deduplicate_memory;
    ForgetStaleMemoryBatch => memory_write::authorize_forget_stale_memory_batch, forget_stale_memory_batch;
    SetMemoryEmbeddingModel => memory_write::authorize_set_memory_embedding_model, set_memory_embedding_model;
    RetireLegacyExtraction => memory_write::authorize_retire_legacy_extraction, retire_legacy_extraction;
    AnswerReflection => memory_write::authorize_answer_reflection, answer_reflection_in_tx;
    InvalidateMemoryLineage => memory_lineage::authorize_invalidate_memory_lineage, invalidate_memory_lineage;
    RecordSessionCandidates => memory_lineage::authorize_record_session_candidates, record_session_candidates;
    TrackSessionFts => memory_lineage::authorize_track_session_fts, track_session_fts;
    RecordSessionFeedback => memory_lineage::authorize_record_session_feedback, record_session_feedback;
    SaveAggregateMemory => memory_lineage::authorize_save_aggregate_memory, save_aggregate_memory;
    CommitMemoryCompaction => memory_lineage::authorize_commit_memory_compaction, commit_memory_compaction_in_tx;
    PurgeAuthoredMemoryPage => memory_lineage::authorize_purge_authored_memory_page, purge_authored_memory_page;
    CommitMemoryHead => memory_heads::authorize_commit_memory_head, commit_memory_head;
    AckHeadPublication => memory_heads::authorize_ack_head_publication, ack_head_publication;
    SetAgentArchived => agent_removal::authorize_set_agent_archived, set_agent_archived;
    ArchiveAndRemoveAgent => agent_removal::authorize_archive_and_remove_agent, archive_and_remove_agent;
    BeginAgentPurge => agent_removal::authorize_begin_agent_purge, begin_agent_purge;
    NextAgentPurge => agent_removal::authorize_next_agent_purge, next_agent_purge;
    FinishAgentPurge => agent_removal::authorize_finish_agent_purge, finish_agent_purge;
    FailAgentPurge => agent_removal::authorize_fail_agent_purge, fail_agent_purge;
    RetainMemoryPage => agent_removal::authorize_retain_memory_page, retain_memory_page;
    AdmitDocumentJob => jobs::authorize_admit_document_job, admit_document_job;
    LeaseDocumentJob => jobs::authorize_lease_document_job, lease_document_job;
    AdvanceDocumentJob => jobs::authorize_advance_document_job, advance_document_job;
    ApplyDocumentChunk => jobs::authorize_apply_document_chunk, apply_document_chunk_in_tx;
    SettleDocumentJob => jobs::authorize_settle_document_job, settle_document_job;
    DeleteDocumentJob => jobs::authorize_delete_document_job, delete_document_job;
    EnqueueHintJob => jobs::authorize_enqueue_hint_job, enqueue_hint_job;
    LeaseHintJob => jobs::authorize_lease_hint_job, lease_hint_job;
    RenewHintJob => jobs::authorize_renew_hint_job, renew_hint_job;
    SettleHintJob => jobs::authorize_settle_hint_job, settle_hint_job;
    ReleaseHintJob => jobs::authorize_release_hint_job, release_hint_job;
    FailHintJob => jobs::authorize_fail_hint_job, fail_hint_job;
    RecoverHintJobs => jobs::authorize_recover_hint_jobs, recover_hint_jobs;
    CancelDomainJobs => jobs::authorize_cancel_domain_jobs, cancel_domain_jobs;
    RequeueDomainJobs => jobs::authorize_requeue_domain_jobs, requeue_domain_jobs;
    PruneDomainJobs => jobs::authorize_prune_domain_jobs, prune_domain_jobs;
    LeaseBoardProjection => jobs::authorize_lease_board_projection, lease_board_projection;
    ApplyBoardRecipient => jobs::authorize_apply_board_recipient, apply_board_recipient;
    SettleBoardProjection => jobs::authorize_settle_board_projection, settle_board_projection;
    RecoverBoardProjections => jobs::authorize_recover_board_projections, recover_board_projections;
    LeaseCaptureJob => capture_jobs::authorize_lease_capture_job, lease_capture_job;
    EnqueueCaptureJob => capture_jobs::authorize_enqueue_capture_job, enqueue_capture_job;
    EnqueueHookCapture => capture_jobs::authorize_enqueue_hook_capture, enqueue_hook_capture;
    RecordLivePrompt => capture_jobs::authorize_record_live_prompt, record_live_prompt;
    PromoteDeferredCaptures => capture_jobs::authorize_promote_deferred_captures, promote_deferred_captures;
    ScheduleLiveCaptureIndex => capture_jobs::authorize_schedule_live_capture_index, schedule_live_capture_index;
    DropConflictingCapture => capture_jobs::authorize_drop_conflicting_capture, drop_conflicting_capture;
    RecoverCaptureJobs => capture_jobs::authorize_recover_capture_jobs, recover_capture_jobs;
    SettleCaptureUpload => capture_jobs::authorize_settle_capture_upload, settle_capture_upload;
    RequeueQuarantinedCaptures => capture_jobs::authorize_requeue_quarantined_captures, requeue_quarantined_captures;
    RetryDeadCapture => capture_jobs::authorize_retry_dead_capture, retry_dead_capture;
    CommitLiveCaptureTurn => capture_jobs::authorize_commit_live_capture_turn, commit_live_capture_turn;
    FinishCaptureJob => capture_jobs::authorize_finish_capture_job, finish_capture_job;
    FailCaptureJob => capture_jobs::authorize_fail_capture_job, fail_capture_job;
    ReleaseCaptureJob => capture_jobs::authorize_release_capture_job, release_capture_job;
    DropCaptureJob => capture_jobs::authorize_drop_capture_job, drop_capture_job;
    DeferCaptureJob => capture_jobs::authorize_defer_capture_job, defer_capture_job;
    ScrubCaptureJobs => capture_jobs::authorize_scrub_capture_jobs, scrub_capture_jobs;
}

route_handlers! { DomainReadOperation;
    ReadMemoryHead => memory_heads::authorize_read_memory_head, read_memory_head;
    InspectMemoryHead => memory_heads::authorize_inspect_memory_head, inspect_memory_head;
    PlanHeadPublication => memory_heads::authorize_plan_head_publication, plan_head_publication;
    ReadAgentPurge => agent_removal::authorize_read_agent_purge, read_agent_purge;
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitLiveCaptureTurnPayload {
    pub outcome: LiveTurnCommit,
}
