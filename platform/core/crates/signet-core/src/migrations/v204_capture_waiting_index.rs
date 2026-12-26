use super::Artifacts;
use crate::storage::Params;
use crate::{Connection, Result};

pub(super) const ARTIFACTS: Artifacts = Artifacts {
    tables: &[],
    indexes: &["idx_transcript_capture_jobs_waiting"],
    verify: None,
    columns: &[],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_transcript_capture_jobs_waiting
            ON transcript_capture_jobs(status, created_at, attempts, max_attempts, agent_id, source_identity);",
    )?;
    let statistics = conn.query(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'",
        Params::None,
    )?;
    if statistics.is_empty() {
        return Ok(());
    }
    let analyzed = conn.query(
        "SELECT 1 AS present FROM sqlite_stat1
         WHERE tbl = 'transcript_capture_jobs' AND idx <> 'idx_transcript_capture_jobs_waiting'
         LIMIT 1",
        Params::None,
    )?;
    if analyzed.is_empty() {
        return Ok(());
    }
    conn.execute_batch("ANALYZE idx_transcript_capture_jobs_waiting;")
}
