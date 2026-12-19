use super::Artifacts;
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
    )
}
