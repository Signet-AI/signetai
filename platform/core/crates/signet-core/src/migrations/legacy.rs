use super::{
    helpers,
    runner::{self, Clock, Progress},
};
use crate::{Connection, Error, Params, Result, Rows, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "kebab-case")]
pub enum SchemaType {
    Python,
    #[serde(rename = "cli-v1")]
    CliV1,
    Core,
    Unknown,
}
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SchemaInfo {
    #[serde(rename = "type")]
    pub schema_type: SchemaType,
    pub version: i64,
    pub has_memories: bool,
    pub has_conversations: bool,
    pub has_embeddings: bool,
    pub has_fts: bool,
    pub memory_count: i64,
    pub columns: Vec<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct MigrationResult {
    pub migrated: bool,
    pub from_schema: SchemaType,
    pub to_schema: SchemaType,
    pub memories_migrated: usize,
    pub errors: Vec<String>,
}
pub fn detect_schema_type(columns: &[String]) -> SchemaType {
    let has = |name: &str| columns.iter().any(|c| c == name);
    if has("category") && has("confidence") && has("source_id") && has("vector_clock") {
        SchemaType::Core
    } else if has("who") && has("why") {
        SchemaType::Python
    } else if has("source") && has("accessed_at") {
        SchemaType::CliV1
    } else {
        SchemaType::Unknown
    }
}
pub fn detect_schema(db: &mut dyn Connection) -> SchemaInfo {
    let mut columns = Vec::new();
    let mut has_memories = false;
    let mut memory_count = 0;
    let memories = (|| -> Result<()> {
        let rows = db.query("PRAGMA table_info(memories)", Params::None)?;
        columns = (0..rows.len())
            .filter_map(|i| {
                rows.value(i, "name")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .collect();
        has_memories = !rows.is_empty();
        if has_memories {
            memory_count = db
                .query("SELECT COUNT(*) as count FROM memories", Params::None)?
                .first("count")
                .and_then(Value::as_i64)
                .unwrap_or(0);
        }
        Ok(())
    })();
    if memories.is_err() {
        has_memories = false;
    }
    let has_conversations = db
        .query("PRAGMA table_info(conversations)", Params::None)
        .is_ok_and(|r| !r.is_empty());
    let has_embeddings = db
        .query("PRAGMA table_info(embeddings)", Params::None)
        .is_ok_and(|r| !r.is_empty());
    let has_fts = db
        .query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='memories_fts'",
            Params::None,
        )
        .is_ok();
    let schema_type = if has_memories {
        detect_schema_type(&columns)
    } else {
        SchemaType::Unknown
    };
    let version = db
        .query(
            "SELECT MAX(version) as version FROM schema_migrations",
            Params::None,
        )
        .ok()
        .and_then(|r| r.first("version").and_then(Value::as_i64))
        .unwrap_or(0);
    SchemaInfo {
        schema_type,
        version,
        has_memories,
        has_conversations,
        has_embeddings,
        has_fts,
        memory_count,
        columns,
    }
}
pub fn ensure_migrations_table_schema(db: &mut dyn Connection) -> Result<()> {
    db.execute_batch(META_SQL)?;
    let _ = (|| -> Result<()> {
        if !helpers::has_column(db, "schema_migrations", "checksum")? {
            db.execute_batch("ALTER TABLE schema_migrations ADD COLUMN checksum TEXT NOT NULL DEFAULT 'migrated'")?;
        }
        Ok(())
    })();
    Ok(())
}
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Integer(v) => *v != 0,
        Value::Real(v) => *v != 0.0 && !v.is_nan(),
        Value::Text(v) => !v.is_empty(),
        Value::Blob(_) => true,
    }
}
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Integer(v) => v.to_string(),
        Value::Real(v) => v.to_string(),
        Value::Text(v) => v.clone(),
        Value::Blob(v) => v.iter().map(u8::to_string).collect::<Vec<_>>().join(","),
    }
}
fn row_value<'a>(rows: &'a Rows, row: usize, name: &str) -> &'a Value {
    rows.value(row, name).unwrap_or(&Value::Null)
}
fn text_or(rows: &Rows, row: usize, name: &str, fallback: &str) -> Value {
    let v = row_value(rows, row, name);
    if truthy(v) {
        js_string(v).into()
    } else {
        fallback.into()
    }
}
fn nullable_text(rows: &Rows, row: usize, name: &str) -> Value {
    let v = row_value(rows, row, name);
    if truthy(v) {
        js_string(v).into()
    } else {
        Value::Null
    }
}
fn number_or(rows: &Rows, row: usize, name: &str, fallback: Value) -> Value {
    match row_value(rows, row, name) {
        Value::Integer(v) => Value::Integer(*v),
        Value::Real(v) => Value::Real(*v),
        _ => fallback,
    }
}
fn migrate_python(db: &mut dyn Connection, now: &str) -> Result<usize> {
    let rows = db.query(PYTHON_SELECT, Params::None)?;
    db.execute_batch("DROP TABLE IF EXISTS memories")?;
    db.execute_batch("DROP TABLE IF EXISTS memories_fts")?;
    db.execute_batch(MEMORIES_SQL)?;
    for i in 0..rows.len() {
        let id = format!("migrated_{}", js_string(row_value(&rows, i, "id")));
        let source = nullable_text(&rows, i, "session_id");
        let created = text_or(&rows, i, "created_at", now);
        let accessed = row_value(&rows, i, "last_accessed");
        let old_created = row_value(&rows, i, "created_at");
        let updated = if truthy(accessed) {
            accessed.clone()
        } else if truthy(old_created) {
            old_created.clone()
        } else {
            now.into()
        };
        let mut tags = match row_value(&rows, i, "tags") {
            Value::Text(s) if !s.is_empty() => s
                .split(',')
                .map(|s| s.trim().to_owned())
                .collect::<Vec<_>>(),
            _ => Vec::new(),
        };
        let why = row_value(&rows, i, "why");
        if truthy(why) {
            tags.push(format!("why:{}", js_string(why)));
        }
        let tags = serde_json::to_string(&tags).map_err(|e| Error::Invalid(e.to_string()))?;
        db.execute(
            PYTHON_INSERT,
            Params::Positional(&[
                id.into(),
                text_or(&rows, i, "type", "fact"),
                nullable_text(&rows, i, "project"),
                text_or(&rows, i, "content", ""),
                1.0.into(),
                number_or(&rows, i, "importance", 0.5.into()),
                source.clone(),
                if source == Value::Null {
                    Value::Null
                } else {
                    "session".into()
                },
                tags.into(),
                created,
                updated,
                text_or(&rows, i, "who", "migration"),
                nullable_text(&rows, i, "last_accessed"),
                number_or(&rows, i, "access_count", 0_i64.into()),
                i64::from(truthy(row_value(&rows, i, "pinned"))).into(),
            ]),
        )?;
    }
    crate::fts::create_memories_fts(db)?;
    if !rows.is_empty() {
        db.execute_batch(
            "INSERT INTO memories_fts(rowid, content) SELECT rowid, content FROM memories",
        )?;
    }
    Ok(rows.len())
}
fn migrate_cli_v1(db: &mut dyn Connection, now: &str) -> Result<usize> {
    let rows = db.query(CLI_SELECT, Params::None)?;
    db.execute_batch("DROP TABLE IF EXISTS memories")?;
    db.execute_batch(MEMORIES_SQL)?;
    for i in 0..rows.len() {
        let source = nullable_text(&rows, i, "source");
        let created = text_or(&rows, i, "created_at", now);
        let updated = text_or(&rows, i, "updated_at", &js_string(&created));
        db.execute(
            CLI_INSERT,
            Params::Positional(&[
                js_string(row_value(&rows, i, "id")).into(),
                text_or(&rows, i, "type", "fact"),
                Value::Null,
                text_or(&rows, i, "content", ""),
                1.0.into(),
                number_or(&rows, i, "importance", 0.5.into()),
                source.clone(),
                if source == Value::Null {
                    Value::Null
                } else {
                    "import".into()
                },
                text_or(&rows, i, "tags", "[]"),
                created,
                updated,
                "migration".into(),
                nullable_text(&rows, i, "accessed_at"),
                number_or(&rows, i, "access_count", 0_i64.into()),
            ]),
        )?;
    }
    crate::fts::create_memories_fts(db)?;
    if !rows.is_empty() {
        db.execute_batch(
            "INSERT INTO memories_fts(rowid, content) SELECT rowid, content FROM memories",
        )?;
    }
    Ok(rows.len())
}
pub fn ensure_unified_schema(db: &mut dyn Connection, now: &str) -> MigrationResult {
    let mut result = MigrationResult {
        migrated: false,
        from_schema: SchemaType::Unknown,
        to_schema: SchemaType::Core,
        memories_migrated: 0,
        errors: Vec::new(),
    };
    let work = (|| -> Result<()> {
        let schema = detect_schema(db);
        result.from_schema = schema.schema_type;
        if schema.schema_type == SchemaType::Core || !schema.has_memories {
            db.execute_batch(UNIFIED_SCHEMA)?;
            ensure_migrations_table_schema(db)?;
            return Ok(());
        }
        if matches!(schema.schema_type, SchemaType::Python | SchemaType::CliV1) {
            result.memories_migrated = if schema.schema_type == SchemaType::Python {
                migrate_python(db, now)?
            } else {
                migrate_cli_v1(db, now)?
            };
            result.migrated = true;
            db.execute_batch(LEGACY_SUPPORT_SQL)?;
            return Ok(());
        }
        if schema.memory_count > 0 {
            result.errors.push(format!(
                "Unknown schema with {} memories - manual migration may be needed",
                schema.memory_count
            ));
        }
        db.execute_batch(UNIFIED_SCHEMA)
    })();
    if let Err(e) = work {
        result.errors.push(match e {
            Error::Sqlite { message, .. } => message,
            _ => e.to_string(),
        });
    }
    result
}
pub fn initialize_database_schema(
    db: &mut dyn Connection,
    target: Option<u32>,
    progress: &mut dyn FnMut(Progress),
    clock: &Clock<'_>,
) -> Result<MigrationResult> {
    let outer = db.is_autocommit();
    db.execute_batch(if outer {
        "BEGIN"
    } else {
        "SAVEPOINT signet_legacy_schema"
    })?;
    let result = ensure_unified_schema(db, &clock().timestamp);
    let error = if result.errors.is_empty() {
        runner::run(db, target, progress, clock).err()
    } else {
        Some(Error::Invalid(result.errors.join("; ")))
    };
    if let Some(error) = error {
        db.execute_batch(if outer {
            "ROLLBACK"
        } else {
            "ROLLBACK TO signet_legacy_schema; RELEASE signet_legacy_schema"
        })?;
        return Err(error);
    }
    db.execute_batch(if outer {
        "COMMIT"
    } else {
        "RELEASE signet_legacy_schema"
    })?;
    Ok(result)
}
const META_SQL: &str = r###"
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL,
      checksum TEXT NOT NULL
    )
  "###;

pub const UNIFIED_SCHEMA: &str = r###"
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL,
    checksum TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    summary TEXT,
    topics TEXT,
    decisions TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    vector_clock TEXT NOT NULL DEFAULT '{}',
    version INTEGER DEFAULT 1,
    manual_override INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL DEFAULT 'fact',
    category TEXT,
    content TEXT NOT NULL,
    confidence REAL DEFAULT 1.0,
    importance REAL DEFAULT 0.5,
    source_id TEXT,
    source_type TEXT,
    tags TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    last_accessed TEXT,
    access_count INTEGER DEFAULT 0,
    vector_clock TEXT NOT NULL DEFAULT '{}',
    version INTEGER DEFAULT 1,
    manual_override INTEGER DEFAULT 0,
    pinned INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS embeddings (
    id TEXT PRIMARY KEY,
    content_hash TEXT NOT NULL UNIQUE,
    vector BLOB NOT NULL,
    dimensions INTEGER NOT NULL,
    source_type TEXT NOT NULL,
    source_id TEXT NOT NULL,
    chunk_text TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_conversations_session ON conversations(session_id);
  CREATE INDEX IF NOT EXISTS idx_conversations_harness ON conversations(harness);
  CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(type);
  CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category);
  CREATE INDEX IF NOT EXISTS idx_memories_pinned ON memories(pinned);
  CREATE INDEX IF NOT EXISTS idx_memories_importance ON memories(importance DESC);
  CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_embeddings_source ON embeddings(source_type, source_id);
  CREATE INDEX IF NOT EXISTS idx_embeddings_hash ON embeddings(content_hash);
"###;

const PYTHON_SELECT: &str = r###"
    SELECT id, content, who, why, created_at, project, session_id,
           importance, last_accessed, access_count, type, tags, pinned
    FROM memories
  "###;

const MEMORIES_SQL: &str = r###"
    CREATE TABLE memories (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL DEFAULT 'fact',
      category TEXT,
      content TEXT NOT NULL,
      confidence REAL DEFAULT 1.0,
      importance REAL DEFAULT 0.5,
      source_id TEXT,
      source_type TEXT,
      tags TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL,
      last_accessed TEXT,
      access_count INTEGER DEFAULT 0,
      vector_clock TEXT NOT NULL DEFAULT '{}',
      version INTEGER DEFAULT 1,
      manual_override INTEGER DEFAULT 0,
      pinned INTEGER DEFAULT 0
    )
  "###;

const PYTHON_INSERT: &str = r###"
    INSERT INTO memories (id, type, category, content, confidence, importance,
                         source_id, source_type, tags, created_at, updated_at,
                         updated_by, last_accessed, access_count, pinned)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  "###;

const CLI_SELECT: &str = r###"
    SELECT id, content, type, source, importance, tags, created_at, updated_at, accessed_at, access_count
    FROM memories
  "###;

const CLI_INSERT: &str = r###"
    INSERT INTO memories (id, type, category, content, confidence, importance,
                         source_id, source_type, tags, created_at, updated_at,
                         updated_by, last_accessed, access_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  "###;

const LEGACY_SUPPORT_SQL: &str = r###"
        CREATE TABLE IF NOT EXISTS conversations (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          harness TEXT NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          summary TEXT,
          topics TEXT,
          decisions TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          vector_clock TEXT NOT NULL DEFAULT '{}',
          version INTEGER DEFAULT 1,
          manual_override INTEGER DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS embeddings (
          id TEXT PRIMARY KEY,
          content_hash TEXT NOT NULL UNIQUE,
          vector BLOB NOT NULL,
          dimensions INTEGER NOT NULL,
          source_type TEXT NOT NULL,
          source_id TEXT NOT NULL,
          chunk_text TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_conversations_session ON conversations(session_id);
        CREATE INDEX IF NOT EXISTS idx_conversations_harness ON conversations(harness);
        CREATE INDEX IF NOT EXISTS idx_embeddings_source ON embeddings(source_type, source_id);
        CREATE INDEX IF NOT EXISTS idx_embeddings_hash ON embeddings(content_hash);
      "###;
