use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    super::helpers::add_column(db, "entities", "canonical_name", "TEXT")?;
    super::helpers::add_column(db, "entities", "mentions", "INTEGER DEFAULT 0")?;
    super::helpers::add_column(db, "entities", "embedding", "BLOB")?;
    super::helpers::add_column(db, "relations", "mentions", "INTEGER DEFAULT 1")?;
    super::helpers::add_column(db, "relations", "confidence", "REAL DEFAULT 0.5")?;
    super::helpers::add_column(db, "relations", "updated_at", "TEXT")?;
    super::helpers::add_column(db, "memory_entity_mentions", "mention_text", "TEXT")?;
    super::helpers::add_column(db, "memory_entity_mentions", "confidence", "REAL")?;
    super::helpers::add_column(db, "memory_entity_mentions", "created_at", "TEXT")?;
    db.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_entities_canonical_name ON entities(canonical_name)",
    )?;
    db.execute_batch("CREATE INDEX IF NOT EXISTS idx_relations_composite ON relations(source_entity_id, relation_type)")?;

    Ok(())
}
