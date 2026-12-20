use crate::{Connection, Result};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[],
    indexes: &[],
    triggers: &[],
    columns: &[super::ColumnArtifact {
        table: "embedding_index_state",
        column: "projection_cursor_generation",
        optional: false,
    }],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    super::helpers::add_column(
        conn,
        "embedding_index_state",
        "projection_cursor_generation",
        "INTEGER",
    )
}
