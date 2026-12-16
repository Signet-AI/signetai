use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS source_sync_checkpoints (
			agent_id TEXT NOT NULL,
			source_key TEXT NOT NULL,
			phase TEXT NOT NULL,
			cursor TEXT,
			scanned INTEGER NOT NULL DEFAULT 0,
			complete INTEGER NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (agent_id, source_key, phase)
		);
	"###,
    )?;
    Ok(())
}
