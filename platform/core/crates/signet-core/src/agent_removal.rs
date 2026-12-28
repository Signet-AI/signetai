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
) -> Result<Option<PurgeProgress>> {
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
    let files = tx.query(
        "SELECT artifact_key,kind,path FROM agent_purge_artifacts WHERE job_id=? AND generation=? AND removed_at IS NULL ORDER BY artifact_key",
        Params::Positional(&[input.job_id.as_str().into(), i64::try_from(generation).map_err(|_| Error::Invalid("Invalid purge generation".into()))?.into()]),
    )?;
    let artifacts = (0..files.len())
        .map(|index| {
            let field = |name| {
                files
                    .value(index, name)
                    .and_then(Value::as_str)
                    .ok_or_else(|| Error::Invalid("Invalid purge artifact".into()))
            };
            let kind = match field("kind")? {
                "generated_head" => PurgeArtifactKind::GeneratedHead,
                "capture_audit" => PurgeArtifactKind::CaptureAudit,
                "capture_staging" => PurgeArtifactKind::CaptureStaging,
                "transcript" => PurgeArtifactKind::Transcript,
                "source" => PurgeArtifactKind::Source,
                "runtime_cache" => PurgeArtifactKind::RuntimeCache,
                _ => return Err(Error::Invalid("Invalid purge artifact kind".into())),
            };
            Ok(PurgeArtifact {
                key: field("artifact_key")?.into(),
                kind,
                path: field("path")?.into(),
            })
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(Some(PurgeProgress {
        job_id: input.job_id.clone(),
        generation,
        phase,
        cursor: text("cursor").map(str::to_owned),
        artifacts,
        error: text("error").map(str::to_owned),
    }))
}

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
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
        Option<PurgeProgress>,
        "operator_job",
        authorize_purge_status,
        purge_status
    ),
];
