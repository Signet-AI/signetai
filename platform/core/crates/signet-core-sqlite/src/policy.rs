use signet_core::{Connection, Result};

pub fn configure(
    conn: &mut dyn Connection,
    readonly: bool,
    network_filesystem: bool,
    repair: bool,
) -> Result<()> {
    if repair { return Ok(()); }
    if !readonly {
        conn.execute_batch("PRAGMA auto_vacuum=INCREMENTAL")?;
        conn.execute_batch(if network_filesystem {
            "PRAGMA journal_mode=DELETE"
        } else {
            "PRAGMA journal_mode=WAL"
        })?;
    }
    conn.execute_batch("PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA recursive_triggers=ON; PRAGMA foreign_keys=OFF")?;
    Ok(())
}
