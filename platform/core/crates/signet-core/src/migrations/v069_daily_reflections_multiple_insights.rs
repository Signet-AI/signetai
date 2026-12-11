use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let cols = super::helpers::columns(db, "daily_reflections")?;

    if !cols.contains("content_key") {
        db.execute_batch("ALTER TABLE daily_reflections ADD COLUMN content_key TEXT")?;
    }

    db.execute_batch(
        r###"
		DROP INDEX IF EXISTS idx_daily_reflections_agent_date;
		DROP INDEX IF EXISTS idx_daily_reflections_agent_content_key;

		CREATE INDEX IF NOT EXISTS idx_daily_reflections_agent_created
			ON daily_reflections(agent_id, created_at DESC);

		CREATE INDEX IF NOT EXISTS idx_daily_reflections_agent_date
			ON daily_reflections(agent_id, date, created_at DESC);

		CREATE UNIQUE INDEX IF NOT EXISTS idx_daily_reflections_agent_content_key
			ON daily_reflections(agent_id, date, content_key)
			WHERE content_key IS NOT NULL;
	"###,
    )?;

    Ok(())
}
