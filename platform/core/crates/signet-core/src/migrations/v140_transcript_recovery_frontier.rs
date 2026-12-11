use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS transcript_recovery_frontiers (
			agent_id TEXT NOT NULL,
			harness TEXT NOT NULL,
			root_path TEXT NOT NULL,
			cursor_path TEXT,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (agent_id, harness, root_path)
		);
	"###,
    )?;
    Ok(())
}
