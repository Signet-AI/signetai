use super::{Artifacts, Context, helpers::has_table};
use crate::{Connection, Params, Result};

pub(crate) const VIEW: &str = "agent_write_fence";

pub(super) const ARTIFACTS: Artifacts = Artifacts {
    tables: &[],
    indexes: &[],
    columns: &[],
    verify: Some(verify),
};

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
    "transcript_import_conversations",
    "session_transcripts",
    "session_summaries",
    "session_claims",
    "session_checkpoints",
    "summary_jobs",
    "hook_transcript_uploads",
    "hook_transcript_heads",
    "hook_transcript_chunks",
    "hook_transcript_receipts",
];

fn conditions() -> impl Iterator<Item = (&'static str, &'static str, String)> {
    AGENT_TABLES.iter().map(|&table| {
        let owner = if table == "agents" { "id" } else { "agent_id" };
        (table, owner, format!("NEW.{owner}"))
    }).chain([
        ("board_topics", "created_by_agent_id", "NEW.created_by_agent_id".into()),
        ("board_threads", "author_agent_id", "NEW.author_agent_id".into()),
        ("board_projection_recipients", "recipient_agent_id,post_id", "NEW.recipient_agent_id, (SELECT author_agent_id FROM board_posts WHERE id=NEW.post_id)".into()),
        ("board_posts", "author_agent_id,thread_id", "NEW.author_agent_id, (SELECT author_agent_id FROM board_threads WHERE id=NEW.thread_id)".into()),
        ("memory_jobs", "memory_id,document_id", "(SELECT agent_id FROM memories WHERE id=NEW.memory_id), (SELECT agent_id FROM documents WHERE id=NEW.document_id)".into()),
        ("document_memories", "memory_id,document_id", "(SELECT agent_id FROM memories WHERE id=NEW.memory_id), (SELECT agent_id FROM documents WHERE id=NEW.document_id)".into()),
    ])
}

fn trigger_name(table: &str, action: &str) -> String {
    format!("agent_write_fence_{table}_{action}")
}

pub(super) fn up(conn: &mut dyn Connection, _ctx: &Context) -> Result<()> {
    conn.execute_batch(&format!(
        "CREATE VIEW IF NOT EXISTS {VIEW} AS SELECT agent_id FROM agent_purge_progress
         UNION ALL SELECT id AS agent_id FROM agents WHERE archived_at IS NOT NULL;"
    ))?;
    for (table, columns, targets) in conditions() {
        if table == "embeddings" && !has_table(conn, table)? {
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

fn verify(conn: &mut dyn Connection) -> Result<Option<String>> {
    let views = conn.query(
        "SELECT name FROM sqlite_schema WHERE type='view' AND name=?",
        Params::Positional(&[VIEW.into()]),
    )?;
    if views.is_empty() {
        return Ok(Some(format!("missing view {VIEW}")));
    }
    let triggers = conn.query(
        "SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'agent_write_fence_*'",
        Params::None,
    )?;
    for (table, _, _) in conditions() {
        if table == "embeddings" && !has_table(conn, table)? {
            continue;
        }
        for action in ["insert", "retarget"] {
            let expected = trigger_name(table, action);
            if !(0..triggers.len()).any(|index| {
                triggers.value(index, "name").and_then(crate::Value::as_str)
                    == Some(expected.as_str())
            }) {
                return Ok(Some(format!("missing trigger {expected}")));
            }
        }
    }
    Ok(None)
}
