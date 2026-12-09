use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    for column in [
        "harness",
        "session_id",
        "tool_use_id",
        "cwd",
        "origin",
        "args",
    ] {
        if !super::helpers::has_column(db, "skill_invocations", column)? {
            db.execute_batch(&format!(
                r###"ALTER TABLE skill_invocations ADD COLUMN {} TEXT"###,
                column
            ))?;
        }
    }
    db.execute_batch("DROP INDEX IF EXISTS idx_skill_inv_dedupe")?;
    db.execute_batch(
        r###"
		CREATE UNIQUE INDEX idx_skill_inv_dedupe
		ON skill_invocations(agent_id, harness, session_id, tool_use_id)
		WHERE harness IS NOT NULL AND session_id IS NOT NULL AND tool_use_id IS NOT NULL
	"###,
    )?;
    db.execute_batch("CREATE INDEX IF NOT EXISTS idx_skill_inv_harness ON skill_invocations(harness, created_at)")?;

    Ok(())
}
