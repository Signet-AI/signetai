use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS agents (
			id           TEXT PRIMARY KEY,
			name         TEXT,
			read_policy  TEXT NOT NULL DEFAULT 'isolated',
			policy_group TEXT,
			created_at   TEXT NOT NULL,
			updated_at   TEXT NOT NULL
		);
	"###,
    )?;

    let now = _ctx.now.clone();
    db.execute(
        "INSERT OR IGNORE INTO agents (id, name, read_policy, created_at, updated_at) VALUES ('default', 'default', 'shared', ?, ?)",
        crate::storage::Params::Positional(&[now.clone().into(), now.into()]),
    )?;
    super::helpers::add_column(db, "memories", "agent_id", "TEXT DEFAULT 'default'")?;
    super::helpers::add_column(db, "memories", "visibility", "TEXT DEFAULT 'global'")?;
    db.execute_batch(
        r###"
		CREATE INDEX IF NOT EXISTS idx_memories_agent_id
			ON memories(agent_id);
		CREATE INDEX IF NOT EXISTS idx_memories_agent_visibility
			ON memories(agent_id, visibility);
	"###,
    )?;

    Ok(())
}
