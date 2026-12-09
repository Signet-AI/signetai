use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let dep_cols = super::helpers::columns(db, "entity_dependencies")?;
    if !dep_cols.contains("reason") {
        db.execute_batch("ALTER TABLE entity_dependencies ADD COLUMN reason TEXT")?;
    }

    let ent_cols = super::helpers::columns(db, "entities")?;
    if !ent_cols.contains("last_synthesized_at") {
        db.execute_batch("ALTER TABLE entities ADD COLUMN last_synthesized_at TEXT")?;
    }

    Ok(())
}
