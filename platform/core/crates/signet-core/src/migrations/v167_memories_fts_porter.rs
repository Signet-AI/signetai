use super::has_column;
use crate::error::Result;
use crate::storage::{Connection, Params, Value};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let rows = conn.query(
        "SELECT sql FROM sqlite_master WHERE name = 'memories_fts' AND type = 'table'",
        Params::None,
    )?;
    if rows
        .first("sql")
        .and_then(Value::as_str)
        .is_some_and(|sql| {
            sql.split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase()
                .contains("tokenize='porter unicode61'")
        })
    {
        return Ok(());
    }
    conn.execute_batch("DROP TRIGGER IF EXISTS memories_ai")?;
    conn.execute_batch("DROP TRIGGER IF EXISTS memories_ad")?;
    conn.execute_batch("DROP TRIGGER IF EXISTS memories_au")?;
    conn.execute_batch("DROP TABLE IF EXISTS memories_fts")?;
    conn.execute_batch("DROP TABLE IF EXISTS memories_fts_state")?;
    crate::fts::create_memories_fts(conn)?;
    let predicate = if has_column(conn, "memories", "compartment_id")? {
        "WHERE compartment_id IS NULL"
    } else {
        ""
    };
    conn.execute_batch(&format!(
        "INSERT INTO memories_fts(rowid, content) SELECT rowid, content FROM memories {predicate}"
    ))?;
    conn.execute_batch(&format!("UPDATE memories_fts_state SET memory_count = (SELECT COUNT(*) FROM memories {predicate}), indexed_count = (SELECT COUNT(*) FROM memories_fts_docsize), updated_at = datetime('now') WHERE id = 1;"))?;
    crate::compartments::rebuild_compartment_fts_shards(conn)?;
    Ok(())
}
