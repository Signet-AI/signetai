use signet_core::executor::on_connection;
use signet_core::memory_heads::{
    HeadRetirement, admit_head_retirement, erase_head_page_in_tx, plan_head_retirement_in_tx,
};
use signet_core::storage::{Connection, Params, Value};
use signet_core_sqlite::instance::{Lock, OpenOptions, migrate};
use signet_core_sqlite::storage::Sqlite;

#[test]
fn head_erasure_requires_a_planned_acknowledged_job_and_preserves_peer_rows() {
    let dir = std::env::temp_dir().join(format!("signet-head-retirement-{}", std::process::id()));
    std::fs::create_dir(&dir).expect("scratch database directory");
    let path = dir.join("head-retirement.db");
    let path = path.to_str().expect("database path");
    migrate(
        path,
        OpenOptions {
            now: "2026-12-28T00:00:00Z".into(),
            create: Some(true),
            lock: Some(Lock::File),
            ..OpenOptions::default()
        },
    )
    .expect("migrate");
    let mut db = Sqlite::open(path, false, true, false, false).expect("open");
    for agent in ["target", "peer"] {
        for sql in [
            "INSERT INTO memory_md_heads(agent_id,content,content_hash,revision,updated_at) VALUES(?1,'head','hash',1,'now')",
            "INSERT INTO memory_head_entries(id,entry_id,agent_id,canonical_text,entry_hash,status,first_revision,last_revision,created_at,updated_at) VALUES(?1,'entry',?1,'entry','hash','active',1,1,'now','now')",
            "INSERT INTO memory_head_revisions(id,agent_id,revision,content,content_hash,rendered_token_count,pass_id,base_revision,base_hash,created_at) VALUES(?1,?1,1,'head','hash',1,'pass',0,'','now')",
            "INSERT INTO memory_head_revision_entries(agent_id,revision,entry_id,ordinal,operation,provenance_json,revision_id) VALUES(?1,1,'entry',0,'add','[]',?1)",
            "INSERT INTO memory_head_publications(agent_id,revision,revision_id,status,created_at) VALUES(?1,1,?1,'pending','now')",
            "INSERT INTO memory_thread_heads(agent_id,thread_key,label,node_id,latest_at,sample,updated_at) VALUES(?1,'thread','label','node','now','sample','now'),(?1,'thread-2','label','node','now','sample','now')",
        ] {
            db.execute(sql, Params::Positional(&[agent.into()]))
                .expect("seed scoped head");
        }
    }
    db.execute_batch("INSERT INTO org_jobs(id,kind,status,params_json) VALUES('job','agent_purge','running',json_object('agentId','target'));
        INSERT INTO agent_purge_progress VALUES('target','job',3,'artifacts',NULL,NULL,'now');")
        .expect("purge checkpoint");
    let exact = HeadRetirement {
        agent_id: "target".into(),
        job_id: "job".into(),
        generation: 3,
    };
    let stale = HeadRetirement {
        generation: 2,
        ..HeadRetirement {
            agent_id: exact.agent_id.clone(),
            job_id: exact.job_id.clone(),
            generation: 3,
        }
    };
    assert!(on_connection(&mut db, true, |tx| plan_head_retirement_in_tx(tx, &stale)).is_err());
    assert!(on_connection(&mut db, true, |tx| erase_head_page_in_tx(tx, &exact, 1)).is_err());
    let plan = on_connection(&mut db, true, |tx| plan_head_retirement_in_tx(tx, &exact))
        .expect("durable plan");
    assert_eq!(plan.path, "agents/target/MEMORY.md");
    assert!(on_connection(&mut db, false, |tx| admit_head_retirement(tx, &exact)).is_ok());
    assert!(on_connection(&mut db, true, |tx| erase_head_page_in_tx(tx, &exact, 1)).is_err());
    db.execute("UPDATE agent_purge_artifacts SET removed_at='now' WHERE job_id='job' AND generation=3 AND artifact_key=?",
        Params::Positional(&[plan.artifact_key.into()])).expect("parent acknowledges file removal");
    assert!(on_connection(&mut db, false, |tx| admit_head_retirement(tx, &exact)).is_err());
    for _ in 0..7 {
        assert_eq!(
            on_connection(&mut db, true, |tx| erase_head_page_in_tx(tx, &exact, 1))
                .expect("erase one row"),
            1
        );
    }
    assert_eq!(
        on_connection(&mut db, true, |tx| erase_head_page_in_tx(tx, &exact, 1)).expect("done"),
        0
    );
    for (table, peers) in [
        ("memory_head_revisions", 1),
        ("memory_head_revision_entries", 1),
        ("memory_head_entries", 1),
        ("memory_head_publications", 1),
        ("memory_md_heads", 1),
        ("memory_thread_heads", 2),
    ] {
        let rows = db
            .query(
                &format!("SELECT agent_id, count(*) AS n FROM {table} GROUP BY agent_id"),
                Params::Positional(&[]),
            )
            .expect("read back scope");
        assert_eq!(rows.len(), 1, "{table}");
        assert_eq!(rows.first("agent_id").and_then(Value::as_str), Some("peer"));
        assert_eq!(rows.first("n").and_then(Value::as_i64), Some(peers));
    }
    drop(db);
    std::fs::remove_dir_all(dir).expect("cleanup");
}
