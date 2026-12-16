use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(conn, "memory_head_revisions", "entry_id", r###"TEXT"###)?;
    add_column(conn, "memory_head_revisions", "entry_text", r###"TEXT"###)?;
    add_column(conn, "memory_head_revisions", "operation", r###"TEXT"###)?;
    add_column(
        conn,
        "memory_head_revisions",
        "source_refs_json",
        r###"TEXT"###,
    )?;
    add_column(
        conn,
        "memory_head_revisions",
        "supporting_quotes_json",
        r###"TEXT"###,
    )?;
    conn.execute_batch(r###"CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_head_revisions_entry ON memory_head_revisions(agent_id, revision, entry_id)"###)?;
    Ok(())
}
