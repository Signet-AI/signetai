use crate::{Sqlite, policy, storage::sqlite_error};
use serde::{Deserialize, Serialize};
use signet_core::{Changes, Connection, Params, Result};
use std::time::Instant;

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenOptions {
    pub network_filesystem: bool,
    #[serde(default)]
    pub readonly: bool,
    #[serde(default)]
    pub repair: bool,
    #[serde(default)]
    pub defer_migrations: bool,
    pub target_version: Option<u32>,
    pub now: String,
    pub create: Option<bool>,
    pub lock: Option<Lock>,
    #[serde(default)]
    pub maintenance: bool,
}

#[derive(Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Lock {
    File,
    External,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub schema_version: u32,
    pub latest_version: u32,
    pub epoch: u64,
    pub sqlite_version: &'static str,
}

pub struct Instance {
    conn: signet_core::compartment_cache::CompartmentConnection<Sqlite>,
    pub epoch: u64,
    checked: bool,
    maintenance_allowed: bool,
    network_filesystem: bool,
    readonly: bool,
}

pub fn latest_version() -> u32 {
    signet_core::migrations::registry()
        .last()
        .map_or(0, |migration| migration.version)
}

impl Instance {
    pub fn open(path: &str, options: OpenOptions) -> Result<Self> {
        if options.defer_migrations && options.lock == Some(Lock::External) {
            return Err(signet_core::Error::Invalid(
                "Deferred migration opens require the workspace file lock".into(),
            ));
        }
        let (mut conn, _, now) = prepare(path, &options)?;
        if !options.repair && !options.readonly && !options.defer_migrations {
            policy::install_authority_epoch(&mut conn)?;
        }
        let epoch = if options.repair || options.readonly || options.defer_migrations {
            0
        } else {
            signet_core::ordering::acquire_epoch(&mut conn, "native", &now)?
        };
        Ok(Self {
            conn: signet_core::compartment_cache::CompartmentConnection::new(conn),
            epoch,
            checked: false,
            maintenance_allowed: options.lock != Some(Lock::External) || options.maintenance,
            network_filesystem: options.network_filesystem,
            readonly: options.readonly,
        })
    }

    pub fn core(&mut self, op: &str, payload: rmpv::Value) -> Result<rmpv::Value> {
        let own = if crate::helpers::mutates(op) {
            self.start("CORE", false)?
        } else {
            false
        };
        let result = crate::helpers::call(Some(&mut self.conn), op, &payload);
        self.finish(own, result)
    }

    pub fn status(&mut self) -> Result<Status> {
        let rows = self.conn.query("PRAGMA user_version", Params::None)?;
        let schema_version = rows
            .first("user_version")
            .and_then(signet_core::Value::as_i64)
            .unwrap_or(0) as u32;
        Ok(Status {
            schema_version,
            latest_version: latest_version(),
            epoch: self.epoch,
            sqlite_version: Sqlite::sqlite_version(),
        })
    }

    pub fn legacy_schema(&mut self, operation: &str, now: &str) -> Result<Vec<u8>> {
        use signet_core::migrations::legacy;
        if operation == "detect" {
            return Ok(crate::dispatch::encode(Ok(legacy::detect_schema(
                &mut self.conn,
            ))));
        }
        if self.epoch != 0 {
            return Err(signet_core::Error::Invalid(
                "Schema migration requires a staged or repair-open connection".into(),
            ));
        }
        match operation {
            "ensure" => Ok(crate::dispatch::encode(Ok(legacy::ensure_unified_schema(
                &mut self.conn,
                now,
            )))),
            "initialize" => {
                let start = Instant::now();
                let result =
                    legacy::initialize_database_schema(&mut self.conn, None, &mut |_| (), &|| {
                        signet_core::migrations::runner::Instant {
                            timestamp: now.to_owned(),
                            monotonic_ms: start.elapsed().as_millis() as i64,
                        }
                    });
                Ok(crate::dispatch::encode(result))
            }
            _ => Err(signet_core::Error::Invalid(
                "Unknown legacy schema operation".into(),
            )),
        }
    }

    pub fn pending_migrations(&mut self) -> Result<bool> {
        signet_core::migrations::runner::has_pending(&mut self.conn)
    }

    pub fn migrate_connection(
        &mut self,
        target: Option<u32>,
        now: &str,
        progress: &mut dyn FnMut(signet_core::migrations::runner::Progress),
    ) -> Result<signet_core::migrations::runner::Outcome> {
        if self.readonly {
            return Err(signet_core::Error::Sqlite {
                code: 8,
                message: "attempt to write a readonly database".into(),
            });
        }
        if self.epoch == 0 && target.is_none() {
            policy::configure(&mut self.conn, false, self.network_filesystem, false)?;
        }
        if self.epoch != 0 {
            signet_core::ordering::check_epoch(&mut self.conn, self.epoch)?;
        }
        let start = Instant::now();
        let outcome =
            signet_core::migrations::runner::run(&mut self.conn, target, progress, &|| {
                signet_core::migrations::runner::Instant {
                    timestamp: now.to_owned(),
                    monotonic_ms: start.elapsed().as_millis() as i64,
                }
            })?;
        if target.is_none() && self.epoch == 0 {
            policy::install_authority_epoch(&mut self.conn)?;
            self.epoch = signet_core::ordering::acquire_epoch(&mut self.conn, "native", now)?;
        }
        Ok(outcome)
    }

    pub fn cursor(&mut self, sql: &str, params: Params<'_>) -> Result<u32> {
        self.conn.inner_mut().cursor(sql, params)
    }
    pub fn cursor_next<R>(
        &mut self,
        id: u32,
        visit: impl FnOnce(Option<crate::storage::RowView<'_>>) -> Result<R>,
    ) -> Result<R> {
        self.conn.inner_mut().cursor_next(id, visit)
    }
    pub fn cursor_close(&mut self, id: u32) {
        self.conn.inner_mut().cursor_close(id);
    }

    pub fn retain(&mut self, sql: &str) -> Result<u32> {
        self.conn.inner_mut().retain(sql)
    }
    pub fn retained_metadata(&self, id: u32) -> Result<(bool, Vec<Option<String>>, Vec<String>)> {
        self.conn.inner().retained_metadata(id)
    }
    pub fn finalize(&mut self, id: u32) {
        self.conn.inner_mut().finalize(id);
    }

    pub fn retained_execute(
        &mut self,
        id: u32,
        sql: &str,
        params: Params<'_>,
        readonly: bool,
    ) -> Result<Changes> {
        let own = self.start(sql, readonly)?;
        let result = self.conn.inner_mut().retained_execute(id, params);
        self.finish(own, result)
    }

    pub fn retained_each(
        &mut self,
        id: u32,
        sql: &str,
        params: Params<'_>,
        readonly: bool,
        visit: impl FnMut(crate::storage::RowView<'_>) -> Result<bool>,
    ) -> Result<()> {
        let own = self.start(sql, readonly)?;
        let result = self.conn.inner_mut().retained_each(id, params, visit);
        self.finish(own, result)
    }

    pub fn begin(&mut self, mode: &str) -> Result<u32> {
        if !matches!(mode, "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE") {
            return Err(signet_core::Error::Invalid(
                "Invalid transaction mode".into(),
            ));
        }
        if self.conn.is_autocommit() {
            self.conn.execute_batch(&format!("BEGIN {mode}"))?;
            self.checked = false;
            Ok(0)
        } else {
            self.conn
                .execute_batch("SAVEPOINT signet_nested_transaction")?;
            Ok(1)
        }
    }
    pub fn end(&mut self, nested: bool, commit: bool) -> Result<()> {
        self.conn.execute_batch(match (nested, commit) {
            (true, true) => "RELEASE signet_nested_transaction",
            (true, false) => {
                "ROLLBACK TO signet_nested_transaction; RELEASE signet_nested_transaction"
            }
            (false, true) => "COMMIT",
            (false, false) => "ROLLBACK",
        })?;
        if self.conn.is_autocommit() {
            self.checked = false;
        }
        Ok(())
    }

    pub fn metadata(&mut self, sql: &str) -> Result<(bool, Vec<Option<String>>, Vec<String>)> {
        let statement = self
            .conn
            .inner_mut()
            .db
            .prepare_cached(sql)
            .map_err(sqlite_error)?;
        Ok((
            statement.readonly(),
            (1..=statement.parameter_count())
                .map(|i| statement.parameter_name(i).map(str::to_owned))
                .collect(),
            statement.column_names().map(str::to_owned).collect(),
        ))
    }

    fn start(&mut self, sql: &str, readonly: bool) -> Result<bool> {
        if self.conn.is_autocommit() {
            self.checked = false;
        }
        let keyword = first_keyword(sql);
        if keyword == "VACUUM" || (keyword == "PRAGMA" && nontransactional_pragma(sql)) {
            if !self.maintenance_allowed {
                return Err(signet_core::Error::Invalid(
                    "Maintenance requires the file lock or explicit maintenance authorization"
                        .into(),
                ));
            }
            if self.epoch != 0 {
                signet_core::ordering::check_epoch(&mut self.conn, self.epoch)?;
            }
            return Ok(false);
        }
        if readonly || self.epoch == 0 || self.checked {
            return Ok(false);
        }
        if matches!(
            keyword.as_str(),
            "BEGIN" | "COMMIT" | "END" | "ROLLBACK" | "SAVEPOINT" | "RELEASE"
        ) {
            return Ok(false);
        }
        let own = self.conn.is_autocommit();
        if own {
            self.conn.execute_batch("BEGIN IMMEDIATE")?;
        }
        if !self.checked {
            if let Err(error) = signet_core::ordering::check_epoch(&mut self.conn, self.epoch) {
                if own {
                    self.conn.execute_batch("ROLLBACK")?;
                }
                return Err(error);
            }
            self.checked = true;
        }
        Ok(own)
    }

    fn finish<T>(&mut self, own: bool, result: Result<T>) -> Result<T> {
        if own {
            if result.is_ok() {
                if let Err(error) = self.conn.execute_batch("COMMIT") {
                    if !self.conn.is_autocommit() {
                        self.conn.execute_batch("ROLLBACK")?;
                    }
                    self.checked = false;
                    return Err(error);
                }
            } else {
                self.conn.execute_batch("ROLLBACK")?;
            }
        }
        if self.conn.is_autocommit() {
            self.checked = false;
        }
        result
    }

    pub fn execute(&mut self, sql: &str, params: Params<'_>, readonly: bool) -> Result<Changes> {
        let own = self.start(sql, readonly)?;
        let result = self.conn.execute(sql, params);
        self.finish(own, result)
    }

    pub fn exec(&mut self, sql: &str) -> Result<()> {
        let mut offset = 0;
        while offset < sql.len() {
            let length = self.conn.inner_mut().statement_prefix(&sql[offset..])?;
            if length == 0 {
                break;
            }
            let statement = &sql[offset..offset + length];
            let (readonly, _, _) = self.metadata(statement)?;
            self.execute(statement, Params::None, readonly)?;
            offset += length;
        }
        Ok(())
    }

    pub fn is_autocommit(&self) -> bool {
        self.conn.is_autocommit()
    }
}

fn first_keyword(sql: &str) -> String {
    sql_head(sql)
        .chars()
        .take_while(char::is_ascii_alphabetic)
        .collect::<String>()
        .to_ascii_uppercase()
}

fn prepare(
    path: &str,
    options: &OpenOptions,
) -> Result<(Sqlite, signet_core::migrations::runner::Outcome, String)> {
    let mut conn = Sqlite::open(
        path,
        options.readonly,
        options.lock == Some(Lock::External),
        options.create.unwrap_or(true),
    )?;
    signet_core::migrations::configure_evidence_purge_connection(&mut conn)?;
    policy::configure(
        &mut conn,
        options.readonly,
        options.network_filesystem,
        options.repair,
    )?;
    let start = Instant::now();
    let now = options.now.as_str();
    time::OffsetDateTime::parse(now, &time::format_description::well_known::Rfc3339)
        .map_err(|error| signet_core::Error::Invalid(error.to_string()))?;
    let migration = if options.repair || options.readonly || options.defer_migrations {
        signet_core::migrations::runner::Outcome {
            from_version: 0,
            to_version: 0,
            applied: Vec::new(),
            repaired_versions: Vec::new(),
        }
    } else {
        signet_core::migrations::runner::run(
            &mut conn,
            options.target_version,
            &mut |_| (),
            &|| signet_core::migrations::runner::Instant {
                timestamp: now.to_owned(),
                monotonic_ms: start.elapsed().as_millis() as i64,
            },
        )?
    };
    Ok((conn, migration, now.to_owned()))
}

pub fn migrate(
    path: &str,
    options: OpenOptions,
) -> Result<signet_core::migrations::runner::Outcome> {
    let (conn, outcome, _) = prepare(path, &options)?;
    drop(conn);
    Ok(outcome)
}
fn nontransactional_pragma(sql: &str) -> bool {
    let remaining = sql_head(sql).get(6..).unwrap_or("");
    fn word(sql: &str) -> (&str, &str) {
        let sql = sql_head(sql);
        if let Some(quote) = sql
            .chars()
            .next()
            .filter(|c| matches!(c, '\'' | '"' | '`' | '['))
        {
            let close = if quote == '[' { ']' } else { quote };
            if let Some(end) = sql[1..].find(close) {
                return (&sql[1..end + 1], &sql[end + 2..]);
            }
        }
        let length = sql
            .bytes()
            .take_while(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
            .count();
        (&sql[..length], &sql[length..])
    }
    let (name, remaining) = word(remaining);
    let name = if let Some(remaining) = sql_head(remaining).strip_prefix('.') {
        word(remaining).0
    } else {
        name
    };
    name.eq_ignore_ascii_case("journal_mode") || name.eq_ignore_ascii_case("wal_checkpoint")
}

fn sql_head(mut sql: &str) -> &str {
    loop {
        sql = sql.trim_start();
        if let Some(rest) = sql.strip_prefix("--") {
            sql = rest.split_once('\n').map_or("", |(_, tail)| tail);
        } else if let Some(rest) = sql.strip_prefix("/*") {
            sql = rest.split_once("*/").map_or("", |(_, tail)| tail);
        } else {
            return sql;
        }
    }
}
