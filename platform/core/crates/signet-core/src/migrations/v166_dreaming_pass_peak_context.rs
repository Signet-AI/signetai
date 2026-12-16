use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(
        conn,
        "dreaming_passes",
        "tokens_peak_context",
        r###"INTEGER"###,
    )?;
    Ok(())
}
