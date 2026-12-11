use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(conn, "dreaming_passes", "scope_key", r###"TEXT"###)?;
    conn.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS dreaming_history_nodes (
			agent_id TEXT NOT NULL,
			scope_key TEXT NOT NULL,
			level INTEGER NOT NULL,
			idx INTEGER NOT NULL,
			pass_id TEXT,
			text TEXT NOT NULL,
			tokens_input INTEGER,
			tokens_output INTEGER,
			tokens_cache_read INTEGER,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			PRIMARY KEY (agent_id, scope_key, level, idx)
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_dreaming_history_nodes_pass
			ON dreaming_history_nodes(pass_id) WHERE pass_id IS NOT NULL;
	"###,
    )?;
    Ok(())
}
