use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    for table in ["entities", "entity_aspects", "entity_dependencies"] {
        super::helpers::add_column(db, table, "status", "TEXT NOT NULL DEFAULT 'active'")?;
        super::helpers::add_column(db, table, "archived_at", "TEXT")?;
        super::helpers::add_column(db, table, "archived_by", "TEXT")?;
        super::helpers::add_column(db, table, "archive_reason", "TEXT")?;
    }

    for table in ["entities", "entity_aspects"] {
        super::helpers::add_column(db, table, "proposal_id", "TEXT")?;
        super::helpers::add_column(db, table, "proposal_evidence", "TEXT NOT NULL DEFAULT '[]'")?;
    }

    super::helpers::add_column(
        db,
        "entity_attributes",
        "version",
        "INTEGER NOT NULL DEFAULT 1",
    )?;
    super::helpers::add_column(db, "entity_attributes", "version_root_id", "TEXT")?;
    super::helpers::add_column(db, "entity_attributes", "previous_attribute_id", "TEXT")?;
    super::helpers::add_column(db, "entity_attributes", "archived_at", "TEXT")?;
    super::helpers::add_column(db, "entity_attributes", "archived_by", "TEXT")?;
    super::helpers::add_column(db, "entity_attributes", "archive_reason", "TEXT")?;
    db.execute_batch(
        "UPDATE entity_attributes SET version_root_id = id WHERE version_root_id IS NULL",
    )?;

    db.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_entities_status
			ON entities(agent_id, status, updated_at DESC);
		CREATE INDEX IF NOT EXISTS idx_entity_aspects_status
			ON entity_aspects(agent_id, entity_id, status);
		CREATE INDEX IF NOT EXISTS idx_entity_attributes_version_root
			ON entity_attributes(agent_id, version_root_id, version DESC);
		CREATE INDEX IF NOT EXISTS idx_entity_attributes_claim_version
			ON entity_attributes(agent_id, aspect_id, group_key, claim_key, version DESC);
		CREATE INDEX IF NOT EXISTS idx_entity_dependencies_status
			ON entity_dependencies(agent_id, status, updated_at DESC);
		CREATE INDEX IF NOT EXISTS idx_entities_proposal
			ON entities(agent_id, proposal_id);
		CREATE INDEX IF NOT EXISTS idx_entity_aspects_proposal
			ON entity_aspects(agent_id, proposal_id);
	"###,
    )?;

    Ok(())
}
