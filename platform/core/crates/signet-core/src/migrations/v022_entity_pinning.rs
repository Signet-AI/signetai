use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    super::helpers::add_column(db, "entities", "pinned", "INTEGER NOT NULL DEFAULT 0")?;
    super::helpers::add_column(db, "entities", "pinned_at", "TEXT")?;

    db.execute_batch("CREATE INDEX IF NOT EXISTS idx_entities_pinned ON entities(agent_id, pinned, pinned_at DESC)")?;

    Ok(())
}
