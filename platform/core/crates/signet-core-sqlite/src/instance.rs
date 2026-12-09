use crate::{Sqlite, policy, storage::sqlite_error};
use serde::{Deserialize, Serialize};
use signet_core::{Changes, Connection, Params, Result, Rows};
use std::time::Instant;

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenOptions {
    pub network_filesystem: bool,
    #[serde(default)]
    pub readonly: bool,
    #[serde(default)]
    pub repair: bool,
    pub target_version: Option<u32>,
    pub now: Option<String>,
    pub lock: Option<Lock>,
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
    conn: Sqlite,
    pub epoch: u64,
    pub migration: signet_core::migrations::runner::Outcome,
    checked: bool,
}

pub fn latest_version() -> u32 {
    signet_core::migrations::registry()
        .last()
        .map_or(0, |migration| migration.version)
}

impl Instance {
    pub fn open(path: &str, options: OpenOptions) -> Result<Self> {
        let mut conn = Sqlite::open(path, options.readonly, options.lock == Some(Lock::External))?;
        policy::configure(
            &mut conn,
            options.readonly,
            options.network_filesystem,
            options.repair,
        )?;
        let start = Instant::now();
        let now = options.now.as_deref().unwrap_or("1970-01-01T00:00:00.000Z");
        let migration = if options.repair || options.readonly {
            signet_core::migrations::runner::Outcome {
                from_version: 0,
                to_version: 0,
                applied: Vec::new(),
            }
        } else {
            signet_core::migrations::runner::run(
                &mut conn,
                options.target_version,
                |_| (),
                || (now.to_owned(), start.elapsed().as_millis() as u64),
            )?
        };
        let epoch = if options.repair || options.readonly {
            0
        } else {
            signet_core::ordering::acquire_epoch(&mut conn, "native", now)?
        };
        Ok(Self {
            conn,
            epoch,
            migration,
            checked: false,
        })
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

    pub fn metadata(&mut self, sql: &str) -> Result<(bool, Vec<Option<String>>, Vec<String>)> {
        let statement = self.conn.db.prepare_cached(sql).map_err(sqlite_error)?;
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
        if readonly
            || self.epoch == 0
            || matches!(
                keyword.as_str(),
                "BEGIN" | "COMMIT" | "END" | "ROLLBACK" | "SAVEPOINT" | "RELEASE"
            )
        {
            return Ok(false);
        }
        if matches!(keyword.as_str(), "VACUUM" | "PRAGMA") {
            signet_core::ordering::check_epoch(&mut self.conn, self.epoch)?;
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
            self.conn
                .execute_batch(if result.is_ok() { "COMMIT" } else { "ROLLBACK" })?;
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

    pub fn query(
        &mut self,
        sql: &str,
        params: Params<'_>,
        readonly: bool,
        first: bool,
    ) -> Result<Rows> {
        let own = self.start(sql, readonly)?;
        let mut result = Rows::default();
        let queried = self.conn.query_each(sql, params, &mut |columns, row| {
            if result.columns.is_empty() {
                result.columns = columns.to_vec();
            }
            result.rows.push(row.to_vec());
            Ok(!first)
        });
        self.finish(own, queried.map(|()| result))
    }

    pub fn exec(&mut self, sql: &str) -> Result<()> {
        let mut offset = 0;
        while offset < sql.len() {
            let length = self.conn.statement_prefix(&sql[offset..])?;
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

fn first_keyword(mut sql: &str) -> String {
    loop {
        sql = sql.trim_start();
        if let Some(rest) = sql.strip_prefix("--") {
            sql = rest.split_once('\n').map_or("", |(_, tail)| tail);
        } else if let Some(rest) = sql.strip_prefix("/*") {
            sql = rest.split_once("*/").map_or("", |(_, tail)| tail);
        } else {
            return sql
                .chars()
                .take_while(char::is_ascii_alphabetic)
                .collect::<String>()
                .to_ascii_uppercase();
        }
    }
}
