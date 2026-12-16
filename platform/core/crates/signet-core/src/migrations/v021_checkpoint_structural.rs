use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let columns = super::helpers::columns(db, "session_checkpoints")?;

    if !columns.contains("focal_entity_ids") {
        db.execute_batch("ALTER TABLE session_checkpoints ADD COLUMN focal_entity_ids TEXT")?;
    }
    if !columns.contains("focal_entity_names") {
        db.execute_batch("ALTER TABLE session_checkpoints ADD COLUMN focal_entity_names TEXT")?;
    }
    if !columns.contains("active_aspect_ids") {
        db.execute_batch("ALTER TABLE session_checkpoints ADD COLUMN active_aspect_ids TEXT")?;
    }
    if !columns.contains("surfaced_constraint_count") {
        db.execute_batch(
            "ALTER TABLE session_checkpoints ADD COLUMN surfaced_constraint_count INTEGER",
        )?;
    }
    if !columns.contains("traversal_memory_count") {
        db.execute_batch(
            "ALTER TABLE session_checkpoints ADD COLUMN traversal_memory_count INTEGER",
        )?;
    }

    Ok(())
}
