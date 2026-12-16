use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    super::helpers::add_column(db, "summary_jobs", "boundary_reason", "TEXT")?;

    db.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_summary_jobs_boundary_reason
		ON summary_jobs(agent_id, session_key, boundary_reason)
	"###,
    )?;

    Ok(())
}
