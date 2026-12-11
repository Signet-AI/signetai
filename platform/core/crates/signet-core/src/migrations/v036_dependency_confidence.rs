use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let cols = super::helpers::columns(db, "entity_dependencies")?;

    if !cols.contains("confidence") {
        db.execute_batch("ALTER TABLE entity_dependencies ADD COLUMN confidence REAL DEFAULT 0.7")?;
    }

    Ok(())
}
