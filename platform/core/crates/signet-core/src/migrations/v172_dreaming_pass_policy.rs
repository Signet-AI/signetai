use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS dreaming_policies (
			hash TEXT PRIMARY KEY,
			text TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
	"###,
    )?;
    add_column(conn, "dreaming_passes", "policy_hash", r###"TEXT"###)?;
    add_column(
        conn,
        "dreaming_passes",
        "policy_source",
        r###"TEXT CHECK (policy_source IN ('default', 'custom'))"###,
    )?;
    Ok(())
}
