use crate::compartments::{self as c, query, run};
use crate::executor::Tx;
use crate::{Error, Result, Value};

pub(super) fn prepare(tx: &mut Tx<'_>) -> Result<()> {
    let conn = &mut *tx.conn;
    if !c::exists(conn, "fts_shard_repairs")? || !c::exists(conn, "fts_shard_pending")? {
        return Ok(());
    }
    c::initialize_fts_partition_repairs(conn)?;
    c::install_fts_admission_triggers(conn)?;
    conn.execute_batch("CREATE TEMP TABLE IF NOT EXISTS fts_admission_turn_dirty(base TEXT NOT NULL,rowid INTEGER NOT NULL,PRIMARY KEY(base,rowid))")?;
    for event in ["INSERT", "UPDATE"] {
        conn.execute_batch(&format!("CREATE TEMP TRIGGER IF NOT EXISTS fts_admission_turn_dirty_{} AFTER {event} ON main.fts_shard_dirty BEGIN INSERT INTO fts_admission_turn_dirty VALUES(new.base,new.rowid) ON CONFLICT(base,rowid) DO NOTHING; END", event.to_lowercase()))?;
    }
    Ok(())
}

fn number(rows: &crate::Rows, key: &str) -> Result<i64> {
    rows.first(key)
        .and_then(Value::as_i64)
        .ok_or_else(|| Error::Invalid(format!("invalid_fts_{key}")))
}

fn remove(tx: &mut Tx<'_>, base: &str, generation: i64, rowid: i64) -> Result<()> {
    let conn = &mut *tx.conn;
    let old = query(
        conn,
        "SELECT partition_id FROM fts_shard_members WHERE base=? AND generation=? AND rowid=?",
        &[base.into(), generation.into(), rowid.into()],
    )?;
    if let Some(id) = old.first("partition_id").and_then(Value::as_i64) {
        if id < 1 {
            return Err(Error::Invalid("invalid_fts_admission_key".into()));
        }
        run(
            conn,
            &format!("DELETE FROM {base}__admission_{id} WHERE rowid=?"),
            &[rowid.into()],
        )?;
        run(
            conn,
            "DELETE FROM fts_shard_members WHERE base=? AND generation=? AND rowid=?",
            &[base.into(), generation.into(), rowid.into()],
        )?;
        run(
            conn,
            "UPDATE fts_shard_keys SET row_count=row_count-1 WHERE id=?",
            &[id.into()],
        )?;
    }
    Ok(())
}

fn move_member(
    tx: &mut Tx<'_>,
    base: &str,
    generation: i64,
    rowid: i64,
    preparing: bool,
) -> Result<()> {
    remove(tx, base, generation, rowid)?;
    let conn = &mut *tx.conn;
    let (_, columns) = c::fts_source(base)?;
    let sql = c::fts_admission_rows_sql(
        conn,
        base,
        "r.rowid=?",
        if preparing {
            "_fts_build.job_id"
        } else {
            "NULL"
        },
        false,
    )?;
    let row = query(
        conn,
        &format!(
            "SELECT r.*,{} fingerprint FROM ({sql}) r",
            c::admission_fingerprint("r")
        ),
        &[rowid.into()],
    )?;
    if row.is_empty() {
        return Ok(());
    }
    let fingerprint = row
        .first("fingerprint")
        .and_then(Value::as_str)
        .ok_or_else(|| Error::Invalid("invalid_fts_admission_key".into()))?;
    let mut key = query(
        conn,
        if preparing {
            "SELECT id,generation FROM fts_shard_keys WHERE base=? AND generation=? AND fingerprint=?"
        } else {
            "SELECT id,generation FROM fts_shard_keys WHERE base=? AND generation<=? AND fingerprint=? AND retired_generation IS NULL ORDER BY generation LIMIT 1"
        },
        &[base.into(), generation.into(), fingerprint.into()],
    )?;
    if key.is_empty() {
        let mut args = vec![base.into(), generation.into()];
        for field in [
            "fingerprint",
            "agent_id",
            "visibility",
            "project",
            "compartment_id",
            "embedding_compartment_id",
            "in_flight_jobs",
        ] {
            args.push(row.first(field).cloned().unwrap_or(Value::Null));
        }
        run(
            conn,
            "INSERT INTO fts_shard_keys(base,generation,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) VALUES(?,?,?,?,?,?,?,?,?)",
            &args,
        )?;
        key = query(
            conn,
            "SELECT id,generation FROM fts_shard_keys WHERE base=? AND generation=? AND fingerprint=?",
            &[base.into(), generation.into(), fingerprint.into()],
        )?;
        let id = number(&key, "id")?;
        let schema = query(
            conn,
            "SELECT sql FROM sqlite_master WHERE name=?",
            &[base.into()],
        )?;
        let schema = schema
            .first("sql")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Invalid("fts_schema_missing".into()))?;
        let name = regex::Regex::new(
            r#"(?i)CREATE VIRTUAL TABLE\s+(?:IF NOT EXISTS\s+)?["`\[]?\w+["`\]]?"#,
        )
        .map_err(|e| Error::Invalid(e.to_string()))?;
        let content = regex::Regex::new(r",\s*content(?:_rowid)?\s*=\s*'[^']*'")
            .map_err(|e| Error::Invalid(e.to_string()))?;
        let schema = name.replace(
            schema,
            format!("CREATE VIRTUAL TABLE {base}__admission_{id}"),
        );
        conn.execute_batch(&content.replace_all(&schema, ""))?;
    }
    let id = number(&key, "id")?;
    let key_generation = number(&key, "generation")?;
    let mut args = vec![rowid.into()];
    args.extend(
        columns
            .iter()
            .map(|column| row.first(column).cloned().unwrap_or(Value::Null)),
    );
    run(
        conn,
        &format!(
            "INSERT INTO {base}__admission_{id}(rowid,{}) VALUES(?,{})",
            columns.join(","),
            vec!["?"; columns.len()].join(",")
        ),
        &args,
    )?;
    run(
        conn,
        "INSERT INTO fts_shard_members(base,generation,rowid,partition_id) VALUES(?,?,?,?)",
        &[base.into(), key_generation.into(), rowid.into(), id.into()],
    )?;
    run(
        conn,
        "UPDATE fts_shard_keys SET row_count=row_count+1 WHERE id=?",
        &[id.into()],
    )
}

use crate::shard_ops::Step;
fn step(phase: &str, updated: usize) -> Step {
    Step {
        phase: phase.into(),
        updated,
    }
}

pub(super) fn repair(tx: &mut Tx<'_>, base: &str) -> Result<Step> {
    c::fts_source(base)?;
    let state = query(
        &mut *tx.conn,
        "SELECT * FROM fts_shard_repairs WHERE base=?",
        &[base.into()],
    )?;
    if state.is_empty() || state.first("source_root") == Some(&Value::Null) {
        return Ok(step("unavailable", 0));
    }
    if state.first("job_id") != Some(&Value::Null) {
        return Ok(step("busy", 0));
    }
    let generation = number(&state, "active_generation")?;
    let building = state.first("building_generation").and_then(Value::as_i64);
    let dirty = query(
        &mut *tx.conn,
        "SELECT rowid FROM fts_shard_dirty WHERE base=? ORDER BY rowid LIMIT 100",
        &[base.into()],
    )?;
    for row in &dirty.rows {
        let rowid = row
            .first()
            .and_then(Value::as_i64)
            .ok_or_else(|| Error::Invalid("invalid_fts_dirty_row".into()))?;
        let live = query(
            &mut *tx.conn,
            "SELECT generation FROM fts_shard_members WHERE base=? AND rowid=?",
            &[base.into(), rowid.into()],
        )?;
        for member in live.rows {
            if let Some(old) = member.first().and_then(Value::as_i64) {
                remove(tx, base, old, rowid)?;
            }
        }
        if generation > 0 {
            move_member(tx, base, generation, rowid, false)?;
        }
        if let Some(building) = building {
            move_member(tx, base, building, rowid, true)?;
        }
        run(
            &mut *tx.conn,
            "DELETE FROM fts_shard_dirty WHERE base=? AND rowid=?",
            &[base.into(), rowid.into()],
        )?;
    }
    if !dirty.is_empty() {
        return Ok(step("copying", dirty.len()));
    }
    let phase = state.first("phase").and_then(Value::as_str).unwrap_or("");
    if phase == "ready" {
        let marker = format!("{base}:duplicate_scan");
        let scan = query(
            &mut *tx.conn,
            "SELECT phase,cursor FROM fts_shard_repairs WHERE base=?",
            &[marker.clone().into()],
        )?;
        if scan.first("phase").and_then(Value::as_str) != Some("complete") {
            let cursor = scan.first("cursor").and_then(Value::as_i64).unwrap_or(0);
            let rows = query(
                &mut *tx.conn,
                "SELECT DISTINCT rowid FROM fts_shard_members WHERE base=? AND rowid>? ORDER BY rowid LIMIT 100",
                &[base.into(), cursor.into()],
            )?;
            let mut cursor = cursor;
            for row in &rows.rows {
                cursor = row
                    .first()
                    .and_then(Value::as_i64)
                    .ok_or_else(|| Error::Invalid("invalid_fts_dirty_row".into()))?;
                let live = query(
                    &mut *tx.conn,
                    "SELECT m.partition_id FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id JOIN fts_shard_repairs r ON r.base=m.base WHERE m.base=? AND m.rowid=? AND k.retired_generation IS NULL AND m.generation<=r.active_generation LIMIT 2",
                    &[base.into(), cursor.into()],
                )?;
                if live.len() > 1 {
                    run(
                        &mut *tx.conn,
                        "INSERT OR IGNORE INTO fts_shard_dirty(base,rowid) VALUES(?,?)",
                        &[base.into(), cursor.into()],
                    )?;
                    let pending =
                        c::fts_pending_rows_sql(&mut *tx.conn, base, &format!("r.rowid={cursor}"))?;
                    tx.conn.execute_batch(&pending)?;
                }
            }
            run(
                &mut *tx.conn,
                "INSERT INTO fts_shard_repairs(base,phase,cursor) VALUES(?,?,?) ON CONFLICT(base) DO UPDATE SET phase=excluded.phase,cursor=excluded.cursor",
                &[
                    marker.into(),
                    if rows.len() < 100 {
                        "complete".into()
                    } else {
                        "scanning".into()
                    },
                    cursor.into(),
                ],
            )?;
            if !rows.is_empty() {
                return Ok(step("copying", rows.len()));
            }
        }
        let keys = query(
            &mut *tx.conn,
            "SELECT id FROM fts_shard_keys WHERE base=? AND retired_generation IS NOT NULL ORDER BY retired_generation,id LIMIT 1",
            &[base.into()],
        )?;
        if let Some(id) = keys.first("id").and_then(Value::as_i64) {
            let members = query(
                &mut *tx.conn,
                "SELECT generation,rowid FROM fts_shard_members WHERE partition_id=? ORDER BY rowid LIMIT 100",
                &[id.into()],
            )?;
            if members.is_empty() {
                tx.conn
                    .execute_batch(&format!("DROP TABLE {base}__admission_{id}"))?;
                run(
                    &mut *tx.conn,
                    "DELETE FROM fts_shard_repair_partitions WHERE base=? AND partition_id=?",
                    &[base.into(), id.into()],
                )?;
                run(
                    &mut *tx.conn,
                    "DELETE FROM fts_shard_keys WHERE id=?",
                    &[id.into()],
                )?;
                return Ok(step("copying", 1));
            }
            for i in 0..members.len() {
                let generation = members
                    .value(i, "generation")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| Error::Invalid("invalid_fts_admission_key".into()))?;
                let rowid = members
                    .value(i, "rowid")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| Error::Invalid("invalid_fts_admission_key".into()))?;
                remove(tx, base, generation, rowid)?;
            }
            return Ok(step("copying", members.len()));
        }
        return Ok(step("ready", 0));
    }
    if phase == "pending" {
        run(
            &mut *tx.conn,
            "UPDATE fts_shard_repairs SET phase='copying',last_generation=last_generation+1,building_generation=last_generation+1,cursor=0,partition_cursor=0,job_id=NULL WHERE base=?",
            &[base.into()],
        )?;
        return Ok(step("copying", 0));
    }
    if phase == "prepared" {
        let building = building.ok_or_else(|| Error::Invalid("invalid_fts_repair_state".into()))?;
        run(
            &mut *tx.conn,
            "UPDATE fts_shard_keys SET retired_generation=? WHERE base=? AND generation<? AND retired_generation IS NULL",
            &[building.into(), base.into(), building.into()],
        )?;
        run(
            &mut *tx.conn,
            "UPDATE fts_shard_repairs SET phase='ready',active_generation=building_generation,building_generation=NULL,job_id=NULL,cursor=0,partition_cursor=0 WHERE base=?",
            &[base.into()],
        )?;
        return Ok(step("copying", 0));
    }
    if !["copying", "verify"].contains(&phase) {
        return Err(Error::Invalid("invalid_fts_repair_phase".into()));
    }
    let building = building.ok_or_else(|| Error::Invalid("invalid_fts_repair_state".into()))?;
    let cursor = number(&state, "cursor")?;
    let (table, columns) = c::fts_source(base)?;
    let rows = query(
        &mut *tx.conn,
        &format!("SELECT rowid FROM {table} WHERE rowid>? ORDER BY rowid LIMIT 100"),
        &[cursor.into()],
    )?;
    let mut cursor = cursor;
    for row in &rows.rows {
        cursor = row
            .first()
            .and_then(Value::as_i64)
            .ok_or_else(|| Error::Invalid("invalid_fts_repair_cursor".into()))?;
        if phase == "copying" {
            move_member(tx, base, building, cursor, true)?;
        } else {
            let admission = c::fts_admission_rows_sql(
                &mut *tx.conn,
                base,
                "r.rowid=?",
                "_fts_build.job_id",
                false,
            )?;
            let expected = query(
                &mut *tx.conn,
                &format!(
                    "SELECT r.*,{} fingerprint FROM ({admission}) r",
                    c::admission_fingerprint("r")
                ),
                &[cursor.into()],
            )?;
            if !expected.is_empty() {
                let actual = query(
                    &mut *tx.conn,
                    "SELECT k.id,k.fingerprint FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base=? AND m.generation=? AND m.rowid=?",
                    &[base.into(), building.into(), cursor.into()],
                )?;
                let id = number(&actual, "id")?;
                let indexed = query(
                    &mut *tx.conn,
                    &format!(
                        "SELECT {} FROM {base}__admission_{id} WHERE rowid=?",
                        columns.join(",")
                    ),
                    &[cursor.into()],
                )?;
                if expected.first("fingerprint") != actual.first("fingerprint")
                    || columns
                        .iter()
                        .any(|column| expected.first(column) != indexed.first(column))
                {
                    return Err(Error::Invalid("fts_repair_verification_failed".into()));
                }
            }
        }
    }
    let next = if rows.len() < 100 {
        if phase == "copying" {
            "verify"
        } else {
            "prepared"
        }
    } else {
        phase
    };
    run(
        &mut *tx.conn,
        "UPDATE fts_shard_repairs SET phase=?,cursor=?,partition_cursor=0 WHERE base=?",
        &[
            next.into(),
            if rows.len() < 100 {
                0.into()
            } else {
                cursor.into()
            },
            base.into(),
        ],
    )?;
    Ok(step(next, rows.len()))
}
