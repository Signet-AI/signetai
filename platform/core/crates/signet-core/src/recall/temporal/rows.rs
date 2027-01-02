use super::{
    RecallTemporalMeta, TemporalFacet, TemporalIntentMode, TemporalRecallPayload,
    TemporalRecallRow, date,
};
use crate::executor::Tx;
use crate::isolation_content::redact_credentials;
use crate::isolation_contract::RequestedReach;
use crate::isolation_scope::ReadScope;
use crate::isolation_search::memory_search_filter;
use crate::read_scope::{ScopeColumns, ScopePredicate, read_scope_sql};
use crate::{Error, Result, Value};
use std::collections::HashSet;

const MEMORY: &str = "m.id AS subject_id,m.content,m.source_id,m.type,m.who,m.tags,m.pinned,m.importance,m.project,m.created_at,m.visibility,m.scope";
const ACTIVE: &str = " AND m.is_deleted = 0 AND m.stale_at IS NULL";

fn derived(alias: &str, scope: &ReadScope, project: bool, source: bool) -> Result<ScopePredicate> {
    if !project && scope.projects().is_some() {
        return Ok(ScopePredicate {
            sql: " AND 0".into(),
            params: Vec::new(),
        });
    }
    let scope = match scope.reach() {
        RequestedReach::Shared { agent_id } => scope.with_reach(RequestedReach::Own {
            agent_id: agent_id.clone(),
        }),
        _ => scope.clone(),
    };
    read_scope_sql(
        alias,
        &scope,
        &ScopeColumns {
            visibility: Some(None),
            memory: Some(None),
            project: project.then_some("project"),
            session: Some(project.then_some("session_key")),
            source: Some(source.then_some("source_id")),
            ..ScopeColumns::default()
        },
    )
}

fn facet(value: &str) -> Result<TemporalFacet> {
    match value {
        "captured" => Ok(TemporalFacet::Captured),
        "session" => Ok(TemporalFacet::Session),
        "source" => Ok(TemporalFacet::Source),
        "observed" => Ok(TemporalFacet::Observed),
        "occurred" => Ok(TemporalFacet::Occurred),
        "valid" => Ok(TemporalFacet::Valid),
        _ => Err(Error::Invalid("Invalid stored temporal facet".into())),
    }
}

fn read_rows(
    tx: &mut Tx<'_>,
    sql: &str,
    params: &[Value],
    rows: &mut Vec<TemporalRecallRow>,
) -> Result<()> {
    tx.query_each(
        sql,
        crate::Params::Positional(params),
        &mut |columns, row| {
            let value = |key| {
                columns
                    .iter()
                    .position(|column| column == key)
                    .and_then(|index| row.get(index))
            };
            let text = |key| value(key).and_then(Value::as_str);
            let owned = |key| text(key).map(str::to_owned);
            let required =
                |col| owned(col).ok_or_else(|| Error::Invalid(format!("Missing temporal {col}")));
            let nonempty = |key| owned(key).filter(|s| !s.is_empty());
            let number = |key| match value(key) {
                Some(Value::Real(n)) => Some(*n),
                Some(Value::Integer(n)) => Some(*n as f64),
                _ => None,
            };
            let subject_type = required("subject_type")?;
            let subject_id = required("subject_id")?;
            let temporal_facet = facet(&required("facet")?)?;
            let facet_name = temporal_facet.name();
            let start = required("start_at")?;
            let source_path = owned("source_path");
            let mut content = owned("content")
                .unwrap_or_else(|| format!("[Temporal {facet_name}: {subject_type} {subject_id}]"));
            if value("copied").and_then(Value::as_i64) == Some(1) {
                content = if subject_type == "session_summary" {
                    crate::memory_heads::sanitize_transcript(&content, false)?
                } else {
                    crate::memory_heads::normalize_markdown_body(&content)
                };
            }
            if let Some(path) = &source_path {
                content = format!("[Source artifact: {path}]\n{content}");
            }
            rows.push(TemporalRecallRow {
                id: format!("temporal:{subject_type}:{subject_id}:{facet_name}"),
                content,
                content_length: 0,
                truncated: false,
                score: number("rank").unwrap_or(0.1).clamp(0.1, 1.0),
                source: format!("temporal_{facet_name}"),
                source_id: nonempty("source_id"),
                session_id: nonempty("session_id"),
                source_path: source_path.filter(|s| !s.is_empty()),
                r#type: owned("type").unwrap_or_else(|| subject_type.clone()),
                tags: owned("tags"),
                pinned: value("pinned").and_then(Value::as_i64) == Some(1),
                importance: number("importance"),
                who: owned("who"),
                project: owned("project"),
                created_at: owned("created_at").unwrap_or_else(|| start.clone()),
                visibility: value("visibility").map(|_| owned("visibility")),
                scope: value("scope").map(|_| owned("scope")),
                temporal_facet,
                temporal_start_at: start,
                temporal_end_at: owned("end_at"),
                subject_type,
                subject_id,
            });
            Ok(true)
        },
    )
}

pub(super) fn select(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    input: &TemporalRecallPayload,
    intent: &RecallTemporalMeta,
    limit: u32,
    delivered: &HashSet<&str>,
    suppressed: &mut Vec<String>,
) -> Result<Vec<TemporalRecallRow>> {
    let mut rows = Vec::new();
    let start = Value::from(intent.start.as_str());
    let end = Value::from(intent.end.as_str());
    let cap = Value::Integer(i64::from(limit) * 4);
    let filters = &input.filters;
    let project = filters.project.as_deref().filter(|s| !s.is_empty());
    let project_sql = if project.is_some() {
        " AND project = ?"
    } else {
        ""
    };
    let non_memory = !input.has_scope_filter
        && filters.scope.is_none()
        && filters.r#type.is_none()
        && filters.tags.is_none()
        && filters.who.is_none()
        && filters.pinned != Some(true)
        && filters.importance_min.is_none()
        && filters.since.is_none()
        && filters.until.is_none();
    let facets = &intent.facets;
    let captured = facets.contains(&TemporalFacet::Captured);
    let session = non_memory && facets.contains(&TemporalFacet::Session);
    let source = non_memory && facets.contains(&TemporalFacet::Source);
    let artifacts = non_memory && (captured || source);
    let copied = if session || artifacts {
        Some(derived("copied", scope, true, true)?)
    } else {
        None
    };
    if let Some(copied) = copied.as_ref().filter(|_| session) {
        let owner = derived("s", scope, true, false)?;
        let copied_content = format!(
            "COALESCE((SELECT {} FROM session_transcripts copied WHERE copied.agent_id=s.agent_id AND copied.session_key=s.session_key AND {}{}),'')",
            crate::transcript_sql::text("copied"),
            crate::transcript_sql::readable("copied"),
            copied.sql
        );
        let is_copy = "(s.source_type IS 'transcript' AND s.content='')";
        let mut args = copied.params.clone();
        args.extend(owner.params);
        args.extend([end.clone(), start.clone()]);
        args.extend(project.map(Value::from));
        args.push(Value::Integer(i64::from(limit) * 6));
        read_rows(tx, &format!(
            "SELECT s.id AS subject_id, 'session_summary' AS subject_type, 'session' AS facet,
              CASE WHEN {is_copy} THEN {copied_content} ELSE s.content END AS content, {is_copy} AS copied,
              project,session_key AS session_id,COALESCE(harness,'session') AS who, 'session' AS type,
              earliest_at AS start_at,latest_at AS end_at,created_at,0.8 AS importance,1.0 AS rank,'temporal,session' AS tags
             FROM session_summaries s WHERE 1=1{} AND COALESCE(source_type,kind)!='chunk'
              AND earliest_at < ? AND COALESCE(latest_at,earliest_at) >= ?{project_sql} ORDER BY latest_at DESC LIMIT +?", owner.sql), &args, &mut rows)?;
    }
    let memory = memory_search_filter(filters, scope)?;
    if captured {
        let mut args = vec![start.clone(), end.clone()];
        args.extend(memory.params.iter().cloned());
        args.push(cap.clone());
        read_rows(tx, &format!(
            "SELECT {MEMORY}, 'memory' AS subject_type, 'captured' AS facet,
              m.created_at AS start_at,m.created_at AS end_at,0.7 AS rank
             FROM memories m WHERE 1=1{ACTIVE} AND m.created_at >= ? AND m.created_at < ?{} ORDER BY m.created_at DESC LIMIT +?", memory.sql), &args, &mut rows)?;
    }
    if let Some(copied) = copied.as_ref().filter(|_| artifacts) {
        let owner = derived("a", scope, true, true)?;
        let body = crate::transcript_sql::artifact_text("a", &copied.sql);
        let kinds = if input.transcript_evidence {
            ""
        } else {
            " AND source_kind != 'transcript'"
        };
        for (facet, at, end_at, rank, importance) in [
            (
                TemporalFacet::Captured,
                "captured_at",
                "updated_at",
                0.6,
                0.55,
            ),
            (
                TemporalFacet::Source,
                "strftime('%Y-%m-%dT%H:%M:%fZ', source_mtime_ms / 1000, 'unixepoch')",
                "start_at",
                0.8,
                0.6,
            ),
        ] {
            if !facets.contains(&facet) {
                continue;
            }
            let (bounds, upper) = if facet == TemporalFacet::Source {
                let exclusive_end_as_inclusive = format!("{}Y", intent.end.trim_end_matches('Z'));
                (
                    format!("{at} BETWEEN ? AND ?"),
                    Value::from(exclusive_end_as_inclusive),
                )
            } else {
                (format!("{at} >= ? AND {at} < ?"), end.clone())
            };
            let mut args = copied.params.clone();
            args.extend(owner.params.iter().cloned());
            args.extend([start.clone(), upper]);
            args.extend(project.map(Value::from));
            args.push(cap.clone());
            let name = facet.name();
            let end_at = if facet == TemporalFacet::Source {
                at
            } else {
                end_at
            };
            let has_source_at = if facet == TemporalFacet::Source {
                " AND source_mtime_ms IS NOT NULL"
            } else {
                ""
            };
            read_rows(tx, &format!(
                "SELECT CAST(a.rowid AS TEXT) AS subject_id, 'memory_artifact' AS subject_type, '{name}' AS facet,
                  COALESCE({body},'') AS content, (a.source_kind IS 'transcript' AND a.content='') AS copied,
                  project,source_id,source_path, source_kind AS type, COALESCE(harness,'source') AS who,
                  {at} AS start_at,{at} AS created_at,{end_at} AS end_at,{rank} AS rank,{importance} AS importance,'temporal,source' AS tags
                 FROM memory_artifacts a WHERE 1=1{} AND COALESCE(is_deleted,0)=0{kinds}{has_source_at}
                  AND {bounds}{project_sql} ORDER BY start_at DESC LIMIT +?", owner.sql), &args, &mut rows)?;
        }
    }
    let edge = derived("te", scope, false, false)?;
    let placeholders = vec!["?"; facets.len()].join(", ");
    let (nonmemory_edges, edge_limit) = if non_memory && project.is_none() {
        (" OR te.subject_type != 'memory'", "+?")
    } else {
        ("", "?")
    };
    let mut args: Vec<_> = facets
        .iter()
        .map(|facet| Value::from(facet.name()))
        .collect();
    args.extend(edge.params);
    args.extend([end, start]);
    args.extend(memory.params);
    args.push(cap);
    read_rows(tx, &format!(
        "SELECT te.subject_type,te.subject_id,te.facet,te.start_at,te.end_at,te.confidence AS rank,
          m.content,m.source_id,m.type,m.tags,m.pinned,COALESCE(m.importance,0.65) AS importance,COALESCE(m.who,'temporal') AS who,m.project,m.created_at,m.visibility,m.scope
         FROM temporal_edges te LEFT JOIN memories m ON te.subject_type='memory' AND m.id=te.subject_id {ACTIVE}
         WHERE te.facet IN ({placeholders}){} AND te.start_at < ? AND COALESCE(te.end_at,te.start_at) >= ?
          AND ((te.subject_type='memory' AND m.id IS NOT NULL{}){nonmemory_edges}) ORDER BY te.start_at DESC LIMIT {edge_limit}", edge.sql, memory.sql), &args, &mut rows)?;

    if intent.mode == TemporalIntentMode::Filter && !intent.content_query.is_empty() {
        rows.retain(|row| {
            row.subject_type == "memory" || {
                let lower = row.content.to_lowercase();
                intent
                    .content_query
                    .split(date::space)
                    .filter(|s| !s.is_empty())
                    .all(|term| lower.contains(term))
            }
        });
    }
    rows.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| b.temporal_start_at.cmp(&a.temporal_start_at))
            .then_with(|| a.subject_type.cmp(&b.subject_type))
    });
    let mut seen = HashSet::new();
    let mut selected = Vec::new();
    let mut fresh = 0;
    for row in rows {
        if !seen.insert(row.id.clone()) {
            continue;
        }
        if delivered.contains(row.id.as_str()) {
            suppressed.push(row.id.clone());
        } else {
            fresh += 1;
        }
        selected.push(row);
        if fresh == limit {
            break;
        }
    }
    Ok(selected)
}

pub(super) fn finish(mut row: TemporalRecallRow) -> Result<TemporalRecallRow> {
    let clean = redact_credentials(&row.content)?;
    let compact = clean
        .split(date::space)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    row.content_length = compact.encode_utf16().count();
    row.truncated = row.content_length > 900;
    if row.truncated {
        let units: Vec<_> = compact.encode_utf16().take(888).collect();
        row.content = format!(
            "{} [truncated]",
            String::from_utf16_lossy(&units).trim_matches(date::space)
        );
    } else {
        row.content = compact;
    }
    Ok(row)
}
