use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(
        conn,
        "source_import_records",
        "redacted_bytes",
        r###"INTEGER NOT NULL DEFAULT 0"###,
    )?;
    conn.execute_batch(r###"
		CREATE TABLE IF NOT EXISTS session_transcript_deletions (
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			generation INTEGER NOT NULL DEFAULT 1,
			watermark TEXT NOT NULL,
			opened_at TEXT,
			blocked INTEGER NOT NULL DEFAULT 1,
			ended INTEGER NOT NULL DEFAULT 0,
			pending_start INTEGER NOT NULL DEFAULT 0,
			lifecycle_intent_seq INTEGER NOT NULL DEFAULT 0,
			receipt_generation INTEGER NOT NULL DEFAULT 1,
			harness TEXT,
			project TEXT,
			hard INTEGER NOT NULL DEFAULT 0,
			phase TEXT NOT NULL DEFAULT 'evidence',
			counts TEXT NOT NULL DEFAULT '{}',
			PRIMARY KEY (agent_id, session_key)
		);
		CREATE TABLE IF NOT EXISTS session_transcript_deleted_prefixes (
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			generation INTEGER NOT NULL,
			origin TEXT NOT NULL,
			record_count INTEGER NOT NULL,
			record_hash TEXT NOT NULL,
			PRIMARY KEY (agent_id, session_key, generation, origin)
		);
		CREATE TABLE IF NOT EXISTS session_transcript_deleted_positions (
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			generation INTEGER NOT NULL,
			origin TEXT NOT NULL,
			position INTEGER NOT NULL,
			record_hash TEXT NOT NULL,
			PRIMARY KEY (agent_id, session_key, generation, origin, position),
			FOREIGN KEY (agent_id, session_key, generation, origin)
				REFERENCES session_transcript_deleted_prefixes(agent_id, session_key, generation, origin) ON DELETE CASCADE
		);
		CREATE TABLE IF NOT EXISTS session_transcript_deleted_sources (
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			generation INTEGER NOT NULL,
			kind TEXT NOT NULL,
			id TEXT NOT NULL,
			outcome TEXT NOT NULL DEFAULT 'deleted',
			PRIMARY KEY (agent_id, session_key, generation, kind, id)
		);
		CREATE TABLE IF NOT EXISTS session_transcript_delete_files (
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			generation INTEGER NOT NULL,
			path TEXT NOT NULL,
			checkpoint TEXT,
			done INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (agent_id, session_key, generation, path)
		);
		CREATE INDEX IF NOT EXISTS idx_session_delete_files_pending ON session_transcript_delete_files(path) WHERE done = 0 AND checkpoint IS NOT NULL;
		CREATE INDEX IF NOT EXISTS idx_import_records_session_delete ON source_import_records(agent_id,canonical_key,redacted_bytes);
		CREATE INDEX IF NOT EXISTS idx_memories_session_delete_source ON memories(agent_id,source_id);
		CREATE INDEX IF NOT EXISTS idx_capture_jobs_session_delete ON transcript_capture_jobs(agent_id,session_key);
		CREATE INDEX IF NOT EXISTS idx_session_delete_source_lookup
			ON session_transcript_deleted_sources(agent_id, kind, id, outcome);
	"###)?;
    add_column(
        conn,
        "session_transcript_deletions",
        "pending_start",
        r###"INTEGER NOT NULL DEFAULT 0"###,
    )?;
    add_column(
        conn,
        "session_transcript_deletions",
        "lifecycle_intent_seq",
        r###"INTEGER NOT NULL DEFAULT 0"###,
    )?;
    Ok(())
}
