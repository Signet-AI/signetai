use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let has_memories = super::helpers::has_table(db, "memories")?;
    if !has_memories
        || !super::helpers::has_column(db, "memories", "memory_kind")?
        || !super::helpers::has_column(db, "memories", "type")?
    {
        return Ok(());
    }
    db.execute_batch("UPDATE memories SET memory_kind = NULL WHERE type = 'session_summary'")?;

    Ok(())
}
