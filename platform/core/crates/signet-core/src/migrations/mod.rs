use crate::error::Result;
use crate::storage::Connection;

mod range_a;
mod range_b;
mod range_c;

pub type Up = fn(&mut dyn Connection) -> Result<()>;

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
}
mod helpers;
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
