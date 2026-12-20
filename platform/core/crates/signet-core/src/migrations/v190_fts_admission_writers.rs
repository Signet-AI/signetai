use crate::compartments::{columns, exists, install_fts_admission_triggers};
use crate::{Connection, Result};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[],
    indexes: &[
        "idx_org_jobs_classification_target",
        "idx_fts_shard_pending_rows_agent",
    ],
    triggers: &[],
    columns: &[],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let fields = columns(conn, "org_jobs")?;
    if fields.contains("kind") && fields.contains("params_json") {
        conn.execute_batch(&crate::read_scope::classification_job_target_index_sql())?;
    }
    if exists(conn, "fts_shard_pending_rows")? {
        conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_fts_shard_pending_rows_agent ON fts_shard_pending_rows(base,agent_id,rowid)"###)?;
    }
    install_fts_admission_triggers(conn)?;
    Ok(())
}
