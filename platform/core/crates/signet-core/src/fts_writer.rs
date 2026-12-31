use crate::compartments::{self as c, query, run};
use crate::executor::{RepairTurn, Tx};
use crate::shard_ops::Step;
use crate::turn_text::{uncut_text_sql, whole_words};
use crate::{Error, Params, Result, Rows, Value};

const PAGE: i64 = 100;
const PURGE_PAGE: i64 = 256;
const IMMEDIATE_PARTS: i64 = 24;
const IMMEDIATE_BYTES: i64 = 1024 * 1024;
const MERGE_PAGES: i64 = 4;
const REBUILD_ROWS: i64 = 1000;
const REBUILD_BYTES: i64 = 256 * 1024;

fn invalid(message: &str) -> Error {
    Error::Invalid(message.into())
}

fn step(phase: &str, updated: usize) -> Step {
    Step {
        phase: phase.into(),
        updated,
    }
}

fn number(rows: &Rows, key: &str) -> Result<i64> {
    rows.first(key)
        .and_then(Value::as_i64)
        .ok_or_else(|| Error::Invalid(format!("invalid_fts_{key}")))
}

fn integers(rows: &Rows, key: &str, error: &str) -> Result<Vec<i64>> {
    (0..rows.len())
        .map(|i| {
            rows.value(i, key)
                .and_then(Value::as_i64)
                .ok_or_else(|| invalid(error))
        })
        .collect()
}

fn base_name(base: &str) -> Result<&'static str> {
    c::FTS_BASES
        .iter()
        .copied()
        .find(|candidate| *candidate == base)
        .ok_or_else(|| invalid("invalid_fts_dirty_row"))
}

fn partition(base: &str, id: i64) -> Result<String> {
    if id < 1 {
        return Err(invalid("invalid_fts_admission_key"));
    }
    Ok(format!("{base}__admission_{id}"))
}

fn exists(tx: &mut Tx<'_>, name: &str) -> Result<bool> {
    c::exists(&mut *tx.conn, name)
}

fn job_labels(tx: &mut Tx<'_>, base: &str, rowid: i64) -> Result<Vec<String>> {
    let sql =
        c::fts_admission_rows_sql(&mut *tx.conn, base, "r.rowid=?", "_fts_build.job_id", false)?;
    let rows = query(
        &mut *tx.conn,
        &format!("SELECT r.in_flight_jobs FROM ({sql}) r"),
        &[rowid.into()],
    )?;
    match rows.first("in_flight_jobs").and_then(Value::as_str) {
        Some(encoded) => {
            serde_json::from_str::<Vec<String>>(encoded).map_err(|e| Error::Invalid(e.to_string()))
        }
        None => Ok(Vec::new()),
    }
}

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

fn remove(tx: &mut Tx<'_>, base: &str, generation: i64, rowid: i64) -> Result<()> {
    let conn = &mut *tx.conn;
    let old = query(
        conn,
        "SELECT partition_id FROM fts_shard_members WHERE base=? AND generation=? AND rowid=?",
        &[base.into(), generation.into(), rowid.into()],
    )?;
    if let Some(id) = old.first("partition_id").and_then(Value::as_i64) {
        run(
            conn,
            &format!("DELETE FROM {} WHERE rowid=?", partition(base, id)?),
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
        .ok_or_else(|| invalid("invalid_fts_admission_key"))?;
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
            .ok_or_else(|| invalid("fts_schema_missing"))?;
        let name = regex::Regex::new(
            r#"(?i)CREATE VIRTUAL TABLE\s+(?:IF NOT EXISTS\s+)?["`\[]?\w+["`\]]?"#,
        )
        .map_err(|e| Error::Invalid(e.to_string()))?;
        let content = regex::Regex::new(r",\s*content(?:_rowid)?\s*=\s*'[^']+'")
            .map_err(|e| Error::Invalid(e.to_string()))?;
        let schema = name.replace(
            schema,
            format!("CREATE VIRTUAL TABLE {}", partition(base, id)?),
        );
        conn.execute_batch(&content.replace_all(&schema, ""))?;
        if base == c::TURNS_FTS {
            let table = partition(base, id)?;
            conn.execute_batch(&format!(
                "INSERT INTO {table}({table},rank) VALUES('deletemerge',0),('usermerge',2)"
            ))?;
        }
    }
    let id = number(&key, "id")?;
    let key_generation = number(&key, "generation")?;
    let mut args = vec![rowid.into()];
    for column in columns {
        args.push(match row.first(column) {
            Some(Value::Null) if base == c::TURNS_FTS => whole_words(tx, rowid)?.into(),
            value => value.cloned().unwrap_or(Value::Null),
        });
    }
    let conn = &mut *tx.conn;
    run(
        conn,
        &format!(
            "INSERT INTO {}(rowid,{}) VALUES(?,{})",
            partition(base, id)?,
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

fn job_agent(tx: &mut Tx<'_>, job: &str) -> Result<String> {
    query(
        &mut *tx.conn,
        &format!(
            "SELECT {} agent_id FROM org_jobs WHERE id=?",
            crate::isolation_authorization::JOB_AGENT
        ),
        &[job.into()],
    )?
    .first("agent_id")
    .and_then(Value::as_str)
    .map(str::to_owned)
    .ok_or_else(|| invalid("invalid_fts_repair_job"))
}

fn dirty_for(tx: &mut Tx<'_>, base: &str, agent: Option<&str>) -> Result<bool> {
    let rows = match agent {
        None => query(
            &mut *tx.conn,
            "SELECT 1 FROM fts_shard_dirty WHERE base=? LIMIT 1",
            &[base.into()],
        )?,
        Some(agent) => query(
            &mut *tx.conn,
            "SELECT 1 FROM fts_shard_pending_rows WHERE base=? AND agent_id=? LIMIT 1",
            &[base.into(), agent.into()],
        )?,
    };
    Ok(!rows.is_empty())
}

fn synchronize(
    tx: &mut Tx<'_>,
    repair: Option<&str>,
    turn: &mut RepairTurn,
    agent: Option<&str>,
) -> Result<usize> {
    let limit = turn.remaining();
    let rows = match (repair, agent) {
        (None, _) => query(
            &mut *tx.conn,
            "SELECT base,rowid FROM fts_admission_turn_dirty LIMIT 101",
            &[],
        )?,
        (Some(base), None) => query(
            &mut *tx.conn,
            "SELECT base,rowid FROM fts_shard_dirty WHERE base=? ORDER BY rowid LIMIT ?",
            &[base.into(), limit.into()],
        )?,
        (Some(base), Some(agent)) => query(
            &mut *tx.conn,
            "SELECT DISTINCT base,rowid FROM fts_shard_pending_rows WHERE base=? AND agent_id=? ORDER BY rowid LIMIT ?",
            &[base.into(), agent.into(), limit.into()],
        )?,
    };
    if rows.is_empty() {
        return Ok(0);
    }
    if repair.is_none() {
        run(&mut *tx.conn, "DELETE FROM fts_admission_turn_dirty", &[])?;
    }
    if rows.len() > 100 {
        return Ok(0);
    }
    let gone = forget_turn_parts(tx, &rows, turn)?;
    let mut updated = gone.len();
    for i in 0..rows.len() {
        let base = base_name(
            rows.value(i, "base")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )?;
        let rowid = rows
            .value(i, "rowid")
            .and_then(Value::as_i64)
            .ok_or_else(|| invalid("invalid_fts_dirty_row"))?;
        if base == c::TURNS_FTS && gone.contains(&rowid) {
            continue;
        }
        if base == c::TURNS_FTS && rowid < 0 {
            updated += synchronize_turn_head(tx, -rowid, turn, repair.is_none())?;
        } else if turn.take() {
            synchronize_row(tx, base, rowid)?;
            updated += 1;
        }
        if !turn.has_work() {
            break;
        }
    }
    Ok(updated)
}

fn forget_turn_parts(tx: &mut Tx<'_>, dirty: &Rows, turn: &mut RepairTurn) -> Result<Vec<i64>> {
    let parts: Vec<i64> = (0..dirty.len())
        .filter(|i| dirty.value(*i, "base").and_then(Value::as_str) == Some(c::TURNS_FTS))
        .filter_map(|i| dirty.value(i, "rowid").and_then(Value::as_i64))
        .filter(|id| *id > 0)
        .collect();
    if parts.is_empty() {
        return Ok(parts);
    }
    let error = "invalid_fts_turn_part";
    let gone = integers(
        &query(
            &mut *tx.conn,
            "SELECT value id FROM json_each(?) WHERE NOT EXISTS(SELECT 1 FROM session_transcript_turns WHERE id=value)",
            &[serde_json::json!(parts).to_string().into()],
        )?,
        "id",
        error,
    )?;
    let gone: Vec<i64> = gone.into_iter().take_while(|_| turn.take()).collect();
    if gone.is_empty() {
        return Ok(gone);
    }
    let ids: Value = serde_json::json!(gone).to_string().into();
    let base: Value = c::TURNS_FTS.into();
    let members = query(
        &mut *tx.conn,
        "SELECT partition_id id,COUNT(*) parts FROM fts_shard_members WHERE base=? AND rowid IN (SELECT value FROM json_each(?)) GROUP BY partition_id",
        &[base.clone(), ids.clone()],
    )?;
    for (id, count) in integers(&members, "id", error)?
        .into_iter()
        .zip(integers(&members, "parts", error)?)
    {
        run(
            &mut *tx.conn,
            &format!(
                "DELETE FROM {} WHERE rowid IN (SELECT rowid FROM fts_shard_members WHERE partition_id=? AND rowid IN (SELECT value FROM json_each(?)))",
                partition(c::TURNS_FTS, id)?
            ),
            &[id.into(), ids.clone()],
        )?;
        run(
            &mut *tx.conn,
            "UPDATE fts_shard_keys SET row_count=row_count-? WHERE id=?",
            &[count.into(), id.into()],
        )?;
    }
    for table in ["fts_shard_members", "fts_shard_dirty"] {
        run(
            &mut *tx.conn,
            &format!(
                "DELETE FROM {table} WHERE base=? AND rowid IN (SELECT value FROM json_each(?))"
            ),
            &[base.clone(), ids.clone()],
        )?;
    }
    Ok(gone)
}

fn turn_parts_after(
    tx: &mut Tx<'_>,
    head: i64,
    revision: i64,
    part: i64,
    limit: i64,
) -> Result<Vec<(i64, i64, i64)>> {
    let mut parts = Vec::new();
    for (condition, args) in [
        (
            "p.revision=? AND p.id>?",
            [revision.into(), part.into()].to_vec(),
        ),
        ("p.revision>?", [revision.into()].to_vec()),
    ] {
        let wanted = limit - i64::try_from(parts.len()).unwrap_or(limit);
        if wanted < 1 {
            break;
        }
        let mut values: Vec<Value> = vec![head.into()];
        values.extend(args);
        values.push(wanted.into());
        let rows = query(
            &mut *tx.conn,
            &format!(
                "SELECT p.revision,p.id,octet_length(p.content) bytes FROM session_transcripts h CROSS JOIN session_transcript_turns p INDEXED BY idx_session_transcript_turns_revision ON p.agent_id=h.agent_id AND p.session_key=h.session_key WHERE h.rowid=? AND h.turn_storage=1 AND {condition} AND p.revision<=h.turn_revision ORDER BY p.revision,p.id LIMIT ?"
            ),
            &values,
        )?;
        let error = "invalid_fts_turn_part";
        let revisions = integers(&rows, "revision", error)?;
        let ids = integers(&rows, "id", error)?;
        let bytes = integers(&rows, "bytes", error)?;
        parts.extend(
            revisions
                .into_iter()
                .zip(ids)
                .zip(bytes)
                .map(|((revision, id), bytes)| (revision, id, bytes)),
        );
    }
    Ok(parts)
}

fn synchronize_turn_head(
    tx: &mut Tx<'_>,
    head: i64,
    turn: &mut RepairTurn,
    immediate: bool,
) -> Result<usize> {
    let state = query(
        &mut *tx.conn,
        "SELECT turn_indexed_revision,turn_indexed_part FROM session_transcripts WHERE rowid=? AND turn_storage=1",
        &[head.into()],
    )?;
    let limit = turn.remaining();
    let parts = if state.is_empty() {
        Vec::new()
    } else {
        turn_parts_after(
            tx,
            head,
            number(&state, "turn_indexed_revision")?,
            number(&state, "turn_indexed_part")?,
            if immediate {
                IMMEDIATE_PARTS + 1
            } else {
                limit
            },
        )?
    };
    let count = i64::try_from(parts.len()).unwrap_or(i64::MAX);
    let complete = if immediate {
        let bytes: i64 = parts.iter().map(|(_, _, bytes)| bytes).sum();
        if count > IMMEDIATE_PARTS.min(limit) || bytes > IMMEDIATE_BYTES {
            return Ok(0);
        }
        true
    } else {
        count < limit
    };
    let mut done = None;
    let mut updated = 0;
    for (revision, id, _) in &parts {
        if !turn.take() {
            break;
        }
        synchronize_row(tx, c::TURNS_FTS, *id)?;
        done = Some((*revision, *id));
        updated += 1;
    }
    if let Some((revision, id)) = done {
        run(
            &mut *tx.conn,
            "UPDATE session_transcripts SET turn_indexed_revision=?,turn_indexed_part=? WHERE rowid=?",
            &[revision.into(), id.into(), head.into()],
        )?;
    }
    if complete && updated == parts.len() {
        run(
            &mut *tx.conn,
            "DELETE FROM fts_shard_dirty WHERE base=? AND rowid=?",
            &[c::TURNS_FTS.into(), (-head).into()],
        )?;
        if updated == 0 {
            turn.take();
            updated = 1;
        }
    }
    Ok(updated)
}

fn cohort(tx: &mut Tx<'_>, base: &str, building: Option<i64>, partition: i64) -> Result<bool> {
    Ok(!query(
        &mut *tx.conn,
        "SELECT 1 FROM fts_shard_repair_partitions WHERE base=? AND generation=? AND partition_id=?",
        &[base.into(), building.into(), partition.into()],
    )?
    .is_empty())
}

fn synchronize_row(tx: &mut Tx<'_>, base: &str, rowid: i64) -> Result<()> {
    let state = query(
        &mut *tx.conn,
        "SELECT * FROM fts_shard_repairs WHERE base=?",
        &[base.into()],
    )?;
    let active = state
        .first("active_generation")
        .and_then(Value::as_i64)
        .ok_or_else(|| invalid("fts_repair_marker_missing"))?;
    let building = state.first("building_generation").and_then(Value::as_i64);
    let job = state
        .first("job_id")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let live = query(
        &mut *tx.conn,
        "SELECT m.generation,m.partition_id,k.retired_generation FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base=? AND m.rowid=?",
        &[base.into(), rowid.into()],
    )?;
    let mut affected = false;
    if job.is_some() {
        for i in 0..live.len() {
            let generation = live.value(i, "generation").and_then(Value::as_i64);
            if live.value(i, "retired_generation") == Some(&Value::Null)
                && generation != building
                && let Some(partition) = live.value(i, "partition_id").and_then(Value::as_i64)
                && cohort(tx, base, building, partition)?
            {
                affected = true;
            }
        }
    }
    for generation in integers(&live, "generation", "invalid_fts_admission_key")? {
        remove(tx, base, generation, rowid)?;
    }
    if active > 0 {
        move_member(tx, base, active, rowid, false)?;
    }
    if let Some(building) = building {
        match &job {
            None => move_member(tx, base, building, rowid, true)?,
            Some(job) => {
                let current = query(
                    &mut *tx.conn,
                    "SELECT m.partition_id FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base=? AND m.rowid=? AND k.retired_generation IS NULL AND k.generation<=?",
                    &[base.into(), rowid.into(), active.into()],
                )?
                .first("partition_id")
                .and_then(Value::as_i64);
                let targeted = job_labels(tx, base, rowid)?.contains(job);
                let current_cohort = match current {
                    Some(partition) => cohort(tx, base, Some(building), partition)?,
                    None => false,
                };
                if let Some(partition) = current
                    && (affected || targeted)
                    && !current_cohort
                {
                    run(
                        &mut *tx.conn,
                        "INSERT OR IGNORE INTO fts_shard_repair_partitions(base,generation,partition_id) VALUES(?,?,?)",
                        &[base.into(), building.into(), partition.into()],
                    )?;
                    run(
                        &mut *tx.conn,
                        "UPDATE fts_shard_repairs SET phase='enroll',cursor=0,partition_cursor=0 WHERE base=?",
                        &[base.into()],
                    )?;
                }
                if affected || targeted || current_cohort {
                    move_member(tx, base, building, rowid, true)?;
                }
            }
        }
    }
    run(
        &mut *tx.conn,
        "DELETE FROM fts_shard_dirty WHERE base=? AND rowid=?",
        &[base.into(), rowid.into()],
    )
}

fn cleanup(
    tx: &mut Tx<'_>,
    base: &str,
    turn: &mut RepairTurn,
    agent: Option<&str>,
) -> Result<usize> {
    let mut updated = 0;
    while turn.has_work() {
        let key = match agent {
            None => query(
                &mut *tx.conn,
                "SELECT id FROM fts_shard_keys WHERE base=? AND retired_generation IS NOT NULL ORDER BY retired_generation,id LIMIT 1",
                &[base.into()],
            )?,
            Some(agent) => query(
                &mut *tx.conn,
                "SELECT id FROM fts_shard_keys WHERE base=? AND retired_generation IS NOT NULL AND agent_id=? ORDER BY id LIMIT 1",
                &[base.into(), agent.into()],
            )?,
        };
        if key.is_empty() {
            break;
        }
        let id = number(&key, "id")?;
        let members = query(
            &mut *tx.conn,
            "SELECT generation,rowid FROM fts_shard_members WHERE partition_id=? ORDER BY rowid LIMIT ?",
            &[id.into(), turn.remaining().into()],
        )?;
        if members.is_empty() {
            if !turn.take() {
                break;
            }
            drop_partition(tx, base, id)?;
            updated += 1;
        }
        for i in (0..members.len()).take_while(|_| turn.take()) {
            let generation = members
                .value(i, "generation")
                .and_then(Value::as_i64)
                .ok_or_else(|| invalid("invalid_fts_admission_key"))?;
            let rowid = members
                .value(i, "rowid")
                .and_then(Value::as_i64)
                .ok_or_else(|| invalid("invalid_fts_admission_key"))?;
            remove(tx, base, generation, rowid)?;
            updated += 1;
        }
    }
    Ok(updated)
}

#[derive(Default)]
struct Segments {
    merging: bool,
    tombstones: bool,
}

fn segments(block: &[u8]) -> Result<Segments> {
    const WITH_TOMBSTONES: [u8; 4] = [0xff, 0, 0, 1];
    let mut found = Segments::default();
    let Some(record) = block
        .get(4..)
        .and_then(|rest| rest.strip_prefix(&WITH_TOMBSTONES))
    else {
        return Ok(found);
    };
    let mut bytes = record.iter();
    let mut next = || -> Result<u64> {
        let mut number = 0;
        for _ in 0..9 {
            let byte = bytes
                .next()
                .ok_or_else(|| invalid("invalid_fts_structure"))?;
            number = number << 7 | u64::from(byte & 0x7f);
            if byte & 0x80 == 0 {
                return Ok(number);
            }
        }
        Err(invalid("invalid_fts_structure"))
    };
    let levels = next()?;
    let (_segments, _writes) = (next()?, next()?);
    for _ in 0..levels {
        found.merging |= next()? > 0;
        for _ in 0..next()? {
            let [
                _id,
                _first,
                _last,
                _oldest,
                _newest,
                tombstones,
                _dead,
                _entries,
            ] = [
                next()?,
                next()?,
                next()?,
                next()?,
                next()?,
                next()?,
                next()?,
                next()?,
            ];
            found.tombstones |= tombstones > 0;
        }
    }
    Ok(found)
}

fn structure(tx: &mut Tx<'_>, table: &str) -> Result<Vec<u8>> {
    let rows = query(
        &mut *tx.conn,
        &format!("SELECT block FROM {table}_data WHERE id=10"),
        &[],
    )?;
    match rows.first("block") {
        Some(Value::Blob(block)) => Ok(block.clone()),
        _ => Err(invalid("invalid_fts_structure")),
    }
}

fn rebuild_small_partition(tx: &mut Tx<'_>, table: &str, id: i64) -> Result<bool> {
    let source = "FROM fts_shard_members m CROSS JOIN session_transcript_turns p ON p.id=m.rowid WHERE m.partition_id=?";
    let size = query(
        &mut *tx.conn,
        &format!("SELECT COALESCE(sum(octet_length(p.content)),0) bytes {source}"),
        &[id.into()],
    )?;
    if number(&size, "bytes")? > REBUILD_BYTES {
        return Ok(false);
    }
    let parts = query(
        &mut *tx.conn,
        &format!(
            "SELECT p.id,{} content {source} ORDER BY p.id",
            uncut_text_sql("p")
        ),
        &[id.into()],
    )?;
    tx.conn.execute_batch(&format!(
        "INSERT INTO {table}({table}) VALUES('delete-all')"
    ))?;
    for (at, part) in integers(&parts, "id", "invalid_fts_turn_part")?
        .into_iter()
        .enumerate()
    {
        let content = match parts.value(at, "content") {
            Some(Value::Text(text)) => text.clone(),
            _ => whole_words(tx, part)?,
        };
        run(
            &mut *tx.conn,
            &format!("INSERT INTO {table}(rowid,content) VALUES(?,?)"),
            &[part.into(), content.into()],
        )?;
    }
    Ok(true)
}

fn merge(tx: &mut Tx<'_>, table: &str, pages: i64) -> Result<bool> {
    let before = structure(tx, table)?;
    tx.conn.execute_batch(&format!(
        "INSERT INTO {table}({table},rank) VALUES('merge',{pages})"
    ))?;
    Ok(structure(tx, table)? != before)
}

fn forget_deleted_words(tx: &mut Tx<'_>, from: i64, turn: &mut RepairTurn) -> Result<Option<i64>> {
    let keys = query(
        &mut *tx.conn,
        "SELECT id,row_count FROM fts_shard_keys WHERE base=? AND id>=? AND retired_generation IS NULL ORDER BY id",
        &[c::TURNS_FTS.into(), from.into()],
    )?;
    let error = "invalid_fts_admission_key";
    for (id, rows) in
        integers(&keys, "id", error)?
            .into_iter()
            .zip(integers(&keys, "row_count", error)?)
    {
        if !turn.take() {
            return Ok(Some(id));
        }
        let table = partition(c::TURNS_FTS, id)?;
        let mut found = segments(&structure(tx, &table)?)?;
        if !found.tombstones || (rows <= REBUILD_ROWS && rebuild_small_partition(tx, &table, id)?) {
            continue;
        }
        while found.tombstones {
            if !(found.merging && merge(tx, &table, MERGE_PAGES)?)
                && !merge(tx, &table, -MERGE_PAGES)?
            {
                return Err(invalid("fts_merge_stalled"));
            }
            found = segments(&structure(tx, &table)?)?;
            if found.tombstones && turn.expired() {
                return Ok(Some(id));
            }
        }
    }
    Ok(None)
}

fn drop_partition(tx: &mut Tx<'_>, base: &str, id: i64) -> Result<()> {
    tx.conn
        .execute_batch(&format!("DROP TABLE IF EXISTS {}", partition(base, id)?))?;
    run(
        &mut *tx.conn,
        "DELETE FROM fts_shard_repair_partitions WHERE base=? AND partition_id=?",
        &[base.into(), id.into()],
    )?;
    run(
        &mut *tx.conn,
        "DELETE FROM fts_shard_keys WHERE id=?",
        &[id.into()],
    )
}

fn begin(tx: &mut Tx<'_>, base: &str, job: Option<&str>) -> Result<()> {
    let state = query(
        &mut *tx.conn,
        "SELECT phase,last_generation,building_generation,job_id FROM fts_shard_repairs WHERE base=?",
        &[base.into()],
    )?;
    if state
        .first("last_generation")
        .and_then(Value::as_i64)
        .is_none()
    {
        return Err(invalid("fts_repair_marker_missing"));
    }
    if state.first("building_generation") != Some(&Value::Null) {
        if state.first("job_id").and_then(Value::as_str) == job {
            return Ok(());
        }
        return Err(Error::Conflict("fts_repair_busy".into()));
    }
    run(
        &mut *tx.conn,
        "UPDATE fts_shard_repairs SET phase=?,last_generation=last_generation+1,building_generation=last_generation+1,cursor=0,partition_cursor=0,job_id=? WHERE base=?",
        &[
            if job.is_none() { "copying" } else { "enroll" }.into(),
            job.into(),
            base.into(),
        ],
    )
}

fn enroll(tx: &mut Tx<'_>, base: &str, state: &Rows, turn: &mut RepairTurn) -> Result<Step> {
    let limit = turn.remaining();
    let job = state
        .first("job_id")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("invalid_fts_repair_job"))?
        .to_owned();
    let agent = job_agent(tx, &job)?;
    let cursor = number(state, "cursor")?;
    let partition_cursor = number(state, "partition_cursor")?;
    let partition = query(
        &mut *tx.conn,
        "SELECT id FROM fts_shard_keys WHERE base=? AND agent_id=? AND id>=? AND retired_generation IS NULL AND generation<=? AND row_count>0 ORDER BY id LIMIT 1",
        &[
            base.into(),
            agent.into(),
            partition_cursor.into(),
            state
                .first("active_generation")
                .cloned()
                .unwrap_or(Value::Null),
        ],
    )?;
    let Some(partition) = partition.first("id").and_then(Value::as_i64) else {
        run(
            &mut *tx.conn,
            "UPDATE fts_shard_repairs SET phase='copying',cursor=0,partition_cursor=0 WHERE base=?",
            &[base.into()],
        )?;
        return Ok(step("copying", 0));
    };
    let start = if partition == partition_cursor {
        cursor
    } else {
        0
    };
    let rows = integers(
        &query(
            &mut *tx.conn,
            "SELECT rowid FROM fts_shard_members WHERE partition_id=? AND rowid>? ORDER BY rowid LIMIT ?",
            &[partition.into(), start.into(), limit.into()],
        )?,
        "rowid",
        "invalid_fts_repair_cursor",
    )?;
    let mut cursor = start;
    let mut updated = 0;
    let mut affected = false;
    for rowid in rows.iter().take_while(|_| turn.take()) {
        cursor = *rowid;
        updated += 1;
        if job_labels(tx, base, *rowid)?.contains(&job) {
            affected = true;
            break;
        }
    }
    if affected {
        run(
            &mut *tx.conn,
            "INSERT OR IGNORE INTO fts_shard_repair_partitions(base,generation,partition_id) VALUES(?,?,?)",
            &[
                base.into(),
                state
                    .first("building_generation")
                    .cloned()
                    .unwrap_or(Value::Null),
                partition.into(),
            ],
        )?;
    }
    let done = affected
        || (updated == rows.len() && i64::try_from(rows.len()).unwrap_or(i64::MAX) < limit);
    run(
        &mut *tx.conn,
        "UPDATE fts_shard_repairs SET partition_cursor=?,cursor=? WHERE base=?",
        &[
            if done { partition + 1 } else { partition }.into(),
            if done { 0 } else { cursor }.into(),
            base.into(),
        ],
    )?;
    Ok(step("enroll", updated))
}

fn verify_member(tx: &mut Tx<'_>, base: &str, building: i64, rowid: i64) -> Result<()> {
    let (_, columns) = c::fts_source(base)?;
    let admission =
        c::fts_admission_rows_sql(&mut *tx.conn, base, "r.rowid=?", "_fts_build.job_id", false)?;
    let expected = query(
        &mut *tx.conn,
        &format!(
            "SELECT r.*,{} fingerprint FROM ({admission}) r",
            c::admission_fingerprint("r")
        ),
        &[rowid.into()],
    )?;
    if expected.is_empty() {
        return Ok(());
    }
    let actual = query(
        &mut *tx.conn,
        "SELECT k.id,k.fingerprint FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base=? AND m.generation=? AND m.rowid=?",
        &[base.into(), building.into(), rowid.into()],
    )?;
    let failed = || invalid("fts_repair_verification_failed");
    let id = actual
        .first("id")
        .and_then(Value::as_i64)
        .ok_or_else(failed)?;
    let table = partition(base, id)?;
    if actual.first("fingerprint") != expected.first("fingerprint")
        || query(
            &mut *tx.conn,
            &format!("SELECT 1 FROM {table}_docsize WHERE id=?"),
            &[rowid.into()],
        )?
        .is_empty()
    {
        return Err(failed());
    }
    if base == c::TURNS_FTS {
        return Ok(());
    }
    let indexed = query(
        &mut *tx.conn,
        &format!("SELECT {} FROM {table} WHERE rowid=?", columns.join(",")),
        &[rowid.into()],
    )?;
    if indexed.is_empty()
        || columns
            .iter()
            .any(|column| indexed.first(column) != expected.first(column))
    {
        return Err(failed());
    }
    Ok(())
}

fn advance(tx: &mut Tx<'_>, base: &str, turn: &mut RepairTurn) -> Result<Step> {
    let limit = turn.remaining();
    let state = query(
        &mut *tx.conn,
        "SELECT * FROM fts_shard_repairs WHERE base=?",
        &[base.into()],
    )?;
    let malformed = || invalid("invalid_fts_repair_state");
    let building = state
        .first("building_generation")
        .and_then(Value::as_i64)
        .ok_or_else(malformed)?;
    let cursor = state
        .first("cursor")
        .and_then(Value::as_i64)
        .ok_or_else(malformed)?;
    let partition_cursor = state
        .first("partition_cursor")
        .and_then(Value::as_i64)
        .ok_or_else(malformed)?;
    let phase = state
        .first("phase")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let job = state
        .first("job_id")
        .and_then(Value::as_str)
        .map(str::to_owned);
    match phase.as_str() {
        "prepared" => return Ok(step("prepared", 0)),
        "enroll" => return enroll(tx, base, &state, turn),
        "copying" | "verify" => {}
        _ => return Err(invalid("invalid_fts_repair_phase")),
    }
    let (rows, mut partition) = if job.is_none() {
        let (table, _) = c::fts_source(base)?;
        let rows = query(
            &mut *tx.conn,
            &format!("SELECT rowid AS rowid FROM {table} WHERE rowid>? ORDER BY rowid LIMIT ?"),
            &[cursor.into(), limit.into()],
        )?;
        (integers(&rows, "rowid", "invalid_fts_repair_cursor")?, None)
    } else {
        let next = query(
            &mut *tx.conn,
            "SELECT partition_id FROM fts_shard_repair_partitions WHERE base=? AND generation=? AND partition_id>=? ORDER BY partition_id LIMIT 1",
            &[base.into(), building.into(), partition_cursor.into()],
        )?;
        match next.first("partition_id") {
            None => (Vec::new(), None),
            Some(Value::Integer(partition)) => {
                let rows = query(
                    &mut *tx.conn,
                    "SELECT rowid FROM fts_shard_members WHERE partition_id=? AND rowid>? ORDER BY rowid LIMIT ?",
                    &[
                        (*partition).into(),
                        if *partition == partition_cursor {
                            cursor
                        } else {
                            0
                        }
                        .into(),
                        limit.into(),
                    ],
                )?;
                (
                    integers(&rows, "rowid", "invalid_fts_repair_cursor")?,
                    Some(*partition),
                )
            }
            Some(_) => return Err(invalid("invalid_fts_repair_cursor")),
        }
    };
    let mut cursor = cursor;
    let mut updated = 0;
    for rowid in rows.iter().take_while(|_| turn.take()) {
        cursor = *rowid;
        if phase == "copying" {
            move_member(tx, base, building, *rowid, true)?;
        } else {
            verify_member(tx, base, building, *rowid)?;
        }
        updated += 1;
    }
    if updated == 0 && !rows.is_empty() {
        return Ok(step(&phase, 0));
    }
    let done = updated == rows.len() && i64::try_from(updated).unwrap_or(i64::MAX) < limit;
    let mut next = phase.as_str();
    if job.is_some()
        && let Some(current) = partition
        && done
    {
        partition = Some(current + 1);
        cursor = 0;
    }
    if done && (job.is_none() || partition.is_none()) {
        next = if phase == "copying" {
            "verify"
        } else {
            "prepared"
        };
        cursor = 0;
        partition = Some(0);
    }
    run(
        &mut *tx.conn,
        "UPDATE fts_shard_repairs SET phase=?,cursor=?,partition_cursor=? WHERE base=?",
        &[
            next.into(),
            cursor.into(),
            partition.unwrap_or(0).into(),
            base.into(),
        ],
    )?;
    Ok(step(next, updated))
}

fn publish(tx: &mut Tx<'_>, base: &str, job: Option<&str>) -> Result<()> {
    let state = query(
        &mut *tx.conn,
        "SELECT phase,job_id,building_generation FROM fts_shard_repairs WHERE base=?",
        &[base.into()],
    )?;
    let building = state.first("building_generation").and_then(Value::as_i64);
    if state.first("phase").and_then(Value::as_str) != Some("prepared")
        || state.first("job_id").and_then(Value::as_str) != job
        || building.is_none()
    {
        return Err(invalid("fts_repair_not_prepared"));
    }
    let agent = job.map(|job| job_agent(tx, job)).transpose()?;
    if dirty_for(tx, base, agent.as_deref())? {
        return Err(Error::Conflict(
            "fts_repair_changed_after_verification".into(),
        ));
    }
    run(
        &mut *tx.conn,
        "UPDATE fts_shard_keys SET retired_generation=? WHERE base=? AND generation<? AND retired_generation IS NULL AND (? IS NULL OR id IN(SELECT partition_id FROM fts_shard_repair_partitions WHERE base=? AND generation=?))",
        &[
            building.into(),
            base.into(),
            building.into(),
            job.into(),
            base.into(),
            building.into(),
        ],
    )?;
    run(
        &mut *tx.conn,
        "UPDATE fts_shard_repairs SET phase='ready',active_generation=building_generation,building_generation=NULL,job_id=NULL,cursor=0,partition_cursor=0 WHERE base=?",
        &[base.into()],
    )
}

fn scan_duplicates(tx: &mut Tx<'_>, base: &str, turn: &mut RepairTurn) -> Result<usize> {
    let limit = turn.remaining();
    let marker = format!("{base}:duplicate_scan");
    let scan = query(
        &mut *tx.conn,
        "SELECT phase,cursor FROM fts_shard_repairs WHERE base=?",
        &[marker.clone().into()],
    )?;
    if scan.first("phase").and_then(Value::as_str) == Some("complete") {
        return Ok(0);
    }
    let mut cursor = match scan.first("cursor") {
        None => 0,
        Some(Value::Integer(cursor)) => *cursor,
        Some(_) => return Err(invalid("invalid_fts_duplicate_scan_cursor")),
    };
    let rows = integers(
        &query(
            &mut *tx.conn,
            "SELECT DISTINCT rowid FROM fts_shard_members WHERE base=? AND rowid>? ORDER BY rowid LIMIT ?",
            &[base.into(), cursor.into(), limit.into()],
        )?,
        "rowid",
        "invalid_fts_dirty_row",
    )?;
    let mut updated = 0;
    for rowid in rows.iter().take_while(|_| turn.take()) {
        let live = query(
            &mut *tx.conn,
            "SELECT m.partition_id FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id JOIN fts_shard_repairs r ON r.base=m.base WHERE m.base=? AND m.rowid=? AND k.retired_generation IS NULL AND m.generation<=r.active_generation LIMIT 2",
            &[base.into(), (*rowid).into()],
        )?;
        if live.len() > 1 {
            run(
                &mut *tx.conn,
                "INSERT OR IGNORE INTO fts_shard_dirty(base,rowid) VALUES(?,?)",
                &[base.into(), (*rowid).into()],
            )?;
            let pending =
                c::fts_pending_rows_sql(&mut *tx.conn, base, &format!("r.rowid={rowid}"))?;
            tx.conn.execute_batch(&pending)?;
        }
        cursor = *rowid;
        updated += 1;
    }
    run(
        &mut *tx.conn,
        "INSERT INTO fts_shard_repairs(base,phase,cursor) VALUES(?,?,?) ON CONFLICT(base) DO UPDATE SET phase=excluded.phase,cursor=excluded.cursor",
        &[
            marker.into(),
            if updated == rows.len() && i64::try_from(updated).unwrap_or(i64::MAX) < limit {
                "complete"
            } else {
                "scanning"
            }
            .into(),
            cursor.into(),
        ],
    )?;
    Ok(updated)
}

fn has_pending(tx: &mut Tx<'_>, base: &str, agent: Option<&str>) -> Result<bool> {
    if !exists(tx, "fts_shard_repairs")? {
        return Ok(false);
    }
    if agent.is_none()
        && !query(
            &mut *tx.conn,
            "SELECT 1 FROM fts_shard_repairs r LEFT JOIN fts_shard_repairs s ON s.base=? WHERE r.base=? AND r.source_root IS NOT NULL AND r.job_id IS NULL AND s.phase IS NOT 'complete'",
            &[format!("{base}:duplicate_scan").into(), base.into()],
        )?
        .is_empty()
    {
        return Ok(true);
    }
    if dirty_for(tx, base, agent)? {
        return Ok(true);
    }
    if !query(
        &mut *tx.conn,
        "SELECT 1 FROM fts_shard_repairs WHERE base=? AND source_root IS NOT NULL AND job_id IS NULL AND phase!='ready'",
        &[base.into()],
    )?
    .is_empty()
    {
        return Ok(true);
    }
    let retired = match agent {
        None => query(
            &mut *tx.conn,
            "SELECT 1 FROM fts_shard_keys WHERE base=? AND retired_generation IS NOT NULL LIMIT 1",
            &[base.into()],
        )?,
        Some(agent) => query(
            &mut *tx.conn,
            "SELECT 1 FROM fts_shard_keys WHERE base=? AND retired_generation IS NOT NULL AND agent_id=? LIMIT 1",
            &[base.into(), agent.into()],
        )?,
    };
    Ok(!retired.is_empty())
}

fn repair_step(
    tx: &mut Tx<'_>,
    base: &str,
    turn: &mut RepairTurn,
    agent: Option<&str>,
) -> Result<Step> {
    c::fts_source(base)?;
    let limit = turn.remaining();
    let state = query(
        &mut *tx.conn,
        "SELECT phase,job_id,source_root,active_generation,building_generation FROM fts_shard_repairs WHERE base=?",
        &[base.into()],
    )?;
    if state.is_empty() || state.first("source_root") == Some(&Value::Null) {
        return Ok(step("unavailable", 0));
    }
    let updated = synchronize(tx, Some(base), turn, agent)?;
    if updated > 0 {
        return Ok(step("copying", updated));
    }
    if !turn.has_work() {
        return Ok(step("copying", 0));
    }
    if state.first("job_id") != Some(&Value::Null) {
        return Ok(step("busy", 0));
    }
    let phase = state
        .first("phase")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    if state.first("active_generation").and_then(Value::as_i64) == Some(0)
        && let Some(building) = state.first("building_generation").and_then(Value::as_i64)
    {
        let rows = integers(
            &query(
                &mut *tx.conn,
                "SELECT rowid FROM fts_shard_dirty WHERE base=? ORDER BY rowid LIMIT ?",
                &[base.into(), limit.into()],
            )?,
            "rowid",
            "invalid_fts_dirty_row",
        )?;
        let mut updated = 0;
        for rowid in rows.iter().take_while(|_| turn.take()) {
            move_member(tx, base, building, *rowid, true)?;
            run(
                &mut *tx.conn,
                "DELETE FROM fts_shard_dirty WHERE base=? AND rowid=?",
                &[base.into(), (*rowid).into()],
            )?;
            updated += 1;
        }
        if updated > 0 {
            if phase == "copying" {
                return Ok(step("copying", updated));
            }
            run(
                &mut *tx.conn,
                "UPDATE fts_shard_repairs SET phase='verify',cursor=0,partition_cursor=0 WHERE base=?",
                &[base.into()],
            )?;
            return Ok(step("verify", updated));
        }
    }
    match phase.as_str() {
        "ready" => {
            let scanned = if agent.is_none() {
                scan_duplicates(tx, base, turn)?
            } else {
                0
            };
            if scanned > 0 {
                return Ok(step("copying", scanned));
            }
            let cleaned = cleanup(tx, base, turn, agent)?;
            Ok(step(if cleaned > 0 { "copying" } else { "ready" }, cleaned))
        }
        "pending" => {
            begin(tx, base, None)?;
            Ok(step("copying", 0))
        }
        "prepared" => {
            publish(tx, base, None)?;
            Ok(step("copying", 0))
        }
        _ => advance(tx, base, turn),
    }
}

pub(super) fn repair(tx: &mut Tx<'_>, base: &str) -> Result<Step> {
    repair_step(tx, base, &mut RepairTurn::rows(PAGE), None)
}

fn purge_agent_pending_page(tx: &mut Tx<'_>, agent: &str, limit: i64) -> Result<i64> {
    for base in c::FTS_BASES {
        let page = query(
            &mut *tx.conn,
            "SELECT json_group_array(rowid) AS ids,count(*) AS n FROM (SELECT DISTINCT rowid FROM fts_shard_pending_rows WHERE base=? AND agent_id=? ORDER BY rowid LIMIT ?)",
            &[base.into(), agent.into(), limit.into()],
        )?;
        let count = number(&page, "n")?;
        if count == 0 {
            continue;
        }
        let ids = page.first("ids").cloned().unwrap_or(Value::Null);
        if !query(
            &mut *tx.conn,
            "SELECT 1 FROM fts_shard_pending_rows r JOIN fts_shard_pending p ON p.base=r.base AND p.fingerprint=r.fingerprint
             WHERE r.base=?1 AND r.agent_id=?2 AND r.rowid IN (SELECT value FROM json_each(?3)) AND p.agent_id IS NOT ?2 LIMIT 1",
            &[base.into(), agent.into(), ids.clone()],
        )?
        .is_empty()
        {
            return Err(invalid("invalid_fts_pending_owner"));
        }
        run(
            &mut *tx.conn,
            "DELETE FROM fts_shard_pending_rows WHERE base=?1 AND agent_id=?2 AND rowid IN (SELECT value FROM json_each(?3))",
            &[base.into(), agent.into(), ids.clone()],
        )?;
        let (table, _) = c::fts_source(base)?;
        run(
            &mut *tx.conn,
            &format!(
                "DELETE FROM fts_shard_dirty WHERE base=?1 AND rowid IN (SELECT value FROM json_each(?2))
                 AND NOT EXISTS(SELECT 1 FROM {table} s WHERE s.rowid=fts_shard_dirty.rowid AND s.agent_id IS NOT ?3)
                 AND NOT EXISTS(SELECT 1 FROM fts_shard_pending_rows p WHERE p.base=?1 AND p.rowid=fts_shard_dirty.rowid)"
            ),
            &[base.into(), ids, agent.into()],
        )?;
        return Ok(count);
    }
    let orphaned = tx.execute(
        "DELETE FROM fts_shard_pending WHERE agent_id=?1 AND (base,fingerprint) IN (SELECT base,fingerprint FROM fts_shard_pending WHERE agent_id=?1 LIMIT ?2)",
        Params::Positional(&[agent.into(), limit.into()]),
    )?;
    i64::try_from(orphaned.changes).map_err(|_| Error::AuthorityChanged)
}

fn purge_agent_page(tx: &mut Tx<'_>, agent: &str, limit: i64) -> Result<Option<bool>> {
    if !exists(tx, "fts_shard_keys")? {
        return Ok(None);
    }
    let key = query(
        &mut *tx.conn,
        "SELECT id,base FROM fts_shard_keys WHERE agent_id=? ORDER BY id LIMIT 1",
        &[agent.into()],
    )?;
    if key.is_empty() {
        return Ok(None);
    }
    let id = number(&key, "id")?;
    let base = base_name(
        key.first("base")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid("invalid_fts_admission_key"))?,
    )?;
    let members = query(
        &mut *tx.conn,
        "SELECT json_group_array(rowid) AS ids,count(*) AS n FROM (SELECT rowid FROM fts_shard_members WHERE partition_id=? AND base=? ORDER BY rowid LIMIT ?)",
        &[id.into(), base.into(), limit.into()],
    )?;
    let count = number(&members, "n")?;
    if count != 0 {
        let ids = members.first("ids").cloned().unwrap_or(Value::Null);
        run(
            &mut *tx.conn,
            &format!(
                "DELETE FROM {} WHERE rowid IN (SELECT value FROM json_each(?))",
                partition(base, id)?
            ),
            std::slice::from_ref(&ids),
        )?;
        run(
            &mut *tx.conn,
            "DELETE FROM fts_shard_members WHERE partition_id=? AND rowid IN (SELECT value FROM json_each(?))",
            &[id.into(), ids],
        )?;
        run(
            &mut *tx.conn,
            "UPDATE fts_shard_keys SET row_count=row_count-? WHERE id=?",
            &[count.into(), id.into()],
        )?;
        return Ok(Some(false));
    }
    if !query(
        &mut *tx.conn,
        "SELECT 1 FROM fts_shard_members WHERE partition_id=? LIMIT 1",
        &[id.into()],
    )?
    .is_empty()
    {
        return Err(invalid("invalid_fts_admission_key"));
    }
    let repairs = tx.execute(
        "DELETE FROM fts_shard_repair_partitions WHERE base=?1 AND partition_id=?2 AND generation IN (SELECT generation FROM fts_shard_repair_partitions WHERE base=?1 AND partition_id=?2 LIMIT ?3)",
        Params::Positional(&[base.into(), id.into(), limit.into()]),
    )?.changes;
    if repairs != 0 {
        return Ok(Some(false));
    }
    drop_partition(tx, base, id)?;
    Ok(Some(true))
}

fn prepare_fence(tx: &mut Tx<'_>, job: &str, turn: &mut RepairTurn) -> Result<bool> {
    let mut agent = None;
    for base in c::FTS_BASES {
        if !turn.has_work() {
            return Ok(false);
        }
        let mut state = query(
            &mut *tx.conn,
            "SELECT phase,job_id,source_root FROM fts_shard_repairs WHERE base=?",
            &[base.into()],
        )?;
        if state.is_empty() || state.first("source_root") == Some(&Value::Null) {
            continue;
        }
        if agent.is_none() {
            agent = Some(job_agent(tx, job)?);
        }
        let owner = agent.as_deref();
        if state.first("job_id") == Some(&Value::Null)
            && (state.first("phase").and_then(Value::as_str) != Some("ready")
                || has_pending(tx, base, owner)?)
        {
            let result = repair_step(tx, base, turn, owner)?;
            if result.phase != "ready" || has_pending(tx, base, owner)? {
                return Ok(false);
            }
            state = query(
                &mut *tx.conn,
                "SELECT phase,job_id FROM fts_shard_repairs WHERE base=?",
                &[base.into()],
            )?;
        }
        if state.first("phase").and_then(Value::as_str) == Some("ready") {
            if cleanup(tx, base, turn, owner)? > 0 || !turn.has_work() {
                return Ok(false);
            }
            begin(tx, base, Some(job))?;
        } else if state.first("job_id").and_then(Value::as_str) != Some(job)
            || synchronize(tx, Some(base), turn, owner)? > 0
            || !turn.has_work()
        {
            return Ok(false);
        }
        if advance(tx, base, turn)?.phase != "prepared" {
            return Ok(false);
        }
    }
    Ok(true)
}

fn publish_fence(tx: &mut Tx<'_>, job: &str) -> Result<()> {
    for base in c::FTS_BASES {
        if !query(
            &mut *tx.conn,
            "SELECT 1 FROM fts_shard_repairs WHERE base=? AND job_id=?",
            &[base.into(), job.into()],
        )?
        .is_empty()
        {
            publish(tx, base, Some(job))?;
        }
    }
    Ok(())
}

fn cancel_fence(tx: &mut Tx<'_>, job: &str) -> Result<bool> {
    let rows = query(
        &mut *tx.conn,
        "SELECT m.base,m.generation,m.rowid FROM fts_shard_repairs r JOIN fts_shard_members m ON m.base=r.base AND m.generation=r.building_generation WHERE r.job_id=? ORDER BY m.base,m.rowid LIMIT 100",
        &[job.into()],
    )?;
    for i in 0..rows.len() {
        let base = base_name(
            rows.value(i, "base")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )?;
        let generation = rows
            .value(i, "generation")
            .and_then(Value::as_i64)
            .ok_or_else(|| invalid("invalid_fts_repair_cursor"))?;
        let rowid = rows
            .value(i, "rowid")
            .and_then(Value::as_i64)
            .ok_or_else(|| invalid("invalid_fts_repair_cursor"))?;
        remove(tx, base, generation, rowid)?;
    }
    if !rows.is_empty() {
        return Ok(false);
    }
    let states = query(
        &mut *tx.conn,
        "SELECT base,building_generation FROM fts_shard_repairs WHERE job_id=? ORDER BY base",
        &[job.into()],
    )?;
    for i in 0..states.len() {
        let base = base_name(
            states
                .value(i, "base")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )?;
        let building = states
            .value(i, "building_generation")
            .and_then(Value::as_i64)
            .ok_or_else(|| invalid("invalid_fts_repair_cursor"))?;
        run(
            &mut *tx.conn,
            "UPDATE fts_shard_keys SET retired_generation=? WHERE base=? AND generation=?",
            &[building.into(), base.into(), building.into()],
        )?;
        let agent = job_agent(tx, job)?;
        if cleanup(tx, base, &mut RepairTurn::rows(PAGE), Some(&agent))? > 0 {
            return Ok(false);
        }
        run(
            &mut *tx.conn,
            "DELETE FROM fts_shard_repair_partitions WHERE base=? AND generation=? AND partition_id IN (SELECT partition_id FROM fts_shard_repair_partitions WHERE base=? AND generation=? LIMIT 100)",
            &[base.into(), building.into(), base.into(), building.into()],
        )?;
        if !query(
            &mut *tx.conn,
            "SELECT 1 FROM fts_shard_repair_partitions WHERE base=? AND generation=? LIMIT 1",
            &[base.into(), building.into()],
        )?
        .is_empty()
        {
            return Ok(false);
        }
    }
    run(
        &mut *tx.conn,
        "UPDATE fts_shard_repairs SET phase='ready',building_generation=NULL,job_id=NULL,cursor=0,partition_cursor=0 WHERE job_id=?",
        &[job.into()],
    )?;
    Ok(true)
}

fn missing_vector_predicate(tx: &mut Tx<'_>, base: &str, alias: &str) -> Result<String> {
    let root = base.strip_suffix("_rowids").unwrap_or(base);
    if !["vec_embeddings", "vec_embeddings_staging"].contains(&root) {
        return Err(invalid("Invalid vector base"));
    }
    crate::read_scope::identifier(alias)?;
    let missing = format!("NOT EXISTS(SELECT 1 FROM {base} WHERE id={alias}.id)");
    if !c::columns(&mut *tx.conn, "embeddings")?.contains("compartment_id") {
        return Ok(missing);
    }
    let shards = query(
        &mut *tx.conn,
        "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB ? ORDER BY name",
        &[format!("{root}__c[0-9]*").into()],
    )?;
    let mut compartments = Vec::new();
    for index in 0..shards.len() {
        let Some(c) = shards
            .value(index, "name")
            .and_then(Value::as_str)
            .and_then(|name| name.strip_prefix(&format!("{root}__c")))
            .filter(|c| !c.starts_with('0') && c.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|c| c.parse::<i64>().ok())
        else {
            continue;
        };
        compartments.push(c);
    }
    let mut conditions = vec![format!("({alias}.compartment_id IS NULL AND {missing})")];
    for c in &compartments {
        conditions.push(format!(
            "({alias}.compartment_id={c} AND NOT EXISTS(SELECT 1 FROM {root}__c{c} WHERE id={alias}.id))"
        ));
    }
    let listed = if compartments.is_empty() {
        String::new()
    } else {
        format!(
            " AND {alias}.compartment_id NOT IN ({})",
            compartments
                .iter()
                .map(i64::to_string)
                .collect::<Vec<_>>()
                .join(",")
        )
    };
    conditions.push(format!("({alias}.compartment_id IS NOT NULL{listed})"));
    Ok(format!("({})", conditions.join(" OR ")))
}

impl Tx<'_> {
    pub(crate) fn fts_repair_step(
        &mut self,
        base: &str,
        limit: i64,
        agent: Option<&str>,
    ) -> Result<Step> {
        if !(1..=PAGE).contains(&limit) {
            return Err(invalid("fts_repair_admission_limit"));
        }
        repair_step(self, base, &mut RepairTurn::rows(limit), agent)
    }

    pub(crate) fn fts_repair_turn(
        &mut self,
        base: &str,
        limit: i64,
        agent: Option<&str>,
        budget: std::time::Duration,
    ) -> Result<Step> {
        if !(1..=PAGE).contains(&limit) {
            return Err(invalid("fts_repair_admission_limit"));
        }
        let mut turn = RepairTurn::new(self, limit, budget)?;
        repair_step(self, base, &mut turn, agent)
    }

    pub(crate) fn fts_forget_deleted_words(
        &mut self,
        from: i64,
        budget: std::time::Duration,
    ) -> Result<Option<i64>> {
        let mut turn = RepairTurn::new(self, i64::MAX, budget)?;
        forget_deleted_words(self, from, &mut turn)
    }

    pub(crate) fn fts_synchronize_writes(&mut self) -> Result<usize> {
        if query(
            &mut *self.conn,
            "SELECT 1 FROM temp.sqlite_schema WHERE type='table' AND name='fts_admission_turn_dirty'",
            &[],
        )?
        .is_empty()
            || !exists(self, "fts_shard_repairs")?
            || !exists(self, "fts_shard_pending")?
        {
            return Ok(0);
        }
        synchronize(self, None, &mut RepairTurn::rows(PAGE), None)
    }

    pub(crate) fn fts_forget_agent_writes(&mut self, agent: &str) -> Result<()> {
        if !query(
            &mut *self.conn,
            "SELECT 1 FROM temp.sqlite_schema WHERE type='table' AND name='fts_admission_turn_dirty'",
            &[],
        )?
        .is_empty()
        {
            run(&mut *self.conn, "DELETE FROM fts_admission_turn_dirty", &[])?;
        }
        while purge_agent_pending_page(self, agent, PURGE_PAGE)? != 0 {}
        Ok(())
    }

    pub(crate) fn fts_reconcile_removed_rows(&mut self, base: &str, rows: &Rows) -> Result<()> {
        if rows.is_empty() {
            return Ok(());
        }
        let base = base_name(base)?;
        let has_journal = !query(
            &mut *self.conn,
            "SELECT 1 FROM temp.sqlite_schema WHERE type='table' AND name='fts_admission_turn_dirty'",
            &[],
        )?
        .is_empty();
        for rowid in integers(rows, "rowid", "invalid_removed_fts_rowid")? {
            synchronize_row(self, base, rowid)?;
            if has_journal {
                run(
                    &mut *self.conn,
                    "DELETE FROM fts_admission_turn_dirty WHERE base=? AND rowid=?",
                    &[base.into(), rowid.into()],
                )?;
            }
        }
        Ok(())
    }

    pub(crate) fn fts_purge_agent(&mut self, agent: &str) -> Result<usize> {
        let mut partitions = 0;
        while let Some(dropped) = purge_agent_page(self, agent, PAGE)? {
            partitions += usize::from(dropped);
        }
        Ok(partitions)
    }

    pub(crate) fn fts_purge_agent_page(
        &mut self,
        agent: &str,
        turn: &mut RepairTurn,
    ) -> Result<bool> {
        let mut progressed = false;
        while turn.has_work() {
            let limit = turn.remaining().min(PURGE_PAGE);
            let purged = purge_agent_pending_page(self, agent, limit)?;
            if purged == 0 && purge_agent_page(self, agent, limit)?.is_none() {
                break;
            }
            turn.spend(if purged == 0 { limit } else { purged });
            progressed = true;
        }
        Ok(progressed)
    }

    pub(crate) fn fts_flush_archive_backlog(
        &mut self,
        agent: &str,
        turn: &mut RepairTurn,
    ) -> Result<bool> {
        for base in ["memories_fts", "memory_hints_fts"] {
            while dirty_for(self, base, Some(agent))? {
                if !turn.has_work() {
                    return Ok(false);
                }
                let limit = turn.remaining().min(PAGE);
                synchronize(self, Some(base), &mut RepairTurn::rows(limit), Some(agent))?;
                turn.spend(limit);
            }
        }
        Ok(turn.has_work())
    }

    pub(crate) fn fts_drain_agent_pending(
        &mut self,
        agent: &str,
        turn: &mut RepairTurn,
    ) -> Result<bool> {
        loop {
            let purged = purge_agent_pending_page(self, agent, PURGE_PAGE)?;
            if purged == 0 {
                return Ok(true);
            }
            turn.spend(purged);
            if purged == PURGE_PAGE && !turn.has_work() {
                return Ok(false);
            }
        }
    }

    pub(crate) fn fts_prepare_fence(&mut self, job: &str, turn: &mut RepairTurn) -> Result<bool> {
        prepare_fence(self, job, turn)
    }

    pub(crate) fn fts_publish_fence(&mut self, job: &str) -> Result<()> {
        publish_fence(self, job)
    }

    pub(crate) fn fts_cancel_fence(&mut self, job: &str) -> Result<bool> {
        cancel_fence(self, job)
    }

    pub(crate) fn fts_state(&mut self, base: &str) -> Result<Rows> {
        if !exists(self, "fts_shard_repairs")? {
            return Ok(Rows::default());
        }
        query(
            &mut *self.conn,
            "SELECT phase,job_id,source_root,active_generation,building_generation,cursor,partition_cursor FROM fts_shard_repairs WHERE base=?",
            &[base.into()],
        )
    }

    pub(crate) fn reset_vector_projection(&mut self, base: &str) -> Result<()> {
        c::reset_vector_admission_projection(&mut *self.conn, base)
    }

    pub(crate) fn ensure_memories_fts(&mut self, rebuild: bool) -> Result<()> {
        if rebuild {
            crate::fts::recreate_memories_fts_schema(&mut *self.conn)
        } else {
            crate::fts::create_memories_fts(&mut *self.conn)
        }
    }

    pub(crate) fn fts_has_pending(&mut self, base: &str, agent: Option<&str>) -> Result<bool> {
        has_pending(self, base, agent)
    }

    pub(crate) fn missing_vector_predicate(&mut self, base: &str, alias: &str) -> Result<String> {
        missing_vector_predicate(self, base, alias)
    }

    pub(crate) fn bind_vector_writer(&mut self, base: &str, store: &str) -> Result<bool> {
        c::prepare_vector_admission_writer(&mut *self.conn, base, store, false)
    }
}
