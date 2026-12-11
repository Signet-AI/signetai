use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let sql = crate::fts::read_memories_fts_sql(db)?;
    if sql.is_some() && !crate::fts::memories_fts_needs_tokenizer_repair(sql.as_deref()) {
        return Ok(());
    }
    crate::fts::recreate_memories_fts(db)?;
    Ok(())
}
