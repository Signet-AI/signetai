use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Result};

pub(crate) fn authorize_set_agent_archived(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SetAgentArchivedPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn set_agent_archived(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SetAgentArchivedPayload,
) -> Result<AgentArchive> {
    Err(Error::Unsupported("agent.setArchived".into()))
}

pub(crate) fn authorize_archive_and_remove_agent(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ArchiveAndRemoveAgentPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn archive_and_remove_agent(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ArchiveAndRemoveAgentPayload,
) -> Result<AgentArchive> {
    Err(Error::Unsupported("agent.archiveAndRemove".into()))
}

pub(crate) fn authorize_begin_agent_purge(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &BeginAgentPurgePayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn begin_agent_purge(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &BeginAgentPurgePayload,
) -> Result<PurgeProgress> {
    Err(Error::Unsupported("agent.purgeBegin".into()))
}

pub(crate) fn authorize_next_agent_purge(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &NextAgentPurgePayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn next_agent_purge(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &NextAgentPurgePayload,
) -> Result<PurgeProgress> {
    Err(Error::Unsupported("agent.purgeNext".into()))
}

pub(crate) fn authorize_finish_agent_purge(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &FinishAgentPurgePayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn finish_agent_purge(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &FinishAgentPurgePayload,
) -> Result<PurgeProgress> {
    Err(Error::Unsupported("agent.purgeFinish".into()))
}

pub(crate) fn authorize_fail_agent_purge(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &FailAgentPurgePayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn fail_agent_purge(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &FailAgentPurgePayload,
) -> Result<PurgeProgress> {
    Err(Error::Unsupported("agent.purgeFail".into()))
}

pub(crate) fn authorize_read_agent_purge(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ReadAgentPurgePayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn read_agent_purge(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ReadAgentPurgePayload,
) -> Result<Option<PurgeProgress>> {
    Err(Error::Unsupported("agent.purgeStatus".into()))
}

pub(crate) fn authorize_retain_memory_page(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RetainMemoryPagePayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn retain_memory_page(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RetainMemoryPagePayload,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("memory.retentionPage".into()))
}
