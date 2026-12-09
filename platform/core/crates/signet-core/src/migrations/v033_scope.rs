use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let cols = super::helpers::columns(db, "memories")?;
    if !cols.contains("scope") {
        db.execute_batch("ALTER TABLE memories ADD COLUMN scope TEXT DEFAULT NULL")?;
    }
    db.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope) WHERE scope IS NOT NULL",
    )?;

    Ok(())
}
