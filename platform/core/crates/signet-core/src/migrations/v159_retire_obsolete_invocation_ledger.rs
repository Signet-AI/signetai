use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection) -> Result<()> {
    conn.execute_batch(r###"DROP TABLE IF EXISTS mcp_invocations"###)?;
    Ok(())
}
