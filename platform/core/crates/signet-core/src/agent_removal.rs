use crate::domain_authority::Permit;
use crate::domain_contract::{
    ArchiveAndRemoveAgentPayload, BeginAgentPurgePayload, DomainRegistration,
    ReadAgentPurgePayload, SetAgentArchivedPayload, domain_registration,
};
use crate::domain_types::*;
use crate::executor::Tx;
use crate::isolation_authorization::organization_agent_in_tx;
use crate::isolation_contract::IsolationErrorCode;
use crate::{Error, Params, Result, Value};

fn agent_only(permit: &Permit) -> Result<&str> {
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
    if input.archived
        && (row.first("kind").and_then(Value::as_str) == Some("organization")
            || organization_agent_in_tx(tx)?.as_deref() == Some(id))
    {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    Ok(())
}

fn audit_agent(tx: &mut Tx<'_>, permit: &Permit, action: &str, id: &str) -> Result<()> {
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    if !actor.organization_mode() {
        return Ok(());
    }
    tx.execute(
        "INSERT INTO audit_events(id,at,actor_user_id,actor_credential,action,target_kind,target_id,outcome,detail_json)
         VALUES ('aud_'||lower(hex(randomblob(16))),?,?,?,?, 'agent',?,'ok','null')",
        Params::Positional(&[
            permit.now().into(),
            actor.user_id().into(),
            actor.credential().into(),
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
    tx.execute(
        "UPDATE agents SET archived_at=?,updated_at=? WHERE id=?",
        Params::Positional(&[input.archived.then_some(now).into(), now.into(), id.into()]),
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

fn archive_and_remove(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ArchiveAndRemoveAgentPayload,
) -> Result<AgentRemovalResult> {
    let id = agent_only(permit)?;
    if tx
        .query(
            "SELECT 1 FROM agents WHERE id=?",
            Params::Positional(&[id.into()]),
        )?
        .is_empty()
    {
        return Ok(AgentRemovalResult {
            status: AgentRemovalStatus::NotFound,
            mode: None,
            rows: None,
        });
    }
    let now = permit.now();
    let changed_by = input.changed_by.as_str();
    install_fence(tx, id, &format!("legacy-archive:{id}"), now)?;
    let metadata = serde_json::json!({ "agentId": id, "mode": "archive" }).to_string();
    let reason = input
        .reason
        .clone()
        .unwrap_or_else(|| format!("agent {id} archived"));
    let mut rows = std::collections::BTreeMap::new();
    let mut count = |key: &str, changes: u64| {
        if changes > 0 {
            rows.insert(key.to_owned(), changes);
        }
    };
    count("memory_history.archived", tx.execute(
        "INSERT INTO memory_history(id,memory_id,event,changed_by,reason,metadata,created_at,actor_type)
         SELECT lower(hex(randomblob(16))),id,'archived',?2,?3,?4,?5,'operator' FROM memories
         WHERE agent_id=?1 AND COALESCE(visibility,'global')<>'archived'",
        Params::Positional(&[id.into(), changed_by.into(), reason.into(), metadata.into(), now.into()]),
    )?.changes);
    count("memories", tx.execute(
        "UPDATE memories SET visibility='archived',updated_at=?2,updated_by=?3,version=version+1
         WHERE agent_id=?1 AND COALESCE(visibility,'global')<>'archived'",
        Params::Positional(&[id.into(), now.into(), changed_by.into()]),
    )?.changes);
    for table in [
        "entities",
        "entity_aspects",
        "entity_attributes",
        "entity_dependencies",
    ] {
        count(table, tx.execute(
            &format!("UPDATE {table} SET status='archived',archived_at=?2,archived_by=?3,archive_reason='agent archived',updated_at=?2 WHERE agent_id=?1 AND status='active'"),
            Params::Positional(&[id.into(), now.into(), changed_by.into()]),
        )?.changes);
    }
    count(
        "classification_assignments",
        tx.execute(
            "DELETE FROM classification_assignments WHERE agent_id=?",
            Params::Positional(&[id.into()]),
        )?
        .changes,
    );
    count(
        "agents",
        tx.execute(
            "DELETE FROM agents WHERE id=?",
            Params::Positional(&[id.into()]),
        )?
        .changes,
    );
    Ok(AgentRemovalResult {
        status: AgentRemovalStatus::Removed,
        mode: Some(AgentRemovalMode::Archive),
        rows: Some(rows),
    })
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
        || (organization.is_none() && !actor.local())
    {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    let fenced = tx.query(
        "SELECT job_id FROM agent_purge_progress WHERE agent_id=?",
        Params::Positional(&[agent.into()]),
    )?;
    if let Some(job) = fenced.first("job_id").and_then(Value::as_str) {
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
    install_fence(tx, agent, job, now)?;
    let plan =
        serde_json::json!({ "agentId": agent, "removeRoster": input.remove_roster }).to_string();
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

fn validate_job_id(job: &str) -> Result<()> {
    if job.trim().is_empty() || job.len() > 4096 {
        return Err(Error::Invalid("Invalid purge job id".into()));
    }
    Ok(())
}

fn authorize_purge_status(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    input: &ReadAgentPurgePayload,
) -> Result<()> {
    validate_job_id(&input.job_id)
}

fn purge_status(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ReadAgentPurgePayload,
) -> Result<Option<PurgeStatus>> {
    let scope = permit.scope()?;
    let progress = tx.query(
        "SELECT generation, phase, cursor, error FROM agent_purge_progress WHERE agent_id=? AND job_id=?",
        Params::Positional(&[scope.agent_id.as_str().into(), input.job_id.as_str().into()]),
    )?;
    if progress.is_empty() {
        return Ok(None);
    }
    let generation = progress
        .first("generation")
        .and_then(Value::as_i64)
        .and_then(|value| u64::try_from(value).ok())
        .filter(|value| *value > 0)
        .ok_or_else(|| Error::Invalid("Invalid purge generation".into()))?;
    let text = |name| progress.first(name).and_then(Value::as_str);
    let phase = match text("phase") {
        Some("fenced") => PurgePhase::Fenced,
        Some("authored_evidence") => PurgePhase::AuthoredEvidence,
        Some("transcripts") => PurgePhase::Transcripts,
        Some("sources") => PurgePhase::Sources,
        Some("references") => PurgePhase::References,
        Some("artifacts") => PurgePhase::Artifacts,
        Some("complete") => PurgePhase::Complete,
        Some("failed") => PurgePhase::Failed,
        _ => return Err(Error::Invalid("Invalid purge phase".into())),
    };
    Ok(Some(PurgeStatus {
        job_id: input.job_id.clone(),
        generation,
        phase,
        cursor: text("cursor").map(str::to_owned),
        error: text("error").map(str::to_owned),
    }))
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
    domain_registration!(NextAgentPurge, PurgeProgress, "operator_job"),
    domain_registration!(FinishAgentPurge, PurgeProgress, "operator_job"),
    domain_registration!(FailAgentPurge, PurgeProgress, "operator_job"),
    domain_registration!(RetainMemoryPage, RetentionPageResult, "agent_remove"),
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
