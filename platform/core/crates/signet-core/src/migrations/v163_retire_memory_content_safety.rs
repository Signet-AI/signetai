use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        r###"
		DROP TRIGGER IF EXISTS memory_content_safety_head_freshness_ai;
		DROP TRIGGER IF EXISTS memory_content_safety_head_freshness_au;
		DROP INDEX IF EXISTS idx_memory_content_safety_status;
		DROP INDEX IF EXISTS idx_memory_content_safety_eligibility;
		DROP TABLE IF EXISTS memory_content_safety;
	"###,
    )?;
    Ok(())
}
