use super::{
    MAX_TURN_ROWS, PURGE_TURN, TRANSCRIPT_PROJECTION, agent_only, canonical_artifact_session,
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
use std::collections::BTreeSet;

pub(super) const TRANSCRIPT_CURSOR: &str = "purge-transcripts/v2:";
pub(super) const TRANSCRIPT_ROWS: u32 = 512;
const TRANSCRIPT_BYTES: i64 = 512 * 1024;

#[derive(Deserialize, Serialize)]
enum Position {
    Transcripts(Option<String>),
    Projections(Option<String>),
    Captures,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
struct Pending {
    rows: usize,
    limit: u32,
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
            let session = canonical_artifact_session();
            let bound = if after.is_some() { "source_path>?3" } else { "?3 IS NULL" };
            tx.query(&format!("SELECT rowid AS id, source_path AS position, {session} AS session_key,
                CASE WHEN {TRANSCRIPT_PROJECTION} THEN COALESCE(harness,'unknown') END AS harness,
                CASE WHEN {TRANSCRIPT_PROJECTION} THEN source_path END AS path, octet_length(content) AS bytes
                FROM memory_artifacts WHERE agent_id=?1 AND {bound} ORDER BY source_path LIMIT ?2"),
                Params::Positional(&[agent.into(), n.into(), after.as_deref().into()]))
        }
        Position::Captures => tx.query(
            "SELECT j.rowid AS id, j.id AS position, j.harness, j.audit_path AS path, COALESCE(NULLIF(trim(j.session_key),''),trim(j.session_id)) AS session_key, octet_length(j.transcript) AS bytes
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
    canonical: Vec<String>,
    files: Vec<PurgeArtifact>,
}

fn plan_page(
    tx: &mut Tx<'_>,
    job: &str,
    generation: i64,
    table: &str,
    page: &Rows,
) -> Result<Plan> {
    let harnesses = (0..page.len())
        .filter_map(|i| page.value(i, "harness").and_then(Value::as_str))
        .collect::<BTreeSet<_>>();
    let known = tx.query(
        "SELECT path FROM agent_purge_artifacts WHERE job_id=?1 AND generation=?2 AND removed_at IS NOT NULL AND kind='transcript'
         AND artifact_key IN (SELECT 'canonical:' || value FROM json_each(?3))",
        Params::Positional(&[job.into(), generation.into(), serde_json::json!(harnesses).to_string().into()]),
    )?;
    let done = (0..known.len())
        .filter_map(|i| known.value(i, "path").and_then(Value::as_str))
        .collect::<BTreeSet<_>>();
    let canonical: Vec<_> = harnesses
        .difference(&done)
        .map(|harness| (*harness).to_owned())
        .collect();
    let mut files: Vec<_> = canonical
        .iter()
        .map(|harness| PurgeArtifact {
            key: format!("canonical:{harness}"),
            kind: PurgeArtifactKind::Transcript,
            path: harness.clone(),
        })
        .collect();
    let mut ids = Vec::with_capacity(page.len());
    for i in 0..page.len() {
        if page.value(i, "harness") == Some(&Value::Null) {
            continue;
        }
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
            let session = page
                .value(i, "session_key")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)?;
            let position = page
                .value(i, "position")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)?;
            files.push(PurgeArtifact {
                key: format!(
                    "projection:{table}:{:x}",
                    Sha256::digest(position.as_bytes())
                ),
                kind: PurgeArtifactKind::Transcript,
                path: serde_json::json!([
                    path,
                    session.strip_prefix("session:").unwrap_or(session)
                ])
                .to_string(),
            });
        }
    }
    Ok(Plan {
        ids,
        canonical,
        files,
    })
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
    let limit = cursor.pending.map_or(limit, |pending| pending.limit);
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
        let mut page = select_page(tx, agent, limit.min(TRANSCRIPT_ROWS), &cursor.position)?;
        if let Some(pending) = cursor.pending {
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
        let plan = plan_page(tx, &status.job_id, generation, table, &page)?;
        match acknowledged.take() {
            Some(keys) => {
                if !keys.iter().eq(plan.files.iter().map(|file| &file.key)) {
                    return Err(Error::AuthorityChanged);
                }
                if !plan.canonical.is_empty() {
                    tx.execute(
                        "INSERT INTO agent_purge_artifacts (job_id,generation,artifact_key,kind,path,removed_at)
                         SELECT ?1,?2,'canonical:' || value,'transcript',value,?4 FROM json_each(?3)",
                        Params::Positional(&[status.job_id.as_str().into(),generation.into(),serde_json::json!(plan.canonical).to_string().into(),permit.now().into()]),
                    )?;
                }
            }
            None if !plan.files.is_empty() => {
                cursor.pending = Some(Pending {
                    rows: page.len(),
                    limit,
                });
                let mut response = progress_cursor(tx, permit, status, &cursor)?;
                response.artifacts = plan.files;
                return Ok(response);
            }
            None if !turn.has_work() => return progress_cursor(tx, permit, status, &cursor),
            None => (),
        }
        let deleted = tx.execute(
            &format!("DELETE FROM {table} NOT INDEXED WHERE rowid IN (SELECT value FROM json_each(?2)) AND agent_id=?1"),
            Params::Positional(&[agent.into(),serde_json::json!(plan.ids).to_string().into()]),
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
