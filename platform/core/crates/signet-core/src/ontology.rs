mod assertions;
mod contradictions;
mod source_review;

pub use contradictions::contradiction_risk;

use crate::domain_authority::Permit;
use crate::domain_contract::{DomainOperation, DomainRegistration, domain_registration};
use crate::executor::Tx;
use crate::graph_read::types::EpistemicAssertion;
use crate::isolation_classifications::{DreamingPartition, Store};
use crate::isolation_contract::{IsolationErrorCode, ReadLimits};
use crate::{Error, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ContradictionReason {
    NegationMismatch,
    AntonymConflict,
}

impl ContradictionReason {
    fn name(self) -> &'static str {
        match self {
            Self::NegationMismatch => "negation_mismatch",
            Self::AntonymConflict => "antonym_conflict",
        }
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ContradictionRisk {
    pub detected: bool,
    pub lexical_overlap: u32,
    pub reason: Option<ContradictionReason>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordContradictions {
    pub agent_id: String,
    pub attribute_id: String,
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub partition: Option<DreamingPartition>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum AffectedContradictions {
    Agent {},
    Contradiction { id: String },
    Entity { id: String },
    Source { id: String },
}

impl AffectedContradictions {
    fn matching(&self) -> (&'static str, Option<&str>) {
        match self {
            Self::Agent {} => ("", None),
            Self::Contradiction { id } => (" AND id=?3", Some(id)),
            Self::Entity { id } => (" AND entity_id=?3", Some(id)),
            Self::Source { id } => (" AND (left_source_id=?3 OR right_source_id=?3)", Some(id)),
        }
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReconcileContradictions {
    pub agent_id: String,
    pub affected: AffectedContradictions,
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub partition: Option<DreamingPartition>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum SourceChange {
    Revised { path: String, content: String },
    Removed { path: String },
    Reimported {},
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewSourceClaims {
    pub agent_id: String,
    pub source_id: String,
    pub change: SourceChange,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", content = "input", rename_all = "camelCase")]
pub enum OntologyEffect {
    RecordContradictions(RecordContradictions),
    ReconcileContradictions(ReconcileContradictions),
    ReviewSourceClaims(ReviewSourceClaims),
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OntologyEffectRequest {
    pub request_id: String,
    pub now: String,
    pub effect: OntologyEffect,
}

fn json(value: &impl serde::Serialize) -> Result<String> {
    serde_json::to_string(value).map_err(|error| Error::Invalid(error.to_string()))
}

fn encode<T: serde::Serialize>(value: T) -> Result<serde_json::Value> {
    serde_json::to_value(value).map_err(|error| Error::Invalid(error.to_string()))
}

pub fn apply_effect_in_tx(
    tx: &mut Tx<'_>,
    request: &OntologyEffectRequest,
) -> Result<serde_json::Value> {
    use OntologyEffect as E;
    let agent = match &request.effect {
        E::RecordContradictions(input) => &input.agent_id,
        E::ReconcileContradictions(input) => &input.agent_id,
        E::ReviewSourceClaims(input) => &input.agent_id,
    };
    if agent.trim().is_empty() {
        return Err(Error::Isolation(IsolationErrorCode::AgentRequired));
    }
    let mut store = Store::new(tx, &request.request_id, &request.now)?;
    match &request.effect {
        E::RecordContradictions(input) => encode(contradictions::record(&mut store, input)?),
        E::ReconcileContradictions(input) => encode(contradictions::reconcile(&mut store, input)?),
        E::ReviewSourceClaims(input) => encode(source_review::review(&mut store, input)?),
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[cfg_attr(feature = "typegen", ts(optional_fields))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AssertionDraft {
    pub observer_id: Option<String>,
    pub entity: Option<String>,
    pub entity_id: Option<String>,
    pub predicate: String,
    pub content: String,
    pub speaker: Option<String>,
    pub asserted_at: Option<String>,
    pub confidence: Option<f64>,
    pub evidence: String,
    pub source_kind: Option<String>,
    pub source_id: Option<String>,
    pub source_path: Option<String>,
    pub source_root: Option<String>,
    pub claim_attribute_id: Option<String>,
    pub created_by: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateAssertion {
    pub limits: ReadLimits,
    pub assertion: AssertionDraft,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkAssertion {
    pub limits: ReadLimits,
    pub id: String,
    pub attribute_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArchiveAssertion {
    pub limits: ReadLimits,
    pub id: String,
    pub archived_by: String,
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SupersedeAssertion {
    pub limits: ReadLimits,
    pub id: String,
    pub replacement: AssertionDraft,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum AssertionRefusalKind {
    Invalid,
    Forbidden,
    NotFound,
    Conflict,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AssertionRefusal {
    pub kind: AssertionRefusalKind,
    pub message: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "status", content = "value", rename_all = "camelCase")]
pub enum AssertionOutcome {
    Saved(Box<EpistemicAssertion>),
    Refused(AssertionRefusal),
}

pub(crate) fn writes_assertion(op: DomainOperation) -> bool {
    matches!(
        op,
        DomainOperation::CreateAssertion
            | DomainOperation::LinkAssertion
            | DomainOperation::ArchiveAssertion
            | DomainOperation::SupersedeAssertion
    )
}

pub(crate) fn assertion_receipt(reply: &serde_json::Value) -> serde_json::Value {
    match reply["value"].get("id") {
        Some(id) => serde_json::json!({"saved": id}),
        None => reply.clone(),
    }
}

pub(crate) fn replay_assertion_in_tx(
    tx: &mut Tx<'_>,
    permit: &Permit,
    receipt: serde_json::Value,
) -> Result<serde_json::Value> {
    match receipt["saved"].as_str() {
        Some(id) => encode(assertions::replay(tx, permit, id)?),
        None => Ok(receipt),
    }
}

fn authorize<T>(_: &mut Tx<'_>, permit: &Permit, _: &T) -> Result<()> {
    permit.scope()?;
    Ok(())
}

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
    domain_registration!(
        Write,
        DomainWriteOperation,
        CreateAssertion,
        AssertionOutcome,
        "ontology_write",
        authorize,
        assertions::create
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        LinkAssertion,
        AssertionOutcome,
        "ontology_write",
        authorize,
        assertions::link
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        ArchiveAssertion,
        AssertionOutcome,
        "ontology_write",
        authorize,
        assertions::archive
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        SupersedeAssertion,
        AssertionOutcome,
        "ontology_write",
        authorize,
        assertions::supersede
    ),
];
