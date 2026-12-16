use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    super::helpers::add_column(db, "memory_history", "actor_type", "TEXT")?;
    super::helpers::add_column(db, "memory_history", "session_id", "TEXT")?;
    super::helpers::add_column(db, "memory_history", "request_id", "TEXT")?;
    db.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_memories_deleted_at
			ON memories(deleted_at)
			WHERE is_deleted = 1;
	"###,
    )?;
    db.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_memory_history_created_at
			ON memory_history(created_at);
	"###,
    )?;
    db.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_memory_jobs_completed_at
			ON memory_jobs(completed_at)
			WHERE status = 'completed';
	"###,
    )?;
    db.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_memory_jobs_failed_at
			ON memory_jobs(failed_at)
			WHERE status = 'dead';
	"###,
    )?;

    Ok(())
}
