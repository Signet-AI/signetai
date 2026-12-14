use super::{Instance, OpenOptions};
use serde_json::{Value, json};
use signet_core::{Error, Result};
use std::path::PathBuf;
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use std::time::{Duration, Instant};

struct Workspace {
    owner: Option<Instance>,
    directory: PathBuf,
    elapsed: Arc<AtomicU64>,
}

impl Workspace {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let directory = std::env::temp_dir().join(format!(
            "signet-clock-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir(&directory).unwrap();
        let elapsed = Arc::new(AtomicU64::new(0));
        let reading = Arc::clone(&elapsed);
        let start = Instant::now();
        let caller = std::thread::current().id();
        let owner = Instance::open_with_clock(
            directory.join("signet.db").to_str().unwrap(),
            OpenOptions {
                require_workspace_lock: true,
                now: "2026-12-13T00:00:00Z".into(),
                ..Default::default()
            },
            Arc::new(move || {
                let seconds = if std::thread::current().id() == caller {
                    reading.load(Ordering::SeqCst)
                } else {
                    0
                };
                start + Duration::from_secs(seconds)
            }),
        )
        .unwrap();
        Self {
            owner: Some(owner),
            directory,
            elapsed,
        }
    }

    fn at(&self, seconds: u64) {
        self.elapsed.store(seconds, Ordering::SeqCst);
    }

    fn call(&mut self, op: &str, payload: Value, request_id: Option<&str>) -> Result<Value> {
        let owner = self.owner.as_mut().unwrap();
        owner.admit_import_call(op)?;
        if op == "offline.exportPage" {
            return serde_json::to_value(
                owner.export_page(&serde_json::from_value(payload).unwrap())?,
            )
            .map_err(|error| Error::Invalid(error.to_string()));
        }
        owner.maintenance_call(op, payload, request_id, request_id.unwrap_or(op))
    }

    fn export(&mut self) -> Result<String> {
        let result = self.call("offline.exportOpen", json!({
            "scope": scope(), "now": "2026-12-13T00:00:00Z",
            "budget": {"maxRows":100000,"maxBytes":1073741824,"maxWorkUnits":100000,"deadlineMs":30000}
        }), None)?;
        Ok(result["snapshotId"].as_str().unwrap().into())
    }

    fn page(&mut self, snapshot: &str) -> Result<Value> {
        self.call("offline.exportPage", json!({"scope":scope(),"snapshotId":snapshot,"includeEmbeddings":false,"maxRows":1,"maxBytes":1048576}), None)
    }

    fn import(&mut self) -> String {
        let result = self
            .call(
                "offline.importOpen",
                json!({"principal":principal(),"now":"2026-12-13T00:00:00Z"}),
                None,
            )
            .unwrap();
        result["importId"].as_str().unwrap().into()
    }

    fn chunk(&mut self, import: &str, second: u64) -> Result<Value> {
        let id = format!("chunk-{second}");
        self.call("offline.importChunk", json!({"principal":principal(),"now":"2026-12-13T00:00:00Z","importId":import,"requestId":id,"bundle":{"memories":[{"id":id,"content":"evidence","agent_id":"clock","visibility":"private"}],"entities":[],"relations":[]}}), Some(&id))
    }

    fn assert_rolled_back(&mut self) {
        let result = self
            .call(
                "offline.inspect",
                json!({"scope":scope(),"includeMemoryCount":true}),
                None,
            )
            .unwrap();
        assert_eq!(result["memoryCount"], 0);
        let next = self.import();
        self.call(
            "offline.importAbort",
            json!({"principal":principal(),"importId":next}),
            None,
        )
        .unwrap();
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        drop(self.owner.take());
        std::fs::remove_dir_all(&self.directory).unwrap();
    }
}

fn principal() -> Value {
    json!({"kind":"workspaceMaintenance","operatorId":"clock-test","local":true})
}

fn scope() -> Value {
    json!({"kind":"workspaceBackup","principal":principal()})
}

#[test]
fn export_page_renews_idle_lifetime_then_expires_at_five_minutes() {
    let mut workspace = Workspace::new();
    let snapshot = workspace.export().unwrap();
    workspace.at(299);
    workspace.page(&snapshot).unwrap();
    workspace.at(598);
    workspace.page(&snapshot).unwrap();
    workspace.at(898);
    assert!(matches!(
        workspace.page(&snapshot),
        Err(Error::SnapshotExpired)
    ));
    workspace.export().unwrap();
}

#[test]
fn export_admission_sweeps_at_five_minutes() {
    let mut workspace = Workspace::new();
    workspace.export().unwrap();
    workspace.at(299);
    assert!(matches!(workspace.export(), Err(Error::LimitExceeded(_))));
    workspace.at(300);
    workspace.export().unwrap();
}

#[test]
fn export_page_expires_at_six_hours_despite_renewals() {
    let mut workspace = Workspace::new();
    let snapshot = workspace.export().unwrap();
    for second in (200..21600).step_by(200).chain([21599]) {
        workspace.at(second);
        workspace.page(&snapshot).unwrap();
    }
    workspace.at(21600);
    assert!(matches!(
        workspace.page(&snapshot),
        Err(Error::SnapshotExpired)
    ));
    workspace.export().unwrap();
}

#[test]
fn export_admission_sweeps_at_six_hours_despite_renewals() {
    let mut workspace = Workspace::new();
    let snapshot = workspace.export().unwrap();
    for second in (200..21600).step_by(200).chain([21599]) {
        workspace.at(second);
        workspace.page(&snapshot).unwrap();
    }
    assert!(matches!(workspace.export(), Err(Error::LimitExceeded(_))));
    workspace.at(21600);
    workspace.export().unwrap();
    assert!(matches!(
        workspace.page(&snapshot),
        Err(Error::SnapshotExpired)
    ));
}

#[test]
fn import_renews_idle_lifetime_then_rolls_back_at_five_minutes() {
    let mut workspace = Workspace::new();
    let import = workspace.import();
    workspace.at(299);
    workspace.chunk(&import, 299).unwrap();
    workspace.at(598);
    workspace.chunk(&import, 598).unwrap();
    workspace.at(898);
    assert!(matches!(
        workspace.chunk(&import, 898),
        Err(Error::SnapshotExpired)
    ));
    workspace.assert_rolled_back();
}

#[test]
fn import_rolls_back_at_six_hours_despite_renewals() {
    let mut workspace = Workspace::new();
    let import = workspace.import();
    for second in (200..21600).step_by(200).chain([21599]) {
        workspace.at(second);
        workspace.chunk(&import, second).unwrap();
    }
    workspace.at(21600);
    assert!(matches!(workspace.call("offline.importCommit", json!({"principal":principal(),"importId":import,"requestId":"commit","now":"2026-12-13T00:00:00Z"}), Some("commit")), Err(Error::SnapshotExpired)));
    workspace.assert_rolled_back();
}
