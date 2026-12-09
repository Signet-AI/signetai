use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS session_checkpoints (
			id TEXT PRIMARY KEY,
			session_key TEXT NOT NULL,
			harness TEXT NOT NULL,
			project TEXT,
			project_normalized TEXT,
			trigger TEXT NOT NULL,
			digest TEXT NOT NULL,
			prompt_count INTEGER NOT NULL,
			memory_queries TEXT,
			recent_remembers TEXT,
			created_at TEXT NOT NULL
		);

		CREATE INDEX IF NOT EXISTS idx_checkpoints_session
			ON session_checkpoints(session_key, created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_checkpoints_project
			ON session_checkpoints(project_normalized, created_at DESC);
	"###,
    )?;

    Ok(())
}
