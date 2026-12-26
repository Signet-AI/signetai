use crate::{Connection, Result};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[],
    indexes: &["idx_org_jobs_unsettled"],
    verify: None,
    columns: &[],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_org_jobs_unsettled ON org_jobs(kind,status) WHERE status='running' OR status='failed'",
    )?;
    crate::compartments::install_fts_admission_triggers(conn)
}
