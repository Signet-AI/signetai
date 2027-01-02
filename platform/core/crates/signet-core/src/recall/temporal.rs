mod date;
mod rows;

use crate::domain_authority::Permit;
use crate::executor::Tx;
use crate::isolation_contract::MemorySearchFilters;
use crate::{Error, Result};
use std::collections::HashSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "lowercase")]
pub enum TemporalFacet {
    Captured,
    Session,
    Source,
    Observed,
    Occurred,
    Valid,
}

impl TemporalFacet {
    fn name(self) -> &'static str {
        match self {
            Self::Captured => "captured",
            Self::Session => "session",
            Self::Source => "source",
            Self::Observed => "observed",
            Self::Occurred => "occurred",
            Self::Valid => "valid",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "lowercase")]
pub enum TemporalMode {
    Auto,
    Timeline,
    Filter,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "lowercase")]
pub enum TemporalIntentMode {
    Timeline,
    Filter,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "lowercase")]
pub enum TemporalSource {
    Query,
    Request,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "lowercase")]
pub enum TemporalWindow {
    Exact,
    Widened,
    Unfiltered,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TemporalTimeOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub start: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub end: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub facets: Option<Vec<TemporalFacet>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub mode: Option<TemporalMode>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TemporalRecallPayload {
    pub query: String,
    pub timezone: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub time: Option<TemporalTimeOptions>,
    pub filters: MemorySearchFilters,
    pub has_scope_filter: bool,
    pub transcript_evidence: bool,
    pub limit: u32,
    pub delivered: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct RecallTemporalMeta {
    pub mode: TemporalIntentMode,
    pub source: TemporalSource,
    pub original_query: String,
    pub content_query: String,
    pub start: String,
    pub end: String,
    pub facets: Vec<TemporalFacet>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub window: Option<TemporalWindow>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
pub struct TemporalRecallRow {
    pub id: String,
    pub content: String,
    pub content_length: usize,
    pub truncated: bool,
    pub score: f64,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub source_path: Option<String>,
    pub r#type: String,
    pub tags: Option<String>,
    pub pinned: bool,
    pub importance: f64,
    pub who: String,
    pub project: Option<String>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable, type = "string | null"))]
    pub visibility: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional = nullable, type = "string | null"))]
    pub scope: Option<Option<String>>,
    pub temporal_facet: TemporalFacet,
    pub temporal_start_at: String,
    pub temporal_end_at: Option<String>,
    pub subject_type: String,
    pub subject_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TemporalRecallResponse {
    pub results: Vec<TemporalRecallRow>,
    pub query: String,
    pub meta: TemporalResponseMeta,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TemporalResponseMeta {
    pub total_returned: usize,
    pub has_supplementary: bool,
    pub no_hits: bool,
    pub temporal: RecallTemporalMeta,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
pub struct TemporalCandidate {
    pub id: String,
    pub score: f64,
}

#[derive(Debug, Default, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TemporalRecallResult {
    pub freshness: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub intent: Option<RecallTemporalMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub adjusted_query: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub candidates: Option<Vec<TemporalCandidate>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub response: Option<TemporalRecallResponse>,
    pub suppressed_ids: Vec<String>,
}

pub fn parse_intent(
    query: &str,
    timezone: &str,
    time: Option<&TemporalTimeOptions>,
) -> Result<Option<RecallTemporalMeta>> {
    date::intent(query, timezone, time)
}

pub fn freshness_intent(query: &str) -> bool {
    date::freshness(query)
}

pub fn validate_time(time: &serde_json::Value) -> Option<&'static str> {
    let Some(time) = time.as_object() else {
        return Some("time must be an object");
    };
    let Some(start) = time
        .get("start")
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.trim_matches(date::space).is_empty())
    else {
        return Some("time.start is required when time is provided");
    };
    let Some(start) = date::bound(chrono_tz::UTC, start) else {
        return Some("time.start must be a valid ISO timestamp");
    };
    if let Some(end) = time.get("end") {
        let Some(end) = end.as_str().and_then(|s| date::bound(chrono_tz::UTC, s)) else {
            return Some("time.end must be a valid ISO timestamp");
        };
        if end.timestamp_millis() <= start.timestamp_millis() {
            return Some("time.end must be after time.start");
        }
    }
    if let Some(facets) = time.get("facets") {
        let Some(facets) = facets.as_array() else {
            return Some("time.facets must be an array");
        };
        if facets
            .iter()
            .any(|f| serde_json::from_value::<TemporalFacet>(f.clone()).is_err())
        {
            return Some(
                "time.facets entries must be one of: session, source, captured, observed, occurred, valid",
            );
        }
    }
    if time
        .get("mode")
        .is_some_and(|m| serde_json::from_value::<TemporalMode>(m.clone()).is_err())
    {
        return Some("time.mode must be one of: auto, timeline, filter");
    }
    None
}

pub(super) fn authorize(
    _: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &TemporalRecallPayload,
) -> Result<()> {
    super::agent(permit)?;
    if !(1..=50).contains(&input.limit) || input.delivered.len() > super::MAX_ITEMS {
        return Err(Error::LimitExceeded("Invalid temporal recall limit".into()));
    }
    Ok(())
}

pub(super) fn read(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &TemporalRecallPayload,
) -> Result<TemporalRecallResult> {
    let mut result = TemporalRecallResult {
        freshness: freshness_intent(&input.query),
        ..Default::default()
    };
    let Some(mut intent) = parse_intent(&input.query, &input.timezone, input.time.as_ref())? else {
        return Ok(result);
    };
    let filter = intent.mode == TemporalIntentMode::Filter && !intent.content_query.is_empty();
    let limit = if filter {
        (input.limit * 20).max(100)
    } else {
        input.limit
    };
    let delivered: HashSet<&str> = input.delivered.iter().map(String::as_str).collect();
    let scope = permit.reader().ok_or(Error::AuthorityChanged)?;
    let mut rows = rows::select(
        tx,
        scope,
        input,
        &intent,
        limit,
        &delivered,
        &mut result.suppressed_ids,
    )?;
    if filter {
        intent.window = Some(TemporalWindow::Exact);
        if rows.is_empty() {
            let original = intent.clone();
            let start = date::bound(chrono_tz::UTC, &intent.start)
                .ok_or_else(|| Error::Invalid("Invalid temporal start".into()))?;
            let end = date::bound(chrono_tz::UTC, &intent.end)
                .ok_or_else(|| Error::Invalid("Invalid temporal end".into()))?;
            let pad = chrono::TimeDelta::milliseconds(
                ((end - start).num_milliseconds().saturating_add(2) / 4).max(259_200_000),
            );
            intent.start = date::iso(
                start
                    .checked_sub_signed(pad)
                    .ok_or_else(|| Error::Invalid("Invalid widened start".into()))?,
            );
            intent.end = date::iso(
                end.checked_add_signed(pad)
                    .ok_or_else(|| Error::Invalid("Invalid widened end".into()))?,
            );
            intent.window = Some(TemporalWindow::Widened);
            rows = rows::select(
                tx,
                scope,
                input,
                &intent,
                limit,
                &delivered,
                &mut result.suppressed_ids,
            )?;
            if rows.is_empty() {
                intent = original;
                intent.window = Some(TemporalWindow::Unfiltered);
            }
        }
        let candidates: Vec<_> = rows
            .iter()
            .filter(|row| row.subject_type == "memory")
            .map(|row| TemporalCandidate {
                id: row.subject_id.clone(),
                score: row.score,
            })
            .collect();
        if rows.is_empty() || !candidates.is_empty() {
            result.adjusted_query = Some(intent.content_query.clone());
            result.intent = Some(intent);
            result.candidates = (!candidates.is_empty()).then_some(candidates);
            return Ok(result);
        }
    }
    let results: Vec<_> = rows
        .into_iter()
        .filter(|row| !delivered.contains(row.id.as_str()))
        .take(input.limit as usize)
        .map(rows::finish)
        .collect::<Result<_>>()?;
    result.intent = Some(intent.clone());
    result.response = Some(TemporalRecallResponse {
        query: input.query.clone(),
        meta: TemporalResponseMeta {
            total_returned: results.len(),
            has_supplementary: false,
            no_hits: results.is_empty(),
            temporal: intent,
        },
        results,
    });
    Ok(result)
}
