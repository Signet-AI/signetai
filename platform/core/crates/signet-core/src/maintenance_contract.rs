pub const MAX_MAINTENANCE_ENVELOPE_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_PORTABLE_RECORD_BYTES: u64 = 16 * 1024 * 1024 - 65536;
pub const MAX_IMPORT_CHUNK_ROWS: usize = 1000;
pub const MAX_PAGE_ROWS: u32 = 1_000;
pub const MAX_EXPORT_PAGE_ROWS: u32 = 10_000;
pub const MAX_BUDGET_ROWS: u32 = 100_000;
pub const MAX_BUDGET_BYTES: u64 = 1024 * 1024 * 1024;
pub const MAX_PAGE_BYTES: u64 = 1024 * 1024;
pub const MAX_WORK_UNITS: u64 = 100_000;
pub const MAX_DEADLINE_MS: u64 = 30_000;
pub const MAX_FULL_CHECK_DEADLINE_MS: u64 = 900_000;
pub const MAX_FULL_CHECK_WORK_UNITS: u64 = MAX_FULL_CHECK_DEADLINE_MS * 10_000;
pub const MAX_LOG_CHUNK_BYTES: usize = 64 * 1024;
pub const MAX_TELEMETRY_PENDING: u32 = 5_000;
pub const MAX_TELEMETRY_CLAIM: u32 = 500;
pub const EXPORT_SNAPSHOT_TTL_MS: u64 = 300_000;
pub const MAX_EXPORT_SNAPSHOTS_PER_PRINCIPAL: usize = 4;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum MaintenanceVisibility {
    Global,
    Private,
    Archived,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum MaintenancePrincipal {
    #[serde(rename_all = "camelCase")]
    WorkspaceMaintenance { operator_id: String, local: bool },
    #[serde(rename_all = "camelCase")]
    Agent { agent_id: String, user_id: String },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum MaintenanceScope {
    #[serde(rename_all = "camelCase")]
    Agent {
        agent_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "typegen", ts(optional = nullable))]
        project: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "typegen", ts(optional = nullable))]
        session_key: Option<String>,
        visibility: MaintenanceVisibility,
        principal: MaintenancePrincipal,
    },
    #[serde(rename_all = "camelCase")]
    WorkspaceBackup {
        principal: MaintenancePrincipal,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "typegen", ts(optional = nullable))]
        audience_user_id: Option<String>,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MaintenanceBudget {
    pub max_rows: u32,
    pub max_bytes: u64,
    pub max_work_units: u64,
    pub deadline_ms: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum MaintenanceErrorCode {
    Unsupported,
    InvalidRequest,
    Unauthorized,
    LimitExceeded,
    Cancelled,
    Deadline,
    Unavailable,
    RestartRequired,
    SnapshotExpired,
    SchemaConflict,
    StaleEpoch,
    RequestIdConflict,
    AuthorityChanged,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MaintenanceError {
    pub code: MaintenanceErrorCode,
    pub message: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum IntegrityCheckMode {
    Quick,
    Full,
    Table,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum IntegrityPhase {
    Running,
    Complete,
    Cancelled,
    TimedOut,
    Unavailable,
    Degraded,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum IntegrityCheckpointStatus {
    Running,
    Complete,
    #[serde(rename = "degraded:fts-unverifiable")]
    DegradedFtsUnverifiable,
    #[serde(rename = "degraded:integrity-unverified")]
    DegradedIntegrityUnverified,
    #[serde(rename = "failed:integrity-unverified")]
    FailedIntegrityUnverified,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum RecoveryPhase {
    LeaseRepair,
    Jobs,
    Documents,
    DeadJobs,
    StagingDuplicates,
    DreamingPasses,
    AcpDeliveries,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum CliTelemetryOutcome {
    Sent,
    Release,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum MaintenanceSchemaKind {
    Empty,
    Unified,
    Python,
    CliV1,
    Unknown,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum VectorRepairPhase {
    Pending,
    Copying,
    Verify,
    Prepared,
    Ready,
    Busy,
    Unavailable,
    Degraded,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum MaintenanceVectorStore {
    Embeddings,
    EmbeddingsStaging,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum MaintenanceProjection {
    #[serde(rename = "vec_embeddings")]
    Embeddings,
    #[serde(rename = "vec_embeddings_staging")]
    EmbeddingsStaging,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct PortableMemory {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub content_hash: Option<String>,
    pub id: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub visibility: Option<MaintenanceVisibility>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub session_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub author_user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub compartment_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub r#type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub confidence: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub source_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub tags: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub importance: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub pinned: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub who: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub updated_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub embedding: Option<Vec<f32>>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct PortableEntity {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub compartment_id: Option<i64>,
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub canonical_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub entity_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub mentions: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct PortableRelation {
    pub id: String,
    pub source_entity_id: String,
    pub target_entity_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub relation_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub strength: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub mentions: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub confidence: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub metadata: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableEmbeddingProfile {
    pub model: String,
    pub dimensions: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableBundle {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub embedding_profile: Option<PortableEmbeddingProfile>,
    pub memories: Vec<PortableMemory>,
    pub entities: Vec<PortableEntity>,
    pub relations: Vec<PortableRelation>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", content = "row", rename_all = "camelCase")]
pub enum PortableExportRow {
    Memory(Box<PortableMemory>),
    Entity(PortableEntity),
    Relation(PortableRelation),
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(untagged)]
pub enum CliTelemetryValue {
    Text(String),
    Number(f64),
    Boolean(bool),
    Null(()),
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CliTelemetryEvent {
    pub id: String,
    pub event: String,
    pub timestamp: String,
    pub properties: std::collections::BTreeMap<String, CliTelemetryValue>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityCheckpoint {
    pub checkpoint_key: String,
    pub cursor: String,
    pub checked_tables: u64,
    pub skipped_tables: u64,
    pub failed_tables: u64,
    pub scanned_tables: u64,
    pub object_cursor: String,
    #[serde(default)]
    pub unverified_indexes: Vec<String>,
    #[serde(skip)]
    pub(crate) needs_integrity_check: Vec<crate::integrity_index::IntegrityFinding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub object_rowid: Option<String>,
    pub pages_checked: u64,
    pub bytes_checked: u64,
    pub attempt_count: u32,
    pub schema_version: i64,
    pub status: IntegrityCheckpointStatus,
    pub updated_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineInspectRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub diagnostic_agent_id: Option<String>,
    pub scope: MaintenanceScope,
    pub include_memory_count: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineInspectResponse {
    pub schema_kind: MaintenanceSchemaKind,
    pub user_version: u32,
    pub latest_version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub memory_count: Option<u64>,
    pub current: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineVectorInspectRequest {
    pub scope: MaintenanceScope,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineVectorInspectResponse {
    pub partitioned: bool,
    pub count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub dimensions: Option<u32>,
    pub projection: MaintenanceProjection,
    pub store: MaintenanceVectorStore,
    pub unresolved: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineImportChunkRequest {
    pub request_id: String,
    pub now: String,
    pub import_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub target_agent_id: Option<String>,
    pub principal: MaintenancePrincipal,
    pub bundle: PortableBundle,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineImportOpenRequest {
    pub now: String,
    pub principal: MaintenancePrincipal,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub target_agent_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineImportOpenResponse {
    pub import_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineImportCommitRequest {
    pub request_id: String,
    pub now: String,
    pub principal: MaintenancePrincipal,
    pub import_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineImportAbortRequest {
    pub principal: MaintenancePrincipal,
    pub import_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineImportAbortResponse {
    pub aborted: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineImportBundleResponse {
    pub embeddings_restored: u64,
    pub embeddings_skipped: u64,
    pub memories_imported: u64,
    pub memories_skipped: u64,
    pub entities_imported: u64,
    pub relations_imported: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineImportLogChunkRequest {
    pub request_id: String,
    pub now: String,
    pub agent_id: String,
    pub author_user_id: Option<String>,
    pub file: String,
    pub date: String,
    pub text: String,
    pub source_hash: String,
    pub chunk_ordinal: u32,
    pub principal: MaintenancePrincipal,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineImportLogChunkResponse {
    pub imported: bool,
    pub skipped: bool,
    pub memory_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineExportPageRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub client_nonce: Option<String>,
    pub scope: MaintenanceScope,
    pub snapshot_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub cursor: Option<String>,
    pub max_rows: u32,
    pub max_bytes: u64,
    pub include_embeddings: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineExportPageResponse {
    pub snapshot_id: String,
    pub rows: Vec<PortableExportRow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub next_cursor: Option<String>,
    pub complete: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineExportOpenRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub client_nonce: Option<String>,
    pub now: String,
    pub scope: MaintenanceScope,
    pub budget: MaintenanceBudget,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineExportOpenResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub embedding_profile: Option<PortableEmbeddingProfile>,
    pub snapshot_id: String,
    pub audience_scoped: bool,
    pub schema_version: u32,
    pub expires_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineExportCloseRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub client_nonce: Option<String>,
    pub scope: MaintenanceScope,
    pub snapshot_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineExportCloseResponse {
    pub closed: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IndexAdmissionRepairStepRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub resolve_active_store: Option<bool>,
    pub request_id: String,
    pub now: String,
    pub scope: MaintenanceScope,
    pub projection: MaintenanceProjection,
    pub store: MaintenanceVectorStore,
    pub budget: MaintenanceBudget,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub expected_generation: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IndexAdmissionRepairStepResponse {
    pub phase: VectorRepairPhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub cursor: Option<String>,
    pub generation: u64,
    pub processed: u64,
    pub unresolved: u64,
    pub complete: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityCheckRequest {
    pub principal: MaintenancePrincipal,
    pub mode: IntegrityCheckMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub table: Option<String>,
    pub budget: MaintenanceBudget,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityCheckResponse {
    pub schema_version: u32,
    pub ok: bool,
    pub messages: Vec<String>,
    pub checked: u64,
    pub phase: IntegrityPhase,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityStepRequest {
    pub request_id: String,
    pub now: String,
    pub principal: MaintenancePrincipal,
    pub checkpoint_key: String,
    pub scope: MaintenanceScope,
    pub limits: MaintenanceBudget,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub large_table_rows: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub scan_chunk_rows: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub expected_schema_version: Option<u32>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OwnerAdmission {
    pub granted_ms: u32,
    pub waited_ms: u32,
}

impl OwnerAdmission {
    pub(crate) fn remaining_ms(&self) -> crate::Result<u64> {
        self.granted_ms
            .checked_sub(self.waited_ms)
            .filter(|remaining| *remaining > 0)
            .map(u64::from)
            .ok_or(crate::Error::Deadline)
    }
}

impl MaintenanceBudget {
    pub fn admitted(&self, admission: Option<&OwnerAdmission>) -> crate::Result<Self> {
        let remaining = admission.map_or(Ok(self.deadline_ms), OwnerAdmission::remaining_ms)?;
        Ok(Self {
            deadline_ms: self.deadline_ms.min(remaining),
            ..self.clone()
        })
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityStepResponse {
    pub checkpoint: IntegrityCheckpoint,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub reindexed: Option<Vec<String>>,
    pub messages: Vec<String>,
    pub phase: IntegrityPhase,
    pub status: IntegrityCheckpointStatus,
    pub cursor: String,
    pub checked_tables: u64,
    pub failed_tables: u64,
    pub scanned_rows: u64,
    pub scanned_bytes: u64,
    pub remaining: u64,
    pub has_more: bool,
    pub schema_version: u32,
    #[serde(default)]
    pub unverified_indexes: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityCheckpointGetRequest {
    pub principal: MaintenancePrincipal,
    pub checkpoint_key: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityCheckpointGetResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub checkpoint: Option<IntegrityCheckpoint>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityCheckpointAttemptRequest {
    pub request_id: String,
    pub now: String,
    pub principal: MaintenancePrincipal,
    pub checkpoint_key: String,
    pub expected_status: IntegrityCheckpointStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub verifier_epoch: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityCheckpointAttemptResponse {
    pub checkpoint: IntegrityCheckpoint,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub verifier: Option<MigrationVerifier>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MigrationVerifier {
    pub checkpoint_key: String,
    pub check_id: String,
    pub schema_version: u32,
    pub owner_epoch: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MigrationVerifierResult {
    pub verifier: MigrationVerifier,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub check: Option<IntegrityCheckResponse>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityCheckpointTerminalRequest {
    pub request_id: String,
    pub now: String,
    pub principal: MaintenancePrincipal,
    pub checkpoint_key: String,
    pub expected_status: IntegrityCheckpointStatus,
    pub status: IntegrityCheckpointStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub verification: Option<MigrationVerifierResult>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityCheckpointTerminalResponse {
    pub checkpoint: IntegrityCheckpoint,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityCheckpointResolveParkedRequest {
    pub request_id: String,
    pub now: String,
    pub principal: MaintenancePrincipal,
    pub checkpoint_key: String,
    pub actor: String,
    pub reason: String,
    pub budget: MaintenanceBudget,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityCheckpointResolveParkedResponse {
    pub checkpoint: IntegrityCheckpoint,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub audit_id: Option<String>,
    pub messages: Vec<String>,
    pub checked: u64,
    pub cleared_findings: Vec<String>,
    pub sweep_restarted: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityFullCheckRequest {
    pub request_id: String,
    pub now: String,
    pub principal: MaintenancePrincipal,
    pub actor: String,
    pub reason: String,
    pub budget: MaintenanceBudget,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityFullCheckResponse {
    pub check: IntegrityCheckResponse,
    pub cleared_findings: Vec<String>,
    pub sweep_restarted: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityTelemetryRepairRequest {
    pub request_id: String,
    pub now: String,
    pub principal: MaintenancePrincipal,
    pub actor: String,
    pub reason: String,
    pub expected_check: IntegrityCheckResponse,
    pub expected_schema_version: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IntegrityTelemetryRepairResponse {
    pub reindexed: Vec<String>,
    pub audit_id: String,
    pub repair_committed: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoveryStartupStepRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub lease_job_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub lease_audit: Option<RecoveryLeaseAudit>,
    pub request_id: String,
    pub now: String,
    pub principal: MaintenancePrincipal,
    pub recovery_epoch: u64,
    pub phase: RecoveryPhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub cursor: Option<String>,
    pub limit: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub cutoff: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoveryStartupStepResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub pending: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub dead: Option<u64>,
    pub phase: RecoveryPhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub cursor: Option<String>,
    pub affected: u64,
    pub complete: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoveryLeaseAudit {
    pub actor: String,
    pub actor_type: String,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub repair_request_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TelemetryCliEnqueueRequest {
    pub request_id: String,
    pub now: String,
    pub principal: MaintenancePrincipal,
    pub install_candidate_id: String,
    pub event: CliTelemetryEvent,
    pub max_pending: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TelemetryCliEnqueueResponse {
    pub install_id: String,
    pub queued: bool,
    pub pruned: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TelemetryCliClaimRequest {
    pub install_candidate_id: String,
    pub request_id: String,
    pub now: String,
    pub principal: MaintenancePrincipal,
    pub token: String,
    pub stale_before: String,
    pub limit: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TelemetryCliClaimResponse {
    pub install_id: String,
    pub token: String,
    pub events: Vec<CliTelemetryEvent>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TelemetryCliFinishRequest {
    pub request_id: String,
    pub now: String,
    pub principal: MaintenancePrincipal,
    pub token: String,
    pub outcome: CliTelemetryOutcome,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TelemetryCliFinishResponse {
    pub affected: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StorageSnapshotRequest {
    pub free_bytes: u64,
    pub principal: MaintenancePrincipal,
    pub destination: String,
    pub now: String,
    pub budget: MaintenanceBudget,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StorageSnapshotResponse {
    pub snapshot_path: String,
    pub schema_version: u32,
    pub complete: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MaintenanceCaps {
    pub max_envelope_bytes: usize,
    pub max_portable_record_bytes: u64,
    pub max_import_chunk_rows: usize,
    pub max_page_rows: u32,
    pub max_export_page_rows: u32,
    pub max_budget_rows: u32,
    pub max_budget_bytes: u64,
    pub max_page_bytes: u64,
    pub max_work_units: u64,
    pub max_full_check_work_units: u64,
    pub max_deadline_ms: u64,
    pub max_log_chunk_bytes: usize,
    pub max_telemetry_pending: u32,
    pub max_telemetry_claim: u32,
    pub export_snapshot_ttl_ms: u64,
    pub max_export_snapshots_per_principal: usize,
}

pub fn caps() -> MaintenanceCaps {
    MaintenanceCaps {
        max_envelope_bytes: MAX_MAINTENANCE_ENVELOPE_BYTES,
        max_portable_record_bytes: MAX_PORTABLE_RECORD_BYTES,
        max_import_chunk_rows: MAX_IMPORT_CHUNK_ROWS,
        max_page_rows: MAX_PAGE_ROWS,
        max_export_page_rows: MAX_EXPORT_PAGE_ROWS,
        max_budget_rows: MAX_BUDGET_ROWS,
        max_budget_bytes: MAX_BUDGET_BYTES,
        max_page_bytes: MAX_PAGE_BYTES,
        max_work_units: MAX_WORK_UNITS,
        max_full_check_work_units: MAX_FULL_CHECK_WORK_UNITS,
        max_deadline_ms: MAX_DEADLINE_MS,
        max_log_chunk_bytes: MAX_LOG_CHUNK_BYTES,
        max_telemetry_pending: MAX_TELEMETRY_PENDING,
        max_telemetry_claim: MAX_TELEMETRY_CLAIM,
        export_snapshot_ttl_ms: EXPORT_SNAPSHOT_TTL_MS,
        max_export_snapshots_per_principal: MAX_EXPORT_SNAPSHOTS_PER_PRINCIPAL,
    }
}

impl Default for MaintenanceBudget {
    fn default() -> Self {
        Self {
            max_rows: MAX_BUDGET_ROWS,
            max_bytes: MAX_BUDGET_BYTES,
            max_work_units: MAX_WORK_UNITS,
            deadline_ms: MAX_DEADLINE_MS,
        }
    }
}

impl MaintenanceBudget {
    pub fn validate(&self) -> crate::Result<()> {
        self.validate_caps(MAX_DEADLINE_MS, MAX_WORK_UNITS)
    }

    pub fn validate_check(&self, mode: &IntegrityCheckMode) -> crate::Result<()> {
        if matches!(mode, IntegrityCheckMode::Full) {
            self.validate_caps(MAX_FULL_CHECK_DEADLINE_MS, MAX_FULL_CHECK_WORK_UNITS)
        } else {
            self.validate_caps(MAX_DEADLINE_MS, MAX_WORK_UNITS)
        }
    }

    fn validate_caps(&self, deadline: u64, work_units: u64) -> crate::Result<()> {
        if self.max_rows == 0
            || self.max_rows > MAX_BUDGET_ROWS
            || self.max_bytes == 0
            || self.max_bytes > MAX_BUDGET_BYTES
            || self.max_work_units == 0
            || self.max_work_units > work_units
            || self.deadline_ms == 0
            || self.deadline_ms > deadline
        {
            return Err(crate::Error::Invalid(
                "Maintenance budget exceeds native caps".into(),
            ));
        }
        Ok(())
    }
}

impl MaintenancePrincipal {
    pub fn require_workspace(&self) -> crate::Result<()> {
        match self {
            Self::WorkspaceMaintenance {
                operator_id,
                local: true,
            } if !operator_id.trim().is_empty() => Ok(()),
            _ => Err(crate::Error::Invalid(
                "Local workspace-maintenance principal required".into(),
            )),
        }
    }
}

impl MaintenanceScope {
    pub fn validate(&self) -> crate::Result<()> {
        match self {
            Self::WorkspaceBackup {
                principal,
                audience_user_id,
            } => {
                principal.require_workspace()?;
                if audience_user_id
                    .as_ref()
                    .is_some_and(|id| id.trim().is_empty())
                {
                    return Err(crate::Error::Invalid(
                        "Audience user must not be empty".into(),
                    ));
                }
                Ok(())
            }
            Self::Agent {
                agent_id,
                principal,
                ..
            } if !agent_id.trim().is_empty() => match principal {
                MaintenancePrincipal::Agent {
                    agent_id: caller,
                    user_id,
                } if caller == agent_id && !user_id.trim().is_empty() => Ok(()),
                MaintenancePrincipal::WorkspaceMaintenance { .. } => principal.require_workspace(),
                _ => Err(crate::Error::Invalid(
                    "Maintenance scope does not match principal".into(),
                )),
            },
            _ => Err(crate::Error::Invalid(
                "Explicit maintenance agent required".into(),
            )),
        }
    }
}
