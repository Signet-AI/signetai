use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_entities_agent_updated_id
		ON entities(agent_id, updated_at DESC, id DESC);
	"###,
    )?;
    Ok(())
}
