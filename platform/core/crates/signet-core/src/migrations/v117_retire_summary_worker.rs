use super::{add_column, columns, has_column, has_table};
use crate::error::Result;
use crate::storage::{Connection, Params, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

#[derive(Clone)]
struct Job(HashMap<String, Value>);
impl Job {
    fn text(&self, name: &str) -> Option<&str> {
        self.0.get(name).and_then(Value::as_str)
    }
    fn timestamp(&self) -> &str {
        ["completed_at", "ended_at", "captured_at", "created_at"]
            .iter()
            .find_map(|name| self.text(name))
            .unwrap_or("1970-01-01T00:00:00.000Z")
    }
    fn boundary(&self) -> bool {
        self.text("trigger") == Some("session_end")
            || self.text("boundary_reason").is_some_and(|reason| {
                [
                    "session_closed",
                    "session_clear",
                    "stale_session",
                    "ttl_expired",
                ]
                .contains(&reason)
            })
    }
}
struct Candidate {
    key: String,
    job: Job,
    content: String,
    created_at: String,
    completed_at: Option<String>,
}
fn nonblank(value: &str) -> bool {
    !value.trim_matches(|c| matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')).is_empty()
}
fn hash(content: &str) -> String {
    format!("{:x}", Sha256::digest(content.as_bytes()))
}
fn merge(current: &str, next: &str) -> String {
    if current.is_empty() {
        next.into()
    } else if next.is_empty() || current.contains(next) {
        current.into()
    } else if next.contains(current) {
        next.into()
    } else {
        format!("{current}\n{next}")
    }
}
fn timestamp_millis(value: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(value)
        .or_else(|_| chrono::DateTime::parse_from_rfc2822(value))
        .map(|v| v.timestamp_millis())
        .ok()
        .or_else(|| {
            chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f")
                .ok()
                .map(|v| v.and_utc().timestamp_millis())
        })
        .or_else(|| {
            chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d")
                .ok()
                .and_then(|v| v.and_hms_opt(0, 0, 0))
                .map(|v| v.and_utc().timestamp_millis())
        })
}
fn later(current: Option<String>, candidate: Option<String>) -> Option<String> {
    match (current, candidate) {
        (None, v) | (v, None) => v,
        (Some(a), Some(b)) => {
            let newer = match (timestamp_millis(&a), timestamp_millis(&b)) {
                (Some(a), Some(b)) => b > a,
                _ => b > a,
            };
            Some(if newer { b } else { a })
        }
    }
}
fn backfill_hashes(conn: &mut dyn Connection) -> Result<()> {
    if !has_column(conn, "session_transcripts", "content_hash")?
        || !has_column(conn, "session_transcripts", "content")?
    {
        return Ok(());
    }
    let rows = conn.query(
        "SELECT session_key, agent_id, content FROM session_transcripts WHERE content_hash IS NULL",
        Params::None,
    )?;
    for i in 0..rows.len() {
        if let (Some(key), Some(content)) = (
            rows.value(i, "session_key").and_then(Value::as_str),
            rows.value(i, "content").and_then(Value::as_str),
        ) {
            conn.execute("UPDATE session_transcripts SET content_hash = ? WHERE agent_id = ? AND session_key = ? AND content_hash IS NULL", Params::Positional(&[hash(content).into(), rows.value(i,"agent_id").and_then(Value::as_str).unwrap_or("default").into(), key.into()]))?;
        }
    }
    Ok(())
}
fn backfill_jobs(conn: &mut dyn Connection) -> Result<()> {
    let present = columns(conn, "summary_jobs")?;
    if !present.contains("transcript") {
        return Ok(());
    }
    let names = [
        "id",
        "session_key",
        "transcript",
        "harness",
        "project",
        "agent_id",
        "trigger",
        "boundary_reason",
        "captured_at",
        "ended_at",
        "completed_at",
        "created_at",
    ];
    let select = names
        .iter()
        .map(|name| {
            if present.contains(*name) {
                format!("\"{name}\" AS \"{name}\"")
            } else {
                format!("NULL AS \"{name}\"")
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    let rows = conn.query(&format!("SELECT {select} FROM summary_jobs"), Params::None)?;
    let mut candidates: Vec<Candidate> = Vec::new();
    let mut indices: HashMap<(String, String), usize> = HashMap::new();
    for row in rows.rows {
        let mut job = Job(rows.columns.iter().cloned().zip(row).collect());
        let Some(content) = job
            .text("transcript")
            .filter(|v| nonblank(v))
            .map(str::to_owned)
        else {
            continue;
        };
        let agent = job
            .text("agent_id")
            .filter(|v| !v.is_empty())
            .unwrap_or("default")
            .to_owned();
        let key = job
            .text("session_key")
            .filter(|v| nonblank(v))
            .map(str::to_owned)
            .unwrap_or_else(|| {
                format!(
                    "legacy-summary-job:{}",
                    job.text("id")
                        .map(str::to_owned)
                        .unwrap_or_else(|| hash(&format!("{}\0{content}", job.timestamp())))
                )
            });
        let timestamp = job.timestamp().to_owned();
        let completed_at = job.boundary().then(|| timestamp.clone());
        let created_at = ["captured_at", "created_at", "ended_at"]
            .iter()
            .find_map(|n| job.text(n))
            .unwrap_or(&timestamp)
            .to_owned();
        job.0.insert("agent_id".into(), agent.clone().into());
        if let Some(index) = indices.get(&(agent.clone(), key.clone())) {
            let current = &mut candidates[*index];
            let current_time = current.job.timestamp();
            let prefer = timestamp.as_str() > current_time
                || (timestamp == current_time
                    && content.encode_utf16().count() > current.content.encode_utf16().count());
            if prefer {
                current.job = job;
            }
            current.content = merge(&current.content, &content);
            current.created_at = current.created_at.clone().min(created_at);
            current.completed_at = later(current.completed_at.take(), completed_at);
        } else {
            indices.insert((agent, key.clone()), candidates.len());
            candidates.push(Candidate {
                key,
                job,
                content,
                created_at,
                completed_at,
            });
        }
    }
    let present = columns(conn, "session_transcripts")?;
    let mut insert_columns = vec![
        "session_key",
        "content",
        "harness",
        "project",
        "agent_id",
        "created_at",
    ];
    for name in ["updated_at", "completed_at", "content_hash"] {
        if present.contains(name) {
            insert_columns.push(name);
        }
    }
    let sql = format!(
        "INSERT OR IGNORE INTO session_transcripts ({}) VALUES ({})",
        insert_columns.join(", "),
        vec!["?"; insert_columns.len()].join(", ")
    );
    for candidate in candidates {
        let agent = candidate.job.text("agent_id").unwrap_or("default");
        let existing = conn.query("SELECT content, completed_at FROM session_transcripts WHERE agent_id = ? AND session_key = ?",Params::Positional(&[agent.into(),candidate.key.clone().into()]))?;
        if !existing.is_empty() {
            let previous = existing
                .first("content")
                .and_then(Value::as_str)
                .unwrap_or("");
            let content = merge(previous, &candidate.content);
            let mut assignments = vec!["content = ?"];
            let mut values = vec![content.clone().into()];
            if present.contains("updated_at") && content != previous {
                assignments.push("updated_at = ?");
                values.push(candidate.created_at.into());
            }
            if present.contains("completed_at")
                && existing
                    .first("completed_at")
                    .and_then(Value::as_str)
                    .is_none_or(str::is_empty)
                && let Some(completed) = candidate.completed_at.filter(|s| !s.is_empty())
            {
                assignments.push("completed_at = ?");
                values.push(completed.into());
            }
            if present.contains("content_hash") {
                assignments.push("content_hash = ?");
                values.push(hash(&content).into());
            }
            values.extend([agent.into(), candidate.key.into()]);
            conn.execute(
                &format!(
                    "UPDATE session_transcripts SET {} WHERE agent_id = ? AND session_key = ?",
                    assignments.join(", ")
                ),
                Params::Positional(&values),
            )?;
        } else {
            let mut values = vec![
                candidate.key.into(),
                candidate.content.clone().into(),
                candidate.job.text("harness").into(),
                candidate.job.text("project").into(),
                agent.into(),
                candidate.created_at.clone().into(),
            ];
            if present.contains("updated_at") {
                values.push(candidate.created_at.into());
            }
            if present.contains("completed_at") {
                values.push(candidate.completed_at.into());
            }
            if present.contains("content_hash") {
                values.push(hash(&candidate.content).into());
            }
            conn.execute(&sql, Params::Positional(&values))?;
        }
    }
    Ok(())
}
pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if !has_table(conn, "session_transcripts")? {
        return Ok(());
    }
    add_column(conn, "session_transcripts", "completed_at", "TEXT")?;
    add_column(conn, "session_transcripts", "content_hash", "TEXT")?;
    backfill_hashes(conn)?;
    if has_table(conn, "transcript_capture_jobs")?
        && has_column(conn, "transcript_capture_jobs", "summary_status")?
    {
        conn.execute_batch("UPDATE transcript_capture_jobs SET summary_status = 'not_requested' WHERE summary_status IN ('pending', 'failed', 'skipped')")?;
    }
    if has_table(conn, "summary_jobs")? {
        backfill_jobs(conn)?;
        backfill_hashes(conn)?;
        let present = columns(conn, "summary_jobs")?;
        let timestamp_parts = ["completed_at", "ended_at", "captured_at", "created_at"]
            .iter()
            .filter(|n| present.contains(**n))
            .map(|n| format!("sj.{n}"))
            .collect::<Vec<_>>();
        let timestamp_value = if timestamp_parts.len() == 1 {
            timestamp_parts[0].clone()
        } else {
            format!("COALESCE({})", timestamp_parts.join(", "))
        };
        let completion_timestamp = format!("MAX({timestamp_value})");
        let mut boundaries = Vec::new();
        if present.contains("trigger") {
            boundaries.push("sj.trigger = 'session_end'");
        }
        if present.contains("boundary_reason") {
            boundaries.push("sj.boundary_reason IN ('session_closed', 'session_clear', 'stale_session', 'ttl_expired')");
        }
        let boundary_predicate = if boundaries.is_empty() {
            "1=1".into()
        } else {
            format!("({})", boundaries.join(" OR "))
        };
        let agent_predicate = if present.contains("agent_id") {
            "sj.agent_id = session_transcripts.agent_id"
        } else {
            "session_transcripts.agent_id = 'default'"
        };
        conn.execute_batch(&format!("UPDATE session_transcripts SET completed_at = COALESCE(completed_at, (SELECT {completion_timestamp} FROM summary_jobs AS sj WHERE {agent_predicate} AND sj.session_key = session_transcripts.session_key AND {boundary_predicate})) WHERE completed_at IS NULL;"))?;
        conn.execute_batch("DELETE FROM summary_jobs")?;
    }
    let mut index_columns = vec!["agent_id", "completed_at"];
    if has_column(conn, "session_transcripts", "updated_at")? {
        index_columns.push("updated_at");
    }
    conn.execute_batch(&format!("CREATE INDEX IF NOT EXISTS idx_st_agent_completed ON session_transcripts({}); CREATE INDEX IF NOT EXISTS idx_st_agent_hash ON session_transcripts(agent_id, content_hash);",index_columns.join(", ")))?;
    Ok(())
}
