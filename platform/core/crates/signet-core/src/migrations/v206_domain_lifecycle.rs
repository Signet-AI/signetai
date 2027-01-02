use super::helpers::add_column;
use super::{Artifacts, ColumnArtifact, Context, agent_write_fence};
use crate::{Connection, Params, Result, Value};

const COLUMNS: &[(&str, &str, &str)] = &[
    (
        "memory_jobs",
        "lease_generation",
        "INTEGER NOT NULL DEFAULT 0",
    ),
    ("memory_jobs", "lease_expires_at", "TEXT"),
    ("memory_jobs", "settled_request_id", "TEXT"),
    ("transcript_capture_jobs", "lease_token", "TEXT"),
    (
        "transcript_capture_jobs",
        "lease_generation",
        "INTEGER NOT NULL DEFAULT 0",
    ),
    ("transcript_capture_jobs", "lease_expires_at", "TEXT"),
    ("transcript_capture_jobs", "settled_request_id", "TEXT"),
    ("transcript_capture_jobs", "next_attempt_at", "TEXT"),
    ("transcript_capture_jobs", "failure_phase", "TEXT"),
    ("transcript_capture_jobs", "compartment_id", "INTEGER"),
    ("board_posts", "lease_token", "TEXT"),
    (
        "board_posts",
        "lease_generation",
        "INTEGER NOT NULL DEFAULT 0",
    ),
    ("board_posts", "lease_expires_at", "TEXT"),
    ("board_posts", "settled_request_id", "TEXT"),
    (
        "board_posts",
        "projection_attempts",
        "INTEGER NOT NULL DEFAULT 0",
    ),
    ("board_posts", "projection_next_attempt_at", "TEXT"),
    ("board_posts", "projection_error", "TEXT"),
];

pub(super) const ARTIFACTS: Artifacts = Artifacts {
    tables: &[
        "agent_purge_progress",
        "agent_purge_artifacts",
        "board_projection_recipients",
    ],
    indexes: &[
        "idx_capture_pending_attempt",
        "idx_board_projection_pending",
    ],
    verify: Some(agent_write_fence::verify),
    columns: &[
        ColumnArtifact {
            table: "memory_jobs",
            column: "lease_generation",
            optional: false,
        },
        ColumnArtifact {
            table: "memory_jobs",
            column: "lease_expires_at",
            optional: false,
        },
        ColumnArtifact {
            table: "memory_jobs",
            column: "settled_request_id",
            optional: false,
        },
        ColumnArtifact {
            table: "transcript_capture_jobs",
            column: "lease_token",
            optional: false,
        },
        ColumnArtifact {
            table: "transcript_capture_jobs",
            column: "lease_generation",
            optional: false,
        },
        ColumnArtifact {
            table: "transcript_capture_jobs",
            column: "lease_expires_at",
            optional: false,
        },
        ColumnArtifact {
            table: "transcript_capture_jobs",
            column: "settled_request_id",
            optional: false,
        },
        ColumnArtifact {
            table: "transcript_capture_jobs",
            column: "next_attempt_at",
            optional: false,
        },
        ColumnArtifact {
            table: "transcript_capture_jobs",
            column: "failure_phase",
            optional: false,
        },
        ColumnArtifact {
            table: "transcript_capture_jobs",
            column: "compartment_id",
            optional: false,
        },
        ColumnArtifact {
            table: "board_posts",
            column: "lease_token",
            optional: false,
        },
        ColumnArtifact {
            table: "board_posts",
            column: "lease_generation",
            optional: false,
        },
        ColumnArtifact {
            table: "board_posts",
            column: "lease_expires_at",
            optional: false,
        },
        ColumnArtifact {
            table: "board_posts",
            column: "settled_request_id",
            optional: false,
        },
        ColumnArtifact {
            table: "board_posts",
            column: "projection_attempts",
            optional: false,
        },
        ColumnArtifact {
            table: "board_posts",
            column: "projection_next_attempt_at",
            optional: false,
        },
        ColumnArtifact {
            table: "board_posts",
            column: "projection_error",
            optional: false,
        },
        ColumnArtifact {
            table: "agent_purge_progress",
            column: "agent_id",
            optional: false,
        },
        ColumnArtifact {
            table: "agent_purge_progress",
            column: "job_id",
            optional: false,
        },
        ColumnArtifact {
            table: "agent_purge_progress",
            column: "generation",
            optional: false,
        },
        ColumnArtifact {
            table: "agent_purge_progress",
            column: "phase",
            optional: false,
        },
        ColumnArtifact {
            table: "agent_purge_progress",
            column: "cursor",
            optional: false,
        },
        ColumnArtifact {
            table: "agent_purge_progress",
            column: "error",
            optional: false,
        },
        ColumnArtifact {
            table: "agent_purge_progress",
            column: "updated_at",
            optional: false,
        },
        ColumnArtifact {
            table: "board_projection_recipients",
            column: "post_id",
            optional: false,
        },
        ColumnArtifact {
            table: "board_projection_recipients",
            column: "recipient_agent_id",
            optional: false,
        },
        ColumnArtifact {
            table: "board_projection_recipients",
            column: "artifact_id",
            optional: false,
        },
        ColumnArtifact {
            table: "board_projection_recipients",
            column: "generation",
            optional: false,
        },
        ColumnArtifact {
            table: "board_projection_recipients",
            column: "completed_at",
            optional: false,
        },
        ColumnArtifact {
            table: "agent_purge_artifacts",
            column: "job_id",
            optional: false,
        },
        ColumnArtifact {
            table: "agent_purge_artifacts",
            column: "generation",
            optional: false,
        },
        ColumnArtifact {
            table: "agent_purge_artifacts",
            column: "artifact_key",
            optional: false,
        },
        ColumnArtifact {
            table: "agent_purge_artifacts",
            column: "kind",
            optional: false,
        },
        ColumnArtifact {
            table: "agent_purge_artifacts",
            column: "path",
            optional: false,
        },
        ColumnArtifact {
            table: "agent_purge_artifacts",
            column: "removed_at",
            optional: false,
        },
    ],
};

fn without_triggers(
    conn: &mut dyn Connection,
    change: impl FnOnce(&mut dyn Connection) -> Result<()>,
) -> Result<()> {
    let triggers = conn.query(
        "SELECT name,sql FROM sqlite_schema WHERE type='trigger' ORDER BY rowid",
        Params::None,
    )?;
    let text = |row, column| triggers.value(row, column).and_then(Value::as_str);
    for name in (0..triggers.len()).filter_map(|row| text(row, "name")) {
        conn.execute_batch(&format!(
            "DROP TRIGGER main.\"{}\"",
            name.replace('"', "\"\"")
        ))?;
    }
    change(conn)?;
    for sql in (0..triggers.len()).filter_map(|row| text(row, "sql")) {
        conn.execute_batch(sql)?;
    }
    Ok(())
}

pub(super) fn up(conn: &mut dyn Connection, ctx: &Context) -> Result<()> {
    without_triggers(conn, |conn| {
        for &(table, column, definition) in COLUMNS {
            add_column(conn, table, column, definition)?;
        }
        Ok(())
    })?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS agent_purge_progress (
            agent_id TEXT PRIMARY KEY NOT NULL,
            job_id TEXT NOT NULL UNIQUE,
            generation INTEGER NOT NULL CHECK (generation > 0),
            phase TEXT NOT NULL CHECK (phase IN ('fenced', 'authored_evidence', 'transcripts', 'sources', 'references', 'artifacts', 'complete', 'failed')),
            cursor TEXT,
            error TEXT,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agent_purge_artifacts (
            job_id TEXT NOT NULL,
            generation INTEGER NOT NULL CHECK (generation > 0),
            artifact_key TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('generated_head', 'capture_audit', 'capture_staging', 'transcript', 'source', 'runtime_cache')),
            path TEXT NOT NULL,
            removed_at TEXT,
            PRIMARY KEY (job_id, generation, artifact_key)
        );
        CREATE TABLE IF NOT EXISTS board_projection_recipients (
            post_id TEXT NOT NULL,
            recipient_agent_id TEXT NOT NULL,
            artifact_id TEXT NOT NULL,
            generation INTEGER NOT NULL CHECK (generation > 0),
            completed_at TEXT NOT NULL,
            PRIMARY KEY (post_id, recipient_agent_id)
        );
        CREATE INDEX IF NOT EXISTS idx_capture_pending_attempt
            ON transcript_capture_jobs(next_attempt_at, created_at, id) WHERE status IN ('pending', 'failed');
        CREATE INDEX IF NOT EXISTS idx_board_projection_pending
            ON board_posts(projection_next_attempt_at, created_at, id) WHERE projected_at IS NULL;",
    )?;
    conn.execute(
        "UPDATE org_jobs SET status='incomplete',error='purge_interrupted',finished_at=?1
         WHERE kind='agent_purge' AND status='running'
           AND NOT EXISTS(SELECT 1 FROM agent_purge_progress p WHERE p.job_id=org_jobs.id)",
        Params::Positional(&[ctx.now.as_str().into()]),
    )?;
    super::install_evidence_purge_lifecycle(conn)?;
    crate::compartments::install_fts_admission_triggers(conn)?;
    agent_write_fence::install(conn)
}
