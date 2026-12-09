use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(
        conn,
        "dreaming_evidence_exclusions",
        "failure_class",
        r###"TEXT NOT NULL DEFAULT 'unknown' CHECK (failure_class IN ('incomplete_transcript', 'source_projection', 'scope_mismatch', 'quote_mismatch', 'unknown'))"###,
    )?;
    add_column(
        conn,
        "dreaming_evidence_exclusions",
        "source_fingerprint",
        r###"TEXT"###,
    )?;
    add_column(
        conn,
        "dreaming_evidence_exclusions",
        "retry_count",
        r###"INTEGER NOT NULL DEFAULT 0"###,
    )?;
    add_column(
        conn,
        "dreaming_evidence_exclusions",
        "last_requeued_at",
        r###"TEXT"###,
    )?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_dreaming_evidence_exclusions_retry ON dreaming_evidence_exclusions (resolved_at, requeue_requested_at, failure_class, retry_count, last_requeued_at)"###)?;
    Ok(())
}
