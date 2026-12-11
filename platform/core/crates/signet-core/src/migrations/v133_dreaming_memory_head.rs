use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS memory_head_revisions (
			id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL,
			revision INTEGER NOT NULL,
			content TEXT NOT NULL,
			content_hash TEXT NOT NULL,
			rendered_token_count INTEGER NOT NULL,
			pass_id TEXT NOT NULL,
			base_revision INTEGER NOT NULL,
			base_hash TEXT NOT NULL,
			created_at TEXT NOT NULL,
			UNIQUE(agent_id, revision)
		);
		CREATE INDEX IF NOT EXISTS idx_memory_head_revisions_agent
			ON memory_head_revisions(agent_id, revision DESC);
		CREATE TABLE IF NOT EXISTS memory_head_entries (
			entry_id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL,
			canonical_text TEXT NOT NULL,
			entry_hash TEXT NOT NULL,
			status TEXT NOT NULL CHECK(status IN ('active','removed','superseded')),
			first_revision INTEGER NOT NULL,
			last_revision INTEGER NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_memory_head_entries_agent
			ON memory_head_entries(agent_id, entry_id, last_revision DESC);
		CREATE TABLE IF NOT EXISTS memory_head_revision_entries (
			agent_id TEXT NOT NULL,
			revision INTEGER NOT NULL,
			entry_id TEXT NOT NULL,
			ordinal INTEGER NOT NULL,
			operation TEXT NOT NULL CHECK(operation IN ('add','update','remove','retain')),
			provenance_json TEXT NOT NULL,
			PRIMARY KEY(agent_id, revision, entry_id),
			UNIQUE(agent_id, revision, ordinal)
		);
		CREATE INDEX IF NOT EXISTS idx_memory_head_revision_entries_entry
			ON memory_head_revision_entries(agent_id, entry_id, revision DESC);
	"###,
    )?;
    add_column(conn, "memory_md_heads", "revision_id", r###"TEXT"###)?;
    add_column(conn, "memory_md_heads", "pass_id", r###"TEXT"###)?;
    add_column(
        conn,
        "memory_md_heads",
        "format_version",
        r###"INTEGER NOT NULL DEFAULT 1"###,
    )?;
    Ok(())
}
