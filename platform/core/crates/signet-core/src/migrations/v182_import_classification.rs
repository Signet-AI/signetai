use crate::compartments::columns;
use crate::{Connection, Result};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &["document_import_jobs"],
    indexes: &["idx_document_import_jobs_source"],
    triggers: &[],
    columns: &[super::ColumnArtifact {
        table: "source_import_jobs",
        column: "labels_json",
        optional: false,
    }],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if !columns(conn, "source_import_jobs")?.contains("labels_json") {
        conn.execute_batch(r###"ALTER TABLE source_import_jobs ADD COLUMN labels_json TEXT CHECK(labels_json IS NULL OR (json_valid(labels_json) AND json_type(labels_json)='array'))"###)?;
    }
    conn.execute_batch(r###"CREATE TABLE IF NOT EXISTS document_import_jobs (
		id TEXT PRIMARY KEY,
		agent_id TEXT NOT NULL,
		source_id TEXT NOT NULL,
		author_user_id TEXT,
		author_credential TEXT NOT NULL,
		labels_json TEXT NOT NULL CHECK(json_valid(labels_json) AND json_type(labels_json)='array'),
		created_at TEXT NOT NULL
	);
	CREATE UNIQUE INDEX IF NOT EXISTS idx_document_import_jobs_source ON document_import_jobs(source_id,agent_id);"###)?;

    Ok(())
}
