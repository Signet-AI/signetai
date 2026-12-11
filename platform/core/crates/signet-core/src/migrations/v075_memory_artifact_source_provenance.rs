use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    super::helpers::add_column(db, "memory_artifacts", "source_id", "TEXT")?;
    super::helpers::add_column(db, "memory_artifacts", "source_root", "TEXT")?;
    super::helpers::add_column(db, "memory_artifacts", "source_external_id", "TEXT")?;
    super::helpers::add_column(db, "memory_artifacts", "source_parent_path", "TEXT")?;
    super::helpers::add_column(db, "memory_artifacts", "source_meta_json", "TEXT")?;

    db.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_memory_artifacts_agent_source
			ON memory_artifacts(agent_id, source_id, source_external_id);
		CREATE INDEX IF NOT EXISTS idx_memory_artifacts_agent_source_root
			ON memory_artifacts(agent_id, source_id, source_root);
	"###,
    )?;

    Ok(())
}
