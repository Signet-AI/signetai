use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS job_archive (
			id TEXT PRIMARY KEY,
			source_table TEXT NOT NULL,
			source_id TEXT NOT NULL,
			status TEXT NOT NULL,
			payload_json TEXT NOT NULL,
			archived_at TEXT NOT NULL,
			archived_by TEXT NOT NULL,
			reason TEXT,
			created_at TEXT NOT NULL
		)
	"###,
    )?;

    if !super::helpers::has_index(db, "job_archive", "idx_job_archive_source")? {
        db.execute_batch(
            r###"CREATE INDEX IF NOT EXISTS idx_job_archive_source
			 ON job_archive(source_table, source_id)"###,
        )?;
    }
    if !super::helpers::has_index(db, "job_archive", "idx_job_archive_archived_at")? {
        db.execute_batch(
            r###"CREATE INDEX IF NOT EXISTS idx_job_archive_archived_at
			 ON job_archive(archived_at)"###,
        )?;
    }
    Ok(())
}
