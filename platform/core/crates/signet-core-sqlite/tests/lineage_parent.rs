use serde_json::{Value, json};
use signet_core::domain_parent::{DomainParentCommand, invoke};
use signet_core::executor::on_connection;
use signet_core::storage::{Connection, Params};
use signet_core_sqlite::instance::{Lock, OpenOptions, migrate};
use signet_core_sqlite::storage::Sqlite;

const NOW: &str = "2026-12-27T00:00:00.000Z";

fn command(
    op: &str,
    input: Value,
    project: Option<&str>,
    session: Option<&str>,
) -> DomainParentCommand {
    serde_json::from_value(json!({
        "header": { "requestId":"lineage-test", "now":NOW, "deadlineMs":1000,
            "actor": {"kind":"principal", "principal":{"kind":"local"}},
            "target":{"kind":"agent","scope":{"agentId":"writer","project":project,"compartmentId":null,"sessionKey":session}} },
        "operation":{"op":op,"input":input}
    })).expect("typed command")
}

struct Fixture(std::path::PathBuf);

impl Drop for Fixture {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).expect("remove temporary workspace");
    }
}

#[test]
fn detach_transcript_checks_generation_and_removes_only_wholly_derived_memory() {
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = Fixture(
        std::env::temp_dir().join(format!("signet-lineage-{}-{unique}", std::process::id())),
    );
    std::fs::create_dir(&dir.0).expect("temporary workspace");
    let file = dir.0.join("lineage.db");
    let path = file.to_str().expect("fixture path");
    migrate(
        path,
        OpenOptions {
            now: NOW.into(),
            create: Some(true),
            lock: Some(Lock::File),
            ..OpenOptions::default()
        },
    )
    .expect("migrate");
    let mut db = Sqlite::open(path, false, true, false, false).expect("open");
    db.execute_batch("INSERT INTO session_transcript_deletions(agent_id,session_key,project,watermark,hard,phase) VALUES ('writer','sess','alpha','2026-12-27T00:00:00.000Z',1,'memories');
        INSERT INTO session_transcript_deleted_sources(agent_id,session_key,generation,kind,id) VALUES ('writer','sess',1,'transcript','sess');
        INSERT INTO memories(id,agent_id,content,type,project,source_type,source_id,created_at,updated_at) VALUES
        ('target','writer','target','fact','alpha','transcript','sess','now','now'),
        ('neighbor','neighbor','neighbor','fact','alpha','transcript','sess','now','now'),
        ('other-project','writer','other-project','fact','beta','transcript','sess','now','now'),
        ('mixed','writer','mixed','fact','alpha','transcript','sess','now','now');
        INSERT INTO derived_memory_sources(derived_memory_id,source_kind,source_id,agent_id,created_at)
        VALUES ('mixed','transcript','elsewhere','writer','now');").expect("seed corpus");
    let run = |db: &mut Sqlite, generation| {
        on_connection(db, true, |tx| {
            invoke(
                tx,
                command(
                    "lineage.detachTranscript",
                    json!({"sessionKey":"sess","generation":generation,"changedBy":"fixture","page":{"limit":2,"cursor":null}}),
                    Some("alpha"),
                    Some("sess"),
                ),
            )
        })
    };
    assert!(run(&mut db, 2).is_err());
    assert_eq!(
        run(&mut db, 1).expect("first deletion page"),
        json!({"changed":2,"complete":false,"cursor":null})
    );
    assert_eq!(
        run(&mut db, 1).expect("terminal deletion page"),
        json!({"changed":0,"complete":true,"cursor":null})
    );
    let states = db
        .query(
            "SELECT id,agent_id,source_id,stale_at FROM memories ORDER BY id",
            Params::None,
        )
        .expect("survivors");
    assert_eq!(states.len(), 3);
    assert_eq!(
        states.value(0, "id").and_then(signet_core::Value::as_str),
        Some("mixed")
    );
    assert_eq!(
        states
            .value(0, "stale_at")
            .and_then(signet_core::Value::as_str),
        Some(NOW)
    );
    assert_eq!(
        states.value(1, "id").and_then(signet_core::Value::as_str),
        Some("neighbor")
    );
    assert_eq!(
        states
            .value(1, "source_id")
            .and_then(signet_core::Value::as_str),
        Some("sess")
    );
    assert_eq!(
        states.value(2, "id").and_then(signet_core::Value::as_str),
        Some("other-project")
    );
    assert_eq!(
        states
            .value(2, "source_id")
            .and_then(signet_core::Value::as_str),
        Some("sess")
    );
}
