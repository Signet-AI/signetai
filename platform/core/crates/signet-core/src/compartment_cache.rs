use std::collections::BTreeMap;

use crate::storage::RowVisitor;
use crate::{Changes, Connection, Error, Params, Result, Rows, Value};

pub struct CompartmentConnection<C> {
    connection: C,
    version: Option<i64>,
    tables: Option<BTreeMap<String, (Value, Value)>>,
    entries: BTreeMap<(String, Vec<String>), Rows>,
}

impl<C: Connection> CompartmentConnection<C> {
    pub fn new(connection: C) -> Self {
        Self {
            connection,
            version: None,
            tables: None,
            entries: BTreeMap::new(),
        }
    }

    pub fn inner(&self) -> &C {
        &self.connection
    }

    pub fn inner_mut(&mut self) -> &mut C {
        &mut self.connection
    }

    pub fn invalidate_for_sql(&mut self, sql: &str) {
        if transaction_control(sql) {
            return;
        }
        let normalized = sql.trim_start().to_ascii_uppercase();
        if !["INSERT ", "UPDATE ", "DELETE ", "REPLACE "]
            .iter()
            .any(|prefix| normalized.starts_with(prefix))
            || normalized.contains("SQLITE_MASTER")
            || normalized.contains("SQLITE_SCHEMA")
        {
            self.entries.clear();
            self.tables = None;
            self.version = None;
        }
    }

    pub fn into_inner(self) -> C {
        self.connection
    }
}

fn transaction_control(sql: &str) -> bool {
    let words = sql
        .trim()
        .trim_end_matches(';')
        .split_ascii_whitespace()
        .collect::<Vec<_>>();
    let is = |word: &&str, keyword: &str| word.eq_ignore_ascii_case(keyword);
    let mode = |word: &&str| {
        ["DEFERRED", "IMMEDIATE", "EXCLUSIVE"]
            .iter()
            .any(|m| is(word, m))
    };
    match words.as_slice() {
        [command, name] if is(command, "SAVEPOINT") || is(command, "RELEASE") => {
            name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
                && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        }
        [command] => is(command, "BEGIN") || is(command, "COMMIT") || is(command, "END"),
        [command, word] => {
            (is(command, "BEGIN") && (mode(word) || is(word, "TRANSACTION")))
                || ((is(command, "COMMIT") || is(command, "END")) && is(word, "TRANSACTION"))
        }
        [command, kind, word] => is(command, "BEGIN") && mode(kind) && is(word, "TRANSACTION"),
        _ => false,
    }
}

impl<C: Connection> Connection for CompartmentConnection<C> {
    fn deadline(&self, budget: std::time::Duration) -> Result<Box<dyn Fn() -> bool>> {
        self.connection.deadline(budget)
    }

    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        if !transaction_control(sql) {
            self.entries.clear();
            self.tables = None;
            self.version = None;
        }
        self.connection.execute_batch(sql)
    }

    fn execute(&mut self, sql: &str, params: Params<'_>) -> Result<Changes> {
        self.invalidate_for_sql(sql);
        self.connection.execute(sql, params)
    }

    fn query(&mut self, sql: &str, params: Params<'_>) -> Result<Rows> {
        let table_info = sql
            .strip_prefix("PRAGMA table_info(")
            .and_then(|s| s.strip_suffix(')'))
            .is_some_and(|table| {
                !table.is_empty() && table.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            });
        let catalog = matches!(
            sql,
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"
                | "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?"
                | "SELECT sql FROM sqlite_master WHERE name=? AND type='table'"
                | "SELECT rootpage FROM sqlite_master WHERE name=? AND type='table'"
                | "SELECT 1 FROM sqlite_master WHERE name=?"
                | "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name=?"
                | "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB ?"
                | "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'fts\\_admission\\_%' ESCAPE '\\'"
        );
        if !table_info && !catalog {
            let normalized = sql.trim_start().to_ascii_uppercase();
            let mentions_catalog =
                normalized.contains("SQLITE_MASTER") || normalized.contains("SQLITE_SCHEMA");
            if !normalized.starts_with("SELECT ")
                && !(normalized.starts_with("WITH ") && !mentions_catalog)
                && !matches!(
                    normalized.as_str(),
                    "PRAGMA SCHEMA_VERSION" | "PRAGMA TEMP.SCHEMA_VERSION" | "PRAGMA QUERY_ONLY"
                )
            {
                self.entries.clear();
                self.tables = None;
                self.version = None;
            }
            return self.connection.query(sql, params);
        }
        let arguments = match params {
            Params::None => Some(Vec::new()),
            Params::Positional(values) => values
                .iter()
                .map(|value| value.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>(),
            Params::Named(_) => None,
        };
        let Some(arguments) = arguments else {
            return self.connection.query(sql, params);
        };
        let version = self
            .connection
            .query("PRAGMA schema_version", Params::None)?
            .first("schema_version")
            .and_then(Value::as_i64)
            .ok_or_else(|| Error::Invalid("compartment_schema_version_missing".into()))?;
        if self.version != Some(version) {
            self.entries.clear();
            self.tables = None;
            self.version = Some(version);
        }
        if self.tables.is_none() {
            let rows = self.connection.query(
                "SELECT name,sql,rootpage FROM sqlite_master WHERE type='table'",
                Params::None,
            )?;
            let mut tables = BTreeMap::new();
            for i in 0..rows.len() {
                let name = rows
                    .value(i, "name")
                    .and_then(Value::as_str)
                    .ok_or_else(|| Error::Invalid("compartment_schema_catalog_missing".into()))?;
                let definition = rows
                    .value(i, "sql")
                    .cloned()
                    .ok_or_else(|| Error::Invalid("compartment_schema_catalog_missing".into()))?;
                let root = rows
                    .value(i, "rootpage")
                    .cloned()
                    .ok_or_else(|| Error::Invalid("compartment_schema_catalog_missing".into()))?;
                tables.insert(name.to_owned(), (definition, root));
            }
            self.tables = Some(tables);
        }
        if let [name] = arguments.as_slice() {
            let field = match sql {
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"
                | "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?" => Some("1"),
                "SELECT sql FROM sqlite_master WHERE name=? AND type='table'" => Some("sql"),
                "SELECT rootpage FROM sqlite_master WHERE name=? AND type='table'" => {
                    Some("rootpage")
                }
                _ => None,
            };
            if let Some(field) = field {
                let row = self
                    .tables
                    .as_ref()
                    .and_then(|tables| tables.get(name))
                    .map(|(sql, root)| {
                        vec![match field {
                            "sql" => sql.clone(),
                            "rootpage" => root.clone(),
                            _ => Value::Integer(1),
                        }]
                    });
                return Ok(Rows {
                    columns: vec![field.to_owned()],
                    rows: row.into_iter().collect(),
                });
            }
        }
        let key = (sql.to_owned(), arguments);
        if let Some(rows) = self.entries.get(&key) {
            return Ok(rows.clone());
        }
        let rows = self.connection.query(sql, params)?;
        self.entries.insert(key, rows.clone());
        while self.entries.len() > 128 {
            self.entries.pop_first();
        }
        Ok(rows)
    }

    fn query_each(
        &mut self,
        sql: &str,
        params: Params<'_>,
        visit: &mut RowVisitor<'_>,
    ) -> Result<()> {
        self.entries.clear();
        self.tables = None;
        self.version = None;
        self.connection.query_each(sql, params, visit)
    }

    fn integrity_check(
        &mut self,
        mode: &crate::maintenance_contract::IntegrityCheckMode,
        table: Option<&str>,
        budget: &crate::maintenance_contract::MaintenanceBudget,
    ) -> Result<crate::maintenance_contract::IntegrityCheckResponse> {
        self.connection.integrity_check(mode, table, budget)
    }

    fn begin_maintenance_budget(
        &mut self,
        budget: &crate::maintenance_contract::MaintenanceBudget,
    ) -> Result<()> {
        self.connection.begin_maintenance_budget(budget)
    }

    fn end_maintenance_budget(&mut self) -> Result<()> {
        self.connection.end_maintenance_budget()
    }

    fn holds_write_transaction(&self) -> Option<bool> {
        self.connection.holds_write_transaction()
    }

    fn read_guard(&self) -> Option<bool> {
        self.connection.read_guard()
    }

    fn set_read_guard(&mut self, active: bool) {
        self.connection.set_read_guard(active);
    }

    fn transition(&mut self, sql: &str) -> Result<()> {
        self.connection.transition(sql)
    }

    fn has_maintenance_headroom(&self) -> bool {
        self.connection.has_maintenance_headroom()
    }

    fn tokenizer(&mut self) -> Result<Box<dyn crate::Tokenizer>> {
        self.connection.tokenizer()
    }

    fn is_autocommit(&self) -> bool {
        self.connection.is_autocommit()
    }

    fn database_key(&self) -> Option<&str> {
        self.connection.database_key()
    }
}
