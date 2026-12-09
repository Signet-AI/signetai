use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let cols = super::helpers::columns(db, "embeddings")?;
    if cols.is_empty() {
        return Ok(());
    }
    if !cols.contains("vector") {
        db.execute_batch("ALTER TABLE embeddings ADD COLUMN vector BLOB")?;
    }

    Ok(())
}
