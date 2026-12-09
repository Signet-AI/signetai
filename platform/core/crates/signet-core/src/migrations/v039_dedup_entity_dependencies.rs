use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    db.execute_batch(
        r###"
		DELETE FROM entity_dependencies
		WHERE id NOT IN (
			SELECT MIN(id) FROM entity_dependencies
			GROUP BY source_entity_id, target_entity_id,
			         dependency_type, agent_id
		)
	"###,
    )?;

    db.execute_batch(
        r###"
		CREATE UNIQUE INDEX IF NOT EXISTS
			idx_entity_deps_unique
		ON entity_dependencies(
			source_entity_id, target_entity_id,
			dependency_type, agent_id
		)
	"###,
    )?;

    Ok(())
}
