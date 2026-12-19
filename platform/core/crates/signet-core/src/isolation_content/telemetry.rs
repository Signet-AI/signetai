use std::collections::BTreeMap;

use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};

use super::named::scoped;
use super::{Reader, predicate};
use crate::executor::Tx;
use crate::isolation_contract::{
    BlackBoxEvent, BlackBoxEventKind, BlackBoxFrame, BlackBoxInfluence, BlackBoxRef,
    BlackBoxRefKind, BlackBoxSession, BlackBoxSessionSummary, ContentRead, ContentReadResponse,
    JsonValue, MemoryTimelineBucket, MemoryTimelineDay, MemoryTimelineResponse, ReaderInput,
    TimelineMetric, TimelineRangeKey,
};
use crate::read_scope::ScopeColumns;
use crate::{Error, Result, Rows, Value};

const MAX_EVENTS: u32 = 500;
const MAX_ACTIVE_REFS: usize = 80;
const DAY_MS: i64 = 86_400_000;
const ACTIVITY_DAYS: i64 = 252;

pub fn read(tx: &mut Tx<'_>, reader: &Reader, read: &ContentRead) -> Result<ContentReadResponse> {
    match read {
        ContentRead::BlackboxList {
            agent_id,
            project,
            limit,
        } => Ok(ContentReadResponse::BlackboxList(blackbox_list(
            tx,
            reader,
            agent_id,
            project.as_deref(),
            *limit,
        )?)),
        ContentRead::Blackbox {
            agent_id,
            project,
            session_key,
            at,
            limit,
            now,
        } => Ok(ContentReadResponse::Blackbox(blackbox(
            tx,
            reader,
            &BlackboxQuery {
                agent_id,
                project: project.as_deref(),
                session_key,
                at: at.as_deref(),
                limit: *limit,
                now,
            },
        )?)),
        ContentRead::Timeline { tz_offset_min, now } => Ok(ContentReadResponse::Timeline(
            timeline(tx, reader, *tz_offset_min, now)?,
        )),
        _ => Err(Error::Invalid("Unknown content read operation".into())),
    }
}

fn text(rows: &Rows, index: usize, column: &str) -> Option<String> {
    rows.value(index, column)
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn number(rows: &Rows, index: usize, column: &str) -> Option<f64> {
    match rows.value(index, column) {
        Some(Value::Integer(v)) => Some(*v as f64),
        Some(Value::Real(v)) => Some(*v),
        _ => None,
    }
}

fn json_number(value: Option<f64>) -> JsonValue {
    value.map_or(JsonValue::Null, JsonValue::Number)
}

fn json_text(value: Option<String>) -> JsonValue {
    value.map_or(JsonValue::Null, JsonValue::Text)
}

fn agent_clause(agent: &str, column: &str) -> String {
    if agent == "all" {
        "? IS NOT NULL".into()
    } else {
        format!("{column} = ?")
    }
}

fn reader_agent<'a>(reader: &Reader, agent: &'a str) -> &'a str {
    if reader.reach_agent().is_none() {
        "all"
    } else {
        agent
    }
}

fn truncate_label(value: &str) -> String {
    let compact = value.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = compact.chars().collect();
    if chars.len() <= 96 {
        return compact;
    }
    let mut out: String = chars[..95].iter().collect();
    out.push('…');
    out
}

fn reference(kind: BlackBoxRefKind, id: String) -> BlackBoxRef {
    BlackBoxRef {
        kind,
        id,
        label: None,
        score: None,
        status: None,
        source_path: None,
    }
}

fn ref_key(reference: &BlackBoxRef) -> String {
    let kind = match reference.kind {
        BlackBoxRefKind::Memory => "memory",
        BlackBoxRefKind::Source => "source",
        BlackBoxRefKind::SourceArtifact => "source_artifact",
        BlackBoxRefKind::Assertion => "assertion",
        BlackBoxRefKind::Session => "session",
    };
    format!("{kind}:{}", reference.id)
}

fn dedupe_refs(refs: Vec<BlackBoxRef>) -> Vec<BlackBoxRef> {
    let mut order: Vec<String> = Vec::new();
    let mut kept: BTreeMap<String, BlackBoxRef> = BTreeMap::new();
    for item in refs {
        let key = ref_key(&item);
        let replace = match kept.get(&key) {
            None => {
                order.push(key.clone());
                true
            }
            Some(existing) => {
                item.score.unwrap_or(f64::NEG_INFINITY)
                    > existing.score.unwrap_or(f64::NEG_INFINITY)
            }
        };
        if replace {
            kept.insert(key, item);
        }
    }
    order
        .into_iter()
        .filter_map(|key| kept.remove(&key))
        .collect()
}

fn result_refs(raw: &str) -> Vec<BlackBoxRef> {
    let Ok(serde_json::Value::Array(values)) = serde_json::from_str::<serde_json::Value>(raw)
    else {
        return Vec::new();
    };
    let results: Vec<&serde_json::Map<String, serde_json::Value>> = values
        .iter()
        .filter_map(serde_json::Value::as_object)
        .filter(|value| value.get("id").is_some_and(serde_json::Value::is_string))
        .collect();
    let field = |value: &serde_json::Map<String, serde_json::Value>, key: &str| {
        value
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
    };
    let mut refs: Vec<BlackBoxRef> = results
        .iter()
        .map(|result| {
            let id = field(result, "id").unwrap_or_default();
            BlackBoxRef {
                label: Some(
                    field(result, "content")
                        .filter(|c| !c.is_empty())
                        .map_or_else(|| id.clone(), |c| truncate_label(&c)),
                ),
                score: result.get("score").and_then(serde_json::Value::as_f64),
                source_path: field(result, "source_path"),
                ..reference(BlackBoxRefKind::Memory, id)
            }
        })
        .collect();
    refs.extend(results.iter().filter_map(|result| {
        let source = field(result, "source_id").filter(|s| !s.is_empty())?;
        Some(BlackBoxRef {
            label: Some(field(result, "source_path").unwrap_or_else(|| source.clone())),
            score: result.get("score").and_then(serde_json::Value::as_f64),
            source_path: field(result, "source_path"),
            ..reference(BlackBoxRefKind::Source, source)
        })
    }));
    dedupe_refs(refs)
}

struct Session<'a> {
    agent: &'a str,
    key: &'a str,
    project: Option<&'a str>,
    limit: u32,
}

fn payload(fields: Vec<(&str, JsonValue)>) -> Option<BTreeMap<String, JsonValue>> {
    Some(
        fields
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value))
            .collect(),
    )
}

fn telemetry_events(
    tx: &mut Tx<'_>,
    reader: &Reader,
    session: &Session<'_>,
) -> Result<Vec<BlackBoxEvent>> {
    let rows = scoped(
        tx,
        reader,
        &["memory_search_telemetry"],
        &format!(
            "SELECT id, created_at, route, query, result_count, top_score, duration_ms, results_json FROM memory_search_telemetry WHERE {} AND session_key = ? AND (? IS NULL OR project = ?) ORDER BY created_at ASC LIMIT ?",
            agent_clause(session.agent, "agent_id")
        ),
        &[
            session.agent.into(),
            session.key.into(),
            session.project.into(),
            session.project.into(),
            i64::from(session.limit).into(),
        ],
    )?;
    let mut events = Vec::new();
    for index in 0..rows.len() {
        let id = text(&rows, index, "id").unwrap_or_default();
        let at = text(&rows, index, "created_at").unwrap_or_default();
        let query = text(&rows, index, "query").unwrap_or_default();
        let route = json_text(text(&rows, index, "route"));
        let count = json_number(number(&rows, index, "result_count"));
        let refs = result_refs(&text(&rows, index, "results_json").unwrap_or_default());
        events.push(BlackBoxEvent {
            id: format!("telemetry:{id}:query"),
            kind: BlackBoxEventKind::RecallRequested,
            at: at.clone(),
            title: "Recall requested".into(),
            detail: query.clone(),
            refs: Vec::new(),
            payload: payload(vec![
                ("route", route.clone()),
                ("resultCount", count.clone()),
                (
                    "durationMs",
                    json_number(number(&rows, index, "duration_ms")),
                ),
                ("topScore", json_number(number(&rows, index, "top_score"))),
            ]),
        });
        if !refs.is_empty() {
            events.push(BlackBoxEvent {
                id: format!("telemetry:{id}:results"),
                kind: BlackBoxEventKind::RecallResult,
                at,
                title: format!(
                    "{} context reference{} returned",
                    refs.len(),
                    if refs.len() == 1 { "" } else { "s" }
                ),
                detail: query,
                refs,
                payload: payload(vec![("route", route), ("resultCount", count)]),
            });
        }
    }
    Ok(events)
}

fn recall_events(
    tx: &mut Tx<'_>,
    reader: &Reader,
    session: &Session<'_>,
) -> Result<Vec<BlackBoxEvent>> {
    if session.project.is_some() {
        return Ok(Vec::new());
    }
    let rows = scoped(
        tx,
        reader,
        &["session_recall_events"],
        &format!(
            "SELECT session_key, item_kind, item_id, surface, mode, score, source, created_at FROM session_recall_events WHERE {} AND (session_key = ? OR (session_key >= ? AND session_key < ?)) ORDER BY created_at ASC LIMIT ?",
            agent_clause(session.agent, "agent_id")
        ),
        &[
            session.agent.into(),
            session.key.into(),
            format!("{}\0", session.key).into(),
            format!("{}\u{1}", session.key).into(),
            i64::from(session.limit).into(),
        ],
    )?;
    Ok((0..rows.len())
        .map(|index| {
            let kind = text(&rows, index, "item_kind").unwrap_or_default();
            let item = text(&rows, index, "item_id").unwrap_or_default();
            let at = text(&rows, index, "created_at").unwrap_or_default();
            let surface = text(&rows, index, "surface").unwrap_or_default();
            let mode = text(&rows, index, "mode").unwrap_or_default();
            let source = text(&rows, index, "source");
            BlackBoxEvent {
                id: format!("context:{at}:{kind}:{item}"),
                kind: BlackBoxEventKind::ContextRecalled,
                at,
                title: "Context entered session".into(),
                detail: format!("{kind} via {surface}/{mode}"),
                refs: vec![BlackBoxRef {
                    label: Some(source.clone().unwrap_or_else(|| item.clone())),
                    score: number(&rows, index, "score"),
                    ..reference(
                        if kind == "source" || kind == "source_chunk" {
                            BlackBoxRefKind::Source
                        } else {
                            BlackBoxRefKind::Memory
                        },
                        item,
                    )
                }],
                payload: payload(vec![
                    ("surface", JsonValue::Text(surface)),
                    ("mode", JsonValue::Text(mode)),
                    ("source", json_text(source)),
                ]),
            }
        })
        .collect())
}

fn artifact_events(
    tx: &mut Tx<'_>,
    reader: &Reader,
    session: &Session<'_>,
) -> Result<Vec<BlackBoxEvent>> {
    let rows = scoped(
        tx,
        reader,
        &["memory_artifacts"],
        &format!(
            "SELECT source_path, source_kind, session_id, session_key, session_token, project, harness, captured_at, memory_sentence, source_id, source_external_id FROM memory_artifacts WHERE {} AND COALESCE(is_deleted, 0) = 0 AND (? IS NULL OR project = ?) AND (session_id = ? OR session_key = ? OR session_token = ?) ORDER BY captured_at ASC LIMIT ?",
            agent_clause(session.agent, "agent_id")
        ),
        &[
            session.agent.into(),
            session.project.into(),
            session.project.into(),
            session.key.into(),
            session.key.into(),
            session.key.into(),
            i64::from(session.limit).into(),
        ],
    )?;
    Ok((0..rows.len())
        .map(|index| {
            let path = text(&rows, index, "source_path").unwrap_or_default();
            BlackBoxEvent {
                id: format!("artifact:{path}"),
                kind: BlackBoxEventKind::ArtifactWritten,
                at: text(&rows, index, "captured_at").unwrap_or_default(),
                title: format!(
                    "{} artifact written",
                    text(&rows, index, "source_kind").unwrap_or_default()
                ),
                detail: text(&rows, index, "memory_sentence").unwrap_or_else(|| path.clone()),
                refs: vec![BlackBoxRef {
                    label: Some(path.clone()),
                    source_path: Some(path.clone()),
                    ..reference(
                        BlackBoxRefKind::SourceArtifact,
                        text(&rows, index, "source_id")
                            .or_else(|| text(&rows, index, "source_external_id"))
                            .unwrap_or(path),
                    )
                }],
                payload: payload(vec![
                    ("project", json_text(text(&rows, index, "project"))),
                    ("harness", json_text(text(&rows, index, "harness"))),
                    ("sessionId", json_text(text(&rows, index, "session_id"))),
                ]),
            }
        })
        .collect())
}

fn assertion_events(
    tx: &mut Tx<'_>,
    reader: &Reader,
    session: &Session<'_>,
) -> Result<Vec<BlackBoxEvent>> {
    let rows = match session.project {
        Some(project) => scoped(
            tx,
            reader,
            &["epistemic_assertions", "memory_artifacts"],
            &format!(
                "SELECT ea.id, ea.subject_entity_id, ea.predicate, ea.content, ea.source_kind, ea.source_id, ea.source_path, ea.status, ea.asserted_at, ea.confidence FROM epistemic_assertions ea WHERE {} AND EXISTS (SELECT 1 FROM memory_artifacts ma WHERE ma.agent_id = ea.agent_id AND ma.project = ? AND COALESCE(ma.is_deleted, 0) = 0 AND (ma.session_id = ? OR ma.session_key = ? OR ma.session_token = ?) AND (ea.source_path = ma.source_path OR ea.source_id = ma.source_id OR ea.source_id = ma.source_external_id OR ea.source_id = ma.source_node_id)) ORDER BY ea.asserted_at ASC LIMIT ?",
                agent_clause(session.agent, "ea.agent_id")
            ),
            &[
                session.agent.into(),
                project.into(),
                session.key.into(),
                session.key.into(),
                session.key.into(),
                i64::from(session.limit).into(),
            ],
        )?,
        None => scoped(
            tx,
            reader,
            &["epistemic_assertions"],
            &format!(
                "SELECT id, subject_entity_id, predicate, content, source_kind, source_id, source_path, status, asserted_at, confidence FROM epistemic_assertions WHERE {} AND (source_id = ? OR source_path = ?) ORDER BY asserted_at ASC LIMIT ?",
                agent_clause(session.agent, "agent_id")
            ),
            &[
                session.agent.into(),
                session.key.into(),
                session.key.into(),
                i64::from(session.limit).into(),
            ],
        )?,
    };
    Ok((0..rows.len())
        .map(|index| {
            let id = text(&rows, index, "id").unwrap_or_default();
            let content = text(&rows, index, "content").unwrap_or_default();
            let predicate = text(&rows, index, "predicate").unwrap_or_default();
            BlackBoxEvent {
                id: format!("assertion:{id}"),
                kind: BlackBoxEventKind::AssertionCreated,
                at: text(&rows, index, "asserted_at").unwrap_or_default(),
                title: format!("Assertion {predicate}"),
                detail: content.clone(),
                refs: vec![BlackBoxRef {
                    label: Some(truncate_label(&content)),
                    status: text(&rows, index, "status"),
                    source_path: text(&rows, index, "source_path"),
                    ..reference(BlackBoxRefKind::Assertion, id)
                }],
                payload: payload(vec![
                    ("predicate", JsonValue::Text(predicate)),
                    (
                        "subjectEntityId",
                        json_text(text(&rows, index, "subject_entity_id")),
                    ),
                    (
                        "confidence",
                        json_number(number(&rows, index, "confidence")),
                    ),
                    ("sourceKind", json_text(text(&rows, index, "source_kind"))),
                    ("sourceId", json_text(text(&rows, index, "source_id"))),
                ]),
            }
        })
        .collect())
}

fn frame(events: &[BlackBoxEvent], requested: Option<&str>, now: &str) -> BlackBoxFrame {
    let at = requested
        .map(str::to_owned)
        .or_else(|| events.last().map(|event| event.at.clone()))
        .unwrap_or_else(|| now.to_owned());
    let visible: Vec<&BlackBoxEvent> = events.iter().filter(|event| event.at <= at).collect();
    let mut order: Vec<String> = Vec::new();
    let mut active: BTreeMap<String, BlackBoxRef> = BTreeMap::new();
    for event in &visible {
        for item in &event.refs {
            let key = ref_key(item);
            if !active.contains_key(&key) {
                order.push(key.clone());
            }
            active.insert(key, item.clone());
        }
    }
    let count = order.len() as u64;
    let influences: Vec<&&BlackBoxEvent> = visible
        .iter()
        .filter(|event| {
            matches!(
                event.kind,
                BlackBoxEventKind::RecallResult | BlackBoxEventKind::ContextRecalled
            )
        })
        .collect();
    let start = influences.len().saturating_sub(5);
    let likely_influences = influences[start..]
        .iter()
        .rev()
        .map(|event| BlackBoxInfluence {
            event_id: event.id.clone(),
            at: event.at.clone(),
            reason: if event.kind == BlackBoxEventKind::RecallResult {
                "Returned by explicit recall before this moment".into()
            } else {
                "Already injected in this context epoch".into()
            },
            refs: event.refs.iter().take(8).cloned().collect(),
        })
        .collect();
    let superseded = visible.iter().any(|event| {
        event.kind == BlackBoxEventKind::AssertionCreated
            && event
                .refs
                .iter()
                .any(|item| item.status.as_deref() == Some("superseded"))
    });
    BlackBoxFrame {
        at,
        active_ref_count: count,
        active_refs: order
            .into_iter()
            .take(MAX_ACTIVE_REFS)
            .filter_map(|key| active.remove(&key))
            .collect(),
        likely_influences,
        warnings: if superseded {
            vec!["One or more assertions in this frame are superseded.".into()]
        } else {
            Vec::new()
        },
    }
}

pub struct BlackboxQuery<'a> {
    pub agent_id: &'a str,
    pub project: Option<&'a str>,
    pub session_key: &'a str,
    pub at: Option<&'a str>,
    pub limit: u32,
    pub now: &'a str,
}

pub fn blackbox_in_tx(
    tx: &mut Tx<'_>,
    reader: &ReaderInput,
    request: &BlackboxQuery<'_>,
) -> Result<BlackBoxSession> {
    let reader = Reader::resolve(tx, reader)?;
    blackbox(tx, &reader, request)
}

fn blackbox(
    tx: &mut Tx<'_>,
    reader: &Reader,
    request: &BlackboxQuery<'_>,
) -> Result<BlackBoxSession> {
    let agent = reader_agent(reader, request.agent_id);
    let session = Session {
        agent,
        key: request.session_key,
        project: request.project.filter(|p| !p.is_empty()),
        limit: request.limit.clamp(1, MAX_EVENTS),
    };
    let mut events = telemetry_events(tx, reader, &session)?;
    events.extend(recall_events(tx, reader, &session)?);
    events.extend(artifact_events(tx, reader, &session)?);
    events.extend(assertion_events(tx, reader, &session)?);
    events.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));
    events.truncate(session.limit as usize);
    Ok(BlackBoxSession {
        session_key: request.session_key.into(),
        agent_id: agent.into(),
        generated_at: request.now.into(),
        event_count: events.len() as u64,
        frame: frame(&events, request.at, request.now),
        events,
    })
}

fn blackbox_list(
    tx: &mut Tx<'_>,
    reader: &Reader,
    agent_id: &str,
    project: Option<&str>,
    limit: u32,
) -> Result<Vec<BlackBoxSessionSummary>> {
    let agent = reader_agent(reader, agent_id);
    let limit = i64::from(limit.clamp(1, 100));
    let project = project.filter(|p| !p.is_empty());
    let args = [agent.into(), project.into(), project.into(), limit.into()];
    let clause = agent_clause(agent, "agent_id");
    let telemetry = scoped(
        tx,
        reader,
        &["memory_search_telemetry"],
        &format!(
            "SELECT session_key, project, MAX(created_at) AS last_at, COUNT(*) AS count FROM memory_search_telemetry WHERE {clause} AND session_key IS NOT NULL AND session_key != '' AND (? IS NULL OR project = ?) GROUP BY session_key ORDER BY last_at DESC LIMIT ?"
        ),
        &args,
    )?;
    let artifacts = scoped(
        tx,
        reader,
        &["memory_artifacts"],
        &format!(
            "SELECT COALESCE(NULLIF(session_key, ''), session_id, session_token) AS session_key, project, MAX(captured_at) AS last_at, COUNT(*) AS count FROM memory_artifacts WHERE {clause} AND COALESCE(is_deleted, 0) = 0 AND (? IS NULL OR project = ?) GROUP BY COALESCE(NULLIF(session_key, ''), session_id, session_token) ORDER BY last_at DESC LIMIT ?"
        ),
        &args,
    )?;
    let mut order: Vec<String> = Vec::new();
    let mut sessions: BTreeMap<String, BlackBoxSessionSummary> = BTreeMap::new();
    for index in 0..telemetry.len() {
        let (Some(key), Some(last)) = (
            text(&telemetry, index, "session_key").filter(|k| !k.is_empty()),
            text(&telemetry, index, "last_at").filter(|k| !k.is_empty()),
        ) else {
            continue;
        };
        if !sessions.contains_key(&key) {
            order.push(key.clone());
        }
        sessions.insert(
            key.clone(),
            BlackBoxSessionSummary {
                session_key: key,
                agent_id: agent.into(),
                project: text(&telemetry, index, "project"),
                last_at: last,
                recall_events: number(&telemetry, index, "count").unwrap_or(0.0) as u64,
                artifact_events: 0,
            },
        );
    }
    for index in 0..artifacts.len() {
        let (Some(key), Some(last)) = (
            text(&artifacts, index, "session_key").filter(|k| !k.is_empty()),
            text(&artifacts, index, "last_at").filter(|k| !k.is_empty()),
        ) else {
            continue;
        };
        let existing = sessions.remove(&key);
        if existing.is_none() {
            order.push(key.clone());
        }
        let summary = BlackBoxSessionSummary {
            session_key: key.clone(),
            agent_id: agent.into(),
            project: existing
                .as_ref()
                .map_or_else(|| text(&artifacts, index, "project"), |e| e.project.clone()),
            last_at: match &existing {
                Some(e) if e.last_at > last => e.last_at.clone(),
                _ => last,
            },
            recall_events: existing.as_ref().map_or(0, |e| e.recall_events),
            artifact_events: number(&artifacts, index, "count").unwrap_or(0.0) as u64,
        };
        sessions.insert(key, summary);
    }
    let mut list: Vec<BlackBoxSessionSummary> = order
        .into_iter()
        .filter_map(|key| sessions.remove(&key))
        .collect();
    list.sort_by(|a, b| b.last_at.cmp(&a.last_at));
    list.truncate(usize::try_from(limit).unwrap_or(100));
    Ok(list)
}

fn iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|at| at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
        .unwrap_or_default()
}

fn date_key(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|at| at.format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}

fn parse_ms(raw: &str) -> Option<i64> {
    if let Ok(at) = DateTime::parse_from_rfc3339(raw) {
        return Some(at.timestamp_millis());
    }
    for format in [
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%d %H:%M",
        "%Y-%m-%dT%H:%M",
    ] {
        if let Ok(at) = NaiveDateTime::parse_from_str(raw, format) {
            return Some(at.and_utc().timestamp_millis());
        }
    }
    NaiveDate::parse_from_str(raw, "%Y-%m-%d")
        .ok()
        .and_then(|date| date.and_hms_opt(0, 0, 0))
        .map(|at| at.and_utc().timestamp_millis())
}

fn parse_tags(raw: Option<&str>) -> Vec<String> {
    let Some(trimmed) = raw.map(str::trim).filter(|t| !t.is_empty()) else {
        return Vec::new();
    };
    if trimmed.starts_with('[')
        && trimmed.ends_with(']')
        && let Ok(serde_json::Value::Array(values)) = serde_json::from_str(trimmed)
    {
        return values
            .iter()
            .filter_map(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_owned)
            .collect();
    }
    trimmed
        .split(',')
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
        .collect()
}

#[derive(Default)]
struct Bucket {
    importance: f64,
    samples: u64,
    memories: u64,
    events: u64,
    evolved: u64,
    strengthened: u64,
    recovered: u64,
    pinned: u64,
    types: BTreeMap<String, u64>,
    sources: BTreeMap<String, u64>,
    tags: BTreeMap<String, u64>,
}

fn metrics(map: &BTreeMap<String, u64>) -> Vec<TimelineMetric> {
    let mut entries: Vec<(&String, &u64)> = map.iter().collect();
    entries.sort_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.cmp(b.0)));
    entries
        .into_iter()
        .take(5)
        .map(|(key, count)| TimelineMetric {
            key: key.clone(),
            count: *count,
        })
        .collect()
}

fn metric_key(raw: Option<String>) -> String {
    raw.map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "unknown".into())
}

const RANGES: [(u32, TimelineRangeKey, &str, i64); 3] = [
    (0, TimelineRangeKey::Today, "Today", 1),
    (1, TimelineRangeKey::LastWeek, "Last week", 7),
    (2, TimelineRangeKey::OneMonth, "One month", 30),
];

fn strengthened(reason: &str) -> bool {
    let reason = reason.to_lowercase();
    [
        "reinfor",
        "strength",
        "consolidat",
        "stabiliz",
        "promot",
        "confidence",
        "refin",
    ]
    .iter()
    .any(|needle| reason.contains(needle))
}

pub fn timeline_in_tx(
    tx: &mut Tx<'_>,
    reader: &ReaderInput,
    tz_offset_min: i32,
    now: &str,
) -> Result<MemoryTimelineResponse> {
    let reader = Reader::resolve(tx, reader)?;
    timeline(tx, &reader, tz_offset_min, now)
}

fn timeline(
    tx: &mut Tx<'_>,
    reader: &Reader,
    tz_offset_min: i32,
    now: &str,
) -> Result<MemoryTimelineResponse> {
    let now_ms = DateTime::parse_from_rfc3339(now)
        .map_err(|error| Error::Invalid(error.to_string()))?
        .timestamp_millis();
    let offset = i64::from(tz_offset_min) * 60_000;
    let day_start = (now_ms - offset).div_euclid(DAY_MS) * DAY_MS + offset;
    let bounds: Vec<(i64, i64)> = RANGES
        .iter()
        .map(|(_, _, _, days)| (day_start - (days - 1) * DAY_MS, day_start + DAY_MS - 1))
        .collect();
    let activity_start = day_start - (ACTIVITY_DAYS - 1) * DAY_MS;
    let cutoff = iso(day_start - 29 * DAY_MS);
    let access = predicate("m", &reader.scope, &ScopeColumns::default())?;
    let with = |head: Vec<Value>| {
        let mut args = head;
        args.extend(access.params.iter().cloned());
        args
    };
    let activity = super::query(
        tx,
        &format!(
            "SELECT strftime('%Y-%m-%d', datetime(m.created_at, ?)) AS date, COUNT(*) AS count FROM memories m WHERE m.is_deleted = 0 AND m.created_at >= ?{} GROUP BY date",
            access.sql
        ),
        &with(vec![
            format!("{} minutes", -tz_offset_min).into(),
            iso(activity_start).into(),
        ]),
    )?;
    let memories = super::query(
        tx,
        &format!(
            "SELECT m.id, m.created_at, m.type, m.who, m.tags, m.importance, m.pinned FROM memories m WHERE m.is_deleted = 0 AND m.created_at >= ?{} ORDER BY m.created_at DESC",
            access.sql
        ),
        &with(vec![cutoff.clone().into()]),
    )?;
    let history = super::query(
        tx,
        &format!(
            "SELECT h.memory_id, h.event, h.reason, h.created_at FROM memory_history h INNER JOIN memories m ON m.id = h.memory_id WHERE m.is_deleted = 0 AND h.created_at >= ?{} ORDER BY h.created_at DESC, h.rowid DESC",
            access.sql
        ),
        &with(vec![cutoff.into()]),
    )?;
    let mut buckets: Vec<Bucket> = RANGES.iter().map(|_| Bucket::default()).collect();
    let mut invalid_memories = 0u64;
    for index in 0..memories.len() {
        let Some(at) = text(&memories, index, "created_at").and_then(|raw| parse_ms(&raw)) else {
            invalid_memories += 1;
            continue;
        };
        for (bucket, (start, end)) in buckets.iter_mut().zip(&bounds) {
            if at < *start || at > *end {
                continue;
            }
            bucket.memories += 1;
            if memories.value(index, "pinned") == Some(&Value::Integer(1)) {
                bucket.pinned += 1;
            }
            if let Some(importance) =
                number(&memories, index, "importance").filter(|v| v.is_finite())
            {
                bucket.importance += importance;
                bucket.samples += 1;
            }
            *bucket
                .types
                .entry(metric_key(text(&memories, index, "type")))
                .or_default() += 1;
            *bucket
                .sources
                .entry(metric_key(text(&memories, index, "who")))
                .or_default() += 1;
            for tag in parse_tags(text(&memories, index, "tags").as_deref()) {
                *bucket.tags.entry(tag).or_default() += 1;
            }
        }
    }
    let mut invalid_history = 0u64;
    for index in 0..history.len() {
        let Some(at) = text(&history, index, "created_at").and_then(|raw| parse_ms(&raw)) else {
            invalid_history += 1;
            continue;
        };
        let event = text(&history, index, "event").unwrap_or_default();
        let reason = text(&history, index, "reason");
        for (bucket, (start, end)) in buckets.iter_mut().zip(&bounds) {
            if at < *start || at > *end {
                continue;
            }
            bucket.events += 1;
            if matches!(event.as_str(), "updated" | "merged" | "recovered") {
                bucket.evolved += 1;
                if event == "updated"
                    || event == "merged"
                    || reason.as_deref().is_some_and(strengthened)
                {
                    bucket.strengthened += 1;
                }
            }
            if event == "recovered" {
                bucket.recovered += 1;
            }
        }
    }
    let counts: BTreeMap<String, u64> = (0..activity.len())
        .filter_map(|index| {
            Some((
                text(&activity, index, "date")?,
                number(&activity, index, "count").unwrap_or(0.0) as u64,
            ))
        })
        .collect();
    let response_buckets = RANGES
        .iter()
        .zip(buckets.iter().zip(&bounds))
        .map(|((era, key, label, _), (bucket, (start, end)))| {
            let average = if bucket.samples > 0 {
                bucket.importance / bucket.samples as f64
            } else {
                0.0
            };
            MemoryTimelineBucket {
                era_index: *era,
                range_key: *key,
                label: (*label).into(),
                start: iso(*start),
                end: iso(*end),
                memories_added: bucket.memories,
                tracked_events: bucket.events,
                evolved: bucket.evolved,
                strengthened: bucket.strengthened,
                recovered: bucket.recovered,
                avg_importance: (average.clamp(0.0, 1.0) * 1000.0).round() / 1000.0,
                pinned: bucket.pinned,
                type_breakdown: metrics(&bucket.types),
                source_breakdown: metrics(&bucket.sources),
                top_tags: metrics(&bucket.tags),
            }
        })
        .collect();
    Ok(MemoryTimelineResponse {
        generated_at: now.into(),
        generated_for: iso(day_start),
        range_preset: "today-last_week-one_month".into(),
        total_memories: memories.len() as u64 - invalid_memories,
        total_history_events: history.len() as u64 - invalid_history,
        invalid_memory_timestamps: invalid_memories,
        invalid_history_timestamps: invalid_history,
        buckets: response_buckets,
        daily_buckets: (0..ACTIVITY_DAYS)
            .map(|day| {
                let date = date_key(activity_start + day * DAY_MS - offset);
                MemoryTimelineDay {
                    memories_added: counts.get(&date).copied().unwrap_or(0),
                    date,
                }
            })
            .collect(),
    })
}
