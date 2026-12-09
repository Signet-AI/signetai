use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if !super::helpers::has_table(db, "memories")? {
        return Ok(());
    }
    super::helpers::add_column(db, "memories", "memory_kind", "TEXT")?;
    super::helpers::add_column(db, "memories", "evidence_meta", "TEXT")?;
    if super::helpers::has_column(db, "memories", "source_type")? {
        let values: Vec<_> = crate::memory_provenance::DAEMON_DERIVED_MEMORY_SOURCE_TYPES
            .iter()
            .map(|s| crate::Value::from(*s))
            .collect();
        let placeholders = vec!["?"; values.len()].join(", ");
        db.execute(&format!("UPDATE memories SET memory_kind = 'episodic' WHERE memory_kind IS NULL AND (source_type IS NULL OR source_type NOT IN ({placeholders}))"),crate::Params::Positional(&values))?;
    } else {
        db.execute_batch("UPDATE memories SET memory_kind = 'episodic' WHERE memory_kind IS NULL")?;
    }

    Ok(())
}
