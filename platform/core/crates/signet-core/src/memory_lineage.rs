use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Result};

pub fn commit_memory_compaction_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &CommitMemoryCompactionPayload,
) -> Result<MemoryRevision> {
    Err(Error::Unsupported("memory.commitCompaction".into()))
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
    _input: &SummaryDeletion,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("purge_summary".into()))
}

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
    domain_registration!(InvalidateMemoryLineage, ChangedRows, "memory_lineage"),
    domain_registration!(RecordSessionCandidates, ChangedRows, "memory_lineage"),
    domain_registration!(TrackSessionFts, ChangedRows, "memory_lineage"),
    domain_registration!(RecordSessionFeedback, ChangedRows, "memory_lineage"),
    domain_registration!(SaveAggregateMemory, MemorySaved, "memory_lineage"),
    domain_registration!(
        CommitMemoryCompaction,
        MemoryRevision,
        "session_compaction_summary"
    ),
    domain_registration!(
        PurgeAuthoredMemoryPage,
        AuthoredPurgeProgress,
        "organization_memory_purge"
    ),
];
