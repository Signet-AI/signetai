use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(r###"DROP TABLE IF EXISTS ingestion_jobs"###)?;
    Ok(())
}
