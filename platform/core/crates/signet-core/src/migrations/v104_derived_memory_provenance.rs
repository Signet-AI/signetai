use super::{add_column, has_table};
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS derived_memory_sources (
			derived_memory_id TEXT NOT NULL,
			source_kind TEXT NOT NULL,
			source_id TEXT NOT NULL,
			source_path TEXT,
			agent_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY (derived_memory_id, source_kind, source_id)
		);
		CREATE INDEX IF NOT EXISTS idx_derived_memory_sources_derived
			ON derived_memory_sources(agent_id, derived_memory_id);
		CREATE INDEX IF NOT EXISTS idx_derived_memory_sources_source
			ON derived_memory_sources(agent_id, source_kind, source_id);
	"###,
    )?;
    if has_table(conn, "aggregate_evidence_sources")? {
        conn.execute_batch(
            r###"
			INSERT OR IGNORE INTO derived_memory_sources
			 (derived_memory_id, source_kind, source_id, source_path, agent_id, created_at)
			SELECT aggregate_memory_id, source_kind, source_id, source_path, agent_id, created_at
			FROM aggregate_evidence_sources
		"###,
        )?;
    }
    if has_table(conn, "aggregate_memory_sources")? {
        conn.execute_batch(
            r###"
			INSERT OR IGNORE INTO derived_memory_sources
			 (derived_memory_id, source_kind, source_id, source_path, agent_id, created_at)
			SELECT aggregate_memory_id, 'memory', source_memory_id, NULL, agent_id, created_at
			FROM aggregate_memory_sources
		"###,
        )?;
    }
    if has_table(conn, "memories")? {
        add_column(conn, "memories", "stale_at", r###"TEXT"###)?;
        conn.execute_batch(
            r###"
			CREATE INDEX IF NOT EXISTS idx_memories_stale_derived
			ON memories(agent_id, stale_at)
			WHERE stale_at IS NOT NULL AND is_deleted = 0
		"###,
        )?;
    }
    Ok(())
}
