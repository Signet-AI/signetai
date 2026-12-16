use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(conn, "memories", "review_after", r###"TEXT"###)?;
    conn.execute_batch(
        r###"CREATE INDEX IF NOT EXISTS idx_memories_review_after ON memories(review_after);"###,
    )?;
    Ok(())
}
