use super::{Artifacts, Migration, helpers, registry};
use crate::storage::RowVisitor;
use crate::{Changes, Connection, Error, Params, Result, Rows, Value};
use std::collections::{BTreeMap, BTreeSet};

pub fn latest_version() -> u32 {
    registry().last().map_or(0, |m| m.version)
}
pub type Clock<'a> = dyn Fn() -> Instant + 'a;
#[derive(Debug, Clone)]
pub struct Instant {
    pub timestamp: String,
    pub monotonic_ms: i64,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Phase {
    Running,
    Complete,
}
#[derive(Debug, Clone)]
pub struct Progress {
    pub version: u32,
    pub name: &'static str,
    pub completed_operations: usize,
    pub max_query_rows: usize,
    pub phase: Phase,
}
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub from_version: u32,
    pub to_version: u32,
    pub applied: Vec<u32>,
    pub repaired_versions: Vec<u32>,
}

pub fn checksum(version: u32, name: &str) -> String {
    let h = format!("{version}:{name}")
        .encode_utf16()
        .fold(0_i32, |h, c| h.wrapping_mul(31).wrapping_add(i32::from(c)));
    if h < 0 {
        format!("-{:x}", -i64::from(h))
    } else {
        format!("{h:x}")
    }
}
fn ensure_meta(db: &mut dyn Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS schema_migrations (
 version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL, checksum TEXT NOT NULL
 ); CREATE TABLE IF NOT EXISTS schema_migrations_audit (
 id INTEGER PRIMARY KEY AUTOINCREMENT, version INTEGER NOT NULL, applied_at TEXT NOT NULL, duration_ms INTEGER, checksum TEXT
 );")
}
pub fn current_version(db: &mut dyn Connection) -> Result<u32> {
    Ok(u32::try_from(applied_version(db)?).unwrap_or(0))
}
fn applied_version(db: &mut dyn Connection) -> Result<i64> {
    if db
        .query(
            "SELECT 1 AS present FROM sqlite_schema WHERE type='table' AND name='schema_migrations'",
            Params::None,
        )?
        .first("present")
        .is_none()
    {
        return Ok(0);
    }
    Ok(db
        .query(
            "SELECT MAX(version) as version FROM schema_migrations",
            Params::None,
        )?
        .first("version")
        .and_then(Value::as_i64)
        .unwrap_or(0))
}
pub fn check_compatibility(db: &mut dyn Connection) -> Result<u32> {
    let applied = applied_version(db)?;
    let supported = latest_version();
    if applied > i64::from(supported) {
        return Err(Error::SchemaTooNew { applied, supported });
    }
    Ok(u32::try_from(applied).unwrap_or(0))
}
fn applied_versions(db: &mut dyn Connection) -> Result<BTreeSet<u32>> {
    Ok(db
        .query("SELECT version FROM schema_migrations", Params::None)?
        .rows
        .iter()
        .filter_map(|row| {
            row.first()
                .and_then(Value::as_i64)
                .and_then(|v| u32::try_from(v).ok())
        })
        .collect())
}
struct Schema {
    tables: BTreeSet<String>,
    indexes: BTreeSet<String>,
}
fn schema(db: &mut dyn Connection) -> Result<Schema> {
    Ok(Schema {
        tables: helpers::names(db, "SELECT name FROM sqlite_master WHERE type='table'")?,
        indexes: helpers::names(db, "SELECT name FROM sqlite_master WHERE type='index'")?,
    })
}
fn missing_artifact(
    db: &mut dyn Connection,
    artifacts: Artifacts,
    schema: &Schema,
    cache: &mut BTreeMap<String, BTreeSet<String>>,
) -> Result<Option<String>> {
    let tables = &schema.tables;
    for table in artifacts.tables {
        if !tables.contains(*table) {
            return Ok(Some(format!("table \"{table}\"")));
        }
    }
    for c in artifacts.columns {
        if !tables.contains(c.table) {
            if c.optional {
                continue;
            }
            return Ok(Some(format!(
                "column \"{}.{}\" (table missing)",
                c.table, c.column
            )));
        }
        if !cache.contains_key(c.table) {
            cache.insert(c.table.to_owned(), helpers::columns(db, c.table)?);
        }
        if !cache
            .get(c.table)
            .is_some_and(|cols| cols.contains(c.column))
            && !c.optional
        {
            return Ok(Some(format!("column \"{}.{}\"", c.table, c.column)));
        }
    }
    for index in artifacts.indexes {
        if !schema.indexes.contains(*index) {
            return Ok(Some(format!("index \"{index}\"")));
        }
    }
    match artifacts.verify {
        Some(verify) => verify(db),
        None => Ok(None),
    }
}
fn phantoms(db: &mut dyn Connection, applied: &BTreeSet<u32>) -> Result<Vec<u32>> {
    let schema = schema(db)?;
    let mut cache = BTreeMap::new();
    let mut missing = Vec::new();
    for m in registry() {
        if m.version != 1
            && applied.contains(&m.version)
            && let Some(a) = m.artifacts
            && missing_artifact(db, a, &schema, &mut cache)?.is_some()
        {
            missing.push(m.version);
        }
    }
    Ok(missing)
}
pub fn has_pending(db: &mut dyn Connection) -> Result<bool> {
    check_compatibility(db)?;
    ensure_meta(db)?;
    let applied = applied_versions(db)?;
    let bogus = applied.contains(&2) && !helpers::has_column(db, "memories", "content_hash")?;
    Ok(bogus
        || registry().any(|m| !applied.contains(&m.version))
        || !phantoms(db, &applied)?.is_empty())
}
fn assert_sequence() -> Result<()> {
    let mut previous: Option<&Migration> = None;
    for m in registry() {
        if let Some(prev) = previous {
            let mut expected = prev.version + 1;
            while expected < m.version && [178, 179].contains(&expected) {
                expected += 1;
            }
            if m.version != expected {
                return Err(Error::Invalid(format!(
                    "MIGRATIONS invariant violated: version {} ({}) must be exactly {} (prev: {})",
                    m.version, m.name, expected, prev.name
                )));
            }
        }
        previous = Some(m);
    }
    Ok(())
}
pub fn run(
    db: &mut dyn Connection,
    target: Option<u32>,
    progress: &mut dyn FnMut(Progress),
    clock: &Clock<'_>,
) -> Result<Outcome> {
    assert_sequence()?;
    let from_version = check_compatibility(db)?;
    ensure_meta(db)?;
    if from_version >= 2 && !helpers::has_column(db, "memories", "content_hash")? {
        db.execute_batch("DELETE FROM schema_migrations WHERE version > 0")?;
    }
    let mut applied = applied_versions(db)?;
    let repaired_versions = phantoms(db, &applied)?;
    for v in &repaired_versions {
        db.execute(
            "DELETE FROM schema_migrations WHERE version = ?",
            Params::Positional(&[i64::from(*v).into()]),
        )?;
        applied.remove(v);
    }
    let brand_new = applied.is_empty();
    let mut batch_open = false;
    let mut completed = Vec::new();
    let result = (|| -> Result<()> {
        for m in registry().filter(|m| m.version <= target.unwrap_or(u32::MAX)) {
            if applied.contains(&m.version) {
                continue;
            }
            if m.foreign_keys_off {
                if batch_open {
                    batch_open = false;
                    db.execute_batch("COMMIT")?;
                }
            } else if brand_new && !batch_open {
                batch_open = db.execute_batch("BEGIN IMMEDIATE").is_ok();
            }
            apply(db, m, &applied, progress, clock)?;
            completed.push(m.version);
        }
        Ok(())
    })();
    if batch_open {
        db.execute_batch("COMMIT")?;
    }
    result?;
    Ok(Outcome {
        from_version,
        to_version: current_version(db)?,
        applied: completed,
        repaired_versions,
    })
}
fn detail(error: Error) -> String {
    match error {
        Error::Sqlite { message, .. } => message,
        _ => error.to_string(),
    }
}
fn apply(
    db: &mut dyn Connection,
    m: &Migration,
    applied: &BTreeSet<u32>,
    progress: &mut dyn FnMut(Progress),
    clock: &Clock<'_>,
) -> Result<()> {
    let mut observed = Observed {
        db,
        progress,
        m,
        completed: 0,
        max_query_rows: 0,
    };
    observed.report(Phase::Running);
    let instant = clock();
    let start = instant.monotonic_ms;
    let ctx = super::Context {
        now: instant.timestamp,
    };
    let cs = checksum(m.version, m.name);
    let foreign_keys = observed
        .db
        .query("PRAGMA foreign_keys", Params::None)?
        .first("foreign_keys")
        .and_then(Value::as_i64);
    if m.foreign_keys_off {
        observed.db.execute_batch("PRAGMA foreign_keys=OFF")?;
        if observed
            .db
            .query("PRAGMA foreign_keys", Params::None)?
            .first("foreign_keys")
            .and_then(Value::as_i64)
            == Some(1)
        {
            return Err(Error::Invalid(format!(
                "Migration {} requires an outermost migration transaction",
                m.version
            )));
        }
    }
    observed
        .db
        .execute_batch(&format!("SAVEPOINT migration_{}", m.version))?;
    let result = (|| -> Result<()> {
        (m.up)(&mut observed, &ctx)?;
        if applied.contains(&177) && m.version < 177 {
            crate::compartments::rebuild_base_compartment_fts(observed.db)?;
            crate::compartments::rebuild_compartment_fts_shards(observed.db)?;
            crate::fts::create_memories_fts(observed.db)?;
        }
        if let Some(a) = m.artifacts {
            let schema = schema(observed.db)?;
            if let Some(missing) = missing_artifact(observed.db, a, &schema, &mut BTreeMap::new())?
            {
                return Err(Error::Invalid(format!(
                    "Post-DDL verification failed: migration {} ({}) declares {} but it was not created",
                    m.version, m.name, missing
                )));
            }
        }
        observed.db.execute("INSERT OR REPLACE INTO schema_migrations\n (version, applied_at, checksum)\n VALUES (?, ?, ?)",Params::Positional(&[i64::from(m.version).into(),ctx.now.clone().into(),cs.clone().into()]))?;
        observed.db.execute("INSERT INTO schema_migrations_audit\n (version, applied_at, duration_ms, checksum)\n VALUES (?, ?, ?, ?)",Params::Positional(&[i64::from(m.version).into(),ctx.now.clone().into(),(clock().monotonic_ms-start).into(),cs.into()]))?;
        observed
            .db
            .execute_batch(&format!("RELEASE migration_{}", m.version))
    })();
    let result = match result {
        Ok(()) => Ok(()),
        Err(err) => {
            observed
                .db
                .execute_batch(&format!("ROLLBACK TO SAVEPOINT migration_{}", m.version))?;
            observed
                .db
                .execute_batch(&format!("RELEASE migration_{}", m.version))?;
            Err(Error::Migration {
                version: m.version,
                name: m.name,
                detail: detail(err),
            })
        }
    };
    if m.foreign_keys_off && foreign_keys == Some(1) {
        observed.db.execute_batch("PRAGMA foreign_keys=ON")?;
    }
    result?;
    observed.report(Phase::Complete);
    Ok(())
}
struct Observed<'a> {
    db: &'a mut dyn Connection,
    progress: &'a mut dyn FnMut(Progress),
    m: &'a Migration,
    completed: usize,
    max_query_rows: usize,
}
impl Observed<'_> {
    fn report(&mut self, phase: Phase) {
        (self.progress)(Progress {
            version: self.m.version,
            name: self.m.name,
            completed_operations: self.completed,
            max_query_rows: self.max_query_rows,
            phase,
        });
    }
    fn completed(&mut self) {
        self.completed += 1;
        self.report(Phase::Running);
    }
}
impl Connection for Observed<'_> {
    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        self.db.execute_batch(sql)?;
        self.completed();
        Ok(())
    }
    fn execute(&mut self, sql: &str, params: Params<'_>) -> Result<Changes> {
        let result = self.db.execute(sql, params)?;
        self.completed();
        Ok(result)
    }
    fn query(&mut self, sql: &str, params: Params<'_>) -> Result<Rows> {
        let rows = self.db.query(sql, params)?;
        self.max_query_rows = self.max_query_rows.max(rows.len());
        self.completed();
        Ok(rows)
    }
    fn query_each(
        &mut self,
        sql: &str,
        params: Params<'_>,
        visit: &mut RowVisitor<'_>,
    ) -> Result<()> {
        self.db.query_each(sql, params, visit)?;
        self.completed();
        Ok(())
    }
    fn is_autocommit(&self) -> bool {
        self.db.is_autocommit()
    }
}
