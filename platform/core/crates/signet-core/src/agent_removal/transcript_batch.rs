use super::{
    ARTIFACT_SESSION_KEY, MAX_TURN_ROWS, PURGE_TURN, TRANSCRIPT_PROJECTION, agent_only,
    set_progress,
};
use crate::domain_authority::Permit;
use crate::domain_types::{
    PurgeArtifact, PurgeArtifactKind, PurgePhase, PurgeProgress, PurgeStatus,
};
use crate::executor::{RepairTurn, Tx};
use crate::{Error, Params, Result, Rows, Value};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

pub(super) const TRANSCRIPT_CURSOR: &str = "purge-transcripts/v2:";
pub(super) const TRANSCRIPT_ROWS: u32 = 512;
const PROJECTION_ROWS: u32 = 640;
const TRANSCRIPT_BYTES: i64 = 512 * 1024;
const TURN_ROWS: i64 = 100;

#[derive(Deserialize, Serialize)]
enum Position {
    Transcripts(Option<String>),
    Projections(Option<String>),
    Captures,
}

#[derive(Deserialize, Serialize)]
struct Pending {
    rows: usize,
    limit: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    after_file: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Cursor {
    position: Position,
    pending: Option<Pending>,
}

fn select_page(tx: &mut Tx<'_>, agent: &str, limit: u32, position: &Position) -> Result<Rows> {
    let n = i64::from(limit);
    let mut page = match position {
        Position::Transcripts(after) => {
            let bound = if after.is_some() { "session_key>?3" } else { "?3 IS NULL" };
            tx.query(&format!("SELECT rowid AS id, session_key, session_key AS position, COALESCE(harness,'unknown') AS harness, NULL AS path, octet_length(content) AS bytes
                FROM session_transcripts WHERE agent_id=?1 AND {bound} ORDER BY session_key LIMIT ?2"),
                Params::Positional(&[agent.into(), n.into(), after.as_deref().into()]))
        }
        Position::Projections(after) => {
            let bound = if after.is_some() { "source_path>?3" } else { "?3 IS NULL" };
            tx.query(&format!("SELECT rowid AS id, source_path AS position, {ARTIFACT_SESSION_KEY} AS session_key,
                CASE WHEN {TRANSCRIPT_PROJECTION} THEN COALESCE(harness,'unknown') END AS harness,
                CASE WHEN {TRANSCRIPT_PROJECTION} THEN source_path END AS path, octet_length(content) AS bytes
                FROM memory_artifacts WHERE agent_id=?1 AND {bound} ORDER BY source_path LIMIT ?2"),
                Params::Positional(&[agent.into(), n.into(), after.as_deref().into()]))
        }
        Position::Captures => tx.query(
            "SELECT j.rowid AS id, j.id AS position, j.harness, j.audit_path AS path, COALESCE(j.session_key,j.session_id) AS session_key, octet_length(j.transcript) AS bytes
             FROM transcript_capture_jobs j WHERE j.agent_id=?1 ORDER BY j.session_key,j.created_at,j.rowid LIMIT ?2",
            Params::Positional(&[agent.into(), n.into()]),
        ),
    }?;
    let mut bytes = 0;
    let fits = (0..page.len())
        .take_while(|&index| {
            bytes += page
                .value(index, "bytes")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            index == 0 || bytes <= TRANSCRIPT_BYTES
        })
        .count();
    page.rows.truncate(fits);
    Ok(page)
}

fn progress_cursor(
    tx: &mut Tx<'_>,
    permit: &Permit,
    status: PurgeStatus,
    cursor: &Cursor,
) -> Result<PurgeProgress> {
    let encoded = serde_json::to_string(cursor).map_err(|_| Error::AuthorityChanged)?;
    set_progress(
        tx,
        permit,
        status,
        "transcripts",
        PurgePhase::Transcripts,
        Some(format!("{TRANSCRIPT_CURSOR}{encoded}")),
        None,
    )
}

struct Plan {
    ids: Vec<i64>,
    files: Vec<PurgeArtifact>,
}

fn shared_log(key: &str) -> bool {
    key.starts_with("canonical:") || key.starts_with("shared-log:")
}

fn plan_page(
    tx: &mut Tx<'_>,
    job: &str,
    generation: i64,
    table: &str,
    page: &Rows,
) -> Result<Plan> {
    let mut files = BTreeMap::new();
    let mut ids = Vec::with_capacity(page.len());
    for i in 0..page.len() {
        let Some(harness) = page.value(i, "harness").and_then(Value::as_str) else {
            continue;
        };
        let key = format!("canonical:{harness}");
        files.entry(key.clone()).or_insert_with(|| PurgeArtifact {
            key,
            kind: PurgeArtifactKind::Transcript,
            path: harness.into(),
        });
        let id = page
            .value(i, "id")
            .and_then(Value::as_i64)
            .ok_or(Error::AuthorityChanged)?;
        ids.push(id);
        if let Some(path) = page
            .value(i, "path")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            let physical = path.split_once('#').map_or(path, |(physical, _)| physical);
            if physical.rsplit(['/', '\\']).next() == Some("transcript.jsonl") {
                let key = format!("shared-log:{:x}", Sha256::digest(physical.as_bytes()));
                files.entry(key.clone()).or_insert_with(|| PurgeArtifact {
                    key,
                    kind: PurgeArtifactKind::Transcript,
                    path: serde_json::json!([physical, harness]).to_string(),
                });
                continue;
            }
            let session = page
                .value(i, "session_key")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)?;
            let position = page
                .value(i, "position")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)?;
            let key = format!(
                "projection:{table}:{:x}",
                Sha256::digest(position.as_bytes())
            );
            files.insert(
                key.clone(),
                PurgeArtifact {
                    key,
                    kind: PurgeArtifactKind::Transcript,
                    path: serde_json::json!([path, session]).to_string(),
                },
            );
        }
    }
    if !files.is_empty() {
        let keys = serde_json::json!(
            files
                .keys()
                .filter(|key| shared_log(key))
                .collect::<Vec<_>>()
        )
        .to_string();
        let known = tx.query(
            "SELECT artifact_key FROM agent_purge_artifacts WHERE job_id=?1 AND generation=?2 AND removed_at IS NOT NULL AND kind='transcript'
             AND artifact_key IN (SELECT value FROM json_each(?3))",
            Params::Positional(&[job.into(), generation.into(), keys.into()]),
        )?;
        for i in 0..known.len() {
            if let Some(key) = known.value(i, "artifact_key").and_then(Value::as_str) {
                files.remove(key);
            }
        }
    }
    Ok(Plan {
        ids,
        files: files.into_values().collect(),
    })
}

fn drain_turns(tx: &mut Tx<'_>, heads: &Value, turn: &mut RepairTurn) -> Result<bool> {
    tx.execute(
        "UPDATE session_transcripts SET turn_storage=2,turn_revision=turn_revision+1,turn_staging=NULL,turn_count=0,content_bytes=0
         WHERE rowid IN (SELECT value FROM json_each(?1)) AND (turn_storage=1 OR (turn_storage=2 AND turn_staging IS NOT NULL))",
        Params::Positional(std::slice::from_ref(heads)),
    )?;
    tx.fts_synchronize_writes()?;
    loop {
        let removed = tx.execute(
            "DELETE FROM session_transcript_turns WHERE id IN (
               SELECT p.id FROM json_each(?1) wanted CROSS JOIN session_transcripts h ON h.rowid=wanted.value
               CROSS JOIN session_transcript_turns p ON p.agent_id=h.agent_id AND p.session_key=h.session_key LIMIT ?2)",
            Params::Positional(&[heads.clone(), TURN_ROWS.into()]),
        )?;
        if removed.changes == 0 {
            return Ok(true);
        }
        tx.fts_synchronize_writes()?;
        turn.spend(TURN_ROWS);
        if !turn.has_work() {
            return Ok(false);
        }
    }
}

pub(super) fn purge_transcript_batch(
    tx: &mut Tx<'_>,
    permit: &Permit,
    status: PurgeStatus,
    limit: u32,
    mut acknowledged: Option<&[String]>,
) -> Result<PurgeProgress> {
    let agent = agent_only(permit)?;
    let mut cursor = match status
        .cursor
        .as_deref()
        .and_then(|value| value.strip_prefix(TRANSCRIPT_CURSOR))
    {
        Some(value) => {
            serde_json::from_str::<Cursor>(value).map_err(|_| Error::AuthorityChanged)?
        }
        None => Cursor {
            position: Position::Transcripts(None),
            pending: None,
        },
    };
    if acknowledged.is_some() && cursor.pending.is_none() {
        return Err(Error::AuthorityChanged);
    }
    let limit = cursor
        .pending
        .as_ref()
        .map_or(limit, |pending| pending.limit);
    let generation = i64::try_from(status.generation).map_err(|_| Error::AuthorityChanged)?;
    let mut turn = RepairTurn::new(tx, i64::from(limit), PURGE_TURN)?;
    if status.cursor.is_none()
        && !tx.fts_drain_agent_pending(
            agent,
            &mut RepairTurn::new(tx, i64::from(MAX_TURN_ROWS), PURGE_TURN)?,
        )?
    {
        return set_progress(
            tx,
            permit,
            status,
            "transcripts",
            PurgePhase::Transcripts,
            None,
            None,
        );
    }
    loop {
        let row_limit = match cursor.position {
            Position::Projections(_) => PROJECTION_ROWS,
            Position::Transcripts(_) | Position::Captures => TRANSCRIPT_ROWS,
        };
        let mut page = select_page(tx, agent, limit.min(row_limit), &cursor.position)?;
        if let Some(pending) = &cursor.pending {
            page.rows.truncate(pending.rows);
        }
        if page.is_empty() {
            if cursor.pending.is_some() {
                return Err(Error::AuthorityChanged);
            }
            cursor.position = match cursor.position {
                Position::Transcripts(_) => Position::Projections(None),
                Position::Projections(_) => Position::Captures,
                Position::Captures => {
                    return set_progress(
                        tx,
                        permit,
                        status,
                        "authored_evidence",
                        PurgePhase::AuthoredEvidence,
                        None,
                        None,
                    );
                }
            };
            continue;
        }
        let table = match cursor.position {
            Position::Transcripts(_) => "session_transcripts",
            Position::Projections(_) => "memory_artifacts",
            Position::Captures => "transcript_capture_jobs",
        };
        let mut plan = plan_page(tx, &status.job_id, generation, table, &page)?;
        if let Some(after) = cursor
            .pending
            .as_ref()
            .and_then(|pending| pending.after_file.as_ref())
        {
            plan.files.retain(|file| &file.key > after);
        }
        match acknowledged.take() {
            Some(keys) => {
                let Some(last) = keys.last() else {
                    return Err(Error::AuthorityChanged);
                };
                if !keys
                    .iter()
                    .eq(plan.files.iter().take(keys.len()).map(|file| &file.key))
                {
                    return Err(Error::AuthorityChanged);
                }
                let shared: Vec<_> = plan
                    .files
                    .iter()
                    .take(keys.len())
                    .filter(|file| shared_log(&file.key))
                    .map(|file| [&file.key, &file.path])
                    .collect();
                if !shared.is_empty() {
                    tx.execute(
                        "INSERT INTO agent_purge_artifacts (job_id,generation,artifact_key,kind,path,removed_at)
                         SELECT ?1,?2,json_extract(value,'$[0]'),'transcript',json_extract(value,'$[1]'),?4 FROM json_each(?3)",
                        Params::Positional(&[status.job_id.as_str().into(),generation.into(),serde_json::json!(shared).to_string().into(),permit.now().into()]),
                    )?;
                }
                if keys.len() < plan.files.len() {
                    let pending = cursor.pending.as_mut().ok_or(Error::AuthorityChanged)?;
                    pending.after_file = Some(last.clone());
                    let mut response = progress_cursor(tx, permit, status, &cursor)?;
                    response.artifacts = plan.files.split_off(keys.len());
                    return Ok(response);
                }
                cursor
                    .pending
                    .as_mut()
                    .ok_or(Error::AuthorityChanged)?
                    .after_file = Some(last.clone());
            }
            None if !plan.files.is_empty() => {
                cursor.pending.get_or_insert(Pending {
                    rows: page.len(),
                    limit,
                    after_file: None,
                });
                let mut response = progress_cursor(tx, permit, status, &cursor)?;
                response.artifacts = plan.files;
                return Ok(response);
            }
            None if !turn.has_work() => return progress_cursor(tx, permit, status, &cursor),
            None => (),
        }
        let ids: Value = serde_json::json!(plan.ids).to_string().into();
        if matches!(cursor.position, Position::Transcripts(_)) && !drain_turns(tx, &ids, &mut turn)?
        {
            return progress_cursor(tx, permit, status, &cursor);
        }
        let deleted = tx.execute(
            &format!("DELETE FROM {table} NOT INDEXED WHERE rowid IN (SELECT value FROM json_each(?2)) AND agent_id=?1"),
            Params::Positional(&[agent.into(), ids]),
        )?.changes;
        if deleted != plan.ids.len() as u64 {
            return Err(Error::AuthorityChanged);
        }
        tx.fts_forget_agent_writes(agent)?;
        turn.spend(page.len() as i64);
        match &mut cursor.position {
            Position::Transcripts(after) | Position::Projections(after) => {
                *after = page
                    .value(page.len() - 1, "position")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            }
            Position::Captures => (),
        }
        cursor.pending = None;
    }
}
