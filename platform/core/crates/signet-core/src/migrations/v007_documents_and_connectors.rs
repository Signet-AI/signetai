use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS documents (
			id TEXT PRIMARY KEY,
			source_url TEXT,
			source_type TEXT NOT NULL,
			content_type TEXT,
			content_hash TEXT,
			title TEXT,
			raw_content TEXT,
			status TEXT NOT NULL DEFAULT 'queued',
			error TEXT,
			connector_id TEXT,
			chunk_count INTEGER NOT NULL DEFAULT 0,
			memory_count INTEGER NOT NULL DEFAULT 0,
			metadata_json TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			completed_at TEXT
		)
	"###,
    )?;

    db.execute_batch(
        r###"CREATE INDEX IF NOT EXISTS idx_documents_status
		 ON documents(status)"###,
    )?;
    db.execute_batch(
        r###"CREATE INDEX IF NOT EXISTS idx_documents_source_url
		 ON documents(source_url)"###,
    )?;
    db.execute_batch(
        r###"CREATE INDEX IF NOT EXISTS idx_documents_connector_id
		 ON documents(connector_id)"###,
    )?;
    db.execute_batch(
        r###"CREATE INDEX IF NOT EXISTS idx_documents_content_hash
		 ON documents(content_hash)"###,
    )?;
    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS document_memories (
			document_id TEXT NOT NULL REFERENCES documents(id),
			memory_id TEXT NOT NULL REFERENCES memories(id),
			chunk_index INTEGER,
			PRIMARY KEY (document_id, memory_id)
		)
	"###,
    )?;
    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS connectors (
			id TEXT PRIMARY KEY,
			provider TEXT NOT NULL,
			display_name TEXT,
			config_json TEXT NOT NULL,
			cursor_json TEXT,
			status TEXT NOT NULL DEFAULT 'idle',
			last_sync_at TEXT,
			last_error TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)
	"###,
    )?;

    db.execute_batch(
        r###"CREATE INDEX IF NOT EXISTS idx_connectors_provider
		 ON connectors(provider)"###,
    )?;
    if !super::helpers::has_column(db, "memory_jobs", "document_id")? {
        db.execute_batch("ALTER TABLE memory_jobs ADD COLUMN document_id TEXT")?;
    }

    Ok(())
}
