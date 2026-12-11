use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_epistemic_assertions_observer_entity
			ON epistemic_assertions(agent_id, subject_entity_id, status, asserted_at DESC, created_at DESC);
	"###,
    )?;
    Ok(())
}
