use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(conn, "dreaming_passes", "tokens_input", r###"INTEGER"###)?;
    add_column(conn, "dreaming_passes", "tokens_output", r###"INTEGER"###)?;
    add_column(
        conn,
        "dreaming_passes",
        "tokens_cache_read",
        r###"INTEGER"###,
    )?;
    add_column(
        conn,
        "dreaming_passes",
        "tokens_cache_write",
        r###"INTEGER"###,
    )?;
    add_column(conn, "dreaming_passes", "tokens_cost", r###"REAL"###)?;
    Ok(())
}
