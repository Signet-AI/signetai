use crate::{Error, Params, Result, Rows, Value, executor::Tx};
use serde::{Deserialize, Serialize};
use serde_json::{Value as Json, json};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineStoreRequest {
    pub request_id: String,
    pub id: String,
    pub now: String,
    #[cfg_attr(feature = "typegen", ts(type = "unknown"))]
    pub input: Json,
}

pub const OPERATIONS: &[(&str, bool)] = &[
    ("getMemories", false),
    ("getMemoryById", false),
    ("getHistory", false),
    ("addMemory", true),
    ("addHistoryEvent", true),
    ("enqueueJob", true),
    ("leaseJob", true),
    ("completeJob", true),
    ("failJob", true),
    ("requeueDead", true),
];
pub fn mutates(operation: &str) -> Option<bool> {
    OPERATIONS
        .iter()
        .find_map(|(name, mutation)| (*name == operation).then_some(*mutation))
}

fn text<'a>(input: &'a Json, key: &str) -> Result<&'a str> {
    input[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Error::Invalid(format!("Missing string: {key}")))
}
fn scalar(input: &Json, key: &str) -> Result<Value> {
    Ok(match &input[key] {
        Json::Null => Value::Null,
        Json::String(s) => s.clone().into(),
        Json::Bool(b) => i64::from(*b).into(),
        Json::Number(n) => {
            if let Some(n) = n.as_i64() {
                n.into()
            } else {
                n.as_f64()
                    .ok_or_else(|| Error::Invalid(format!("Invalid number: {key}")))?
                    .into()
            }
        }
        value => value.to_string().into(),
    })
}
fn camel(key: &str) -> String {
    let mut upper = false;
    key.chars()
        .filter_map(|c| {
            if c == '_' {
                upper = true;
                None
            } else if upper {
                upper = false;
                Some(c.to_ascii_uppercase())
            } else {
                Some(c)
            }
        })
        .collect()
}
const MEMORY_FIELDS: &str = "id,type,category,content,confidence,source_id,source_type,source_path,runtime_path,idempotency_key,tags,created_at,updated_at,updated_by,vector_clock,version,manual_override,content_hash,normalized_content,is_deleted,deleted_at,pinned,importance,extraction_status,embedding_model,extraction_model,update_count,access_count,last_accessed,who";
const HISTORY_FIELDS: &str =
    "id,memory_id,event,old_content,new_content,changed_by,reason,metadata,created_at";
const JOB_FIELDS: &str = "id,memory_id,job_type,status,payload,result,attempts,max_attempts,leased_at,completed_at,failed_at,error,created_at,updated_at";

fn records(rows: Rows, fields: &str) -> Vec<Json> {
    rows.rows
        .iter()
        .map(|row| {
            let mut record = serde_json::Map::new();
            for (name, value) in rows.columns.iter().zip(row) {
                if !fields.split(',').any(|field| field == name) {
                    continue;
                }
                let value = match value {
                    _ if name == "manual_override" => json!(match value {
                        Value::Null => false,
                        Value::Integer(n) => *n != 0,
                        Value::Real(n) => *n != 0.0 && !n.is_nan(),
                        Value::Text(s) => !s.is_empty(),
                        Value::Blob(_) => true,
                    }),
                    _ if ["is_deleted", "pinned"].contains(&name.as_str()) => json!(
                        matches!(value, Value::Integer(1))
                            || matches!(value, Value::Real(n) if *n == 1.0)
                    ),
                    _ if name == "tags" => value
                        .as_str()
                        .and_then(|s| serde_json::from_str(s).ok())
                        .unwrap_or_else(|| json!([])),
                    _ if name == "vector_clock" => value
                        .as_str()
                        .and_then(|s| serde_json::from_str(s).ok())
                        .unwrap_or_else(|| json!({})),
                    Value::Null => Json::Null,
                    Value::Integer(n) => json!(n),
                    Value::Real(n) => json!(n),
                    Value::Text(s) => json!(s),
                    Value::Blob(b) => json!(b),
                };
                record.insert(camel(name), value);
            }
            if fields == MEMORY_FIELDS {
                for (key, value) in [
                    ("tags", json!([])),
                    ("vectorClock", json!({})),
                    ("manualOverride", json!(false)),
                    ("isDeleted", json!(false)),
                    ("pinned", json!(false)),
                ] {
                    record.entry(key.to_owned()).or_insert(value);
                }
            }
            Json::Object(record)
        })
        .collect()
}
fn one(rows: Rows, fields: &str) -> Json {
    records(rows, fields)
        .into_iter()
        .next()
        .unwrap_or(Json::Null)
}

pub fn apply(tx: &mut Tx<'_>, op: &str, request: &OfflineStoreRequest) -> Result<Json> {
    let input = &request.input;
    let now = Value::from(request.now.as_str());
    let id = Value::from(request.id.as_str());
    match op {
        "addMemory" => {
            let memory = &input["memory"];
            let identity = &input["identity"];
            let agent = text(identity, "agentId")?;
            let compartment = tx.offline_compartment(agent, &request.id, memory["sourceId"].as_str(), &request.now)?;
            tx.prepare_fts_writer()?;
            let mut values = vec![id];
            for key in ["type", "category", "content", "confidence", "sourceId", "sourceType", "sourcePath", "runtimePath", "idempotencyKey", "tags"] { values.push(scalar(memory, key)?); }
            values.extend([now.clone(), now, scalar(memory,"updatedBy")?, scalar(memory,"vectorClock")?, scalar(memory,"manualOverride")?, if crate::memory_provenance::is_daemon_derived_memory_source_type(memory["sourceType"].as_str()) { Value::Null } else { "episodic".into() }, agent.into(), scalar(identity,"authorUserId")?, compartment.into()]);
            tx.execute("INSERT INTO memories(id,type,category,content,confidence,source_id,source_type,source_path,runtime_path,idempotency_key,tags,created_at,updated_at,updated_by,vector_clock,manual_override,memory_kind,agent_id,author_user_id,compartment_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", Params::Positional(&values))?;
            tx.repair_fts_writer("memories_fts")?;
            Ok(json!(request.id))
        }
        "getMemories" => {
            let rows = if let Some(kind) = input["type"].as_str().filter(|s| !s.is_empty()) { tx.query("SELECT * FROM memories WHERE type=? ORDER BY created_at DESC", Params::Positional(&[kind.into()]))? } else { tx.query("SELECT * FROM memories ORDER BY created_at DESC", Params::None)? };
            Ok(json!(records(rows, MEMORY_FIELDS)))
        }
        "getMemoryById" => Ok(one(tx.query("SELECT * FROM memories WHERE id=?", Params::Positional(&[text(input,"id")?.into()]))?, MEMORY_FIELDS)),
        "addHistoryEvent" => {
            let mut values = vec![id];
            for key in ["memoryId", "event", "oldContent", "newContent", "changedBy", "reason", "metadata"] { values.push(scalar(input,key)?); }
            values.push(now);
            tx.execute("INSERT INTO memory_history(id,memory_id,event,old_content,new_content,changed_by,reason,metadata,created_at) VALUES(?,?,?,?,?,?,?,?,?)", Params::Positional(&values))?;
            Ok(json!(request.id))
        }
        "getHistory" => Ok(json!(records(tx.query("SELECT * FROM memory_history WHERE memory_id=? ORDER BY created_at ASC,rowid ASC", Params::Positional(&[text(input,"memoryId")?.into()]))?, HISTORY_FIELDS))),
        "enqueueJob" => {
            let mut values = vec![id];
            for key in ["memoryId", "jobType", "status", "payload", "result", "maxAttempts"] { values.push(scalar(input,key)?); }
            values.extend([now.clone(),now]);
            tx.execute("INSERT INTO memory_jobs(id,memory_id,job_type,status,payload,result,max_attempts,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)", Params::Positional(&values))?;
            Ok(json!(request.id))
        }
        "leaseJob" => {
            let rows = tx.query("SELECT id FROM memory_jobs WHERE job_type=? AND status='pending' ORDER BY created_at ASC LIMIT 1", Params::Positional(&[text(input,"jobType")?.into()]))?;
            let Some(id) = rows.first("id").and_then(Value::as_str) else { return Ok(Json::Null); };
            tx.execute("UPDATE memory_jobs SET status='leased',leased_at=?,attempts=COALESCE(attempts,0)+1,updated_at=? WHERE id=?", Params::Positional(&[now.clone(),now,id.into()]))?;
            Ok(one(tx.query("SELECT * FROM memory_jobs WHERE id=?", Params::Positional(&[id.into()]))?, JOB_FIELDS))
        }
        "completeJob" => { tx.execute("UPDATE memory_jobs SET status='completed',completed_at=?,result=?,updated_at=? WHERE id=?", Params::Positional(&[now.clone(),scalar(input,"result")?,now,text(input,"id")?.into()]))?; Ok(Json::Null) }
        "failJob" => { tx.execute("UPDATE memory_jobs SET status=CASE WHEN COALESCE(attempts,0)>=COALESCE(max_attempts,3) THEN 'dead' ELSE 'failed' END,failed_at=?,error=?,updated_at=? WHERE id=?", Params::Positional(&[now.clone(),scalar(input,"error")?,now,text(input,"id")?.into()]))?; Ok(Json::Null) }
        "requeueDead" => Ok(json!(tx.execute("UPDATE memory_jobs SET status='pending',attempts=0,error=NULL,failed_at=NULL,updated_at=? WHERE status='dead'", Params::Positional(&[now]))?.changes)),
        _ => Err(Error::Invalid(format!("Unknown offline store operation: {op}"))),
    }
}
