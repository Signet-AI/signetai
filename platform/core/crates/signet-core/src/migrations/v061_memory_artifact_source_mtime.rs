use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let cols = super::helpers::columns(db, "memory_artifacts")?;
    if cols.contains("source_mtime_ms") {
        return Ok(());
    }
    db.execute_batch("ALTER TABLE memory_artifacts ADD COLUMN source_mtime_ms REAL")?;

    Ok(())
}
