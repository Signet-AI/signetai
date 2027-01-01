use signet_core::compartments::{EmbeddingProjection, sync_embedding_compartment};
use signet_core::executor::on_connection;
use signet_core::graph_read::{graph_read, types::GraphReadRequest};
use signet_core::isolation_content::content_read;
use signet_core::isolation_contract::{ContentReadRequest, SearchVectorRequest};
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
    watched: &'static [&'static str],
    plans: Vec<(String, Vec<String>)>,
    correlated: Vec<String>,
}

impl Observed {
    fn observe(&mut self, sql: &str, params: Params<'_>) -> Result<()> {
        if self.watched.iter().any(|part| sql.contains(part)) {
            let rows = self
                .inner
                .query(&format!("EXPLAIN QUERY PLAN {sql}"), params)?;
            let mut nested = std::collections::HashSet::new();
            for i in 0..rows.len() {
                let number = |column| rows.value(i, column).and_then(Value::as_i64);
                let detail = rows.value(i, "detail").and_then(Value::as_str);
                let inside = nested.contains(&number("parent"));
                if inside || detail.is_some_and(|d| d.starts_with("CORRELATED")) {
                    nested.insert(number("id"));
                }
                self.correlated
                    .extend(detail.filter(|_| inside).map(str::to_owned));
            }
            let plan = (0..rows.len())
                .filter_map(|i| rows.value(i, "detail").and_then(Value::as_str))
                .map(str::to_owned)
                .collect();
            self.plans.push((sql.to_owned(), plan));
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
    fn tokenizer(&mut self) -> Result<Box<dyn signet_core::Tokenizer>> {
        self.inner.tokenizer()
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

fn directory(name: &str) -> std::path::PathBuf {
    let directory = std::env::temp_dir().join(format!(
        "signet-{name}-plan-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos()
    ));
    std::fs::create_dir_all(&directory).expect("directory");
    directory
}

#[test]
fn admitted_partition_selection_uses_the_covering_admission_index() {
    let directory = directory("vector-shard");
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
        watched: &["FROM vector_shard_keys k WHERE"],
        plans: Vec::new(),
        correlated: Vec::new(),
    };
    let response =
        on_connection(&mut observed, false, |tx| search_vector(tx, &request)).expect("search");
    let ids: Vec<&str> = response.results.iter().map(|row| row.id.as_str()).collect();
    assert_eq!(ids, ["admitted-0", "admitted-1"]);
    assert!(!observed.plans.is_empty());
    for (_, plan) in &observed.plans {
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

#[test]
fn transcript_matches_are_checked_without_reading_turn_text() {
    const TURNS: usize = 1000;
    let directory = directory("transcript-match");
    let path = directory.join("fixture.db");
    let path = path.to_str().expect("path");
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
    let mut inner = Sqlite::open(path, false, true, false, false).expect("open");
    inner.register_search_functions().expect("search functions");
    let shard = "session_transcript_turns_fts__admission_1";
    inner
        .execute_batch(&format!(
            "INSERT OR IGNORE INTO agents(id,created_at,updated_at) VALUES('alice','2020','2020');
            INSERT INTO session_transcripts(agent_id,session_key,content,created_at,updated_at,turn_storage,turn_revision,turn_count,content_bytes) VALUES('alice','one','','2020','2020',1,1,{TURNS},{TURNS}0);
            WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<{TURNS}) INSERT INTO session_transcript_turns(agent_id,session_key,position,revision,role,content) SELECT 'alice','one',CAST(printf('%06dx',i) AS BLOB),1,'user',IIF(i=7,'common rare','common') FROM n;
            INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_key,session_token,captured_at,memory_sentence,content,updated_at) VALUES('alice','one','one','transcript','one','one','one','2020','one','','2020');
            INSERT INTO fts_shard_keys(id,base,generation,fingerprint,agent_id,visibility,in_flight_jobs,row_count) VALUES(1,'session_transcript_turns_fts',1,'one','alice','global','[]',{TURNS});
            CREATE VIRTUAL TABLE {shard} USING fts5(content,content='',contentless_delete=1);
            INSERT INTO {shard}(rowid,content) SELECT id,content FROM session_transcript_turns;
            DELETE FROM fts_shard_dirty;"
        ))
        .expect("seed");
    let mut observed = Observed {
        inner,
        watched: &["session_transcript_turns", "memory_artifacts ma"],
        plans: Vec::new(),
        correlated: Vec::new(),
    };
    for word in ["common", "rare"] {
        let request: ContentReadRequest = serde_json::from_value(serde_json::json!({
            "reader": {
                "principal": { "kind": "local" },
                "requestedReach": { "kind": "own", "agentId": "alice" },
                "projects": null,
                "now": NOW
            },
            "read": {
                "op": "transcript_fts_candidates",
                "words": [word],
                "everyWord": true,
                "limit": 5,
                "project": null,
                "since": null,
                "until": null
            }
        }))
        .expect("content request");
        let response =
            on_connection(&mut observed, false, |tx| content_read(tx, &request)).expect("read");
        let response = serde_json::to_value(response).expect("response");
        assert_eq!(response["result"][0]["transcriptKey"], "one", "{word}");
    }
    let plans = |sql: &str| -> Vec<String> {
        let matching = observed.plans.iter().filter(|(text, _)| text.contains(sql));
        matching.map(|(_, plan)| plan.join("\n")).collect()
    };
    let expected = [
        (
            "FROM session_transcripts t CROSS JOIN session_transcript_turns p",
            1,
            "SEARCH p USING COVERING INDEX idx_session_transcript_turns_revision (agent_id=? AND session_key=? AND revision<?)",
        ),
        (
            "FROM json_each(?) wanted CROSS JOIN session_transcript_turns p",
            1,
            "SEARCH p USING INTEGER PRIMARY KEY (rowid=?)",
        ),
        (
            "CROSS JOIN session_transcripts t ON t.rowid=wanted.value CROSS JOIN memory_artifacts ma",
            2,
            "SEARCH ma USING INDEX idx_memory_artifacts_transcript_session (agent_id=? AND <expr>=?)",
        ),
        (
            "FROM memory_artifacts ma",
            2,
            "ma USING INDEX idx_memory_artifacts_transcript_text",
        ),
    ];
    for (sql, count, detail) in expected {
        let plans = plans(sql);
        assert_eq!(plans.len(), count, "{sql}");
        assert!(plans.iter().all(|plan| plan.contains(detail)), "{plans:#?}");
    }
    let matched = plans(" MATCH ?");
    assert_eq!(matched.len(), 2);
    assert!(
        matched.iter().all(|plan| !plan.contains("SEARCH")),
        "{matched:#?}"
    );
    drop(observed);
    std::fs::remove_dir_all(&directory).expect("cleanup");
}

#[test]
fn knowledge_tree_claims_are_searched_by_aspect() {
    let directory = directory("knowledge-tree");
    let path = directory.join("fixture.db");
    let path = path.to_str().expect("path");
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
    let mut inner = Sqlite::open(path, false, true, false, false).expect("open");
    inner
        .execute_batch(
            "INSERT OR IGNORE INTO agents(id,created_at,updated_at) VALUES('alice','2020','2020');
            INSERT INTO entities(id,name,canonical_name,entity_type,agent_id,created_at,updated_at) VALUES('entity','Node','node','project','alice','2020','2020');
            INSERT INTO entity_aspects(id,entity_id,agent_id,name,canonical_name,weight,created_at,updated_at) VALUES('aspect','entity','alice','food','food',1,'2020','2020');
            WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4) INSERT INTO entity_attributes(id,aspect_id,agent_id,kind,content,normalized_content,group_key,claim_key,created_at,updated_at) SELECT 'attribute-'||i,'aspect','alice','attribute','c','c','group-'||i,'claim-'||i,'2020','2020' FROM n;",
        )
        .expect("seed");
    for statistics in ["", "ANALYZE"] {
        inner.execute_batch(statistics).expect("statistics");
        let mut observed = Observed {
            inner,
            watched: &["claim_stats AS"],
            plans: Vec::new(),
            correlated: Vec::new(),
        };
        let request: GraphReadRequest = serde_json::from_value(serde_json::json!({
            "reader": {
                "principal": { "kind": "local" },
                "requestedReach": { "kind": "own", "agentId": "alice" },
                "projects": null,
                "now": NOW
            },
            "read": {
                "op": "tree",
                "entity": "Node",
                "limits": { "maxAspects": 20, "maxGroups": 20, "maxClaims": 50, "maxTotalClaims": 1000, "depth": 3 }
            }
        }))
        .expect("tree request");
        let response =
            on_connection(&mut observed, false, |tx| graph_read(tx, &request)).expect("tree");
        let response = serde_json::to_value(response).expect("response");
        let groups = response["result"]["items"][0]["groups"].as_array();
        assert_eq!(groups.map(Vec::len), Some(4));
        assert_eq!(observed.plans.len(), 1);
        let plan = &observed.plans[0].1;
        let attributes = plan.iter().filter(|detail| {
            detail.starts_with("SEARCH r USING INDEX idx_entity_attributes_")
                && detail.contains("aspect_id=?")
        });
        assert_eq!(attributes.count(), 3, "{plan:#?}");
        assert!(
            !plan
                .iter()
                .any(|d| d.starts_with("SCAN r ") || d == "SCAN r")
        );
        assert!(!observed.correlated.is_empty());
        assert!(
            !observed
                .correlated
                .iter()
                .any(|d| d.contains("aspect_id=?")),
            "{plan:#?}"
        );
        inner = observed.inner;
    }
    drop(inner);
    std::fs::remove_dir_all(&directory).expect("cleanup");
}
