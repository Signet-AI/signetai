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
    #[serde(default)]
    escaped_utf16: bool,
    admission: Option<signet_core::maintenance_contract::OwnerAdmission>,
}

#[derive(Serialize)]
pub struct WireError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub errno: Option<i32>,
}

impl From<Error> for WireError {
    fn from(error: Error) -> Self {
        let errno = if let Error::Sqlite { code, .. } = &error {
            Some(*code)
        } else {
            None
        };
        let code = match &error {
            Error::Sqlite { code, .. } => crate::sqlite_codes::name(*code),
            Error::Migration { .. } => "MIGRATION_FAILED",
            Error::SchemaTooNew { .. } => "DB_SCHEMA_TOO_NEW",
            Error::StaleEpoch { .. } => "STALE_EPOCH",
            Error::RequestIdConflict { .. } => "REQUEST_ID_CONFLICT",
            Error::Rollback { .. } => "ROLLBACK_FAILED",
            Error::WorkspaceLock(_) => "WORKSPACE_LOCK",
            Error::TargetVersion => "TARGET_VERSION_UNSUPPORTED",
            Error::ClassifiedDestination => "classified_destination",
            Error::AuthorityChanged => "AUTHORITY_CHANGED",
            Error::Isolation(code) => code.code(),
            Error::Conflict(_) => "CONFLICT",
            Error::TranscriptStageRequired => "TRANSCRIPT_STAGE_REQUIRED",
            Error::Invalid(_) => "INVALID_REQUEST",
            Error::Unsupported(_) => "UNSUPPORTED",
            Error::Deadline => "DEADLINE",
            Error::OwnerOrphaned => "OWNER_ORPHANED",
            Error::OwnerRetiring => "DB_OWNER_RETIRING",
            Error::SnapshotExpired => "SNAPSHOT_EXPIRED",
            Error::RestartRequired => "RESTART_REQUIRED",
            Error::LimitExceeded(_) => "LIMIT_EXCEEDED",
        }
        .to_owned();
        let message = match error {
            Error::Sqlite { message, .. } => message,
            error => error.to_string(),
        };
        Self {
            code,
            message,
            errno,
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
    if request.len() > signet_core::maintenance_contract::MAX_MAINTENANCE_ENVELOPE_BYTES {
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
            .and_then(|request| crate::instance::migrate(&request.path, request.options))
            .map(|outcome| serde_json::json!({"fromVersion":outcome.from_version,"toVersion":outcome.to_version,"applied":outcome.applied})),
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Operation {
    pub name: &'static str,
    pub mutating: bool,
}

pub const OPERATIONS: &[Operation] = &[
    Operation {
        name: "offline.inspect",
        mutating: false,
    },
    Operation {
        name: "offline.vectorInspect",
        mutating: false,
    },
    Operation {
        name: "offline.importOpen",
        mutating: false,
    },
    Operation {
        name: "offline.importChunk",
        mutating: true,
    },
    Operation {
        name: "offline.importCommit",
        mutating: true,
    },
    Operation {
        name: "offline.importAbort",
        mutating: false,
    },
    Operation {
        name: "offline.importLogChunk",
        mutating: true,
    },
    Operation {
        name: "offline.exportPage",
        mutating: false,
    },
    Operation {
        name: "offline.exportOpen",
        mutating: false,
    },
    Operation {
        name: "offline.exportClose",
        mutating: false,
    },
    Operation {
        name: "index.admissionRepairStep",
        mutating: true,
    },
    Operation {
        name: "integrity.check",
        mutating: false,
    },
    Operation {
        name: "integrity.step",
        mutating: true,
    },
    Operation {
        name: "integrity.checkpointGet",
        mutating: false,
    },
    Operation {
        name: "integrity.checkpointAttempt",
        mutating: true,
    },
    Operation {
        name: "integrity.checkpointTerminal",
        mutating: true,
    },
    Operation {
        name: "integrity.checkpointResolveParked",
        mutating: true,
    },
    Operation {
        name: "integrity.fullCheck",
        mutating: true,
    },
    Operation {
        name: "integrity.telemetryRepair",
        mutating: true,
    },
    Operation {
        name: "recovery.startupStep",
        mutating: true,
    },
    Operation {
        name: "recovery.agentPurgeCheckpoints",
        mutating: false,
    },
    Operation {
        name: "recovery.agentPurgeRetryPlan",
        mutating: false,
    },
    Operation {
        name: "telemetry.cliEnqueue",
        mutating: true,
    },
    Operation {
        name: "telemetry.cliClaim",
        mutating: true,
    },
    Operation {
        name: "telemetry.cliFinish",
        mutating: true,
    },
    Operation {
        name: "storage.snapshot",
        mutating: false,
    },
    Operation {
        name: "schema.integrity_check",
        mutating: false,
    },
    Operation {
        name: "status",
        mutating: false,
    },
    Operation {
        name: "operations",
        mutating: false,
    },
    Operation {
        name: "schema.migration_artifacts",
        mutating: false,
    },
    Operation {
        name: "queue.next_runnable",
        mutating: false,
    },
    Operation {
        name: "queue.admit",
        mutating: true,
    },
    Operation {
        name: "queue.start",
        mutating: true,
    },
    Operation {
        name: "queue.set_deadlines",
        mutating: true,
    },
    Operation {
        name: "queue.cancel",
        mutating: true,
    },
    Operation {
        name: "queue.complete",
        mutating: true,
    },
    Operation {
        name: "queue.expire",
        mutating: true,
    },
    Operation {
        name: "queue.owner_died",
        mutating: true,
    },
    Operation {
        name: "queue.set_write_blocked",
        mutating: true,
    },
    Operation {
        name: "queue.begin_drain",
        mutating: true,
    },
    Operation {
        name: "scope.resolveWrite",
        mutating: false,
    },
    Operation {
        name: "index.project",
        mutating: true,
    },
    Operation {
        name: "fts.partition",
        mutating: true,
    },
    Operation {
        name: "content.read",
        mutating: false,
    },
    Operation {
        name: "content.publicResponse",
        mutating: false,
    },
    Operation {
        name: "content.redactPointers",
        mutating: false,
    },
    Operation {
        name: "graph.read",
        mutating: false,
    },
    Operation {
        name: "classification.read",
        mutating: false,
    },
    Operation {
        name: "classification.mutate",
        mutating: true,
    },
    Operation {
        name: "classification.import",
        mutating: true,
    },
    Operation {
        name: "classification.reconcileSupersede",
        mutating: true,
    },
    Operation {
        name: "search.keyword",
        mutating: false,
    },
    Operation {
        name: "search.vector",
        mutating: false,
    },
    Operation {
        name: "search.hybrid",
        mutating: false,
    },
];

fn request_fingerprint(op: &str, payload: &serde_json::Value) -> Result<String> {
    use sha2::{Digest, Sha256};
    let mut identity = payload.clone();
    if let Some(fields) = identity.as_object_mut() {
        fields.remove("now");
        if signet_core::domain_contract::DomainOperation::from_name(op).is_some() {
            fields.remove("deadlineMs");
        }
    }
    let encoded = rmp_serde::to_vec_named(&identity).map_err(|e| Error::Invalid(e.to_string()))?;
    let mut hash = Sha256::new();
    hash.update(op.as_bytes());
    hash.update(encoded);
    Ok(format!("{:x}", hash.finalize()))
}

#[derive(Serialize)]
#[serde(untagged)]
enum CallOutput {
    Value(rmpv::Value),
    ExportPage(signet_core::maintenance_contract::OfflineExportPageResponse),
}

#[derive(Deserialize)]
struct EnvelopeOperation {
    op: String,
}

const MAX_POINTER_ENVELOPE_BYTES: usize = 64 * 1024 * 1024;

fn admit_call_size(request: &[u8]) -> Result<()> {
    if request.len() <= signet_core::maintenance_contract::MAX_MAINTENANCE_ENVELOPE_BYTES {
        return Ok(());
    }
    if request.len() <= MAX_POINTER_ENVELOPE_BYTES
        && rmp_serde::from_slice::<EnvelopeOperation>(request)
            .is_ok_and(|header| header.op == "content.redactPointers")
    {
        return Ok(());
    }
    Err(Error::Invalid("Core request exceeds byte limit".into()))
}

pub fn call(instance: &mut Instance, request: &[u8]) -> Vec<u8> {
    let mut abort_on_error = true;
    let result = (|| -> Result<CallOutput> {
        admit_call_size(request)?;
        let envelope: Envelope =
            rmp_serde::from_slice(request).map_err(|e| Error::Invalid(e.to_string()))?;
        if let Err(error) = instance.admit_import_call(&envelope.op) {
            abort_on_error = false;
            return Err(error);
        }
        if let Some(operation) =
            signet_core::domain_contract::DomainOperation::from_name(&envelope.op)
        {
            use signet_core::domain_contract::DomainRequest;
            let payload = rmpv::ext::from_value::<serde_json::Value>(envelope.payload)
                .map_err(|error| Error::Invalid(error.to_string()))?;
            let fingerprint = if operation.mutating() {
                request_fingerprint(&envelope.op, &payload)?
            } else {
                String::new()
            };
            let request =
                DomainRequest::decode(operation, payload, envelope.request_id.as_deref())?;
            return crate::helpers::value(instance.domain_call(
                &request,
                &fingerprint,
                envelope.admission.as_ref(),
            )?)
            .map(CallOutput::Value);
        }
        if let Some(operation) =
            signet_core::isolation_contract::IsolationOperation::from_name(&envelope.op)
        {
            let payload = rmpv::ext::from_value::<serde_json::Value>(envelope.payload)
                .map_err(|e| Error::Invalid(e.to_string()))?;
            let fingerprint = operation
                .mutating()
                .then(|| request_fingerprint(&envelope.op, &payload))
                .transpose()?;
            let request = signet_core::isolation_contract::IsolationRequest::decode(
                operation,
                payload,
                envelope.request_id.as_deref(),
                envelope.escaped_utf16,
            )?;
            return crate::helpers::value(
                instance.isolation_call(&request, fingerprint.as_deref())?,
            )
            .map(CallOutput::Value);
        }
        if !OPERATIONS.iter().any(|op| op.name == envelope.op)
            && !signet_core::shard_ops::MUTATING.contains(&envelope.op.as_str())
            && envelope.op != "compartments.vector_admission_state"
            && envelope
                .op
                .strip_prefix("offline_store.")
                .is_none_or(|op| signet_core::offline_store::mutates(op).is_none())
        {
            return instance
                .core(&envelope.op, envelope.payload)
                .map(CallOutput::Value);
        }

        let payload = rmpv::ext::from_value::<serde_json::Value>(envelope.payload)
            .map_err(|e| Error::Invalid(e.to_string()))?;
        let result = match envelope.op.as_str() {
            "offline.exportPage" => {
                if envelope.request_id.is_some() {
                    return Err(Error::Invalid(
                        "Read/resource operation must not carry a request id".into(),
                    ));
                }
                let request =
                    serde_json::from_value(payload).map_err(|e| Error::Invalid(e.to_string()))?;
                return instance.export_page(&request).map(CallOutput::ExportPage);
            }
            "schema.integrity_check" => {
                if envelope.request_id.is_some() {
                    return Err(Error::Invalid(
                        "Read operation must not carry request id".into(),
                    ));
                }
                let request: signet_core::maintenance_contract::IntegrityCheckRequest =
                    serde_json::from_value(payload).map_err(|e| Error::Invalid(e.to_string()))?;
                request.principal.require_workspace()?;
                instance.native_integrity_check(&request)
            }
            "status" => {
                serde_json::to_value(instance.status()?).map_err(|e| Error::Invalid(e.to_string()))
            }
            "operations" => {
                let mut operations = OPERATIONS
                    .iter()
                    .map(|op| serde_json::json!({"name":op.name,"mutating":op.mutating}))
                    .collect::<Vec<_>>();
                operations.extend(
                    signet_core::shard_ops::MUTATING
                        .iter()
                        .map(|name| serde_json::json!({"name":name,"mutating":true})),
                );
                operations.extend(
                    signet_core::domain_contract::registrations()
                        .filter(|registration| registration.enabled())
                        .map(|registration| {
                            serde_json::json!({
                                "name": registration.operation.name(),
                                "mutating": registration.operation.mutating(),
                                "ownerKind": registration.owner_kind,
                            })
                        }),
                );
                operations.push(serde_json::json!({"name":"compartments.vector_admission_state","mutating":false}));
                operations.extend(signet_core::offline_store::OPERATIONS.iter().map(|(name,mutating)| serde_json::json!({"name":format!("offline_store.{name}"),"mutating":mutating})));
                Ok(serde_json::Value::Array(operations))
            }
            "schema.migration_artifacts" => {
                let version = payload
                    .get("version")
                    .and_then(serde_json::Value::as_u64)
                    .ok_or_else(|| Error::Invalid("Migration version required".into()))?;
                let migration = signet_core::migrations::registry()
                    .find(|m| u64::from(m.version) == version)
                    .ok_or_else(|| Error::Invalid("Unknown migration".into()))?;
                let artifacts = migration.artifacts.unwrap_or_default();
                Ok(serde_json::json!({"tables": artifacts.tables, "indexes": artifacts.indexes}))
            }
            "compartments.vector_admission_state" => instance.vector_state(
                payload
                    .get("projection")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| Error::Invalid("Projection required".into()))?,
            ),
            op if matches!(
                op,
                "offline.inspect"
                    | "offline.vectorInspect"
                    | "offline.importOpen"
                    | "offline.importChunk"
                    | "offline.importCommit"
                    | "offline.importAbort"
                    | "offline.importLogChunk"
                    | "offline.exportOpen"
                    | "offline.exportClose"
                    | "index.admissionRepairStep"
                    | "integrity.check"
                    | "integrity.step"
                    | "integrity.checkpointGet"
                    | "integrity.checkpointAttempt"
                    | "integrity.checkpointTerminal"
                    | "integrity.checkpointResolveParked"
                    | "integrity.fullCheck"
                    | "integrity.telemetryRepair"
                    | "recovery.startupStep"
                    | "recovery.agentPurgeCheckpoints"
                    | "recovery.agentPurgeRetryPlan"
                    | "telemetry.cliEnqueue"
                    | "telemetry.cliClaim"
                    | "telemetry.cliFinish"
                    | "storage.snapshot"
            ) =>
            {
                let fingerprint = request_fingerprint(op, &payload)?;
                instance.maintenance_call(
                    op,
                    payload,
                    envelope.request_id.as_deref(),
                    &fingerprint,
                    envelope.admission.as_ref(),
                )
            }
            op if op.starts_with("offline_store.") => {
                let fingerprint = request_fingerprint(op, &payload)?;
                let request: signet_core::offline_store::OfflineStoreRequest =
                    serde_json::from_value(payload).map_err(|e| Error::Invalid(e.to_string()))?;
                if Some(request.request_id.as_str()) != envelope.request_id.as_deref() {
                    return Err(Error::Invalid("Request id disagrees with payload".into()));
                }
                instance.offline_store(&op["offline_store.".len()..], &request, &fingerprint)
            }
            op if signet_core::shard_ops::MUTATING.contains(&op) => {
                let fingerprint = request_fingerprint(op, &payload)?;
                let request: signet_core::shard_ops::Request =
                    serde_json::from_value(payload).map_err(|e| Error::Invalid(e.to_string()))?;
                if Some(request.request_id.as_str()) != envelope.request_id.as_deref() {
                    return Err(Error::Invalid("Request id disagrees with payload".into()));
                }
                instance.shard_call(op, &request, &fingerprint)
            }
            op => {
                let request: signet_core::queue::QueueRequest =
                    serde_json::from_value(payload.clone())
                        .map_err(|e| Error::Invalid(e.to_string()))?;
                if payload.get("op").and_then(serde_json::Value::as_str) != Some(op)
                    || request.request_id() != envelope.request_id.as_deref()
                {
                    return Err(Error::Invalid(
                        "Operation or request id disagrees with payload".into(),
                    ));
                }
                let fingerprint = request_fingerprint(op, &payload)?;
                let milliseconds = payload
                    .get("now")
                    .and_then(serde_json::Value::as_i64)
                    .ok_or_else(|| Error::Invalid("Queue time required".into()))?;
                let now = time::OffsetDateTime::from_unix_timestamp_nanos(
                    i128::from(milliseconds) * 1_000_000,
                )
                .map_err(|e| Error::Invalid(e.to_string()))?
                .format(&time::format_description::well_known::Rfc3339)
                .map_err(|e| Error::Invalid(e.to_string()))?;
                serde_json::to_value(instance.queue_call(request, op, &fingerprint, &now)?)
                    .map_err(|e| Error::Invalid(e.to_string()))
            }
        };
        crate::helpers::value(result?).map(CallOutput::Value)
    })();
    let result = match result {
        Err(cause) if !abort_on_error => Err(cause),
        Err(cause) => match instance.abort_import() {
            Ok(()) => Err(cause),
            Err(rollback) => Err(Error::Rollback {
                cause: Box::new(cause),
                rollback: Box::new(rollback),
            }),
        },
        success => success,
    };
    encode(result)
}
pub fn pure(request: &[u8]) -> Vec<u8> {
    encode((|| {
        if request.len() > signet_core::maintenance_contract::MAX_MAINTENANCE_ENVELOPE_BYTES {
            return Err(Error::Invalid("Core request exceeds byte limit".into()));
        }
        let envelope: Envelope =
            rmp_serde::from_slice(request).map_err(|e| Error::Invalid(e.to_string()))?;
        crate::helpers::call(None, &envelope.op, &envelope.payload)
    })())
}

pub fn core(instance: &mut Instance, request: &[u8]) -> Vec<u8> {
    encode((|| {
        if request.len() > signet_core::maintenance_contract::MAX_MAINTENANCE_ENVELOPE_BYTES {
            return Err(Error::Invalid("Core request exceeds byte limit".into()));
        }
        let envelope: Envelope =
            rmp_serde::from_slice(request).map_err(|e| Error::Invalid(e.to_string()))?;
        instance.core(&envelope.op, envelope.payload)
    })())
}
