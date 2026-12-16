use super::add_column;
use crate::error::Result;
use crate::storage::Connection;
use crate::storage::{Params, Value};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(r###"
		CREATE TABLE IF NOT EXISTS import_admission_ledger (
			key TEXT NOT NULL, agent_id TEXT NOT NULL, workspace_id TEXT NOT NULL DEFAULT '', file_name TEXT NOT NULL,
			status TEXT NOT NULL CHECK (status IN ('pending','processing','imported','duplicate','failed','quarantined','original_unavailable')),
			original_path TEXT NOT NULL, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
			request_fingerprint TEXT NOT NULL DEFAULT '', source_id TEXT, lease_token TEXT, lease_expires_at TEXT,
			attempt_count INTEGER NOT NULL DEFAULT 0, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS import_admission_events (
			id INTEGER PRIMARY KEY AUTOINCREMENT, admission_key TEXT NOT NULL, agent_id TEXT NOT NULL DEFAULT '',
			workspace_id TEXT NOT NULL DEFAULT '', event TEXT NOT NULL, created_at TEXT NOT NULL
		);
	"###)?;
    add_column(
        conn,
        "import_admission_ledger",
        "agent_id",
        r###"TEXT NOT NULL DEFAULT ''"###,
    )?;
    add_column(
        conn,
        "import_admission_ledger",
        "workspace_id",
        r###"TEXT NOT NULL DEFAULT ''"###,
    )?;
    add_column(
        conn,
        "import_admission_ledger",
        "request_fingerprint",
        r###"TEXT NOT NULL DEFAULT ''"###,
    )?;
    add_column(conn, "import_admission_ledger", "source_id", r###"TEXT"###)?;
    add_column(
        conn,
        "import_admission_ledger",
        "lease_token",
        r###"TEXT"###,
    )?;
    add_column(
        conn,
        "import_admission_ledger",
        "lease_expires_at",
        r###"TEXT"###,
    )?;
    add_column(
        conn,
        "import_admission_ledger",
        "attempt_count",
        r###"INTEGER NOT NULL DEFAULT 0"###,
    )?;
    add_column(conn, "import_admission_ledger", "error", r###"TEXT"###)?;
    add_column(
        conn,
        "import_admission_events",
        "agent_id",
        r###"TEXT NOT NULL DEFAULT ''"###,
    )?;
    add_column(
        conn,
        "import_admission_events",
        "workspace_id",
        r###"TEXT NOT NULL DEFAULT ''"###,
    )?;
    let info = conn.query("PRAGMA table_info(import_admission_ledger)", Params::None)?;
    let key_row =
        (0..info.len()).find(|i| info.value(*i, "name").and_then(Value::as_str) == Some("key"));
    if key_row.is_some_and(|i| info.value(i, "pk").and_then(Value::as_i64).unwrap_or(0) != 0) {
        conn.execute_batch("SAVEPOINT migration_158_rebuild_ledger")?;
        let result = (|| -> Result<()> {
            conn.execute_batch(r###"
			CREATE TABLE import_admission_ledger_v158 (
				key TEXT NOT NULL, agent_id TEXT NOT NULL DEFAULT '', workspace_id TEXT NOT NULL DEFAULT '',
				file_name TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','processing','imported','duplicate','failed','quarantined','original_unavailable')),
				original_path TEXT NOT NULL, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
				request_fingerprint TEXT NOT NULL DEFAULT '', source_id TEXT, lease_token TEXT, lease_expires_at TEXT,
				attempt_count INTEGER NOT NULL DEFAULT 0, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
			);
			INSERT INTO import_admission_ledger_v158 (key,agent_id,workspace_id,file_name,status,original_path,sha256,size_bytes,request_fingerprint,source_id,lease_token,lease_expires_at,attempt_count,error,created_at,updated_at)
			SELECT key,agent_id,workspace_id,file_name,status,original_path,sha256,size_bytes,request_fingerprint,source_id,lease_token,lease_expires_at,attempt_count,error,created_at,updated_at FROM import_admission_ledger;
			DROP TABLE import_admission_ledger;
			ALTER TABLE import_admission_ledger_v158 RENAME TO import_admission_ledger;
		"###)?;
            Ok(())
        })();
        if let Err(error) = result {
            let rollback = conn.execute_batch("ROLLBACK TO SAVEPOINT migration_158_rebuild_ledger");
            let release = conn.execute_batch("RELEASE migration_158_rebuild_ledger");
            rollback?;
            drop(release);
            return Err(error);
        }
        conn.execute_batch("RELEASE migration_158_rebuild_ledger")?;
    }
    conn.execute_batch(r###"
		CREATE UNIQUE INDEX IF NOT EXISTS uq_import_admission_scope_key ON import_admission_ledger(key, agent_id, workspace_id);
		CREATE INDEX IF NOT EXISTS idx_import_admission_status ON import_admission_ledger(agent_id, workspace_id, status, updated_at);
		CREATE INDEX IF NOT EXISTS idx_import_admission_events_key ON import_admission_events(admission_key, agent_id, workspace_id, id);
	"###)?;
    Ok(())
}
