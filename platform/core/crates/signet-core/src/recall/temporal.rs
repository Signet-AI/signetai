mod date;
mod rows;

use crate::domain_authority::Permit;
use crate::executor::Tx;
use crate::isolation_contract::MemorySearchFilters;
use crate::{Error, Result};
use chrono::{DateTime, Datelike, NaiveDateTime, SecondsFormat, Utc};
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
pub struct TemporalCalendarDay {
    pub year: i32,
    pub month: u32,
    pub day: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TemporalCalendarQuery {
    pub start: TemporalCalendarDay,
    pub end: Option<TemporalCalendarDay>,
    pub content_query: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TemporalRecallPayload {
    pub intent: RecallTemporalMeta,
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
    pub importance: Option<f64>,
    pub who: Option<String>,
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

pub fn parse_intent(query: &str) -> (Option<TemporalCalendarQuery>, bool) {
    (date::intent(query), date::freshness(query))
}

fn bound(value: &str) -> Result<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .map(|at| at.to_utc())
        .or_else(|_| {
            NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.fZ").map(|at| at.and_utc())
        })
        .map_err(|_| Error::Invalid("Invalid temporal timestamp".into()))
}

fn iso(date: DateTime<Utc>) -> String {
    if (0..=9999).contains(&date.year()) {
        date.to_rfc3339_opts(SecondsFormat::Millis, true)
    } else {
        format!("{:+07}{}", date.year(), date.format("-%m-%dT%H:%M:%S%.3fZ"))
    }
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
    let mut result = TemporalRecallResult::default();
    let mut intent = input.intent.clone();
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
            let start = bound(&intent.start)?;
            let end = bound(&intent.end)?;
            let pad = chrono::TimeDelta::milliseconds(
                ((end - start).num_milliseconds().saturating_add(2) / 4).max(259_200_000),
            );
            intent.start = iso(start
                .checked_sub_signed(pad)
                .ok_or_else(|| Error::Invalid("Invalid widened start".into()))?);
            intent.end = iso(end
                .checked_add_signed(pad)
                .ok_or_else(|| Error::Invalid("Invalid widened end".into()))?);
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
        query: intent.original_query.clone(),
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
