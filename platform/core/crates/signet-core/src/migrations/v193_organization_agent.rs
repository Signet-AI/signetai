use crate::compartments::columns;
use crate::{Connection, Result};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[],
    indexes: &[],
    triggers: &[],
    columns: &[
        super::ColumnArtifact {
            table: "organization",
            column: "organization_agent_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "organization",
            column: "conversion_job_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "classifications",
            column: "owner_user_id",
            optional: false,
        },
    ],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    for (table, additions) in [
        (
            "organization",
            &[
                ("organization_agent_id", "TEXT NOT NULL DEFAULT 'default'"),
                ("conversion_job_id", "TEXT"),
            ][..],
        ),
        ("classifications", &[("owner_user_id", "TEXT")][..]),
    ] {
        let fields = columns(conn, table)?;
        if fields.is_empty() {
            return Err(crate::Error::Invalid(format!(
                "Migration 193 requires the {table} table"
            )));
        }
        for (column, definition) in additions {
            if !fields.contains(*column) {
                conn.execute_batch(&format!(
                    "ALTER TABLE {table} ADD COLUMN {column} {definition}"
                ))?;
            }
        }
    }
    Ok(())
}
