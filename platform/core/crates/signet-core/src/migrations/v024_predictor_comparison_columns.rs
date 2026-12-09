use crate::{Connection, Result};
pub(super) fn up(_db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    Ok(())
}
