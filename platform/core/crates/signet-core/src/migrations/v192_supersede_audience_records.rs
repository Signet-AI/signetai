use crate::compartments::columns;
use crate::{Connection, Result};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[],
    indexes: &[
        "idx_memory_history_supersede_predecessor",
        "idx_memory_history_supersede_window",
    ],
    triggers: &[],
    columns: &[],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if columns(conn, "memory_history")?.is_empty() {
        return Ok(());
    }
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_memory_history_supersede_predecessor ON memory_history(CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.supersedes') END) WHERE event='supersede_detached'"###)?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_memory_history_supersede_window ON memory_history(created_at) WHERE event='supersede_detached'"###)?;

    Ok(())
}
