use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let cols = super::helpers::columns(db, "memory_artifacts")?;

    if !cols.contains("is_deleted") {
        db.execute_batch(
            "ALTER TABLE memory_artifacts ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0",
        )?;
    }
    if !cols.contains("deleted_at") {
        db.execute_batch("ALTER TABLE memory_artifacts ADD COLUMN deleted_at TEXT")?;
    }
    db.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_memory_artifacts_agent_deleted
			ON memory_artifacts(agent_id, is_deleted, deleted_at)
	"###,
    )?;

    Ok(())
}
