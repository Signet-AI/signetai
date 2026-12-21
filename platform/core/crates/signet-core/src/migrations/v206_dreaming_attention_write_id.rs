use super::helpers::add_column;
use super::{Artifacts, ColumnArtifact};
use crate::{Connection, Result};

pub(super) const ARTIFACTS: Artifacts = Artifacts {
    tables: &[],
    indexes: &["idx_dreaming_attention_write"],
    verify: None,
    columns: &[ColumnArtifact {
        table: "dreaming_attention",
        column: "write_id",
        optional: false,
    }],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(conn, "dreaming_attention", "write_id", "TEXT")?;
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_dreaming_attention_write ON dreaming_attention(agent_id, write_id) WHERE write_id IS NOT NULL;",
    )
}
