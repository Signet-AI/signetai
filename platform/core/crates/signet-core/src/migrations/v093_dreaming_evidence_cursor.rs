use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let columns = super::helpers::columns(db, "dreaming_state")?;
    if !columns.contains("evidence_cursor") {
        db.execute_batch("ALTER TABLE dreaming_state ADD COLUMN evidence_cursor TEXT")?;
    }

    Ok(())
}
