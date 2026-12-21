use super::helpers::add_column;
use super::{Artifacts, ColumnArtifact};
use crate::{Connection, Result};

pub(super) const ARTIFACTS: Artifacts = Artifacts {
    tables: &[],
    indexes: &[],
    verify: None,
    columns: &[ColumnArtifact {
        table: "dreaming_passes",
        column: "inference_targets_json",
        optional: false,
    }],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(conn, "dreaming_passes", "inference_targets_json", "TEXT")
}
