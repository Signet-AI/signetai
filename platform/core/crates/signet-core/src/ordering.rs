use crate::{Connection, Error, Params, Result, Value};

pub fn acquire_epoch(conn: &mut dyn Connection, owner: &str, now: &str) -> Result<u64> {
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let result = (|| {
        conn.execute_batch("CREATE TABLE IF NOT EXISTS core_owner(id INTEGER PRIMARY KEY CHECK(id=1),epoch INTEGER NOT NULL,owner TEXT NOT NULL,acquired_at TEXT NOT NULL)")?;
        conn.execute("INSERT INTO core_owner VALUES(1,1,?,?) ON CONFLICT(id) DO UPDATE SET epoch=epoch+1,owner=excluded.owner,acquired_at=excluded.acquired_at", Params::Positional(&[Value::from(owner), Value::from(now)]))?;
        let rows = conn.query("SELECT epoch FROM core_owner WHERE id=1", Params::None)?;
        let epoch = rows
            .first("epoch")
            .and_then(Value::as_i64)
            .and_then(|epoch| u64::try_from(epoch).ok())
            .ok_or_else(|| Error::Invalid("Invalid owner epoch".into()))?;
        conn.execute_batch("COMMIT")?;
        Ok(epoch)
    })();
    if result.is_err() {
        conn.execute_batch("ROLLBACK")?;
    }
    result
}

pub fn check_epoch(conn: &mut dyn Connection, epoch: u64) -> Result<()> {
    let rows = conn.query("SELECT epoch FROM core_owner WHERE id=1", Params::None)?;
    if rows
        .first("epoch")
        .and_then(Value::as_i64)
        .and_then(|value| u64::try_from(value).ok())
        == Some(epoch)
    {
        Ok(())
    } else {
        Err(Error::Invalid(
            "STALE_EPOCH: workspace owner has changed".into(),
        ))
    }
}
