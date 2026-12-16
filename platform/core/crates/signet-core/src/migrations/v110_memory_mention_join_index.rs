use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_memory_entity_mentions_entity_memory
			ON memory_entity_mentions(entity_id, memory_id);
	"###,
    )?;
    Ok(())
}
