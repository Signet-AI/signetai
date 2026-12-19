use signet_core::{Connection, Error, Result, executor, maintenance_contract::*};
use std::time::{Duration, Instant};

struct Resource {
    id: String,
    principal: String,
    target: Option<String>,
    created: Instant,
    last_used: Instant,
    totals: OfflineImportBundleResponse,
}

pub struct Imports {
    allowed: bool,
    resource: Option<Resource>,
    clock: crate::instance::ResourceClock,
}

fn decode<T: serde::de::DeserializeOwned>(payload: serde_json::Value) -> Result<T> {
    serde_json::from_value(payload).map_err(|e| Error::Invalid(e.to_string()))
}

fn encode(value: impl serde::Serialize) -> Result<serde_json::Value> {
    serde_json::to_value(value).map_err(|e| Error::Invalid(e.to_string()))
}

fn principal(value: &MaintenancePrincipal) -> Result<String> {
    value.require_workspace()?;
    serde_json::to_string(value).map_err(|e| Error::Invalid(e.to_string()))
}

fn request_id<'a>(payload: &'a str, envelope: Option<&str>) -> Result<&'a str> {
    if payload.trim().is_empty() || envelope != Some(payload) {
        return Err(Error::Invalid("Request id disagrees with payload".into()));
    }
    Ok(payload)
}

impl Imports {
    pub fn new(allowed: bool, clock: crate::instance::ResourceClock) -> Self {
        Self {
            allowed,
            clock,
            resource: None,
        }
    }

    pub fn abort(&mut self, conn: &mut dyn Connection) -> Result<()> {
        if self.resource.take().is_some() && !conn.is_autocommit() {
            conn.execute_batch("ROLLBACK")?;
        }
        Ok(())
    }

    pub fn admit(&mut self, conn: &mut dyn Connection, op: &str) -> Result<()> {
        if let Some(resource) = &self.resource {
            if (self.clock)().saturating_duration_since(resource.last_used)
                >= Duration::from_secs(300)
                || (self.clock)().saturating_duration_since(resource.created)
                    >= Duration::from_secs(21600)
            {
                self.abort(conn)?;
                return Err(Error::SnapshotExpired);
            }
            if !matches!(
                op,
                "offline.importChunk" | "offline.importCommit" | "offline.importAbort"
            ) {
                return Err(Error::Invalid(
                    "An offline import transaction is active".into(),
                ));
            }
        }
        Ok(())
    }

    fn resource(&mut self, id: &str, identity: &str) -> Result<&mut Resource> {
        self.resource
            .as_mut()
            .filter(|r| r.id == id && r.principal == identity)
            .ok_or_else(|| Error::Invalid("Unknown import resource or principal".into()))
    }

    pub fn call(
        &mut self,
        conn: &mut dyn Connection,
        epoch: u64,
        op: &str,
        payload: serde_json::Value,
        envelope: Option<&str>,
        fingerprint: &str,
    ) -> Result<serde_json::Value> {
        if !self.allowed || epoch == 0 {
            return Err(Error::Invalid(
                "Bundle import requires an initialized offline workspace lock".into(),
            ));
        }
        match op {
            "offline.importOpen" => {
                let request: OfflineImportOpenRequest = decode(payload)?;
                if envelope.is_some() || self.resource.is_some() {
                    return Err(Error::Invalid(
                        "Import resource already open or unexpected request id".into(),
                    ));
                }
                let identity = principal(&request.principal)?;
                if request
                    .target_agent_id
                    .as_ref()
                    .is_some_and(|id| id.trim().is_empty() || id.contains('\0'))
                {
                    return Err(Error::Invalid("Invalid target agent".into()));
                }
                let mut entropy = [0_u8; 32];
                getrandom::fill(&mut entropy)
                    .map_err(|_| Error::Invalid("Import entropy unavailable".into()))?;
                let id: String = entropy.iter().map(|byte| format!("{byte:02x}")).collect();
                executor::run_write(conn, epoch, None, op, fingerprint, &request.now, |tx| {
                    tx.with_maintenance_budget(&MaintenanceBudget::default(), |tx| {
                        signet_core::offline_portable::restore_admission(tx, &request.principal)
                    })
                })?;
                self.resource = Some(Resource {
                    id: id.clone(),
                    principal: identity,
                    target: request.target_agent_id,
                    created: (self.clock)(),
                    last_used: (self.clock)(),
                    totals: OfflineImportBundleResponse {
                        embeddings_restored: 0,
                        embeddings_skipped: 0,
                        memories_imported: 0,
                        memories_skipped: 0,
                        entities_imported: 0,
                        relations_imported: 0,
                    },
                });
                encode(OfflineImportOpenResponse { import_id: id })
            }
            "offline.importChunk" => {
                let request: OfflineImportChunkRequest = decode(payload)?;
                let id = request_id(&request.request_id, envelope)?;
                let identity = principal(&request.principal)?;
                let result = executor::run_write(
                    conn,
                    epoch,
                    Some(id),
                    op,
                    fingerprint,
                    &request.now,
                    |tx| {
                        let resource = self.resource(&request.import_id, &identity)?;
                        if resource.target != request.target_agent_id {
                            return Err(Error::Invalid("Import target agent changed".into()));
                        }
                        let result = tx
                            .with_maintenance_budget(&MaintenanceBudget::default(), |tx| {
                                signet_core::offline_portable::import_chunk(tx, &request)
                            })?;
                        resource.totals.embeddings_restored += result.embeddings_restored;
                        resource.totals.embeddings_skipped += result.embeddings_skipped;
                        resource.totals.memories_imported += result.memories_imported;
                        resource.totals.memories_skipped += result.memories_skipped;
                        resource.totals.entities_imported += result.entities_imported;
                        resource.totals.relations_imported += result.relations_imported;
                        Ok(result)
                    },
                )?;
                if let Some(resource) = self.resource.as_mut() {
                    resource.last_used = (self.clock)();
                }
                encode(result)
            }
            "offline.importCommit" => {
                let request: OfflineImportCommitRequest = decode(payload)?;
                let id = request_id(&request.request_id, envelope)?;
                let identity = principal(&request.principal)?;
                let result = executor::run_write(
                    conn,
                    epoch,
                    Some(id),
                    op,
                    fingerprint,
                    &request.now,
                    |_| Ok(self.resource(&request.import_id, &identity)?.totals.clone()),
                )?;
                self.resource = None;
                encode(result)
            }
            "offline.importAbort" => {
                let request: OfflineImportAbortRequest = decode(payload)?;
                if envelope.is_some() {
                    return Err(Error::Invalid(
                        "Import abort must not carry a request id".into(),
                    ));
                }
                let identity = principal(&request.principal)?;
                if self.resource.is_some() {
                    self.resource(&request.import_id, &identity)?;
                }
                self.abort(conn)?;
                encode(OfflineImportAbortResponse { aborted: true })
            }
            _ => Err(Error::Invalid("Unknown import operation".into())),
        }
    }
}
