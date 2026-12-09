use super::has_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if has_column(conn, "memory_artifacts", "manifest_path")? {
        conn.execute_batch(
            r###"
		UPDATE memory_artifacts
		SET manifest_path = NULL
		WHERE manifest_path IS NOT NULL
		  AND manifest_path NOT LIKE '%--manifest.md'
	"###,
        )?;
    }
    Ok(())
}
