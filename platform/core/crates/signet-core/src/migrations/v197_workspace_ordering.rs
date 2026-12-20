use super::Artifacts;
use crate::{Connection, Result};

pub(super) const ARTIFACTS: Artifacts = Artifacts {
    tables: &["core_owner", "core_request_results"],
    indexes: &["idx_core_request_results_committed_at"],
    triggers: &[],
    columns: &[],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS core_owner (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            epoch INTEGER NOT NULL CHECK (epoch > 0),
            owner TEXT NOT NULL,
            acquired_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS core_request_results (
            request_id TEXT PRIMARY KEY NOT NULL,
            op TEXT NOT NULL,
            fingerprint TEXT NOT NULL,
            result BLOB NOT NULL,
            epoch INTEGER NOT NULL CHECK (epoch > 0),
            committed_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_core_request_results_committed_at ON core_request_results(committed_at);",
    )
}
