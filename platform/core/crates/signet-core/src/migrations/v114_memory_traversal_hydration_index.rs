use super::has_table;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if has_table(conn, "entity_attributes")? {
        conn.execute_batch(
            r###"
		CREATE INDEX IF NOT EXISTS idx_entity_attributes_memory_agent_status
			ON entity_attributes(memory_id, agent_id, status, importance);
	"###,
        )?;
    }
    Ok(())
}
