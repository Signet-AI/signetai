use crate::compartments::{columns, definition, exists, query, run};
use crate::{Connection, Result};
use crate::{Error, Rows, Value};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[
        "classifications",
        "classification_audience",
        "classification_appliers",
        "compartments",
        "compartment_members",
        "classification_assignments",
        "evidence_citations",
        "classification_access_version",
    ],
    indexes: &[],
    columns: &[super::ColumnArtifact {
        table: "memories",
        column: "compartment_id",
        optional: false,
    }],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let upgrade =
        definition(conn, "evidence_citations")?.is_some_and(|s| !s.contains("'contradiction'"));
    if upgrade {
        conn.execute_batch(
            r###"ALTER TABLE evidence_citations RENAME TO evidence_citations_177_legacy"###,
        )?;
    }
    if exists(conn, "session_checkpoints")?
        && !columns(conn, "session_checkpoints")?.contains("agent_id")
    {
        conn.execute_batch(r###"ALTER TABLE session_checkpoints ADD COLUMN agent_id TEXT"###)?;
        let mut owners = Vec::new();
        for table in ["session_transcripts", "session_claims"] {
            if exists(conn, table)? {
                owners.push(format!(
                    "SELECT session_key,agent_id FROM {table} WHERE agent_id IS NOT NULL"
                ));
            }
        }
        if !owners.is_empty() {
            let owners = owners.join(" UNION ");
            conn.execute_batch(&format!(r###"WITH owners AS ({owners}) UPDATE session_checkpoints SET agent_id=(SELECT MIN(agent_id) FROM owners WHERE owners.session_key=session_checkpoints.session_key) WHERE (SELECT COUNT(DISTINCT agent_id) FROM owners WHERE owners.session_key=session_checkpoints.session_key)=1"###))?;
        }
        conn.execute_batch(r###"DROP INDEX IF EXISTS idx_session_checkpoints_compartment"###)?;
    }
    conn.execute_batch(r###"
 CREATE TABLE IF NOT EXISTS classifications(id TEXT PRIMARY KEY,name TEXT UNIQUE NOT NULL,color TEXT,description TEXT,created_by TEXT,created_at TEXT,updated_at TEXT,archived_at TEXT);
 CREATE TABLE IF NOT EXISTS classification_audience(classification_id TEXT NOT NULL REFERENCES classifications(id) ON DELETE CASCADE,principal_kind TEXT NOT NULL CHECK(principal_kind IN ('user','group')),principal_id TEXT NOT NULL,PRIMARY KEY(classification_id,principal_kind,principal_id));
 CREATE TABLE IF NOT EXISTS classification_appliers(classification_id TEXT NOT NULL REFERENCES classifications(id) ON DELETE CASCADE,principal_kind TEXT NOT NULL CHECK(principal_kind IN ('user','group')),principal_id TEXT NOT NULL,PRIMARY KEY(classification_id,principal_kind,principal_id));
 CREATE TABLE IF NOT EXISTS compartments(id INTEGER PRIMARY KEY AUTOINCREMENT,key TEXT UNIQUE NOT NULL,created_at TEXT);
 CREATE TABLE IF NOT EXISTS compartment_members(compartment_id INTEGER NOT NULL REFERENCES compartments(id),classification_id TEXT NOT NULL REFERENCES classifications(id),PRIMARY KEY(compartment_id,classification_id));
 CREATE TABLE IF NOT EXISTS classification_assignments(target_kind TEXT NOT NULL CHECK(target_kind IN ('memory','session','source','agent')),target_id TEXT NOT NULL,agent_id TEXT NOT NULL,classification_id TEXT NOT NULL REFERENCES classifications(id),applied_by TEXT,applied_at TEXT,PRIMARY KEY(target_kind,target_id,agent_id,classification_id));
 CREATE INDEX IF NOT EXISTS idx_classification_assignments_agent ON classification_assignments(agent_id,target_kind,target_id);
 CREATE TABLE IF NOT EXISTS evidence_citations(derived_kind TEXT NOT NULL CHECK(derived_kind IN ('attribute','memory','dependency','entity','aspect','assertion','head_entry','reflection','contradiction','head_revision','proposal','telemetry')),derived_id TEXT NOT NULL,agent_id TEXT NOT NULL,evidence_kind TEXT NOT NULL CHECK(evidence_kind IN ('memory','transcript','artifact','summary','attribute')),evidence_id TEXT NOT NULL,PRIMARY KEY(derived_kind,derived_id,evidence_kind,evidence_id));
 CREATE TABLE IF NOT EXISTS classification_access_version(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL);
 INSERT OR IGNORE INTO classification_access_version VALUES(1,0);
 "###)?;
    if upgrade {
        conn.execute_batch(r###"INSERT INTO evidence_citations SELECT * FROM evidence_citations_177_legacy;DROP TABLE evidence_citations_177_legacy;CREATE INDEX IF NOT EXISTS idx_evidence_citations_source ON evidence_citations(agent_id,evidence_kind,evidence_id)"###)?;
    }
    if query(
        conn,
        "SELECT 1 FROM sqlite_master WHERE name='idx_evidence_citations_reverse'",
        &[],
    )?
    .is_empty()
    {
        conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_evidence_citations_source ON evidence_citations(agent_id,evidence_kind,evidence_id)"###)?;
    }
    for table in [
        "memories",
        "embeddings",
        "embeddings_staging",
        "memory_hints",
        "memory_artifacts",
        "session_transcripts",
        "session_summaries",
        "session_checkpoints",
        "documents",
        "entities",
        "entity_aspects",
        "entity_attributes",
        "entity_dependencies",
        "epistemic_assertions",
        "ontology_proposals",
        "ontology_contradictions",
        "entity_communities",
        "temporal_edges",
        "daily_reflections",
        "dreaming_passes",
        "dreaming_tool_calls",
        "dreaming_history_nodes",
        "dreaming_attention",
        "memory_head_entries",
        "memory_head_revision_entries",
        "memory_search_telemetry",
        "session_recall_events",
        "cross_agent_messages",
    ] {
        if !exists(conn, table)? {
            continue;
        }
        let fields = columns(conn, table)?;
        if !fields.contains("compartment_id") {
            conn.execute_batch(&format!(r###"ALTER TABLE {table} ADD COLUMN compartment_id INTEGER REFERENCES compartments(id)"###))?;
        }
        if table == "memory_head_revision_entries" && fields.contains("revision_id") {
            continue;
        }
        let owner = if fields.contains("agent_id") {
            "agent_id,"
        } else {
            ""
        };
        conn.execute_batch(&format!(r###"CREATE INDEX IF NOT EXISTS idx_{table}_compartment ON {table}({owner}compartment_id)"###))?;
    }
    for table in [
        "classification_audience",
        "classification_appliers",
        "classifications",
        "compartment_members",
        "group_members",
        "users",
        "groups",
    ] {
        if !exists(conn, table)? {
            continue;
        }
        for event in if table == "users" {
            &["INSERT", "DELETE"][..]
        } else {
            &["INSERT", "UPDATE", "DELETE"][..]
        } {
            let suffix = event.to_lowercase();
            conn.execute_batch(&format!(r###"CREATE TRIGGER IF NOT EXISTS {table}_classification_access_{suffix} AFTER {event} ON {table} BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END"###))?;
        }
    }
    if exists(conn, "users")? {
        conn.execute_batch(r###"DROP TRIGGER IF EXISTS users_classification_access_update;CREATE TRIGGER users_classification_access_update AFTER UPDATE OF role,status,compliance ON users WHEN old.role IS NOT new.role OR old.status IS NOT new.status OR old.compliance IS NOT new.compliance BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END"###)?;
    }
    for store in ["embeddings", "embeddings_staging"] {
        if exists(conn, store)? && !columns(conn, store)?.contains("projection_compartment_id") {
            conn.execute_batch(&format!(r###"ALTER TABLE {store} ADD COLUMN projection_compartment_id INTEGER;UPDATE {store} SET projection_compartment_id=compartment_id"###))?;
        }
    }
    if exists(conn, "org_jobs")? {
        conn.execute_batch(r###"CREATE UNIQUE INDEX IF NOT EXISTS idx_classification_job_agent ON org_jobs(CASE WHEN json_valid(params_json) THEN json_extract(params_json,'$.target.agentId') END) WHERE status='running' AND kind IN ('classify','unclassify')"###)?;
    }
    if exists(conn, "memory_head_revision_entries")?
        && !columns(conn, "memory_head_revision_entries")?.contains("revision_id")
    {
        conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_head_revision_citation ON memory_head_revision_entries(agent_id,json_array(revision,entry_id))"###)?;
    }
    if exists(conn, "session_recall_events")? {
        conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_session_recall_citation ON session_recall_events(agent_id,json_array(session_key,context_epoch,item_kind,item_id))"###)?;
    }
    for (table, kind, key) in [
        ("memories", "memory", "id"),
        ("session_transcripts", "session", "session_key"),
    ] {
        if exists(conn, table)? {
            conn.execute_batch(&format!(r###"CREATE TRIGGER IF NOT EXISTS {table}_classification_cascade AFTER DELETE ON {table} BEGIN DELETE FROM classification_assignments WHERE target_kind='{kind}' AND target_id=old.{key} AND agent_id=old.agent_id;END"###))?;
        }
    }
    if exists(conn, "org_jobs")? {
        conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_classification_visibility ON org_jobs(kind,status) WHERE kind='classify' AND status IN ('pending','running','failed')"###)?;
    }
    install_evidence_purge_lifecycle(conn)?;
    install_write_guards(conn)?;
    backfill_evidence_citations(conn)?;
    crate::compartments::rebuild_base_compartment_fts(conn)?;
    if exists(conn, "memories_fts")? {
        crate::fts::create_memories_fts(conn)?;
    }
    Ok(())
}
fn install_trigger(conn: &mut dyn Connection, name: &str, sql: &str) -> Result<()> {
    let existing = query(
        conn,
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?",
        &[name.into()],
    )?;
    let canonical = |s: &str| s.trim().strip_suffix(';').unwrap_or(s.trim()).to_owned();
    if existing
        .first("sql")
        .and_then(Value::as_str)
        .is_some_and(|v| canonical(v) == canonical(sql))
    {
        return Ok(());
    }
    conn.execute_batch(&format!(
        "DROP TRIGGER IF EXISTS \"{}\";{sql}",
        name.replace('"', "\"\"")
    ))
}

fn citation(
    conn: &mut dyn Connection,
    agent: &str,
    row: &Rows,
    i: usize,
) -> Result<Option<(String, String)>> {
    let field = |name: &str| js_trim(row.value(i, name).and_then(Value::as_str).unwrap_or(""));
    let reference = field("ref");
    if let Some((kind, id)) = reference.split_once(':')
        && ["memory", "transcript", "artifact", "summary"].contains(&kind)
        && !id.is_empty()
        && !id
            .chars()
            .any(|c| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
    {
        return Ok(Some((kind.into(), id.into())));
    }
    let memory = field("memory_id");
    if !memory.is_empty() {
        return Ok(Some(("memory".into(), memory.into())));
    }
    let source = field("source_id");
    let path = field("source_path");
    if !path.is_empty() {
        return Ok(Some(("artifact".into(), path.into())));
    }
    for value in [source, reference] {
        if value.is_empty() {
            continue;
        }
        for value in [
            value.to_owned(),
            value
                .strip_prefix("transcript:")
                .unwrap_or(value)
                .to_owned(),
            value.strip_prefix("session:").unwrap_or(value).to_owned(),
            format!("transcript:{value}"),
            format!("session:{value}"),
        ] {
            if exists(conn, "session_transcripts")? {
                let t = query(
                    conn,
                    "SELECT session_key FROM session_transcripts WHERE agent_id=? AND session_key=?",
                    &[agent.into(), value.clone().into()],
                )?;
                if let Some(key) = t.first("session_key").and_then(Value::as_str) {
                    return Ok(Some(("transcript".into(), key.into())));
                }
            }
            if exists(conn, "memory_artifacts")? {
                let a = query(
                    conn,
                    "SELECT source_path FROM _legacy_artifact_lookup WHERE agent_id=? AND ref=? ORDER BY captured_at DESC LIMIT 1",
                    &[agent.into(), value.clone().into()],
                )?;
                if let Some(path) = a.first("source_path").and_then(Value::as_str) {
                    return Ok(Some(("artifact".into(), path.into())));
                }
            }
            for (table, key, kind) in [
                ("memories", "id", "memory"),
                ("session_summaries", "id", "summary"),
            ] {
                if exists(conn, table)?
                    && !query(
                        conn,
                        &format!("SELECT 1 FROM {table} WHERE agent_id=? AND {key}=?"),
                        &[agent.into(), value.clone().into()],
                    )?
                    .is_empty()
                {
                    return Ok(Some((kind.into(), value)));
                }
            }
        }
    }
    if let Some(kind) = row.value(i, "source_kind").and_then(Value::as_str)
        && ["memory", "transcript", "artifact", "summary"].contains(&kind)
        && !source.is_empty()
    {
        return Ok(Some((kind.into(), source.into())));
    }
    Ok(None)
}

pub fn backfill_evidence_citations(conn: &mut dyn Connection) -> Result<()> {
    let artifacts = exists(conn, "memory_artifacts")?;
    if artifacts {
        conn.execute_batch(r###"CREATE TEMP TABLE _legacy_artifact_lookup(agent_id TEXT,ref TEXT,source_path TEXT,captured_at TEXT)"###)?;
        for column in [
            "source_path",
            "source_node_id",
            "session_id",
            "session_key",
            "session_token",
        ] {
            conn.execute_batch(&format!(r###"INSERT INTO _legacy_artifact_lookup SELECT agent_id,{column},source_path,captured_at FROM memory_artifacts WHERE {column} IS NOT NULL"###))?;
        }
        conn.execute_batch(r###"CREATE INDEX _legacy_artifact_lookup_ref ON _legacy_artifact_lookup(agent_id,ref,captured_at DESC)"###)?;
    }
    let result = (|| -> Result<()> {
        for (table, kind) in [
            ("entity_attributes", "attribute"),
            ("entity_dependencies", "dependency"),
            ("entities", "entity"),
            ("entity_aspects", "aspect"),
        ] {
            if !exists(conn, table)? || !columns(conn, table)?.contains("proposal_evidence") {
                continue;
            }
            conn.execute_batch(&format!(r###"CREATE TEMP TABLE _legacy_citation_refs AS SELECT t.id,t.agent_id,
   CASE WHEN j.type='text' THEN j.value ELSE json_extract(j.value,'$.source_ref') END ref,
   CASE WHEN j.type='object' THEN json_extract(j.value,'$.memory_id') END memory_id,
   CASE WHEN j.type='object' THEN COALESCE(json_extract(j.value,'$.source_kind'),CASE WHEN COALESCE(json_extract(j.value,'$.transcript_id'),json_extract(j.value,'$.session_key')) IS NOT NULL THEN 'transcript' END) END source_kind,
   CASE WHEN j.type='object' THEN COALESCE(json_extract(j.value,'$.source_id'),json_extract(j.value,'$.transcript_id'),json_extract(j.value,'$.session_key'),json_extract(j.value,'$.session_id'),json_extract(j.value,'$.source')) END source_id,
   CASE WHEN j.type='object' THEN json_extract(j.value,'$.source_path') END source_path
   FROM {table} t,json_each(CASE WHEN json_valid(t.proposal_evidence) THEN CASE WHEN json_type(t.proposal_evidence)='array' THEN t.proposal_evidence ELSE '[]' END ELSE '[]' END) j WHERE j.type IN ('object','text')"###))?;

            let result = (|| -> Result<()> {
                let mut cursor = 0;
                loop {
                    let rows = query(
                        conn,
                        "SELECT rowid AS cursor,* FROM _legacy_citation_refs WHERE rowid>? ORDER BY rowid LIMIT 256",
                        &[cursor.into()],
                    )?;
                    if rows.is_empty() {
                        break;
                    }
                    for i in 0..rows.len() {
                        cursor =
                            rows.value(i, "cursor")
                                .and_then(Value::as_i64)
                                .ok_or_else(|| {
                                    Error::Invalid("Invalid evidence backfill cursor".into())
                                })?;
                        if let (Some(agent), Some(id)) = (
                            rows.value(i, "agent_id").and_then(Value::as_str),
                            rows.value(i, "id").and_then(Value::as_str),
                        ) && let Some((evidence_kind, evidence_id)) =
                            citation(conn, agent, &rows, i)?
                        {
                            run(
                                conn,
                                "INSERT OR IGNORE INTO evidence_citations(derived_kind,derived_id,agent_id,evidence_kind,evidence_id) VALUES (?,?,?,?,?)",
                                &[
                                    kind.into(),
                                    id.into(),
                                    agent.into(),
                                    evidence_kind.into(),
                                    evidence_id.into(),
                                ],
                            )?;
                        }
                    }
                }
                Ok(())
            })();
            conn.execute_batch(r###"DROP TABLE _legacy_citation_refs"###)?;
            result?;
        }
        for (table, id, kind, source) in [
            (
                "derived_memory_sources",
                "derived_memory_id",
                "source_kind",
                "source_id",
            ),
            (
                "aggregate_memory_sources",
                "aggregate_memory_id",
                "'memory'",
                "source_memory_id",
            ),
            (
                "aggregate_evidence_sources",
                "aggregate_memory_id",
                "source_kind",
                "source_id",
            ),
        ] {
            if exists(conn, table)? {
                conn.execute_batch(&format!(r###"INSERT OR IGNORE INTO evidence_citations(derived_kind,derived_id,agent_id,evidence_kind,evidence_id) SELECT 'memory',{id},agent_id,{kind},{source} FROM {table} WHERE {kind} IN ('memory','transcript','artifact','summary') AND typeof({source})='text' AND length({source})>0"###))?;
            }
        }
        Ok(())
    })();
    if artifacts {
        conn.execute_batch(r###"DROP TABLE _legacy_artifact_lookup"###)?;
    }
    result
}
pub fn install_write_guards(conn: &mut dyn Connection) -> Result<()> {
    for table in [
        "cross_agent_messages",
        "memories",
        "memory_artifacts",
        "session_transcripts",
        "session_summaries",
        "session_checkpoints",
        "documents",
        "memory_hints",
        "embeddings",
        "embeddings_staging",
    ] {
        if !exists(conn, table)? {
            continue;
        }
        let fields = columns(conn, table)?;
        let owner = if table == "cross_agent_messages" {
            "from_agent_id"
        } else {
            "agent_id"
        };
        if !fields.contains(owner) {
            continue;
        }
        let mut sessions = ["session_key", "session_id", "from_session_key"]
            .into_iter()
            .filter(|c| fields.contains(*c))
            .map(|c| format!("new.{c}"))
            .collect::<Vec<_>>();
        let sources = ["source_id", "source_ref"]
            .into_iter()
            .filter(|c| fields.contains(*c))
            .map(|c| format!("new.{c}"))
            .collect::<Vec<_>>();
        if table == "memories" && fields.contains("source_id") {
            sessions.push("new.source_id".into());
        }
        let memory = match table {
            "memories" => "new.id",
            "memory_hints" => "new.memory_id",
            t if t.starts_with("embeddings") => {
                "CASE WHEN new.source_type='memory' THEN new.source_id END"
            }
            _ => "NULL",
        };
        let agent = if table.starts_with("embeddings") {
            format!("COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id={memory}))")
        } else {
            format!("new.{owner}")
        };
        let lookup = |kind: &str, targets: &str| {
            format!(
                "SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id={agent} AND a.target_kind='{kind}' AND a.target_id IN ({targets})"
            )
        };
        let session_targets = |session: &str| {
            format!(
                "{session},'session:'||{session},CASE WHEN substr({session},1,8)='session:' THEN substr({session},9) END"
            )
        };
        let source_targets = |source: &str| {
            format!(
                "WITH RECURSIVE positions(pos) AS (SELECT instr({source},':') UNION ALL SELECT pos+instr(substr({source},pos+1),':') FROM positions WHERE pos>0 AND instr(substr({source},pos+1),':')>0) SELECT {source} UNION SELECT substr({source},1,pos-1) FROM positions WHERE pos>0"
            )
        };
        let mut required = vec![lookup("agent", &agent), lookup("memory", memory)];
        required.extend(
            sessions
                .iter()
                .map(|s| lookup("session", &session_targets(s))),
        );
        required.extend(sources.iter().map(|s| lookup("source", &source_targets(s))));
        if table == "session_checkpoints" {
            let owners = "SELECT agent_id FROM session_transcripts WHERE session_key=new.session_key UNION SELECT agent_id FROM session_claims WHERE session_key=new.session_key";
            for (kind, targets) in [
                ("agent", "o.agent_id".into()),
                ("session", session_targets("new.session_key")),
            ] {
                required.push(format!("SELECT a.classification_id FROM ({owners}) o JOIN classification_assignments a ON a.agent_id=o.agent_id AND a.target_kind='{kind}' AND a.target_id IN ({targets}) WHERE new.agent_id IS NULL"));
            }
            required.push("SELECT a.classification_id FROM session_transcripts t JOIN classification_assignments a ON a.agent_id=t.agent_id AND a.target_kind='source' AND a.target_id=t.source_id WHERE new.agent_id IS NULL AND t.session_key=new.session_key".into());
        }
        if table == "memory_hints" || table.starts_with("embeddings") {
            required.push(format!("SELECT cm.classification_id FROM memories p JOIN compartment_members cm ON cm.compartment_id=p.compartment_id WHERE p.id={memory} AND (new.agent_id IS NULL OR p.agent_id=new.agent_id)"));
        }
        let scope = [
            "compartment_id",
            "from_agent_id",
            "from_session_key",
            "agent_id",
            "session_key",
            "session_id",
            "source_id",
            "source_ref",
            "source_type",
            "memory_id",
            "id",
        ]
        .into_iter()
        .filter(|c| fields.contains(*c))
        .collect::<Vec<_>>();
        for event in ["INSERT", "UPDATE"] {
            let update = if event == "UPDATE" {
                format!(" OF {}", scope.join(","))
            } else {
                String::new()
            };
            let changed = if event == "UPDATE" {
                format!(
                    " WHEN {}",
                    scope
                        .iter()
                        .map(|c| format!("old.{c} IS NOT new.{c}"))
                        .collect::<Vec<_>>()
                        .join(" OR ")
                )
            } else {
                String::new()
            };
            let suffix = event.to_lowercase();
            let extra = if table == "session_checkpoints" && event == "INSERT" {
                "SELECT RAISE(ABORT,'agent_required') WHERE new.agent_id IS NULL;"
            } else {
                ""
            };
            let required = required.join(" UNION ");
            install_trigger(
                conn,
                &format!("{table}_compartment_{suffix}"),
                &format!(
                    "CREATE TRIGGER {table}_compartment_{suffix} BEFORE {event}{update} ON {table}{changed} BEGIN {extra} SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM ({required}) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END"
                ),
            )?;
        }
    }
    Ok(())
}

fn key_sql(columns: &[&str], qualifier: Option<&str>) -> String {
    let terms = columns
        .iter()
        .map(|c| qualifier.map_or_else(|| (*c).to_owned(), |q| format!("{q}.{c}")))
        .collect::<Vec<_>>()
        .join(",");
    if columns.len() == 1 {
        terms
    } else {
        format!("json_array({terms})")
    }
}

pub fn install_evidence_purge_lifecycle(conn: &mut dyn Connection) -> Result<()> {
    configure_evidence_purge_connection(conn)?;
    if exists(conn, "evidence_citations")? {
        conn.execute_batch("CREATE INDEX IF NOT EXISTS idx_dreaming_citation_purge_lookup ON evidence_citations(agent_id,derived_kind,derived_id,evidence_kind,evidence_id)")?;
    }
    let entry = if columns(conn, "memory_head_entries")?.contains("id") {
        "id"
    } else {
        "entry_id"
    };
    let revision = if columns(conn, "memory_head_revision_entries")?.contains("revision_id") {
        "revision_id"
    } else {
        "revision"
    };
    let derived: &[(&str, &str, &[&str])] = &[
        ("entity", "entities", &["id"]),
        ("attribute", "entity_attributes", &["id"]),
        ("dependency", "entity_dependencies", &["id"]),
        ("aspect", "entity_aspects", &["id"]),
        ("assertion", "epistemic_assertions", &["id"]),
        ("memory", "memories", &["id"]),
        ("reflection", "daily_reflections", &["id"]),
        ("proposal", "ontology_proposals", &["id"]),
        ("contradiction", "ontology_contradictions", &["id"]),
        ("community", "entity_communities", &["id"]),
        ("head_entry", "memory_head_entries", &[entry]),
        (
            "head_revision",
            "memory_head_revision_entries",
            &[revision, "entry_id"],
        ),
        ("alias", "entity_aliases", &["id"]),
        ("telemetry", "memory_search_telemetry", &["id"]),
        (
            "telemetry",
            "session_recall_events",
            &["session_key", "context_epoch", "item_kind", "item_id"],
        ),
    ];
    for (table, kind, key) in [
        ("memories", "memory", "id"),
        ("session_transcripts", "transcript", "session_key"),
        ("memory_artifacts", "artifact", "source_path"),
        ("session_summaries", "summary", "id"),
        ("entity_attributes", "attribute", "id"),
    ] {
        if !exists(conn, table)? {
            continue;
        }
        let affected = format!(
            "SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='{kind}' AND evidence_id=old.{key}"
        );
        let mut deletes = String::new();
        for (derived_kind, target, cols) in derived {
            if !exists(conn, target)? {
                continue;
            }
            let target_key = key_sql(cols, None);
            let qualified = key_sql(cols, Some(target));
            let person =
                if *target == "entities" && columns(conn, "entities")?.contains("person_user_id") {
                    "AND person_user_id IS NULL"
                } else {
                    ""
                };
            deletes.push_str(&format!("DELETE FROM {target} WHERE agent_id=old.agent_id {person} AND {target_key} IN (SELECT derived_id FROM ({affected}) WHERE derived_kind='{derived_kind}') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='{derived_kind}' AND c.derived_id={qualified} AND NOT(c.evidence_kind='{kind}' AND c.evidence_id=old.{key}));"));
        }
        let enqueue = if exists(conn, "org_jobs")? {
            format!(
                "UPDATE org_jobs SET status='pending',progress_json=NULL,error=NULL,finished_at=NULL WHERE kind='recompute' AND status IN ('pending','running') AND json_extract(params_json,'$.agentId')=old.agent_id AND EXISTS({affected}); INSERT INTO org_jobs(id,kind,status,params_json,created_at) SELECT 'job_recompute_'||lower(hex(randomblob(16))),'recompute','pending',json_object('agentId',old.agent_id),datetime('now') WHERE EXISTS({affected}) AND NOT EXISTS(SELECT 1 FROM org_jobs WHERE kind='recompute' AND status IN ('pending','running') AND json_extract(params_json,'$.agentId')=old.agent_id);"
            )
        } else {
            String::new()
        };
        install_trigger(
            conn,
            &format!("{table}_evidence_purge"),
            &format!(
                "CREATE TRIGGER {table}_evidence_purge AFTER DELETE ON {table} BEGIN {enqueue}{deletes} DELETE FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='{kind}' AND evidence_id=old.{key}; END"
            ),
        )?;
    }
    for (kind, table, cols) in derived {
        if !exists(conn, table)? {
            continue;
        }
        let old_key = key_sql(cols, Some("old"));
        install_trigger(
            conn,
            &format!("{table}_citation_purge"),
            &format!(
                "CREATE TRIGGER {table}_citation_purge AFTER DELETE ON {table} BEGIN DELETE FROM evidence_citations WHERE derived_kind='{kind}' AND agent_id=old.agent_id AND derived_id={old_key}; END"
            ),
        )?;
    }
    Ok(())
}
pub fn configure_evidence_purge_connection(conn: &mut dyn Connection) -> Result<()> {
    conn.execute_batch("PRAGMA recursive_triggers=ON")
}
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c| matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}
