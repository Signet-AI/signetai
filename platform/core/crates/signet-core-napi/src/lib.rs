use napi::bindgen_prelude::*;
use napi::{NapiRaw, NapiValue};
use napi_derive::napi;
use signet_core::{Params, Value};
use signet_core_sqlite::{dispatch, instance::Instance, startup_lock};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

fn error(error: signet_core::Error) -> napi::Error {
    let (code, errno, message) = match error {
        signet_core::Error::Sqlite { code, message } => (
            signet_core_sqlite::sqlite_codes::name(code).to_owned(),
            code,
            message,
        ),
        error => {
            let wire: dispatch::WireError = error.into();
            (wire.code, 0, wire.message)
        }
    };
    napi::Error::from_reason(
        serde_json::json!({ "code": code, "errno": errno, "message": message }).to_string(),
    )
}

#[cfg(unix)]
#[napi]
pub fn open_relative_descriptor(parent: i32, name: String, flags: i32, mode: u32) -> i32 {
    if parent < 0 || name.is_empty() || name == "." || name == ".." || name.contains('/') {
        return -libc::EINVAL;
    }
    let Ok(name) = std::ffi::CString::new(name) else {
        return -libc::EINVAL;
    };
    let fd = unsafe {
        libc::openat(
            parent,
            name.as_ptr(),
            flags | libc::O_CLOEXEC,
            mode as libc::c_int,
        )
    };
    if fd >= 0 {
        fd
    } else {
        -std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO)
    }
}

#[napi]
pub fn detect_schema_type(columns: Vec<String>) -> Uint8Array {
    Uint8Array::new(dispatch::encode(Ok(
        signet_core::migrations::legacy::detect_schema_type(&columns),
    )))
}

#[napi]
pub fn migration_catalog() -> Uint8Array {
    let rows: Vec<_> = signet_core::migrations::registry().map(|migration| {
        let artifacts = migration.artifacts.map(|a| serde_json::json!({
            "tables": a.tables, "indexes": a.indexes,
            "columns": a.columns.iter().map(|c| serde_json::json!({"table": c.table, "column": c.column, "optional": c.optional})).collect::<Vec<_>>(),
        }));
        serde_json::json!({"version": migration.version, "name": migration.name, "artifacts": artifacts})
    }).collect();
    Uint8Array::new(dispatch::encode(Ok(rows)))
}
#[napi]
pub fn verify_migration_snapshot(path: String, request: String) -> AsyncTask<MigrationSnapshot> {
    AsyncTask::new(MigrationSnapshot { path, request })
}

pub struct MigrationSnapshot {
    path: String,
    request: String,
}

impl Task for MigrationSnapshot {
    type Output = Vec<u8>;
    type JsValue = Uint8Array;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        use signet_core::maintenance_contract::{
            MAX_MAINTENANCE_ENVELOPE_BYTES, MigrationVerifierResult,
        };
        let result = if self.request.len() > MAX_MAINTENANCE_ENVELOPE_BYTES {
            Err(signet_core::Error::Invalid(
                "Migration verifier request exceeds byte limit".into(),
            ))
        } else {
            serde_json::from_str(&self.request)
                .map_err(|error| signet_core::Error::Invalid(error.to_string()))
                .and_then(|(verifier, budget)| {
                    signet_core_sqlite::Sqlite::verify_migration_snapshot(
                        &self.path, &verifier, &budget,
                    )
                    .map(|check| MigrationVerifierResult {
                        verifier,
                        check: Some(check),
                    })
                })
        };
        Ok(dispatch::encode(result))
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(Uint8Array::new(output))
    }
}

type Shared = Arc<Mutex<Option<Instance>>>;
fn lock(shared: &Shared) -> napi::Result<MutexGuard<'_, Option<Instance>>> {
    shared
        .lock()
        .map_err(|_| napi::Error::from_reason("Core connection is poisoned"))
}
fn live(guard: &mut Option<Instance>) -> napi::Result<&mut Instance> {
    guard
        .as_mut()
        .ok_or_else(|| napi::Error::from_reason("Database has closed"))
}

pub struct Input(Value);
impl TypeName for Input {
    fn type_name() -> &'static str {
        "SQLiteValue"
    }
    fn value_type() -> napi::ValueType {
        napi::ValueType::Unknown
    }
}
impl ValidateNapiValue for Input {}
impl FromNapiValue for Input {
    unsafe fn from_napi_value(
        env: napi::sys::napi_env,
        raw: napi::sys::napi_value,
    ) -> napi::Result<Self> {
        let unknown = unsafe { napi::JsUnknown::from_raw(env, raw)? };
        let value = match unknown.get_type()? {
            napi::ValueType::Null | napi::ValueType::Undefined => Value::Null,
            napi::ValueType::Number => {
                let value = unsafe { f64::from_napi_value(env, raw)? };
                if value.is_finite()
                    && value.fract() == 0.0
                    && value.abs() < 2_f64.powi(51)
                    && !(value == 0.0 && value.is_sign_negative())
                {
                    Value::Integer(value as i64)
                } else {
                    Value::Real(value)
                }
            }
            napi::ValueType::String => Value::Text(unsafe { String::from_napi_value(env, raw)? }),
            napi::ValueType::Boolean => {
                Value::Integer(i64::from(unsafe { bool::from_napi_value(env, raw)? }))
            }
            napi::ValueType::BigInt => {
                let value = unsafe { BigInt::from_napi_value(env, raw)? };
                let (integer, lossless) = value.get_i64();
                if !lossless {
                    return Err(napi::Error::from_reason(
                        "BigInt exceeds signed 64-bit integer range",
                    ));
                }
                Value::Integer(integer)
            }
            napi::ValueType::Object => {
                Value::Blob(unsafe { Uint8Array::from_napi_value(env, raw)? }.to_vec())
            }
            _ => return Err(napi::Error::from_reason("Invalid SQLite parameter")),
        };
        Ok(Self(value))
    }
}
fn input(values: Vec<Input>) -> Vec<Value> {
    values.into_iter().map(|input| input.0).collect()
}

#[napi(object)]
pub struct Metadata {
    pub readonly: bool,
    pub parameters: Vec<Option<String>>,
    pub columns: Vec<String>,
}

#[napi(object)]
pub struct RunResult {
    pub changes: f64,
    pub last_insert_rowid: Either<f64, BigInt>,
}

#[napi]
pub struct NativeHandle {
    shared: Shared,
}

#[napi]
impl NativeHandle {
    #[napi(constructor)]
    pub fn new(request: Uint8Array) -> napi::Result<Self> {
        Ok(Self {
            shared: Arc::new(Mutex::new(Some(dispatch::open(&request).map_err(error)?))),
        })
    }

    #[napi(getter)]
    pub fn epoch(&self) -> napi::Result<f64> {
        Ok(live(&mut *lock(&self.shared)?)?.epoch as f64)
    }

    #[napi]
    pub fn call(&self, request: Uint8Array) -> napi::Result<Uint8Array> {
        Ok(Uint8Array::new(dispatch::call(
            live(&mut *lock(&self.shared)?)?,
            &request,
        )))
    }

    #[napi]
    pub fn legacy_schema(&self, operation: String, now: String) -> napi::Result<Uint8Array> {
        Ok(Uint8Array::new(
            live(&mut *lock(&self.shared)?)?
                .legacy_schema(&operation, &now)
                .map_err(error)?,
        ))
    }

    #[napi]
    pub fn pending_migrations(&self) -> napi::Result<bool> {
        live(&mut *lock(&self.shared)?)?
            .pending_migrations()
            .map_err(error)
    }

    #[napi]
    pub fn migrate_connection(
        &self,
        env: Env,
        now: String,
        target: Option<u32>,
        progress: Option<napi::JsFunction>,
    ) -> napi::Result<Uint8Array> {
        let mut callback_error = None;
        let result =
            live(&mut *lock(&self.shared)?)?.migrate_connection(target, &now, &mut |event| {
                if let Some(callback) = &progress {
                    let argument = (|| -> napi::Result<napi::JsObject> {
                        let mut value = env.create_object()?;
                        value.set_named_property("version", event.version)?;
                        value.set_named_property("name", event.name)?;
                        value.set_named_property("maxQueryRows", event.max_query_rows as f64)?;
                        value.set_named_property(
                            "completedOperations",
                            event.completed_operations as u32,
                        )?;
                        value.set_named_property(
                            "phase",
                            match event.phase {
                                signet_core::migrations::runner::Phase::Running => "running",
                                signet_core::migrations::runner::Phase::Complete => "complete",
                            },
                        )?;
                        Ok(value)
                    })();
                    let called = argument.and_then(|value| callback.call(None, &[value]));
                    if let Err(error) = called {
                        callback_error = Some(error);
                    }
                }
            });
        if let Some(error) = callback_error {
            return Err(error);
        }
        Ok(Uint8Array::new(dispatch::encode(result)))
    }

    #[napi]
    pub fn core(&self, request: Uint8Array) -> napi::Result<Uint8Array> {
        let mut guard = lock(&self.shared)?;
        Ok(Uint8Array::new(dispatch::core(live(&mut guard)?, &request)))
    }

    #[napi]
    pub fn prepare(&self, sql: String) -> napi::Result<NativeStatement> {
        let mut guard = lock(&self.shared)?;
        let instance = live(&mut guard)?;
        let id = instance.retain(&sql).map_err(error)?;
        let (readonly, parameters, columns) = instance.retained_metadata(id).map_err(error)?;
        let names = columns
            .iter()
            .map(|name| {
                std::ffi::CString::new(name.as_str())
                    .map_err(|error| napi::Error::from_reason(error.to_string()))
            })
            .collect::<napi::Result<Vec<_>>>()?;
        Ok(NativeStatement {
            names,
            id,
            shared: self.shared.clone(),
            sql,
            readonly,
            parameters,
            columns,
            finalized: false,
        })
    }

    #[napi]
    pub fn pragma(&self, env: Env, pragma: String, safe: bool) -> napi::Result<Array> {
        signet_core_sqlite::instance::validate_pragma(&pragma).map_err(error)?;
        self.prepare(format!("PRAGMA {pragma}"))?
            .rows(env, Vec::new(), safe, false, false)
    }

    #[napi]
    pub fn exec(&self, sql: String) -> napi::Result<()> {
        live(&mut *lock(&self.shared)?)?.exec(&sql).map_err(error)
    }

    #[napi]
    pub fn retire_writes(&self) -> napi::Result<()> {
        if let Some(instance) = lock(&self.shared)?.as_mut() {
            instance.retire_writes().map_err(error)?;
        }
        Ok(())
    }

    #[napi]
    pub fn begin(&self, mode: String) -> napi::Result<u32> {
        live(&mut *lock(&self.shared)?)?.begin(&mode).map_err(error)
    }
    #[napi]
    pub fn end(&self, nested: bool, commit: bool) -> napi::Result<()> {
        live(&mut *lock(&self.shared)?)?
            .end(nested, commit)
            .map_err(error)
    }

    #[napi(getter)]
    pub fn in_transaction(&self) -> napi::Result<bool> {
        Ok(!live(&mut *lock(&self.shared)?)?.is_autocommit())
    }

    #[napi]
    pub fn close(&self) -> napi::Result<()> {
        lock(&self.shared)?.take();
        Ok(())
    }
}

#[napi]
pub struct NativeStatement {
    names: Vec<std::ffi::CString>,
    id: u64,
    shared: Shared,
    sql: String,
    readonly: bool,
    parameters: Vec<Option<String>>,
    columns: Vec<String>,
    finalized: bool,
}

#[napi]
impl NativeStatement {
    #[napi]
    pub fn metadata(&self) -> Metadata {
        Metadata {
            readonly: self.readonly,
            parameters: self.parameters.clone(),
            columns: self.columns.clone(),
        }
    }

    fn check(&self) -> napi::Result<()> {
        if self.finalized {
            Err(napi::Error::from_reason("Statement has finalized"))
        } else {
            Ok(())
        }
    }

    #[napi]
    pub fn run(&self, params: Vec<Input>, safe: bool) -> napi::Result<RunResult> {
        self.check()?;
        let values = input(params);
        let result = live(&mut *lock(&self.shared)?)?
            .retained_execute(
                self.id,
                &self.sql,
                Params::Positional(&values),
                self.readonly,
            )
            .map_err(error)?;
        Ok(RunResult {
            changes: result.changes as f64,
            last_insert_rowid: if safe {
                Either::B(BigInt::from(result.last_insert_rowid))
            } else {
                Either::A(result.last_insert_rowid as f64)
            },
        })
    }

    #[napi]
    pub fn rows(
        &self,
        env: Env,
        params: Vec<Input>,
        safe: bool,
        first: bool,
        arrays: bool,
    ) -> napi::Result<Array> {
        self.check()?;
        let values = input(params);
        let mut result = env.create_array(0)?;
        let mut conversion = Ok(());
        live(&mut *lock(&self.shared)?)?
            .retained_each(
                self.id,
                &self.sql,
                Params::Positional(&values),
                self.readonly,
                |row| {
                    let value = make_row(&env, row, &self.names, safe, arrays)
                        .and_then(|row| result.insert(row));
                    if let Err(error) = value {
                        conversion = Err(error);
                        return Ok(false);
                    }
                    Ok(!first)
                },
            )
            .map_err(error)?;
        conversion?;
        Ok(result)
    }

    #[napi]
    pub fn get(
        &self,
        env: Env,
        params: Vec<Input>,
        safe: bool,
    ) -> napi::Result<Either<Object, Null>> {
        self.check()?;
        let values = input(params);
        let mut result = None;
        let mut conversion = Ok(());
        live(&mut *lock(&self.shared)?)?
            .retained_each(
                self.id,
                &self.sql,
                Params::Positional(&values),
                self.readonly,
                |row| {
                    match make_object(&env, row, &self.names, safe) {
                        Ok(row) => result = Some(row),
                        Err(error) => conversion = Err(error),
                    }
                    Ok(false)
                },
            )
            .map_err(error)?;
        conversion?;
        Ok(result.map_or(Either::B(Null), Either::A))
    }

    #[napi]
    pub fn cursor(&self, params: Vec<Input>, safe: bool) -> napi::Result<NativeCursor> {
        self.check()?;
        let values = input(params);
        let id = live(&mut *lock(&self.shared)?)?
            .cursor(&self.sql, Params::Positional(&values))
            .map_err(error)?;
        Ok(NativeCursor {
            shared: self.shared.clone(),
            id,
            names: self.names.clone(),
            safe,
            closed: false,
        })
    }

    #[napi]
    pub fn finalize(&mut self) {
        if let Ok(mut guard) = lock(&self.shared)
            && let Some(instance) = guard.as_mut()
        {
            instance.finalize(self.id);
        }
        self.finalized = true;
    }
}

impl Drop for NativeStatement {
    fn drop(&mut self) {
        self.finalize();
    }
}

struct CellValue<'a>(signet_core_sqlite::storage::Cell<'a>, bool);
impl ToNapiValue for CellValue<'_> {
    unsafe fn to_napi_value(
        env: napi::sys::napi_env,
        value: Self,
    ) -> napi::Result<napi::sys::napi_value> {
        use signet_core_sqlite::storage::Cell;
        unsafe {
            match value.0 {
                Cell::Null => Null::to_napi_value(env, Null),
                Cell::Integer(integer) if value.1 => {
                    BigInt::to_napi_value(env, BigInt::from(integer))
                }
                Cell::Integer(integer) => f64::to_napi_value(env, integer as f64),
                Cell::Real(number) => f64::to_napi_value(env, number),
                Cell::Text(text) => <&str>::to_napi_value(env, text.as_ref()),
                Cell::Blob(bytes) => {
                    Uint8Array::to_napi_value(env, Uint8Array::new(bytes.to_vec()))
                }
            }
        }
    }
}

fn make_object(
    env: &Env,
    row: signet_core_sqlite::storage::RowView<'_>,
    columns: &[std::ffi::CString],
    safe: bool,
) -> napi::Result<Object> {
    let object = env.create_object()?;
    let descriptors = columns
        .iter()
        .enumerate()
        .map(|(i, name)| {
            Ok(napi::sys::napi_property_descriptor {
                utf8name: name.as_ptr(),
                name: std::ptr::null_mut(),
                method: None,
                getter: None,
                setter: None,
                value: unsafe {
                    CellValue::to_napi_value(
                        env.raw(),
                        CellValue(row.get(i).map_err(error)?, safe),
                    )?
                },
                attributes: 7,
                data: std::ptr::null_mut(),
            })
        })
        .collect::<napi::Result<Vec<_>>>()?;
    let status = unsafe {
        napi::sys::napi_define_properties(
            env.raw(),
            object.raw(),
            descriptors.len(),
            descriptors.as_ptr(),
        )
    };
    if status != napi::sys::Status::napi_ok {
        return Err(napi::Error::new(
            napi::Status::from(status),
            "Failed to define SQLite row",
        ));
    }
    Ok(object)
}
fn make_row(
    env: &Env,
    row: signet_core_sqlite::storage::RowView<'_>,
    columns: &[std::ffi::CString],
    safe: bool,
    arrays: bool,
) -> napi::Result<Either<Object, Array>> {
    if !arrays {
        return make_object(env, row, columns, safe).map(Either::A);
    }
    let mut array = env.create_array(row.column_count() as u32)?;
    for i in 0..row.column_count() {
        array.set(i as u32, CellValue(row.get(i).map_err(error)?, safe))?;
    }
    Ok(Either::B(array))
}

#[napi]
pub fn owner_orphaned() -> bool {
    signet_core_sqlite::storage::owner_orphaned()
}

#[napi]
pub fn latest_schema_version() -> u32 {
    signet_core_sqlite::instance::latest_version()
}
#[napi]
pub struct NativeCursor {
    shared: Shared,
    id: u64,
    names: Vec<std::ffi::CString>,
    safe: bool,
    closed: bool,
}
#[napi]
impl NativeCursor {
    #[napi]
    pub fn next(&mut self, env: Env) -> napi::Result<Either<Object, Null>> {
        if self.closed {
            return Ok(Either::B(Null));
        }
        let mut result = Ok(Either::B(Null));
        live(&mut *lock(&self.shared)?)?
            .cursor_next(self.id, |row| {
                if let Some(row) = row {
                    result = make_object(&env, row, &self.names, self.safe).map(Either::A);
                }
                Ok(())
            })
            .map_err(error)?;
        if matches!(&result, Ok(Either::B(_))) {
            self.close();
        }
        result
    }
    #[napi]
    pub fn close(&mut self) {
        if !self.closed {
            if let Ok(mut guard) = lock(&self.shared)
                && let Some(instance) = guard.as_mut()
            {
                instance.cursor_close(self.id);
            }
            self.closed = true;
        }
    }
}
impl Drop for NativeCursor {
    fn drop(&mut self) {
        self.close();
    }
}
#[napi]
pub fn pure(request: Uint8Array) -> Uint8Array {
    Uint8Array::new(dispatch::pure(&request))
}

#[napi]
pub fn migrate(request: Uint8Array) -> Uint8Array {
    Uint8Array::new(dispatch::migrate(&request))
}

#[napi]
pub struct NativeStartupLock(Option<startup_lock::StartupLock>);

#[napi]
impl NativeStartupLock {
    #[napi]
    pub fn release(&mut self) {
        self.0 = None;
    }
}

#[napi]
pub fn acquire_startup_lock(
    directories: Vec<String>,
    create: Option<String>,
) -> napi::Result<Option<NativeStartupLock>> {
    let directories: Vec<_> = directories.into_iter().map(PathBuf::from).collect();
    startup_lock::acquire(&directories, create.as_deref().map(Path::new))
        .map(|lock| lock.map(|lock| NativeStartupLock(Some(lock))))
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}
