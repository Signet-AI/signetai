use crate::error::{Error, Result};
use crate::storage::{Connection, Params, Value};
use std::collections::HashSet;

pub fn rebuild_compartment_fts_shards(conn: &mut dyn Connection) -> Result<()> {
    for (base, table, columns) in [
        ("memories_fts", "memories", &["content"][..]),
        ("memory_hints_fts", "memory_hints", &["hint"][..]),
        (
            "session_transcripts_fts",
            "session_transcripts",
            &["content"][..],
        ),
        (
            "memory_artifacts_fts",
            "memory_artifacts",
            &["content", "source_path"][..],
        ),
        ("entities_fts", "entities", &["name", "canonical_name"][..]),
    ] {
        let schema = conn.query(
            "SELECT sql FROM sqlite_master WHERE name=? AND type='table'",
            Params::Positional(&[base.into()]),
        )?;
        let Some(sql) = schema.first("sql").and_then(Value::as_str) else {
            continue;
        };
        if conn
            .query(
                &format!("SELECT 1 FROM pragma_table_info('{table}') WHERE name='compartment_id'"),
                Params::None,
            )?
            .is_empty()
        {
            continue;
        }
        let rows = conn.query(
            &format!(
                "SELECT DISTINCT compartment_id id FROM {table} WHERE compartment_id IS NOT NULL"
            ),
            Params::None,
        )?;
        let mut ids = Vec::new();
        let mut seen = HashSet::new();
        for i in 0..rows.len() {
            if let Some(id) = rows.value(i, "id").and_then(Value::as_i64)
                && seen.insert(id)
            {
                ids.push(id);
            }
        }
        let shards = conn.query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB ?",
            Params::Positional(&[format!("{base}__c[0-9]*").into()]),
        )?;
        for i in 0..shards.len() {
            if let Some(suffix) = shards
                .value(i, "name")
                .and_then(Value::as_str)
                .and_then(|s| s.strip_prefix(&format!("{base}__c")))
                && !suffix.starts_with('0')
                && suffix.bytes().all(|b| b.is_ascii_digit())
                && let Ok(id) = suffix.parse::<i64>()
                && seen.insert(id)
            {
                ids.push(id);
            }
        }
        for id in ids {
            if !(1..=9_007_199_254_740_991).contains(&id) {
                return Err(Error::Invalid("Invalid compartment".into()));
            }
            let name = format!("{base}__c{id}");
            let upper = sql.to_ascii_uppercase();
            let using = upper
                .find("USING")
                .ok_or_else(|| Error::Invalid("Invalid FTS schema".into()))?;
            conn.execute_batch(&format!(
                "CREATE VIRTUAL TABLE IF NOT EXISTS {name} {}",
                &sql[using..]
            ))?;
            let names = columns.join(", ");
            let old = columns
                .iter()
                .map(|c| format!("old.{c}"))
                .collect::<Vec<_>>()
                .join(", ");
            let new = columns
                .iter()
                .map(|c| format!("new.{c}"))
                .collect::<Vec<_>>()
                .join(", ");
            for suffix in ["ai", "ad", "au"] {
                conn.execute_batch(&format!("DROP TRIGGER IF EXISTS {name}_{suffix}"))?;
            }
            conn.execute_batch(&format!(r###"
 CREATE TRIGGER {name}_ai AFTER INSERT ON {table} WHEN new.compartment_id IS {id} BEGIN
 INSERT INTO {name}(rowid, {names}) VALUES(new.rowid, {new}); END;
 CREATE TRIGGER {name}_ad AFTER DELETE ON {table} WHEN old.compartment_id IS {id} BEGIN
 INSERT INTO {name}({name}, rowid, {names}) VALUES('delete', old.rowid, {old}); END;
 CREATE TRIGGER {name}_au AFTER UPDATE OF {names},compartment_id ON {table} BEGIN
 INSERT INTO {name}({name}, rowid, {names}) SELECT 'delete', old.rowid, {old} WHERE old.compartment_id IS {id};
 INSERT INTO {name}(rowid, {names}) SELECT new.rowid, {new} WHERE new.compartment_id IS {id}; END;
 "###))?;
            let list = columns.join(",");
            conn.execute_batch(&format!("INSERT INTO {name}({name}) VALUES('delete-all');INSERT INTO {name}(rowid,{list}) SELECT rowid,{list} FROM {table} WHERE compartment_id={id}"))?;
        }
    }
    Ok(())
}
