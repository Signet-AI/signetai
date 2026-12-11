use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS entity_communities (
			id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL,
			name TEXT,
			cohesion REAL DEFAULT 0.0,
			member_count INTEGER DEFAULT 0,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		)
	"###,
    )?;

    db.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_entity_communities_agent ON entity_communities(agent_id)",
    )?;
    let cols = super::helpers::columns(db, "entities")?;
    if !cols.contains("community_id") {
        db.execute_batch(
            "ALTER TABLE entities ADD COLUMN community_id TEXT REFERENCES entity_communities(id)",
        )?;
    }

    Ok(())
}
