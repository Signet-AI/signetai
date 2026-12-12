use super::{Artifacts, ColumnArtifact, Context, helpers::add_column};
use crate::{Connection, Result};

pub const ARTIFACTS: Artifacts = Artifacts {
    tables: &["db_integrity_checkpoints"],
    indexes: &[],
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

pub fn up(conn: &mut dyn Connection, ctx: &Context) -> Result<()> {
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
    conn.execute(
        "UPDATE db_integrity_checkpoints SET updated_at = ? WHERE updated_at = ''",
        crate::Params::Positional(&[crate::Value::from(ctx.now.as_str())]),
    )?;
    Ok(())
}
