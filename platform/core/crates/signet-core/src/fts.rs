use crate::{Connection, Params, Result, Value};

pub const MEMORIES_FTS_TOKENIZER: &str = "porter unicode61";

fn normalize_sql(sql: &str) -> String {
    sql.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}
fn has_compartments(db: &mut dyn Connection) -> Result<bool> {
    Ok(!db
        .query(
            "SELECT 1 FROM pragma_table_info('memories') WHERE name='compartment_id'",
            Params::None,
        )?
        .is_empty())
}
fn filter(db: &mut dyn Connection) -> Result<&'static str> {
    Ok(if has_compartments(db)? {
        "WHERE compartment_id IS NULL"
    } else {
        ""
    })
}
pub fn create_memories_fts(db: &mut dyn Connection) -> Result<()> {
    db.execute_batch(TABLE_SQL)?;
    ensure_state(db)?;
    create_triggers(db)
}
fn ensure_state(db: &mut dyn Connection) -> Result<()> {
    db.execute_batch(STATE_SQL)
}
fn create_triggers(db: &mut dyn Connection) -> Result<()> {
    let sql = if has_compartments(db)? {
        COMPARTMENT_TRIGGERS
    } else {
        BASE_TRIGGERS
    };
    let expected: Vec<_> = sql
        .split("CREATE TRIGGER ")
        .skip(1)
        .map(|part| {
            let statement = part.split_once("END;").map_or(part, |(s, _)| s);
            normalize_sql(&format!("CREATE TRIGGER {statement}END"))
        })
        .collect();
    let rows = db.query("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name IN ('memories_ai', 'memories_ad', 'memories_au', 'memories_fts_ai', 'memories_fts_ad', 'memories_fts_au')", Params::None)?;
    if rows.len() == expected.len()
        && (0..rows.len()).all(|i| {
            rows.value(i, "sql")
                .and_then(Value::as_str)
                .is_some_and(|s| {
                    expected.contains(&normalize_sql(s).trim_end_matches(';').to_owned())
                })
        })
    {
        return Ok(());
    }
    db.execute_batch(sql)
}
pub fn recreate_memories_fts_schema(db: &mut dyn Connection) -> Result<()> {
    for sql in [
        "DROP TRIGGER IF EXISTS memories_ai",
        "DROP TRIGGER IF EXISTS memories_ad",
        "DROP TRIGGER IF EXISTS memories_au",
        "DROP TABLE IF EXISTS memories_fts",
        "DROP TABLE IF EXISTS memories_fts_state",
    ] {
        db.execute_batch(sql)?;
    }
    create_memories_fts(db)
}
pub fn recreate_memories_fts(db: &mut dyn Connection) -> Result<()> {
    recreate_memories_fts_schema(db)?;
    let filter = filter(db)?;
    db.execute_batch(&format!(
        "INSERT INTO memories_fts(rowid, content) SELECT rowid, content FROM memories {filter}"
    ))?;
    refresh_memories_fts_state(db)?;
    crate::compartments::rebuild_compartment_fts_shards(db)
}
pub fn refresh_memories_fts_state(db: &mut dyn Connection) -> Result<()> {
    ensure_state(db)?;
    let filter = filter(db)?;
    db.execute_batch(&format!(
        r###"
		UPDATE memories_fts_state
		 SET memory_count = (SELECT COUNT(*) FROM memories {filter}),
		     indexed_count = (SELECT COUNT(*) FROM memories_fts_docsize),
		     updated_at = datetime('now')
		 WHERE id = 1;
	"###
    ))
}
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct MemoriesFtsState {
    pub memory_count: f64,
    pub indexed_count: f64,
}
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct MemoriesFtsIntegrity {
    pub memory_count: f64,
    pub indexed_count: f64,
    pub has_indexed_rows: bool,
    pub first_memory_indexed: bool,
    pub last_memory_indexed: bool,
}
pub fn read_memories_fts_integrity(
    db: &mut dyn Connection,
) -> Result<Option<MemoriesFtsIntegrity>> {
    let filter = filter(db)?;
    let rows = db.query(
        &format!(
            r###"
			SELECT
				memory_count,
				indexed_count,
				EXISTS(SELECT 1 FROM memories_fts_docsize LIMIT 1) AS has_indexed_rows,
				CASE WHEN NOT EXISTS(SELECT 1 FROM memories {filter}) THEN 1 ELSE EXISTS(
					SELECT 1 FROM memories_fts_docsize
					WHERE id = (SELECT rowid FROM memories {filter} ORDER BY rowid LIMIT 1)
				) END AS first_memory_indexed,
				CASE WHEN NOT EXISTS(SELECT 1 FROM memories {filter}) THEN 1 ELSE EXISTS(
					SELECT 1 FROM memories_fts_docsize
					WHERE id = (SELECT rowid FROM memories {filter} ORDER BY rowid DESC LIMIT 1)
				) END AS last_memory_indexed
			FROM memories_fts_state
			WHERE id = 1
		"###
        ),
        Params::None,
    )?;
    let (Some(memory_count), Some(indexed_count)) = (
        rows.first("memory_count").and_then(sqlite_number),
        rows.first("indexed_count").and_then(sqlite_number),
    ) else {
        return Ok(None);
    };
    Ok(Some(MemoriesFtsIntegrity {
        memory_count,
        indexed_count,
        has_indexed_rows: rows.first("has_indexed_rows").and_then(Value::as_i64) == Some(1),
        first_memory_indexed: rows.first("first_memory_indexed").and_then(Value::as_i64) == Some(1),
        last_memory_indexed: rows.first("last_memory_indexed").and_then(Value::as_i64) == Some(1),
    }))
}
pub fn memories_fts_integrity_is_complete(i: &MemoriesFtsIntegrity) -> bool {
    i.memory_count >= 0.0
        && i.indexed_count >= 0.0
        && i.memory_count == i.indexed_count
        && if i.memory_count == 0.0 {
            !i.has_indexed_rows
        } else {
            i.has_indexed_rows && i.first_memory_indexed && i.last_memory_indexed
        }
}
pub fn read_memories_fts_state(db: &mut dyn Connection) -> Result<Option<MemoriesFtsState>> {
    let rows = db.query(
        "SELECT memory_count, indexed_count FROM memories_fts_state WHERE id = 1",
        Params::None,
    )?;
    Ok(rows
        .first("memory_count")
        .and_then(sqlite_number)
        .zip(rows.first("indexed_count").and_then(sqlite_number))
        .map(|(memory_count, indexed_count)| MemoriesFtsState {
            memory_count,
            indexed_count,
        }))
}
pub fn read_memories_fts_sql(db: &mut dyn Connection) -> Result<Option<String>> {
    Ok(db
        .query(
            "SELECT sql FROM sqlite_master WHERE name = 'memories_fts' AND type = 'table'",
            Params::None,
        )?
        .first("sql")
        .and_then(Value::as_str)
        .map(str::to_owned))
}
pub fn read_memories_fts_index_row_count(db: &mut dyn Connection) -> Result<Option<i64>> {
    Ok(db
        .query(
            "SELECT COUNT(*) AS count FROM memories_fts_docsize",
            Params::None,
        )?
        .first("count")
        .and_then(Value::as_i64))
}
pub fn memories_fts_needs_tokenizer_repair(sql: Option<&str>) -> bool {
    sql.is_some_and(|s| !normalize_sql(s).contains("tokenize='porter unicode61'"))
}
pub fn read_memories_fts_canonical_row_count(db: &mut dyn Connection) -> Result<i64> {
    let filter = filter(db)?;
    Ok(db
        .query(
            &format!("SELECT COUNT(*) n FROM memories {filter}"),
            Params::None,
        )?
        .first("n")
        .and_then(Value::as_i64)
        .unwrap_or(0))
}

const TABLE_SQL: &str = r###"
		CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
			content,
			content='memories',
			content_rowid='rowid',
			tokenize='porter unicode61'
		);
	"###;

const STATE_SQL: &str = r###"
		CREATE TABLE IF NOT EXISTS memories_fts_state (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			memory_count INTEGER NOT NULL,
			indexed_count INTEGER NOT NULL,
			updated_at TEXT NOT NULL
		);
		INSERT OR IGNORE INTO memories_fts_state (id, memory_count, indexed_count, updated_at)
		VALUES (
			1,
			-1,
			0,
			datetime('now')
		);
	"###;

const COMPARTMENT_TRIGGERS: &str = r###"
   DROP TRIGGER IF EXISTS memories_ai;
   DROP TRIGGER IF EXISTS memories_ad;
   DROP TRIGGER IF EXISTS memories_au;
   DROP TRIGGER IF EXISTS memories_fts_ai;
   DROP TRIGGER IF EXISTS memories_fts_ad;
   DROP TRIGGER IF EXISTS memories_fts_au;
   CREATE TRIGGER memories_ai AFTER INSERT ON memories WHEN new.compartment_id IS NULL BEGIN
    INSERT INTO memories_fts(rowid,content) VALUES(new.rowid,new.content);
    UPDATE memories_fts_state SET memory_count=CASE WHEN memory_count<0 THEN -1 ELSE memory_count+1 END,indexed_count=indexed_count+1 WHERE id=1;
   END;
   CREATE TRIGGER memories_ad AFTER DELETE ON memories WHEN old.compartment_id IS NULL BEGIN
    UPDATE memories_fts_state SET memory_count=CASE WHEN memory_count<0 THEN -1 ELSE MAX(0,memory_count-1) END,indexed_count=MAX(0,indexed_count-CASE WHEN EXISTS(SELECT 1 FROM memories_fts_docsize WHERE id=old.rowid) THEN 1 ELSE 0 END) WHERE id=1;
    INSERT INTO memories_fts(memories_fts,rowid,content) VALUES('delete',old.rowid,old.content);
   END;
   CREATE TRIGGER memories_au AFTER UPDATE OF content,compartment_id ON memories BEGIN
    UPDATE memories_fts_state SET memory_count=CASE WHEN memory_count<0 THEN -1 ELSE memory_count+(new.compartment_id IS NULL)-(old.compartment_id IS NULL) END,indexed_count=MAX(0,indexed_count-CASE WHEN old.compartment_id IS NULL AND EXISTS(SELECT 1 FROM memories_fts_docsize WHERE id=old.rowid) THEN 1 ELSE 0 END)+(new.compartment_id IS NULL) WHERE id=1;
    INSERT INTO memories_fts(memories_fts,rowid,content) SELECT 'delete',old.rowid,old.content WHERE old.compartment_id IS NULL;
    INSERT INTO memories_fts(rowid,content) SELECT new.rowid,new.content WHERE new.compartment_id IS NULL;
   END;
  "###;

const BASE_TRIGGERS: &str = r###"
		DROP TRIGGER IF EXISTS memories_ai;
		DROP TRIGGER IF EXISTS memories_ad;
		DROP TRIGGER IF EXISTS memories_au;

		CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
			INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
			UPDATE memories_fts_state
			 SET memory_count = CASE WHEN memory_count < 0 THEN -1 ELSE memory_count + 1 END,
			     indexed_count = CASE WHEN indexed_count < 0 THEN 0 ELSE indexed_count + 1 END,
			     updated_at = datetime('now')
			 WHERE id = 1;
		END;

		CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
			UPDATE memories_fts_state
			 SET memory_count = CASE WHEN memory_count < 0 THEN -1 ELSE MAX(0, memory_count - 1) END,
			     indexed_count = CASE
					WHEN indexed_count < 0 THEN 0
					ELSE MAX(0, indexed_count - CASE WHEN EXISTS(
						SELECT 1 FROM memories_fts_docsize WHERE id = old.rowid
					) THEN 1 ELSE 0 END)
				END,
			     updated_at = datetime('now')
			 WHERE id = 1;
			INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.rowid, old.content);
		END;

		CREATE TRIGGER memories_au AFTER UPDATE OF content ON memories BEGIN
			UPDATE memories_fts_state
			 SET indexed_count = CASE
					WHEN indexed_count < 0 THEN CASE WHEN EXISTS(
						SELECT 1 FROM memories_fts_docsize WHERE id = old.rowid
					) THEN 0 ELSE 1 END
					ELSE indexed_count + CASE WHEN EXISTS(
						SELECT 1 FROM memories_fts_docsize WHERE id = old.rowid
					) THEN 0 ELSE 1 END
				END,
				 updated_at = datetime('now')
			 WHERE id = 1;
			INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.rowid, old.content);
			INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
		END;
	"###;
fn sqlite_number(value: &Value) -> Option<f64> {
    match value {
        Value::Integer(value) => Some(*value as f64),
        Value::Real(value) => Some(*value),
        _ => None,
    }
}
