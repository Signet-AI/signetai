use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(
        conn,
        "source_import_jobs",
        "duplicate_mode",
        r###"TEXT NOT NULL DEFAULT 'skip' CHECK (duplicate_mode IN ('skip','replace','reimport'))"###,
    )?;
    add_column(conn, "source_import_jobs", "next_attempt_at", r###"TEXT"###)?;
    add_column(conn, "source_import_files", "error", r###"TEXT"###)?;
    Ok(())
}
