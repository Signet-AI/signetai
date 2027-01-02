mod budget;
mod evidence;
mod ledger;
mod observation;
pub mod temporal;

use temporal::{TemporalRecallResult, authorize as authorize_temporal, read as read_temporal};

use crate::domain_authority::Permit;
use crate::domain_contract::{DomainRegistration, domain_registration};
use crate::domain_types::ChangedRows;
use crate::isolation_contract::ReaderInput;
use crate::{Error, Result, Value};

const MAX_ITEMS: usize = 10_000;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallArtifactKey {
    pub agent_id: String,
    pub source_path: String,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct RecallReadProvenance {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub compartment_ids: Option<Vec<i64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub attribute_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub result_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub artifact_keys: Option<Vec<RecallArtifactKey>>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallItem {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub score: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable))]
    pub read_provenance: Option<RecallReadProvenance>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallPromptBudget {
    pub header: String,
    pub lines: Vec<String>,
    pub max_chars: f64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClaimRecallPayload {
    pub reader: ReaderInput,
    pub session_key: String,
    pub items: Vec<RecallItem>,
    pub surface: String,
    pub mode: String,
    pub include_recalled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub prompt_budget: Option<RecallPromptBudget>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CheckRecallPayload {
    pub session_key: String,
    pub item_ids: Vec<String>,
    pub include_recalled: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallSelection {
    pub context_epoch: u64,
    pub accepted: Vec<u32>,
    pub repeated: Vec<u32>,
    pub suppressed: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadRecallLedgerPayload {
    pub session_key: String,
    pub before: Option<u64>,
    pub limit: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallLedgerPage {
    pub item_ids: Vec<String>,
    pub next_cursor: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdvanceRecallEpochPayload {
    pub session_key: String,
    pub reason: String,
    pub source_ref: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallEpoch {
    pub context_epoch: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordSearchObservationPayload {
    pub route: String,
    pub session_key: Option<String>,
    pub project: Option<String>,
    pub query: String,
    pub keyword_query: Option<String>,
    pub filters_json: String,
    pub method: String,
    pub top_score: Option<f64>,
    pub no_hits: bool,
    pub duration_ms: f64,
    pub timings_json: String,
    pub results_json: String,
    pub results: Vec<RecallItem>,
    pub cutoff: String,
}

fn agent<'a>(permit: &'a Permit<'_>) -> Result<&'a str> {
    let scope = permit.scope()?;
    if scope.project.is_some() || scope.compartment_id.is_some() || scope.session_key.is_some() {
        return Err(Error::AuthorityChanged);
    }
    Ok(&scope.agent_id)
}

fn validate(session_key: Option<&str>, items: usize) -> Result<()> {
    if session_key.is_some_and(str::is_empty) {
        return Err(Error::Invalid("A recall session is required".into()));
    }
    if items > MAX_ITEMS {
        return Err(Error::LimitExceeded("Too many recall items".into()));
    }
    Ok(())
}

fn json(value: &impl serde::Serialize) -> Result<Value> {
    serde_json::to_string(value)
        .map(Value::Text)
        .map_err(|error| Error::Invalid(error.to_string()))
}

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
    domain_registration!(
        Write,
        DomainWriteOperation,
        ClaimRecall,
        RecallSelection,
        "recall_claim",
        ledger::authorize_claim,
        ledger::claim
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        AdvanceRecallEpoch,
        RecallEpoch,
        "recall_epoch",
        ledger::authorize_epoch,
        ledger::advance_epoch
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RecordSearchObservation,
        ChangedRows,
        "recall_observation",
        observation::authorize,
        observation::record
    ),
    domain_registration!(
        Read,
        DomainReadOperation,
        CheckRecall,
        RecallSelection,
        "recall_check",
        ledger::authorize_check,
        ledger::check
    ),
    domain_registration!(
        Read,
        DomainReadOperation,
        ReadRecallLedger,
        RecallLedgerPage,
        "recall_ledger",
        ledger::authorize_read,
        ledger::read
    ),
    domain_registration!(
        Read,
        DomainReadOperation,
        TemporalRecall,
        TemporalRecallResult,
        "recall_temporal",
        authorize_temporal,
        read_temporal
    ),
];
