use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(
        conn,
        "telemetry_events",
        "source",
        r###"TEXT NOT NULL DEFAULT 'daemon'"###,
    )?;
    add_column(conn, "telemetry_events", "claim_token", r###"TEXT"###)?;
    add_column(conn, "telemetry_events", "claimed_at", r###"TEXT"###)?;
    conn.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_telemetry_events_queue
			ON telemetry_events(source, sent_to_posthog, claimed_at, timestamp);
	"###,
    )?;
    Ok(())
}
