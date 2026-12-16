use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if !super::helpers::has_table(db, "embeddings")? {
        return Ok(());
    }

    if !super::helpers::has_column(db, "embeddings", "agent_id")? {
        db.execute_batch("ALTER TABLE embeddings ADD COLUMN agent_id TEXT")?;
    }

    db.execute_batch("CREATE INDEX IF NOT EXISTS idx_embeddings_agent_source ON embeddings(agent_id, source_type, source_id)")?;

    Ok(())
}
