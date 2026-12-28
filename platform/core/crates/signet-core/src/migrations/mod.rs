use crate::error::Result;
use crate::storage::Connection;

mod agent_write_fence;
mod range_a;
mod range_b;
mod range_c;
mod range_d;
mod v197_workspace_ordering;
mod v198_telemetry_export_keysets;
pub mod v199_integrity_checkpoints;
mod v200_capture_job_lifecycle;
mod v201_artifact_head_freshness;
mod v202_authority_version;
mod v203_projection_cursor_generation;
mod v204_relabel_admission;
mod v205_transcript_turn_rows;
mod v206_domain_lifecycle;
mod v207_capture_waiting_index;

pub(crate) use v202_authority_version::{
    TRIGGERS_SQL as AUTHORITY_TRIGGERS_SQL, missing_trigger as missing_authority_trigger,
};

#[derive(serde::Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SchemaConstants {
    pub historical_compartment_tables: Vec<String>,
    pub compartment_tables: Vec<String>,
    pub everyone_group_id: String,
    pub supersede_detached_predecessor_sql: String,
}

pub fn schema_constants() -> SchemaConstants {
    SchemaConstants {
        historical_compartment_tables: [
            "memories",
            "embeddings",
            "embeddings_staging",
            "memory_hints",
            "memory_artifacts",
            "session_transcripts",
            "session_summaries",
            "session_checkpoints",
            "documents",
            "entities",
            "entity_aspects",
            "entity_attributes",
            "entity_dependencies",
            "epistemic_assertions",
            "ontology_proposals",
            "ontology_contradictions",
            "entity_communities",
            "temporal_edges",
            "daily_reflections",
            "dreaming_passes",
            "dreaming_tool_calls",
            "dreaming_history_nodes",
            "dreaming_attention",
            "memory_head_entries",
            "memory_head_revision_entries",
            "memory_search_telemetry",
            "session_recall_events",
            "cross_agent_messages",
        ]
        .iter()
        .map(|s| (*s).to_owned())
        .collect(),
        compartment_tables: [
            "memories",
            "embeddings",
            "embeddings_staging",
            "memory_hints",
            "memory_artifacts",
            "session_transcripts",
            "session_summaries",
            "session_checkpoints",
            "documents",
            "entities",
            "entity_aspects",
            "entity_attributes",
            "entity_dependencies",
            "epistemic_assertions",
            "ontology_proposals",
            "ontology_contradictions",
            "entity_communities",
            "temporal_edges",
            "daily_reflections",
            "dreaming_passes",
            "dreaming_tool_calls",
            "dreaming_history_nodes",
            "dreaming_attention",
            "memory_head_entries",
            "memory_head_revision_entries",
            "memory_search_telemetry",
            "session_recall_events",
            "cross_agent_messages",
            "import_content_registry",
            "memories_cold",
            "entity_aliases",
            "memory_entity_mentions",
            "derived_memory_sources",
            "memory_history",
            "relations",
            "transcript_capture_jobs",
        ]
        .iter()
        .map(|s| (*s).to_owned())
        .collect(),
        everyone_group_id: "everyone".to_owned(),
        supersede_detached_predecessor_sql:
            "CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.supersedes') END"
                .to_owned(),
    }
}

pub struct Context {
    pub now: String,
}

pub type Up = fn(&mut dyn Connection, &Context) -> Result<()>;
pub type Verify = fn(&mut dyn Connection) -> Result<Option<String>>;

#[derive(Debug, Clone, Copy)]
pub struct ColumnArtifact {
    pub table: &'static str,
    pub column: &'static str,
    pub optional: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Artifacts {
    pub tables: &'static [&'static str],
    pub indexes: &'static [&'static str],
    pub verify: Option<Verify>,
    pub columns: &'static [ColumnArtifact],
}

#[derive(Debug, Clone, Copy)]
pub struct Migration {
    pub version: u32,
    pub name: &'static str,
    pub up: Up,
    pub artifacts: Option<Artifacts>,
    pub foreign_keys_off: bool,
}

pub fn registry() -> impl Iterator<Item = &'static Migration> {
    range_a::MIGRATIONS
        .iter()
        .chain(range_b::MIGRATIONS)
        .chain(range_c::MIGRATIONS)
        .chain(range_d::MIGRATIONS)
}
mod helpers;
pub mod legacy;
pub mod runner;
mod v001_baseline;
mod v002_pipeline_v2;
mod v003_unique_content_hash;
mod v004_history_actor_and_retention;
mod v005_graph_extended;
mod v006_idempotency_key;
mod v007_documents_and_connectors;
mod v008_embeddings_unique_hash;
mod v009_summary_jobs;
mod v010_umap_cache;
mod v011_session_scores;
mod v012_scheduled_tasks;
mod v013_ingestion_tracking;
mod v014_telemetry;
mod v015_session_memories;
mod v016_session_checkpoints;
mod v017_task_skills;
mod v018_skill_meta;
mod v019_knowledge_structure;
mod v020_predictor_comparisons;
mod v021_checkpoint_structural;
mod v022_entity_pinning;
mod v023_predictor_columns;
mod v024_predictor_comparison_columns;
mod v025_agent_feedback;
mod v026_predictor_training_pairs;
mod v027_backfill_canonical_names;
mod v028_lossless_retention;
mod v029_session_summary_dag;
mod v030_nullable_memory_job_memory_id;
mod v031_dependency_reason;
mod v032_embeddings_vector_column;
mod v033_scope;
mod v034_scope_aware_dedup;
mod v035_entity_fts;
mod v036_dependency_confidence;
mod v037_entity_communities;
mod v038_memory_hints;
mod v039_dedup_entity_dependencies;
mod v040_session_transcripts;
mod v041_path_feedback;
mod v042_session_memories_agent_id;
mod v043_agents_table;
mod v044_memory_md_temporal_head;
mod v045_lossless_working_memory_hardening;
mod v046_session_summary_uniqueness;
mod v047_agent_scoped_temporal_uniqueness;
mod v048_thread_heads;
mod v049_session_extract_cursors;
mod v050_related_to_audit;
mod v051_memory_md_rolling_window_lineage;
mod v052_mcp_invocations;
mod v053_skill_invocations;
mod v054_task_agent_scope;
mod v055_dreaming_state;
mod v056_agent_scoped_content_hash;
mod v057_memories_fts_tokenizer_repair;
mod v058_knowledge_graph_indices;
mod v059_entity_attribute_claim_key;
mod v060_entity_attribute_group_key;
mod v061_memory_artifact_source_mtime;
mod v062_memory_artifact_soft_delete;
mod v063_content_only_memories_fts_update;
mod v064_source_graph_provenance;
mod v065_source_embedding_agent_scope;
mod v066_memory_search_telemetry;
mod v067_ontology_proposals;
mod v068_daily_reflections;
mod v069_daily_reflections_multiple_insights;
mod v070_ontology_control_plane_state;
mod v071_epistemic_assertions;
mod v072_agent_scoped_idempotency_key;
mod v073_recall_context_dedupe;
mod v074_aggregate_memory_links;
mod v075_memory_artifact_source_provenance;
mod v076_temporal_edges;
mod v077_entity_aliases;
mod v078_api_keys;
mod v079_transcript_capture_jobs;
mod v080_document_scope_columns;
mod v081_aggregate_evidence_sources;
mod v082_skill_invocations_harness;
mod v083_memory_lifecycle_repair;
mod v084_legacy_markdown_import_state;
mod v085_backfill_relations_to_dependencies;
mod v086_summary_jobs_content_hash;
mod v087_summary_jobs_boundary_reason;
mod v088_transcript_recovery_files;
mod v089_job_cancellations;
mod v090_job_archive;
mod v091_embedding_index_generations;
mod v092_embedding_staging_store;
mod v093_dreaming_evidence_cursor;
mod v094_memory_kind;
mod v095_compaction_recall_projections;
pub use range_c::{
    backfill_evidence_citations, configure_evidence_purge_connection,
    install_evidence_purge_lifecycle, install_write_guards,
};
