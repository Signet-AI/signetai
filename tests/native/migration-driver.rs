#![forbid(unsafe_code)]

use serde_json::{Value as Json, json};
use signet_core::storage::RowVisitor;
use signet_core::{Changes, Connection, Error, Params, Result, Rows, Value};
use std::cell::RefCell;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant};

struct Channel {
    input: File,
    output: File,
    pending: Vec<u8>,
}
impl Channel {
    fn send(&mut self, message: Json) -> Result<()> {
        let mut data = serde_json::to_vec(&message).map_err(invalid)?;
        data.push(b'\n');
        self.output.write_all(&data).map_err(invalid)
    }
    fn receive(&mut self) -> Result<Json> {
        let start = Instant::now();
        loop {
            if let Some(end) = self.pending.iter().position(|byte| *byte == b'\n') {
                let line: Vec<_> = self.pending.drain(..=end).collect();
                return serde_json::from_slice(&line).map_err(invalid);
            }
            if start.elapsed() > Duration::from_secs(10) {
                return Err(Error::Invalid("Migration host response deadline".into()));
            }
            let mut buffer = [0; 8192];
            let count = self.input.read(&mut buffer).map_err(invalid)?;
            if count == 0 {
                std::thread::sleep(Duration::from_micros(50));
            } else {
                self.pending.extend_from_slice(&buffer[..count]);
            }
        }
    }
    fn call(&mut self, message: Json) -> Result<Json> {
        self.send(message)?;
        let response = self.receive()?;
        if let Some(message) = response.get("error").and_then(Json::as_str) {
            return Err(match response.get("errno").and_then(Json::as_i64) {
                Some(code) => Error::Sqlite {
                    code: i32::try_from(code).map_err(invalid)?,
                    message: message.into(),
                },
                None => Error::Invalid(message.into()),
            });
        }
        Ok(response["ok"].clone())
    }
}
fn invalid(error: impl std::fmt::Display) -> Error {
    Error::Invalid(error.to_string())
}
fn encode(value: &Value) -> Json {
    match value {
        Value::Null => json!({"kind":"null"}),
        Value::Integer(value) => json!({"kind":"integer","value":value.to_string()}),
        Value::Real(value) => json!({"kind":"real","value":value}),
        Value::Text(value) => json!({"kind":"text","value":value}),
        Value::Blob(value) => json!({"kind":"blob","value":value}),
    }
}
fn decode(value: &Json) -> Result<Value> {
    match value["kind"].as_str() {
        Some("null") => Ok(Value::Null),
        Some("integer") => Ok(Value::Integer(
            value["value"]
                .as_str()
                .ok_or_else(|| invalid("Missing integer"))?
                .parse()
                .map_err(invalid)?,
        )),
        Some("real") => Ok(Value::Real(
            value["value"]
                .as_f64()
                .ok_or_else(|| invalid("Missing real"))?,
        )),
        Some("text") => Ok(Value::Text(
            value["value"]
                .as_str()
                .ok_or_else(|| invalid("Missing text"))?
                .into(),
        )),
        Some("blob") => Ok(Value::Blob(
            serde_json::from_value(value["value"].clone()).map_err(invalid)?,
        )),
        _ => Err(invalid("Invalid migration host scalar")),
    }
}
fn params(params: Params<'_>) -> Json {
    match params {
        Params::None => json!([]),
        Params::Positional(values) => Json::Array(values.iter().map(encode).collect()),
        Params::Named(values) => Json::Object(
            values
                .iter()
                .map(|(key, value)| ((*key).to_owned(), encode(value)))
                .collect(),
        ),
    }
}
struct Host {
    channel: RefCell<Channel>,
}
impl Connection for Host {
    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        self.channel
            .borrow_mut()
            .call(json!({"kind":"exec","sql":sql}))?;
        Ok(())
    }
    fn execute(&mut self, sql: &str, values: Params<'_>) -> Result<Changes> {
        let response = self
            .channel
            .borrow_mut()
            .call(json!({"kind":"run","sql":sql,"params":params(values)}))?;
        Ok(Changes {
            changes: response["changes"]
                .as_str()
                .ok_or_else(|| invalid("Missing changes"))?
                .parse()
                .map_err(invalid)?,
            last_insert_rowid: response["lastInsertRowid"]
                .as_str()
                .ok_or_else(|| invalid("Missing rowid"))?
                .parse()
                .map_err(invalid)?,
        })
    }
    fn query(&mut self, sql: &str, values: Params<'_>) -> Result<Rows> {
        let response = self
            .channel
            .borrow_mut()
            .call(json!({"kind":"all","sql":sql,"params":params(values)}))?;
        let columns = serde_json::from_value(response["columns"].clone()).map_err(invalid)?;
        let rows = response["rows"]
            .as_array()
            .ok_or_else(|| invalid("Missing rows"))?
            .iter()
            .map(|row| {
                row.as_array()
                    .ok_or_else(|| invalid("Missing row"))?
                    .iter()
                    .map(decode)
                    .collect::<Result<Vec<_>>>()
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(Rows { columns, rows })
    }
    fn query_each(
        &mut self,
        sql: &str,
        values: Params<'_>,
        visit: &mut RowVisitor<'_>,
    ) -> Result<()> {
        let rows = self.query(sql, values)?;
        for row in rows.rows {
            if !visit(&rows.columns, &row)? {
                break;
            }
        }
        Ok(())
    }
    fn is_autocommit(&self) -> bool {
        self.channel
            .borrow_mut()
            .call(json!({"kind":"autocommit"}))
            .and_then(|value| value.as_bool().ok_or_else(|| invalid("Missing autocommit")))
            .unwrap_or_else(|error| panic!("{error}"))
    }
}
fn main() -> std::result::Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--local") {
        let path = args.get(2).ok_or("Missing database")?;
        let version: u32 = args.get(3).ok_or("Missing version")?.parse()?;
        let now = args.get(4).ok_or("Missing time")?.clone();
        let mut connection = signet_core_sqlite::Sqlite::open(path, false, false, false)?;
        signet_core_sqlite::policy::configure(&mut connection, false, false, false)?;
        let migration = signet_core::migrations::registry()
            .find(|migration| migration.version == version)
            .ok_or("Missing migration")?;
        (migration.up)(&mut connection, &signet_core::migrations::Context { now })?;
        return Ok(());
    }
    let root = PathBuf::from(args.get(1).ok_or("Missing channel")?);
    let mut host = Host {
        channel: RefCell::new(Channel {
            input: File::open(root.join("responses"))?,
            output: OpenOptions::new()
                .append(true)
                .open(root.join("requests"))?,
            pending: Vec::new(),
        }),
    };
    let command: Json = serde_json::from_str(args.get(2).ok_or("Missing command")?)?;
    let now = command["now"].as_str().ok_or("Missing time")?.to_owned();
    let result = if command["version"].as_str() == Some("writeGuards") {
        signet_core::migrations::install_write_guards(&mut host).map(|()| Json::Null)
    } else if command["version"].as_str() == Some("purge") {
        signet_core::migrations::install_evidence_purge_lifecycle(&mut host).map(|()| Json::Null)
    } else if let Some(version) = command["version"].as_u64() {
        let migration = signet_core::migrations::registry()
            .find(|migration| u64::from(migration.version) == version)
            .ok_or("Missing migration")?;
        (migration.up)(&mut host, &signet_core::migrations::Context { now }).map(|()| Json::Null)
    } else {
        let started = Instant::now();
        let mut progress_channel = Channel {
            input: File::open(root.join("responses"))?,
            output: OpenOptions::new()
                .append(true)
                .open(root.join("requests"))?,
            pending: Vec::new(),
        };
        signet_core::migrations::runner::run(&mut host, None, &mut |event| {
            if command["progress"].as_bool() == Some(true) {
                progress_channel.send(json!({"kind":"progress","event":{"version":event.version,"name":event.name,"phase":if event.phase == signet_core::migrations::runner::Phase::Running {"running"} else {"complete"},"completedOperations":event.completed_operations}})).unwrap_or_else(|error| panic!("{error}"));
            }
        }, &|| signet_core::migrations::runner::Instant { timestamp: now.clone(), monotonic_ms: i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX) }).and_then(|outcome| serde_json::to_value(outcome).map_err(invalid))
    };
    host.channel.borrow_mut().send(match result {
        Ok(value) => json!({"kind":"done","result":value}),
        Err(error) => json!({"kind":"done","error":error.to_string()}),
    })?;
    Ok(())
}
