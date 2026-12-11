use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let cols = super::helpers::columns(db, "entity_attributes")?;
    if !cols.contains("group_key") {
        db.execute_batch("ALTER TABLE entity_attributes ADD COLUMN group_key TEXT")?;
    }

    db.execute_batch(
        r###"CREATE INDEX IF NOT EXISTS idx_entity_attributes_group_key
			ON entity_attributes(agent_id, aspect_id, group_key, status)
			WHERE group_key IS NOT NULL"###,
    )?;

    db.execute_batch(
        r###"CREATE INDEX IF NOT EXISTS idx_entity_attributes_group_claim
			ON entity_attributes(agent_id, aspect_id, group_key, claim_key, status)
			WHERE claim_key IS NOT NULL"###,
    )?;

    Ok(())
}
