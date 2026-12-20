use super::{
    Artifacts, ColumnArtifact, Context,
    helpers::{add_column, has_table},
};
use crate::{Connection, Result};

pub const ARTIFACTS: Artifacts = Artifacts {
    tables: &["db_integrity_checkpoints"],
    indexes: &[
        "idx_recovery_jobs_type_id",
        "idx_recovery_jobs_lease_id",
        "idx_recovery_dead_id",
        "idx_recovery_dreaming_id",
        "idx_recovery_acp_id",
    ],
    triggers: &[],
    columns: &[
        ColumnArtifact {
            table: "db_integrity_checkpoints",
            optional: false,
            column: "checkpoint_key",
        },
        ColumnArtifact {
            table: "db_integrity_checkpoints",
            optional: false,
            column: "cursor",
        },
        ColumnArtifact {
            table: "db_integrity_checkpoints",
            optional: false,
            column: "checked_tables",
        },
        ColumnArtifact {
            table: "db_integrity_checkpoints",
            optional: false,
            column: "failed_tables",
        },
        ColumnArtifact {
            table: "db_integrity_checkpoints",
            optional: false,
            column: "pages_checked",
        },
        ColumnArtifact {
            table: "db_integrity_checkpoints",
            optional: false,
            column: "bytes_checked",
        },
        ColumnArtifact {
            table: "db_integrity_checkpoints",
            optional: false,
            column: "attempt_count",
        },
        ColumnArtifact {
            table: "db_integrity_checkpoints",
            optional: false,
            column: "skipped_objects",
        },
        ColumnArtifact {
            table: "db_integrity_checkpoints",
            optional: false,
            column: "scanned_objects",
        },
        ColumnArtifact {
            table: "db_integrity_checkpoints",
            optional: false,
            column: "object_cursor",
        },
        ColumnArtifact {
            table: "db_integrity_checkpoints",
            optional: false,
            column: "object_rowid",
        },
        ColumnArtifact {
            table: "db_integrity_checkpoints",
            optional: false,
            column: "schema_version",
        },
        ColumnArtifact {
            table: "db_integrity_checkpoints",
            optional: false,
            column: "status",
        },
        ColumnArtifact {
            table: "db_integrity_checkpoints",
            optional: false,
            column: "updated_at",
        },
    ],
};

pub fn up(conn: &mut dyn Connection, _ctx: &Context) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS db_integrity_checkpoints (
        checkpoint_key TEXT PRIMARY KEY,
        cursor TEXT NOT NULL DEFAULT '',
        checked_tables INTEGER NOT NULL DEFAULT 0,
        failed_tables INTEGER NOT NULL DEFAULT 0,
        pages_checked INTEGER NOT NULL DEFAULT 0,
        bytes_checked INTEGER NOT NULL DEFAULT 0,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        skipped_objects INTEGER NOT NULL DEFAULT 0,
        scanned_objects INTEGER NOT NULL DEFAULT 0,
        object_cursor TEXT NOT NULL DEFAULT '',
        object_rowid INTEGER,
        schema_version INTEGER NOT NULL DEFAULT -1,
        status TEXT NOT NULL DEFAULT 'running',
        updated_at TEXT NOT NULL
    )",
    )?;
    for (name, definition) in [
        ("cursor", "TEXT NOT NULL DEFAULT ''"),
        ("checked_tables", "INTEGER NOT NULL DEFAULT 0"),
        ("failed_tables", "INTEGER NOT NULL DEFAULT 0"),
        ("pages_checked", "INTEGER NOT NULL DEFAULT 0"),
        ("bytes_checked", "INTEGER NOT NULL DEFAULT 0"),
        ("attempt_count", "INTEGER NOT NULL DEFAULT 0"),
        ("skipped_objects", "INTEGER NOT NULL DEFAULT 0"),
        ("scanned_objects", "INTEGER NOT NULL DEFAULT 0"),
        ("object_cursor", "TEXT NOT NULL DEFAULT ''"),
        ("object_rowid", "INTEGER"),
        ("schema_version", "INTEGER NOT NULL DEFAULT -1"),
        ("status", "TEXT NOT NULL DEFAULT 'running'"),
    ] {
        add_column(conn, "db_integrity_checkpoints", name, definition)?;
    }
    add_column(
        conn,
        "db_integrity_checkpoints",
        "updated_at",
        "TEXT NOT NULL DEFAULT ''",
    )?;
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_recovery_jobs_type_id ON memory_jobs(job_type,id,leased_at) WHERE status='leased';
         CREATE INDEX IF NOT EXISTS idx_recovery_jobs_lease_id ON memory_jobs(id,leased_at,job_type) WHERE status='leased';
         CREATE INDEX IF NOT EXISTS idx_recovery_dead_id ON memory_jobs(id,created_at) WHERE status='dead';
         CREATE INDEX IF NOT EXISTS idx_recovery_dreaming_id ON dreaming_passes(id,started_at) WHERE status='running';
         CREATE INDEX IF NOT EXISTS idx_recovery_acp_id ON cross_agent_messages(id,delivery_state,delivery_lease_expires_at,delivery_updated_at) WHERE delivery_path='acp' AND delivery_state IN ('in_flight','pending')",
    )?;
    if has_table(conn, "embeddings")? {
        conn.execute_batch("CREATE INDEX IF NOT EXISTS idx_recovery_embeddings_duplicate ON embeddings(content_hash,source_type,source_id,agent_id,compartment_id)")?;
    }
    Ok(())
}
