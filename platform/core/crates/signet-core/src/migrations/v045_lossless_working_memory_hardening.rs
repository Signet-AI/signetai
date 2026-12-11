use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    super::helpers::add_column(db, "session_transcripts", "updated_at", "TEXT")?;
    super::helpers::add_column(
        db,
        "summary_jobs",
        "agent_id",
        "TEXT NOT NULL DEFAULT 'default'",
    )?;
    super::helpers::add_column(
        db,
        "session_scores",
        "agent_id",
        "TEXT NOT NULL DEFAULT 'default'",
    )?;

    db.execute_batch(
        r###"
		UPDATE session_transcripts
		SET updated_at = COALESCE(updated_at, created_at)
		WHERE updated_at IS NULL;

		UPDATE summary_jobs
		SET agent_id = COALESCE(agent_id, 'default')
		WHERE agent_id IS NULL;

		UPDATE session_scores
		SET agent_id = COALESCE(agent_id, 'default')
		WHERE agent_id IS NULL;

		CREATE INDEX IF NOT EXISTS idx_st_agent_updated
			ON session_transcripts(agent_id, updated_at);
		CREATE INDEX IF NOT EXISTS idx_summary_jobs_agent
			ON summary_jobs(agent_id, created_at);
		CREATE INDEX IF NOT EXISTS idx_session_scores_agent_session
			ON session_scores(agent_id, session_key, created_at);
	"###,
    )?;

    db.execute_batch(
        r###"
		CREATE VIRTUAL TABLE IF NOT EXISTS session_transcripts_fts USING fts5(
			content,
			content='session_transcripts',
			content_rowid='rowid'
		)
	"###,
    )?;

    db.execute_batch(
        r###"
		CREATE TRIGGER IF NOT EXISTS session_transcripts_fts_ai AFTER INSERT ON session_transcripts BEGIN
			INSERT INTO session_transcripts_fts(rowid, content)
			VALUES (new.rowid, new.content);
		END
	"###,
    )?;

    db.execute_batch(
        r###"
		CREATE TRIGGER IF NOT EXISTS session_transcripts_fts_ad AFTER DELETE ON session_transcripts BEGIN
			INSERT INTO session_transcripts_fts(session_transcripts_fts, rowid, content)
			VALUES ('delete', old.rowid, old.content);
		END
	"###,
    )?;

    db.execute_batch(
        r###"
		CREATE TRIGGER IF NOT EXISTS session_transcripts_fts_au AFTER UPDATE ON session_transcripts BEGIN
			INSERT INTO session_transcripts_fts(session_transcripts_fts, rowid, content)
			VALUES ('delete', old.rowid, old.content);
			INSERT INTO session_transcripts_fts(rowid, content)
			VALUES (new.rowid, new.content);
		END
	"###,
    )?;

    db.execute_batch(
        r###"
		INSERT INTO session_transcripts_fts(session_transcripts_fts)
		VALUES ('rebuild');
	"###,
    )?;

    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS memory_md_heads (
			agent_id TEXT PRIMARY KEY,
			content TEXT NOT NULL DEFAULT '',
			content_hash TEXT NOT NULL DEFAULT '',
			revision INTEGER NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL,
			lease_token TEXT,
			lease_owner TEXT,
			lease_expires_at TEXT
		);

		CREATE INDEX IF NOT EXISTS idx_memory_md_heads_lease
			ON memory_md_heads(lease_expires_at);
	"###,
    )?;

    Ok(())
}
