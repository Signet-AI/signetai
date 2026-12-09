use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS embeddings_staging (
			id TEXT PRIMARY KEY,
			content_hash TEXT NOT NULL UNIQUE,
			vector BLOB NOT NULL,
			dimensions INTEGER NOT NULL,
			source_type TEXT NOT NULL,
			source_id TEXT NOT NULL,
			chunk_text TEXT NOT NULL,
			created_at TEXT NOT NULL,
			agent_id TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_embeddings_staging_source
			ON embeddings_staging(source_type, source_id);
		CREATE INDEX IF NOT EXISTS idx_embeddings_staging_agent_source
			ON embeddings_staging(agent_id, source_type, source_id);
	"###,
    )?;

    Ok(())
}
