use crate::domain_authority::Permit;
use crate::domain_contract::{
    ArchiveAndRemoveAgentPayload, BeginAgentPurgePayload, DomainRegistration,
    FailAgentPurgePayload, FinishAgentPurgePayload, NextAgentPurgePayload, ReadAgentPurgePayload,
    SetAgentArchivedPayload, domain_registration,
};
use crate::domain_types::*;
use crate::executor::{RepairTurn, Tx};
use crate::isolation_authorization::organization_agent_in_tx;
use crate::isolation_contract::IsolationErrorCode;
use crate::memory_heads::{
    HeadRetirement, admit_head_retirement, erase_head_page_in_tx, plan_head_retirement_in_tx,
};
use crate::memory_lineage::agent_erasure::erase_agent_memories_in_tx;
use crate::{Error, Params, Result, Value};
use sha2::Digest;
use std::time::Duration;

const OWNED_RELATIONS: &str = "relations.agent_id IS ?1 OR (relations.agent_id IS NULL AND EXISTS(SELECT 1 FROM entities a JOIN entities b ON b.id=relations.target_entity_id WHERE a.id=relations.source_entity_id AND a.agent_id=?1 AND b.agent_id=?1))";
const TRANSCRIPT_PROJECTION: &str =
    "source_kind IN ('transcript','summary','compaction','manifest')";
const ARTIFACT_SESSION_KEY: &str = "COALESCE(session_key,session_id)";
mod transcript_batch;
use transcript_batch::{TRANSCRIPT_CURSOR, TRANSCRIPT_ROWS, purge_transcript_batch};

const PURGE_TURN: Duration = Duration::from_millis(15);
const ARCHIVE_TURN: Duration = Duration::from_millis(32);
const ARCHIVE_ROWS: i64 = 128;
const MEMORY_ROWS: i64 = 64;
const FTS_CURSOR: &str = "reference:fts_shard_keys";
const PAGE_ROWS: u32 = 256;
const MAX_TURN_ROWS: u32 = 4096;

const LEGACY_PURGE_COUNTS: &[(&str, &str, &str)] = &[
    ("fts_shard_keys", "fts_shard_keys", "agent_id=?1"),
    ("vector_shard_keys", "vector_shard_keys", "agent_id=?1"),
    ("embeddings", "embeddings", "agent_id=?1"),
    ("relations", "relations", OWNED_RELATIONS),
    (
        "memory_history",
        "memory_history",
        "agent_id=?1 OR (agent_id IS NULL AND EXISTS(SELECT 1 FROM memories m WHERE m.id=memory_history.memory_id AND m.agent_id=?1) AND NOT EXISTS(SELECT 1 FROM memories_cold c WHERE c.memory_id=memory_history.memory_id AND c.agent_id IS NOT ?1))",
    ),
    (
        "memory_hints",
        "memory_hints",
        "agent_id=?1 OR (agent_id IS NULL AND EXISTS(SELECT 1 FROM memories m WHERE m.id=memory_hints.memory_id AND m.agent_id=?1) AND NOT EXISTS(SELECT 1 FROM memories_cold c WHERE c.memory_id=memory_hints.memory_id AND c.agent_id IS NOT ?1))",
    ),
    (
        "entity_attributes.memory_detached",
        "entity_attributes",
        "agent_id=?1 AND EXISTS(SELECT 1 FROM memories m WHERE m.id=entity_attributes.memory_id AND m.agent_id=?1)",
    ),
    ("memory_history.purged", "memories", "agent_id=?1"),
    ("entities", "entities", "agent_id=?1"),
    ("entity_aspects", "entity_aspects", "agent_id=?1"),
    ("entity_attributes", "entity_attributes", "agent_id=?1"),
    ("memories", "memories", "agent_id=?1"),
    ("session_transcripts", "session_transcripts", "agent_id=?1"),
    ("agents", "agents", "id=?1"),
    (
        "hook_transcript_uploads",
        "hook_transcript_uploads",
        "agent_id=?1",
    ),
    (
        "hook_transcript_receipts",
        "hook_transcript_receipts",
        "agent_id=?1",
    ),
    (
        "memory_jobs",
        "memory_jobs",
        "memory_id IN (SELECT id FROM memories WHERE agent_id=?1)",
    ),
    (
        "memory_entity_mentions",
        "memory_entity_mentions",
        "agent_id=?1 OR memory_id IN (SELECT id FROM memories WHERE agent_id=?1) OR entity_id IN (SELECT id FROM entities WHERE agent_id=?1)",
    ),
    (
        "session_summary_children",
        "session_summary_children",
        "parent_id IN (SELECT id FROM session_summaries WHERE agent_id=?1) OR child_id IN (SELECT id FROM session_summaries WHERE agent_id=?1)",
    ),
    (
        "session_summary_memories",
        "session_summary_memories",
        "summary_id IN (SELECT id FROM session_summaries WHERE agent_id=?1) OR memory_id IN (SELECT id FROM memories WHERE agent_id=?1)",
    ),
    (
        "document_memories",
        "document_memories",
        "document_id IN (SELECT id FROM documents WHERE agent_id=?1) OR memory_id IN (SELECT id FROM memories WHERE agent_id=?1)",
    ),
    (
        "legacy_markdown_chunks",
        "legacy_markdown_chunks",
        "memory_id IN (SELECT id FROM memories WHERE agent_id=?1)",
    ),
];

fn agent_only<'a>(permit: &'a Permit<'_>) -> Result<&'a str> {
    let scope = permit.scope()?;
    if scope.project.is_some() || scope.compartment_id.is_some() || scope.session_key.is_some() {
        return Err(Error::Invalid(
            "Agent lifecycle requires an agent-only target".into(),
        ));
    }
    Ok(&scope.agent_id)
}

fn authorize_archive(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SetAgentArchivedPayload,
) -> Result<()> {
    let id = agent_only(permit)?;
    if input.owner_user_id.is_some() && input.owner_group_id.is_some()
        || [&input.name, &input.owner_user_id, &input.owner_group_id]
            .into_iter()
            .flatten()
            .any(|value| {
                value.trim() != value || !(1..=128).contains(&value.encode_utf16().count())
            })
    {
        return Err(Error::Invalid("Invalid agent update".into()));
    }
    let row = tx.query(
        "SELECT kind, EXISTS (SELECT 1 FROM agent_purge_progress WHERE agent_id=?1) AS fenced
         FROM agents WHERE id=?1",
        Params::Positional(&[id.into()]),
    )?;
    if row.is_empty() {
        return Err(Error::Isolation(IsolationErrorCode::NotFound));
    }
    if row.first("fenced").and_then(Value::as_i64) != Some(0) {
        return Err(Error::AuthorityChanged);
    }
    if (input.archived || input.owner_user_id.is_some() || input.owner_group_id.is_some())
        && (row.first("kind").and_then(Value::as_str) == Some("organization")
            || organization_agent_in_tx(tx)?.as_deref() == Some(id))
    {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    Ok(())
}

fn audit_agent(tx: &mut Tx<'_>, permit: &Permit, action: &str, id: &str) -> Result<()> {
    let (user_id, credential, organization) = if let Some(actor) = permit.principal() {
        (
            actor.user_id(),
            Some(actor.credential()),
            actor.organization_mode(),
        )
    } else if permit.agent_purge_worker() {
        (
            None,
            Some("daemon:agent-purge"),
            organization_agent_in_tx(tx)?.is_some(),
        )
    } else {
        return Err(Error::AuthorityChanged);
    };
    if !organization {
        return Ok(());
    }
    tx.execute(
        "INSERT INTO audit_events(id,at,actor_user_id,actor_credential,action,target_kind,target_id,outcome,detail_json)
         VALUES ('aud_'||lower(hex(randomblob(16))),?,?,?,?, 'agent',?,'ok','null')",
        Params::Positional(&[
            permit.now().into(),
            user_id.into(),
            credential.into(),
            action.into(),
            id.into(),
        ]),
    )?;
    Ok(())
}

fn set_archived(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SetAgentArchivedPayload,
) -> Result<AgentArchive> {
    let id = agent_only(permit)?;
    let now = permit.now();
    let user = input.owner_user_id.as_deref();
    let group = input.owner_group_id.as_deref();
    for (owner, sql) in [
        (user, "SELECT 1 FROM users WHERE id=? AND status='active'"),
        (group, "SELECT 1 FROM groups WHERE id=?"),
    ] {
        if let Some(owner) = owner
            && tx
                .query(sql, Params::Positional(&[owner.into()]))?
                .is_empty()
        {
            return Err(Error::Isolation(IsolationErrorCode::NotFound));
        }
    }
    tx.execute(
        "UPDATE agents SET name=COALESCE(?4,name),archived_at=?1,updated_at=?2,
            kind=CASE WHEN ?5 IS NOT NULL THEN 'personal' WHEN ?6 IS NOT NULL THEN 'team' ELSE kind END,
            owner_user_id=CASE WHEN ?5 IS NOT NULL OR ?6 IS NOT NULL THEN ?5 ELSE owner_user_id END,
            owner_group_id=CASE WHEN ?5 IS NOT NULL OR ?6 IS NOT NULL THEN ?6 ELSE owner_group_id END
         WHERE id=?3",
        Params::Positional(&[
            input.archived.then_some(now).into(), now.into(), id.into(),
            input.name.as_deref().into(), user.into(), group.into(),
        ]),
    )?;
    audit_agent(tx, permit, "agent.updated", id)?;
    Ok(AgentArchive {
        agent_id: id.into(),
        archived: input.archived,
        roster_removed: false,
    })
}

fn authorize_remove(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ArchiveAndRemoveAgentPayload,
) -> Result<()> {
    let id = agent_only(permit)?;
    if input.changed_by.trim().is_empty()
        || input.changed_by.len() > 256
        || input
            .reason
            .as_ref()
            .is_some_and(|reason| reason.len() > 4096)
    {
        return Err(Error::Invalid("Invalid removal audit".into()));
    }
    if id == "default" || organization_agent_in_tx(tx)?.is_some() {
        return Err(Error::Isolation(IsolationErrorCode::OrgPolicy));
    }
    if !permit
        .principal()
        .is_some_and(|actor| actor.unscoped_personal())
    {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    if !tx
        .query(
            "SELECT 1 FROM agents WHERE id=? AND (name='default' OR kind='organization')",
            Params::Positional(&[id.into()]),
        )?
        .is_empty()
    {
        return Err(Error::Isolation(IsolationErrorCode::OrgPolicy));
    }
    Ok(())
}

#[derive(serde::Serialize, serde::Deserialize)]
struct ArchiveCursor {
    table: usize,
    after: Option<i64>,
    changed_by: String,
    reason: String,
    rows: std::collections::BTreeMap<String, u64>,
}

impl ArchiveCursor {
    fn count(&mut self, key: &str, changes: u64) {
        if changes > 0 {
            *self.rows.entry(key.to_owned()).or_default() += changes;
        }
    }
}

fn archive_and_remove(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ArchiveAndRemoveAgentPayload,
) -> Result<AgentRemovalResult> {
    let id = agent_only(permit)?;
    let job = format!("legacy-archive:{id}");
    let state = tx.query(
        "SELECT p.job_id,p.cursor FROM agents a LEFT JOIN agent_purge_progress p ON p.agent_id=a.id WHERE a.id=?1",
        Params::Positional(&[id.into()]),
    )?;
    if state.is_empty() {
        return Ok(AgentRemovalResult {
            status: AgentRemovalStatus::NotFound,
            mode: None,
            rows: None,
        });
    }
    let now = permit.now();
    let tables = [
        "memories",
        "entities",
        "entity_aspects",
        "entity_attributes",
        "entity_dependencies",
        "classification_assignments",
    ];
    let mut progress = match state.first("job_id").and_then(Value::as_str) {
        Some(current) if current == job => serde_json::from_str::<ArchiveCursor>(
            state
                .first("cursor")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)?,
        )
        .map_err(|_| Error::AuthorityChanged)?,
        Some(_) => {
            return Err(Error::Conflict(
                "Agent removal is already in progress".into(),
            ));
        }
        None => {
            install_fence(tx, id, &job, now)?;
            tx.execute(
                "UPDATE agents SET archived_at=COALESCE(archived_at,?2),updated_at=?2 WHERE id=?1",
                Params::Positional(&[id.into(), now.into()]),
            )?;
            for table in tables
                .into_iter()
                .chain(["fts_shard_dirty", "fts_shard_pending_rows"])
            {
                tx.execute(&format!("ANALYZE {table}"), Params::None)?;
            }
            ArchiveCursor {
                table: 0,
                after: None,
                changed_by: input.changed_by.clone(),
                reason: input
                    .reason
                    .clone()
                    .unwrap_or_else(|| format!("agent {id} archived")),
                rows: Default::default(),
            }
        }
    };
    let mut turn = RepairTurn::new(tx, i64::from(MAX_TURN_ROWS), ARCHIVE_TURN)?;
    tx.execute("ANALYZE fts_shard_members", Params::None)?;
    if progress.table == 0
        && progress.after.is_none()
        && !tx.fts_flush_archive_backlog(id, &mut turn)?
    {
        return checkpoint_archive(tx, id, now, &progress);
    }
    while let Some(table) = tables.get(progress.table) {
        let deleting = *table == "classification_assignments";
        let bound = if progress.after.is_some() {
            "rowid>?2"
        } else {
            "?2 IS NULL"
        };
        let order = if deleting { "" } else { "ORDER BY rowid" };
        let page = tx.query(
            &format!(
                "SELECT rowid AS id FROM {table} WHERE agent_id=?1 AND {bound} {order} LIMIT ?3"
            ),
            Params::Positional(&[
                id.into(),
                progress.after.map_or(Value::Null, Value::from),
                ARCHIVE_ROWS.into(),
            ]),
        )?;
        let ids = (0..page.len())
            .map(|i| {
                page.value(i, "id")
                    .and_then(Value::as_i64)
                    .ok_or(Error::AuthorityChanged)
            })
            .collect::<Result<Vec<_>>>()?;
        let size = ids.len() as i64;
        if size > 0 {
            archive_rows(tx, &mut progress, id, now, table, &ids)?;
        }
        turn.spend(size);
        if size == ARCHIVE_ROWS {
            progress.after = if deleting { None } else { ids.last().copied() };
        } else {
            progress.table += 1;
            progress.after = None;
        }
        if !turn.has_work() {
            return checkpoint_archive(tx, id, now, &progress);
        }
    }
    progress.count(
        "agents",
        tx.execute(
            "DELETE FROM agents WHERE id=?",
            Params::Positional(&[id.into()]),
        )?
        .changes,
    );
    tx.execute(
        "UPDATE agent_purge_progress SET cursor=NULL,updated_at=?2 WHERE agent_id=?1",
        Params::Positional(&[id.into(), now.into()]),
    )?;
    Ok(AgentRemovalResult {
        status: AgentRemovalStatus::Removed,
        mode: Some(AgentRemovalMode::Archive),
        rows: Some(progress.rows),
    })
}

fn checkpoint_archive(
    tx: &mut Tx<'_>,
    id: &str,
    now: &str,
    progress: &ArchiveCursor,
) -> Result<AgentRemovalResult> {
    let cursor = serde_json::to_string(progress).map_err(|_| Error::AuthorityChanged)?;
    tx.execute(
        "UPDATE agent_purge_progress SET cursor=?2,updated_at=?3 WHERE agent_id=?1",
        Params::Positional(&[id.into(), cursor.into(), now.into()]),
    )?;
    Ok(AgentRemovalResult {
        status: AgentRemovalStatus::InProgress,
        mode: Some(AgentRemovalMode::Archive),
        rows: None,
    })
}

fn archive_rows(
    tx: &mut Tx<'_>,
    progress: &mut ArchiveCursor,
    agent: &str,
    now: &str,
    table: &str,
    ids: &[i64],
) -> Result<()> {
    let ids = serde_json::json!(ids).to_string();
    let args: [Value; 4] = [
        agent.into(),
        ids.into(),
        now.into(),
        progress.changed_by.as_str().into(),
    ];
    let selection = "+agent_id=?1 AND rowid IN (SELECT value FROM json_each(?2))";
    let sql = match table {
        "memories" => {
            let metadata = serde_json::json!({ "agentId": agent, "mode": "archive" }).to_string();
            let history = tx.execute(&format!(
                "INSERT INTO memory_history(id,memory_id,event,changed_by,reason,metadata,created_at,actor_type)
                 SELECT lower(hex(randomblob(16))),id,'archived',?4,?5,?6,?3,'operator' FROM memories
                 WHERE {selection} AND COALESCE(visibility,'global')<>'archived'"),
                Params::Positional(&[args[0].clone(), args[1].clone(), args[2].clone(), args[3].clone(),
                    progress.reason.as_str().into(), metadata.into()]),
            )?.changes;
            progress.count("memory_history.archived", history);
            format!("UPDATE memories SET visibility='archived',updated_at=?3,updated_by=?4,version=version+1
                     WHERE {selection} AND COALESCE(visibility,'global')<>'archived'")
        }
        "classification_assignments" => {
            progress.count(table, tx.execute(&format!("DELETE FROM {table} WHERE {selection}"), Params::Positional(&args[..2]))?.changes);
            return Ok(());
        }
        _ => format!("UPDATE {table} SET status='archived',archived_at=?3,archived_by=?4,archive_reason='agent archived',updated_at=?3
                     WHERE {selection} AND status='active'"),
    };
    progress.count(table, tx.execute(&sql, Params::Positional(&args))?.changes);
    Ok(())
}

fn install_fence(tx: &mut Tx<'_>, agent: &str, job: &str, now: &str) -> Result<()> {
    if tx
        .execute(
            "INSERT INTO agent_purge_progress(agent_id,job_id,generation,phase,updated_at)
         VALUES (?,?,1,'fenced',?) ON CONFLICT DO NOTHING",
            Params::Positional(&[agent.into(), job.into(), now.into()]),
        )?
        .changes
        != 1
    {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

fn authorize_begin(tx: &mut Tx<'_>, permit: &Permit, input: &BeginAgentPurgePayload) -> Result<()> {
    let agent = agent_only(permit)?;
    validate_job_id(&input.job_id)?;
    if input.job_id.starts_with("legacy-archive:")
        || input
            .changed_by
            .as_ref()
            .is_some_and(|actor| actor.trim().is_empty() || actor.len() > 256)
    {
        return Err(Error::Invalid("Invalid agent purge input".into()));
    }
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    let organization = organization_agent_in_tx(tx)?;
    if (organization.is_none() && agent == "default") || organization.as_deref() == Some(agent) {
        return Err(Error::Conflict("protected_agent".into()));
    }
    if (organization.is_some() && actor.user_id().is_none())
        || (organization.is_none() && !actor.unscoped_personal())
    {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    let fenced = tx.query(
        "SELECT job_id,phase FROM agent_purge_progress WHERE agent_id=?",
        Params::Positional(&[agent.into()]),
    )?;
    if let Some(job) = fenced.first("job_id").and_then(Value::as_str) {
        if input.remove_roster
            && job == format!("legacy-archive:{agent}")
            && fenced.first("phase").and_then(Value::as_str) == Some("fenced")
        {
            return Ok(());
        }
        if job != input.job_id {
            return Err(Error::Conflict("purge_already_admitted".into()));
        }
        return Ok(());
    }
    let row = tx.query(
        "SELECT name, kind, archived_at FROM agents WHERE id=?",
        Params::Positional(&[agent.into()]),
    )?;
    if row.is_empty() {
        return Err(Error::Isolation(IsolationErrorCode::NotFound));
    }
    if row.first("kind").and_then(Value::as_str) == Some("organization")
        || (organization.is_none() && row.first("name").and_then(Value::as_str) == Some("default"))
    {
        return Err(Error::Conflict("protected_agent".into()));
    }
    if organization.is_some() && row.first("archived_at").and_then(Value::as_str).is_none() {
        return Err(Error::Conflict("purge_requires_archive".into()));
    }
    Ok(())
}

fn begin_purge(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &BeginAgentPurgePayload,
) -> Result<PurgeProgress> {
    let agent = agent_only(permit)?;
    let job = input.job_id.as_str();
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    let now = permit.now();
    let running = tx.query(
        "SELECT id FROM org_jobs WHERE kind='agent_purge' AND status='running' LIMIT 2",
        Params::Positional(&[]),
    )?;
    if running.len() >= 2 {
        return Err(Error::LimitExceeded("capacity".into()));
    }
    if !tx.query(
        "SELECT 1 FROM agent_purge_progress WHERE agent_id=?1 AND job_id='legacy-archive:'||?1 AND cursor IS NOT NULL",
        Params::Positional(&[agent.into()]),
    )?.is_empty() {
        return Err(Error::Conflict("Agent purge blocked: retry agent remove to finish the archive first".into()));
    }
    validate_purge_dependencies(tx, agent)?;
    if let Some(status) = purge_status(tx, permit, &ReadAgentPurgePayload { job_id: job.into() })? {
        return retry_purge(tx, permit, status, input.remove_roster);
    }
    let legacy = tx.execute(
        "UPDATE agent_purge_progress SET job_id=?2,updated_at=?3 WHERE agent_id=?1 AND job_id='legacy-archive:'||?1 AND phase='fenced'",
        Params::Positional(&[agent.into(), job.into(), now.into()]),
    )?.changes == 1;
    if !legacy {
        install_fence(tx, agent, job, now)?;
    }
    let plan = serde_json::json!({ "agentId": agent, "removeRoster": input.remove_roster, "rosterAlreadyRemoved": legacy }).to_string();
    tx.execute(
        "INSERT INTO org_jobs(id,kind,status,created_by,params_json,progress_json,created_at,started_at)
         VALUES (?1,'agent_purge','running',?2,?3,'{}',?4,?4)",
        Params::Positional(&[job.into(), actor.user_id().into(), plan.into(), now.into()]),
    )?;
    tx.execute(
        "UPDATE agents SET archived_at=COALESCE(archived_at,?2),updated_at=?2 WHERE id=?1",
        Params::Positional(&[agent.into(), now.into()]),
    )?;
    audit_agent(tx, permit, "agent.purge_started", agent)?;
    Ok(PurgeProgress {
        job_id: input.job_id.clone(),
        generation: 1,
        phase: PurgePhase::Fenced,
        cursor: None,
        artifacts: Vec::new(),
        error: None,
    })
}

fn retry_purge(
    tx: &mut Tx<'_>,
    permit: &Permit,
    mut status: PurgeStatus,
    remove_roster: bool,
) -> Result<PurgeProgress> {
    if !matches!(status.phase, PurgePhase::Failed) {
        return Err(Error::Conflict("purge_already_admitted".into()));
    }
    let agent = agent_only(permit)?;
    let job = status.job_id.as_str();
    let plan = tx.query(
        "UPDATE org_jobs SET status='running',error=NULL,finished_at=NULL,started_at=?4
         WHERE id=?1 AND kind='agent_purge' AND status='incomplete'
           AND json_extract(params_json,'$.agentId')=?2 AND json_extract(params_json,'$.removeRoster')=?3
         RETURNING json_extract(progress_json,'$.resumePhase') AS phase",
        Params::Positional(&[job.into(), agent.into(), i64::from(remove_roster).into(), permit.now().into()]),
    )?;
    let saved_phase = plan
        .first("phase")
        .and_then(Value::as_str)
        .ok_or(Error::AuthorityChanged)?;
    let phase = parse_phase(saved_phase)?;
    if matches!(phase, PurgePhase::Complete | PurgePhase::Failed) {
        return Err(Error::AuthorityChanged);
    }
    let generation = tx.query(
        "UPDATE agent_purge_progress SET generation=generation+1 WHERE agent_id=?1 AND phase='failed'
           AND generation<9223372036854775807 RETURNING generation",
        Params::Positional(&[agent.into()]),
    )?;
    status.generation = read_generation(&generation)?;
    let cursor = status.cursor.clone();
    audit_agent(tx, permit, "agent.purge_retried", agent)?;
    set_progress(tx, permit, status, saved_phase, phase, cursor, None)
}

fn exact_progress(
    tx: &mut Tx<'_>,
    permit: &Permit,
    job: &str,
    generation: u64,
) -> Result<PurgeStatus> {
    let agent = agent_only(permit)?;
    validate_job_id(job)?;
    let actor = permit.principal();
    if actor.is_none() && !permit.agent_purge_worker() {
        return Err(Error::AuthorityChanged);
    }
    let exists = tx.query(
        "SELECT 1 FROM org_jobs j JOIN agent_purge_progress p ON p.job_id=j.id
         WHERE j.id=?1 AND j.kind='agent_purge' AND (j.created_by IS ?2 OR ?4)
           AND p.agent_id=?3 AND json_extract(j.params_json,'$.agentId')=p.agent_id
           AND ((p.phase NOT IN ('failed','complete') AND j.status='running')
             OR (p.phase='failed' AND j.status='incomplete') OR (p.phase='complete' AND j.status='complete'))",
        Params::Positional(&[job.into(), actor.and_then(|actor| actor.user_id()).into(), agent.into(), i64::from(permit.agent_purge_worker()).into()]),
    )?;
    if exists.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    purge_status(tx, permit, &ReadAgentPurgePayload { job_id: job.into() })?
        .filter(|status| status.generation == generation)
        .ok_or(Error::AuthorityChanged)
}

fn authorize_next(tx: &mut Tx<'_>, permit: &Permit, input: &NextAgentPurgePayload) -> Result<()> {
    if !(1..=MAX_TURN_ROWS).contains(&input.page.limit) {
        return Err(Error::Invalid("Invalid agent purge page".into()));
    }
    exact_progress(tx, permit, &input.job_id, input.generation)?;
    Ok(())
}

fn next_purge(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &NextAgentPurgePayload,
) -> Result<PurgeProgress> {
    let id = agent_only(permit)?;
    let status = exact_progress(tx, permit, &input.job_id, input.generation)?;
    if input.page.cursor != status.cursor {
        return Err(Error::AuthorityChanged);
    }
    match status.phase {
        PurgePhase::Fenced => count_legacy_purge_page(tx, permit, status, input.page.limit),
        PurgePhase::Transcripts => {
            if status
                .cursor
                .as_deref()
                .is_some_and(|cursor| cursor.starts_with(TRANSCRIPT_CURSOR))
            {
                return purge_transcript_batch(tx, permit, status, input.page.limit, None);
            }
            let pending = tx.query(
                "SELECT session_key FROM session_transcript_deletions WHERE agent_id=?1 AND phase<>'complete' ORDER BY session_key LIMIT 1",
                Params::Positional(&[id.into()]),
            )?;
            let session = pending
                .first("session_key")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if session.is_some() {
                set_progress(
                    tx,
                    permit,
                    status,
                    "transcripts",
                    PurgePhase::Transcripts,
                    session,
                    None,
                )
            } else {
                purge_transcript_batch(tx, permit, status, input.page.limit, None)
            }
        }
        PurgePhase::AuthoredEvidence => purge_evidence_page(tx, permit, status, input.page.limit),
        PurgePhase::Sources => {
            purge_document_page(tx, permit, status, input.page.limit.min(PAGE_ROWS))
        }
        PurgePhase::References => purge_scoped_reference_page(tx, permit, status, input.page.limit),
        PurgePhase::Artifacts => {
            purge_head_page(tx, permit, status, input.page.limit.min(PAGE_ROWS))
        }
        _ => Err(Error::Conflict(
            "Agent purge cannot advance from this phase".into(),
        )),
    }
}

fn count_legacy_purge_page(
    tx: &mut Tx<'_>,
    permit: &Permit,
    status: PurgeStatus,
    limit: u32,
) -> Result<PurgeProgress> {
    let agent = agent_only(permit)?;
    let job = status.job_id.as_str();
    let captures_counts = tx.query(
        "SELECT 1 FROM org_jobs WHERE id=?1 AND json_extract(params_json,'$.removeRoster')=1",
        Params::Positional(&[job.into()]),
    )?;
    if !captures_counts.is_empty() {
        let inventory = agent_scoped_inventory(tx)?;
        let mut tables: Vec<_> = LEGACY_PURGE_COUNTS
            .iter()
            .map(|&(name, table, filter)| (name, table, filter, None))
            .collect();
        for index in 0..inventory.len() {
            let table = inventory
                .value(index, "name")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)?;
            if !LEGACY_PURGE_COUNTS
                .iter()
                .any(|&(name, _, _)| name == table)
            {
                tables.push((
                    table,
                    table,
                    "agent_id=?1",
                    inventory.value(index, "pk").and_then(Value::as_str),
                ));
            }
        }
        let (start, mut after) = match status.cursor.as_deref() {
            None => (0, None),
            Some(cursor) => {
                let (index, key) = cursor
                    .strip_prefix("legacy-count:")
                    .and_then(|value| value.split_once(':'))
                    .ok_or(Error::AuthorityChanged)?;
                let index = index
                    .parse::<usize>()
                    .ok()
                    .filter(|index| *index < tables.len())
                    .ok_or(Error::AuthorityChanged)?;
                (index, Some(key))
            }
        };
        for (index, &(name, table, filter, pk)) in tables.iter().enumerate().skip(start) {
            let quoted = quote_identifier(table);
            if tx
                .query(
                    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1",
                    Params::Positional(&[table.into()]),
                )?
                .is_empty()
            {
                continue;
            }
            let bound = after.take();
            let (select, order, resume, bound) = if let Some(pk) = pk {
                let values = (0..pk.split(',').count())
                    .map(|i| format!("json_extract(?2,'$[{i}]')"))
                    .collect::<Vec<_>>()
                    .join(",");
                (
                    format!("json_array({pk})"),
                    pk,
                    format!("({pk})>({values})"),
                    bound.into(),
                )
            } else {
                let value = bound
                    .map(str::parse::<i64>)
                    .transpose()
                    .map_err(|_| Error::AuthorityChanged)?;
                (
                    "CAST(_rowid_ AS TEXT)".into(),
                    "_rowid_",
                    "_rowid_>?2".into(),
                    value.into(),
                )
            };
            let resume = if bound == Value::Null {
                "?2 IS NULL"
            } else {
                &resume
            };
            let page = tx.query(
                &format!("SELECT {select} AS cursor FROM {quoted} WHERE {resume} AND ({filter}) ORDER BY {order} LIMIT ?3"),
                Params::Positional(&[agent.into(), bound, (i64::from(limit) + 1).into()]),
            )?;
            let count = page.len().min(limit as usize);
            if count > 0 {
                increment_legacy_count(tx, job, name, count)?;
                if name == "entity_dependencies" {
                    increment_legacy_count(tx, job, "entity_dependency_history", count)?;
                }
            }
            if page.len() > count {
                let rowid = page
                    .value(count - 1, "cursor")
                    .and_then(Value::as_str)
                    .ok_or(Error::AuthorityChanged)?;
                return set_progress(
                    tx,
                    permit,
                    status,
                    "fenced",
                    PurgePhase::Fenced,
                    Some(format!("legacy-count:{index}:{rowid}")),
                    None,
                );
            }
        }
    }
    set_progress(
        tx,
        permit,
        status,
        "transcripts",
        PurgePhase::Transcripts,
        None,
        None,
    )
}

fn increment_legacy_count(tx: &mut Tx<'_>, job: &str, name: &str, count: usize) -> Result<()> {
    tx.execute(
        "UPDATE org_jobs SET progress_json=json_set(COALESCE(progress_json,'{}'),'$.rows',json_patch(
           COALESCE(json_extract(progress_json,'$.rows'),'{}'),json_object(?2,
             COALESCE((SELECT value FROM json_each(progress_json,'$.rows') WHERE key=?2),0)+?3))) WHERE id=?1",
        Params::Positional(&[job.into(), name.into(), (count as i64).into()]),
    )?;
    Ok(())
}

fn head_checkpoint(permit: &Permit, status: &PurgeStatus) -> Result<HeadRetirement> {
    if !matches!(status.phase, PurgePhase::Artifacts) {
        return Err(Error::AuthorityChanged);
    }
    Ok(HeadRetirement {
        agent_id: agent_only(permit)?.into(),
        job_id: status.job_id.clone(),
        generation: status.generation,
    })
}

fn purge_head_page(
    tx: &mut Tx<'_>,
    permit: &Permit,
    status: PurgeStatus,
    limit: u32,
) -> Result<PurgeProgress> {
    let checkpoint = head_checkpoint(permit, &status)?;
    let artifact = plan_head_retirement_in_tx(tx, &checkpoint)?;
    let pending = tx.query(
        "SELECT 1 FROM agent_purge_artifacts WHERE job_id=? AND generation=? AND artifact_key=? AND removed_at IS NULL",
        Params::Positional(&[checkpoint.job_id.as_str().into(), i64::try_from(checkpoint.generation).map_err(|_| Error::AuthorityChanged)?.into(), artifact.artifact_key.into()]),
    )?;
    if !pending.is_empty() {
        return Ok(PurgeProgress {
            job_id: status.job_id,
            generation: status.generation,
            phase: PurgePhase::Artifacts,
            cursor: status.cursor,
            artifacts: vec![PurgeArtifact {
                key: artifact.artifact_key.into(),
                kind: PurgeArtifactKind::GeneratedHead,
                path: artifact.path,
            }],
            error: None,
        });
    }
    if erase_head_page_in_tx(tx, &checkpoint, limit)? != 0 {
        return set_progress(
            tx,
            permit,
            status,
            "artifacts",
            PurgePhase::Artifacts,
            Some("generated-head".into()),
            None,
        );
    }
    complete_purge(tx, permit, status)
}

fn authorize_finish(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &FinishAgentPurgePayload,
) -> Result<()> {
    if !permit.agent_purge_worker()
        || input.removed_artifacts.is_empty()
        || input.removed_artifacts.len() > (2 * TRANSCRIPT_ROWS) as usize
    {
        return Err(Error::AuthorityChanged);
    }
    exact_progress(tx, permit, &input.job_id, input.generation)?;
    Ok(())
}

fn acknowledge_artifact(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &FinishAgentPurgePayload,
) -> Result<PurgeProgress> {
    let status = exact_progress(tx, permit, &input.job_id, input.generation)?;
    if matches!(status.phase, PurgePhase::Transcripts) {
        return purge_transcript_batch(
            tx,
            permit,
            status,
            TRANSCRIPT_ROWS,
            Some(&input.removed_artifacts),
        );
    }
    if input.removed_artifacts.len() != 1 {
        return Err(Error::AuthorityChanged);
    }
    let checkpoint = head_checkpoint(permit, &status)?;
    let plan = admit_head_retirement(tx, &checkpoint)?;
    if input.removed_artifacts.first().map(String::as_str) != Some(plan.artifact_key) {
        return Err(Error::AuthorityChanged);
    }
    if tx.execute(
        "UPDATE agent_purge_artifacts SET removed_at=?1 WHERE job_id=?2 AND generation=?3 AND artifact_key=?4 AND kind='generated_head' AND path=?5 AND removed_at IS NULL",
        Params::Positional(&[permit.now().into(), checkpoint.job_id.as_str().into(), i64::try_from(checkpoint.generation).map_err(|_| Error::AuthorityChanged)?.into(), plan.artifact_key.into(), plan.path.into()]),
    )?.changes != 1 {
        return Err(Error::AuthorityChanged);
    }
    let cursor = status.cursor.clone();
    set_progress(
        tx,
        permit,
        status,
        "artifacts",
        PurgePhase::Artifacts,
        cursor,
        None,
    )
}

fn complete_purge(tx: &mut Tx<'_>, permit: &Permit, status: PurgeStatus) -> Result<PurgeProgress> {
    let agent = agent_only(permit)?;
    require_no_unplanned_artifacts(tx, agent)?;
    let job = tx.query(
        "UPDATE org_jobs SET status='complete',error=NULL,finished_at=?3 WHERE id=?1 AND status='running' AND kind='agent_purge' AND json_extract(params_json,'$.agentId')=?2 RETURNING json_extract(params_json,'$.removeRoster') AS remove_roster, COALESCE(json_extract(params_json,'$.rosterAlreadyRemoved'),0) AS already_removed",
        Params::Positional(&[status.job_id.as_str().into(), agent.into(), permit.now().into()]),
    )?;
    match job.first("remove_roster").and_then(Value::as_i64) {
        Some(0) => {}
        Some(1) => {
            tx.execute("UPDATE users SET personal_agent_id=CASE WHEN personal_agent_id=?1 THEN NULL ELSE personal_agent_id END,default_read_agent_id=CASE WHEN default_read_agent_id=?1 THEN NULL ELSE default_read_agent_id END WHERE personal_agent_id=?1 OR default_read_agent_id=?1", Params::Positional(&[agent.into()]))?;
            if tx
                .execute(
                    "DELETE FROM agents WHERE id=? AND archived_at IS NOT NULL",
                    Params::Positional(&[agent.into()]),
                )?
                .changes
                != u64::from(job.first("already_removed").and_then(Value::as_i64) == Some(0))
            {
                return Err(Error::AuthorityChanged);
            }
        }
        _ => return Err(Error::AuthorityChanged),
    }
    require_only_agent_fence_and_audit(tx, agent)?;
    audit_agent(tx, permit, "agent.purged", agent)?;
    set_progress(
        tx,
        permit,
        status,
        "complete",
        PurgePhase::Complete,
        None,
        None,
    )
}

fn quote_identifier(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn agent_scoped_inventory(tx: &mut Tx<'_>) -> Result<crate::Rows> {
    let tables = tx.query(
        "SELECT t.name,CASE WHEN t.wr=1 THEN (SELECT group_concat(printf('\"%w\"',name),',') FROM (
           SELECT name FROM pragma_table_info(t.name) WHERE pk>0 ORDER BY pk
         )) END AS pk FROM pragma_table_list t WHERE t.schema='main' AND t.type='table'
         AND t.name NOT IN ('agent_purge_progress','audit_events') AND t.name NOT GLOB 'sqlite_*'
         AND EXISTS(SELECT 1 FROM pragma_table_info(t.name) c WHERE c.name='agent_id') ORDER BY t.name LIMIT 513",
        Params::None,
    )?;
    if tables.len() > 512 {
        return Err(Error::LimitExceeded("Agent purge scoped inventory".into()));
    }
    Ok(tables)
}

fn require_only_agent_fence_and_audit(tx: &mut Tx<'_>, agent: &str) -> Result<()> {
    let tables = agent_scoped_inventory(tx)?;
    for index in 0..tables.len() {
        let table = tables
            .value(index, "name")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        let quoted = quote_identifier(table);
        if !tx
            .query(
                &format!("SELECT 1 FROM {quoted} WHERE agent_id=? LIMIT 1"),
                Params::Positional(&[agent.into()]),
            )?
            .is_empty()
        {
            return Err(Error::Conflict(format!(
                "Agent purge has remaining scoped rows in {table}"
            )));
        }
    }
    Ok(())
}

fn row_scope(agent: &str, page: &crate::Rows, index: usize) -> DomainScope {
    DomainScope {
        agent_id: agent.into(),
        project: page
            .value(index, "project")
            .and_then(Value::as_str)
            .map(str::to_owned),
        compartment_id: page.value(index, "compartment_id").and_then(Value::as_i64),
        session_key: None,
    }
}

fn purge_document_page(
    tx: &mut Tx<'_>,
    permit: &Permit,
    status: PurgeStatus,
    limit: u32,
) -> Result<PurgeProgress> {
    let agent = agent_only(permit)?;
    let page = tx.query(
        "SELECT d.id,d.project,d.compartment_id,
            COALESCE((SELECT MAX(j.lease_generation) FROM memory_jobs j WHERE j.document_id=d.id),0) AS generation
         FROM documents d WHERE d.agent_id=?1 ORDER BY d.id LIMIT ?2",
        Params::Positional(&[agent.into(), i64::from(limit).into()]),
    )?;
    if page.is_empty() {
        return purge_source_page(tx, permit, status, limit);
    }
    let mut cursor = None;
    let mut turn = RepairTurn::new(tx, i64::from(limit), PURGE_TURN)?;
    for index in (0..page.len()).take_while(|_| turn.take()) {
        let id = page
            .value(index, "id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        let generation = page
            .value(index, "generation")
            .and_then(Value::as_i64)
            .and_then(|value| u64::try_from(value).ok())
            .ok_or(Error::AuthorityChanged)?;
        let child = permit.authorize_agent_erasure_in_tx(
            tx,
            row_scope(agent, &page, index),
            &status.job_id,
            status.generation,
        )?;
        let removed = crate::jobs::purge_document_in_tx(
            tx,
            &child,
            &DocumentDeletion {
                document_id: id.into(),
                generation,
                page: DomainPage {
                    cursor: None,
                    limit: 1000,
                },
            },
        )?;
        if !removed.complete || removed.changed != 1 {
            return Err(Error::AuthorityChanged);
        }
        cursor = Some(format!("document:{id}"));
    }
    set_progress(
        tx,
        permit,
        status,
        "sources",
        PurgePhase::Sources,
        cursor,
        None,
    )
}

fn purge_source_page(
    tx: &mut Tx<'_>,
    permit: &Permit,
    status: PurgeStatus,
    limit: u32,
) -> Result<PurgeProgress> {
    let agent = agent_only(permit)?;
    if let Some(cursor) = agent_import_page(tx, agent, limit)? {
        return set_progress(
            tx,
            permit,
            status,
            "sources",
            PurgePhase::Sources,
            Some(cursor),
            None,
        );
    }
    let discovered;
    let source = if let Some(pending) = status
        .cursor
        .as_deref()
        .and_then(|value| value.strip_prefix("source:"))
    {
        pending
    } else {
        let external = crate::memory_lineage::EXTERNAL_SOURCE_FILE_PROJECTION;
        discovered = tx.query(
            &format!("SELECT source_id FROM (
                 SELECT source_id FROM memory_artifacts WHERE agent_id=?1 AND source_id IS NOT NULL AND {external}
                 UNION ALL SELECT source_id FROM import_content_registry WHERE agent_id=?1
                 UNION ALL SELECT source_id FROM document_import_jobs WHERE agent_id=?1 AND source_id IS NOT NULL
             ) LIMIT 1"),
            Params::Positional(&[agent.into()]),
        )?;
        let Some(source) = discovered.first("source_id").and_then(Value::as_str) else {
            return set_progress(
                tx,
                permit,
                status,
                "references",
                PurgePhase::References,
                None,
                None,
            );
        };
        source
    };
    let scope = permit.scope()?.clone();
    let witness =
        permit.authorize_agent_erasure_in_tx(tx, scope, &status.job_id, status.generation)?;
    let progress =
        crate::memory_lineage::erase_fenced_source_projections_in_tx(tx, &witness, source, limit)?;
    let cursor = (!progress.complete).then(|| format!("source:{source}"));
    set_progress(
        tx,
        permit,
        status,
        "sources",
        PurgePhase::Sources,
        cursor,
        None,
    )
}

fn agent_import_page(tx: &mut Tx<'_>, agent: &str, limit: u32) -> Result<Option<String>> {
    let args = [agent.into()];
    let job = tx.query(
        "SELECT id FROM source_import_jobs WHERE agent_id=?1 AND state NOT IN ('completed','completed_with_rejections','cancelled') ORDER BY id LIMIT 1",
        Params::Positional(&args),
    )?;
    let plan = if let Some(id) = job.first("id").and_then(Value::as_str) {
        Some(serde_json::json!({"kind":"cancel", "jobId":id}))
    } else {
        let original = tx.query(
            "SELECT l.key,l.workspace_id,l.original_path,EXISTS(SELECT 1 FROM import_admission_ledger p WHERE p.agent_id IS NOT ?1 AND (p.key=l.key OR p.original_path=l.original_path)) AS shared
             FROM import_admission_ledger l WHERE l.agent_id=?1 ORDER BY l.key,l.workspace_id LIMIT 1",
            Params::Positional(&args),
        )?;
        if !original.is_empty() {
            if original.first("shared").and_then(Value::as_i64) != Some(0) {
                return Err(Error::Conflict(
                    "Managed import original also belongs to another agent".into(),
                ));
            }
            let key = original
                .first("key")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)?;
            let workspace = original
                .first("workspace_id")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)?;
            let path = original
                .first("original_path")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)?;
            Some(
                serde_json::json!({"kind":"original", "key":key,"workspaceId":workspace,"originalPath":path}),
            )
        } else {
            let file = tx.query(
                "SELECT f.id,f.job_id,f.managed_path,EXISTS(SELECT 1 FROM source_import_files p WHERE f.managed_path<>'' AND p.agent_id IS NOT ?1 AND p.managed_path=f.managed_path) AS shared
                 FROM source_import_files f WHERE f.agent_id=?1 AND (f.storage_state<>'purged' OR f.managed_path<>'' OR f.reserved_bytes<>0)
                 ORDER BY f.id LIMIT 1",
                Params::Positional(&args),
            )?;
            if file.is_empty() {
                None
            } else {
                if file.first("shared").and_then(Value::as_i64) != Some(0) {
                    return Err(Error::Conflict(
                        "Managed import file also belongs to another agent".into(),
                    ));
                }
                let id = file
                    .first("id")
                    .and_then(Value::as_str)
                    .ok_or(Error::AuthorityChanged)?;
                let job = file
                    .first("job_id")
                    .and_then(Value::as_str)
                    .ok_or(Error::AuthorityChanged)?;
                let path = file
                    .first("managed_path")
                    .and_then(Value::as_str)
                    .ok_or(Error::AuthorityChanged)?;
                Some(
                    serde_json::json!({"kind":"file", "fileId":id,"jobId":job,"migrate":!path.is_empty()}),
                )
            }
        }
    };
    if let Some(plan) = plan {
        let cursor = format!("import:{plan}");
        if cursor.len() > 4096 {
            return Err(Error::LimitExceeded("Agent import plan".into()));
        }
        return Ok(Some(cursor));
    }
    let args = [agent.into(), i64::from(limit).into()];
    for (table, key) in [
        ("source_import_chunks", "file_id,generation,byte_offset"),
        ("source_import_records", "rowid"),
        ("source_import_record_attempts", "rowid"),
        ("import_admission_events", "rowid"),
        ("source_import_migration_counts", "job_id"),
        ("source_import_migration_streams", "stem"),
        ("source_import_migrations", "rowid"),
        ("transcript_import_conversations", "rowid"),
    ] {
        let removed = tx.execute(
            &format!("DELETE FROM {table} WHERE agent_id=?1 AND ({key}) IN (SELECT {key} FROM {table} WHERE agent_id=?1 LIMIT ?2)"),
            Params::Positional(&args),
        )?.changes;
        if removed != 0 {
            return Ok(Some(format!("import-rows:{table}")));
        }
    }
    for (table, dependencies) in [
        (
            "source_import_files",
            "EXISTS (SELECT 1 FROM source_import_chunks c WHERE c.file_id=p.id) OR EXISTS (SELECT 1 FROM source_import_records r WHERE r.file_id=p.id)",
        ),
        (
            "source_import_jobs",
            "EXISTS (SELECT 1 FROM source_import_files f WHERE f.job_id=p.id) OR EXISTS (SELECT 1 FROM source_import_records r WHERE r.job_id=p.id)",
        ),
    ] {
        let parent = tx.query(
            &format!("SELECT p.id, ({dependencies}) AS retained FROM {table} p WHERE p.agent_id=?1 ORDER BY p.id LIMIT ?2"),
            Params::Positional(&args),
        )?;
        for index in 0..parent.len() {
            let id = parent
                .value(index, "id")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)?;
            if parent.value(index, "retained").and_then(Value::as_i64) != Some(0) {
                return Err(Error::Conflict(
                    "Managed import has a remaining scoped dependency".into(),
                ));
            }
            tx.execute(
                &format!("DELETE FROM {table} WHERE agent_id=?1 AND id=?2"),
                Params::Positional(&[agent.into(), id.into()]),
            )?;
        }
        if !parent.is_empty() {
            return Ok(Some(format!("import-rows:{table}")));
        }
    }
    Ok(None)
}

fn purge_scoped_reference_page(
    tx: &mut Tx<'_>,
    permit: &Permit,
    status: PurgeStatus,
    turn_rows: u32,
) -> Result<PurgeProgress> {
    let agent = agent_only(permit)?;
    let limit = turn_rows.min(PAGE_ROWS);
    let mut turn = RepairTurn::new(tx, i64::from(turn_rows), PURGE_TURN)?;
    if status.cursor.as_deref() == Some(FTS_CURSOR) && tx.fts_purge_agent_page(agent, &mut turn)? {
        return set_progress(
            tx,
            permit,
            status,
            "references",
            PurgePhase::References,
            Some(FTS_CURSOR.into()),
            None,
        );
    }
    for table in [
        "session_extract_cursors",
        "session_context_epochs",
        "session_checkpoints",
        "session_recall_events",
        "session_memories",
        "session_scores",
        "path_feedback_events",
        "path_feedback_sessions",
        "path_feedback_stats",
        "memory_history",
        "memory_hints",
        "memory_search_telemetry",
        "source_lifecycle_state",
        "imported_source_lifecycle",
        "native_source_sync_state",
        "source_sync_checkpoints",
        "source_sync_failures",
        "embedding_index_failures",
        "embedding_repair_checkpoints",
        "embedding_repair_progress",
        "embedding_usage",
        "daily_reflections",
        "dreaming_attention",
        "dreaming_evidence_consumption",
        "dreaming_evidence_exclusions",
        "dreaming_evidence_leases",
        "dreaming_evidence_reviews",
        "dreaming_history_nodes",
        "dreaming_tool_calls",
        "dreaming_state",
        "session_claims",
        "task_scope_hints",
        "cross_agent_message_receipts",
        "cross_agent_message_wakes",
        "skill_invocations",
        "summary_jobs",
        "memory_artifact_tombstones",
        "transcript_recovery_files",
        "transcript_recovery_frontiers",
        "vector_repair_checkpoints",
        "evidence_citations",
        "temporal_edges",
        "dreaming_pass_classification_epochs",
        "dreaming_passes",
        "classification_assignments",
        "dreaming_classification_epoch",
        "session_transcript_deleted_positions",
        "session_transcript_deleted_prefixes",
        "session_transcript_deleted_sources",
        "transcript_capture_status",
    ] {
        if matches!(table, "dreaming_pass_classification_epochs" | "dreaming_passes")
            && !tx
                .query(
                    "SELECT 1 FROM dreaming_passes p JOIN dreaming_pass_classification_epochs e ON e.pass_id=p.id WHERE p.agent_id=?1 AND e.agent_id IS NOT ?1
                     UNION ALL SELECT 1 FROM dreaming_pass_classification_epochs e JOIN dreaming_passes p ON p.id=e.pass_id WHERE e.agent_id=?1 AND p.agent_id IS NOT ?1 LIMIT 1",
                    Params::Positional(&[agent.into()]),
                )?
                .is_empty()
        {
            return Err(Error::Conflict(
                "Agent purge would modify another agent's dreaming pass authority".into(),
            ));
        }
        let removed = tx.execute(
            &format!("DELETE FROM {table} WHERE agent_id=?1 AND rowid IN (SELECT rowid FROM {table} WHERE agent_id=?1 LIMIT ?2)"),
            Params::Positional(&[agent.into(), i64::from(limit).into()]),
        )?.changes;
        if removed != 0 {
            return set_progress(
                tx,
                permit,
                status,
                "references",
                PurgePhase::References,
                Some(format!("reference:{table}")),
                None,
            );
        }
    }
    for (table, complete) in [
        ("session_transcript_delete_files", "done=1"),
        ("session_transcript_deletions", "phase='complete'"),
    ] {
        let removed = tx.execute(
            &format!("DELETE FROM {table} WHERE rowid IN (SELECT rowid FROM {table} WHERE agent_id=?1 AND {complete} LIMIT ?2)"),
            Params::Positional(&[agent.into(), i64::from(limit).into()]),
        )?.changes;
        if removed != 0 {
            return set_progress(
                tx,
                permit,
                status,
                "references",
                PurgePhase::References,
                Some(format!("reference:{table}")),
                None,
            );
        }
    }
    for (table, key) in [
        ("hook_transcript_chunks", "file_id,generation,byte_offset"),
        ("hook_transcript_heads", "session_key"),
        ("hook_transcript_receipts", "id"),
        ("hook_transcript_uploads", "id"),
    ] {
        let removed = tx.execute(
            &format!("DELETE FROM {table} WHERE agent_id=?1 AND ({key}) IN (SELECT {key} FROM {table} WHERE agent_id=?1 LIMIT ?2)"),
            Params::Positional(&[agent.into(), i64::from(limit).into()]),
        )?.changes;
        if removed != 0 {
            return set_progress(
                tx,
                permit,
                status,
                "references",
                PurgePhase::References,
                Some(format!("reference:{table}")),
                None,
            );
        }
    }
    if purge_agent_keys(tx, agent, limit)? {
        return set_progress(
            tx,
            permit,
            status,
            "references",
            PurgePhase::References,
            Some("reference:api_keys".into()),
            None,
        );
    }
    if let Some(table) = purge_graph_page(tx, agent, limit)? {
        return set_progress(
            tx,
            permit,
            status,
            "references",
            PurgePhase::References,
            Some(format!("reference:{table}")),
            None,
        );
    }
    if let Some(table) = purge_scoped_vector_page(tx, agent, limit)? {
        return set_progress(
            tx,
            permit,
            status,
            "references",
            PurgePhase::References,
            Some(format!("reference:{table}")),
            None,
        );
    }
    if let Some(table) = purge_board_page(tx, agent, limit)? {
        return set_progress(
            tx,
            permit,
            status,
            "references",
            PurgePhase::References,
            Some(format!("reference:{table}")),
            None,
        );
    }
    if tx.execute(
        &format!("DELETE FROM memory_artifacts WHERE rowid IN (SELECT rowid FROM memory_artifacts WHERE agent_id=?1 AND NOT ({TRANSCRIPT_PROJECTION}) LIMIT ?2)"),
        Params::Positional(&[agent.into(), i64::from(limit).into()]),
    )?.changes != 0 {
        return set_progress(tx, permit, status, "references", PurgePhase::References, Some("reference:memory_artifacts".into()), None);
    }
    if tx.fts_purge_agent_page(agent, &mut turn)? {
        return set_progress(
            tx,
            permit,
            status,
            "references",
            PurgePhase::References,
            Some(FTS_CURSOR.into()),
            None,
        );
    }
    require_no_unplanned_artifacts(tx, agent)?;
    set_progress(
        tx,
        permit,
        status,
        "artifacts",
        PurgePhase::Artifacts,
        None,
        None,
    )
}

fn require_no_unplanned_artifacts(tx: &mut Tx<'_>, agent: &str) -> Result<()> {
    for table in [
        "memory_artifacts",
        "transcript_capture_jobs",
        "hook_transcript_uploads",
        "source_import_files",
        "source_import_jobs",
        "import_admission_ledger",
    ] {
        if !tx
            .query(
                &format!("SELECT 1 FROM {table} WHERE agent_id=?1 LIMIT 1"),
                Params::Positional(&[agent.into()]),
            )?
            .is_empty()
        {
            return Err(Error::Conflict(format!(
                "Agent purge requires artifact owner for {table}"
            )));
        }
    }
    Ok(())
}

fn purge_agent_keys(tx: &mut Tx<'_>, agent: &str, limit: u32) -> Result<bool> {
    let target = [agent.into()];
    if !tx.query(
        "SELECT 1 FROM api_keys p JOIN api_keys c ON c.parent_key_id=p.id WHERE p.agent_id=?1 AND c.agent_id IS NOT ?1 LIMIT 1",
        Params::Positional(&target),
    )?.is_empty() {
        return Err(Error::Conflict("Agent purge would invalidate another agent's credential".into()));
    }
    let changes = tx.execute(
        "DELETE FROM api_keys WHERE agent_id=?1 AND id IN (SELECT p.id FROM api_keys p WHERE p.agent_id=?1 AND NOT EXISTS (SELECT 1 FROM api_keys c WHERE c.parent_key_id=p.id) LIMIT ?2)",
        Params::Positional(&[agent.into(),i64::from(limit).into()]),
    )?.changes;
    if changes != 0 {
        return Ok(true);
    }
    if !tx
        .query(
            "SELECT 1 FROM api_keys WHERE agent_id=?1 LIMIT 1",
            Params::Positional(&target),
        )?
        .is_empty()
    {
        return Err(Error::Conflict(
            "Agent credential ancestry cannot be retired".into(),
        ));
    }
    Ok(false)
}

fn purge_graph_page(tx: &mut Tx<'_>, agent: &str, limit: u32) -> Result<Option<&'static str>> {
    for (table, ownership) in [
        ("ontology_contradictions", "agent_id=?1"),
        ("ontology_proposals", "agent_id=?1"),
        ("entity_dependency_history", "agent_id=?1"),
        ("entity_cooccurrence", "agent_id=?1"),
        ("entity_retrieval_stats", "agent_id=?1"),
        ("entity_communities", "agent_id=?1"),
        ("relations", OWNED_RELATIONS),
        ("entity_dependencies", "agent_id=?1"),
        ("epistemic_assertions", "agent_id=?1"),
        ("entity_attributes", "agent_id=?1"),
        ("entity_aspects", "agent_id=?1"),
        ("entity_aliases", "agent_id=?1"),
        ("skill_meta", "agent_id=?1"),
        ("task_meta", "agent_id=?1"),
        ("entities", "agent_id=?1"),
    ] {
        let check_dependents = matches!(
            table,
            "epistemic_assertions" | "entity_attributes" | "entity_aspects" | "entities"
        );
        let key = if check_dependents { "id" } else { "NULL AS id" };
        let page = tx.query(
            &format!("SELECT json_group_array(row) AS rows,json_group_array(id) AS ids,count(*) AS n FROM (SELECT rowid AS row,{key} FROM {table} WHERE {ownership} LIMIT ?2)"),
            Params::Positional(&[agent.into(), i64::from(limit).into()]),
        )?;
        if page.first("n").and_then(Value::as_i64) == Some(0) {
            continue;
        }
        let list = |name| page.first(name).cloned().ok_or(Error::AuthorityChanged);
        if check_dependents {
            require_no_foreign_graph_dependents(tx, table, agent, list("ids")?)?;
        }
        tx.execute(
            &format!("DELETE FROM {table} WHERE rowid IN (SELECT value FROM json_each(?2)) AND ({ownership})"),
            Params::Positional(&[agent.into(), list("rows")?]),
        )?;
        return Ok(Some(table));
    }
    Ok(None)
}

const GRAPH_DEPENDENCIES: &[(&str, &str, &str)] = &[
    (
        "epistemic_assertions",
        "epistemic_assertions",
        "supersedes_assertion_id",
    ),
    (
        "entity_attributes",
        "epistemic_assertions",
        "claim_attribute_id",
    ),
    ("entity_aspects", "entity_attributes", "aspect_id"),
    ("entity_aspects", "entity_dependencies", "aspect_id"),
    ("entities", "entity_aliases", "entity_id"),
    ("entities", "entity_aspects", "entity_id"),
    ("entities", "epistemic_assertions", "subject_entity_id"),
    ("entities", "entity_dependencies", "source_entity_id"),
    ("entities", "entity_dependencies", "target_entity_id"),
    ("entities", "task_meta", "entity_id"),
];

fn validate_purge_dependencies(tx: &mut Tx<'_>, agent: &str) -> Result<()> {
    let args = [agent.into()];
    for (query, reason) in [
        (
            "SELECT 1 FROM api_keys p JOIN api_keys c ON c.parent_key_id=p.id WHERE p.agent_id=?1 AND c.agent_id IS NOT ?1 LIMIT 1",
            "another agent's credential depends on this agent",
        ),
        (
            "WITH RECURSIVE rooted(id) AS (SELECT k.id FROM api_keys k WHERE k.agent_id=?1 AND NOT EXISTS (SELECT 1 FROM api_keys p WHERE p.id=k.parent_key_id AND p.agent_id=?1) UNION SELECT k.id FROM api_keys k JOIN rooted p ON p.id=k.parent_key_id WHERE k.agent_id=?1) SELECT 1 FROM api_keys k WHERE k.agent_id=?1 AND k.id NOT IN (SELECT id FROM rooted) LIMIT 1",
            "credential ancestry contains a cycle",
        ),
        (
            "SELECT 1 FROM import_admission_ledger WHERE agent_id IS NOT ?1 AND key IN (SELECT key FROM import_admission_ledger WHERE agent_id=?1)
             UNION ALL SELECT 1 FROM import_admission_ledger WHERE agent_id IS NOT ?1 AND original_path IN (SELECT original_path FROM import_admission_ledger WHERE agent_id=?1) LIMIT 1",
            "a managed import original is shared with another agent",
        ),
        (
            "SELECT 1 FROM source_import_files WHERE agent_id IS NOT ?1 AND managed_path IN (SELECT managed_path FROM source_import_files WHERE agent_id=?1 AND managed_path<>'') LIMIT 1",
            "a managed import file is shared with another agent",
        ),
        (
            "SELECT 1 FROM source_import_files f JOIN source_import_chunks c ON c.file_id=f.id WHERE f.agent_id=?1 AND c.agent_id IS NOT ?1 UNION ALL SELECT 1 FROM source_import_files f JOIN source_import_records r ON r.file_id=f.id WHERE f.agent_id=?1 AND r.agent_id IS NOT ?1 UNION ALL SELECT 1 FROM source_import_jobs j JOIN source_import_files f ON f.job_id=j.id WHERE j.agent_id=?1 AND f.agent_id IS NOT ?1 UNION ALL SELECT 1 FROM source_import_jobs j JOIN source_import_records r ON r.job_id=j.id WHERE j.agent_id=?1 AND r.agent_id IS NOT ?1 LIMIT 1",
            "an import has a dependency owned by another agent",
        ),
        (
            "SELECT 1 FROM dreaming_passes p JOIN dreaming_pass_classification_epochs e ON e.pass_id=p.id WHERE (p.agent_id=?1 AND e.agent_id IS NOT ?1) OR (e.agent_id=?1 AND p.agent_id IS NOT ?1) LIMIT 1",
            "a Dreaming pass is shared with another agent",
        ),
        (
            "SELECT 1 FROM transcript_capture_jobs WHERE agent_id=?1 AND session_key IS NULL AND session_id IN ('','session:') LIMIT 1",
            "a transcript capture has no canonical session; repair its missing session identity before retrying",
        ),
    ] {
        if !tx.query(query, Params::Positional(&args))?.is_empty() {
            return Err(Error::Conflict(format!("Agent purge blocked: {reason}")));
        }
    }
    for column in ["source_entity_id", "target_entity_id"] {
        if !tx.query(
            &format!("SELECT 1 FROM entities p JOIN relations ON relations.{column}=p.id WHERE p.agent_id=?1 AND NOT ({OWNED_RELATIONS}) LIMIT 1"),
            Params::Positional(&args),
        )?.is_empty() {
            return Err(Error::Conflict("Agent purge blocked: remove the cross-agent graph relation before retrying".into()));
        }
    }
    for &(parent, child, column) in GRAPH_DEPENDENCIES {
        if !tx.query(
            &format!("SELECT 1 FROM {parent} p JOIN {child} c ON c.{column}=p.id WHERE p.agent_id=?1 AND c.agent_id IS NOT ?1 LIMIT 1"),
            Params::Positional(&args),
        )?.is_empty() {
            return Err(Error::Conflict("Agent purge blocked: another agent's graph depends on this agent".into()));
        }
    }
    Ok(())
}

fn require_no_foreign_graph_dependents(
    tx: &mut Tx<'_>,
    parent: &str,
    agent: &str,
    ids: Value,
) -> Result<()> {
    for &(_, table, column) in GRAPH_DEPENDENCIES
        .iter()
        .filter(|(name, _, _)| *name == parent)
    {
        if !tx
            .query(
                &format!("SELECT 1 FROM {table} WHERE {column} IN (SELECT value FROM json_each(?1)) AND +agent_id IS NOT ?2 LIMIT 1"),
                Params::Positional(&[ids.clone(), agent.into()]),
            )?
            .is_empty()
        {
            return Err(Error::Conflict(
                "Agent graph erasure would modify another agent's row".into(),
            ));
        }
    }
    Ok(())
}

fn purge_board_page(tx: &mut Tx<'_>, agent: &str, limit: u32) -> Result<Option<&'static str>> {
    let args = [agent.into(), i64::from(limit).into()];
    for (table, owner) in [
        (
            "memory_artifacts",
            "source_kind='board_post' AND (agent_id=?1 OR EXISTS(SELECT 1 FROM board_posts p JOIN board_threads t ON t.id=p.thread_id WHERE (p.author_agent_id=?1 OR t.author_agent_id=?1) AND memory_artifacts.source_path='signet-board://thread/'||t.id||'/post/'||p.id))",
        ),
        (
            "board_projection_recipients",
            "recipient_agent_id=?1 OR EXISTS(SELECT 1 FROM board_posts p WHERE p.id=post_id AND p.author_agent_id=?1)",
        ),
        ("board_reads", "agent_id=?1"),
        ("board_notices", "agent_id=?1"),
        (
            "board_thread_tags",
            "thread_id IN (SELECT id FROM board_threads WHERE author_agent_id=?1)",
        ),
    ] {
        let changed = tx.execute(
            &format!("DELETE FROM {table} WHERE rowid IN (SELECT rowid FROM {table} WHERE {owner} LIMIT ?2)"),
            Params::Positional(&args),
        )?.changes;
        if changed != 0 {
            return Ok(Some(table));
        }
    }
    let posts = tx.query(
        "DELETE FROM board_posts WHERE rowid IN (SELECT rowid FROM board_posts WHERE author_agent_id=?1 LIMIT ?2) RETURNING thread_id",
        Params::Positional(&args),
    )?;
    if !posts.is_empty() {
        let threads: std::collections::BTreeSet<_> = (0..posts.len())
            .map(|index| {
                posts
                    .value(index, "thread_id")
                    .and_then(Value::as_str)
                    .ok_or(Error::AuthorityChanged)
            })
            .collect::<Result<_>>()?;
        for thread in threads {
            tx.execute(
                "UPDATE board_threads SET post_count=(SELECT COUNT(*) FROM board_posts WHERE thread_id=?1),last_post_at=COALESCE((SELECT MAX(created_at) FROM board_posts WHERE thread_id=?1),created_at) WHERE id=?1",
                Params::Positional(&[thread.into()]),
            )?;
            tx.execute(
                "DELETE FROM board_threads WHERE id=?1 AND post_count=0 AND title='[removed]' AND status='archived'
                 AND EXISTS(SELECT 1 FROM agent_purge_progress p WHERE p.agent_id=board_threads.author_agent_id AND p.phase='complete')",
                Params::Positional(&[thread.into()]),
            )?;
        }
        return Ok(Some("board_posts"));
    }
    let changed = tx.execute(
        "UPDATE board_posts SET projected_at=NULL,lease_token=NULL,lease_expires_at=NULL,settled_request_id=NULL,
         lease_generation=lease_generation+1,projection_next_attempt_at=NULL,projection_error=NULL
         WHERE rowid IN (SELECT p.rowid FROM board_posts p JOIN board_threads t ON t.id=p.thread_id
            WHERE t.author_agent_id=?1 AND (p.projected_at IS NOT NULL OR p.lease_token IS NOT NULL OR p.projection_next_attempt_at IS NOT NULL) LIMIT ?2)",
        Params::Positional(&args),
    )?.changes;
    if changed != 0 {
        return Ok(Some("board_posts"));
    }
    for (table, owner, empty, redact) in [
        (
            "board_threads",
            "author_agent_id=?1",
            "NOT EXISTS(SELECT 1 FROM board_posts p WHERE p.thread_id=board_threads.id)",
            "title='[removed]',author_session_key=NULL,author_harness=NULL,source_message_id=NULL,status='archived',pinned=0",
        ),
        (
            "board_topics",
            "created_by_agent_id=?1",
            "NOT EXISTS(SELECT 1 FROM board_threads t WHERE t.topic_slug=board_topics.slug)",
            "title=NULL,description=NULL",
        ),
    ] {
        let changed = tx.execute(
            &format!("DELETE FROM {table} WHERE rowid IN (SELECT rowid FROM {table} WHERE {owner} AND {empty} LIMIT ?2)"),
            Params::Positional(&args),
        )?.changes;
        if changed != 0 {
            return Ok(Some(table));
        }
        let retained = if table == "board_threads" {
            "title IS NOT '[removed]' OR author_session_key IS NOT NULL OR author_harness IS NOT NULL OR source_message_id IS NOT NULL OR status<>'archived' OR pinned<>0"
        } else {
            "title IS NOT NULL OR description IS NOT NULL"
        };
        let changed = tx.execute(
            &format!("UPDATE {table} SET {redact} WHERE rowid IN (SELECT rowid FROM {table} WHERE {owner} AND ({retained}) LIMIT ?2)"),
            Params::Positional(&args),
        )?.changes;
        if changed != 0 {
            return Ok(Some(table));
        }
    }
    Ok(None)
}

fn purge_scoped_vector_page(
    tx: &mut Tx<'_>,
    agent: &str,
    limit: u32,
) -> Result<Option<&'static str>> {
    use crate::maintenance_contract::MaintenanceProjection;
    for (table, projection) in [
        ("embeddings", MaintenanceProjection::Embeddings),
        (
            "embeddings_staging",
            MaintenanceProjection::EmbeddingsStaging,
        ),
    ] {
        if tx
            .query(
                "SELECT 1 FROM sqlite_schema WHERE name=?1 AND type='table'",
                Params::Positional(&[table.into()]),
            )?
            .is_empty()
        {
            continue;
        }
        let rows = tx.query(
            &format!("SELECT id FROM {table} WHERE agent_id=?1 LIMIT ?2"),
            Params::Positional(&[agent.into(), i64::from(limit).into()]),
        )?;
        if rows.is_empty() {
            continue;
        }
        let ids = rows
            .rows
            .iter()
            .map(|row| {
                row.first()
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .ok_or(Error::AuthorityChanged)
            })
            .collect::<Result<Vec<_>>>()?;
        crate::isolation_shards::delete_projection_vectors_in_tx(tx, &ids, &projection)?;
        tx.execute(
            &format!(
                "DELETE FROM {table} WHERE +agent_id=?1 AND id IN (SELECT value FROM json_each(?2))"
            ),
            Params::Positional(&[agent.into(), serde_json::json!(ids).to_string().into()]),
        )?;
        return Ok(Some(table));
    }
    if crate::isolation_shards::retire_empty_vector_partition_in_tx(tx, agent, limit)? {
        return Ok(Some("vector_shard_keys"));
    }
    Ok(None)
}

fn purge_evidence_page(
    tx: &mut Tx<'_>,
    permit: &Permit,
    status: PurgeStatus,
    limit: u32,
) -> Result<PurgeProgress> {
    let agent = agent_only(permit)?;
    let mut turn = RepairTurn::new(tx, i64::from(limit), PURGE_TURN)?;
    let mut cursor = None;
    let summaries = tx.query(
        "SELECT id,project,compartment_id FROM session_summaries WHERE agent_id=?1 ORDER BY id LIMIT ?2",
        Params::Positional(&[agent.into(), i64::from(limit.min(PAGE_ROWS)).into()]),
    )?;
    for index in (0..summaries.len()).take_while(|_| turn.take()) {
        let id = summaries
            .value(index, "id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        let child = permit.authorize_agent_erasure_in_tx(
            tx,
            row_scope(agent, &summaries, index),
            &status.job_id,
            status.generation,
        )?;
        crate::memory_lineage::purge_summary_in_tx(
            tx,
            &child,
            &SummaryDeletion {
                summary_id: id.into(),
            },
        )?;
        cursor = Some(format!("summary:{:x}", sha2::Sha256::digest(id.as_bytes())));
    }
    if summaries.is_empty() {
        let witness = permit.authorize_agent_erasure_in_tx(
            tx,
            permit.scope()?.clone(),
            &status.job_id,
            status.generation,
        )?;
        for (kind, sql) in [
            (
                "memory",
                "SELECT id FROM memories WHERE agent_id=?1 LIMIT ?2",
            ),
            (
                "cold",
                "SELECT DISTINCT memory_id AS id FROM memories_cold WHERE agent_id=?1 LIMIT ?2",
            ),
        ] {
            while turn.has_work() {
                let page = tx.query(
                    sql,
                    Params::Positional(&[agent.into(), turn.remaining().min(MEMORY_ROWS).into()]),
                )?;
                let ids = page
                    .rows
                    .iter()
                    .map(|row| {
                        row.first()
                            .and_then(Value::as_str)
                            .ok_or(Error::AuthorityChanged)
                    })
                    .collect::<Result<Vec<_>>>()?;
                let Some(last) = ids.last() else { break };
                erase_agent_memories_in_tx(tx, &witness, &ids)?;
                turn.spend(ids.len() as i64);
                cursor = Some(format!("{kind}:{last}"));
            }
        }
    }
    let (phase_db, phase) = if cursor.is_some() {
        ("authored_evidence", PurgePhase::AuthoredEvidence)
    } else {
        ("sources", PurgePhase::Sources)
    };
    set_progress(tx, permit, status, phase_db, phase, cursor, None)
}

fn authorize_fail(tx: &mut Tx<'_>, permit: &Permit, input: &FailAgentPurgePayload) -> Result<()> {
    if input.reason.trim().is_empty() || input.reason.len() > 1024 {
        return Err(Error::Invalid("Invalid agent purge failure".into()));
    }
    exact_progress(tx, permit, &input.job_id, input.generation)?;
    Ok(())
}

fn fail_purge(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &FailAgentPurgePayload,
) -> Result<PurgeProgress> {
    let status = exact_progress(tx, permit, &input.job_id, input.generation)?;
    if matches!(status.phase, PurgePhase::Failed | PurgePhase::Complete) {
        return Err(Error::AuthorityChanged);
    }
    let updated = tx.execute(
        "UPDATE org_jobs SET status='incomplete',error=?2,finished_at=?3,
         progress_json=json_set(progress_json,'$.resumePhase',(SELECT phase FROM agent_purge_progress WHERE job_id=?1))
         WHERE id=?1 AND status='running'",
        Params::Positional(&[input.job_id.as_str().into(), input.reason.as_str().into(), permit.now().into()]),
    )?;
    if updated.changes != 1 {
        return Err(Error::AuthorityChanged);
    }
    let cursor = status.cursor.clone();
    audit_agent(tx, permit, "agent.purge_incomplete", agent_only(permit)?)?;
    set_progress(
        tx,
        permit,
        status,
        "failed",
        PurgePhase::Failed,
        cursor,
        Some(input.reason.clone()),
    )
}

fn set_progress(
    tx: &mut Tx<'_>,
    permit: &Permit,
    status: PurgeStatus,
    phase_db: &str,
    phase: PurgePhase,
    cursor: Option<String>,
    error: Option<String>,
) -> Result<PurgeProgress> {
    tx.execute(
        "UPDATE agent_purge_progress SET phase=?2,cursor=?3,error=?4,updated_at=?5 WHERE agent_id=?1",
        Params::Positional(&[agent_only(permit)?.into(), phase_db.into(), cursor.as_deref().into(), error.as_deref().into(), permit.now().into()]),
    )?;
    Ok(PurgeProgress {
        job_id: status.job_id,
        generation: status.generation,
        phase,
        cursor,
        artifacts: Vec::new(),
        error,
    })
}

#[derive(serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentPurgeRecoveryRead {
    pub principal: crate::maintenance_contract::MaintenancePrincipal,
}

#[derive(serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentPurgeRetryRead {
    pub principal: crate::isolation_contract::IsolationPrincipal,
    pub agent_id: String,
    pub now: String,
}

#[derive(serde::Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentPurgeRecoveryRow {
    agent_id: String,
    job_id: String,
    generation: u64,
    cursor: Option<String>,
}

#[derive(serde::Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentPurgeRetryPlan {
    job_id: String,
    phase: PurgePhase,
    remove_roster: bool,
}

pub fn recovery_checkpoints(
    tx: &mut Tx<'_>,
    input: &AgentPurgeRecoveryRead,
) -> Result<Vec<AgentPurgeRecoveryRow>> {
    input.principal.require_workspace()?;
    let rows = tx.query(
        "SELECT p.agent_id,p.job_id,p.generation,p.cursor
         FROM org_jobs j JOIN agent_purge_progress p ON p.job_id=j.id
         WHERE j.kind='agent_purge' AND j.status='running' AND p.phase NOT IN ('complete','failed')
           AND json_extract(j.params_json,'$.agentId')=p.agent_id
         ORDER BY j.created_at,j.id LIMIT 2",
        Params::None,
    )?;
    (0..rows.len())
        .map(|index| {
            let text = |column| {
                rows.value(index, column)
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            };
            Ok(AgentPurgeRecoveryRow {
                agent_id: text("agent_id").ok_or(Error::AuthorityChanged)?,
                job_id: text("job_id").ok_or(Error::AuthorityChanged)?,
                generation: rows
                    .value(index, "generation")
                    .and_then(Value::as_i64)
                    .and_then(|value| u64::try_from(value).ok())
                    .filter(|value| *value > 0)
                    .ok_or(Error::AuthorityChanged)?,
                cursor: text("cursor"),
            })
        })
        .collect()
}

pub fn retry_plan(
    tx: &mut Tx<'_>,
    input: &AgentPurgeRetryRead,
) -> Result<Option<AgentPurgeRetryPlan>> {
    use crate::isolation_authorization::{require_permission, require_principal_in_tx};
    use crate::isolation_contract::{IsolationPermission, IsolationPrincipal};
    if !matches!(
        input.principal,
        IsolationPrincipal::User { .. }
            | IsolationPrincipal::Local { .. }
            | IsolationPrincipal::Legacy { .. }
    ) || input.agent_id.trim().is_empty()
        || input.agent_id.len() > 4096
    {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    let actor = require_principal_in_tx(tx, &input.principal, Some(&input.now))?;
    require_permission(&actor, IsolationPermission::Admin)?;
    let organization = organization_agent_in_tx(tx)?.is_some();
    if actor.bound_agent_id().is_some()
        || actor.allowed_projects().is_some()
        || (organization && actor.user_id().is_none())
        || (!organization && !actor.unscoped_personal())
    {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    let rows = tx.query(
        "SELECT p.job_id,p.phase,json_extract(j.params_json,'$.removeRoster') AS remove_roster
         FROM agent_purge_progress p JOIN org_jobs j ON j.id=p.job_id
         WHERE p.agent_id=?1 AND j.kind='agent_purge' AND json_extract(j.params_json,'$.agentId')=p.agent_id",
        Params::Positional(&[input.agent_id.as_str().into()]),
    )?;
    if rows.is_empty() {
        return Ok(None);
    }
    Ok(Some(AgentPurgeRetryPlan {
        job_id: rows
            .first("job_id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?
            .into(),
        phase: parse_phase(
            rows.first("phase")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)?,
        )?,
        remove_roster: match rows.first("remove_roster").and_then(Value::as_i64) {
            Some(0) => false,
            Some(1) => true,
            _ => return Err(Error::AuthorityChanged),
        },
    }))
}

fn validate_job_id(job: &str) -> Result<()> {
    if job.trim().is_empty() || job.len() > 4096 {
        return Err(Error::Invalid("Invalid purge job id".into()));
    }
    Ok(())
}

fn authorize_purge_status(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ReadAgentPurgePayload,
) -> Result<()> {
    agent_only(permit)?;
    validate_job_id(&input.job_id)
}

fn purge_status(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ReadAgentPurgePayload,
) -> Result<Option<PurgeStatus>> {
    let scope = permit.scope()?;
    let progress = tx.query(
        "SELECT p.generation,p.phase,p.cursor,p.error,CASE WHEN p.phase='complete' THEN json_extract(j.progress_json,'$.rows') END AS rows
         FROM agent_purge_progress p LEFT JOIN org_jobs j ON p.job_id=j.id WHERE p.agent_id=? AND p.job_id=?",
        Params::Positional(&[scope.agent_id.as_str().into(), input.job_id.as_str().into()]),
    )?;
    if progress.is_empty() {
        return Ok(None);
    }
    let generation = read_generation(&progress)?;
    let text = |name| progress.first(name).and_then(Value::as_str);
    Ok(Some(PurgeStatus {
        job_id: input.job_id.clone(),
        generation,
        phase: parse_phase(text("phase").unwrap_or_default())?,
        cursor: text("cursor").map(str::to_owned),
        error: text("error").map(str::to_owned),
        rows: text("rows")
            .map(serde_json::from_str)
            .transpose()
            .map_err(|_| Error::Invalid("Invalid purge row receipt".into()))?,
    }))
}

fn read_generation(progress: &crate::Rows) -> Result<u64> {
    progress
        .first("generation")
        .and_then(Value::as_i64)
        .and_then(|value| u64::try_from(value).ok())
        .filter(|value| *value > 0)
        .ok_or_else(|| Error::Invalid("Invalid purge generation".into()))
}

fn parse_phase(value: &str) -> Result<PurgePhase> {
    Ok(match value {
        "fenced" => PurgePhase::Fenced,
        "authored_evidence" => PurgePhase::AuthoredEvidence,
        "transcripts" => PurgePhase::Transcripts,
        "sources" => PurgePhase::Sources,
        "references" => PurgePhase::References,
        "artifacts" => PurgePhase::Artifacts,
        "complete" => PurgePhase::Complete,
        "failed" => PurgePhase::Failed,
        _ => return Err(Error::Invalid("Invalid purge phase".into())),
    })
}

pub(crate) fn register_legacy_agent_in_tx(
    tx: &mut Tx<'_>,
    scope: &DomainScope,
    now: &str,
) -> Result<ChangedRows> {
    if crate::isolation_authorization::organization_agent_in_tx(tx)?.is_some() {
        return Ok(ChangedRows { changed: 0 });
    }
    crate::domain_authority::require_writable_agent_in_tx(tx, scope)?;
    let written = tx.execute(
        "INSERT INTO agents(id,name,read_policy,created_at,updated_at)
         VALUES (?1,?1,'isolated',?2,?2) ON CONFLICT(id) DO NOTHING",
        Params::Positional(&[scope.agent_id.as_str().into(), now.into()]),
    )?;
    Ok(ChangedRows {
        changed: written.changes as u32,
    })
}

fn authorize_legacy_registration(
    tx: &mut Tx<'_>,
    permit: &Permit,
    _: &EnsureLegacyAgentRegistrationPayload,
) -> Result<()> {
    agent_only(permit)?;
    crate::domain_authority::require_writable_agent_in_tx(tx, permit.scope()?)
}

fn register_legacy_agent(
    tx: &mut Tx<'_>,
    permit: &Permit,
    _: &EnsureLegacyAgentRegistrationPayload,
) -> Result<ChangedRows> {
    register_legacy_agent_in_tx(tx, permit.scope()?, permit.now())
}

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
    domain_registration!(
        Write,
        DomainWriteOperation,
        EnsureLegacyAgentRegistration,
        ChangedRows,
        "agent_registration",
        authorize_legacy_registration,
        register_legacy_agent
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        SetAgentArchived,
        AgentArchive,
        "agent_remove",
        authorize_archive,
        set_archived
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        ArchiveAndRemoveAgent,
        AgentRemovalResult,
        "agent_remove",
        authorize_remove,
        archive_and_remove
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        BeginAgentPurge,
        PurgeProgress,
        "operator_job",
        authorize_begin,
        begin_purge
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        NextAgentPurge,
        PurgeProgress,
        "operator_job",
        authorize_next,
        next_purge
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        FinishAgentPurge,
        PurgeProgress,
        "operator_job",
        authorize_finish,
        acknowledge_artifact
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        FailAgentPurge,
        PurgeProgress,
        "operator_job",
        authorize_fail,
        fail_purge
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RetainMemoryPage,
        RetentionPageResult,
        "agent_remove",
        crate::jobs::authorize_job_retention,
        crate::jobs::retain_job_page
    ),
    domain_registration!(
        Read,
        DomainReadOperation,
        ReadAgentPurge,
        Option<PurgeStatus>,
        "operator_job",
        authorize_purge_status,
        purge_status
    ),
];
