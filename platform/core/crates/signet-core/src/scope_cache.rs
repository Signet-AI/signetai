use std::sync::Mutex;

use chrono::{DateTime, FixedOffset};

use crate::executor::Tx;
use crate::isolation_contract::ReaderInput;
use crate::isolation_scope::ReadScope;
use crate::migrations::AUTHORITY_TRIGGERS;
use crate::{Error, Params, Result, Value};

const CAPACITY: usize = 64;
const VERSION_SQL: &str = "SELECT version,(SELECT schema_version FROM pragma_schema_version) AS schema_version FROM authority_version WHERE id=1";
const TRIGGERS_SQL: &str =
    "SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'authority_version_*'";

#[derive(Debug, Clone, Copy, Default)]
pub struct Validity {
    not_before: Option<DateTime<FixedOffset>>,
    until: Option<DateTime<FixedOffset>>,
}

impl Validity {
    pub(crate) fn observe(&mut self, at: DateTime<FixedOffset>, expired: bool) {
        if expired {
            self.not_before = Some(self.not_before.map_or(at, |bound| bound.max(at)));
        } else {
            self.until = Some(self.until.map_or(at, |bound| bound.min(at)));
        }
    }

    fn admits(&self, now: &str) -> bool {
        if self.not_before.is_none() && self.until.is_none() {
            return true;
        }
        DateTime::parse_from_rfc3339(now).is_ok_and(|now| {
            self.not_before.is_none_or(|bound| bound <= now)
                && self.until.is_none_or(|bound| now < bound)
        })
    }
}

struct Entry {
    database: String,
    reader: String,
    version: (i64, i64),
    validity: Validity,
    scope: ReadScope,
}

static ENTRIES: Mutex<Vec<Entry>> = Mutex::new(Vec::new());
static SCHEMAS: Mutex<Vec<(String, i64, bool)>> = Mutex::new(Vec::new());

fn authority_version(tx: &mut Tx<'_>) -> Option<(i64, i64)> {
    let rows = tx.query(VERSION_SQL, Params::None).ok()?;
    Some((
        rows.first("version").and_then(Value::as_i64)?,
        rows.first("schema_version").and_then(Value::as_i64)?,
    ))
}

fn triggers_intact(tx: &mut Tx<'_>, database: &str, schema_version: i64) -> bool {
    let known = SCHEMAS.lock().ok().and_then(|schemas| {
        schemas
            .iter()
            .find(|(held, version, _)| held == database && *version == schema_version)
            .map(|&(_, _, intact)| intact)
    });
    if let Some(intact) = known {
        return intact;
    }
    let Ok(rows) = tx.query(TRIGGERS_SQL, Params::None) else {
        return false;
    };
    let present = (0..rows.len())
        .filter_map(|index| rows.value(index, "name").and_then(Value::as_str))
        .collect::<Vec<_>>();
    let intact = AUTHORITY_TRIGGERS
        .iter()
        .all(|trigger| present.contains(trigger));
    if let Ok(mut schemas) = SCHEMAS.lock() {
        schemas.retain(|(held, _, _)| held != database);
        if schemas.len() >= CAPACITY {
            schemas.remove(0);
        }
        schemas.push((database.to_owned(), schema_version, intact));
    }
    intact
}

fn reader_key(reader: &ReaderInput) -> Result<String> {
    serde_json::to_string(&ReaderInput {
        now: String::new(),
        ..reader.clone()
    })
    .map_err(|error| Error::Invalid(error.to_string()))
}

fn lookup(database: &str, reader: &str, version: (i64, i64), now: &str) -> Option<ReadScope> {
    let mut entries = ENTRIES.lock().ok()?;
    let index = entries.iter().position(|entry| {
        entry.database == database
            && entry.reader == reader
            && entry.version == version
            && entry.validity.admits(now)
    })?;
    let entry = entries.remove(index);
    let scope = entry.scope.clone();
    entries.push(entry);
    Some(scope)
}

fn store(entry: Entry) {
    let Ok(mut entries) = ENTRIES.lock() else {
        return;
    };
    entries.retain(|held| held.database != entry.database || held.reader != entry.reader);
    if entries.len() >= CAPACITY {
        entries.remove(0);
    }
    entries.push(entry);
}

pub(crate) fn resolve(
    tx: &mut Tx<'_>,
    reader: &ReaderInput,
    uncached: impl FnOnce(&mut Tx<'_>) -> Result<ReadScope>,
) -> Result<ReadScope> {
    let Some(database) = tx.database_key() else {
        return uncached(tx);
    };
    let Some(version) = authority_version(tx) else {
        return uncached(tx);
    };
    if !triggers_intact(tx, &database, version.1) {
        return uncached(tx);
    }
    let key = reader_key(reader)?;
    if let Some(scope) = lookup(&database, &key, version, &reader.now) {
        return Ok(scope);
    }
    let outer = tx.track_validity(Some(Validity::default()));
    let resolved = uncached(tx);
    let validity = tx.track_validity(outer).unwrap_or_default();
    let scope = resolved?;
    store(Entry {
        database,
        reader: key,
        version,
        validity,
        scope: scope.clone(),
    });
    Ok(scope)
}
