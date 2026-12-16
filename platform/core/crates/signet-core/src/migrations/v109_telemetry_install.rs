use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS telemetry_install (
			id TEXT PRIMARY KEY,
			created_at TEXT NOT NULL
		);
	"###,
    )?;
    Ok(())
}
