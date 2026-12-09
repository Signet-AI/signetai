use rusqlite::types::{ToSqlOutput, ValueRef};
use rusqlite::{OpenFlags, Statement, ToSql};
use signet_core::storage::RowVisitor;
use signet_core::{Changes, Connection, Error, Params, Result, Rows, Value};
use std::fs::{File, OpenOptions};
use std::path::Path;
use std::sync::OnceLock;

pub fn sqlite_error(error: rusqlite::Error) -> Error {
    let code = error.sqlite_error().map_or(1, |error| error.extended_code);
    let message = match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message,
        error => error.to_string(),
    };
    Error::Sqlite { code, message }
}

struct Parameter<'a>(&'a Value);

impl ToSql for Parameter<'_> {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(ToSqlOutput::Borrowed(match self.0 {
            Value::Null => ValueRef::Null,
            Value::Integer(value) => ValueRef::Integer(*value),
            Value::Real(value) => ValueRef::Real(*value),
            Value::Text(value) => ValueRef::Text(value.as_bytes()),
            Value::Blob(value) => ValueRef::Blob(value),
        }))
    }
}

pub fn bind(statement: &mut Statement<'_>, params: Params<'_>) -> Result<()> {
    statement.clear_bindings();
    match params {
        Params::None => (),
        Params::Positional(values) => {
            if values.len() > statement.parameter_count() {
                return Err(Error::Invalid(
                    "Too many parameter values were provided".into(),
                ));
            }
            for (i, value) in values.iter().enumerate() {
                statement
                    .raw_bind_parameter(i + 1, Parameter(value))
                    .map_err(sqlite_error)?;
            }
        }
        Params::Named(values) => {
            for (name, value) in values {
                let index = statement
                    .parameter_index(name)
                    .map_err(sqlite_error)?
                    .ok_or_else(|| Error::Invalid(format!("Unknown named parameter {name}")))?;
                statement
                    .raw_bind_parameter(index, Parameter(value))
                    .map_err(sqlite_error)?;
            }
        }
    }
    Ok(())
}

pub fn value(value: ValueRef<'_>) -> Result<Value> {
    Ok(match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(value) => Value::Integer(value),
        ValueRef::Real(value) => Value::Real(value),
        ValueRef::Text(value) => Value::Text(String::from_utf8_lossy(value).into_owned()),
        ValueRef::Blob(value) => Value::Blob(value.to_vec()),
    })
}

pub struct Sqlite {
    pub(crate) db: rusqlite::Connection,
    _lock: Option<File>,
}

impl Sqlite {
    pub fn open(path: &str, readonly: bool, external_lock: bool) -> Result<Self> {
        static VEC: OnceLock<i32> = OnceLock::new();
        let rc = *VEC.get_or_init(|| unsafe {
            rusqlite::ffi::sqlite3_auto_extension(Some(std::mem::transmute::<
                unsafe extern "C" fn(),
                unsafe extern "C" fn(
                    *mut rusqlite::ffi::sqlite3,
                    *mut *mut std::ffi::c_char,
                    *const rusqlite::ffi::sqlite3_api_routines,
                ) -> i32,
            >(sqlite_vec::sqlite3_vec_init)))
        });
        if rc != 0 {
            return Err(Error::Sqlite {
                code: rc,
                message: "sqlite-vec registration failed".into(),
            });
        }
        let lock = if external_lock || path == ":memory:" {
            None
        } else {
            let mut lock_path = Path::new(path).as_os_str().to_os_string();
            lock_path.push(".core.lock");
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(lock_path)
                .map_err(|error| Error::Invalid(format!("WORKSPACE_LOCK: {error}")))?;
            file.try_lock()
                .map_err(|error| Error::Invalid(format!("WORKSPACE_LOCK: {error}")))?;
            Some(file)
        };
        let flags = if readonly {
            OpenFlags::SQLITE_OPEN_READ_ONLY
        } else {
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE
        } | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let db = rusqlite::Connection::open_with_flags(path, flags).map_err(sqlite_error)?;
        db.set_prepared_statement_cache_capacity(256);
        Ok(Self { db, _lock: lock })
    }

    pub fn statement_prefix(&mut self, sql: &str) -> Result<usize> {
        let source =
            std::ffi::CString::new(sql).map_err(|error| Error::Invalid(error.to_string()))?;
        let mut statement = std::ptr::null_mut();
        let mut tail = std::ptr::null();
        let code = unsafe {
            rusqlite::ffi::sqlite3_prepare_v3(
                self.db.handle(),
                source.as_ptr(),
                -1,
                0,
                &mut statement,
                &mut tail,
            )
        };
        let length = if tail.is_null() {
            0
        } else {
            (unsafe { tail.offset_from(source.as_ptr()) }) as usize
        };
        if !statement.is_null() {
            unsafe { rusqlite::ffi::sqlite3_finalize(statement) };
        }
        if code != rusqlite::ffi::SQLITE_OK {
            return Err(sqlite_error(unsafe {
                rusqlite::Error::SqliteFailure(
                    rusqlite::ffi::Error::new(code),
                    Some(
                        std::ffi::CStr::from_ptr(rusqlite::ffi::sqlite3_errmsg(self.db.handle()))
                            .to_string_lossy()
                            .into_owned(),
                    ),
                )
            }));
        }
        Ok(if statement.is_null() { 0 } else { length })
    }

    pub fn sqlite_version() -> &'static str {
        rusqlite::version()
    }
}

impl Connection for Sqlite {
    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        self.db.execute_batch(sql).map_err(sqlite_error)
    }

    fn execute(&mut self, sql: &str, params: Params<'_>) -> Result<Changes> {
        let mut statement = self.db.prepare_cached(sql).map_err(sqlite_error)?;
        bind(&mut statement, params)?;
        let before = self.db.total_changes();
        let mut rows = statement.raw_query();
        while rows.next().map_err(sqlite_error)?.is_some() {}
        Ok(Changes {
            changes: if self.db.total_changes() == before { 0 } else { self.db.changes() },
            last_insert_rowid: self.db.last_insert_rowid(),
        })
    }

    fn query(&mut self, sql: &str, params: Params<'_>) -> Result<Rows> {
        let mut result = Rows::default();
        self.query_each(sql, params, &mut |columns, row| {
            if result.columns.is_empty() {
                result.columns = columns.to_vec();
            }
            result.rows.push(row.to_vec());
            Ok(true)
        })?;
        if result.columns.is_empty() {
            result.columns = self
                .db
                .prepare_cached(sql)
                .map_err(sqlite_error)?
                .column_names()
                .map(str::to_owned)
                .collect();
        }
        Ok(result)
    }

    fn query_each(
        &mut self,
        sql: &str,
        params: Params<'_>,
        visit: &mut RowVisitor<'_>,
    ) -> Result<()> {
        let mut statement = self.db.prepare_cached(sql).map_err(sqlite_error)?;
        bind(&mut statement, params)?;
        let columns: Vec<String> = statement.column_names().map(str::to_owned).collect();
        let mut rows = statement.raw_query();
        while let Some(row) = rows.next().map_err(sqlite_error)? {
            let values = (0..columns.len())
                .map(|i| value(row.get_ref(i).map_err(sqlite_error)?))
                .collect::<Result<Vec<_>>>()?;
            if !visit(&columns, &values)? {
                break;
            }
        }
        Ok(())
    }

    fn is_autocommit(&self) -> bool {
        self.db.is_autocommit()
    }
}
