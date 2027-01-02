use super::helpers::has_table;
use crate::{Connection, Params, Result, Rows, Value};
use std::collections::BTreeSet;

const VIEW: &str = "agent_write_fence";
const ERASURE_VIEW: &str = "agent_erasure_fence";

const AGENT_TABLES: &[&str] = &[
    "agents",
    "memories",
    "memories_cold",
    "embeddings",
    "embeddings_staging",
    "memory_hints",
    "memory_artifacts",
    "memory_md_heads",
    "memory_head_revisions",
    "memory_head_revision_entries",
    "memory_head_entries",
    "memory_head_publications",
    "memory_thread_heads",
    "documents",
    "document_import_jobs",
    "transcript_capture_jobs",
    "transcript_recovery_files",
    "transcript_recovery_frontiers",
    "transcript_import_conversations",
    "session_transcripts",
    "session_transcript_turns",
    "session_summaries",
    "session_claims",
    "session_checkpoints",
    "summary_jobs",
    "hook_transcript_uploads",
    "hook_transcript_heads",
    "hook_transcript_chunks",
    "hook_transcript_receipts",
    "cross_agent_message_receipts",
    "cross_agent_message_wakes",
    "source_import_jobs",
    "source_import_files",
    "import_admission_ledger",
    "entities",
    "entity_aliases",
    "entity_aspects",
    "entity_attributes",
    "entity_communities",
    "entity_cooccurrence",
    "entity_dependencies",
    "entity_retrieval_stats",
    "epistemic_assertions",
    "evidence_citations",
    "ontology_contradictions",
    "ontology_proposals",
    "session_context_epochs",
    "session_recall_events",
    "session_scores",
    "embedding_usage",
    "board_notices",
    "board_reads",
    "classification_assignments",
    "dreaming_passes",
    "memory_search_telemetry",
    "path_feedback_events",
    "path_feedback_sessions",
    "path_feedback_stats",
    "skill_invocations",
];

fn conditions() -> impl Iterator<Item = (&'static str, &'static str, String)> {
    AGENT_TABLES.iter().map(|&table| {
        let owner = if table == "agents" { "id" } else { "agent_id" };
        (table, owner, format!("NEW.{owner}"))
    }).chain([
        ("board_topics", "created_by_agent_id", "NEW.created_by_agent_id".into()),
        ("board_threads", "author_agent_id", "NEW.author_agent_id".into()),
        ("api_keys", "agent_id,parent_key_id", "NEW.agent_id,(SELECT agent_id FROM api_keys WHERE id=NEW.parent_key_id)".into()),
        ("dreaming_pass_classification_epochs", "agent_id,pass_id", "NEW.agent_id,(SELECT agent_id FROM dreaming_passes WHERE id=NEW.pass_id)".into()),
        ("cross_agent_messages", "from_agent_id,to_agent_id,to_session_agent_id", "NEW.from_agent_id,NEW.to_agent_id,NEW.to_session_agent_id".into()),
        ("board_projection_recipients", "recipient_agent_id,post_id", "NEW.recipient_agent_id, (SELECT p.author_agent_id FROM board_posts p WHERE p.id=NEW.post_id), (SELECT t.author_agent_id FROM board_threads t JOIN board_posts p ON p.thread_id=t.id WHERE p.id=NEW.post_id)".into()),
        ("board_posts", "author_agent_id,thread_id", "NEW.author_agent_id, (SELECT author_agent_id FROM board_threads WHERE id=NEW.thread_id)".into()),
        ("memory_jobs", "memory_id,document_id", "(SELECT agent_id FROM memories WHERE id=NEW.memory_id), (SELECT agent_id FROM documents WHERE id=NEW.document_id)".into()),
        ("document_memories", "memory_id,document_id", "(SELECT agent_id FROM memories WHERE id=NEW.memory_id), (SELECT agent_id FROM documents WHERE id=NEW.document_id)".into()),
    ])
}

fn trigger_name(table: &str, action: &str) -> String {
    format!("agent_write_fence_{table}_{action}")
}

fn names(rows: &Rows) -> BTreeSet<&str> {
    (0..rows.len())
        .filter_map(|index| rows.value(index, "name").and_then(Value::as_str))
        .collect()
}

fn table_names(conn: &mut dyn Connection) -> Result<Rows> {
    conn.query(
        "SELECT name FROM sqlite_schema WHERE type='table'",
        Params::None,
    )
}

pub(super) fn install(conn: &mut dyn Connection) -> Result<()> {
    conn.execute_batch(&format!(
        "CREATE VIEW IF NOT EXISTS {VIEW} AS SELECT agent_id FROM agent_purge_progress
         UNION ALL SELECT id AS agent_id FROM agents WHERE archived_at IS NOT NULL;
         CREATE VIEW IF NOT EXISTS {ERASURE_VIEW} AS SELECT agent_id FROM agent_purge_progress
         WHERE job_id <> ('legacy-archive:' || agent_id);"
    ))?;
    let tables = table_names(conn)?;
    let existing = names(&tables);
    for (table, columns, targets) in conditions() {
        if !existing.contains(table) {
            continue;
        }
        let changed = columns
            .split(',')
            .map(|column| format!("NEW.{column} IS NOT OLD.{column}"))
            .collect::<Vec<_>>()
            .join(" OR ");
        for (action, event, predicate) in [
            (
                "insert",
                "INSERT".into(),
                format!("agent_id IN ({targets})"),
            ),
            (
                "retarget",
                format!("UPDATE OF {columns}"),
                format!(
                    "agent_id IN ({targets}, {})",
                    targets.replace("NEW.", "OLD.")
                ),
            ),
        ] {
            let trigger = trigger_name(table, action);
            let applies = if action == "insert" {
                String::new()
            } else {
                format!("({changed}) AND ")
            };
            let fence = if table == "agents" {
                "agent_purge_progress"
            } else if action == "insert"
                && matches!(
                    table,
                    "embeddings" | "embeddings_staging" | "session_transcript_turns"
                )
            {
                ERASURE_VIEW
            } else {
                VIEW
            };
            conn.execute_batch(&format!(
                "CREATE TRIGGER IF NOT EXISTS {trigger} BEFORE {event} ON {table}
                 WHEN {applies}EXISTS(SELECT 1 FROM {fence} WHERE {predicate})
                 BEGIN SELECT RAISE(ABORT, 'agent_write_fenced'); END;"
            ))?;
        }
    }
    Ok(())
}

pub(super) fn verify(conn: &mut dyn Connection) -> Result<Option<String>> {
    let views = conn.query(
        "SELECT name FROM sqlite_schema WHERE type='view' AND name IN (?,?)",
        Params::Positional(&[VIEW.into(), ERASURE_VIEW.into()]),
    )?;
    let installed = names(&views);
    if let Some(missing) = [VIEW, ERASURE_VIEW]
        .into_iter()
        .find(|view| !installed.contains(view))
    {
        return Ok(Some(format!("missing view {missing}")));
    }
    let triggers = conn.query(
        "SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'agent_write_fence_*'",
        Params::None,
    )?;
    let installed = names(&triggers);
    for (table, _, _) in conditions() {
        for action in ["insert", "retarget"] {
            let expected = trigger_name(table, action);
            if !installed.contains(expected.as_str()) {
                if table == "embeddings" && !has_table(conn, table)? {
                    break;
                }
                return Ok(Some(format!("missing trigger {expected}")));
            }
        }
    }
    Ok(None)
}
