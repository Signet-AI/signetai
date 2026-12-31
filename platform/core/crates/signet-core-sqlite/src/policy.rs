use signet_core::{Connection, Params, Result, Value};

pub fn configure(
    conn: &mut dyn Connection,
    readonly: bool,
    network_filesystem: bool,
    repair: bool,
) -> Result<()> {
    conn.execute_batch("PRAGMA foreign_keys=OFF")?;
    if repair {
        if readonly {
            conn.execute_batch("PRAGMA query_only=ON")?;
        }
        return Ok(());
    }
    if !readonly {
        signet_core::migrations::configure_evidence_purge_connection(conn)?;
        conn.execute_batch("PRAGMA auto_vacuum=INCREMENTAL")?;
        conn.execute_batch(if network_filesystem {
            "PRAGMA journal_mode=DELETE"
        } else {
            "PRAGMA journal_mode=WAL"
        })?;
    }
    conn.execute_batch(
        "PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA temp_store=MEMORY; PRAGMA analysis_limit=400",
    )?;
    if readonly {
        conn.execute_batch("PRAGMA query_only=ON")?;
    }
    Ok(())
}

pub fn install_authority_epoch(conn: &mut dyn Connection) -> Result<()> {
    conn.execute_batch("CREATE TEMP TABLE IF NOT EXISTS signet_authority_epoch (id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL); INSERT OR IGNORE INTO signet_authority_epoch VALUES (1,0)")?;
    for table in [
        "users",
        "groups",
        "group_members",
        "organization",
        "api_keys",
        "auth_sessions",
        "devices",
        "agents",
        "device_authorizations",
        "classification_assignments",
        "classification_audience",
        "org_jobs",
        "classifications",
        "compartments",
        "compartment_members",
    ] {
        let rows = conn.query(&format!("PRAGMA table_info(\"{table}\")"), Params::None)?;
        let columns: Vec<String> = rows
            .rows
            .iter()
            .filter_map(|row| row.get(1).and_then(Value::as_str).map(str::to_owned))
            .collect();
        if columns.is_empty() {
            continue;
        }
        for event in ["INSERT", "DELETE", "UPDATE"] {
            conn.execute_batch(&format!(
                "DROP TRIGGER IF EXISTS temp.\"signet_authority_{table}_{event}\""
            ))?;
        }
        for event in ["INSERT", "DELETE"] {
            conn.execute_batch(&format!("CREATE TEMP TRIGGER IF NOT EXISTS \"signet_authority_{table}_{event}\" AFTER {event} ON main.\"{table}\" BEGIN UPDATE signet_authority_epoch SET epoch=epoch+1 WHERE id=1; END"))?;
        }
        let changed = columns
            .iter()
            .filter(|column| {
                !(matches!(
                    column.as_str(),
                    "last_used_at" | "last_seen_at" | "updated_at"
                ) || table == "org_jobs" && column.as_str() == "progress_json")
            })
            .map(|column| {
                let quoted = format!("\"{}\"", column.replace('"', "\"\""));
                format!("OLD.{quoted} IS NOT NEW.{quoted}")
            })
            .collect::<Vec<_>>()
            .join(" OR ");
        if !changed.is_empty() {
            conn.execute_batch(&format!("CREATE TEMP TRIGGER IF NOT EXISTS \"signet_authority_{table}_UPDATE\" AFTER UPDATE ON main.\"{table}\" WHEN {changed} BEGIN UPDATE signet_authority_epoch SET epoch=epoch+1 WHERE id=1; END"))?;
        }
    }
    Ok(())
}
