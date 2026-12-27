use signet_core::maintenance_contract::MaintenanceBudget;
use signet_core::{Connection, Error, Params, Result};
use signet_core_sqlite::Sqlite;
use std::time::Instant;

fn report(name: &str, result: Result<()>) {
    println!(
        "{name}: {}",
        match result {
            Ok(()) => "ok".to_owned(),
            Err(Error::Invalid(message)) => message,
            Err(error) => format!("unexpected {error}"),
        }
    );
}

fn main() -> Result<()> {
    let path = std::env::args()
        .nth(1)
        .ok_or_else(|| Error::Invalid("database path required".into()))?;
    let mut conn = Sqlite::open(&path, false, true, true, false)?;
    conn.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE probe(value)")?;
    let budget = MaintenanceBudget::default();

    conn.execute_batch("BEGIN")?;
    conn.begin_maintenance_budget(&budget)?;
    report(
        "execute",
        conn.execute("INSERT INTO probe VALUES(1)", Params::None)
            .map(drop),
    );
    report(
        "query",
        conn.query("INSERT INTO probe VALUES(2) RETURNING value", Params::None)
            .map(drop),
    );
    report(
        "batch",
        conn.execute_batch("SELECT 1; INSERT INTO probe VALUES(3)"),
    );
    let retained = conn.retain("INSERT INTO probe VALUES(4)")?;
    report(
        "retained",
        conn.retained_execute(retained, Params::None).map(drop),
    );
    report("read", conn.query("SELECT 1", Params::None).map(drop));
    conn.end_maintenance_budget()?;
    conn.execute_batch("COMMIT")?;

    conn.begin_maintenance_budget(&budget)?;
    report("begin immediate", conn.execute_batch("BEGIN IMMEDIATE"));
    report(
        "journal mode",
        conn.execute_batch("PRAGMA journal_mode=DELETE"),
    );
    conn.end_maintenance_budget()?;

    conn.execute_batch("BEGIN IMMEDIATE")?;
    conn.begin_maintenance_budget(&budget)?;
    report(
        "write transaction",
        conn.execute("INSERT INTO probe VALUES(5)", Params::None)
            .map(drop),
    );
    conn.end_maintenance_budget()?;
    conn.execute_batch("COMMIT")?;
    let stored = conn.query("SELECT value FROM probe ORDER BY value", Params::None)?;
    println!("stored: {:?}", stored.rows);
    cold_wal(&format!("{path}.wal-only"))
}

fn cold_wal(path: &str) -> Result<()> {
    let mut writer = Sqlite::open(path, false, true, true, false)?;
    writer.execute_batch(
        "PRAGMA page_size=512; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA synchronous=OFF;
        CREATE TABLE overflow(body); INSERT INTO overflow VALUES(randomblob(134217728))",
    )?;
    let read = "SELECT length(CAST(body AS TEXT)) FROM overflow";
    let started = Instant::now();
    Sqlite::open(path, false, true, false, false)?.query(read, Params::None)?;
    let unbounded = started.elapsed();
    let mut cold = Sqlite::open(path, false, true, false, false)?;
    let started = Instant::now();
    cold.begin_maintenance_budget(&MaintenanceBudget {
        deadline_ms: u64::try_from(unbounded.as_millis() / 8)
            .unwrap_or(u64::MAX)
            .max(1),
        ..MaintenanceBudget::default()
    })?;
    let stopped = cold.query(read, Params::None).is_err();
    let elapsed = started.elapsed();
    eprintln!("cold wal: {elapsed:?} of {unbounded:?}");
    println!(
        "cold wal stopped at its deadline: {}",
        stopped && elapsed < unbounded / 2
    );
    Ok(())
}
