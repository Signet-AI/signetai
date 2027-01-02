use crate::domain_authority::{DomainPolicy, Permit};
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Result};

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RememberMemoryPayload {
    pub input: MemoryInput,
    pub max_content_chars: u32,
    pub chunk_target_chars: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub transcript: Option<RememberTranscript>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub supersede: Option<RememberSupersede>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModifyMemoryPayload {
    pub changed_by: String,
    pub memory: MemoryCondition,
    pub patch: MemoryPatch,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub extraction_status_on_content_change: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    #[serde(deserialize_with = "crate::domain_types::deserialize_present")]
    pub extraction_model_on_content_change: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    #[serde(deserialize_with = "crate::domain_types::deserialize_present")]
    pub embedding_model_on_content_change: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    #[serde(deserialize_with = "crate::domain_types::deserialize_present")]
    pub embedding_vector: Option<Option<Vec<f32>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub embedding_config: Option<EmbeddingCommitConfig>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForgetMemoryPayload {
    pub changed_by: String,
    pub memory: MemoryCondition,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub force: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub preserve_pinned_derived: Option<bool>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoverMemoryPayload {
    pub changed_by: String,
    pub memory: MemoryCondition,
    pub reason: String,
    pub retention_window_ms: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SupersedeMemoryPayload {
    pub changed_by: String,
    pub memory_id: String,
    pub superseded_by: String,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordMemoryAccessPayload {
    pub memory_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub recall: Option<MemoryAccessRecall>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryAccessRecall {
    pub reader: crate::isolation_contract::ReaderInput,
    pub filters: crate::isolation_contract::MemorySearchFilters,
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
    pub keeper: MemoryCondition,
    pub duplicates: Vec<MemoryCondition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub content_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub audit_request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub semantic: Option<SemanticDedupWitness>,
    pub audit: JobRepairAudit,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SemanticDedupWitness {
    pub seed_id: String,
    pub threshold: f64,
    pub members: Vec<SemanticDedupMember>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SemanticDedupMember {
    pub memory_id: String,
    pub embedding_id: String,
    pub content: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForgetStaleMemoryBatchPayload {
    pub memory_ids: Vec<String>,
    pub audit: JobRepairAudit,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub inventory: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub max_confidence: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub max_access_days: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetMemoryEmbeddingModelPayload {
    pub memories: Vec<MemoryVersion>,
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub promotion_fingerprint: Option<String>,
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
    pub source_agent_id: String,
    pub memory_id: String,
    pub author: DomainWriteAuthor,
    pub answer: String,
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
    pub injected_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub reader: Option<crate::isolation_contract::ReaderInput>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrackSessionFtsPayload {
    pub memory_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub reader: Option<crate::isolation_contract::ReaderInput>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordSessionFeedbackPayload {
    pub feedback: std::collections::BTreeMap<String, f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub reader: Option<crate::isolation_contract::ReaderInput>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveAggregateMemoryPayload {
    pub query: String,
    pub input: Box<MemoryInput>,
    pub source_uses: Vec<AggregateEvidenceUse>,
    pub key: String,
    pub content_hash: String,
    pub normalized_content: String,
    pub scope: crate::isolation_contract::ReaderInput,
    pub author: DomainWriteAuthor,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub id: Option<String>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub runtime_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub reader: Option<crate::isolation_contract::ReaderInput>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub pass_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub revision: Option<u64>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub owner_user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub owner_group_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArchiveAndRemoveAgentPayload {
    pub changed_by: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BeginAgentPurgePayload {
    pub job_id: String,
    pub remove_roster: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub changed_by: Option<String>,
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
    pub phase: RetentionPhase,
    pub page: DomainPage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub cold: Option<bool>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdmitDocumentJobPayload {
    pub input: DocumentAdmissionInput,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaseDocumentJobPayload {
    pub lease: LeaseInput,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub max_attempts: Option<u32>,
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
    pub changed_by: String,
    pub document_id: String,
    pub reason: String,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub max_attempts: Option<u32>,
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
    pub audit: JobRepairAudit,
    pub page: DomainPage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub kind: Option<MemoryJobKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub filter: Option<JobRepairFilter>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub cutoff: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequeueDomainJobsPayload {
    pub audit: JobRepairAudit,
    pub page: DomainPage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub kind: Option<MemoryJobKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub filter: Option<JobRepairFilter>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub cutoff: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PruneDomainJobsPayload {
    pub audit: JobRepairAudit,
    pub page: DomainPage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub kind: Option<MemoryJobKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub filter: Option<JobRepairFilter>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub cutoff: Option<String>,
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
    pub artifact: BoardArtifact,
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
    pub prepared: CaptureEnqueue,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnqueueHookCapturePayload {
    pub prepared: CaptureEnqueue,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordPreparedLiveCapturePayload {
    pub input: PreparedLiveCaptureInput,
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
    pub harness: String,
    pub answered: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DropConflictingCapturePayload {
    pub job_id: String,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub idle_before: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequeueQuarantinedCapturesPayload {
    pub page: DomainPage,
    pub dry_run: bool,
    pub max_batch: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub projects: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub older_than: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub error_pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub read_scope: Option<crate::isolation_contract::ReaderInput>,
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
    pub error: String,
    pub terminal: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReleaseCaptureJobPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub retry_at: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DropCaptureJobPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeferCaptureJobPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub retry_at: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScrubCaptureJobsPayload {
    pub page: DomainPage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub cutoff: Option<String>,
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
    #[serde(rename = "agent.ensureLegacyRegistration")]
    EnsureLegacyAgentRegistration(EnsureLegacyAgentRegistrationPayload),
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
    #[serde(rename = "memory.stageEmbeddings")]
    StageMemoryEmbeddings(crate::memory_write::StageEmbeddings),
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
    #[serde(rename = "recall.claim")]
    ClaimRecall(crate::recall::ClaimRecallPayload),
    #[serde(rename = "recall.advanceEpoch")]
    AdvanceRecallEpoch(crate::recall::AdvanceRecallEpochPayload),
    #[serde(rename = "recall.recordSearchObservation")]
    RecordSearchObservation(crate::recall::RecordSearchObservationPayload),
    #[serde(rename = "ontology.createAssertion")]
    CreateAssertion(crate::ontology::CreateAssertion),
    #[serde(rename = "ontology.linkAssertion")]
    LinkAssertion(crate::ontology::LinkAssertion),
    #[serde(rename = "ontology.archiveAssertion")]
    ArchiveAssertion(crate::ontology::ArchiveAssertion),
    #[serde(rename = "ontology.supersedeAssertion")]
    SupersedeAssertion(crate::ontology::SupersedeAssertion),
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
    #[serde(rename = "capture.recordPreparedLiveTurn")]
    RecordPreparedLiveCapture(RecordPreparedLiveCapturePayload),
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
    #[serde(rename = "recall.check")]
    CheckRecall(crate::recall::CheckRecallPayload),
    #[serde(rename = "recall.ledgerRead")]
    ReadRecallLedger(crate::recall::ReadRecallLedgerPayload),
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
    #[serde(rename = "agent.ensureLegacyRegistration")]
    EnsureLegacyAgentRegistration,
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
    #[serde(rename = "memory.stageEmbeddings")]
    StageMemoryEmbeddings,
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
    #[serde(rename = "recall.claim")]
    ClaimRecall,
    #[serde(rename = "recall.advanceEpoch")]
    AdvanceRecallEpoch,
    #[serde(rename = "recall.recordSearchObservation")]
    RecordSearchObservation,
    #[serde(rename = "recall.check")]
    CheckRecall,
    #[serde(rename = "recall.ledgerRead")]
    ReadRecallLedger,
    #[serde(rename = "ontology.createAssertion")]
    CreateAssertion,
    #[serde(rename = "ontology.linkAssertion")]
    LinkAssertion,
    #[serde(rename = "ontology.archiveAssertion")]
    ArchiveAssertion,
    #[serde(rename = "ontology.supersedeAssertion")]
    SupersedeAssertion,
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
    #[serde(rename = "capture.recordPreparedLiveTurn")]
    RecordPreparedLiveCapture,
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
    EnsureLegacyAgentRegistration => "agent.ensureLegacyRegistration", Scheduler;
    RememberMemory => "memory.remember", Remember;
    ModifyMemory => "memory.modify", Modify;
    ForgetMemory => "memory.forget", Forget;
    RecoverMemory => "memory.recover", Recover;
    SupersedeMemory => "memory.supersede", Modify;
    RecordMemoryAccess => "memory.recordAccess", Recall;
    ApplyMemoryEmbedding => "memory.applyEmbedding", Remember;
    StageMemoryEmbeddings => "memory.stageEmbeddings", Admin;
    DeduplicateMemory => "memory.deduplicate", Admin;
    ForgetStaleMemoryBatch => "memory.forgetStaleBatch", Admin;
    SetMemoryEmbeddingModel => "memory.setEmbeddingModel", Admin;
    RetireLegacyExtraction => "memory.retireLegacyExtraction", Admin;
    AnswerReflection => "memory.answerReflection", Remember;
    InvalidateMemoryLineage => "lineage.invalidate", Modify;
    RecordSessionCandidates => "lineage.recordSessionCandidates", Recall;
    TrackSessionFts => "lineage.trackFts", Recall;
    RecordSessionFeedback => "lineage.sessionFeedback", Recall;
    ClaimRecall => "recall.claim", Delivery;
    AdvanceRecallEpoch => "recall.advanceEpoch", Remember;
    RecordSearchObservation => "recall.recordSearchObservation", Delivery;
    CheckRecall => "recall.check", Read;
    ReadRecallLedger => "recall.ledgerRead", Read;
    CreateAssertion => "ontology.createAssertion", Assertion;
    LinkAssertion => "ontology.linkAssertion", Assertion;
    ArchiveAssertion => "ontology.archiveAssertion", Assertion;
    SupersedeAssertion => "ontology.supersedeAssertion", Assertion;
    SaveAggregateMemory => "memory.saveAggregate", Remember;
    CommitMemoryCompaction => "memory.commitCompaction", Remember;
    PurgeAuthoredMemoryPage => "memory.purgeAuthoredPage", Admin;
    CommitMemoryHead => "head.commit", Local;
    ReadMemoryHead => "head.read", Read;
    InspectMemoryHead => "head.inspect", Read;
    PlanHeadPublication => "head.publicationPlan", Read;
    AckHeadPublication => "head.ackPublication", Admin;
    SetAgentArchived => "agent.setArchived", Admin;
    ArchiveAndRemoveAgent => "agent.archiveAndRemove", Admin;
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
    RecordPreparedLiveCapture => "capture.recordPreparedLiveTurn", Remember;
    PromoteDeferredCaptures => "capture.promote", Scheduler;
    ScheduleLiveCaptureIndex => "capture.scheduleLiveIndex", Remember;
    DropConflictingCapture => "capture.dropConflictingTurn", Remember;
    RecoverCaptureJobs => "capture.recover", Scheduler;
    SettleCaptureUpload => "capture.settleUpload", Scheduler;
    RequeueQuarantinedCaptures => "capture.requeueQuarantined", Admin;
    RetryDeadCapture => "capture.retryDead", Admin;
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

#[derive(Clone, Copy)]
pub(crate) enum DomainInput<'a> {
    Read(&'a DomainReadOperation),
    Write(&'a DomainWriteOperation),
}

impl DomainInput<'_> {
    fn operation(self) -> DomainOperation {
        match self {
            Self::Read(value) => value.operation(),
            Self::Write(value) => value.operation(),
        }
    }
}

pub(crate) type Invoke = fn(DomainInput<'_>, &mut Tx<'_>, &Permit) -> Result<serde_json::Value>;
pub(crate) type Authorize = fn(DomainInput<'_>, &mut Tx<'_>, &Permit) -> Result<()>;
pub(crate) type Rehydrate = fn(&mut Tx<'_>, &Permit) -> Result<serde_json::Value>;

pub struct DomainRegistration {
    pub operation: DomainOperation,
    pub owner_kind: &'static str,
    pub(crate) authorize: Option<Authorize>,
    pub(crate) run: Option<Invoke>,
    pub(crate) rehydrate: Option<Rehydrate>,
    #[cfg(feature = "typegen")]
    pub response_type: fn(&ts_rs::Config) -> String,
}

impl DomainRegistration {
    pub fn enabled(&self) -> bool {
        self.run.is_some()
    }
}

pub fn registrations() -> impl Iterator<Item = &'static DomainRegistration> {
    [
        crate::memory_write::REGISTRATIONS,
        crate::memory_lineage::REGISTRATIONS,
        crate::memory_heads::REGISTRATIONS,
        crate::agent_removal::REGISTRATIONS,
        crate::jobs::REGISTRATIONS,
        crate::capture_jobs::REGISTRATIONS,
        crate::recall::REGISTRATIONS,
        crate::ontology::REGISTRATIONS,
    ]
    .into_iter()
    .flatten()
}

fn registered(operation: DomainOperation) -> Option<&'static DomainRegistration> {
    registrations().find(|record| record.operation == operation)
}

fn authorize_registered(input: DomainInput<'_>, tx: &mut Tx<'_>, permit: &Permit) -> Result<()> {
    if let Some(authorize) = registered(input.operation()).and_then(|entry| entry.authorize) {
        authorize(input, tx, permit)?;
    }
    Ok(())
}

fn execute_registered(
    input: DomainInput<'_>,
    tx: &mut Tx<'_>,
    permit: &Permit,
) -> Result<serde_json::Value> {
    let operation = input.operation();
    let run = registered(operation)
        .and_then(|entry| entry.run)
        .ok_or_else(|| Error::Unsupported(operation.name().into()))?;
    run(input, tx, permit)
}

pub fn rehydrate_lease_in_tx(
    operation: DomainOperation,
    tx: &mut Tx<'_>,
    permit: &Permit,
) -> Result<serde_json::Value> {
    let read = registered(operation)
        .and_then(|registration| registration.rehydrate)
        .ok_or_else(|| Error::Unsupported(operation.name().into()))?;
    read(tx, permit)
}

macro_rules! domain_registration {
    ($variant:ident, $response:ty, $kind:literal) => {
        $crate::domain_contract::DomainRegistration {
            operation: $crate::domain_contract::DomainOperation::$variant,
            owner_kind: $kind,
            authorize: None,
            run: None,
            rehydrate: None,
            #[cfg(feature = "typegen")]
            response_type: <$response as ts_rs::TS>::name,
        }
    };
    ($family:ident, $family_ty:ident, $variant:ident, $response:ty, $kind:literal, $authorize:path, $run:path $(, $rehydrate:path)?) => {
        $crate::domain_contract::DomainRegistration {
            operation: $crate::domain_contract::DomainOperation::$variant,
            owner_kind: $kind,
            authorize: Some(|envelope, tx, permit| match envelope {
                $crate::domain_contract::DomainInput::$family($crate::domain_contract::$family_ty::$variant(payload)) => $authorize(tx, permit, payload),
                _ => Err($crate::Error::Invalid("Domain registration command mismatch".into())),
            }),
            run: Some(|envelope, tx, permit| match envelope {
                $crate::domain_contract::DomainInput::$family($crate::domain_contract::$family_ty::$variant(payload)) => { let result: $response = $run(tx, permit, payload)?; serde_json::to_value(result).map_err(|error| $crate::Error::Invalid(error.to_string())) },
                _ => Err($crate::Error::Invalid("Domain registration command mismatch".into())),
            }),
            rehydrate: const {
                let read: Option<$crate::domain_contract::Rehydrate> = domain_registration!(@rehydrate $response $(, $rehydrate)?);
                let op = $crate::domain_contract::DomainOperation::$variant;
                assert!($crate::domain_authority::lease_policy(op).is_some() == read.is_some(), "Only enabled lease grants require a rehydrator");
                read
            },
            #[cfg(feature = "typegen")]
            response_type: <$response as ts_rs::TS>::name,
        }
    };
    (@rehydrate $response:ty) => { None };
    (@rehydrate $response:ty, $read:path) => {
        Some(|tx, permit| {
            let result: $response = $read(tx, permit)?;
            serde_json::to_value(result).map_err(|error| $crate::Error::Invalid(error.to_string()))
        })
    };
}

pub(crate) use domain_registration;

impl DomainReadOperation {
    pub fn operation(&self) -> DomainOperation {
        match self {
            Self::ReadMemoryHead(_) => DomainOperation::ReadMemoryHead,
            Self::InspectMemoryHead(_) => DomainOperation::InspectMemoryHead,
            Self::PlanHeadPublication(_) => DomainOperation::PlanHeadPublication,
            Self::ReadAgentPurge(_) => DomainOperation::ReadAgentPurge,
            Self::CheckRecall(_) => DomainOperation::CheckRecall,
            Self::ReadRecallLedger(_) => DomainOperation::ReadRecallLedger,
        }
    }
    pub fn authorize(&self, tx: &mut Tx<'_>, permit: &Permit) -> Result<()> {
        authorize_registered(DomainInput::Read(self), tx, permit)
    }
    pub fn execute(&self, tx: &mut Tx<'_>, permit: &Permit) -> Result<serde_json::Value> {
        execute_registered(DomainInput::Read(self), tx, permit)
    }
}
impl DomainWriteOperation {
    pub fn operation(&self) -> DomainOperation {
        match self {
            Self::EnsureLegacyAgentRegistration(_) => {
                DomainOperation::EnsureLegacyAgentRegistration
            }
            Self::RememberMemory(_) => DomainOperation::RememberMemory,
            Self::ModifyMemory(_) => DomainOperation::ModifyMemory,
            Self::ForgetMemory(_) => DomainOperation::ForgetMemory,
            Self::RecoverMemory(_) => DomainOperation::RecoverMemory,
            Self::SupersedeMemory(_) => DomainOperation::SupersedeMemory,
            Self::RecordMemoryAccess(_) => DomainOperation::RecordMemoryAccess,
            Self::ApplyMemoryEmbedding(_) => DomainOperation::ApplyMemoryEmbedding,
            Self::StageMemoryEmbeddings(_) => DomainOperation::StageMemoryEmbeddings,
            Self::DeduplicateMemory(_) => DomainOperation::DeduplicateMemory,
            Self::ForgetStaleMemoryBatch(_) => DomainOperation::ForgetStaleMemoryBatch,
            Self::SetMemoryEmbeddingModel(_) => DomainOperation::SetMemoryEmbeddingModel,
            Self::RetireLegacyExtraction(_) => DomainOperation::RetireLegacyExtraction,
            Self::AnswerReflection(_) => DomainOperation::AnswerReflection,
            Self::InvalidateMemoryLineage(_) => DomainOperation::InvalidateMemoryLineage,
            Self::RecordSessionCandidates(_) => DomainOperation::RecordSessionCandidates,
            Self::TrackSessionFts(_) => DomainOperation::TrackSessionFts,
            Self::RecordSessionFeedback(_) => DomainOperation::RecordSessionFeedback,
            Self::ClaimRecall(_) => DomainOperation::ClaimRecall,
            Self::AdvanceRecallEpoch(_) => DomainOperation::AdvanceRecallEpoch,
            Self::RecordSearchObservation(_) => DomainOperation::RecordSearchObservation,
            Self::CreateAssertion(_) => DomainOperation::CreateAssertion,
            Self::LinkAssertion(_) => DomainOperation::LinkAssertion,
            Self::ArchiveAssertion(_) => DomainOperation::ArchiveAssertion,
            Self::SupersedeAssertion(_) => DomainOperation::SupersedeAssertion,
            Self::SaveAggregateMemory(_) => DomainOperation::SaveAggregateMemory,
            Self::CommitMemoryCompaction(_) => DomainOperation::CommitMemoryCompaction,
            Self::PurgeAuthoredMemoryPage(_) => DomainOperation::PurgeAuthoredMemoryPage,
            Self::CommitMemoryHead(_) => DomainOperation::CommitMemoryHead,
            Self::AckHeadPublication(_) => DomainOperation::AckHeadPublication,
            Self::SetAgentArchived(_) => DomainOperation::SetAgentArchived,
            Self::ArchiveAndRemoveAgent(_) => DomainOperation::ArchiveAndRemoveAgent,
            Self::BeginAgentPurge(_) => DomainOperation::BeginAgentPurge,
            Self::NextAgentPurge(_) => DomainOperation::NextAgentPurge,
            Self::FinishAgentPurge(_) => DomainOperation::FinishAgentPurge,
            Self::FailAgentPurge(_) => DomainOperation::FailAgentPurge,
            Self::RetainMemoryPage(_) => DomainOperation::RetainMemoryPage,
            Self::AdmitDocumentJob(_) => DomainOperation::AdmitDocumentJob,
            Self::LeaseDocumentJob(_) => DomainOperation::LeaseDocumentJob,
            Self::AdvanceDocumentJob(_) => DomainOperation::AdvanceDocumentJob,
            Self::ApplyDocumentChunk(_) => DomainOperation::ApplyDocumentChunk,
            Self::SettleDocumentJob(_) => DomainOperation::SettleDocumentJob,
            Self::DeleteDocumentJob(_) => DomainOperation::DeleteDocumentJob,
            Self::EnqueueHintJob(_) => DomainOperation::EnqueueHintJob,
            Self::LeaseHintJob(_) => DomainOperation::LeaseHintJob,
            Self::RenewHintJob(_) => DomainOperation::RenewHintJob,
            Self::SettleHintJob(_) => DomainOperation::SettleHintJob,
            Self::ReleaseHintJob(_) => DomainOperation::ReleaseHintJob,
            Self::FailHintJob(_) => DomainOperation::FailHintJob,
            Self::RecoverHintJobs(_) => DomainOperation::RecoverHintJobs,
            Self::CancelDomainJobs(_) => DomainOperation::CancelDomainJobs,
            Self::RequeueDomainJobs(_) => DomainOperation::RequeueDomainJobs,
            Self::PruneDomainJobs(_) => DomainOperation::PruneDomainJobs,
            Self::LeaseBoardProjection(_) => DomainOperation::LeaseBoardProjection,
            Self::ApplyBoardRecipient(_) => DomainOperation::ApplyBoardRecipient,
            Self::SettleBoardProjection(_) => DomainOperation::SettleBoardProjection,
            Self::RecoverBoardProjections(_) => DomainOperation::RecoverBoardProjections,
            Self::LeaseCaptureJob(_) => DomainOperation::LeaseCaptureJob,
            Self::EnqueueCaptureJob(_) => DomainOperation::EnqueueCaptureJob,
            Self::EnqueueHookCapture(_) => DomainOperation::EnqueueHookCapture,
            Self::RecordLivePrompt(_) => DomainOperation::RecordLivePrompt,
            Self::RecordPreparedLiveCapture(_) => DomainOperation::RecordPreparedLiveCapture,
            Self::PromoteDeferredCaptures(_) => DomainOperation::PromoteDeferredCaptures,
            Self::ScheduleLiveCaptureIndex(_) => DomainOperation::ScheduleLiveCaptureIndex,
            Self::DropConflictingCapture(_) => DomainOperation::DropConflictingCapture,
            Self::RecoverCaptureJobs(_) => DomainOperation::RecoverCaptureJobs,
            Self::SettleCaptureUpload(_) => DomainOperation::SettleCaptureUpload,
            Self::RequeueQuarantinedCaptures(_) => DomainOperation::RequeueQuarantinedCaptures,
            Self::RetryDeadCapture(_) => DomainOperation::RetryDeadCapture,
            Self::FinishCaptureJob(_) => DomainOperation::FinishCaptureJob,
            Self::FailCaptureJob(_) => DomainOperation::FailCaptureJob,
            Self::ReleaseCaptureJob(_) => DomainOperation::ReleaseCaptureJob,
            Self::DropCaptureJob(_) => DomainOperation::DropCaptureJob,
            Self::DeferCaptureJob(_) => DomainOperation::DeferCaptureJob,
            Self::ScrubCaptureJobs(_) => DomainOperation::ScrubCaptureJobs,
        }
    }
    pub fn authorize(&self, tx: &mut Tx<'_>, permit: &Permit) -> Result<()> {
        authorize_registered(DomainInput::Write(self), tx, permit)
    }
    pub fn execute(&self, tx: &mut Tx<'_>, permit: &Permit) -> Result<serde_json::Value> {
        execute_registered(DomainInput::Write(self), tx, permit)
    }
}
