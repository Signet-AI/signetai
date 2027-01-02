use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum EntityType {
    Person,
    Project,
    System,
    Tool,
    Concept,
    Skill,
    Task,
    Source,
    Artifact,
    Agent,
    Policy,
    Action,
    Workflow,
    Event,
    ObjectType,
    Interface,
    Observation,
    ClaimSlot,
    ClaimValue,
    Unknown,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum AttributeKind {
    Attribute,
    Constraint,
    Claim,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum AttributeStatus {
    Active,
    Superseded,
    Deleted,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ClaimTimePrecision {
    Day,
    Week,
    Month,
    Year,
    Approximate,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum OntologyRowStatus {
    Active,
    Archived,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum DependencyType {
    Uses,
    Requires,
    OwnedBy,
    Owns,
    Blocks,
    Informs,
    Maintains,
    Implements,
    Built,
    DependsOn,
    RelatedTo,
    LearnedFrom,
    Teaches,
    Knows,
    Assumes,
    SupportsClaim,
    AuthoredBy,
    LinksTo,
    Contains,
    ContainsNote,
    Contradicts,
    Supersedes,
    PartOf,
    ProducedArtifact,
    Precedes,
    Follows,
    Triggers,
    MayExecute,
    RequiresApprovalFrom,
    Impacts,
    Produces,
    Consumes,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum EpistemicAssertionPredicate {
    Claims,
    Believes,
    Observed,
    Decided,
    Prefers,
    Denies,
    Questions,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum EpistemicAssertionStatus {
    Active,
    Archived,
    Superseded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum OntologyContradictionStatus {
    Active,
    Resolved,
}
