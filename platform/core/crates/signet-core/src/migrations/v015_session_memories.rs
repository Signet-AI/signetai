use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS session_memories (
			id TEXT PRIMARY KEY,
			session_key TEXT NOT NULL,
			memory_id TEXT NOT NULL,
			source TEXT NOT NULL,
			effective_score REAL,
			predictor_score REAL,
			final_score REAL NOT NULL,
			rank INTEGER NOT NULL,
			was_injected INTEGER NOT NULL,
			relevance_score REAL,
			fts_hit_count INTEGER NOT NULL DEFAULT 0,
			agent_preference TEXT,
			created_at TEXT NOT NULL,
			UNIQUE(session_key, memory_id)
		);

		CREATE INDEX IF NOT EXISTS idx_session_memories_session
			ON session_memories(session_key);
		CREATE INDEX IF NOT EXISTS idx_session_memories_memory
			ON session_memories(memory_id);
	"###,
    )?;
    super::helpers::add_column(db, "session_scores", "confidence", "REAL")?;
    super::helpers::add_column(db, "session_scores", "continuity_reasoning", "TEXT")?;

    Ok(())
}
