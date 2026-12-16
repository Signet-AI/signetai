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
