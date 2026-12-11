use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    super::helpers::ensure_memory_scope_columns(db, true)?;

    db.execute_batch("DROP INDEX IF EXISTS idx_memories_idempotency_key")?;
    db.execute_batch(
        r###"
		CREATE UNIQUE INDEX idx_memories_idempotency_key
		ON memories(
			idempotency_key,
			COALESCE(NULLIF(agent_id, ''), 'default'),
			COALESCE(visibility, 'global'),
			COALESCE(scope, '__NULL__')
		)
		WHERE idempotency_key IS NOT NULL AND is_deleted = 0
	"###,
    )?;

    Ok(())
}
