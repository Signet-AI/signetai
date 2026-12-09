use napi::bindgen_prelude::*;
use napi_derive::napi;
use signet_core::{Params, Rows, Value};
use signet_core_sqlite::{dispatch, instance::Instance};
use std::sync::{Arc, Mutex, MutexGuard};

fn error(error: signet_core::Error) -> napi::Error {
    let (code, errno, message) = match error {
        signet_core::Error::Sqlite { code, message } => {
            (sqlite_code(code).to_owned(), code, message)
        }
        error => {
            let wire: dispatch::WireError = error.into();
            (wire.code, 0, wire.message)
        }
    };
    napi::Error::from_reason(
        serde_json::json!({ "code": code, "errno": errno, "message": message }).to_string(),
    )
}

fn sqlite_code(code: i32) -> &'static str {
    match code {
        5 => "SQLITE_BUSY",
        517 => "SQLITE_BUSY_SNAPSHOT",
        6 => "SQLITE_LOCKED",
        8 => "SQLITE_READONLY",
        11 => "SQLITE_CORRUPT",
        14 => "SQLITE_CANTOPEN",
        19 => "SQLITE_CONSTRAINT",
        26 => "SQLITE_NOTADB",
        1555 => "SQLITE_CONSTRAINT_PRIMARYKEY",
        2067 => "SQLITE_CONSTRAINT_UNIQUE",
        1299 => "SQLITE_CONSTRAINT_NOTNULL",
        787 => "SQLITE_CONSTRAINT_FOREIGNKEY",
        275 => "SQLITE_CONSTRAINT_CHECK",
        1811 => "SQLITE_CONSTRAINT_TRIGGER",
        _ => "SQLITE_ERROR",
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

type Input = Either6<Null, f64, String, Uint8Array, BigInt, bool>;
fn input(values: Vec<Input>) -> napi::Result<Vec<Value>> {
    values
        .into_iter()
        .map(|value| {
            Ok(match value {
                Either6::A(_) => Value::Null,
                Either6::B(value) if value.is_finite() && value.fract() == 0.0 && value >= i64::MIN as f64 && value < -(i64::MIN as f64) => Value::Integer(value as i64),
        Either6::B(value) => Value::Real(value),
                Either6::C(value) => Value::Text(value),
                Either6::D(value) => Value::Blob(value.to_vec()),
                Either6::E(value) => {
                    let (integer, lossless) = value.get_i64();
                    if !lossless {
                        return Err(napi::Error::from_reason(
                            "BigInt exceeds signed 64-bit integer range",
                        ));
                    }
                    Value::Integer(integer)
                }
                Either6::F(value) => Value::Integer(i64::from(value)),
            })
        })
        .collect()
}

type Output = Either5<Null, f64, String, Uint8Array, BigInt>;
fn output(value: Value, safe: bool) -> Output {
    match value {
        Value::Null => Either5::A(Null),
        Value::Integer(value) if safe => Either5::E(BigInt::from(value)),
        Value::Integer(value) => Either5::B(value as f64),
        Value::Real(value) => Either5::B(value),
        Value::Text(value) => Either5::C(value),
        Value::Blob(value) => Either5::D(Uint8Array::new(value)),
    }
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
    pub fn migration(&self) -> napi::Result<Uint8Array> {
        Ok(Uint8Array::new(dispatch::encode(Ok(&live(&mut *lock(
            &self.shared,
        )?)?
        .migration))))
    }

    #[napi]
    pub fn prepare(&self, sql: String) -> napi::Result<NativeStatement> {
        let (readonly, parameters, columns) = live(&mut *lock(&self.shared)?)?
            .metadata(&sql)
            .map_err(error)?;
        Ok(NativeStatement {
            shared: self.shared.clone(),
            sql,
            readonly,
            parameters,
            columns,
            finalized: false,
        })
    }

    #[napi]
    pub fn exec(&self, sql: String) -> napi::Result<()> {
        live(&mut *lock(&self.shared)?)?.exec(&sql).map_err(error)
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
        let values = input(params)?;
        let result = live(&mut *lock(&self.shared)?)?
            .execute(&self.sql, Params::Positional(&values), self.readonly)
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
    pub fn rows<'a>(
        &self,
        env: &'a Env,
        params: Vec<Input>,
        safe: bool,
        first: bool,
        arrays: bool,
    ) -> napi::Result<Array<'a>> {
        self.check()?;
        let values = input(params)?;
        let rows = live(&mut *lock(&self.shared)?)?
            .query(&self.sql, Params::Positional(&values), self.readonly, first)
            .map_err(error)?;
        js_rows(env, rows, safe, arrays)
    }

    #[napi]
    pub fn finalize(&mut self) {
        self.finalized = true;
    }
}

fn js_rows<'a>(env: &'a Env, rows: Rows, safe: bool, arrays: bool) -> napi::Result<Array<'a>> {
    let mut result = env.create_array(rows.rows.len() as u32)?;
    for (index, row) in rows.rows.into_iter().enumerate() {
        if arrays {
            let mut array = env.create_array(row.len() as u32)?;
            for (i, value) in row.into_iter().enumerate() {
                array.set(i as u32, output(value, safe))?;
            }
            result.set(index as u32, array)?;
        } else {
            let mut object = Object::new(env)?;
            for (column, value) in rows.columns.iter().zip(row) {
                object.set_named_property(column, output(value, safe))?;
            }
            result.set(index as u32, object)?;
        }
    }
    Ok(result)
}

#[napi]
pub fn latest_schema_version() -> u32 {
    signet_core_sqlite::instance::latest_version()
}
