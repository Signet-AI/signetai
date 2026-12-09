use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection) -> Result<()> {
    add_column(
        conn,
        "telemetry_install",
        "last_seen_version",
        r###"TEXT"###,
    )?;
    Ok(())
}
