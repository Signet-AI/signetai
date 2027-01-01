use crate::{Sqlite, policy, storage::sqlite_error};
use serde::{Deserialize, Serialize};
use signet_core::{Changes, Connection, Params, Result};
use std::time::{Duration, Instant};

const RESOURCE_CEILING: Duration = Duration::from_secs(21600);

#[derive(Clone, Copy)]
pub(crate) struct ResourceLifetime {
    pub idle: Duration,
}

impl ResourceLifetime {
    fn new(idle_ms: Option<u64>) -> Result<Self> {
        use signet_core::maintenance_contract::EXPORT_SNAPSHOT_TTL_MS;
        let idle_ms = idle_ms.unwrap_or(EXPORT_SNAPSHOT_TTL_MS);
        if idle_ms == 0 || idle_ms > EXPORT_SNAPSHOT_TTL_MS {
            return Err(signet_core::Error::Invalid(
                "resourceIdleMs must be between 1 and the default resource lifetime".into(),
            ));
        }
        Ok(Self {
            idle: Duration::from_millis(idle_ms),
        })
    }

    pub fn expired(self, created: Instant, last_used: Instant) -> bool {
        last_used.elapsed() >= self.idle || created.elapsed() >= RESOURCE_CEILING
    }
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenOptions {
    pub network_filesystem: bool,
    #[serde(default)]
    pub readonly: bool,
    #[serde(default)]
    pub repair: bool,
    #[serde(default)]
    pub repair_write: bool,
    #[serde(default)]
    pub require_workspace_lock: bool,
    #[serde(default)]
    pub defer_migrations: bool,
    pub target_version: Option<u32>,
    pub now: String,
    pub create: Option<bool>,
    pub lock: Option<Lock>,
    pub join_epoch: Option<u64>,
    #[serde(default)]
    pub maintenance: bool,
    pub resource_idle_ms: Option<u64>,
    pub bind_to_parent: Option<u32>,
    pub retirement_path: Option<std::path::PathBuf>,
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
    pub sqlite_vec_version: String,
}

enum StatementStart {
    Read,
    Write,
    Snapshot,
}

#[path = "import_resources.rs"]
mod imports;

pub struct Instance {
    conn: signet_core::compartment_cache::CompartmentConnection<Sqlite>,
    pub epoch: u64,
    checked: bool,
    maintenance_allowed: bool,
    queue: signet_core::queue::Queue,
    network_filesystem: bool,
    readonly: bool,
    repair: bool,
    exports: crate::export_resources::Exports,
    imports: imports::Imports,
}

pub fn latest_version() -> u32 {
    signet_core::migrations::runner::latest_version()
}

impl Instance {
    pub fn open(path: &str, options: OpenOptions) -> Result<Self> {
        let lifetime = ResourceLifetime::new(options.resource_idle_ms)?;
        if options.target_version.is_some() {
            return Err(signet_core::Error::TargetVersion);
        }
        if options.defer_migrations && options.lock == Some(Lock::External) {
            return Err(signet_core::Error::Invalid(
                "Deferred migration opens require the workspace file lock".into(),
            ));
        }
        let (mut conn, _, now) = prepare(path, &options)?;
        if !options.repair && !options.readonly && !options.defer_migrations {
            policy::install_authority_epoch(&mut conn)?;
        }
        let epoch = if let Some(epoch) = options.join_epoch {
            signet_core::ordering::check_epoch(&mut conn, epoch)?;
            epoch
        } else if options.repair_write {
            signet_core::ordering::acquire_repair_epoch(&mut conn, "native-repair", &now)?
        } else if options.readonly
            || options.defer_migrations
            || (options.repair && options.lock != Some(Lock::External))
        {
            0
        } else {
            signet_core::ordering::acquire_epoch(&mut conn, "native", &now)?
        };
        let exports =
            crate::export_resources::Exports::new(path, options.require_workspace_lock, lifetime)?;
        Ok(Self {
            imports: imports::Imports::new(
                options.require_workspace_lock
                    && options.lock != Some(Lock::External)
                    && !options.readonly,
                lifetime,
            ),
            exports,
            conn: signet_core::compartment_cache::CompartmentConnection::new(conn),
            epoch,
            checked: false,
            maintenance_allowed: options.lock != Some(Lock::External) || options.maintenance,
            queue: signet_core::queue::Queue::new(epoch.to_string(), 0)?,
            network_filesystem: options.network_filesystem,
            readonly: options.readonly,
            repair: options.repair,
        })
    }

    pub fn admit_import_call(&mut self, op: &str) -> Result<()> {
        self.imports.admit(&mut self.conn, op)
    }

    pub fn abort_import(&mut self) -> Result<()> {
        self.imports.abort(&mut self.conn)
    }

    pub fn native_integrity_check(
        &mut self,
        request: &signet_core::maintenance_contract::IntegrityCheckRequest,
    ) -> Result<serde_json::Value> {
        serde_json::to_value(signet_core::executor::run_read(&mut self.conn, |tx| {
            tx.integrity_check(&request.mode, request.table.as_deref(), &request.budget)
        })?)
        .map_err(|e| signet_core::Error::Invalid(e.to_string()))
    }

    pub fn export_page(
        &mut self,
        request: &signet_core::maintenance_contract::OfflineExportPageRequest,
    ) -> Result<signet_core::maintenance_contract::OfflineExportPageResponse> {
        use signet_core::maintenance_contract::*;
        request.scope.validate()?;
        if request.max_rows == 0
            || request.max_rows > MAX_EXPORT_PAGE_ROWS
            || request.max_bytes == 0
            || request.max_bytes > MAX_PAGE_BYTES
        {
            return Err(signet_core::Error::Invalid(
                "Export page exceeds native caps".into(),
            ));
        }
        self.exports.page(&mut self.conn, request)
    }

    pub fn isolation_call(
        &mut self,
        request: &signet_core::isolation_contract::IsolationRequest,
        fingerprint: Option<&str>,
    ) -> Result<serde_json::Value> {
        let execute = |tx: &mut signet_core::executor::Tx<'_>| {
            signet_core::isolation_contract::execute(tx, request)
        };
        match (request.mutation(), fingerprint) {
            (Some((request_id, now)), Some(fingerprint)) => {
                signet_core::executor::run_authorized_write(
                    &mut self.conn,
                    self.epoch,
                    Some(request_id),
                    request.operation().name(),
                    fingerprint,
                    now,
                    |tx| {
                        let authority =
                            signet_core::isolation_authorization::authorize_request_in_tx(
                                tx, request,
                            )?;
                        signet_core::isolation_classifications::authorize_in_tx(
                            tx, request, &authority,
                        )
                    },
                    execute,
                )
            }
            (Some(_), None) => Err(signet_core::Error::Invalid(
                "Isolation write requires a request fingerprint".into(),
            )),
            (None, _) => signet_core::executor::run_read(&mut self.conn, execute),
        }
    }

    pub fn domain_call(
        &mut self,
        request: &signet_core::domain_contract::DomainRequest,
        fingerprint: &str,
        admission: Option<&signet_core::maintenance_contract::OwnerAdmission>,
    ) -> Result<serde_json::Value> {
        use signet_core::{
            domain_authority, domain_contract::DomainRequest, executor,
            maintenance_contract::MaintenanceBudget,
        };
        match request {
            DomainRequest::Write(request) => {
                let operation = request.operation.operation();
                let header = request.header();
                let budget = MaintenanceBudget {
                    deadline_ms: header.deadline_ms,
                    ..MaintenanceBudget::default()
                }
                .admitted(admission)?;
                budget.validate()?;
                self.guard_maintenance(|instance| {
                    instance.in_job(&budget, |instance| {
                        executor::run_permitted_write(
                            &mut instance.conn,
                            instance.epoch,
                            Some(&header.request_id),
                            operation.name(),
                            fingerprint,
                            &header.now,
                            |tx| {
                                let permit = domain_authority::authorize_dispatch_in_tx(
                                    tx,
                                    &request.operation,
                                    &header,
                                )?;
                                if !permit.replay_only() {
                                    request.operation.authorize(tx, &permit)?;
                                }
                                Ok(permit)
                            },
                            |tx, permit, receipt| {
                                domain_authority::replay_domain_reply_in_tx(
                                    tx,
                                    operation,
                                    &permit,
                                    receipt,
                                    |tx, permit| {
                                        signet_core::domain_contract::rehydrate_lease_in_tx(
                                            operation, tx, permit,
                                        )
                                    },
                                )
                            },
                            |tx, permit| {
                                permit.require_fresh()?;
                                let reply = request.operation.execute(tx, &permit)?;
                                domain_authority::record_domain_reply_in_tx(
                                    tx,
                                    operation,
                                    &permit,
                                    &header.request_id,
                                    reply,
                                )
                            },
                        )
                    })
                })
            }
            DomainRequest::Read(request) => {
                let header = request.header();
                let operation = request.operation.operation();
                let budget = MaintenanceBudget::default().admitted(admission)?;
                self.in_job(&budget, |instance| {
                    executor::run_read(&mut instance.conn, |tx| {
                        let permit =
                            domain_authority::authorize_read_in_tx(tx, operation, &header)?;
                        request.operation.authorize(tx, &permit)?;
                        request.operation.execute(tx, &permit)
                    })
                })
            }
        }
    }

    fn in_job<R>(
        &mut self,
        budget: &signet_core::maintenance_contract::MaintenanceBudget,
        f: impl FnOnce(&mut Self) -> Result<R>,
    ) -> Result<R> {
        self.conn.inner_mut().begin_job_budget(budget)?;
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(self)));
        let cleanup = self.conn.end_maintenance_budget();
        match result {
            Ok(result) => result.or_else(|error| cleanup.and(Err(error))),
            Err(panic) => std::panic::resume_unwind(panic),
        }
    }

    pub fn maintenance_call(
        &mut self,
        op: &str,
        payload: serde_json::Value,
        envelope_id: Option<&str>,
        fingerprint: &str,
        admission: Option<&signet_core::maintenance_contract::OwnerAdmission>,
    ) -> Result<serde_json::Value> {
        if envelope_id.is_some() || op == "offline.importOpen" {
            self.guard_maintenance(|instance| {
                instance.execute_maintenance_call(op, payload, envelope_id, fingerprint, admission)
            })
        } else {
            self.execute_maintenance_call(op, payload, envelope_id, fingerprint, admission)
        }
    }

    fn execute_maintenance_call(
        &mut self,
        op: &str,
        payload: serde_json::Value,
        envelope_id: Option<&str>,
        fingerprint: &str,
        admission: Option<&signet_core::maintenance_contract::OwnerAdmission>,
    ) -> Result<serde_json::Value> {
        use signet_core::maintenance_contract::*;
        match op {
            "offline.inspect" => {
                let request: OfflineInspectRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if envelope_id.is_some() {
                    return Err(signet_core::Error::Invalid(
                        "Read/resource operation must not carry a request id".into(),
                    ));
                }
                request.scope.validate()?;
                serde_json::to_value(signet_core::executor::run_read(&mut self.conn, |tx| {
                    tx.with_maintenance_budget(&MaintenanceBudget::default(), |tx| {
                        signet_core::offline_inspect::inspect(tx, &request)
                    })
                })?)
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "offline.vectorInspect" => {
                let request: OfflineVectorInspectRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if envelope_id.is_some() {
                    return Err(signet_core::Error::Invalid(
                        "Read/resource operation must not carry a request id".into(),
                    ));
                }
                request.scope.validate()?;
                serde_json::to_value(signet_core::executor::run_read(&mut self.conn, |tx| {
                    tx.with_maintenance_budget(&MaintenanceBudget::default(), |tx| {
                        signet_core::offline_vector::inspect(tx, &request)
                    })
                })?)
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "offline.importOpen"
            | "offline.importChunk"
            | "offline.importCommit"
            | "offline.importAbort" => self.imports.call(
                &mut self.conn,
                self.epoch,
                op,
                payload,
                envelope_id,
                fingerprint,
            ),
            "offline.importLogChunk" => {
                let request: OfflineImportLogChunkRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.request_id.trim().is_empty()
                    || envelope_id != Some(request.request_id.as_str())
                {
                    return Err(signet_core::Error::Invalid(
                        "Request id disagrees with payload".into(),
                    ));
                }
                request.principal.require_workspace()?;
                time::OffsetDateTime::parse(
                    &request.now,
                    &time::format_description::well_known::Rfc3339,
                )
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.text.len() > MAX_LOG_CHUNK_BYTES {
                    return Err(signet_core::Error::LimitExceeded(
                        "Log chunk exceeds byte cap".into(),
                    ));
                }
                serde_json::to_value(signet_core::executor::run_write(
                    &mut self.conn,
                    self.epoch,
                    Some(&request.request_id),
                    op,
                    fingerprint,
                    &request.now,
                    |tx| {
                        tx.with_maintenance_budget(&MaintenanceBudget::default(), |tx| {
                            signet_core::offline_portable::import_log_chunk(tx, &request)
                        })
                    },
                )?)
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "offline.exportOpen" => {
                let request: OfflineExportOpenRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if envelope_id.is_some() {
                    return Err(signet_core::Error::Invalid(
                        "Read/resource operation must not carry a request id".into(),
                    ));
                }
                request.scope.validate()?;
                request.budget.validate()?;
                serde_json::to_value(self.exports.open(&mut self.conn, &request)?)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "offline.exportClose" => {
                let request: OfflineExportCloseRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if envelope_id.is_some() {
                    return Err(signet_core::Error::Invalid(
                        "Read/resource operation must not carry a request id".into(),
                    ));
                }
                request.scope.validate()?;
                serde_json::to_value(self.exports.close(&request)?)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "index.admissionRepairStep" => {
                let request: IndexAdmissionRepairStepRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.request_id.trim().is_empty()
                    || envelope_id != Some(request.request_id.as_str())
                {
                    return Err(signet_core::Error::Invalid(
                        "Request id disagrees with payload".into(),
                    ));
                }
                request.scope.validate()?;
                request.budget.validate()?;
                time::OffsetDateTime::parse(
                    &request.now,
                    &time::format_description::well_known::Rfc3339,
                )
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                serde_json::to_value(signet_core::executor::run_write(
                    &mut self.conn,
                    self.epoch,
                    Some(&request.request_id),
                    op,
                    fingerprint,
                    &request.now,
                    |tx| {
                        tx.with_maintenance_budget(&request.budget, |tx| {
                            signet_core::offline_vector::admission_repair_step(tx, &request)
                        })
                    },
                )?)
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "integrity.check" => {
                let mut request: IntegrityCheckRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if envelope_id.is_some() {
                    return Err(signet_core::Error::Invalid(
                        "Read/resource operation must not carry a request id".into(),
                    ));
                }
                request.principal.require_workspace()?;
                request.budget.validate_check(&request.mode)?;
                request.budget = request.budget.admitted(admission)?;
                serde_json::to_value(signet_core::executor::run_read(&mut self.conn, |tx| {
                    tx.with_maintenance_budget(&request.budget, |tx| {
                        signet_core::integrity_ops::check(tx, &request)
                    })
                })?)
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "integrity.step" => {
                let request: IntegrityStepRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.request_id.trim().is_empty()
                    || envelope_id != Some(request.request_id.as_str())
                {
                    return Err(signet_core::Error::Invalid(
                        "Request id disagrees with payload".into(),
                    ));
                }
                request.scope.validate()?;
                request.principal.require_workspace()?;
                let slice =
                    signet_core::integrity_ops::IntegritySlice::admit(&request.limits, admission)?;
                let limits = slice.limits.clone();
                time::OffsetDateTime::parse(
                    &request.now,
                    &time::format_description::well_known::Rfc3339,
                )
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                let started = Instant::now();
                let deadline = limits.deadline_ms;
                let reserve = (deadline / 8).max(1);
                let within = |deadline_ms: u64| MaintenanceBudget {
                    deadline_ms: deadline_ms.max(1),
                    ..limits.clone()
                };
                let mut scan = None;
                let read = signet_core::executor::run_read(&mut self.conn, |tx| {
                    tx.with_maintenance_budget(&within(deadline - deadline / 8), |tx| {
                        scan = signet_core::integrity_ops::step_scan(tx, &request, &slice)?;
                        match &scan {
                            Some(scan) => scan.read_result(),
                            None => Ok(()),
                        }
                    })
                });
                if let Err(error) = read
                    && !scan.as_ref().is_some_and(|scan| {
                        scan.witnessed_error(&error) || signet_core::integrity_ops::paused(&error)
                    })
                {
                    return Err(error);
                }
                let left = deadline
                    .saturating_sub(started.elapsed().as_millis().try_into().unwrap_or(u64::MAX));
                let mut commit =
                    |budget: MaintenanceBudget,
                     scan: Option<&signet_core::integrity_ops::StepScan>| {
                        self.in_job(&budget, |instance| {
                            signet_core::executor::run_write(
                                &mut instance.conn,
                                instance.epoch,
                                Some(&request.request_id),
                                op,
                                fingerprint,
                                &request.now,
                                |tx| signet_core::integrity_ops::step_commit(tx, &request, scan),
                            )
                        })
                    };
                let budget = if scan.as_ref().is_some_and(|scan| scan.repairs()) {
                    within(left.saturating_sub(reserve))
                } else {
                    within(left.max(reserve))
                };
                let response = commit(budget, scan.as_ref()).or_else(|error| {
                    match scan.as_ref().and_then(|scan| scan.without_repair(&error)) {
                        Some(checkpoint) => commit(within(reserve), Some(&checkpoint)),
                        None => Err(error),
                    }
                })?;
                serde_json::to_value(response)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "integrity.checkpointGet" => {
                let request: IntegrityCheckpointGetRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if envelope_id.is_some() {
                    return Err(signet_core::Error::Invalid(
                        "Read/resource operation must not carry a request id".into(),
                    ));
                }
                request.principal.require_workspace()?;
                serde_json::to_value(signet_core::executor::run_read(&mut self.conn, |tx| {
                    tx.with_maintenance_budget(&MaintenanceBudget::default(), |tx| {
                        signet_core::integrity_ops::checkpoint_get(tx, &request)
                    })
                })?)
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "integrity.checkpointAttempt" => {
                let request: IntegrityCheckpointAttemptRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.request_id.trim().is_empty()
                    || envelope_id != Some(request.request_id.as_str())
                {
                    return Err(signet_core::Error::Invalid(
                        "Request id disagrees with payload".into(),
                    ));
                }
                request.principal.require_workspace()?;
                time::OffsetDateTime::parse(
                    &request.now,
                    &time::format_description::well_known::Rfc3339,
                )
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                serde_json::to_value(signet_core::executor::run_write(
                    &mut self.conn,
                    self.epoch,
                    Some(&request.request_id),
                    op,
                    fingerprint,
                    &request.now,
                    |tx| {
                        tx.with_maintenance_budget(&MaintenanceBudget::default(), |tx| {
                            signet_core::integrity_ops::checkpoint_attempt(tx, &request)
                        })
                    },
                )?)
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "integrity.checkpointTerminal" => {
                let request: IntegrityCheckpointTerminalRequest =
                    serde_json::from_value(payload)
                        .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.request_id.trim().is_empty()
                    || envelope_id != Some(request.request_id.as_str())
                {
                    return Err(signet_core::Error::Invalid(
                        "Request id disagrees with payload".into(),
                    ));
                }
                request.principal.require_workspace()?;
                time::OffsetDateTime::parse(
                    &request.now,
                    &time::format_description::well_known::Rfc3339,
                )
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                serde_json::to_value(signet_core::executor::run_write(
                    &mut self.conn,
                    self.epoch,
                    request
                        .verification
                        .is_none()
                        .then_some(request.request_id.as_str()),
                    op,
                    fingerprint,
                    &request.now,
                    |tx| {
                        tx.with_maintenance_budget(&MaintenanceBudget::default(), |tx| {
                            signet_core::integrity_ops::checkpoint_terminal(tx, &request)
                        })
                    },
                )?)
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "integrity.checkpointResolveParked" => {
                let request: IntegrityCheckpointResolveParkedRequest =
                    serde_json::from_value(payload)
                        .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.request_id.trim().is_empty()
                    || envelope_id != Some(request.request_id.as_str())
                {
                    return Err(signet_core::Error::Invalid(
                        "Request id disagrees with payload".into(),
                    ));
                }
                request.principal.require_workspace()?;
                request.budget.validate_check(&IntegrityCheckMode::Full)?;
                let window =
                    signet_core::integrity_ops::JobWindow::open(&request.budget, admission)?;
                time::OffsetDateTime::parse(
                    &request.now,
                    &time::format_description::well_known::Rfc3339,
                )
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                let response = self.in_job(&window.job()?, |instance| {
                    signet_core::executor::run_write(
                        &mut instance.conn,
                        instance.epoch,
                        Some(&request.request_id),
                        op,
                        fingerprint,
                        &request.now,
                        |tx| {
                            signet_core::integrity_ops::checkpoint_resolve_parked(
                                tx, &request, &window,
                            )
                        },
                    )
                })?;
                serde_json::to_value(response)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "integrity.fullCheck" => {
                let request: IntegrityFullCheckRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.request_id.trim().is_empty()
                    || envelope_id != Some(request.request_id.as_str())
                {
                    return Err(signet_core::Error::Invalid(
                        "Request id disagrees with payload".into(),
                    ));
                }
                request.principal.require_workspace()?;
                request.budget.validate_check(&IntegrityCheckMode::Full)?;
                let window =
                    signet_core::integrity_ops::JobWindow::open(&request.budget, admission)?;
                signet_core::integrity_ops::attributed(&request.actor, &request.reason)?;
                time::OffsetDateTime::parse(
                    &request.now,
                    &time::format_description::well_known::Rfc3339,
                )
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                let budget = window.scan(&request.budget)?;
                let recorded = signet_core::executor::run_read(&mut self.conn, |tx| {
                    tx.with_maintenance_budget(&budget, |tx| {
                        signet_core::executor::replay::<IntegrityFullCheckResponse>(
                            tx,
                            self.epoch,
                            &request.request_id,
                            op,
                            fingerprint,
                            &request.now,
                        )
                    })
                });
                let recorded = match recorded {
                    Err(error) if signet_core::integrity_ops::damaged(&error) => None,
                    recorded => recorded?,
                };
                if let Some(response) = recorded {
                    return serde_json::to_value(response)
                        .map_err(|e| signet_core::Error::Invalid(e.to_string()));
                }
                let budget = window.scan(&request.budget)?;
                let mut scan = None;
                let read = signet_core::executor::run_read(&mut self.conn, |tx| {
                    tx.with_maintenance_budget(&budget, |tx| {
                        scan = Some(signet_core::integrity_ops::full_check_scan(tx, &budget)?);
                        Ok(())
                    })
                });
                let check = match (read, scan) {
                    (Ok(()), Some(check)) => check,
                    (Err(error), Some(check))
                        if !check.ok && signet_core::integrity_ops::damaged(&error) =>
                    {
                        check
                    }
                    (Err(error), _) => return Err(error),
                    (Ok(()), None) => {
                        return Err(signet_core::Error::Invalid(
                            "Integrity check returned no result".into(),
                        ));
                    }
                };
                let response = if check.ok && matches!(check.phase, IntegrityPhase::Complete) {
                    self.in_job(&window.job()?, |instance| {
                        signet_core::executor::run_write(
                            &mut instance.conn,
                            instance.epoch,
                            Some(&request.request_id),
                            op,
                            fingerprint,
                            &request.now,
                            |tx| {
                                signet_core::integrity_ops::full_check_commit(tx, &request, &check)
                            },
                        )
                    })?
                } else {
                    IntegrityFullCheckResponse {
                        check,
                        cleared_findings: Vec::new(),
                        sweep_restarted: false,
                    }
                };
                serde_json::to_value(response)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "integrity.telemetryRepair" => {
                let request: IntegrityTelemetryRepairRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.request_id.trim().is_empty()
                    || envelope_id != Some(request.request_id.as_str())
                {
                    return Err(signet_core::Error::Invalid(
                        "Request id disagrees with payload".into(),
                    ));
                }
                request.principal.require_workspace()?;
                time::OffsetDateTime::parse(
                    &request.now,
                    &time::format_description::well_known::Rfc3339,
                )
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                let budget = MaintenanceBudget::default().admitted(admission)?;
                let response = self.in_job(&budget, |instance| {
                    signet_core::executor::run_write(
                        &mut instance.conn,
                        instance.epoch,
                        Some(&request.request_id),
                        op,
                        fingerprint,
                        &request.now,
                        |tx| signet_core::integrity_ops::telemetry_repair(tx, &request),
                    )
                })?;
                serde_json::to_value(response)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "recovery.agentPurgeCheckpoints" | "recovery.agentPurgeRetryPlan" => {
                if envelope_id.is_some() {
                    return Err(signet_core::Error::Invalid(
                        "Purge checkpoint reads do not accept a request ID".into(),
                    ));
                }
                let budget = MaintenanceBudget::default().admitted(admission)?;
                self.in_job(&budget, |instance| {
                    signet_core::executor::run_read(&mut instance.conn, |tx| {
                        use signet_core::agent_removal::{
                            AgentPurgeRecoveryRead, AgentPurgeRetryRead, recovery_checkpoints,
                            retry_plan,
                        };
                        let invalid = |error: serde_json::Error| {
                            signet_core::Error::Invalid(error.to_string())
                        };
                        if op == "recovery.agentPurgeCheckpoints" {
                            let request: AgentPurgeRecoveryRead =
                                serde_json::from_value(payload).map_err(invalid)?;
                            serde_json::to_value(recovery_checkpoints(tx, &request)?)
                                .map_err(invalid)
                        } else {
                            let request: AgentPurgeRetryRead =
                                serde_json::from_value(payload).map_err(invalid)?;
                            time::OffsetDateTime::parse(
                                &request.now,
                                &time::format_description::well_known::Rfc3339,
                            )
                            .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                            serde_json::to_value(retry_plan(tx, &request)?).map_err(invalid)
                        }
                    })
                })
            }
            "recovery.startupStep" => {
                let request: RecoveryStartupStepRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.request_id.trim().is_empty()
                    || envelope_id != Some(request.request_id.as_str())
                {
                    return Err(signet_core::Error::Invalid(
                        "Request id disagrees with payload".into(),
                    ));
                }
                request.principal.require_workspace()?;
                time::OffsetDateTime::parse(
                    &request.now,
                    &time::format_description::well_known::Rfc3339,
                )
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.recovery_epoch != self.epoch || self.epoch == 0 {
                    return Err(signet_core::Error::StaleEpoch {
                        expected: request.recovery_epoch,
                        actual: Some(self.epoch),
                    });
                }
                if request.limit == 0 || request.limit > MAX_PAGE_ROWS {
                    return Err(signet_core::Error::Invalid(
                        "Recovery page exceeds row cap".into(),
                    ));
                }
                serde_json::to_value(signet_core::executor::run_write(
                    &mut self.conn,
                    self.epoch,
                    Some(&request.request_id),
                    op,
                    fingerprint,
                    &request.now,
                    |tx| {
                        tx.with_maintenance_budget(&MaintenanceBudget::default(), |tx| {
                            signet_core::startup_recovery::startup_step(tx, &request)
                        })
                    },
                )?)
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "telemetry.cliEnqueue" => {
                let request: TelemetryCliEnqueueRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.request_id.trim().is_empty()
                    || envelope_id != Some(request.request_id.as_str())
                {
                    return Err(signet_core::Error::Invalid(
                        "Request id disagrees with payload".into(),
                    ));
                }
                request.principal.require_workspace()?;
                time::OffsetDateTime::parse(
                    &request.now,
                    &time::format_description::well_known::Rfc3339,
                )
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.max_pending == 0 || request.max_pending > MAX_TELEMETRY_PENDING {
                    return Err(signet_core::Error::Invalid(
                        "Telemetry pending exceeds row cap".into(),
                    ));
                }
                serde_json::to_value(signet_core::executor::run_write(
                    &mut self.conn,
                    self.epoch,
                    Some(&request.request_id),
                    op,
                    fingerprint,
                    &request.now,
                    |tx| {
                        tx.with_maintenance_budget(&MaintenanceBudget::default(), |tx| {
                            signet_core::cli_telemetry::enqueue(tx, &request)
                        })
                    },
                )?)
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "telemetry.cliClaim" => {
                let request: TelemetryCliClaimRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.request_id.trim().is_empty()
                    || envelope_id != Some(request.request_id.as_str())
                {
                    return Err(signet_core::Error::Invalid(
                        "Request id disagrees with payload".into(),
                    ));
                }
                request.principal.require_workspace()?;
                time::OffsetDateTime::parse(
                    &request.now,
                    &time::format_description::well_known::Rfc3339,
                )
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.limit == 0 || request.limit > MAX_TELEMETRY_CLAIM {
                    return Err(signet_core::Error::Invalid(
                        "Telemetry claim exceeds row cap".into(),
                    ));
                }
                serde_json::to_value(signet_core::executor::run_write(
                    &mut self.conn,
                    self.epoch,
                    Some(&request.request_id),
                    op,
                    fingerprint,
                    &request.now,
                    |tx| {
                        tx.with_maintenance_budget(&MaintenanceBudget::default(), |tx| {
                            signet_core::cli_telemetry::claim(tx, &request)
                        })
                    },
                )?)
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "telemetry.cliFinish" => {
                let request: TelemetryCliFinishRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if request.request_id.trim().is_empty()
                    || envelope_id != Some(request.request_id.as_str())
                {
                    return Err(signet_core::Error::Invalid(
                        "Request id disagrees with payload".into(),
                    ));
                }
                request.principal.require_workspace()?;
                time::OffsetDateTime::parse(
                    &request.now,
                    &time::format_description::well_known::Rfc3339,
                )
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                serde_json::to_value(signet_core::executor::run_write(
                    &mut self.conn,
                    self.epoch,
                    Some(&request.request_id),
                    op,
                    fingerprint,
                    &request.now,
                    |tx| {
                        tx.with_maintenance_budget(&MaintenanceBudget::default(), |tx| {
                            signet_core::cli_telemetry::finish(tx, &request)
                        })
                    },
                )?)
                .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            "storage.snapshot" => {
                let request: StorageSnapshotRequest = serde_json::from_value(payload)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))?;
                if envelope_id.is_some() {
                    return Err(signet_core::Error::Invalid(
                        "Read/resource operation must not carry a request id".into(),
                    ));
                }
                serde_json::to_value(crate::snapshot::snapshot(self.conn.inner_mut(), &request)?)
                    .map_err(|e| signet_core::Error::Invalid(e.to_string()))
            }
            _ => Err(signet_core::Error::Invalid(
                "Unknown maintenance operation".into(),
            )),
        }
    }

    pub fn queue_call(
        &mut self,
        request: signet_core::queue::QueueRequest,
        op: &str,
        fingerprint: &str,
        now: &str,
    ) -> Result<signet_core::queue::QueueResponse> {
        let id = request.request_id().map(str::to_owned);
        if let Some(id) = id {
            let queue = &self.queue;
            let mut staged = None;
            let result = signet_core::executor::run_write(
                &mut self.conn,
                self.epoch,
                Some(&id),
                op,
                fingerprint,
                now,
                |_| {
                    let mut next = queue.clone();
                    let result = next.apply(request)?;
                    staged = Some(next);
                    Ok(result)
                },
            )?;
            if let Some(next) = staged {
                self.queue = next;
            }
            Ok(result)
        } else {
            signet_core::executor::run_read(&mut self.conn, |_| self.queue.clone().apply(request))
        }
    }

    pub fn shard_call(
        &mut self,
        op: &str,
        request: &signet_core::shard_ops::Request,
        fingerprint: &str,
    ) -> Result<serde_json::Value> {
        signet_core::executor::run_write(
            &mut self.conn,
            self.epoch,
            Some(&request.request_id),
            op,
            fingerprint,
            &request.now,
            |tx| tx.shard(op, request),
        )
    }
    pub fn vector_state(&mut self, projection: &str) -> Result<serde_json::Value> {
        signet_core::executor::run_read(&mut self.conn, |tx| tx.vector_state(projection))
    }
    pub fn offline_store(
        &mut self,
        operation: &str,
        request: &signet_core::offline_store::OfflineStoreRequest,
        fingerprint: &str,
    ) -> Result<serde_json::Value> {
        let mutation = signet_core::offline_store::mutates(operation).ok_or_else(|| {
            signet_core::Error::Invalid(format!("Unknown offline store operation: {operation}"))
        })?;
        if mutation {
            self.guard_maintenance(|instance| {
                signet_core::executor::run_write(
                    &mut instance.conn,
                    instance.epoch,
                    Some(&request.request_id),
                    &format!("offline_store.{operation}"),
                    fingerprint,
                    &request.now,
                    |tx| tx.offline_store(operation, request),
                )
            })
        } else {
            signet_core::executor::run_read(&mut self.conn, |tx| {
                tx.offline_store(operation, request)
            })
        }
    }

    pub fn core(&mut self, op: &str, payload: rmpv::Value) -> Result<rmpv::Value> {
        if op == "domain.parent" && self.conn.is_autocommit() {
            return Err(signet_core::Error::Invalid(
                "Domain helper requires an active parent transaction".into(),
            ));
        }
        let own = if crate::helpers::mutates(op) {
            self.start("CORE", false)?
        } else {
            StatementStart::Read
        };
        let result = crate::helpers::call(Some(&mut self.conn), op, &payload);
        self.finish(own, result)
    }

    pub fn status(&mut self) -> Result<Status> {
        let schema_version = signet_core::migrations::runner::current_version(&mut self.conn)?;
        Ok(Status {
            schema_version,
            latest_version: latest_version(),
            epoch: self.epoch,
            sqlite_version: Sqlite::sqlite_version(),
            sqlite_vec_version: self
                .conn
                .query("SELECT vec_version() version", signet_core::Params::None)?
                .first("version")
                .and_then(signet_core::Value::as_str)
                .ok_or_else(|| {
                    signet_core::Error::Invalid("Bundled sqlite-vec is unavailable".into())
                })?
                .to_owned(),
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
        self.guard_maintenance(|instance| instance.write_legacy_schema(operation, now))
    }

    fn write_legacy_schema(&mut self, operation: &str, now: &str) -> Result<Vec<u8>> {
        use signet_core::migrations::legacy;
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
        self.guard_maintenance(|instance| instance.migrate_guarded(target, now, progress))
    }

    fn migrate_guarded(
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
        signet_core::migrations::runner::check_compatibility(&mut self.conn)?;
        if self.repair && self.epoch == 0 && target.is_none() {
            let check = Box::new(self.conn.inner().owner_check());
            crate::maintenance_io::run(check, || {
                policy::configure(&mut self.conn, false, self.network_filesystem, false)
            })?;
        }
        if self.epoch != 0 {
            signet_core::ordering::check_epoch(&mut self.conn, self.epoch)?;
        }
        let start = Instant::now();
        use signet_core::migrations::runner::{self, Phase, Progress};
        use std::cell::{Cell, RefCell};
        let current = RefCell::new(None::<Progress>);
        let ticks = Cell::new(0);
        let report = RefCell::new(progress);
        let outcome = Sqlite::with_migration_progress(
            &mut self.conn,
            || {
                if let Some(event) = current.borrow_mut().as_mut() {
                    ticks.set(ticks.get() + 1);
                    event.completed_operations += 1;
                    report.borrow_mut()(event.clone());
                }
            },
            |conn| {
                runner::run(
                    conn,
                    target,
                    &mut |mut event| {
                        event.completed_operations += ticks.get();
                        if event.phase == Phase::Complete {
                            current.replace(None);
                            ticks.set(0);
                        } else {
                            current.replace(Some(event.clone()));
                        }
                        report.borrow_mut()(event);
                    },
                    &|| runner::Instant {
                        timestamp: now.to_owned(),
                        monotonic_ms: start.elapsed().as_millis() as i64,
                    },
                )
            },
        )?;
        if target.is_none() && self.epoch == 0 {
            policy::install_authority_epoch(&mut self.conn)?;
            self.epoch = signet_core::ordering::acquire_epoch(&mut self.conn, "native", now)?;
        }
        Ok(outcome)
    }

    pub fn cursor(&mut self, sql: &str, params: Params<'_>) -> Result<u64> {
        self.admit_maintenance(sql)?;
        if maintenance_write(sql) {
            return Err(signet_core::Error::Invalid(
                "Maintenance requires a non-streaming statement".into(),
            ));
        }
        self.conn.inner_mut().cursor(sql, params)
    }
    pub fn cursor_next<R>(
        &mut self,
        id: u64,
        visit: impl FnOnce(Option<crate::storage::RowView<'_>>) -> Result<R>,
    ) -> Result<R> {
        self.conn.inner_mut().cursor_next(id, visit)
    }
    pub fn cursor_close(&mut self, id: u64) {
        self.conn.inner_mut().cursor_close(id);
    }

    pub fn retain(&mut self, sql: &str) -> Result<u64> {
        self.admit_maintenance(sql)?;
        self.conn.inner_mut().retain(sql)
    }
    pub fn retained_metadata(&self, id: u64) -> Result<(bool, Vec<Option<String>>, Vec<String>)> {
        self.conn.inner().retained_metadata(id)
    }
    pub fn finalize(&mut self, id: u64) {
        self.conn.inner_mut().finalize(id);
    }

    pub fn retained_execute(
        &mut self,
        id: u64,
        sql: &str,
        params: Params<'_>,
        readonly: bool,
    ) -> Result<Changes> {
        self.execute_statement(sql, readonly, |instance| {
            instance.conn.invalidate_for_sql(sql);
            instance.conn.inner_mut().retained_execute(id, params)
        })
    }

    pub fn retained_each(
        &mut self,
        id: u64,
        sql: &str,
        params: Params<'_>,
        readonly: bool,
        visit: impl FnMut(crate::storage::RowView<'_>) -> Result<bool>,
    ) -> Result<()> {
        self.execute_statement(sql, readonly, |instance| {
            if !readonly {
                instance.conn.invalidate_for_sql(sql);
            }
            instance.conn.inner_mut().retained_each(id, params, visit)
        })
    }

    pub fn retire_writes(&mut self) -> Result<()> {
        self.conn.inner_mut().retire_writes()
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
            statement
                .column_names()
                .into_iter()
                .map(str::to_owned)
                .collect(),
        ))
    }

    fn start(&mut self, sql: &str, readonly: bool) -> Result<StatementStart> {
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
            if self.readonly
                && keyword == "VACUUM"
                && first_keyword(sql_head(sql).get(6..).unwrap_or_default()) == "INTO"
            {
                self.conn.execute_batch("PRAGMA query_only=OFF")?;
                return Ok(StatementStart::Snapshot);
            }
            return Ok(StatementStart::Read);
        }
        if readonly || self.epoch == 0 || self.checked || self.conn.inner().writes_retired() {
            return Ok(StatementStart::Read);
        }
        if matches!(
            keyword.as_str(),
            "BEGIN" | "COMMIT" | "END" | "ROLLBACK" | "SAVEPOINT" | "RELEASE"
        ) {
            return Ok(StatementStart::Read);
        }
        let own = self.conn.is_autocommit();
        if own {
            self.conn.execute_batch("BEGIN IMMEDIATE")?;
        }
        if !self.checked {
            if let Err(error) = signet_core::ordering::check_epoch(&mut self.conn, self.epoch) {
                self.checked = false;
                return Err(if own {
                    self.rollback_error(error)
                } else {
                    error
                });
            }
            self.checked = true;
        }
        Ok(if own {
            StatementStart::Write
        } else {
            StatementStart::Read
        })
    }

    fn rollback_error(&mut self, cause: signet_core::Error) -> signet_core::Error {
        self.checked = false;
        if !self.conn.is_autocommit()
            && let Err(rollback) = self.conn.execute_batch("ROLLBACK")
        {
            return signet_core::Error::Rollback {
                cause: Box::new(cause),
                rollback: Box::new(rollback),
            };
        }
        cause
    }

    fn finish<T>(&mut self, started: StatementStart, result: Result<T>) -> Result<T> {
        if matches!(started, StatementStart::Snapshot) {
            self.conn.execute_batch("PRAGMA query_only=ON")?;
            return result;
        }
        let result = if matches!(started, StatementStart::Write) {
            match result {
                Ok(value) => match self.conn.execute_batch("COMMIT") {
                    Ok(()) => Ok(value),
                    Err(error) => Err(self.rollback_error(error)),
                },
                Err(error) => Err(self.rollback_error(error)),
            }
        } else {
            result
        };
        if self.conn.is_autocommit() {
            self.checked = false;
        }
        result
    }

    pub fn execute(&mut self, sql: &str, params: Params<'_>, readonly: bool) -> Result<Changes> {
        self.execute_statement(sql, readonly, |instance| instance.conn.execute(sql, params))
    }

    fn admit_maintenance(&self, sql: &str) -> Result<()> {
        if maintenance_write(sql) {
            self.conn.inner().require_live_owner()?;
        }
        Ok(())
    }

    fn guard_maintenance<T>(&mut self, run: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        let guarded = self.conn.inner_mut().begin_guarded_maintenance()?;
        let result = run(self);
        self.conn
            .inner_mut()
            .end_guarded_maintenance(guarded, result)
    }

    fn execute_statement<T>(
        &mut self,
        sql: &str,
        readonly: bool,
        run: impl FnOnce(&mut Self) -> Result<T>,
    ) -> Result<T> {
        let guarded = if maintenance_write(sql) {
            self.conn.inner_mut().begin_guarded_maintenance()?
        } else {
            false
        };
        let start = self.start(sql, readonly);
        let start = match start {
            Ok(start) => start,
            Err(error) => {
                return self
                    .conn
                    .inner_mut()
                    .end_guarded_maintenance(guarded, Err(error));
            }
        };
        let result = if guarded && (first_keyword(sql) == "VACUUM" || nontransactional_pragma(sql))
        {
            crate::maintenance_io::run(Box::new(self.conn.inner().owner_check()), || run(self))
        } else {
            run(self)
        };
        let result = self
            .conn
            .inner_mut()
            .end_guarded_maintenance(guarded, result);
        self.finish(start, result)
    }

    pub fn exec(&mut self, sql: &str) -> Result<()> {
        let source = std::ffi::CString::new(sql)
            .map_err(|error| signet_core::Error::Invalid(error.to_string()))?;
        let mut offset = 0;
        while offset < sql.len() {
            self.admit_maintenance(&sql[offset..])?;
            let length = self.conn.inner_mut().statement_prefix(&source, offset)?;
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
    if options.join_epoch.is_some()
        && (options.lock != Some(Lock::External)
            || options.repair
            || options.readonly
            || options.defer_migrations
            || options.target_version.is_some())
    {
        return Err(signet_core::Error::Invalid(
            "Epoch join requires an external-lock writable open without repair or migration".into(),
        ));
    }
    if options.require_workspace_lock && path == ":memory:" {
        return Err(signet_core::Error::Invalid(
            "A workspace lock requires a file-backed database".into(),
        ));
    }
    if options.require_workspace_lock && options.lock == Some(Lock::External) {
        return Err(signet_core::Error::Invalid(
            "requireWorkspaceLock cannot use an external lock".into(),
        ));
    }
    if options.repair_write
        && (!options.repair
            || options.readonly
            || options.defer_migrations
            || options.lock == Some(Lock::External))
    {
        return Err(signet_core::Error::Invalid(
            "repairWrite requires a file-locked writable repair open".into(),
        ));
    }
    if options.bind_to_parent.is_none() && options.retirement_path.is_some() {
        return Err(signet_core::Error::Invalid(
            "Owner retirement path requires a parent-bound connection".into(),
        ));
    }
    let mut conn = Sqlite::open_with_owner_io(
        path,
        options.readonly,
        options.lock == Some(Lock::External),
        options.create.unwrap_or(!options.repair_write),
        options.require_workspace_lock,
        options.bind_to_parent.is_some(),
    )?;
    conn.check_migration_compatibility()?;
    if let Some(expected) = options.bind_to_parent {
        conn.bind_maintenance_to_parent(expected, options.retirement_path.clone())?;
    }
    if let Some(epoch) = options.join_epoch {
        signet_core::ordering::check_epoch(&mut conn, epoch)?;
    }
    signet_core::migrations::configure_evidence_purge_connection(&mut conn)?;
    let check = Box::new(conn.owner_check());
    crate::maintenance_io::run(check, || {
        policy::configure(
            &mut conn,
            options.readonly,
            options.network_filesystem,
            options.repair,
        )
    })?;
    if !options.repair {
        conn.register_search_functions()?;
    }
    if options.join_epoch.is_some() && !options.network_filesystem {
        conn.execute_batch("PRAGMA synchronous=NORMAL")?;
    }
    let start = Instant::now();
    let now = options.now.as_str();
    time::OffsetDateTime::parse(now, &time::format_description::well_known::Rfc3339)
        .map_err(|error| signet_core::Error::Invalid(error.to_string()))?;
    let migration = if options.repair
        || options.readonly
        || options.defer_migrations
        || options.join_epoch.is_some()
    {
        signet_core::migrations::runner::Outcome {
            from_version: 0,
            to_version: 0,
            applied: Vec::new(),
            repaired_versions: Vec::new(),
        }
    } else {
        use signet_core::migrations::legacy::{self, SchemaType};
        if matches!(
            legacy::detect_schema(&mut conn).schema_type,
            SchemaType::Python | SchemaType::CliV1
        ) {
            conn.execute_batch("BEGIN IMMEDIATE")?;
            let converted = legacy::ensure_unified_schema(&mut conn, now);
            if !converted.errors.is_empty() {
                conn.execute_batch("ROLLBACK")?;
                return Err(signet_core::Error::Invalid(converted.errors.join("; ")));
            }
            conn.execute_batch("COMMIT")?;
        }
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
    if options.join_epoch.is_some() {
        return Err(signet_core::Error::Invalid(
            "Epoch join is only valid when opening a connection".into(),
        ));
    }
    let (conn, outcome, _) = prepare(path, &options)?;
    drop(conn);
    Ok(outcome)
}
fn maintenance_write(sql: &str) -> bool {
    match first_keyword(sql).as_str() {
        "VACUUM" | "ANALYZE" | "REINDEX" => true,
        "PRAGMA" => {
            let (name, argument) = pragma_head(sql);
            match name.to_ascii_lowercase().as_str() {
                "wal_checkpoint" | "incremental_vacuum" | "optimize" => true,
                "journal_mode" | "auto_vacuum" | "application_id" | "user_version"
                | "schema_version" | "default_cache_size" | "page_size" | "max_page_count" => {
                    sql_head(argument).starts_with(['=', '('])
                }
                _ => false,
            }
        }
        _ => false,
    }
}

fn nontransactional_pragma(sql: &str) -> bool {
    let (name, _) = pragma_head(sql);
    name.eq_ignore_ascii_case("journal_mode") || name.eq_ignore_ascii_case("wal_checkpoint")
}

fn pragma_head(sql: &str) -> (&str, &str) {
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
    if let Some(remaining) = sql_head(remaining).strip_prefix('.') {
        word(remaining)
    } else {
        (name, remaining)
    }
}

fn sql_head(mut sql: &str) -> &str {
    loop {
        sql = sql.trim_start_matches(|c: char| c.is_whitespace() || c == ';' || c == '\u{feff}');
        if let Some(rest) = sql.strip_prefix("--") {
            sql = rest.split_once('\n').map_or("", |(_, tail)| tail);
        } else if let Some(rest) = sql.strip_prefix("/*") {
            sql = rest.split_once("*/").map_or("", |(_, tail)| tail);
        } else {
            return sql;
        }
    }
}
pub fn validate_pragma(input: &str) -> Result<()> {
    let pattern = regex::Regex::new(r#"(?ix)^\s*[a-z_][a-z0-9_]*(?:\s*\.\s*[a-z_][a-z0-9_]*)?\s*(?:(?:=\s*|\(\s*)(?:[+-]?[0-9]+|[a-z_][a-z0-9_]*|'(?:[^']|'')*'|"(?:[^"]|"")*")\s*\)?)?\s*$"#).map_err(|error| signet_core::Error::Invalid(error.to_string()))?;
    if !pattern.is_match(input) {
        return Err(signet_core::Error::Invalid(
            "Invalid PRAGMA argument".into(),
        ));
    }
    Ok(())
}
