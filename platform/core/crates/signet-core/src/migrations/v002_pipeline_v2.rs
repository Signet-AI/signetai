use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    super::helpers::add_column(db, "memories", "content_hash", "TEXT")?;
    super::helpers::add_column(db, "memories", "normalized_content", "TEXT")?;
    super::helpers::add_column(db, "memories", "is_deleted", "INTEGER DEFAULT 0")?;
    super::helpers::add_column(db, "memories", "deleted_at", "TEXT")?;
    super::helpers::add_column(db, "memories", "extraction_status", "TEXT DEFAULT 'none'")?;
    super::helpers::add_column(db, "memories", "embedding_model", "TEXT")?;
    super::helpers::add_column(db, "memories", "extraction_model", "TEXT")?;
    super::helpers::add_column(db, "memories", "update_count", "INTEGER DEFAULT 0")?;
    super::helpers::add_column(db, "memories", "who", "TEXT")?;
    super::helpers::add_column(db, "memories", "why", "TEXT")?;
    super::helpers::add_column(db, "memories", "project", "TEXT")?;
    super::helpers::add_column(db, "memories", "pinned", "INTEGER DEFAULT 0")?;
    super::helpers::add_column(db, "memories", "importance", "REAL DEFAULT 0.5")?;
    super::helpers::add_column(db, "memories", "last_accessed", "TEXT")?;
    super::helpers::add_column(db, "memories", "access_count", "INTEGER DEFAULT 0")?;
    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS memory_history (
			id TEXT PRIMARY KEY,
			memory_id TEXT NOT NULL,
			event TEXT NOT NULL,
			old_content TEXT,
			new_content TEXT,
			changed_by TEXT NOT NULL,
			reason TEXT,
			metadata TEXT,
			created_at TEXT NOT NULL,
			FOREIGN KEY (memory_id) REFERENCES memories(id)
		);
	"###,
    )?;
    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS memory_jobs (
			id TEXT PRIMARY KEY,
			memory_id TEXT NOT NULL,
			job_type TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'pending',
			payload TEXT,
			result TEXT,
			attempts INTEGER DEFAULT 0,
			max_attempts INTEGER DEFAULT 3,
			leased_at TEXT,
			completed_at TEXT,
			failed_at TEXT,
			error TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			FOREIGN KEY (memory_id) REFERENCES memories(id)
		);
	"###,
    )?;
    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS entities (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL UNIQUE,
			entity_type TEXT NOT NULL,
			description TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
	"###,
    )?;

    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS relations (
			id TEXT PRIMARY KEY,
			source_entity_id TEXT NOT NULL,
			target_entity_id TEXT NOT NULL,
			relation_type TEXT NOT NULL,
			strength REAL DEFAULT 1.0,
			metadata TEXT,
			created_at TEXT NOT NULL,
			FOREIGN KEY (source_entity_id) REFERENCES entities(id),
			FOREIGN KEY (target_entity_id) REFERENCES entities(id)
		);
	"###,
    )?;

    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS memory_entity_mentions (
			memory_id TEXT NOT NULL,
			entity_id TEXT NOT NULL,
			PRIMARY KEY (memory_id, entity_id),
			FOREIGN KEY (memory_id) REFERENCES memories(id),
			FOREIGN KEY (entity_id) REFERENCES entities(id)
		);
	"###,
    )?;
    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS schema_migrations_audit (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			version INTEGER NOT NULL,
			applied_at TEXT NOT NULL,
			duration_ms INTEGER,
			checksum TEXT
		);
	"###,
    )?;
    db.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_memories_content_hash
			ON memories(content_hash);
		CREATE INDEX IF NOT EXISTS idx_memories_is_deleted
			ON memories(is_deleted);
		CREATE INDEX IF NOT EXISTS idx_memories_extraction_status
			ON memories(extraction_status);
		CREATE INDEX IF NOT EXISTS idx_memory_history_memory_id
			ON memory_history(memory_id);
		CREATE INDEX IF NOT EXISTS idx_memory_jobs_status
			ON memory_jobs(status);
		CREATE INDEX IF NOT EXISTS idx_memory_jobs_memory_id
			ON memory_jobs(memory_id);
		CREATE INDEX IF NOT EXISTS idx_relations_source
			ON relations(source_entity_id);
		CREATE INDEX IF NOT EXISTS idx_relations_target
			ON relations(target_entity_id);
		CREATE INDEX IF NOT EXISTS idx_memory_entity_mentions_entity
			ON memory_entity_mentions(entity_id);
	"###,
    )?;

    Ok(())
}
