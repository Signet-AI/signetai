use super::{add_column, has_table};
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if has_table(conn, "transcript_capture_jobs")? {
        add_column(
            conn,
            "transcript_capture_jobs",
            "source_identity",
            r###"TEXT"###,
        )?;
        add_column(
            conn,
            "transcript_capture_jobs",
            "source_sha256",
            r###"TEXT"###,
        )?;
        add_column(
            conn,
            "transcript_capture_jobs",
            "source_size_bytes",
            r###"INTEGER"###,
        )?;
        add_column(
            conn,
            "transcript_capture_jobs",
            "source_mtime_ms",
            r###"REAL"###,
        )?;
        add_column(
            conn,
            "transcript_capture_jobs",
            "source_format",
            r###"TEXT"###,
        )?;
        add_column(conn, "transcript_capture_jobs", "audit_path", r###"TEXT"###)?;
        conn.execute_batch(
            r###"
		CREATE INDEX IF NOT EXISTS idx_transcript_capture_jobs_source_identity
			ON transcript_capture_jobs(agent_id, source_identity, status);
		CREATE INDEX IF NOT EXISTS idx_transcript_capture_jobs_source_digest
			ON transcript_capture_jobs(agent_id, source_sha256);
	"###,
        )?;
    }
    Ok(())
}
