use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(
        conn,
        "dreaming_passes",
        "evidence_window_json",
        r###"TEXT"###,
    )?;
    add_column(conn, "dreaming_passes", "runbook_json", r###"TEXT"###)?;
    Ok(())
}
