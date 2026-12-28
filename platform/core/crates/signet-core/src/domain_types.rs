use crate::isolation_contract::IsolationPrincipal;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DomainScope {
    pub agent_id: String,
    pub project: Option<String>,
    pub compartment_id: Option<i64>,
    pub session_key: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaseWitness {
    pub job_id: String,
    pub lease_token: String,
    pub generation: u64,
    pub target_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaseInput {
    pub token: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DomainPage {
    pub limit: u32,
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DomainProgress {
    pub changed: u32,
    pub cursor: Option<String>,
    pub complete: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChangedRows {
    pub changed: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryVersion {
    pub id: String,
    pub version: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryRevision {
    pub id: String,
    pub version: u64,
    pub embedded: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySaved {
    pub memories: Vec<MemoryRevision>,
    pub deduplicated: bool,
    pub group_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryTime {
    pub source_created_at: Option<String>,
    pub occurred_at: Option<String>,
    pub valid_from: Option<String>,
    pub valid_until: Option<String>,
    pub observed_at: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryInput {
    pub content: String,
    pub memory_type: Option<String>,
    pub tags: Vec<String>,
    pub importance: Option<f64>,
    pub pinned: Option<bool>,
    pub visibility: Option<DomainVisibility>,
    pub created_at: Option<String>,
    pub review_after: Option<String>,
    pub source_id: Option<String>,
    pub source_type: Option<String>,
    pub idempotency_key: Option<String>,
    pub who: Option<String>,
    pub why: Option<String>,
    pub time: Option<MemoryTime>,
    pub hints: Vec<String>,
    pub structured: Option<StructuredMemory>,
    pub metadata: Option<crate::isolation_contract::JsonValue>,
    pub scope: Option<String>,
    pub source_path: Option<String>,
    pub runtime_path: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryPatch {
    pub content: Option<String>,
    pub memory_type: Option<String>,
    pub tags: Option<Vec<String>>,
    pub importance: Option<f64>,
    pub pinned: Option<bool>,
    pub review_after: Option<ReviewDate>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RememberTranscript {
    pub content: String,
    pub harness: String,
    pub generation: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EmbeddingUpdate {
    pub memory: MemoryVersion,
    pub content_hash: String,
    pub store_id: String,
    pub profile_id: String,
    pub model: String,
    pub vector: Vec<f32>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvidenceRef {
    pub kind: DomainEvidenceKind,
    pub id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionCandidate {
    pub memory_id: String,
    pub score: f64,
    pub position: u32,
    pub source: CandidateSource,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompactionInput {
    pub summary_id: String,
    pub captured_at: String,
    pub generation: u64,
    pub transcript_hash: String,
    pub summary: String,
    pub harness: String,
    pub metadata: Option<crate::isolation_contract::JsonValue>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeadCommit {
    pub pass_id: String,
    pub base_revision: Option<u64>,
    pub entries: Vec<HeadEntryChange>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeadEntry {
    pub id: String,
    pub content: String,
    pub support: Vec<EvidenceRef>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeadRevision {
    pub revision: u64,
    pub pass_id: String,
    pub content: Option<String>,
    pub content_hash: String,
    pub current: bool,
    pub revision_id: Option<String>,
    pub publication: PublicationState,
    pub entries: Vec<HeadEntry>,
    pub readable_entries: Vec<HeadEntry>,
    pub committed_entries: Vec<HeadEntry>,
    pub max_tokens: u32,
    pub tokens: u32,
    pub committed_tokens: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeadInspection {
    pub generated: bool,
    pub status: InspectedHeadStatus,
    pub content: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadHead {
    pub thread_key: String,
    pub node: ThreadNode,
    pub label: String,
    pub summary: String,
    pub latest_at: String,
    pub author_user_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadNode {
    pub kind: ThreadNodeKind,
    pub id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentArchive {
    pub agent_id: String,
    pub archived: bool,
    pub roster_removed: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PurgeProgress {
    pub job_id: String,
    pub generation: u64,
    pub phase: PurgePhase,
    pub cursor: Option<String>,
    pub artifacts: Vec<PurgeArtifact>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PurgeArtifact {
    pub key: String,
    pub kind: PurgeArtifactKind,
    pub path: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum PurgeArtifactKind {
    GeneratedHead,
    CaptureAudit,
    CaptureStaging,
    Transcript,
    Source,
    RuntimeCache,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentInput {
    pub id: String,
    pub source: DocumentSource,
    pub title: Option<String>,
    pub connector_id: Option<String>,
    pub content_type: Option<String>,
    pub metadata: Option<crate::isolation_contract::JsonValue>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DomainDocumentChunk {
    pub ordinal: u32,
    pub start_offset: u32,
    pub end_offset: u32,
    pub content: String,
    pub content_hash: String,
    pub embedding: Option<ChunkEmbedding>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChunkEmbedding {
    pub model: String,
    pub store_id: String,
    pub profile_id: String,
    pub vector: Vec<f32>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JobAdmission {
    pub job_id: String,
    pub reused: bool,
    pub status: DomainJobStatus,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JobSettlement {
    pub job_id: String,
    pub status: DomainJobStatus,
    pub next_attempt_at: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentLease {
    pub lease: LeaseWitness,
    pub scope: DomainScope,
    pub document: DocumentInput,
    pub attempts: u32,
    pub attempt_cap: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HintLease {
    pub lease: LeaseWitness,
    pub scope: DomainScope,
    pub memory: MemoryVersion,
    pub content: String,
    pub attempts: u32,
    pub attempt_cap: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BoardLease {
    pub lease: LeaseWitness,
    pub scope: DomainScope,
    pub thread_id: String,
    pub post_id: String,
    pub recipients: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureLease {
    pub lease: LeaseWitness,
    pub scope: DomainScope,
    pub capture: CaptureInput,
    pub lifecycle_token: String,
    pub attempts: u32,
    pub attempt_cap: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureInput {
    pub harness: String,
    pub session_id: String,
    pub source_identity: String,
    pub transcript: String,
    pub raw_transcript: Option<String>,
    pub transcript_path: Option<String>,
    pub captured_at: String,
    pub ended_at: Option<String>,
    pub attempt_cap: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HookCaptureInput {
    pub capture: CaptureInput,
    pub snapshot: Option<HookSnapshot>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HookSnapshot {
    pub upload_id: String,
    pub receipt_id: String,
    pub generation: u64,
    pub source_sha256: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LiveCaptureInput {
    pub role: LiveCaptureRole,
    pub harness: String,
    pub session_id: String,
    pub turn_id: String,
    pub sequence: u64,
    pub content: String,
    pub activity_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureCompletion {
    pub transcript_id: String,
    pub audit_path: Option<String>,
    pub source_format: Option<String>,
    pub source_sha256: String,
    pub source_size_bytes: Option<u64>,
    pub source_mtime_ms: Option<i64>,
    pub supersedes_live_index: bool,
    pub upload: Option<HookSnapshot>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceDeletion {
    pub source_id: String,
    pub generation: u64,
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TranscriptDeletion {
    pub session_key: String,
    pub generation: u64,
    pub page: DomainPage,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryHistory {
    pub memory_id: String,
    pub event: HistoryEvent,
    pub old_content: Option<String>,
    pub new_content: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TemporalMemory {
    pub memory_id: String,
    pub time: MemoryTime,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DreamingHeadEffects {
    pub head: Option<HeadCommit>,
    pub threads: Vec<ThreadHead>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum DomainVisibility {
    Global,
    Archived,
    Project,
    Private,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum DomainEvidenceKind {
    Memory,
    Transcript,
    Summary,
    Artifact,
    Document,
    Claim,
    Attribute,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum CandidateSource {
    Recall,
    Fts,
    Graph,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum SessionFeedback {
    Used,
    Ignored,
    Rejected,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum InspectedHeadStatus {
    Authored,
    Current,
    Stale,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum PublicationState {
    Pending,
    Complete,
    Superseded,
    NotApplicable,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ThreadNodeKind {
    Memory,
    Summary,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum PurgePhase {
    Fenced,
    AuthoredEvidence,
    Transcripts,
    Sources,
    References,
    Artifacts,
    Complete,
    Failed,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum MemoryJobKind {
    DocumentIngest,
    ProspectiveIndex,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum DomainJobStatus {
    Pending,
    Processing,
    Dropped,
    Leased,
    Deferred,
    Completed,
    Failed,
    Dead,
    Cancelled,
    Quarantined,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum HistoryEvent {
    Created,
    Updated,
    Deleted,
    Recovered,
    Superseded,
    Archived,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum DomainTarget {
    Workspace,
    #[serde(rename_all = "camelCase")]
    Agent {
        scope: DomainScope,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum DomainActor {
    #[serde(rename_all = "camelCase")]
    Principal {
        principal: IsolationPrincipal,
    },
    #[serde(rename_all = "camelCase")]
    Continuation {
        continuation: DomainContinuation,
    },
    Scheduler {},
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum DomainContinuation {
    #[serde(rename_all = "camelCase")]
    Document { lease: LeaseWitness },
    #[serde(rename_all = "camelCase")]
    Hints { lease: LeaseWitness },
    #[serde(rename_all = "camelCase")]
    Capture {
        lease: LeaseWitness,
        lifecycle_token: String,
    },
    #[serde(rename_all = "camelCase")]
    Board { lease: LeaseWitness },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum ReviewDate {
    #[serde(rename_all = "camelCase")]
    Set {
        at: String,
    },
    Clear {},
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum HeadEntryChange {
    #[serde(rename_all = "camelCase")]
    Put { entry: HeadEntry },
    #[serde(rename_all = "camelCase")]
    Remove { id: String },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum DocumentSource {
    #[serde(rename_all = "camelCase")]
    Url { url: String },
    #[serde(rename_all = "camelCase")]
    Text { content: String },
    #[serde(rename_all = "camelCase")]
    File { path: String },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum DocumentStage {
    Fetching {},
    Extracting {},
    #[serde(rename_all = "camelCase")]
    Indexing {
        raw_content: String,
        content_hash: String,
        chunk_count: u32,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum DocumentOutcome {
    #[serde(rename_all = "camelCase")]
    Completed { chunk_count: u32, memory_count: u32 },
    #[serde(rename_all = "camelCase")]
    Failed { reason: String, permanent: bool },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum BoardOutcome {
    Completed {},
    #[serde(rename_all = "camelCase")]
    Failed {
        reason: String,
        retry_at: String,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum ProposalMemoryEffect {
    #[serde(rename_all = "camelCase")]
    Materialize {
        attribute_id: String,
        input: MemoryInput,
        premises: Vec<EvidenceRef>,
    },
    #[serde(rename_all = "camelCase")]
    Supersede {
        attribute_id: String,
        previous: MemoryVersion,
        input: MemoryInput,
        premises: Vec<EvidenceRef>,
    },
    #[serde(rename_all = "camelCase")]
    Archive {
        attribute_id: String,
        memory: MemoryVersion,
    },
    #[serde(rename_all = "camelCase")]
    Restore {
        attribute_id: String,
        memory: MemoryVersion,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvidenceLink {
    pub memory_id: String,
    pub premises: Vec<EvidenceRef>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BoardProjectionDeletion {
    pub thread_id: String,
    pub post_ids: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DomainWriteHeader {
    pub request_id: String,
    pub now: String,
    pub deadline_ms: u64,
    pub actor: DomainActor,
    pub target: DomainTarget,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DomainReadHeader {
    pub reader: crate::isolation_contract::ReaderInput,
    pub target: DomainScope,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StructuredMemory {
    pub entities: Vec<MemoryEntityRelation>,
    pub aspects: Vec<MemoryEntityAspect>,
    pub hints: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryEntityRelation {
    pub source: String,
    pub source_type: Option<String>,
    pub relationship: String,
    pub target: String,
    pub target_type: Option<String>,
    pub confidence: f64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryEntityAspect {
    pub entity_name: String,
    pub entity_type: Option<String>,
    pub aspect: String,
    pub attributes: Vec<MemoryEntityAttribute>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryEntityAttribute {
    pub group_key: Option<String>,
    pub claim_key: Option<String>,
    pub content: String,
    pub confidence: Option<f64>,
    pub importance: Option<f64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentAdmission {
    pub id: String,
    pub status: DocumentStatus,
    pub deduplicated: bool,
    pub job_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LiveTurnCommit {
    pub transcript_id: String,
    pub transcript: String,
    pub raw_transcript: String,
    pub source_sha256: String,
    pub answered: bool,
    pub present: bool,
    pub superseded: bool,
    pub rebuild: Option<TranscriptRebuild>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TranscriptRebuild {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum DocumentStatus {
    Queued,
    Fetching,
    Extracting,
    Indexing,
    Done,
    Failed,
    Deleted,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum LiveCaptureRole {
    User,
    Assistant,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RememberSupersede {
    pub memory: MemoryVersion,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthoredPurgeProgress {
    pub progress: DomainProgress,
    pub remaining: u32,
    pub counts: AuthoredPurgeCounts,
    pub blocked: bool,
    pub hidden_material_remains: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthoredPurgeCounts {
    pub memories: u32,
    pub memories_cold: u32,
    pub documents: u32,
    pub memory_artifacts: u32,
    pub session_summaries: u32,
}
