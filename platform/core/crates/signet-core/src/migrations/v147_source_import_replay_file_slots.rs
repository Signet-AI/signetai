use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_source_import_files_job_state ON source_import_files(job_id, state)"###)?;
    Ok(())
}
