use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    super::helpers::add_column(db, "summary_jobs", "content_hash", "TEXT")?;

    db.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_summary_jobs_agent_session_content_hash
		ON summary_jobs(agent_id, session_key, content_hash)
	"###,
    )?;

    Ok(())
}
