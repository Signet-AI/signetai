use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    for table in [
        "entities",
        "entity_communities",
        "entity_attributes",
        "entity_dependencies",
    ] {
        super::helpers::add_column(db, table, "source_id", "TEXT")?;
        super::helpers::add_column(db, table, "source_kind", "TEXT")?;
        super::helpers::add_column(db, table, "source_path", "TEXT")?;
        super::helpers::add_column(db, table, "source_root", "TEXT")?;
    }

    db.execute_batch("CREATE INDEX IF NOT EXISTS idx_entities_source ON entities(agent_id, source_id, source_path)")?;
    db.execute_batch("CREATE INDEX IF NOT EXISTS idx_entity_communities_source ON entity_communities(agent_id, source_id, source_path)")?;
    db.execute_batch("CREATE INDEX IF NOT EXISTS idx_entity_attributes_source ON entity_attributes(agent_id, source_id, source_path)")?;
    db.execute_batch("CREATE INDEX IF NOT EXISTS idx_entity_dependencies_source_origin ON entity_dependencies(agent_id, source_id, source_path)")?;

    Ok(())
}
