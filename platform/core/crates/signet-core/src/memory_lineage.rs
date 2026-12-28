use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Result};

pub(crate) fn authorize_invalidate_memory_lineage(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &InvalidateMemoryLineagePayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn invalidate_memory_lineage(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &InvalidateMemoryLineagePayload,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("lineage.invalidate".into()))
}

pub(crate) fn authorize_record_session_candidates(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecordSessionCandidatesPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn record_session_candidates(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecordSessionCandidatesPayload,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("lineage.recordSessionCandidates".into()))
}

pub(crate) fn authorize_track_session_fts(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &TrackSessionFtsPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn track_session_fts(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &TrackSessionFtsPayload,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("lineage.trackFts".into()))
}

pub(crate) fn authorize_record_session_feedback(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecordSessionFeedbackPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn record_session_feedback(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecordSessionFeedbackPayload,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("lineage.sessionFeedback".into()))
}

pub(crate) fn authorize_save_aggregate_memory(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SaveAggregateMemoryPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn save_aggregate_memory(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SaveAggregateMemoryPayload,
) -> Result<MemorySaved> {
    Err(Error::Unsupported("memory.saveAggregate".into()))
}

pub(crate) fn authorize_commit_memory_compaction(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &CommitMemoryCompactionPayload,
) -> Result<()> {
    Ok(())
}

pub fn commit_memory_compaction_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &CommitMemoryCompactionPayload,
) -> Result<MemoryRevision> {
    Err(Error::Unsupported("memory.commitCompaction".into()))
}

pub(crate) fn authorize_purge_authored_memory_page(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &PurgeAuthoredMemoryPagePayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn purge_authored_memory_page(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &PurgeAuthoredMemoryPagePayload,
) -> Result<AuthoredPurgeProgress> {
    Err(Error::Unsupported("memory.purgeAuthoredPage".into()))
}

pub fn link_premises_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &EvidenceLink,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("link_premises".into()))
}

pub fn write_temporal_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &TemporalMemory,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("write_temporal".into()))
}

pub fn delete_source_lineage_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SourceDeletion,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("delete_source_lineage".into()))
}

pub fn detach_transcript_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &TranscriptDeletion,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("detach_transcript".into()))
}

pub fn purge_memory_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &MemoryVersion,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("purge_memory".into()))
}

pub fn purge_cold_memory_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &MemoryVersion,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("purge_cold_memory".into()))
}

pub fn purge_summary_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ThreadNode,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("purge_summary".into()))
}
