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
    let existing = columns(db, "memories")?;
    for (column, definition, required) in [
        ("agent_id", "TEXT DEFAULT 'default'", true),
        ("visibility", "TEXT DEFAULT 'global'", idempotency),
        ("scope", "TEXT", true),
        ("idempotency_key", "TEXT", idempotency),
        ("runtime_path", "TEXT", idempotency),
    ] {
        if required && !existing.contains(column) {
            db.execute_batch(&format!(
                "ALTER TABLE memories ADD COLUMN {column} {definition}"
            ))?;
        }
    }
    Ok(())
}
pub(super) fn js_trim(value: &str) -> &str {
    value.trim_matches(|c| matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}
