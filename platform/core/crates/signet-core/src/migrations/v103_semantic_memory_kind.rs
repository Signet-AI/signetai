use super::{has_column, has_table};
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if has_table(conn, "memories")?
        && has_table(conn, "entity_attributes")?
        && has_column(conn, "memories", "memory_kind")?
        && has_column(conn, "entity_attributes", "memory_id")?
    {
        conn.execute_batch(
            r###"
		UPDATE memories
		SET memory_kind = 'derived'
		WHERE memory_kind IS NULL
		  AND id IN (
			SELECT memory_id FROM entity_attributes WHERE memory_id IS NOT NULL
		  )
	"###,
        )?;
    }
    Ok(())
}
