use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    super::helpers::add_column(db, "session_memories", "agent_relevance_score", "REAL")?;
    super::helpers::add_column(
        db,
        "session_memories",
        "agent_feedback_count",
        "INTEGER DEFAULT 0",
    )?;

    Ok(())
}
