use crate::{Connection, Params, Result, Value};
use std::collections::BTreeSet;

pub(super) fn names(db: &mut dyn Connection, sql: &str) -> Result<BTreeSet<String>> {
    let rows = db.query(sql, Params::None)?;
    Ok((0..rows.len())
        .filter_map(|i| {
            rows.value(i, "name")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .collect())
}

pub(super) fn columns(db: &mut dyn Connection, table: &str) -> Result<BTreeSet<String>> {
    names(
        db,
        &format!("PRAGMA table_info(\"{}\")", table.replace('"', "\"\"")),
    )
}

pub(super) fn has_column(db: &mut dyn Connection, table: &str, column: &str) -> Result<bool> {
    Ok(columns(db, table)?.contains(column))
}

pub(super) fn has_table(db: &mut dyn Connection, table: &str) -> Result<bool> {
    Ok(!db
        .query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name = ?",
            Params::Positional(&[table.into()]),
        )?
        .is_empty())
}

pub(super) fn has_index(db: &mut dyn Connection, table: &str, index: &str) -> Result<bool> {
    Ok(names(db, &format!("PRAGMA index_list({table})"))?.contains(index))
}

pub(super) fn add_column(
    db: &mut dyn Connection,
    table: &str,
    column: &str,
    definition: &str,
) -> Result<()> {
    if !has_column(db, table, column)? {
        db.execute_batch(&format!(
            "ALTER TABLE {table} ADD COLUMN {column} {definition}"
        ))?;
    }
    Ok(())
}

pub(super) fn ensure_memory_scope_columns(
    db: &mut dyn Connection,
    idempotency: bool,
) -> Result<()> {
    add_column(db, "memories", "agent_id", "TEXT DEFAULT 'default'")?;
    if idempotency {
        add_column(db, "memories", "visibility", "TEXT DEFAULT 'global'")?;
    }
    add_column(db, "memories", "scope", "TEXT")?;
    if idempotency {
        add_column(db, "memories", "idempotency_key", "TEXT")?;
        add_column(db, "memories", "runtime_path", "TEXT")?;
    }
    Ok(())
}
