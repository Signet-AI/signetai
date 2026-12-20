use super::helpers::add_column;
use super::{Artifacts, ColumnArtifact};
use crate::{Connection, Result};

pub(super) const ARTIFACTS: Artifacts = Artifacts {
    tables: &[],
    indexes: &[],
    triggers: &[],
    columns: &[ColumnArtifact {
        table: "transcript_capture_jobs",
        column: "lifecycle_token",
        optional: false,
    }],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(
        conn,
        "transcript_capture_jobs",
        "lifecycle_token",
        "TEXT NOT NULL DEFAULT ''",
    )?;
    conn.execute_batch("UPDATE transcript_capture_jobs SET lifecycle_token = lower(hex(randomblob(16))) WHERE lifecycle_token = '';")
}
