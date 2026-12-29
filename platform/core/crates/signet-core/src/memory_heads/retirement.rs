use serde::Deserialize;
use serde_json::{Value as Json, json};

use crate::executor::Tx;
use crate::{Error, Params, Result, Value};

#[derive(Debug)]
pub struct HeadRetirement {
    pub agent_id: String,
    pub job_id: String,
    pub generation: u64,
}

#[derive(Debug)]
pub struct HeadArtifact {
    pub artifact_key: &'static str,
    pub path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OwnerAdmission {
    agent_id: String,
    job_id: String,
    generation: u64,
}

pub fn admit_head_retirement_owner(tx: &mut Tx<'_>, payload: Json) -> Result<Json> {
    let OwnerAdmission {
        agent_id,
        job_id,
        generation,
    } = super::revisions::decode(payload)?;
    let artifact = admit_head_retirement(
        tx,
        &HeadRetirement {
            agent_id,
            job_id,
            generation,
        },
    )?;
    Ok(json!({"path": artifact.path, "artifactKey": artifact.artifact_key}))
}

impl HeadRetirement {
    fn artifact(&self) -> Result<HeadArtifact> {
        super::inspection::check_input(&self.agent_id, "")?;
        Ok(HeadArtifact {
            artifact_key: "generated_head:MEMORY.md",
            path: if self.agent_id == "default" {
                "MEMORY.md".into()
            } else {
                format!("agents/{}/MEMORY.md", self.agent_id)
            },
        })
    }

    fn params(&self) -> Result<[Value; 3]> {
        if self.job_id.is_empty() || self.job_id.len() > 128 || self.generation == 0 {
            return Err(Error::Invalid("Invalid head retirement checkpoint".into()));
        }
        Ok([
            self.agent_id.as_str().into(),
            self.job_id.as_str().into(),
            i64::try_from(self.generation)
                .map_err(|_| Error::AuthorityChanged)?
                .into(),
        ])
    }
}

const RETIRING: &str = "FROM agent_purge_progress q JOIN org_jobs j ON j.id=q.job_id
    WHERE q.agent_id=?1 AND q.job_id=?2 AND q.generation=?3 AND q.phase='artifacts'
    AND j.kind='agent_purge' AND j.status='running' AND json_extract(j.params_json,'$.agentId')=q.agent_id";

const PLANNED: &str = "AND EXISTS (SELECT 1 FROM agent_purge_artifacts a WHERE a.job_id=q.job_id
    AND a.generation=q.generation AND a.artifact_key=?4 AND a.kind='generated_head' AND a.path=?5
    AND (a.removed_at IS NOT NULL)=?6)";

pub fn plan_head_retirement_in_tx(tx: &mut Tx<'_>, input: &HeadRetirement) -> Result<HeadArtifact> {
    let artifact = input.artifact()?;
    let [agent, job, generation] = input.params()?;
    let args = [
        agent,
        job,
        generation,
        artifact.artifact_key.into(),
        artifact.path.as_str().into(),
    ];
    tx.execute(
        &format!(
            "INSERT INTO agent_purge_artifacts(job_id,generation,artifact_key,kind,path)
            SELECT q.job_id,q.generation,?4,'generated_head',?5 {RETIRING}
            ON CONFLICT(job_id,generation,artifact_key) DO NOTHING"
        ),
        Params::Positional(&args),
    )?;
    if tx
        .query(
            &format!(
                "SELECT 1 {RETIRING} AND EXISTS (SELECT 1 FROM agent_purge_artifacts a
        WHERE a.job_id=q.job_id AND a.generation=q.generation AND a.artifact_key=?4
        AND a.kind='generated_head' AND a.path=?5)"
            ),
            Params::Positional(&args),
        )?
        .is_empty()
    {
        return Err(Error::AuthorityChanged);
    }
    Ok(artifact)
}

pub fn admit_head_retirement(tx: &mut Tx<'_>, input: &HeadRetirement) -> Result<HeadArtifact> {
    planned(tx, input, false)
}

fn planned(tx: &mut Tx<'_>, input: &HeadRetirement, removed: bool) -> Result<HeadArtifact> {
    let artifact = input.artifact()?;
    let [agent, job, generation] = input.params()?;
    if tx
        .query(
            &format!("SELECT 1 {RETIRING} {PLANNED}"),
            Params::Positional(&[
                agent,
                job,
                generation,
                artifact.artifact_key.into(),
                artifact.path.as_str().into(),
                i64::from(removed).into(),
            ]),
        )?
        .is_empty()
    {
        return Err(Error::AuthorityChanged);
    }
    Ok(artifact)
}

pub fn erase_head_page_in_tx(tx: &mut Tx<'_>, input: &HeadRetirement, limit: u32) -> Result<u32> {
    if !(1..=500).contains(&limit) {
        return Err(Error::Invalid("Invalid head erasure page limit".into()));
    }
    planned(tx, input, true)?;
    let agent = input.agent_id.as_str();
    for table in [
        "memory_head_revision_entries",
        "memory_head_publications",
        "memory_head_entries",
        "memory_head_revisions",
        "memory_md_heads",
        "memory_thread_heads",
    ] {
        let changed = tx
            .execute(
                &format!(
                    "DELETE FROM {table} WHERE agent_id=?1 AND rowid IN
            (SELECT rowid FROM {table} WHERE agent_id=?1 LIMIT ?2)"
                ),
                Params::Positional(&[agent.into(), i64::from(limit).into()]),
            )?
            .changes;
        if changed > 0 {
            return u32::try_from(changed).map_err(|_| Error::AuthorityChanged);
        }
    }
    Ok(0)
}
