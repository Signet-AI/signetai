use super::Artifacts;
use crate::{Connection, Result};

pub(super) const ARTIFACTS: Artifacts = Artifacts {
    tables: &[],
    indexes: &[
        "idx_memory_search_telemetry_agent_export",
        "idx_memory_search_telemetry_export",
    ],
    triggers: &[],
    columns: &[],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_memory_search_telemetry_agent_export
            ON memory_search_telemetry(agent_id, created_at DESC, id ASC);
        CREATE INDEX IF NOT EXISTS idx_memory_search_telemetry_export
            ON memory_search_telemetry(created_at DESC, id ASC);",
    )
}
