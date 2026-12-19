use crate::Sqlite;
use sha2::{Digest, Sha256};
use signet_core::{Connection, Error, Params, Result, Value, maintenance_contract::*};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

struct Resource {
    scope: String,
    fingerprint: signet_core::isolation_contract::ScopeFingerprint,
    principal: String,
    client_nonce: Option<String>,
    created: Instant,
    last_used: Instant,
    conn: Sqlite,
    progress: HashMap<Option<String>, usize>,
}

struct Registry {
    clock: crate::instance::ResourceClock,
    resources: HashMap<String, Resource>,
}

impl Registry {
    fn remove(&mut self, token: &str) -> Result<()> {
        if let Some(mut resource) = self.resources.remove(token) {
            resource.conn.execute_batch("ROLLBACK")?;
        }
        Ok(())
    }

    fn expire(&mut self) -> Result<()> {
        let tokens: Vec<_> = self
            .resources
            .iter()
            .filter(|(_, r)| {
                (self.clock)().saturating_duration_since(r.last_used) >= Duration::from_secs(300)
                    || (self.clock)().saturating_duration_since(r.created)
                        >= Duration::from_secs(21600)
            })
            .map(|(id, _)| id.clone())
            .collect();
        let mut failure = None;
        for token in tokens {
            if let Err(error) = self.remove(&token) {
                failure = Some(error);
            }
        }
        failure.map_or(Ok(()), Err)
    }
}

pub struct Exports {
    clock: crate::instance::ResourceClock,
    path: String,
    allow_rollback: bool,
    workspace: String,
    secret: String,
    generation: String,
    registry: Arc<Mutex<Registry>>,
    sweeper: Option<(mpsc::Sender<()>, JoinHandle<()>)>,
}

fn identity(scope: &MaintenanceScope, client_nonce: Option<&str>) -> Result<(String, String)> {
    if client_nonce.is_some_and(|nonce| nonce.is_empty() || nonce.len() > 128) {
        return Err(Error::Invalid("Invalid export client nonce".into()));
    }
    scope.validate()?;
    let principal = match scope {
        MaintenanceScope::WorkspaceBackup { principal, .. }
        | MaintenanceScope::Agent { principal, .. } => principal,
    };
    if matches!(scope, MaintenanceScope::WorkspaceBackup { .. }) {
        principal.require_workspace()?;
    }
    Ok((
        serde_json::to_string(&(scope, client_nonce)).map_err(|e| Error::Invalid(e.to_string()))?,
        serde_json::to_string(principal).map_err(|e| Error::Invalid(e.to_string()))?,
    ))
}

fn scope_fingerprint(
    live: &mut dyn Connection,
    scope: &MaintenanceScope,
) -> Result<signet_core::isolation_contract::ScopeFingerprint> {
    signet_core::executor::run_read(live, |tx| {
        signet_core::isolation_scope::scope_fingerprint_in_tx(tx, scope)
    })
}

fn random() -> Result<String> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|_| Error::Invalid("Export resource entropy unavailable".into()))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

impl Exports {
    pub fn new(
        path: &str,
        allow_rollback: bool,
        clock: crate::instance::ResourceClock,
    ) -> Result<Self> {
        let path = if path == ":memory:" {
            path.to_owned()
        } else {
            Path::new(path)
                .canonicalize()
                .map_err(|e| Error::Invalid(e.to_string()))?
                .to_str()
                .ok_or_else(|| Error::Invalid("Database path must be UTF-8".into()))?
                .to_owned()
        };
        let workspace = format!("{:x}", Sha256::digest(path.as_bytes()));
        Ok(Self {
            clock: Arc::clone(&clock),
            path,
            allow_rollback,
            workspace,
            secret: random()?,
            generation: random()?.chars().take(32).collect(),
            registry: Arc::new(Mutex::new(Registry {
                clock,
                resources: HashMap::new(),
            })),
            sweeper: None,
        })
    }

    fn prefix(&self, scope: &str) -> String {
        format!("{:x}", Sha256::digest(format!("{}:{scope}", self.secret)))
    }

    fn validate_token(&self, scope: &str, token: &str) -> Result<()> {
        let parts: Vec<_> = token.split(':').collect();
        if parts.len() != 4
            || parts.iter().enumerate().any(|(index, part)| {
                part.len() != if index == 1 { 32 } else { 64 }
                    || !part.bytes().all(|v| v.is_ascii_hexdigit())
            })
            || parts[0] != self.workspace
        {
            return Err(Error::Invalid("unknown export token".into()));
        }
        if parts[1] != self.generation {
            return Err(Error::RestartRequired);
        }
        if parts[2] != self.prefix(&format!("{scope}:{}", parts[3])) {
            return Err(Error::Invalid("unknown export token".into()));
        }
        Ok(())
    }

    fn registry(&self) -> Result<MutexGuard<'_, Registry>> {
        self.registry
            .lock()
            .map_err(|_| Error::Invalid("Export registry unavailable".into()))
    }

    fn start_sweeper(&mut self) -> Result<()> {
        if self.sweeper.is_some() {
            return Ok(());
        }
        let registry = Arc::clone(&self.registry);
        let (stop, receiver) = mpsc::channel();
        let task = std::thread::Builder::new()
            .name("core-export-expiry".into())
            .spawn(move || {
                while matches!(
                    receiver.recv_timeout(Duration::from_millis(500)),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) {
                    let Ok(mut registry) = registry.lock() else {
                        eprintln!("Warning: export expiry registry unavailable");
                        break;
                    };
                    if let Err(error) = registry.expire() {
                        eprintln!("Warning: export expiry cleanup failed: {error}");
                    }
                }
            })
            .map_err(|e| Error::Invalid(e.to_string()))?;
        self.sweeper = Some((stop, task));
        Ok(())
    }

    pub fn open(
        &mut self,
        live: &mut dyn Connection,
        request: &OfflineExportOpenRequest,
    ) -> Result<OfflineExportOpenResponse> {
        if self.path == ":memory:" {
            return Err(Error::Invalid(
                "Export snapshots require a file-backed workspace".into(),
            ));
        }
        let created = (self.clock)();
        let (scope, principal) = identity(&request.scope, request.client_nonce.as_deref())?;
        request.budget.validate()?;
        let now = time::OffsetDateTime::parse(
            &request.now,
            &time::format_description::well_known::Rfc3339,
        )
        .map_err(|e| Error::Invalid(e.to_string()))?;
        self.start_sweeper()?;
        let mut registry = self.registry()?;
        registry.expire()?;
        let principal_resources: Vec<_> = registry
            .resources
            .values()
            .filter(|r| r.principal == principal)
            .collect();
        if registry.resources.len() >= 64
            || principal_resources.len() >= MAX_EXPORT_SNAPSHOTS_PER_PRINCIPAL
            || principal_resources
                .iter()
                .any(|r| r.client_nonce == request.client_nonce)
        {
            return Err(Error::LimitExceeded(
                "Export resource concurrency limit reached".into(),
            ));
        }
        let fingerprint = scope_fingerprint(live, &request.scope)?;
        let mut conn = Sqlite::open(&self.path, true, false, false, false)?;
        conn.execute_batch(
            "PRAGMA query_only=ON; PRAGMA busy_timeout=0; PRAGMA temp_store=MEMORY",
        )?;
        let schema_version = conn.with_maintenance_budget(&request.budget, |conn| {
            if !self.allow_rollback
                && conn
                    .query("PRAGMA journal_mode", Params::None)?
                    .first("journal_mode")
                    .and_then(Value::as_str)
                    != Some("wal")
            {
                return Err(Error::Invalid(
                    "Export requires WAL snapshot isolation".into(),
                ));
            }
            conn.execute_batch("BEGIN")?;
            conn.query("SELECT rootpage FROM sqlite_schema LIMIT 1", Params::None)?;
            conn.query("PRAGMA user_version", Params::None)?
                .first("user_version")
                .and_then(Value::as_i64)
                .and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| Error::Invalid("Export schema version unavailable".into()))
        })?;
        let embedding_profile = signet_core::executor::run_read(&mut conn, |tx| {
            tx.with_maintenance_budget(
                &request.budget,
                signet_core::offline_portable::embedding_profile,
            )
        })?;
        let nonce = random()?;
        let token = format!(
            "{}:{}:{}:{nonce}",
            self.workspace,
            self.generation,
            self.prefix(&format!("{scope}:{nonce}"))
        );
        registry.resources.insert(
            token.clone(),
            Resource {
                scope,
                fingerprint,
                principal,
                client_nonce: request.client_nonce.clone(),
                created,
                last_used: created,
                conn,
                progress: HashMap::from([(None, 0)]),
            },
        );
        Ok(OfflineExportOpenResponse {
            embedding_profile,
            audience_scoped: matches!(
                &request.scope,
                MaintenanceScope::WorkspaceBackup {
                    audience_user_id: Some(_),
                    ..
                } | MaintenanceScope::Agent {
                    principal: MaintenancePrincipal::Agent { .. },
                    ..
                }
            ),
            snapshot_id: token,
            schema_version,
            expires_at: (now + time::Duration::minutes(5))
                .format(&time::format_description::well_known::Rfc3339)
                .map_err(|e| Error::Invalid(e.to_string()))?,
        })
    }

    pub fn page(
        &mut self,
        live: &mut dyn Connection,
        request: &OfflineExportPageRequest,
    ) -> Result<OfflineExportPageResponse> {
        let (scope, _) = identity(&request.scope, request.client_nonce.as_deref())?;
        self.validate_token(&scope, &request.snapshot_id)?;
        let mut registry = self.registry()?;
        if registry
            .resources
            .get(&request.snapshot_id)
            .is_some_and(|r| {
                (self.clock)().saturating_duration_since(r.last_used) >= Duration::from_secs(300)
                    || (self.clock)().saturating_duration_since(r.created)
                        >= Duration::from_secs(21600)
            })
        {
            registry.remove(&request.snapshot_id)?;
            return Err(Error::SnapshotExpired);
        }
        let resource = registry
            .resources
            .get_mut(&request.snapshot_id)
            .ok_or(Error::SnapshotExpired)?;
        if scope != resource.scope {
            return Err(Error::Invalid("Export scope changed".into()));
        }
        let previous = resource
            .progress
            .get(&request.cursor)
            .copied()
            .ok_or_else(|| {
                Error::Invalid("Export cursor does not match admitted progress".into())
            })?;
        let page = signet_core::executor::run_read(&mut resource.conn, |tx| {
            tx.with_maintenance_budget(
                &MaintenanceBudget {
                    max_bytes: 2 * (MAX_PORTABLE_RECORD_BYTES + MAX_PAGE_BYTES),
                    ..MaintenanceBudget::default()
                },
                |tx| signet_core::offline_portable::export_snapshot_page(tx, request),
            )
        })?;
        let fingerprint = resource.fingerprint.clone();
        let live_check = signet_core::executor::run_read(live, |tx| {
            if signet_core::isolation_scope::scope_fingerprint_in_tx(tx, &request.scope)?
                != fingerprint
            {
                return Err(Error::AuthorityChanged);
            }
            signet_core::isolation_content::recheck_export_rows_in_tx(
                tx,
                &request.scope,
                &page.rows,
            )
        });
        if let Err(error) = live_check {
            registry.remove(&request.snapshot_id)?;
            return Err(error);
        }
        let resource = registry
            .resources
            .get_mut(&request.snapshot_id)
            .ok_or(Error::SnapshotExpired)?;
        let total = previous.saturating_add(page.rows.len());
        if let Some(cursor) = &page.next_cursor {
            resource.progress.insert(Some(cursor.clone()), total);
        }
        resource.last_used = (self.clock)();
        Ok(page)
    }

    pub fn close(
        &mut self,
        request: &OfflineExportCloseRequest,
    ) -> Result<OfflineExportCloseResponse> {
        let (scope, _) = identity(&request.scope, request.client_nonce.as_deref())?;
        self.validate_token(&scope, &request.snapshot_id)?;
        self.registry()?.remove(&request.snapshot_id)?;
        Ok(OfflineExportCloseResponse { closed: true })
    }
}

impl Drop for Exports {
    fn drop(&mut self) {
        if let Some((stop, task)) = self.sweeper.take() {
            let _ = stop.send(());
            if task.join().is_err() {
                eprintln!("Warning: export expiry task failed");
            }
        }
        if let Ok(mut registry) = self.registry.lock() {
            registry.resources.clear();
        }
    }
}
