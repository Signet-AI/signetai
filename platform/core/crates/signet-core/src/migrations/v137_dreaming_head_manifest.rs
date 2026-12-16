use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(conn, "dreaming_passes", "head_revision", r###"INTEGER"###)?;
    add_column(conn, "dreaming_passes", "head_hash", r###"TEXT"###)?;
    add_column(
        conn,
        "dreaming_passes",
        "head_added",
        r###"INTEGER NOT NULL DEFAULT 0"###,
    )?;
    add_column(
        conn,
        "dreaming_passes",
        "head_updated",
        r###"INTEGER NOT NULL DEFAULT 0"###,
    )?;
    add_column(
        conn,
        "dreaming_passes",
        "head_removed",
        r###"INTEGER NOT NULL DEFAULT 0"###,
    )?;
    add_column(
        conn,
        "dreaming_passes",
        "head_deferred",
        r###"INTEGER NOT NULL DEFAULT 0"###,
    )?;
    add_column(
        conn,
        "dreaming_passes",
        "head_no_op",
        r###"INTEGER NOT NULL DEFAULT 0"###,
    )?;
    Ok(())
}
