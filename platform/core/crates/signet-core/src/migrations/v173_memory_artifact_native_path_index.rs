use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_memory_artifacts_native_paths
			ON memory_artifacts(agent_id, harness, source_kind, source_id, source_path, is_deleted)
			WHERE is_deleted = 0 AND harness IS NOT NULL
	"###,
    )?;
    Ok(())
}
