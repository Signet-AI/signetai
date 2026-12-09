use crate::compartments::{
    CompartmentWriteScope, columns, compartment_for_write, definition, exists, query, run,
};
use crate::{Connection, Result};
use crate::{Error, Value};
fn rewrite(pattern: &str, text: &str, replacement: &str) -> Result<String> {
    Ok(regex::Regex::new(pattern)
        .map_err(|e| Error::Invalid(e.to_string()))?
        .replace(text, replacement)
        .into_owned())
}
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[],
    indexes: &[
        "idx_session_checkpoints_author",
        "idx_cross_agent_messages_compartment",
        "idx_memories_dedupe_scope",
        "idx_memories_idempotency_scope",
    ],
    columns: &[
        super::ColumnArtifact {
            table: "session_checkpoints",
            column: "author_user_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "cross_agent_messages",
            column: "author_user_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "cross_agent_messages",
            column: "compartment_id",
            optional: false,
        },
    ],
};

pub(super) fn up(conn: &mut dyn Connection) -> Result<()> {
    for table in [
        "embeddings",
        "embeddings_staging",
        "evidence_citations",
        "embedding_index_failures",
    ] {
        let Some(schema) = definition(conn, table)? else {
            continue;
        };
        let rewritten = if table == "evidence_citations" {
            if schema.contains("'community'") {
                schema.clone()
            } else {
                schema.replacen("'telemetry'", "'telemetry','community'", 1)
            }
        } else if table == "embedding_index_failures" {
            rewrite(
                r"(?i)UNIQUE\s*\(content_hash,\s*target_fingerprint\)",
                &schema,
                "UNIQUE(agent_id,source_type,source_id,content_hash,target_fingerprint)",
            )?
        } else {
            rewrite(
                r"(?i)(content_hash\s+TEXT\s+NOT NULL)\s+UNIQUE",
                &schema,
                "$1",
            )?
        };
        if rewritten == schema {
            continue;
        }
        let objects = query(
            conn,
            "SELECT type,name,sql FROM sqlite_master WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL",
            &[table.into()],
        )?;
        let references = query(
            conn,
            "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name<>? AND instr(sql,?)>0",
            &[table.into(), table.into()],
        )?;
        for i in 0..references.len() {
            if let Some(name) = references.value(i, "name").and_then(Value::as_str) {
                conn.execute_batch(&format!("DROP TRIGGER \"{}\"", name.replace('"', "\"\"")))?;
            }
        }
        let temporary = format!("{table}_write_inheritance");
        conn.execute_batch(&rewrite(
            r#"(?i)^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(?:"[^"]+"|[^\s(]+)"#,
            &rewritten,
            &format!("CREATE TABLE {temporary}"),
        )?)?;
        let fields = query(conn, &format!("PRAGMA table_info({table})"), &[])?;
        let names = (0..fields.len())
            .filter_map(|i| fields.value(i, "name").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(",");
        conn.execute_batch(&format!(
            r###"INSERT INTO {temporary}({names}) SELECT {names} FROM {table}"###
        ))?;
        conn.execute_batch(&format!(r###"DROP TABLE {table}"###))?;
        conn.execute_batch(&format!(r###"ALTER TABLE {temporary} RENAME TO {table}"###))?;

        for i in 0..objects.len() {
            if objects.value(i, "name").and_then(Value::as_str)
                == Some("idx_embeddings_content_hash_unique")
            {
                continue;
            }
            if let Some(sql) = objects.value(i, "sql").and_then(Value::as_str) {
                conn.execute_batch(sql)?;
            }
        }
        for i in 0..references.len() {
            if let Some(sql) = references.value(i, "sql").and_then(Value::as_str) {
                conn.execute_batch(sql)?;
            }
        }
        if table == "embeddings" || table == "embeddings_staging" {
            conn.execute_batch(&format!(r###"CREATE INDEX {table}_parent_content_hash ON {table}(agent_id,source_type,source_id,content_hash)"###))?;
        }
    }
    conn.execute_batch(r###"DROP INDEX IF EXISTS idx_embeddings_content_hash_unique"###)?;
    for table in ["embeddings", "embeddings_staging"] {
        if exists(conn, table)? {
            conn.execute_batch(&format!(r###"CREATE INDEX IF NOT EXISTS {table}_parent_content_hash ON {table}(agent_id,source_type,source_id,content_hash)"###))?;
        }
    }
    if exists(conn, "org_jobs")? {
        conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_pending_classification_write_scope ON org_jobs(kind,status,json_extract(params_json,'$.target.agentId'),json_extract(params_json,'$.target.kind'),json_extract(params_json,'$.target.id')) WHERE json_valid(params_json)"###)?;
    }
    if exists(conn, "classification_assignments")? {
        conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_classification_assignments_write_scope ON classification_assignments(agent_id,target_kind,target_id,classification_id)"###)?;
    }
    let unique = regex::Regex::new(r"(?i)^CREATE\s+UNIQUE\s+INDEX")
        .map_err(|e| Error::Invalid(e.to_string()))?;
    let key = regex::Regex::new(r"(?i)\b(content_hash|idempotency_key)\b")
        .map_err(|e| Error::Invalid(e.to_string()))?;
    for table in [
        "memories",
        "embeddings",
        "embeddings_staging",
        "session_transcripts",
        "memory_artifacts",
        "documents",
    ] {
        let indexes = query(
            conn,
            "SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL",
            &[table.into()],
        )?;
        for i in 0..indexes.len() {
            if let (Some(sql), Some(name)) = (
                indexes.value(i, "sql").and_then(Value::as_str),
                indexes.value(i, "name").and_then(Value::as_str),
            ) && unique.is_match(sql)
                && key.is_match(sql)
            {
                conn.execute_batch(&format!("DROP INDEX \"{}\"", name.replace('"', "\"\"")))?;
                conn.execute_batch(&unique.replace(sql, "CREATE INDEX"))?;
            }
        }
    }
    if exists(conn, "memories")? {
        conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_memories_dedupe_scope ON memories(agent_id,project,visibility,compartment_id,content_hash) WHERE is_deleted=0"###)?;
        conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_memories_idempotency_scope ON memories(agent_id,project,visibility,compartment_id,idempotency_key) WHERE is_deleted=0"###)?;
    }
    for (table, fields) in [
        ("session_checkpoints", &[("author_user_id", "TEXT")][..]),
        (
            "cross_agent_messages",
            &[("author_user_id", "TEXT"), ("compartment_id", "INTEGER")][..],
        ),
    ] {
        if !exists(conn, table)? {
            continue;
        }
        let present = columns(conn, table)?;
        for (name, definition) in fields {
            if !present.contains(*name) {
                conn.execute_batch(&format!(
                    r###"ALTER TABLE {table} ADD COLUMN {name} {definition}"###
                ))?;
            }
        }
    }
    if exists(conn, "session_checkpoints")? {
        conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_session_checkpoints_author ON session_checkpoints(author_user_id)"###)?;
    }
    if exists(conn, "cross_agent_messages")? {
        conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_cross_agent_messages_compartment ON cross_agent_messages(from_agent_id,compartment_id)"###)?;
    }
    super::v177_classifications::install_write_guards(conn)?;
    if exists(conn, "cross_agent_messages")? {
        let now = query(conn, "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') now", &[])?
            .first("now")
            .cloned()
            .unwrap_or(Value::Null);
        let mut cursor = String::new();
        loop {
            let rows = query(
                conn,
                "SELECT id,from_agent_id,from_session_key FROM cross_agent_messages WHERE id>? ORDER BY id LIMIT 2000",
                &[cursor.clone().into()],
            )?;
            if rows.is_empty() {
                break;
            }
            for i in 0..rows.len() {
                let id = rows
                    .value(i, "id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| Error::Invalid("invalid_message_owner".into()))?;
                let agent = rows
                    .value(i, "from_agent_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| Error::Invalid("invalid_message_owner".into()))?;
                let c = compartment_for_write(
                    conn,
                    &CompartmentWriteScope {
                        agent_id: agent,
                        session_key: rows.value(i, "from_session_key").and_then(Value::as_str),
                        ..Default::default()
                    },
                    now.as_str().unwrap_or(""),
                )?;
                run(
                    conn,
                    "UPDATE cross_agent_messages SET compartment_id=? WHERE id=?",
                    &[c.into(), id.into()],
                )?;
                cursor = id.into();
            }
        }
    }
    super::v177_classifications::install_evidence_purge_lifecycle(conn)?;

    Ok(())
}
