use crate::{Connection, Params, Result};
pub fn rebuild_base_compartment_fts(db: &mut dyn Connection) -> Result<()> {
    if !db
        .query(
            "SELECT 1 FROM sqlite_schema WHERE name='compartments' UNION ALL SELECT 1 FROM pragma_table_info('memories') WHERE name='compartment_id'",
            Params::None,
        )?
        .is_empty()
    {
        return Err(crate::Error::Invalid(
            "L2c compartment FTS helper not integrated".into(),
        ));
    }
    Ok(())
}
pub fn rebuild_compartment_fts_shards(db: &mut dyn Connection) -> Result<()> {
    rebuild_base_compartment_fts(db)
}
