use crate::{Connection, Error, Params, Result, Value};

pub fn acquire_epoch(conn: &mut dyn Connection, owner: &str, now: &str) -> Result<u64> {
    if owner.is_empty() || now.is_empty() {
        return Err(Error::Invalid(
            "owner and acquisition time are required".into(),
        ));
    }
    crate::executor::transaction(conn, "BEGIN IMMEDIATE", |conn| {
        let rows = conn.query(
            "INSERT INTO core_owner(id, epoch, owner, acquired_at) VALUES(1, 1, ?, ?)
             ON CONFLICT(id) DO UPDATE SET epoch = epoch + 1, owner = excluded.owner,
             acquired_at = excluded.acquired_at WHERE epoch < 9223372036854775807
             RETURNING epoch",
            Params::Positional(&[Value::from(owner), Value::from(now)]),
        )?;
        rows.first("epoch")
            .and_then(Value::as_i64)
            .and_then(|epoch| u64::try_from(epoch).ok())
            .ok_or_else(|| Error::Invalid("owner epoch exhausted or invalid".into()))
    })
}

pub fn acquire_repair_epoch(conn: &mut dyn Connection, owner: &str, now: &str) -> Result<u64> {
    if owner.is_empty() || chrono::DateTime::parse_from_rfc3339(now).is_err() {
        return Err(Error::Invalid(
            "repair owner and RFC3339 time are required".into(),
        ));
    }
    crate::executor::transaction(conn, "BEGIN IMMEDIATE", |conn| {
        for table in ["core_owner", "core_request_results"] {
            let rows = conn.query(
                &format!("PRAGMA integrity_check('{}')", table),
                Params::None,
            )?;
            if rows.len() != 1 || rows.rows[0].first().and_then(Value::as_str) != Some("ok") {
                return Err(Error::Invalid(
                    "Repair authority metadata is corrupt".into(),
                ));
            }
        }
        let authority = conn.query(
            "SELECT id, epoch, owner, acquired_at FROM core_owner",
            Params::None,
        )?;
        if authority.len() != 1
            || authority.first("id").and_then(Value::as_i64) != Some(1)
            || !authority
                .first("epoch")
                .and_then(Value::as_i64)
                .is_some_and(|epoch| epoch > 0)
        {
            return Err(Error::Invalid(
                "Repair requires an existing positive owner epoch".into(),
            ));
        }
        conn.query("SELECT request_id, op, fingerprint, result, epoch, committed_at FROM core_request_results LIMIT 0", Params::None)?;
        conn.execute("DELETE FROM core_request_results WHERE 0", Params::None)?;
        let rows = conn.query("UPDATE core_owner SET epoch=epoch+1, owner=?, acquired_at=? WHERE id=1 AND epoch>0 AND epoch<9223372036854775807 RETURNING epoch", Params::Positional(&[Value::from(owner), Value::from(now)]))?;
        rows.first("epoch")
            .and_then(Value::as_i64)
            .and_then(|epoch| u64::try_from(epoch).ok())
            .ok_or_else(|| Error::Invalid("Repair authority epoch exhausted".into()))
    })
}

pub fn check_epoch(conn: &mut dyn Connection, epoch: u64) -> Result<()> {
    let rows = conn.query("SELECT epoch FROM core_owner WHERE id = 1", Params::None)?;
    let actual = rows
        .first("epoch")
        .and_then(Value::as_i64)
        .and_then(|value| u64::try_from(value).ok());
    if actual == Some(epoch) && epoch > 0 {
        Ok(())
    } else {
        Err(Error::StaleEpoch {
            expected: epoch,
            actual,
        })
    }
}
