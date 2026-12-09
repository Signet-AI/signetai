use crate::instance::{Instance, OpenOptions};
use serde::{Deserialize, Serialize};
use signet_core::{Error, Result};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenRequest {
    pub path: String,
    pub options: OpenOptions,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Envelope {
    op: String,
    request_id: Option<String>,
    payload: rmpv::Value,
}

#[derive(Serialize)]
pub struct WireError {
    pub code: String,
    pub message: String,
}

impl From<Error> for WireError {
    fn from(error: Error) -> Self {
        match error {
            error @ Error::StaleEpoch { .. } => Self {
                code: "STALE_EPOCH".into(),
                message: error.to_string(),
            },
            Error::Sqlite { code, message } => Self {
                code: format!("SQLITE_{code}"),
                message,
            },
            error => {
                let message = error.to_string();
                let code = if message.starts_with("STALE_EPOCH:") {
                    "STALE_EPOCH"
                } else if message == "classified destination" {
                    "classified_destination"
                } else if message.starts_with("WORKSPACE_LOCK:") {
                    "WORKSPACE_LOCK"
                } else {
                    "INVALID_REQUEST"
                };
                Self {
                    code: code.into(),
                    message,
                }
            }
        }
    }
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum Response<T> {
    Ok { ok: T },
    Error { error: WireError },
}

pub fn encode<T: Serialize>(result: Result<T>) -> Vec<u8> {
    let response = match result {
        Ok(ok) => Response::Ok { ok },
        Err(error) => Response::Error {
            error: error.into(),
        },
    };
    rmp_serde::to_vec_named(&response).expect("serializable core response")
}

fn open_request(request: &[u8]) -> Result<OpenRequest> {
    if request.len() > 16 * 1024 * 1024 {
        return Err(Error::Invalid("Core request exceeds byte limit".into()));
    }
    rmp_serde::from_slice(request).map_err(|error| Error::Invalid(error.to_string()))
}

pub fn open(request: &[u8]) -> Result<Instance> {
    let request = open_request(request)?;
    Instance::open(&request.path, request.options)
}

pub fn migrate(request: &[u8]) -> Vec<u8> {
    encode(
        open_request(request)
            .and_then(|request| crate::instance::migrate(&request.path, request.options)),
    )
}

pub fn call(instance: &mut Instance, request: &[u8]) -> Vec<u8> {
    let result = (|| {
        if request.len() > 16 * 1024 * 1024 {
            return Err(Error::Invalid("Core request exceeds byte limit".into()));
        }
        let envelope: Envelope =
            rmp_serde::from_slice(request).map_err(|error| Error::Invalid(error.to_string()))?;
        let _ = (&envelope.payload, &envelope.request_id);
        match envelope.op.as_str() {
            "status" => rmpv::ext::to_value(instance.status()?).map_err(|e| Error::Invalid(e.to_string())),
            op => instance.core(op, envelope.payload),
        }
    })();
    encode(result)
}
pub fn pure(request: &[u8]) -> Vec<u8> {
    encode((|| {
        if request.len() > 16 * 1024 * 1024 { return Err(Error::Invalid("Core request exceeds byte limit".into())); }
        let envelope: Envelope = rmp_serde::from_slice(request).map_err(|e| Error::Invalid(e.to_string()))?;
        crate::helpers::call(None, &envelope.op, &envelope.payload)
    })())
}
