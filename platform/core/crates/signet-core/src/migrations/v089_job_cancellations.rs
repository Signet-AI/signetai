use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS job_cancellations (
			id TEXT PRIMARY KEY,
			source_table TEXT NOT NULL,
			source_id TEXT NOT NULL,
			status_before TEXT NOT NULL,
			payload_json TEXT NOT NULL,
			reason TEXT,
			actor TEXT NOT NULL,
			actor_type TEXT NOT NULL,
			request_id TEXT,
			created_at TEXT NOT NULL
		)
	"###,
    )?;

    if !super::helpers::has_index(db, "job_cancellations", "idx_job_cancellations_source")? {
        db.execute_batch(
            r###"CREATE INDEX IF NOT EXISTS idx_job_cancellations_source
			 ON job_cancellations(source_table, source_id)"###,
        )?;
    }
    if !super::helpers::has_index(db, "job_cancellations", "idx_job_cancellations_created_at")? {
        db.execute_batch(
            r###"CREATE INDEX IF NOT EXISTS idx_job_cancellations_created_at
			 ON job_cancellations(created_at)"###,
        )?;
    }
    Ok(())
}
