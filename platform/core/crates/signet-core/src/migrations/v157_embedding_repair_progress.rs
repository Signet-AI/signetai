use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(
        conn,
        "embedding_repair_checkpoints",
        "profile_fingerprint",
        r###"TEXT"###,
    )?;
    conn.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS embedding_repair_progress (
			agent_id TEXT PRIMARY KEY CHECK (length(trim(agent_id)) > 0),
			last_completed_at TEXT,
			last_affected INTEGER NOT NULL DEFAULT 0 CHECK (last_affected >= 0),
			last_error TEXT,
			updated_at TEXT NOT NULL
		);
	"###,
    )?;
    Ok(())
}
