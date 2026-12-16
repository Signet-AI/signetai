use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(
        conn,
        "telemetry_events",
        "delivery_attempts",
        r###"INTEGER NOT NULL DEFAULT 0"###,
    )?;
    add_column(conn, "telemetry_events", "last_attempt_at", r###"TEXT"###)?;
    add_column(conn, "telemetry_events", "sent_at", r###"TEXT"###)?;
    add_column(conn, "telemetry_events", "last_failure_code", r###"TEXT"###)?;
    conn.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS telemetry_delivery_state (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			window_started_at TEXT NOT NULL,
			success_count INTEGER NOT NULL DEFAULT 0,
			failure_count INTEGER NOT NULL DEFAULT 0,
			consecutive_failures INTEGER NOT NULL DEFAULT 0,
			last_attempt_at TEXT,
			last_success_at TEXT,
			last_failure_code TEXT,
			dropped_event_count INTEGER NOT NULL DEFAULT 0
		);
		INSERT OR IGNORE INTO telemetry_delivery_state (id, window_started_at)
		VALUES (1, CURRENT_TIMESTAMP);
	"###,
    )?;
    Ok(())
}
