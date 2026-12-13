use crate::{Sqlite, snapshot};
use sha2::{Digest, Sha256};
use signet_core::{Connection, Error, Params, Result, Value, maintenance_contract::*};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

struct Resource {
    scope: String,
    principal: String,
    client_nonce: Option<String>,
    created: Instant,
    path: PathBuf,
    bytes: u64,
    conn: Option<Sqlite>,
    progress: HashMap<Option<String>, usize>,
}

impl Resource {
    fn remove(&mut self) -> Result<()> {
        drop(self.conn.take());
        snapshot::remove_artifact(&self.path)
    }
}

struct Registry {
    resources: HashMap<String, Resource>,
}

impl Registry {
    fn remove(&mut self, token: &str) -> Result<()> {
        if let Some(resource) = self.resources.get_mut(token) {
            resource.remove()?;
        }
        drop(self.resources.remove(token));
        Ok(())
    }

    fn expire(&mut self) -> Result<()> {
        let tokens: Vec<_> = self
            .resources
            .iter()
            .filter(|(_, r)| r.created.elapsed() >= Duration::from_secs(300))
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
    root: PathBuf,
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
        MaintenanceScope::WorkspaceBackup { principal }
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

fn random(conn: &mut Sqlite) -> Result<String> {
    conn.query("SELECT lower(hex(randomblob(32))) AS token", Params::None)?
        .first("token")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| Error::Invalid("Export resource entropy unavailable".into()))
}

impl Exports {
    pub fn new(path: &str, conn: &mut Sqlite, cleanup: bool) -> Result<Self> {
        let root = if path == ":memory:" {
            PathBuf::new()
        } else {
            let mut root = Path::new(path)
                .canonicalize()
                .map_err(|e| Error::Invalid(e.to_string()))?
                .into_os_string();
            root.push(".core-exports");
            PathBuf::from(root)
        };
        if cleanup
            && root.exists()
            && match Self::validate_root(&root) {
                Ok(()) => true,
                Err(error) => {
                    eprintln!("Warning: export scratch cleanup skipped: {error}");
                    false
                }
            }
        {
            for entry in std::fs::read_dir(&root).map_err(|e| Error::Invalid(e.to_string()))? {
                let entry = entry.map_err(|e| Error::Invalid(e.to_string()))?;
                let name = entry.file_name();
                let name = name.to_string_lossy();
                let base = name
                    .strip_suffix("-wal")
                    .or_else(|| name.strip_suffix("-shm"))
                    .unwrap_or(&name);
                if base.starts_with("export-")
                    && base.ends_with(".db")
                    && base.len() == 74
                    && base[7..71].bytes().all(|v| v.is_ascii_hexdigit())
                    && entry
                        .file_type()
                        .map_err(|e| Error::Invalid(e.to_string()))?
                        .is_file()
                {
                    std::fs::remove_file(entry.path())
                        .map_err(|e| Error::Invalid(e.to_string()))?;
                }
            }
        }
        let workspace = format!("{:x}", Sha256::digest(root.to_string_lossy().as_bytes()));
        Ok(Self {
            root,
            workspace,
            secret: random(conn)?,
            generation: random(conn)?.chars().take(32).collect(),
            registry: Arc::new(Mutex::new(Registry {
                resources: HashMap::new(),
            })),
            sweeper: None,
        })
    }

    fn validate_root(root: &Path) -> Result<()> {
        let metadata =
            std::fs::symlink_metadata(root).map_err(|e| Error::Invalid(e.to_string()))?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(Error::Invalid(
                "Export scratch must be an owned directory".into(),
            ));
        }
        Ok(())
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
        source: &mut Sqlite,
        request: &OfflineExportOpenRequest,
    ) -> Result<OfflineExportOpenResponse> {
        if self.root.as_os_str().is_empty() {
            return Err(Error::Invalid(
                "Export snapshots require a file-backed workspace".into(),
            ));
        }
        let created = Instant::now();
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
            || principal_resources.len() >= 4
            || principal_resources
                .iter()
                .any(|r| r.client_nonce == request.client_nonce)
        {
            return Err(Error::LimitExceeded(
                "Export resource concurrency limit reached".into(),
            ));
        }
        let metric = source.query(
            "SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()",
            Params::None,
        )?;
        let bytes = metric
            .first("bytes")
            .and_then(Value::as_i64)
            .and_then(|v| u64::try_from(v).ok())
            .ok_or_else(|| Error::Invalid("Export size unavailable".into()))?;
        let allocated = registry.resources.values().map(|r| r.bytes).sum::<u64>();
        if allocated.saturating_add(bytes) > 1024 * 1024 * 1024
            || bytes.saturating_add(16 * 1024 * 1024) > request.free_bytes
            || bytes > request.budget.max_bytes
        {
            return Err(Error::LimitExceeded(
                "Export temporary-byte or free-space admission failed".into(),
            ));
        }
        if !self.root.exists() {
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder
                .create(&self.root)
                .map_err(|e| Error::Invalid(e.to_string()))?;
        }
        Self::validate_root(&self.root)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.root, std::fs::Permissions::from_mode(0o700))
                .map_err(|e| Error::Invalid(e.to_string()))?;
        }
        let nonce = random(source)?;
        let path = self.root.join(format!("export-{nonce}.db"));
        let receipt = snapshot::snapshot(
            source,
            &StorageSnapshotRequest {
                free_bytes: request.free_bytes,
                principal: MaintenancePrincipal::WorkspaceMaintenance {
                    operator_id: "core-export-resource".into(),
                    local: true,
                },
                destination: path.to_string_lossy().into_owned(),
                now: request.now.clone(),
                budget: request.budget.clone(),
            },
        )?;
        let opened = Sqlite::open(&receipt.snapshot_path, true, false, false, false);
        let conn = match opened {
            Ok(conn) => conn,
            Err(error) => {
                std::fs::remove_file(&path).map_err(|e| Error::Invalid(e.to_string()))?;
                return Err(error);
            }
        };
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
                principal,
                client_nonce: request.client_nonce.clone(),
                created,
                path,
                bytes,
                conn: Some(conn),
                progress: HashMap::from([(None, 0)]),
            },
        );
        Ok(OfflineExportOpenResponse {
            snapshot_id: token,
            schema_version: receipt.schema_version,
            expires_at: (now + time::Duration::minutes(5))
                .format(&time::format_description::well_known::Rfc3339)
                .map_err(|e| Error::Invalid(e.to_string()))?,
        })
    }

    pub fn page(
        &mut self,
        request: &OfflineExportPageRequest,
    ) -> Result<OfflineExportPageResponse> {
        let (scope, _) = identity(&request.scope, request.client_nonce.as_deref())?;
        self.validate_token(&scope, &request.snapshot_id)?;
        let mut registry = self.registry()?;
        if registry
            .resources
            .get(&request.snapshot_id)
            .is_some_and(|r| r.created.elapsed() >= Duration::from_secs(300))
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
        let page = signet_core::executor::run_read(
            resource.conn.as_mut().ok_or(Error::SnapshotExpired)?,
            |tx| {
                tx.with_maintenance_budget(&MaintenanceBudget::default(), |tx| {
                    signet_core::offline_portable::export_snapshot_page(tx, request)
                })
            },
        )?;
        let total = previous.saturating_add(page.rows.len());
        if total > MAX_BUNDLE_RECORDS {
            return Err(Error::LimitExceeded(
                "Export bundle exceeds record cap".into(),
            ));
        }
        if let Some(cursor) = &page.next_cursor {
            resource.progress.insert(Some(cursor.clone()), total);
        }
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
            for (_, mut resource) in registry.resources.drain() {
                if let Err(error) = resource.remove() {
                    eprintln!("Warning: export shutdown cleanup failed: {error}");
                }
            }
        }
    }
}
