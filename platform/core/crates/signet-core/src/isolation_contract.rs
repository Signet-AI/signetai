use std::collections::BTreeMap;

use crate::executor::Tx;
use crate::maintenance_contract::{
    MaintenanceBudget, MaintenanceProjection, MaintenanceVectorStore, VectorRepairPhase,
};
use crate::{Error, Result};

pub const MAX_WRITE_DESTINATIONS: usize = 64;
pub const MAX_PROJECTION_IDS: usize = 100;
pub const MAX_PROJECTION_DIMENSIONS: u32 = 65_536;
pub const MAX_POINTER_DEPTH: u32 = 32;
pub const MAX_POINTER_REFERENCES: usize = 20_000;
pub const MAX_POINTER_BATCH: usize = 500;
pub const MAX_EXPORT_RECHECK_BATCH: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
pub enum IsolationOperation {
    #[serde(rename = "scope.resolveWrite")]
    ScopeResolveWrite,
    #[serde(rename = "content.read")]
    ContentRead,
    #[serde(rename = "content.publicResponse")]
    ContentPublicResponse,
    #[serde(rename = "content.redactPointers")]
    ContentRedactPointers,
    #[serde(rename = "graph.read")]
    GraphRead,
    #[serde(rename = "classification.read")]
    ClassificationRead,
    #[serde(rename = "classification.mutate")]
    ClassificationMutate,
    #[serde(rename = "classification.import")]
    ClassificationImport,
    #[serde(rename = "classification.reconcileSupersede")]
    ClassificationReconcileSupersede,
    #[serde(rename = "index.project")]
    IndexProject,
    #[serde(rename = "index.vectorRepairNeeded")]
    IndexVectorRepairNeeded,
    #[serde(rename = "fts.partition")]
    FtsPartition,
    #[serde(rename = "search.keyword")]
    SearchKeyword,
    #[serde(rename = "search.vector")]
    SearchVector,
    #[serde(rename = "search.hybrid")]
    SearchHybrid,
}

impl IsolationOperation {
    pub const ALL: [Self; 15] = [
        Self::ScopeResolveWrite,
        Self::ContentRead,
        Self::ContentPublicResponse,
        Self::ContentRedactPointers,
        Self::GraphRead,
        Self::ClassificationRead,
        Self::ClassificationMutate,
        Self::ClassificationImport,
        Self::ClassificationReconcileSupersede,
        Self::IndexProject,
        Self::IndexVectorRepairNeeded,
        Self::FtsPartition,
        Self::SearchKeyword,
        Self::SearchVector,
        Self::SearchHybrid,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Self::ScopeResolveWrite => "scope.resolveWrite",
            Self::ContentRead => "content.read",
            Self::ContentPublicResponse => "content.publicResponse",
            Self::ContentRedactPointers => "content.redactPointers",
            Self::GraphRead => "graph.read",
            Self::ClassificationRead => "classification.read",
            Self::ClassificationMutate => "classification.mutate",
            Self::ClassificationImport => "classification.import",
            Self::ClassificationReconcileSupersede => "classification.reconcileSupersede",
            Self::IndexProject => "index.project",
            Self::IndexVectorRepairNeeded => "index.vectorRepairNeeded",
            Self::FtsPartition => "fts.partition",
            Self::SearchKeyword => "search.keyword",
            Self::SearchVector => "search.vector",
            Self::SearchHybrid => "search.hybrid",
        }
    }

    pub fn mutating(self) -> bool {
        matches!(
            self,
            Self::ClassificationMutate
                | Self::ClassificationImport
                | Self::ClassificationReconcileSupersede
                | Self::IndexProject
                | Self::FtsPartition
        )
    }

    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|operation| operation.name() == name)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum IsolationErrorCode {
    AgentRequired,
    PrincipalRequired,
    Unauthorized,
    Permission,
    NotOwner,
    NotFound,
    AgentBindingConflict,
    ProjectNotPermitted,
    NameConflict,
    ImportClassificationConflict,
    ArchivedClassification,
    StaleImportBinding,
    JobNotPending,
    InvalidCursor,
    AgentNotPermitted,
    OrgPolicy,
    TooManyPrincipals,
    PrincipalNotFound,
    InvalidJob,
    ClassificationReversalRequired,
    SupersedeRestoreFailed,
    CompartmentMismatch,
    PersonIdentityImmutable,
    ProjectScopeUnsupported,
    ClassificationPending,
    ClassificationFailed,
}

impl IsolationErrorCode {
    pub fn code(self) -> &'static str {
        match self {
            Self::AgentRequired => "agent_required",
            Self::PrincipalRequired => "principal_required",
            Self::Unauthorized => "unauthorized",
            Self::Permission => "permission",
            Self::NotOwner => "not_owner",
            Self::NotFound => "not_found",
            Self::AgentBindingConflict => "agent_binding_conflict",
            Self::ProjectNotPermitted => "project_not_permitted",
            Self::NameConflict => "name_conflict",
            Self::ImportClassificationConflict => "import_classification_conflict",
            Self::ArchivedClassification => "archived_classification",
            Self::StaleImportBinding => "stale_import_binding",
            Self::JobNotPending => "job_not_pending",
            Self::InvalidCursor => "invalid_cursor",
            Self::AgentNotPermitted => "agent_not_permitted",
            Self::OrgPolicy => "org_policy",
            Self::TooManyPrincipals => "too_many_principals",
            Self::PrincipalNotFound => "principal_not_found",
            Self::InvalidJob => "invalid_job",
            Self::ClassificationReversalRequired => "classification_reversal_required",
            Self::SupersedeRestoreFailed => "supersede_restore_failed",
            Self::CompartmentMismatch => "compartment_mismatch",
            Self::PersonIdentityImmutable => "person_identity_immutable",
            Self::ProjectScopeUnsupported => "project_scope_unsupported",
            Self::ClassificationPending => "classification_pending",
            Self::ClassificationFailed => "classification_failed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(untagged)]
pub enum JsonValue {
    Null,
    Bool(bool),
    Number(f64),
    Text(String),
    Array(Vec<JsonValue>),
    Object(BTreeMap<String, JsonValue>),
}

struct JsonValueVisitor;

impl<'de> serde::de::Visitor<'de> for JsonValueVisitor {
    type Value = JsonValue;

    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_unit<E>(self) -> std::result::Result<JsonValue, E> {
        Ok(JsonValue::Null)
    }

    fn visit_none<E>(self) -> std::result::Result<JsonValue, E> {
        Ok(JsonValue::Null)
    }

    fn visit_some<D: serde::Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> std::result::Result<JsonValue, D::Error> {
        serde::Deserialize::deserialize(deserializer)
    }

    fn visit_bool<E>(self, value: bool) -> std::result::Result<JsonValue, E> {
        Ok(JsonValue::Bool(value))
    }

    fn visit_i64<E>(self, value: i64) -> std::result::Result<JsonValue, E> {
        Ok(JsonValue::Number(value as f64))
    }

    fn visit_u64<E>(self, value: u64) -> std::result::Result<JsonValue, E> {
        Ok(JsonValue::Number(value as f64))
    }

    fn visit_f64<E>(self, value: f64) -> std::result::Result<JsonValue, E> {
        Ok(JsonValue::Number(value))
    }

    fn visit_str<E>(self, value: &str) -> std::result::Result<JsonValue, E> {
        Ok(JsonValue::Text(value.to_owned()))
    }

    fn visit_string<E>(self, value: String) -> std::result::Result<JsonValue, E> {
        Ok(JsonValue::Text(value))
    }

    fn visit_bytes<E: serde::de::Error>(self, value: &[u8]) -> std::result::Result<JsonValue, E> {
        std::str::from_utf8(value)
            .map(|text| JsonValue::Text(text.to_owned()))
            .map_err(|_| E::invalid_value(serde::de::Unexpected::Bytes(value), &self))
    }

    fn visit_seq<A: serde::de::SeqAccess<'de>>(
        self,
        mut seq: A,
    ) -> std::result::Result<JsonValue, A::Error> {
        let mut items = Vec::with_capacity(seq.size_hint().unwrap_or(0).min(4096));
        while let Some(item) = seq.next_element()? {
            items.push(item);
        }
        Ok(JsonValue::Array(items))
    }

    fn visit_map<A: serde::de::MapAccess<'de>>(
        self,
        mut map: A,
    ) -> std::result::Result<JsonValue, A::Error> {
        let mut fields = BTreeMap::new();
        while let Some((key, value)) = map.next_entry::<String, JsonValue>()? {
            fields.insert(key, value);
        }
        Ok(JsonValue::Object(fields))
    }
}

impl<'de> serde::Deserialize<'de> for JsonValue {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        deserializer.deserialize_any(JsonValueVisitor)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum IsolationRole {
    Admin,
    Operator,
    Member,
    Agent,
    Readonly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum IsolationPermission {
    Remember,
    Recall,
    Modify,
    Forget,
    Recover,
    Admin,
    Documents,
    Connectors,
    Diagnostics,
    Analytics,
    Classify,
    Audit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum IsolationCredentialKind {
    Session,
    ApiKey,
    Token,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IsolationCredential {
    pub kind: IsolationCredentialKind,
    pub id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum IsolationPrincipal {
    Local {},
    #[serde(rename_all = "camelCase")]
    HostOperator {
        uid: u32,
        username: String,
    },
    #[serde(rename_all = "camelCase")]
    Legacy {
        credential: IsolationCredential,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "typegen", ts(optional))]
        author_user_id: Option<String>,
        role: IsolationRole,
        permissions: Vec<IsolationPermission>,
        bound_agent_id: Option<String>,
        allowed_projects: Option<Vec<String>>,
    },
    #[serde(rename_all = "camelCase")]
    User {
        user_id: String,
        credential: IsolationCredential,
        role: IsolationRole,
        permissions: Vec<IsolationPermission>,
        compliance: bool,
        session_id: Option<String>,
        source_key_id: Option<String>,
        bound_agent_id: Option<String>,
        allowed_projects: Option<Vec<String>>,
    },
    #[serde(rename_all = "camelCase")]
    SystemJob {
        job_id: String,
        agent_id: String,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum RequestedReach {
    All,
    #[serde(rename_all = "camelCase")]
    Own {
        agent_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Shared {
        agent_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Group {
        agent_id: String,
        group: String,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadRestrictions {
    pub compartments: Vec<i64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReaderInput {
    pub principal: IsolationPrincipal,
    pub requested_reach: RequestedReach,
    pub projects: Option<Vec<String>>,
    pub now: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub session_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub restrictions: Option<ReadRestrictions>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadLimits {
    pub requested_reach: RequestedReach,
    pub projects: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub restrictions: Option<ReadRestrictions>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
pub struct ScopeFingerprint(pub String);

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScopeFingerprintPrincipal {
    pub kind: String,
    pub id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScopeFingerprintAgent {
    pub id: String,
    pub archived: bool,
    pub read_policy: Option<String>,
    pub policy_group: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScopeFingerprintMaterial {
    pub principal: ScopeFingerprintPrincipal,
    pub group_ids: Vec<String>,
    pub classification_ids: Vec<String>,
    pub agent: Option<ScopeFingerprintAgent>,
    pub projects: Option<Vec<String>>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteDestination {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub session_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub source_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScopeResolveWriteRequest {
    pub principal: IsolationPrincipal,
    pub agent_id: String,
    pub destinations: Vec<WriteDestination>,
    pub now: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum UnresolvedCompartment {
    Unresolved,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(untagged)]
pub enum CompartmentRef {
    Id(i64),
    Unresolved(UnresolvedCompartment),
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LogSubject {
    pub agent_id: String,
    pub compartment_id: Option<CompartmentRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub session_key: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum FtsBase {
    MemoriesFts,
    MemoryHintsFts,
    SessionTranscriptsFts,
    SessionTranscriptTurnsFts,
    MemoryArtifactsFts,
    EntitiesFts,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum AuthoredExportTable {
    Memories,
    SessionTranscripts,
    MemoryArtifacts,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum FtsFamily {
    Memory,
    Hint,
    Combined,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum PointerKind {
    Memory,
    MemoryValue,
    Session,
    Summary,
    Artifact,
    Document,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum DocumentsMode {
    List,
    Detail,
    Chunks,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TranscriptsMode {
    List,
    Detail,
    Search,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySearchFilters {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub r#type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub tags: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub who: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub pinned: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub importance_min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub since: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub until: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub exclude_aggregate_recall: Option<bool>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PointerReference {
    pub kind: PointerKind,
    pub id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForgetCandidatesQuery {
    pub query: String,
    pub r#type: String,
    pub tags: String,
    pub who: String,
    pub source_type: String,
    pub since: String,
    pub until: String,
    pub scope: Option<String>,
    pub limit: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryMutationScope {
    pub agent_id: Option<String>,
    pub project: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SnapshotSource {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub root: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectionFilters {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub query: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub who: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub types: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub source_types: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub tags: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub pinned: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub since: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub until: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub importance_min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub importance_max: Option<f64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectionQuery {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub offset: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub filters: Option<ProjectionFilters>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PathRange {
    pub start: String,
    pub end: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceChunkRange {
    pub source_types: Vec<String>,
    pub start: String,
    pub end: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TranscriptExportCursor {
    pub created_at: String,
    pub session_key: String,
    pub agent_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", deny_unknown_fields)]
pub enum ContentRead {
    #[serde(rename = "fts_candidates", rename_all = "camelCase")]
    FtsCandidates {
        family: FtsFamily,
        include_hints: bool,
        r#match: String,
        limit: u32,
        filters: MemorySearchFilters,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "typegen", ts(optional = nullable))]
        shards: Option<FtsBase>,
    },
    #[serde(rename = "source_vector_candidates", rename_all = "camelCase")]
    SourceVectorCandidates {
        projection: MaintenanceProjection,
        vector: Vec<f32>,
        excluded_source_ids: Vec<String>,
        limit: u32,
        body_byte_limit: u32,
        work_unit_limit: u32,
    },
    #[serde(rename = "result_attribution", rename_all = "camelCase")]
    ResultAttribution {
        authors: Vec<String>,
        agents: Vec<String>,
        memories: Vec<String>,
        artifact_paths: Vec<String>,
    },
    #[serde(rename = "dream_pass_review", rename_all = "camelCase")]
    DreamPassReview { ids: Vec<String> },
    #[serde(rename = "memory_list", rename_all = "camelCase")]
    MemoryList {
        limit: u32,
        offset: u32,
        r#type: Option<String>,
        author: Option<String>,
        team: Option<String>,
        classification: Option<String>,
    },
    #[serde(rename = "export_content", rename_all = "camelCase")]
    ExportContent {
        table: AuthoredExportTable,
        author: Option<String>,
        row: i64,
        offset: u64,
        length: u32,
        expected_bytes: u64,
        expected_updated_at: Option<String>,
        expected_revision: Option<String>,
        expected_scope_fingerprint: ScopeFingerprint,
    },
    #[serde(rename = "readable_pointers", rename_all = "camelCase")]
    ReadablePointers { references: Vec<PointerReference> },
    #[serde(rename = "continuity", rename_all = "camelCase")]
    Continuity {
        latest: bool,
        project: Option<String>,
        limit: u32,
    },
    #[serde(rename = "forget_candidates", rename_all = "camelCase")]
    ForgetCandidates {
        legacy: bool,
        query: ForgetCandidatesQuery,
        ids: Option<Vec<String>>,
        mutation: MemoryMutationScope,
    },
    #[serde(rename = "timeline", rename_all = "camelCase")]
    Timeline { tz_offset_min: i32, now: String },
    #[serde(rename = "blackbox_list", rename_all = "camelCase")]
    BlackboxList {
        agent_id: String,
        project: Option<String>,
        limit: u32,
    },
    #[serde(rename = "blackbox", rename_all = "camelCase")]
    Blackbox {
        agent_id: String,
        project: Option<String>,
        session_key: String,
        at: Option<String>,
        limit: u32,
        now: String,
    },
    #[serde(rename = "import_file", rename_all = "camelCase")]
    ImportFile {
        job_id: String,
        file_id: String,
        cursor: Option<i64>,
    },
    #[serde(rename = "import_bytes", rename_all = "camelCase")]
    ImportBytes {
        job_id: String,
        file_id: String,
        record_id: String,
        offset: u64,
        length: u32,
    },
    #[serde(rename = "source_snapshot", rename_all = "camelCase")]
    SourceSnapshot {
        source: SnapshotSource,
        agent_id: String,
        include_local_discord: bool,
        now: String,
    },
    #[serde(rename = "source_access", rename_all = "camelCase")]
    SourceAccess { source_id: String, agent_id: String },
    #[serde(rename = "projection_rows", rename_all = "camelCase")]
    ProjectionRows { query: ProjectionQuery },
    #[serde(rename = "similar", rename_all = "camelCase")]
    Similar {
        vector: Vec<f32>,
        exclude_id: String,
        limit: u32,
        r#type: Option<String>,
    },
    #[serde(rename = "embeddings", rename_all = "camelCase")]
    Embeddings {
        vectors: bool,
        limit: u32,
        offset: u32,
    },
    #[serde(rename = "documents", rename_all = "camelCase")]
    Documents {
        local_global: bool,
        memory_reader: Option<ReaderInput>,
        mode: DocumentsMode,
        id: Option<String>,
        status: Option<String>,
        limit: u32,
        offset: u32,
    },
    #[serde(rename = "summary_expand", rename_all = "camelCase")]
    SummaryExpand {
        id: String,
        agent_id: String,
        include_transcript: bool,
        transcript_char_limit: Option<u32>,
    },
    #[serde(rename = "transcripts", rename_all = "camelCase")]
    Transcripts {
        mode: TranscriptsMode,
        session_key: Option<String>,
        query: Option<String>,
        exclude_session_key: Option<String>,
        limit: u32,
    },
    #[serde(rename = "summaries", rename_all = "camelCase")]
    Summaries {
        depth: Option<u32>,
        session_key: Option<String>,
        limit: u32,
        offset: u32,
    },
    #[serde(rename = "checkpoints", rename_all = "camelCase")]
    Checkpoints {
        session_key: Option<String>,
        project: Option<String>,
        limit: u32,
    },
    #[serde(rename = "shards", rename_all = "camelCase")]
    Shards { base: FtsBase },
    #[serde(rename = "transcript_fts_candidates", rename_all = "camelCase")]
    TranscriptFtsCandidates {
        words: Vec<String>,
        every_word: bool,
        limit: u32,
        project: Option<String>,
        since: Option<String>,
        until: Option<String>,
    },
    #[serde(rename = "export", rename_all = "camelCase")]
    Export {
        table: AuthoredExportTable,
        author: Option<String>,
        cursor: i64,
        limit: u32,
        expected_scope_fingerprint: Option<ScopeFingerprint>,
    },
    #[serde(rename = "sources.stats_artifacts", rename_all = "camelCase")]
    SourcesStatsArtifacts {
        agent_id: String,
        source_id: String,
        obsidian_paths: Option<PathRange>,
    },
    #[serde(rename = "sources.stats_chunks", rename_all = "camelCase")]
    SourcesStatsChunks {
        agent_id: String,
        chunks: SourceChunkRange,
    },
    #[serde(rename = "sources.health_orphan_chunks", rename_all = "camelCase")]
    SourcesHealthOrphanChunks {
        agent_id: String,
        chunks: SourceChunkRange,
        after_rowid: i64,
        limit: u32,
    },
    #[serde(rename = "sources.health_live_paths", rename_all = "camelCase")]
    SourcesHealthLivePaths {
        agent_id: String,
        source_id: String,
        obsidian_paths: Option<PathRange>,
        after_rowid: i64,
        limit: u32,
    },
    #[serde(rename = "sources.health_artifacts", rename_all = "camelCase")]
    SourcesHealthArtifacts {
        agent_id: String,
        source_id: String,
        obsidian_paths: Option<PathRange>,
    },
    #[serde(rename = "sources.health_failures", rename_all = "camelCase")]
    SourcesHealthFailures {
        agent_id: String,
        source_id: String,
        source_kind: String,
    },
    #[serde(rename = "sources.health_discord", rename_all = "camelCase")]
    SourcesHealthDiscord { agent_id: String, source_id: String },
    #[serde(rename = "sources.health_entities", rename_all = "camelCase")]
    SourcesHealthEntities { agent_id: String, source_id: String },
    #[serde(rename = "sources.health_document_entity", rename_all = "camelCase")]
    SourcesHealthDocumentEntity { agent_id: String, source_id: String },
    #[serde(rename = "sources.health_aspects", rename_all = "camelCase")]
    SourcesHealthAspects { agent_id: String, source_id: String },
    #[serde(rename = "sources.health_attributes", rename_all = "camelCase")]
    SourcesHealthAttributes { agent_id: String, source_id: String },
    #[serde(rename = "sources.health_dependencies", rename_all = "camelCase")]
    SourcesHealthDependencies { agent_id: String, source_id: String },
    #[serde(rename = "sources.health_communities", rename_all = "camelCase")]
    SourcesHealthCommunities { agent_id: String, source_id: String },
    #[serde(rename = "sources.import.list", rename_all = "camelCase")]
    SourcesImportList { agent_id: Option<String> },
    #[serde(rename = "sources.import.export", rename_all = "camelCase")]
    SourcesImportExport {
        agent_id: Option<String>,
        harnesses: Vec<String>,
        since: Option<String>,
        until: Option<String>,
        cursor: Option<TranscriptExportCursor>,
        offset: u32,
    },
    #[serde(rename = "sources.import.export.content", rename_all = "camelCase")]
    SourcesImportExportContent {
        agent_id: String,
        session_key: String,
        created_at: String,
        revision: String,
        offset: u64,
    },
    #[serde(rename = "sources.import.status", rename_all = "camelCase")]
    SourcesImportStatus {
        agent_id: Option<String>,
        job_id: String,
    },
    #[serde(rename = "sources.import.files", rename_all = "camelCase")]
    SourcesImportFiles {
        agent_id: Option<String>,
        job_id: String,
    },
    #[serde(rename = "sources.import.rejections", rename_all = "camelCase")]
    SourcesImportRejections {
        agent_id: Option<String>,
        job_id: String,
        after_id: String,
    },
    #[serde(rename = "sources.import.reconciliation", rename_all = "camelCase")]
    SourcesImportReconciliation {
        agent_id: Option<String>,
        job_id: String,
    },
    #[serde(rename = "memory.projection.threads", rename_all = "camelCase")]
    MemoryProjectionThreads { agent_id: String },
    #[serde(rename = "memory.projection.top", rename_all = "camelCase")]
    MemoryProjectionTop {},
    #[serde(rename = "memory.projection.temporal", rename_all = "camelCase")]
    MemoryProjectionTemporal { agent_id: String },
    #[serde(rename = "memory.projection.ledger", rename_all = "camelCase")]
    MemoryProjectionLedger { agent_id: String, since: String },
    #[serde(rename = "dreaming_reviewed", rename_all = "camelCase")]
    DreamingReviewed {},
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContentReadRequest {
    pub reader: ReaderInput,
    pub read: ContentRead,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct FtsCandidate {
    pub id: String,
    pub raw_score: f64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct FtsHintCandidate {
    pub id: String,
    pub hint: String,
    pub raw_score: f64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct FtsCandidatesResponse {
    pub memories: Vec<FtsCandidate>,
    pub hints: Vec<FtsHintCandidate>,
    pub hints_unavailable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub shards: Option<Vec<String>>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SourceVectorCandidate {
    pub id: String,
    pub source_id: String,
    pub source_type: String,
    pub created_at: String,
    pub distance: f64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum SourceVectorCandidatesResponse {
    #[serde(rename_all = "camelCase")]
    Candidates {
        rows: Vec<SourceVectorCandidate>,
        indexed_queries: u64,
        work_units: u64,
        budget_limited: bool,
    },
    Unpartitioned {
        tables: Vec<String>,
    },
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum SystemAuthorKind {
    System,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AttributionAuthor {
    pub id: String,
    pub name: Option<String>,
    pub handle: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AttributionAgent {
    pub id: String,
    pub name: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AttributedMemory {
    pub id: String,
    pub agent_id: String,
    pub author_user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub author_kind: Option<SystemAuthorKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub source_path: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ResultAttributionResponse {
    pub authors: Vec<AttributionAuthor>,
    pub agents: Vec<AttributionAgent>,
    pub memories: Vec<AttributedMemory>,
    pub organization_mode: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct NamedRef {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SystemAuthor {
    pub kind: SystemAuthorKind,
    pub name: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DreamPassReview {
    pub id: String,
    pub author: SystemAuthor,
    pub team: Option<NamedRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub classifications: Option<Vec<NamedRef>>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct MemoryListItem {
    pub id: String,
    pub content: String,
    pub author_user_id: Option<String>,
    pub created_at: String,
    pub who: Option<String>,
    pub importance: Option<f64>,
    pub tags: Option<String>,
    pub source_type: Option<String>,
    pub pinned: Option<bool>,
    pub r#type: String,
    pub agent_id: String,
    pub project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub classifications: Option<Vec<NamedRef>>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct MemoryListStats {
    pub total: u64,
    pub critical: u64,
    pub with_embeddings: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct MemoryListResponse {
    pub memories: Vec<MemoryListItem>,
    pub stats: MemoryListStats,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ExportContentResponse {
    pub content_hex: Option<String>,
    pub scope_fingerprint: ScopeFingerprint,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ContinuityLatest {
    pub project: String,
    pub score: f64,
    pub created_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ContinuityScore {
    pub id: String,
    pub session_key: String,
    pub project: Option<String>,
    pub harness: Option<String>,
    pub score: f64,
    pub memories_recalled: Option<i64>,
    pub memories_used: Option<i64>,
    pub novel_context_count: Option<i64>,
    pub reasoning: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", content = "rows", rename_all = "camelCase")]
pub enum ContinuityResponse {
    Latest(Vec<ContinuityLatest>),
    Sessions(Vec<ContinuityScore>),
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ForgetCandidate {
    pub id: String,
    pub pinned: Option<bool>,
    pub version: Option<i64>,
    pub score: f64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TimelineMetric {
    pub key: String,
    pub count: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TimelineRangeKey {
    Today,
    LastWeek,
    OneMonth,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct MemoryTimelineBucket {
    pub era_index: u32,
    pub range_key: TimelineRangeKey,
    pub label: String,
    pub start: String,
    pub end: String,
    pub memories_added: u64,
    pub tracked_events: u64,
    pub evolved: u64,
    pub strengthened: u64,
    pub recovered: u64,
    pub avg_importance: f64,
    pub pinned: u64,
    pub type_breakdown: Vec<TimelineMetric>,
    pub source_breakdown: Vec<TimelineMetric>,
    pub top_tags: Vec<TimelineMetric>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct MemoryTimelineDay {
    pub date: String,
    pub memories_added: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct MemoryTimelineResponse {
    pub generated_at: String,
    pub generated_for: String,
    pub range_preset: String,
    pub total_memories: u64,
    pub total_history_events: u64,
    pub invalid_memory_timestamps: u64,
    pub invalid_history_timestamps: u64,
    pub buckets: Vec<MemoryTimelineBucket>,
    pub daily_buckets: Vec<MemoryTimelineDay>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
pub enum BlackBoxEventKind {
    #[serde(rename = "recall.requested")]
    RecallRequested,
    #[serde(rename = "recall.result")]
    RecallResult,
    #[serde(rename = "context.recalled")]
    ContextRecalled,
    #[serde(rename = "artifact.written")]
    ArtifactWritten,
    #[serde(rename = "assertion.created")]
    AssertionCreated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum BlackBoxRefKind {
    Memory,
    Source,
    SourceArtifact,
    Assertion,
    Session,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct BlackBoxRef {
    pub kind: BlackBoxRefKind,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub score: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub source_path: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct BlackBoxEvent {
    pub id: String,
    pub kind: BlackBoxEventKind,
    pub at: String,
    pub title: String,
    pub detail: String,
    pub refs: Vec<BlackBoxRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub payload: Option<BTreeMap<String, JsonValue>>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct BlackBoxInfluence {
    pub event_id: String,
    pub at: String,
    pub reason: String,
    pub refs: Vec<BlackBoxRef>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct BlackBoxFrame {
    pub at: String,
    pub active_ref_count: u64,
    pub active_refs: Vec<BlackBoxRef>,
    pub likely_influences: Vec<BlackBoxInfluence>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct BlackBoxSession {
    pub session_key: String,
    pub agent_id: String,
    pub generated_at: String,
    pub event_count: u64,
    pub events: Vec<BlackBoxEvent>,
    pub frame: BlackBoxFrame,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct BlackBoxSessionSummary {
    pub session_key: String,
    pub agent_id: String,
    pub project: Option<String>,
    pub last_at: String,
    pub recall_events: u64,
    pub artifact_events: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ImportFileResponse {
    #[serde(rename_all = "camelCase")]
    File {
        agent_id: String,
        upload_generation: i64,
        storage_state: String,
    },
    #[serde(rename_all = "camelCase")]
    Record {
        id: String,
        ordinal: i64,
        byte_offset: u64,
        byte_length: u64,
    },
    Missing,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SourceSnapshotArtifact {
    pub author_user_id: Option<String>,
    pub agent_id: String,
    pub source_path: String,
    pub source_sha256: String,
    pub source_kind: String,
    pub session_id: String,
    pub session_key: Option<String>,
    pub session_token: String,
    pub project: Option<String>,
    pub harness: Option<String>,
    pub captured_at: String,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub manifest_path: Option<String>,
    pub source_node_id: Option<String>,
    pub memory_sentence: Option<String>,
    pub memory_sentence_quality: Option<String>,
    pub content: String,
    pub updated_at: String,
    pub source_mtime_ms: Option<f64>,
    pub source_id: String,
    pub source_root: Option<String>,
    pub source_external_id: Option<String>,
    pub source_parent_path: Option<String>,
    pub source_meta_json: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SourceSnapshotSkipped {
    pub local_discord_artifacts: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SourceSnapshotResponse {
    pub version: u32,
    pub exported_at: String,
    pub source: SnapshotSource,
    pub agent_id: String,
    pub artifacts: Vec<SourceSnapshotArtifact>,
    pub skipped: SourceSnapshotSkipped,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ProjectionInputRow {
    pub id: String,
    pub content: String,
    pub author_user_id: Option<String>,
    pub who: Option<String>,
    pub importance: Option<f64>,
    pub r#type: Option<String>,
    pub tags: Option<String>,
    pub pinned: Option<bool>,
    pub source_type: Option<String>,
    pub source_id: Option<String>,
    pub created_at: String,
    pub version: String,
    pub dimensions: u32,
    pub vector_hex: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ProjectionRowsResponse {
    pub scope_fingerprint: ScopeFingerprint,
    pub rows: Vec<ProjectionInputRow>,
    pub total: u64,
    pub offset: u32,
    pub limit: u32,
    pub has_more: bool,
    pub agents: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "kebab-case")]
pub enum SearchCompleteness {
    Complete,
    RecentWindow,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum SearchDegradation {
    VectorFanoutCap,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ScoredId {
    pub id: String,
    pub score: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "kebab-case")]
pub enum SimilarMethod {
    ScopedCosine,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SimilarResponse {
    pub results: Vec<ScoredId>,
    pub completeness: SearchCompleteness,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub searched_window: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub method: Option<SimilarMethod>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub index_unavailable: Option<bool>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingListRow {
    pub id: String,
    pub content: String,
    pub author_user_id: Option<String>,
    pub who: Option<String>,
    pub importance: Option<f64>,
    pub r#type: Option<String>,
    pub tags: Option<String>,
    pub source_type: Option<String>,
    pub source_id: Option<String>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub vector_hex: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub dimensions: Option<u32>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingsResponse {
    pub rows: Vec<EmbeddingListRow>,
    pub total: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DocumentRow {
    pub id: String,
    pub source_url: Option<String>,
    pub source_type: Option<String>,
    pub content_type: Option<String>,
    pub title: Option<String>,
    pub status: String,
    pub connector_id: Option<String>,
    pub chunk_count: u64,
    pub memory_count: u64,
    pub metadata_json: Option<String>,
    pub agent_id: String,
    pub project: Option<String>,
    pub created_at: String,
    pub updated_at: Option<String>,
    pub author_user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub raw_content: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DocumentChunk {
    pub id: String,
    pub content: String,
    pub r#type: Option<String>,
    pub created_at: String,
    pub author_user_id: Option<String>,
    pub chunk_index: i64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum DocumentsResponse {
    #[serde(rename_all = "camelCase")]
    List {
        documents: Vec<DocumentRow>,
        total: u64,
    },
    #[serde(rename_all = "camelCase")]
    Detail { document: Option<Box<DocumentRow>> },
    #[serde(rename_all = "camelCase")]
    Chunks { chunks: Option<Vec<DocumentChunk>> },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TemporalExpandNode {
    pub id: String,
    pub project: Option<String>,
    pub depth: u32,
    pub kind: String,
    pub content: String,
    pub token_count: Option<u64>,
    pub earliest_at: String,
    pub latest_at: String,
    pub session_key: Option<String>,
    pub harness: Option<String>,
    pub agent_id: String,
    pub source_type: Option<String>,
    pub source_ref: Option<String>,
    pub meta_json: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TemporalExpandMemory {
    pub id: String,
    pub content: String,
    pub r#type: String,
    pub created_at: String,
    pub deleted: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TemporalExpandTranscript {
    pub session_key: String,
    pub harness: Option<String>,
    pub project: Option<String>,
    pub updated_at: String,
    pub excerpt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub content: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SummaryExpandResponse {
    pub node: TemporalExpandNode,
    pub parents: Vec<TemporalExpandNode>,
    pub children: Vec<TemporalExpandNode>,
    pub linked_memories: Vec<TemporalExpandMemory>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub transcript: Option<TemporalExpandTranscript>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TranscriptRow {
    pub id: String,
    pub session_key: String,
    pub agent_id: String,
    pub project: Option<String>,
    pub harness: Option<String>,
    pub created_at: String,
    pub updated_at: Option<String>,
    pub completed_at: Option<String>,
    pub author_user_id: Option<String>,
    pub speaker_user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub content: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TranscriptSearchHit {
    pub transcript: TranscriptRow,
    pub excerpt: String,
    pub rank: f64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum TranscriptsResponse {
    #[serde(rename_all = "camelCase")]
    List { transcripts: Vec<TranscriptRow> },
    #[serde(rename_all = "camelCase")]
    Detail {
        transcript: Option<Box<TranscriptRow>>,
    },
    #[serde(rename_all = "camelCase")]
    Search { hits: Vec<TranscriptSearchHit> },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SummaryRow {
    pub id: String,
    pub agent_id: String,
    pub project: Option<String>,
    pub depth: u32,
    pub kind: String,
    pub token_count: Option<u64>,
    pub earliest_at: String,
    pub latest_at: String,
    pub session_key: Option<String>,
    pub harness: Option<String>,
    pub source_type: Option<String>,
    pub source_ref: Option<String>,
    pub meta_json: Option<String>,
    pub created_at: String,
    pub child_count: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SummariesResponse {
    pub summaries: Vec<SummaryRow>,
    pub total: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TranscriptFtsCandidate {
    pub transcript_key: Option<String>,
    pub session_id: Option<String>,
    pub source_id: Option<String>,
    pub source_path: String,
    pub source_sha256: String,
    pub updated_at: String,
    pub harness: Option<String>,
    pub project: Option<String>,
    pub captured_at: String,
    pub agent_id: String,
    pub artifact_rowid: i64,
    pub content_bytes: i64,
    pub rank: f64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRow {
    pub id: String,
    pub agent_id: Option<String>,
    pub session_key: String,
    pub harness: Option<String>,
    pub project: Option<String>,
    pub project_normalized: Option<String>,
    pub trigger: String,
    pub digest: String,
    pub prompt_count: Option<i64>,
    pub memory_queries: Option<String>,
    pub recent_remembers: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "table", rename_all = "snake_case")]
pub enum AuthoredExportRow {
    #[serde(rename_all = "camelCase")]
    Memories {
        id: String,
        r#type: Option<String>,
        importance: Option<f64>,
        tags: Option<String>,
        pinned: Option<bool>,
        agent_id: String,
        project: Option<String>,
        created_at: String,
        updated_at: Option<String>,
        author_user_id: Option<String>,
        export_cursor: i64,
        content: Option<String>,
        export_content_bytes: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    SessionTranscripts {
        session_key: String,
        agent_id: String,
        project: Option<String>,
        harness: Option<String>,
        created_at: String,
        updated_at: Option<String>,
        author_user_id: Option<String>,
        export_cursor: i64,
        export_revision: String,
        content: Option<String>,
        export_content_bytes: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    MemoryArtifacts {
        agent_id: String,
        source_kind: String,
        source_path: String,
        captured_at: String,
        updated_at: Option<String>,
        author_user_id: Option<String>,
        export_cursor: i64,
        content: Option<String>,
        export_content_bytes: Option<u64>,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ExportResponse {
    pub rows: Vec<AuthoredExportRow>,
    pub scope_fingerprint: ScopeFingerprint,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct CountResponse {
    pub count: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SourceChunkHealthRow {
    pub rowid: i64,
    pub source_id: String,
    pub chunk_text: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SourcePathRow {
    pub rowid: i64,
    pub source_path: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SourceArtifactHealth {
    pub latest_artifact_at: Option<String>,
    pub deleted_artifacts: Option<u64>,
    pub retained_artifacts: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SourceMetaRow {
    pub source_meta_json: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SourceDiscordRow {
    pub source_kind: String,
    pub source_meta_json: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct IdRow {
    pub id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ImportCounts {
    pub total: u64,
    pub imported: u64,
    pub duplicate: u64,
    pub rejected: u64,
    pub pending: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ImportJobRow {
    pub id: String,
    pub kind: String,
    pub agent_id: String,
    pub schema_id: Option<String>,
    pub adapter_version: Option<i64>,
    pub state: String,
    pub control_request: Option<String>,
    pub generation: i64,
    pub counts: ImportCounts,
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: Option<String>,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
    pub reconciled_at: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ImportFileRow {
    pub id: String,
    pub job_id: String,
    pub source_id: String,
    pub agent_id: String,
    pub ordinal: i64,
    pub name: String,
    pub size_bytes: u64,
    pub state: String,
    pub record_count: u64,
    pub created_at: String,
    pub updated_at: Option<String>,
    pub upload_generation: i64,
    pub upload_offset: u64,
    pub upload_size: Option<u64>,
    pub upload_digest: Option<String>,
    pub storage_state: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ImportRecordRow {
    pub id: String,
    pub job_id: String,
    pub file_id: String,
    pub source_id: String,
    pub agent_id: String,
    pub ordinal: i64,
    pub line_number: Option<i64>,
    pub byte_length: u64,
    pub status: String,
    pub canonical_id: Option<String>,
    pub canonical_key: Option<String>,
    pub rejection_code: Option<String>,
    pub created_at: String,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TranscriptExportTurn {
    pub role: TranscriptTurnRole,
    pub start: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "lowercase")]
pub enum TranscriptTurnRole {
    User,
    Assistant,
    Unknown,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TranscriptExportPage {
    pub content_hex: String,
    pub turns: Vec<TranscriptExportTurn>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TranscriptExportRow {
    pub speaker_user_id: Option<String>,
    pub session_key: String,
    pub bytes: u64,
    pub revision: String,
    pub harness: Option<String>,
    pub project: Option<String>,
    pub agent_id: String,
    pub created_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ThreadHeadRow {
    pub label: Option<String>,
    pub source_type: Option<String>,
    pub latest_at: Option<String>,
    pub sample: Option<String>,
    pub node_id: Option<String>,
    pub project: Option<String>,
    pub session_key: Option<String>,
    pub harness: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ProjectionMemoryRow {
    pub id: String,
    pub content: String,
    pub r#type: Option<String>,
    pub importance: Option<f64>,
    pub project: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ProjectionSummaryRow {
    pub id: String,
    pub kind: String,
    pub source_type: String,
    pub depth: u32,
    pub latest_at: String,
    pub project: Option<String>,
    pub session_key: Option<String>,
    pub source_ref: Option<String>,
    pub content: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct LedgerArtifactRow {
    pub agent_id: String,
    pub source_path: String,
    pub source_sha256: String,
    pub source_kind: String,
    pub session_id: String,
    pub session_key: Option<String>,
    pub session_token: String,
    pub project: Option<String>,
    pub harness: Option<String>,
    pub captured_at: String,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub source_node_id: Option<String>,
    pub memory_sentence: Option<String>,
    pub memory_sentence_quality: Option<String>,
    pub content: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", content = "result")]
pub enum ContentReadResponse {
    #[serde(rename = "fts_candidates")]
    FtsCandidates(FtsCandidatesResponse),
    #[serde(rename = "source_vector_candidates")]
    SourceVectorCandidates(SourceVectorCandidatesResponse),
    #[serde(rename = "result_attribution")]
    ResultAttribution(ResultAttributionResponse),
    #[serde(rename = "dream_pass_review")]
    DreamPassReview(Vec<DreamPassReview>),
    #[serde(rename = "memory_list")]
    MemoryList(MemoryListResponse),
    #[serde(rename = "export_content")]
    ExportContent(ExportContentResponse),
    #[serde(rename = "readable_pointers")]
    ReadablePointers(Vec<String>),
    #[serde(rename = "continuity")]
    Continuity(ContinuityResponse),
    #[serde(rename = "forget_candidates")]
    ForgetCandidates(Vec<ForgetCandidate>),
    #[serde(rename = "timeline")]
    Timeline(MemoryTimelineResponse),
    #[serde(rename = "blackbox_list")]
    BlackboxList(Vec<BlackBoxSessionSummary>),
    #[serde(rename = "blackbox")]
    Blackbox(BlackBoxSession),
    #[serde(rename = "import_file")]
    ImportFile(ImportFileResponse),
    #[serde(rename = "import_bytes")]
    ImportBytes(String),
    #[serde(rename = "source_snapshot")]
    SourceSnapshot(SourceSnapshotResponse),
    #[serde(rename = "source_access")]
    SourceAccess(bool),
    #[serde(rename = "projection_rows")]
    ProjectionRows(ProjectionRowsResponse),
    #[serde(rename = "similar")]
    Similar(SimilarResponse),
    #[serde(rename = "embeddings")]
    Embeddings(EmbeddingsResponse),
    #[serde(rename = "documents")]
    Documents(DocumentsResponse),
    #[serde(rename = "summary_expand")]
    SummaryExpand(Option<SummaryExpandResponse>),
    #[serde(rename = "transcripts")]
    Transcripts(TranscriptsResponse),
    #[serde(rename = "summaries")]
    Summaries(SummariesResponse),
    #[serde(rename = "checkpoints")]
    Checkpoints(Vec<CheckpointRow>),
    #[serde(rename = "shards")]
    Shards(Vec<String>),
    #[serde(rename = "transcript_fts_candidates")]
    TranscriptFtsCandidates(Vec<TranscriptFtsCandidate>),
    #[serde(rename = "export")]
    Export(ExportResponse),
    #[serde(rename = "sources.stats_artifacts")]
    SourcesStatsArtifacts(CountResponse),
    #[serde(rename = "sources.stats_chunks")]
    SourcesStatsChunks(CountResponse),
    #[serde(rename = "sources.health_orphan_chunks")]
    SourcesHealthOrphanChunks(Vec<SourceChunkHealthRow>),
    #[serde(rename = "sources.health_live_paths")]
    SourcesHealthLivePaths(Vec<SourcePathRow>),
    #[serde(rename = "sources.health_artifacts")]
    SourcesHealthArtifacts(SourceArtifactHealth),
    #[serde(rename = "sources.health_failures")]
    SourcesHealthFailures(Vec<SourceMetaRow>),
    #[serde(rename = "sources.health_discord")]
    SourcesHealthDiscord(Vec<SourceDiscordRow>),
    #[serde(rename = "sources.health_entities")]
    SourcesHealthEntities(CountResponse),
    #[serde(rename = "sources.health_document_entity")]
    SourcesHealthDocumentEntity(Option<IdRow>),
    #[serde(rename = "sources.health_aspects")]
    SourcesHealthAspects(CountResponse),
    #[serde(rename = "sources.health_attributes")]
    SourcesHealthAttributes(CountResponse),
    #[serde(rename = "sources.health_dependencies")]
    SourcesHealthDependencies(CountResponse),
    #[serde(rename = "sources.health_communities")]
    SourcesHealthCommunities(CountResponse),
    #[serde(rename = "sources.import.list")]
    SourcesImportList(Vec<ImportJobRow>),
    #[serde(rename = "sources.import.export")]
    SourcesImportExport(Option<TranscriptExportRow>),
    #[serde(rename = "sources.import.export.content")]
    SourcesImportExportContent(Option<TranscriptExportPage>),
    #[serde(rename = "sources.import.status")]
    SourcesImportStatus(Option<ImportJobRow>),
    #[serde(rename = "sources.import.files")]
    SourcesImportFiles(Vec<ImportFileRow>),
    #[serde(rename = "sources.import.rejections")]
    SourcesImportRejections(Vec<ImportRecordRow>),
    #[serde(rename = "sources.import.reconciliation")]
    SourcesImportReconciliation(Option<ImportCounts>),
    #[serde(rename = "memory.projection.threads")]
    MemoryProjectionThreads(Vec<ThreadHeadRow>),
    #[serde(rename = "memory.projection.top")]
    MemoryProjectionTop(Vec<ProjectionMemoryRow>),
    #[serde(rename = "memory.projection.temporal")]
    MemoryProjectionTemporal(Vec<ProjectionSummaryRow>),
    #[serde(rename = "memory.projection.ledger")]
    MemoryProjectionLedger(Vec<LedgerArtifactRow>),
    #[serde(rename = "dreaming_reviewed")]
    DreamingReviewed(Vec<DreamingReviewedEvidence>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ReviewedSourceKind {
    Memory,
    Artifact,
    Transcript,
    Summary,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DreamingReviewedEvidence {
    pub agent_id: String,
    pub source_kind: ReviewedSourceKind,
    pub source_id: String,
    pub source_captured_at: String,
    pub source_entry_id: String,
    pub source_revision: String,
    pub reason: String,
    pub pass_id: String,
    pub reviewed_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContentPublicResponseRequest {
    pub reader: ReaderInput,
    pub value: JsonValue,
    pub organization_mode: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContentRedactPointersRequest {
    pub reader: ReaderInput,
    pub value: JsonValue,
    pub organization_mode: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ProjectedValue {
    pub value: JsonValue,
    pub complete: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct RedactedValue {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub value: Option<JsonValue>,
    pub complete: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ClassificationTargetKind {
    Memory,
    Session,
    Source,
    Agent,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClassificationTarget {
    pub kind: ClassificationTargetKind,
    pub id: String,
    pub agent_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ClassificationPrincipalKind {
    User,
    Group,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClassificationPrincipalRef {
    pub kind: ClassificationPrincipalKind,
    pub id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum ClassificationRead {
    Readable,
    Visibility,
    #[serde(rename_all = "camelCase")]
    Settled {
        #[serde(default)]
        #[cfg_attr(feature = "typegen", ts(optional = nullable))]
        memory_id: Option<String>,
        #[serde(default)]
        messages: bool,
        #[serde(default)]
        #[cfg_attr(feature = "typegen", ts(optional = nullable))]
        since: Option<String>,
        #[serde(default)]
        #[cfg_attr(feature = "typegen", ts(optional = nullable))]
        message_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    List {
        include_principals: bool,
    },
    #[serde(rename_all = "camelCase")]
    Get {
        id: String,
        include_principals: bool,
    },
    #[serde(rename_all = "camelCase")]
    Preview {
        id: String,
        target: ClassificationTarget,
    },
    #[serde(rename_all = "camelCase")]
    Items {
        id: String,
        cursor: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ReadableBy {
        user_id: String,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClassificationReadRequest {
    pub reader: ReaderInput,
    pub read: ClassificationRead,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum AllCompartments {
    All,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(untagged)]
pub enum CompartmentSet {
    All(AllCompartments),
    Ids(Vec<i64>),
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClassificationRelabelGuard {
    pub sql: String,
    pub args: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClassificationRelabelMarker {
    pub marker: String,
    pub changed: bool,
    pub unchanged: Option<ClassificationRelabelGuard>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClassificationVisibility {
    pub organization_mode: bool,
    pub compartments: CompartmentSet,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub in_flight_user_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClassificationPrincipalView {
    pub kind: ClassificationPrincipalKind,
    pub id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClassificationDefinition {
    pub id: String,
    pub name: String,
    pub color: Option<String>,
    pub description: Option<String>,
    pub created_by: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub archived_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub audience: Option<Vec<ClassificationPrincipalView>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub appliers: Option<Vec<ClassificationPrincipalView>>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClassificationPreview {
    pub evidence: u64,
    pub derived: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClassificationItemMemory {
    pub id: String,
    pub content: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClassificationItem {
    pub target_kind: ClassificationTargetKind,
    pub target_id: String,
    pub agent_id: String,
    pub memory: Option<ClassificationItemMemory>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClassificationItemsPage {
    pub items: Vec<ClassificationItem>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", content = "result", rename_all = "camelCase")]
pub enum ClassificationReadResponse {
    Readable(CompartmentSet),
    Visibility(ClassificationVisibility),
    Settled(ClassificationRelabelMarker),
    List(Vec<ClassificationDefinition>),
    Get(ClassificationDefinition),
    Preview(ClassificationPreview),
    Items(ClassificationItemsPage),
    ReadableBy(Vec<ClassificationDefinition>),
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum ClassificationTextUpdate {
    Set { value: String },
    Clear,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RebuildCursor {
    pub table: u32,
    pub rowid: i64,
    pub updated: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", deny_unknown_fields)]
pub enum ClassificationMutateRequest {
    #[serde(rename = "create", rename_all = "camelCase")]
    Create {
        request_id: String,
        now: String,
        principal: IsolationPrincipal,
        name: String,
        color: Option<String>,
        description: Option<String>,
        audience: Vec<ClassificationPrincipalRef>,
        appliers: Vec<ClassificationPrincipalRef>,
    },
    #[serde(rename = "update", rename_all = "camelCase")]
    Update {
        request_id: String,
        now: String,
        principal: IsolationPrincipal,
        id: String,
        name: Option<String>,
        color: Option<ClassificationTextUpdate>,
        description: Option<ClassificationTextUpdate>,
        archived: Option<bool>,
    },
    #[serde(rename = "audience", rename_all = "camelCase")]
    Audience {
        request_id: String,
        now: String,
        principal: IsolationPrincipal,
        id: String,
        principals: Vec<ClassificationPrincipalRef>,
    },
    #[serde(rename = "appliers", rename_all = "camelCase")]
    Appliers {
        request_id: String,
        now: String,
        principal: IsolationPrincipal,
        id: String,
        principals: Vec<ClassificationPrincipalRef>,
    },
    #[serde(rename = "enqueue", rename_all = "camelCase")]
    Enqueue {
        request_id: String,
        now: String,
        principal: IsolationPrincipal,
        id: String,
        target: ClassificationTarget,
        remove: bool,
    },
    #[serde(rename = "execute", rename_all = "camelCase")]
    Execute {
        request_id: String,
        now: String,
        principal: IsolationPrincipal,
        job_id: String,
    },
    #[serde(rename = "cancel", rename_all = "camelCase")]
    Cancel {
        request_id: String,
        now: String,
        principal: IsolationPrincipal,
        job_id: String,
    },
    #[serde(rename = "rearm", rename_all = "camelCase")]
    Rearm {
        request_id: String,
        now: String,
        principal: IsolationPrincipal,
        job_id: String,
    },
    #[serde(rename = "record-error", rename_all = "camelCase")]
    RecordError {
        request_id: String,
        now: String,
        principal: IsolationPrincipal,
        job_id: String,
        error: String,
    },
    #[serde(rename = "rebuild", rename_all = "camelCase")]
    Rebuild {
        request_id: String,
        now: String,
        principal: IsolationPrincipal,
        agent_id: Option<String>,
        cursor: Option<RebuildCursor>,
    },
    #[serde(rename = "recover", rename_all = "camelCase")]
    Recover {
        request_id: String,
        now: String,
        principal: IsolationPrincipal,
        cursor: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ClassificationJobStatus {
    Pending,
    Running,
    Complete,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "kebab-case")]
pub enum ClassificationJobPhase {
    PreparingShards,
    WaitingVectorProjection,
    CancellingShards,
    Reversing,
    RestoringLinks,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClassificationJobProgress {
    pub job_id: String,
    pub status: ClassificationJobStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub phase: Option<ClassificationJobPhase>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub updated: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClassificationJobFailure {
    pub status: ClassificationJobStatus,
    pub failures: u32,
    pub follow_up: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClassificationRebuildPage {
    pub updated: u64,
    pub cursor: Option<RebuildCursor>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClassificationRecoveryJob {
    pub job_id: String,
    pub agent_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClassificationRecoveryPage {
    pub jobs: Vec<ClassificationRecoveryJob>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", content = "result")]
pub enum ClassificationMutateResponse {
    #[serde(rename = "create")]
    Create(IdRow),
    #[serde(rename = "update")]
    Update(ClassificationDefinition),
    #[serde(rename = "audience")]
    Audience(ClassificationDefinition),
    #[serde(rename = "appliers")]
    Appliers(ClassificationDefinition),
    #[serde(rename = "enqueue")]
    Enqueue(ClassificationJobProgress),
    #[serde(rename = "execute")]
    Execute(ClassificationJobProgress),
    #[serde(rename = "cancel")]
    Cancel(ClassificationJobProgress),
    #[serde(rename = "rearm")]
    Rearm(ClassificationJobProgress),
    #[serde(rename = "record-error")]
    RecordError(ClassificationJobFailure),
    #[serde(rename = "rebuild")]
    Rebuild(ClassificationRebuildPage),
    #[serde(rename = "recover")]
    Recover(ClassificationRecoveryPage),
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LegacyImportSource {
    pub id: String,
    pub author_user_id: Option<String>,
    pub author_credential: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ImportDuplicateMode {
    Skip,
    Replace,
    Reimport,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImportFileRef {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", deny_unknown_fields)]
pub enum ClassificationImportRequest {
    #[serde(rename = "import-identity", rename_all = "camelCase")]
    ImportIdentity {
        request_id: String,
        now: String,
        principal: IsolationPrincipal,
        agent_id: String,
        classification_id: Option<String>,
        job_id: Option<String>,
        content_hash: String,
        new_generation: bool,
        legacy_sources: Vec<LegacyImportSource>,
    },
    #[serde(rename = "import-create", rename_all = "camelCase")]
    ImportCreate {
        request_id: String,
        now: String,
        principal: IsolationPrincipal,
        job_id: String,
        agent_id: String,
        schema_id: Option<String>,
        duplicate_mode: ImportDuplicateMode,
        files: Vec<ImportFileRef>,
        classification_id: Option<String>,
    },
    #[serde(rename = "import-bind", rename_all = "camelCase")]
    ImportBind {
        request_id: String,
        now: String,
        principal: IsolationPrincipal,
        agent_id: String,
        job_id: String,
        file_id: String,
        generation: i64,
        source_id: String,
        duplicate_source_id: Option<String>,
    },
    #[serde(rename = "import-document", rename_all = "camelCase")]
    ImportDocument {
        request_id: String,
        now: String,
        principal: IsolationPrincipal,
        job_id: String,
        agent_id: String,
        source_id: String,
        duplicate_source_id: Option<String>,
        classification_id: Option<String>,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ImportIdentityResult {
    pub classification_key: String,
    pub source_id: String,
    pub duplicate_source_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ImportJobLabels {
    pub job_id: String,
    pub classifications: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ImportBinding {
    pub source_id: String,
    pub bound: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", content = "result")]
pub enum ClassificationImportResponse {
    #[serde(rename = "import-identity")]
    ImportIdentity(ImportIdentityResult),
    #[serde(rename = "import-create")]
    ImportCreate(ImportJobLabels),
    #[serde(rename = "import-bind")]
    ImportBind(ImportBinding),
    #[serde(rename = "import-document")]
    ImportDocument(ImportJobLabels),
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClassificationReconcileSupersedeRequest {
    pub request_id: String,
    pub now: String,
    pub principal: IsolationPrincipal,
    pub memory_id: String,
    pub cause: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum SupersedeOutcome {
    Restored,
    Detached,
    Unchanged,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClassificationReconcileSupersedeResponse {
    pub memory_id: String,
    pub outcome: SupersedeOutcome,
    pub superseder_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum IndexProjectMode {
    #[serde(rename_all = "camelCase")]
    Sync { ids: Vec<String> },
    #[serde(rename_all = "camelCase")]
    Reset { ids: Vec<String>, dimensions: u32 },
    #[serde(rename_all = "camelCase")]
    Repair { fts_base: Option<FtsBase> },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IndexProjectRequest {
    pub request_id: String,
    pub now: String,
    pub principal: IsolationPrincipal,
    pub mode: IndexProjectMode,
    pub store: MaintenanceVectorStore,
    pub projection: MaintenanceProjection,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub expected_generation: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct IndexProjectResponse {
    pub updated: u64,
    pub generation: u64,
    pub phase: VectorRepairPhase,
    pub complete: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum FtsPartitionAction {
    Ensure,
    Rebuild,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FtsPartitionRequest {
    pub request_id: String,
    pub now: String,
    pub principal: IsolationPrincipal,
    pub action: FtsPartitionAction,
    pub base: FtsBase,
    pub budget: MaintenanceBudget,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub expected_generation: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct FtsPartitionResponse {
    pub phase: VectorRepairPhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub cursor: Option<String>,
    pub generation: u64,
    pub complete: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum SearchSource {
    Vector,
    Keyword,
    Hybrid,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub id: String,
    pub content: String,
    pub score: f64,
    pub r#type: String,
    pub source: SearchSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub tags: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub confidence: Option<f64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchKeywordRequest {
    pub reader: ReaderInput,
    pub query: String,
    pub filters: MemorySearchFilters,
    pub limit: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SearchKeywordResponse {
    pub results: Vec<SearchResult>,
    pub completeness: SearchCompleteness,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub lag: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchVectorRequest {
    pub reader: ReaderInput,
    pub query_embedding: Vec<f32>,
    pub filters: MemorySearchFilters,
    pub current_only: bool,
    pub limit: u32,
    pub max_scan_rows: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SearchVectorResponse {
    pub results: Vec<ScoredId>,
    pub completeness: SearchCompleteness,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub searched_window: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub degraded: Option<Vec<SearchDegradation>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub lag: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchHybridRequest {
    pub reader: ReaderInput,
    pub query: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub query_embedding: Option<Vec<f32>>,
    pub filters: MemorySearchFilters,
    pub alpha: f64,
    pub min_score: f64,
    pub top_k: u32,
    pub limit: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SearchHybridResponse {
    pub results: Vec<SearchResult>,
    pub completeness: SearchCompleteness,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub searched_window: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub degraded: Option<Vec<SearchDegradation>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub lag: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IndexVectorRepairNeededRequest {
    pub principal: IsolationPrincipal,
    pub projection: MaintenanceProjection,
}

pub enum IsolationRequest {
    ScopeResolveWrite(ScopeResolveWriteRequest),
    ContentRead(ContentReadRequest),
    ContentPublicResponse(ContentPublicResponseRequest),
    ContentRedactPointers(ContentRedactPointersRequest, bool),
    GraphRead(crate::graph_read::types::GraphReadRequest),
    ClassificationRead(ClassificationReadRequest),
    ClassificationMutate(ClassificationMutateRequest),
    ClassificationImport(ClassificationImportRequest),
    ClassificationReconcileSupersede(ClassificationReconcileSupersedeRequest),
    IndexProject(IndexProjectRequest),
    IndexVectorRepairNeeded(IndexVectorRepairNeededRequest),
    FtsPartition(FtsPartitionRequest),
    SearchKeyword(SearchKeywordRequest),
    SearchVector(SearchVectorRequest),
    SearchHybrid(SearchHybridRequest),
}

fn typed<T: serde::de::DeserializeOwned>(payload: serde_json::Value) -> Result<T> {
    serde_json::from_value(payload).map_err(|error| Error::Invalid(error.to_string()))
}

impl ClassificationMutateRequest {
    pub fn mutation(&self) -> (&str, &str) {
        match self {
            Self::Create {
                request_id, now, ..
            }
            | Self::Update {
                request_id, now, ..
            }
            | Self::Audience {
                request_id, now, ..
            }
            | Self::Appliers {
                request_id, now, ..
            }
            | Self::Enqueue {
                request_id, now, ..
            }
            | Self::Execute {
                request_id, now, ..
            }
            | Self::Cancel {
                request_id, now, ..
            }
            | Self::Rearm {
                request_id, now, ..
            }
            | Self::RecordError {
                request_id, now, ..
            }
            | Self::Rebuild {
                request_id, now, ..
            }
            | Self::Recover {
                request_id, now, ..
            } => (request_id, now),
        }
    }
}

impl ClassificationImportRequest {
    pub fn mutation(&self) -> (&str, &str) {
        match self {
            Self::ImportIdentity {
                request_id, now, ..
            }
            | Self::ImportCreate {
                request_id, now, ..
            }
            | Self::ImportBind {
                request_id, now, ..
            }
            | Self::ImportDocument {
                request_id, now, ..
            } => (request_id, now),
        }
    }
}

impl IsolationRequest {
    pub fn decode(
        operation: IsolationOperation,
        payload: serde_json::Value,
        envelope_request_id: Option<&str>,
        escaped_utf16: bool,
    ) -> Result<Self> {
        let request = match operation {
            IsolationOperation::ScopeResolveWrite => Self::ScopeResolveWrite(typed(payload)?),
            IsolationOperation::ContentRead => Self::ContentRead(typed(payload)?),
            IsolationOperation::ContentPublicResponse => {
                Self::ContentPublicResponse(typed(payload)?)
            }
            IsolationOperation::ContentRedactPointers => {
                Self::ContentRedactPointers(typed(payload)?, escaped_utf16)
            }
            IsolationOperation::GraphRead => Self::GraphRead(typed(payload)?),
            IsolationOperation::ClassificationRead => Self::ClassificationRead(typed(payload)?),
            IsolationOperation::ClassificationMutate => Self::ClassificationMutate(typed(payload)?),
            IsolationOperation::ClassificationImport => Self::ClassificationImport(typed(payload)?),
            IsolationOperation::ClassificationReconcileSupersede => {
                Self::ClassificationReconcileSupersede(typed(payload)?)
            }
            IsolationOperation::IndexProject => Self::IndexProject(typed(payload)?),
            IsolationOperation::IndexVectorRepairNeeded => {
                Self::IndexVectorRepairNeeded(typed(payload)?)
            }
            IsolationOperation::FtsPartition => Self::FtsPartition(typed(payload)?),
            IsolationOperation::SearchKeyword => Self::SearchKeyword(typed(payload)?),
            IsolationOperation::SearchVector => Self::SearchVector(typed(payload)?),
            IsolationOperation::SearchHybrid => Self::SearchHybrid(typed(payload)?),
        };
        match (request.mutation(), envelope_request_id) {
            (None, None) => {}
            (None, Some(_)) => {
                return Err(Error::Invalid(
                    "Read operation must not carry a request id".into(),
                ));
            }
            (Some((id, now)), envelope) => {
                if id.trim().is_empty() || envelope != Some(id) {
                    return Err(Error::Invalid("Request id disagrees with payload".into()));
                }
                chrono::DateTime::parse_from_rfc3339(now)
                    .map_err(|error| Error::Invalid(error.to_string()))?;
            }
        }
        Ok(request)
    }

    pub fn operation(&self) -> IsolationOperation {
        match self {
            Self::ScopeResolveWrite(_) => IsolationOperation::ScopeResolveWrite,
            Self::ContentRead(_) => IsolationOperation::ContentRead,
            Self::ContentPublicResponse(_) => IsolationOperation::ContentPublicResponse,
            Self::ContentRedactPointers(..) => IsolationOperation::ContentRedactPointers,
            Self::GraphRead(_) => IsolationOperation::GraphRead,
            Self::ClassificationRead(_) => IsolationOperation::ClassificationRead,
            Self::ClassificationMutate(_) => IsolationOperation::ClassificationMutate,
            Self::ClassificationImport(_) => IsolationOperation::ClassificationImport,
            Self::ClassificationReconcileSupersede(_) => {
                IsolationOperation::ClassificationReconcileSupersede
            }
            Self::IndexProject(_) => IsolationOperation::IndexProject,
            Self::IndexVectorRepairNeeded(_) => IsolationOperation::IndexVectorRepairNeeded,
            Self::FtsPartition(_) => IsolationOperation::FtsPartition,
            Self::SearchKeyword(_) => IsolationOperation::SearchKeyword,
            Self::SearchVector(_) => IsolationOperation::SearchVector,
            Self::SearchHybrid(_) => IsolationOperation::SearchHybrid,
        }
    }

    pub fn mutation(&self) -> Option<(&str, &str)> {
        match self {
            Self::ClassificationMutate(request) => Some(request.mutation()),
            Self::ClassificationImport(request) => Some(request.mutation()),
            Self::ClassificationReconcileSupersede(request) => {
                Some((&request.request_id, &request.now))
            }
            Self::IndexProject(request) => Some((&request.request_id, &request.now)),
            Self::FtsPartition(request) => Some((&request.request_id, &request.now)),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "lowercase")]
pub enum PolicyAuthMode {
    Local,
    Hybrid,
    Team,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyScope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub user: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyClaims {
    pub role: IsolationRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub permissions: Option<Vec<IsolationPermission>>,
    pub scope: PolicyScope,
}

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyApiKey {
    pub legacy: bool,
    pub user_bound: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum PolicyQuery {
    #[serde(rename_all = "camelCase")]
    CheckPermission {
        claims: Option<PolicyClaims>,
        permission: IsolationPermission,
        mode: PolicyAuthMode,
    },
    #[serde(rename_all = "camelCase")]
    CheckScope {
        claims: Option<PolicyClaims>,
        target: PolicyScope,
        mode: PolicyAuthMode,
    },
    #[serde(rename_all = "camelCase")]
    AdmitCredential {
        mode: PolicyAuthMode,
        organization_claimed: bool,
        legacy_key_deadline: Option<String>,
        loopback: bool,
        now: String,
        claims: Option<PolicyClaims>,
        key: Option<PolicyApiKey>,
    },
    #[serde(rename_all = "camelCase")]
    RolePermissions {
        role: IsolationRole,
        compliance: bool,
    },
    #[serde(rename_all = "camelCase")]
    AgentPolicy {
        #[serde(default)]
        #[cfg_attr(feature = "typegen", ts(optional = nullable))]
        read_policy: Option<JsonValue>,
        #[serde(default)]
        #[cfg_attr(feature = "typegen", ts(optional = nullable))]
        policy_group: Option<JsonValue>,
        normalize: bool,
    },
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyDecisionResult {
    pub allowed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub empty_scope: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentPolicyResult {
    pub read_policy: PolicyReadPolicy,
    pub policy_group: Option<String>,
    pub effective_scope: PolicyEffectiveScope,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "lowercase")]
pub enum PolicyReadPolicy {
    Isolated,
    Shared,
    Group,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "lowercase")]
pub enum PolicyEffectiveScope {
    Agent,
    Global,
    Group,
}

fn encode<T: serde::Serialize>(response: T) -> Result<serde_json::Value> {
    serde_json::to_value(response).map_err(|error| Error::Invalid(error.to_string()))
}

pub fn execute(tx: &mut Tx<'_>, request: &IsolationRequest) -> Result<serde_json::Value> {
    match request {
        IsolationRequest::ScopeResolveWrite(request) => encode(
            crate::isolation_admission::scope_resolve_write(tx, request)?,
        ),
        IsolationRequest::ContentRead(request) => {
            encode(crate::isolation_content::content_read(tx, request)?)
        }
        IsolationRequest::ContentPublicResponse(request) => encode(
            crate::isolation_content::content_public_response(tx, request)?,
        ),
        IsolationRequest::ContentRedactPointers(request, escaped_utf16) => encode(
            crate::isolation_content::content_redact_pointers(tx, request, *escaped_utf16)?,
        ),
        IsolationRequest::GraphRead(request) => encode(crate::graph_read::graph_read(tx, request)?),
        IsolationRequest::ClassificationRead(request) => encode(
            crate::isolation_classifications::classification_read(tx, request)?,
        ),
        IsolationRequest::ClassificationMutate(request) => encode(
            crate::isolation_classifications::classification_mutate(tx, request)?,
        ),
        IsolationRequest::ClassificationImport(request) => encode(
            crate::isolation_classifications::classification_import(tx, request)?,
        ),
        IsolationRequest::ClassificationReconcileSupersede(request) => encode(
            crate::isolation_classifications::classification_reconcile_supersede(tx, request)?,
        ),
        IsolationRequest::IndexProject(request) => {
            encode(crate::isolation_shards::index_project(tx, request)?)
        }
        IsolationRequest::IndexVectorRepairNeeded(request) => {
            crate::isolation_shards::authorize(&request.principal)?;
            encode(crate::offline_vector::repair_needed(
                tx,
                &request.projection,
            )?)
        }
        IsolationRequest::FtsPartition(request) => {
            encode(crate::isolation_shards::fts_partition(tx, request)?)
        }
        IsolationRequest::SearchKeyword(request) => {
            encode(crate::isolation_search::search_keyword(tx, request)?)
        }
        IsolationRequest::SearchVector(request) => {
            encode(crate::isolation_search::search_vector(tx, request)?)
        }
        IsolationRequest::SearchHybrid(request) => {
            encode(crate::isolation_search::search_hybrid(tx, request)?)
        }
    }
}
