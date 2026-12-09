use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if !super::helpers::has_column(db, "memories", "idempotency_key")? {
        db.execute_batch("ALTER TABLE memories ADD COLUMN idempotency_key TEXT")?;
    }
    db.execute_batch(
        r###"CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_idempotency_key
		 ON memories(idempotency_key)
		 WHERE idempotency_key IS NOT NULL"###,
    )?;
    if !super::helpers::has_column(db, "memories", "runtime_path")? {
        db.execute_batch("ALTER TABLE memories ADD COLUMN runtime_path TEXT")?;
    }

    Ok(())
}
