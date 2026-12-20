use crate::compartments::columns;
use crate::{Connection, Result};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[],
    indexes: &["idx_auth_sessions_source_key"],
    triggers: &[],
    columns: &[
        super::ColumnArtifact {
            table: "auth_sessions",
            column: "source_key_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "auth_sessions",
            column: "source_key_ceiling_json",
            optional: false,
        },
    ],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let fields = columns(conn, "auth_sessions")?;
    if !fields.contains("source_key_id") {
        conn.execute_batch(r###"ALTER TABLE auth_sessions ADD COLUMN source_key_id TEXT REFERENCES api_keys(id) ON DELETE CASCADE"###)?;
    }
    if !fields.contains("source_key_ceiling_json") {
        conn.execute_batch(r###"ALTER TABLE auth_sessions ADD COLUMN source_key_ceiling_json TEXT CHECK ((source_key_id IS NULL AND source_key_ceiling_json IS NULL) OR (source_key_id IS NOT NULL AND source_key_ceiling_json IS NOT NULL AND json_valid(source_key_ceiling_json)))"###)?;
    }
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_auth_sessions_source_key ON auth_sessions(source_key_id) WHERE source_key_id IS NOT NULL"###)?;

    Ok(())
}
