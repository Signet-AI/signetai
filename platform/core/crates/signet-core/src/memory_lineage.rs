use crate::Result;
use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_parent::parent_kernels;
use crate::domain_types::*;
use crate::executor::Tx;

parent_kernels! {
    "memory.commitCompaction", commit_memory_compaction_in_tx, CommitMemoryCompactionPayload, bool, "memory.commitCompaction";
    "lineage.link", link_premises_in_tx, EvidenceLink, ChangedRows, "link_premises";
    "lineage.temporal", write_temporal_in_tx, TemporalMemory, ChangedRows, "write_temporal";
    "lineage.deleteSource", delete_source_lineage_in_tx, SourceDeletion, DomainProgress, "delete_source_lineage";
    "lineage.detachTranscript", detach_transcript_in_tx, TranscriptDeletion, DomainProgress, "detach_transcript";
    "memory.purge", purge_memory_in_tx, MemoryVersion, ChangedRows, "purge_memory";
    "memory.purgeCold", purge_cold_memory_in_tx, MemoryVersion, ChangedRows, "purge_cold_memory";
    "lineage.purgeSummary", purge_summary_in_tx, SummaryDeletion, ChangedRows, "purge_summary";
}

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
    domain_registration!(InvalidateMemoryLineage, ChangedRows, "memory_lineage"),
    domain_registration!(RecordSessionCandidates, ChangedRows, "memory_lineage"),
    domain_registration!(TrackSessionFts, ChangedRows, "memory_lineage"),
    domain_registration!(RecordSessionFeedback, ChangedRows, "memory_lineage"),
    domain_registration!(SaveAggregateMemory, AggregateSaveResult, "memory_lineage"),
    domain_registration!(CommitMemoryCompaction, bool, "session_compaction_summary"),
    domain_registration!(
        PurgeAuthoredMemoryPage,
        AuthoredPurgeProgress,
        "organization_memory_purge"
    ),
];
