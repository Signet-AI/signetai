use signet_core::compartments::{EmbeddingProjection, sync_embedding_compartment};
use signet_core::executor::on_connection;
use signet_core::isolation_contract::SearchVectorRequest;
use signet_core::isolation_search::search_vector;
use signet_core::maintenance_contract::{IndexAdmissionRepairStepRequest, VectorRepairPhase};
use signet_core::offline_vector::admission_repair_step;
use signet_core::storage::{Changes, Connection, Params, RowVisitor, Rows};
use signet_core::{Result, Value};
use signet_core_sqlite::instance::{Lock, OpenOptions, migrate};
use signet_core_sqlite::storage::Sqlite;

const NOW: &str = "2026-12-20T00:00:00.000Z";
const PARTITIONS: usize = 192;

struct Observed {
    inner: Sqlite,
    plans: Vec<Vec<String>>,
}

impl Observed {
    fn observe(&mut self, sql: &str, params: Params<'_>) -> Result<()> {
        if sql.contains("FROM vector_shard_keys k WHERE") {
            let rows = self
                .inner
                .query(&format!("EXPLAIN QUERY PLAN {sql}"), params)?;
            self.plans.push(
                (0..rows.len())
                    .filter_map(|i| rows.value(i, "detail").and_then(Value::as_str))
                    .map(str::to_owned)
                    .collect(),
            );
        }
        Ok(())
    }
}

impl Connection for Observed {
    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        self.inner.execute_batch(sql)
    }
    fn execute(&mut self, sql: &str, params: Params<'_>) -> Result<Changes> {
        self.inner.execute(sql, params)
    }
    fn query(&mut self, sql: &str, params: Params<'_>) -> Result<Rows> {
        self.observe(sql, params)?;
        self.inner.query(sql, params)
    }
    fn query_each(
        &mut self,
        sql: &str,
        params: Params<'_>,
        visit: &mut RowVisitor<'_>,
    ) -> Result<()> {
        self.observe(sql, params)?;
        self.inner.query_each(sql, params, visit)
    }
    fn is_autocommit(&self) -> bool {
        self.inner.is_autocommit()
    }
    fn holds_write_transaction(&self) -> Option<bool> {
        self.inner.holds_write_transaction()
    }
    fn read_guard(&self) -> Option<bool> {
        self.inner.read_guard()
    }
    fn set_read_guard(&mut self, active: bool) {
        self.inner.set_read_guard(active)
    }
}

fn repair(conn: &mut Sqlite) -> VectorRepairPhase {
    let request: IndexAdmissionRepairStepRequest = serde_json::from_value(serde_json::json!({
        "requestId": "vector-shard-plan",
        "now": NOW,
        "scope": {
            "kind": "workspaceBackup",
            "principal": { "kind": "workspaceMaintenance", "operatorId": "vector-shard-plan", "local": true }
        },
        "projection": "vec_embeddings",
        "store": "embeddings",
        "budget": { "maxRows": 100, "maxBytes": 1_048_576, "maxWorkUnits": 100_000, "deadlineMs": 30_000 }
    }))
    .expect("repair request");
    on_connection(conn, true, |tx| admission_repair_step(tx, &request))
        .expect("repair step")
        .phase
}

fn fixture(path: &str) -> Sqlite {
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
    let mut conn = Sqlite::open(path, false, true, false, false).expect("open");
    conn.execute_batch(
        "DELETE FROM embedding_index_state;DROP TABLE IF EXISTS vec_embeddings;CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
    )
    .expect("projection");
    repair(&mut conn);
    conn.execute_batch("BEGIN IMMEDIATE").expect("begin");
    for i in 0..PARTITIONS {
        let agent = format!("fanout-{i}");
        let id = format!("admitted-{i}");
        let vector: Vec<u8> = [1.0f32, i as f32 / 1000.0, 0.0]
            .iter()
            .flat_map(|value| value.to_le_bytes())
            .collect();
        for (sql, args) in [
            (
                "INSERT INTO agents(id,name,kind,created_at,updated_at) VALUES(?,?,'legacy','2020','2020')",
                vec![agent.clone().into(), agent.clone().into()],
            ),
            (
                "INSERT INTO memories(id,content,agent_id,visibility,type,created_at,updated_at) VALUES(?,?,?,'global','fact','2020','2020')",
                vec![id.clone().into(), id.clone().into(), agent.clone().into()],
            ),
            (
                "INSERT INTO embeddings(id,content_hash,source_id,source_type,agent_id,vector,dimensions,chunk_text,created_at) VALUES(?,?,?,'memory',?,?,3,'','2020')",
                vec![
                    id.clone().into(),
                    id.clone().into(),
                    id.clone().into(),
                    agent.into(),
                    Value::Blob(vector),
                ],
            ),
        ] {
            conn.execute(sql, Params::Positional(&args)).expect("seed");
        }
        sync_embedding_compartment(
            &mut conn,
            &EmbeddingProjection {
                store: "embeddings",
                id: &id,
                projection: None,
                vector: None,
                skip_stale_dimensions: false,
                now: NOW,
                principal_user_id: None,
            },
        )
        .expect("admission");
    }
    conn.execute_batch("COMMIT;UPDATE organization SET claimed_at=NULL WHERE id=1")
        .expect("commit");
    let ready = (0..100).any(|_| matches!(repair(&mut conn), VectorRepairPhase::Ready));
    assert!(ready);
    conn
}

#[test]
fn admitted_partition_selection_uses_the_covering_admission_index() {
    let directory = std::env::temp_dir().join(format!(
        "signet-vector-shard-plan-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos()
    ));
    std::fs::create_dir_all(&directory).expect("directory");
    let path = directory.join("fixture.db");
    let inner = fixture(path.to_str().expect("path"));
    let request: SearchVectorRequest = serde_json::from_value(serde_json::json!({
        "reader": {
            "principal": {
                "kind": "legacy",
                "credential": { "kind": "token", "id": "fanout" },
                "role": "member",
                "permissions": ["recall"],
                "boundAgentId": null,
                "allowedProjects": null
            },
            "requestedReach": { "kind": "shared", "agentId": "default" },
            "projects": null,
            "now": NOW
        },
        "queryEmbedding": [1, 0, 0],
        "filters": {},
        "currentOnly": true,
        "limit": 2,
        "maxScanRows": 10_000
    }))
    .expect("search request");
    let mut observed = Observed {
        inner,
        plans: Vec::new(),
    };
    let response =
        on_connection(&mut observed, false, |tx| search_vector(tx, &request)).expect("search");
    let ids: Vec<&str> = response.results.iter().map(|row| row.id.as_str()).collect();
    assert_eq!(ids, ["admitted-0", "admitted-1"]);
    assert!(!observed.plans.is_empty());
    for plan in &observed.plans {
        assert!(
            plan.iter().any(|detail| detail.starts_with(
                "SEARCH k USING COVERING INDEX idx_vector_shard_keys_admission (projection=? AND compartment_id=?"
            )),
            "{plan:#?}"
        );
    }
    drop(observed);
    std::fs::remove_dir_all(&directory).expect("cleanup");
}
