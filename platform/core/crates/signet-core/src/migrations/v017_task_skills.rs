use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let cols = super::helpers::columns(db, "scheduled_tasks")?;

    if !cols.contains("skill_name") {
        db.execute_batch("ALTER TABLE scheduled_tasks ADD COLUMN skill_name TEXT")?;
    }
    if !cols.contains("skill_mode") {
        db.execute_batch(
            r###"ALTER TABLE scheduled_tasks ADD COLUMN skill_mode TEXT
			 CHECK (skill_mode IN ('inject', 'slash') OR skill_mode IS NULL)"###,
        )?;
    }

    Ok(())
}
