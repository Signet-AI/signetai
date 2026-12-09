use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    super::helpers::add_column(db, "session_memories", "entity_slot", "INTEGER")?;
    super::helpers::add_column(db, "session_memories", "aspect_slot", "INTEGER")?;
    super::helpers::add_column(
        db,
        "session_memories",
        "is_constraint",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    super::helpers::add_column(db, "session_memories", "structural_density", "INTEGER")?;

    Ok(())
}
