use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection) -> Result<()> {
    add_column(
        conn,
        "telemetry_install",
        "first_remember_at",
        r###"TEXT"###,
    )?;
    add_column(conn, "telemetry_install", "first_recall_at", r###"TEXT"###)?;
    Ok(())
}
