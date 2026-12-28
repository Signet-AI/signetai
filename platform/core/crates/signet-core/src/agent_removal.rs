use crate::domain_authority::Permit;
use crate::domain_contract::{DomainRegistration, ReadAgentPurgePayload, domain_registration};
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Params, Result, Value};

fn authorize_purge_status(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    input: &ReadAgentPurgePayload,
) -> Result<()> {
    if input.job_id.is_empty() || input.job_id.len() > 4096 {
        return Err(Error::Invalid("Invalid purge job id".into()));
    }
    Ok(())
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
    _: &mut Tx<'_>,
    permit: &Permit,
    _: &EnsureLegacyAgentRegistrationPayload,
) -> Result<()> {
    let scope = permit.scope()?;
    if scope.project.is_some() || scope.compartment_id.is_some() || scope.session_key.is_some() {
        return Err(Error::Invalid(
            "Agent registration requires an agent-only target".into(),
        ));
    }
    Ok(())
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
    domain_registration!(SetAgentArchived, AgentArchive, "agent_remove"),
    domain_registration!(ArchiveAndRemoveAgent, AgentRemovalResult, "agent_remove"),
    domain_registration!(BeginAgentPurge, PurgeProgress, "operator_job"),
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
