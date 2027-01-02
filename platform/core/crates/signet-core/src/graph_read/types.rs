use crate::graph_vocabulary::{
    AttributeKind, AttributeStatus, ClaimTimePrecision, EpistemicAssertionPredicate,
    EpistemicAssertionStatus, OntologyContradictionStatus, OntologyRowStatus,
};
use crate::isolation_contract::{JsonValue, ReaderInput};
use serde::{Deserialize, Deserializer, Serialize};

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GraphReadRequest {
    pub reader: ReaderInput,
    pub read: GraphRead,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum GraphRead {
    Entities {
        #[cfg_attr(feature = "typegen", ts(optional))]
        r#type: Option<String>,
        #[cfg_attr(feature = "typegen", ts(optional))]
        query: Option<String>,
        limit: u32,
        offset: i64,
    },
    Entity {
        id: String,
    },
    EntityByName {
        name: String,
    },
    ResolveEntity {
        name: String,
    },
    Pinned,
    Aliases {
        entity_id: String,
        #[cfg_attr(feature = "typegen", ts(optional))]
        status: Option<OntologyRowStatus>,
    },
    Aspects {
        entity_id: String,
    },
    AspectsByName {
        entity: String,
    },
    Tree {
        entity: String,
        limits: EntityTreeLimits,
    },
    Groups {
        entity: String,
        aspect: String,
    },
    Claims {
        entity: String,
        aspect: String,
        group: String,
        limit: u32,
        offset: i64,
    },
    ClaimAttributes {
        entity: String,
        aspect: String,
        group: String,
        claim: String,
        #[cfg_attr(feature = "typegen", ts(optional))]
        kind: Option<AttributeKind>,
        #[cfg_attr(feature = "typegen", ts(optional))]
        status: Option<AttributeStatus>,
        limit: u32,
        offset: i64,
    },
    Attributes {
        entity_id: String,
        aspect_id: String,
        #[cfg_attr(feature = "typegen", ts(optional))]
        kind: Option<AttributeKind>,
        #[cfg_attr(feature = "typegen", ts(optional))]
        status: Option<AttributeStatus>,
        limit: u32,
        offset: i64,
    },
    Links {
        entity_id: String,
        direction: LinkDirection,
    },
    Link {
        id: String,
    },
    Assertions(AssertionFilter),
    Assertion {
        agent_id: String,
        id: String,
    },
    Contradictions(ContradictionFilter),
    Contradiction {
        agent_id: String,
        id: String,
    },
    Stats,
    WorkspaceStats {
        agent_id: String,
    },
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", content = "result", rename_all = "camelCase")]
pub enum GraphReadResponse {
    Entities(Vec<KnowledgeEntityListItem>),
    Entity(Option<KnowledgeEntityDetail>),
    EntityByName(Option<KnowledgeEntityDetail>),
    ResolveEntity(Option<ResolvedNamedEntity>),
    Pinned(Vec<PinnedEntitySummary>),
    Aliases(Vec<EntityAlias>),
    Aspects(Vec<AspectWithCounts>),
    AspectsByName(Option<EntityAspects>),
    Tree(Option<EntityKnowledgeTree>),
    Groups(Option<EntityGroups>),
    Claims(Option<EntityClaims>),
    ClaimAttributes(Option<ClaimAttributes>),
    Attributes(Vec<EntityAttribute>),
    Links(Vec<KnowledgeDependencyEdge>),
    Link(Option<EntityDependency>),
    Assertions(EpistemicAssertions),
    Assertion(Option<EpistemicAssertion>),
    Contradictions(OntologyContradictions),
    Contradiction(Option<OntologyContradiction>),
    Stats(KnowledgeStats),
    WorkspaceStats(KnowledgeStats),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum LinkDirection {
    Incoming,
    Outgoing,
    Both,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntityTreeLimits {
    pub max_aspects: u32,
    pub max_groups: u32,
    pub max_claims: u32,
    pub max_total_claims: u32,
    pub depth: u32,
}

fn row_status<'de, D: Deserializer<'de>>(row: D) -> Result<OntologyRowStatus, D::Error> {
    Ok(if String::deserialize(row)? == "archived" {
        OntologyRowStatus::Archived
    } else {
        OntologyRowStatus::Active
    })
}

fn time_precision<'de, D: Deserializer<'de>>(
    row: D,
) -> Result<Option<ClaimTimePrecision>, D::Error> {
    let stored = Option::<String>::deserialize(row)?;
    Ok(stored.and_then(|value| serde_json::from_value(value.into()).ok()))
}

fn evidence<'de, D: Deserializer<'de>>(row: D) -> Result<Vec<JsonValue>, D::Error> {
    let stored = Option::<String>::deserialize(row)?.unwrap_or_default();
    Ok(serde_json::from_str(&stored)
        .or_else(|_| serde_json::from_str(&without_lone_surrogates(&stored)))
        .unwrap_or_default())
}

fn recorded_evidence<'de, D: Deserializer<'de>>(row: D) -> Result<Vec<JsonValue>, D::Error> {
    let stored = String::deserialize(row)?;
    let parsed = serde_json::from_str(&stored)
        .or_else(|_| serde_json::from_str(&without_lone_surrogates(&stored)));
    Ok(match parsed {
        Ok(JsonValue::Array(items)) => items,
        Ok(_) => Vec::new(),
        Err(_) => vec![JsonValue::Object(
            [
                ("raw", stored.as_str()),
                ("parseError", "invalid_json_array"),
            ]
            .map(|(key, text)| (key.into(), JsonValue::Text(text.into())))
            .into(),
        )],
    })
}

fn without_lone_surrogates(json: &str) -> String {
    let unit = |text: &str| u16::from_str_radix(text.strip_prefix("\\u")?.get(..4)?, 16).ok();
    let mut output = String::with_capacity(json.len());
    let mut rest = json;
    while let Some(at) = rest.find('\\') {
        output.push_str(&rest[..at]);
        rest = &rest[at..];
        let length = match unit(rest) {
            Some(0xd800..=0xdbff)
                if rest
                    .get(6..)
                    .and_then(unit)
                    .is_some_and(|low| (0xdc00..=0xdfff).contains(&low)) =>
            {
                12
            }
            Some(0xd800..=0xdfff) => {
                output.push('\u{fffd}');
                rest = &rest[6..];
                continue;
            }
            _ => 1 + rest[1..].chars().next().map_or(0, char::len_utf8),
        };
        output.push_str(&rest[..length]);
        rest = &rest[length..];
    }
    output + rest
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Entity {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub person_user_id: Option<String>,
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub canonical_name: Option<String>,
    pub entity_type: String,
    pub agent_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub description: Option<String>,
    pub mentions: i64,
    pub pinned: bool,
    pub pinned_at: Option<String>,
    #[serde(deserialize_with = "row_status")]
    pub status: OntologyRowStatus,
    pub archived_at: Option<String>,
    pub archived_by: Option<String>,
    pub archive_reason: Option<String>,
    pub proposal_id: Option<String>,
    #[serde(deserialize_with = "evidence")]
    pub proposal_evidence: Vec<JsonValue>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EntityAlias {
    pub id: String,
    pub entity_id: String,
    pub agent_id: String,
    pub alias: String,
    pub canonical_alias: String,
    pub confidence: f64,
    pub source: Option<String>,
    #[serde(deserialize_with = "row_status")]
    pub status: OntologyRowStatus,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EntityAspect {
    pub id: String,
    pub entity_id: String,
    pub agent_id: String,
    pub name: String,
    pub canonical_name: String,
    pub weight: f64,
    #[serde(deserialize_with = "row_status")]
    pub status: OntologyRowStatus,
    pub archived_at: Option<String>,
    pub archived_by: Option<String>,
    pub archive_reason: Option<String>,
    pub proposal_id: Option<String>,
    #[serde(deserialize_with = "evidence")]
    pub proposal_evidence: Vec<JsonValue>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EntityAttribute {
    pub id: String,
    pub aspect_id: String,
    pub agent_id: String,
    pub memory_id: Option<String>,
    #[cfg_attr(feature = "typegen", ts(as = "AttributeKind"))]
    pub kind: String,
    pub content: String,
    pub normalized_content: String,
    pub group_key: Option<String>,
    pub claim_key: Option<String>,
    pub confidence: f64,
    pub importance: f64,
    #[cfg_attr(feature = "typegen", ts(as = "AttributeStatus"))]
    pub status: String,
    pub superseded_by: Option<String>,
    pub version: i64,
    pub version_root_id: String,
    pub previous_attribute_id: Option<String>,
    pub archived_at: Option<String>,
    pub archived_by: Option<String>,
    pub archive_reason: Option<String>,
    pub source_kind: Option<String>,
    pub source_id: Option<String>,
    pub source_path: Option<String>,
    pub source_root: Option<String>,
    pub proposal_id: Option<String>,
    #[serde(deserialize_with = "evidence")]
    pub proposal_evidence: Vec<JsonValue>,
    pub occurred_start: Option<String>,
    pub occurred_end: Option<String>,
    pub valid_from: Option<String>,
    pub valid_until: Option<String>,
    #[serde(deserialize_with = "time_precision")]
    pub time_precision: Option<ClaimTimePrecision>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EntityDependency {
    pub id: String,
    pub source_entity_id: String,
    pub target_entity_id: String,
    pub agent_id: String,
    pub aspect_id: Option<String>,
    #[cfg_attr(
        feature = "typegen",
        ts(as = "crate::graph_vocabulary::DependencyType")
    )]
    pub dependency_type: String,
    pub strength: f64,
    pub confidence: f64,
    pub reason: Option<String>,
    #[serde(deserialize_with = "row_status")]
    pub status: OntologyRowStatus,
    pub archived_at: Option<String>,
    pub archived_by: Option<String>,
    pub archive_reason: Option<String>,
    pub source_kind: Option<String>,
    pub source_id: Option<String>,
    pub source_path: Option<String>,
    pub source_root: Option<String>,
    pub proposal_id: Option<String>,
    #[serde(deserialize_with = "evidence")]
    pub proposal_evidence: Vec<JsonValue>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct StructuralDensity {
    pub aspect_count: i64,
    pub attribute_count: i64,
    pub constraint_count: i64,
    pub dependency_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeEntityListItem {
    pub entity: Entity,
    #[serde(flatten)]
    pub counts: StructuralDensity,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DirectedDependencyCounts {
    pub incoming_dependency_count: i64,
    pub outgoing_dependency_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeEntityDetail {
    pub entity: Entity,
    #[serde(flatten)]
    pub counts: StructuralDensity,
    pub structural_density: StructuralDensity,
    #[serde(flatten)]
    pub dependencies: DirectedDependencyCounts,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ResolvedNamedEntity {
    pub id: String,
    pub name: String,
    pub canonical_name: String,
    pub entity_type: String,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PinnedEntitySummary {
    pub id: String,
    pub name: String,
    pub pinned_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AspectCounts {
    pub attribute_count: i64,
    pub constraint_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AspectWithCounts {
    pub aspect: EntityAspect,
    #[serde(flatten)]
    pub counts: AspectCounts,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EntityAspects {
    pub entity: Entity,
    pub items: Vec<AspectWithCounts>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EntityGroupSummary {
    pub group_key: String,
    pub attribute_count: i64,
    pub constraint_count: i64,
    pub claim_count: i64,
    pub latest_updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EntityGroups {
    pub entity: Entity,
    pub aspect: EntityAspect,
    pub items: Vec<EntityGroupSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EntityTreeClaim {
    pub claim_key: String,
    pub attribute_count: i64,
    pub constraint_count: i64,
    pub active_count: i64,
    pub superseded_count: i64,
    pub latest_updated_at: Option<String>,
    pub preview: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EntityClaimSummary {
    pub group_key: Option<String>,
    #[serde(flatten)]
    pub claim: EntityTreeClaim,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EntityClaims {
    pub entity: Entity,
    pub aspect: EntityAspect,
    pub items: Vec<EntityClaimSummary>,
    pub limit: u32,
    pub offset: i64,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClaimAttributes {
    pub entity: Entity,
    pub aspect: EntityAspect,
    pub items: Vec<EntityAttribute>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EntityTreeGroup {
    #[serde(flatten)]
    pub group: EntityGroupSummary,
    pub claims: Vec<EntityTreeClaim>,
    pub claims_has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TreeAspectCounts {
    pub attribute_count: i64,
    pub constraint_count: i64,
    pub group_count: i64,
    pub claim_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EntityTreeAspect {
    pub aspect: EntityAspect,
    #[serde(flatten)]
    pub counts: TreeAspectCounts,
    pub groups: Vec<EntityTreeGroup>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EntityKnowledgeTree {
    pub entity: Entity,
    pub limits: EntityTreeLimits,
    pub items: Vec<EntityTreeAspect>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeDependencyEdge {
    pub id: String,
    pub direction: LinkDirection,
    pub dependency_type: String,
    pub strength: f64,
    pub aspect_id: Option<String>,
    pub reason: Option<String>,
    pub source_entity_id: String,
    pub source_entity_name: String,
    pub target_entity_id: String,
    pub target_entity_name: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeStats {
    pub entity_count: i64,
    pub aspect_count: i64,
    pub attribute_count: i64,
    pub claim_count: i64,
    pub constraint_count: i64,
    pub dependency_count: i64,
    pub unassigned_memory_count: i64,
    pub coverage_percent: f64,
    pub feedback_updated_aspect_count: i64,
    pub average_aspect_weight: f64,
    pub max_weight_aspect_count: i64,
    pub min_weight_aspect_count: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[cfg_attr(feature = "typegen", ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AssertionFilter {
    pub agent_id: String,
    pub entity: Option<String>,
    pub entity_id: Option<String>,
    pub predicate: Option<EpistemicAssertionPredicate>,
    pub status: Option<EpistemicAssertionStatus>,
    pub speaker: Option<String>,
    pub source_kind: Option<String>,
    pub source_id: Option<String>,
    pub query: Option<String>,
    pub limit: u32,
    pub offset: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[cfg_attr(feature = "typegen", ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContradictionFilter {
    pub agent_id: String,
    pub entity: Option<String>,
    pub entity_id: Option<String>,
    pub aspect_id: Option<String>,
    pub group_key: Option<String>,
    pub claim_key: Option<String>,
    pub source_id: Option<String>,
    pub status: Option<OntologyContradictionStatus>,
    pub limit: u32,
    pub offset: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct EpistemicAssertion {
    pub id: String,
    pub agent_id: String,
    pub observer_id: String,
    pub subject_entity_id: String,
    pub subject_entity_name: Option<String>,
    pub claim_attribute_id: Option<String>,
    #[cfg_attr(feature = "typegen", ts(as = "EpistemicAssertionPredicate"))]
    pub predicate: String,
    pub content: String,
    pub normalized_content: String,
    pub speaker: Option<String>,
    pub asserted_at: String,
    pub confidence: f64,
    #[serde(deserialize_with = "evidence")]
    pub evidence: Vec<JsonValue>,
    pub source_kind: Option<String>,
    pub source_id: Option<String>,
    pub source_path: Option<String>,
    pub source_root: Option<String>,
    #[cfg_attr(feature = "typegen", ts(as = "EpistemicAssertionStatus"))]
    pub status: String,
    pub supersedes_assertion_id: Option<String>,
    pub archived_at: Option<String>,
    pub archived_by: Option<String>,
    pub archive_reason: Option<String>,
    pub created_by: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
pub struct EpistemicAssertions {
    pub items: Vec<EpistemicAssertion>,
    pub count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct OntologyContradiction {
    pub id: String,
    pub agent_id: String,
    pub entity_id: Option<String>,
    pub entity_name: String,
    pub aspect_id: Option<String>,
    pub aspect_name: String,
    pub group_key: String,
    pub claim_key: String,
    pub left_attribute_id: Option<String>,
    pub right_attribute_id: Option<String>,
    pub left_content: String,
    pub right_content: String,
    pub left_confidence: f64,
    pub right_confidence: f64,
    pub left_scope: Option<String>,
    pub right_scope: Option<String>,
    pub left_visibility: Option<String>,
    pub right_visibility: Option<String>,
    pub left_source_kind: Option<String>,
    pub left_source_id: Option<String>,
    pub left_source_path: Option<String>,
    pub left_source_root: Option<String>,
    pub right_source_kind: Option<String>,
    pub right_source_id: Option<String>,
    pub right_source_path: Option<String>,
    pub right_source_root: Option<String>,
    #[serde(deserialize_with = "recorded_evidence")]
    pub left_evidence: Vec<JsonValue>,
    #[serde(deserialize_with = "recorded_evidence")]
    pub right_evidence: Vec<JsonValue>,
    #[cfg_attr(
        feature = "typegen",
        ts(type = "\"lexical\" | \"semantic\" | \"manual\"")
    )]
    pub detector: String,
    pub reason: String,
    pub confidence: f64,
    #[cfg_attr(feature = "typegen", ts(as = "OntologyContradictionStatus"))]
    pub status: String,
    pub detected_at: String,
    pub resolved_at: Option<String>,
    pub resolution_reason: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
pub struct OntologyContradictions {
    pub items: Vec<OntologyContradiction>,
    pub count: u64,
    pub limit: u32,
    pub offset: i64,
}
