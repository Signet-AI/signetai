use crate::{Connection, Result};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &["org_job_events"],
    indexes: &["idx_org_jobs_unsettled", "idx_org_job_events_job"],
    verify: None,
    columns: &[],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_org_jobs_unsettled ON org_jobs(kind,status) WHERE status='running' OR status='failed';
CREATE TABLE IF NOT EXISTS org_job_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_org_job_events_job ON org_job_events(job_id);
CREATE TRIGGER IF NOT EXISTS org_job_events_ai AFTER INSERT ON org_jobs WHEN NEW.started_at IS NOT NULL OR NEW.finished_at IS NOT NULL OR NEW.status IN ('running','failed') BEGIN DELETE FROM org_job_events WHERE job_id=NEW.id; INSERT INTO org_job_events(job_id) VALUES(NEW.id); END;
CREATE TRIGGER IF NOT EXISTS org_job_events_au AFTER UPDATE OF status,started_at,finished_at ON org_jobs WHEN OLD.status IS NOT NEW.status OR OLD.started_at IS NOT NEW.started_at OR OLD.finished_at IS NOT NEW.finished_at BEGIN DELETE FROM org_job_events WHERE job_id=NEW.id; INSERT INTO org_job_events(job_id) VALUES(NEW.id); END",
    )?;
    crate::compartments::install_fts_admission_triggers(conn)
}
