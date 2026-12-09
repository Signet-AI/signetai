use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection) -> Result<()> {
    conn.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_memories_agent_kind
		ON memories(agent_id, memory_kind);
	"###,
    )?;
    Ok(())
}
