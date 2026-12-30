use super::{TRANSCRIPT_PROJECTION, agent_only, canonical_artifact_session, set_progress};
use crate::domain_authority::Permit;
use crate::domain_types::{
    PurgeArtifact, PurgeArtifactKind, PurgePhase, PurgeProgress, PurgeStatus,
};
use crate::executor::Tx;
use crate::{Error, Params, Result, Value};
use std::collections::BTreeSet;

const TRANSCRIPT_BATCH: &str = "purge-transcripts/v1:";
pub(super) const TRANSCRIPT_READY: &str = "purge-transcripts/v1:ready";
pub(super) const TRANSCRIPT_ROWS: u32 = 256;

pub(super) fn transcript_batch_limit(cursor: Option<&str>) -> Option<u32> {
    cursor?
        .strip_prefix(TRANSCRIPT_BATCH)?
        .parse()
        .ok()
        .filter(|limit| (1..=TRANSCRIPT_ROWS).contains(limit))
}

pub(super) fn purge_transcript_batch(
    tx: &mut Tx<'_>,
    permit: &Permit,
    status: PurgeStatus,
    limit: u32,
    acknowledged: Option<&[String]>,
) -> Result<PurgeProgress> {
    let agent = agent_only(permit)?;
    let args = [agent.into(), i64::from(limit).into()];
    let transcripts = tx.query(
        "SELECT session_key, COALESCE(harness,'unknown') AS harness FROM session_transcripts
         WHERE agent_id=?1 ORDER BY session_key LIMIT ?2",
        Params::Positional(&args),
    )?;
    let projections = if transcripts.is_empty() {
        let key = canonical_artifact_session();
        Some(tx.query(
            &format!("SELECT rowid, COALESCE(harness,'unknown') AS harness, source_path, {key} AS session_key
                FROM memory_artifacts WHERE agent_id=?1 AND {TRANSCRIPT_PROJECTION}
                ORDER BY source_kind,rowid LIMIT ?2"),
            Params::Positional(&args),
        )?)
    } else {
        None
    };
    let page = projections.as_ref().unwrap_or(&transcripts);
    if page.is_empty() {
        if acknowledged.is_some() {
            return Err(Error::AuthorityChanged);
        }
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
    let generation = i64::try_from(status.generation).map_err(|_| Error::AuthorityChanged)?;
    let harnesses = (0..page.len())
        .map(|i| {
            page.value(i, "harness")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)
        })
        .collect::<Result<BTreeSet<_>>>()?;
    let mut canonical = Vec::new();
    let mut plan = Vec::new();
    for harness in harnesses {
        let key = format!("canonical:{harness}");
        if tx.query(
            "SELECT 1 FROM agent_purge_artifacts WHERE job_id=?1 AND generation=?2 AND artifact_key=?3 AND removed_at IS NOT NULL",
            Params::Positional(&[status.job_id.as_str().into(), generation.into(), key.as_str().into()]),
        )?.is_empty() {
            canonical.push((key.clone(), harness));
            plan.push(PurgeArtifact { key, kind: PurgeArtifactKind::Transcript, path: harness.to_owned() });
        }
    }
    let mut rowids = Vec::new();
    if let Some(rows) = &projections {
        for index in 0..rows.len() {
            let rowid = rows
                .value(index, "rowid")
                .and_then(Value::as_i64)
                .ok_or(Error::AuthorityChanged)?;
            let path = rows
                .value(index, "source_path")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)?;
            let session = rows
                .value(index, "session_key")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)?;
            rowids.push(rowid);
            plan.push(PurgeArtifact {
                key: format!("projection:{rowid}"),
                kind: PurgeArtifactKind::Transcript,
                path: serde_json::json!([path, session]).to_string(),
            });
        }
    }
    if let Some(keys) = acknowledged {
        if keys.len() != plan.len() || keys.iter().zip(&plan).any(|(key, file)| key != &file.key) {
            return Err(Error::AuthorityChanged);
        }
        for (key, harness) in canonical {
            tx.execute(
                "INSERT INTO agent_purge_artifacts (job_id,generation,artifact_key,kind,path,removed_at)
                 VALUES (?1,?2,?3,'transcript',?4,?5)",
                Params::Positional(&[status.job_id.as_str().into(), generation.into(), key.into(), harness.into(), permit.now().into()]),
            )?;
        }
    } else if !plan.is_empty() {
        let mut progress = set_progress(
            tx,
            permit,
            status,
            "transcripts",
            PurgePhase::Transcripts,
            Some(format!("{TRANSCRIPT_BATCH}{limit}")),
            None,
        )?;
        progress.artifacts = plan;
        return Ok(progress);
    }

    if projections.is_some() {
        tx.execute(
            "DELETE FROM memory_artifacts WHERE agent_id=?1 AND rowid IN (SELECT value FROM json_each(?2))",
            Params::Positional(&[agent.into(), serde_json::json!(rowids).to_string().into()]),
        )?;
    } else {
        tx.execute(
            "DELETE FROM session_transcripts WHERE agent_id=?1 AND session_key IN
                (SELECT session_key FROM session_transcripts WHERE agent_id=?1 ORDER BY session_key LIMIT ?2)",
            Params::Positional(&args),
        )?;
    }
    set_progress(
        tx,
        permit,
        status,
        "transcripts",
        PurgePhase::Transcripts,
        Some(TRANSCRIPT_READY.into()),
        None,
    )
}
