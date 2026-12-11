use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    db.execute_batch("DROP INDEX IF EXISTS idx_memories_content_hash_unique")?;
    db.execute_batch(
        r###"
		CREATE UNIQUE INDEX idx_memories_content_hash_unique
		ON memories(content_hash, COALESCE(scope, '__NULL__'))
		WHERE content_hash IS NOT NULL AND is_deleted = 0
	"###,
    )?;

    Ok(())
}
