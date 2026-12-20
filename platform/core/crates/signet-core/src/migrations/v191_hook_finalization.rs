use crate::compartments::columns;
use crate::{Connection, Result};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[],
    indexes: &[],
    triggers: &[],
    columns: &[super::ColumnArtifact {
        table: "hook_transcript_heads",
        column: "ever_finalized",
        optional: false,
    }],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let fields = columns(conn, "hook_transcript_heads")?;
    if fields.is_empty() {
        return Ok(());
    }
    if !fields.contains("ever_finalized") {
        conn.execute_batch(r###"ALTER TABLE hook_transcript_heads ADD COLUMN ever_finalized INTEGER NOT NULL DEFAULT 0 CHECK (ever_finalized IN (0,1))"###)?;
    }
    conn.execute_batch(
        r###"UPDATE hook_transcript_heads SET ever_finalized = 1 WHERE closed = 1"###,
    )?;
    let transcript = columns(conn, "session_transcripts")?;
    if ["agent_id", "session_key", "completed_at"]
        .iter()
        .all(|c| transcript.contains(*c))
    {
        conn.execute_batch(r###"UPDATE hook_transcript_heads SET ever_finalized = 1 WHERE EXISTS (SELECT 1 FROM session_transcripts t WHERE t.agent_id = hook_transcript_heads.agent_id AND t.session_key = hook_transcript_heads.session_key AND t.completed_at IS NOT NULL)"###)?;
    }
    conn.execute_batch(r###"
		CREATE TRIGGER IF NOT EXISTS hook_head_finalized_insert AFTER INSERT ON hook_transcript_heads WHEN NEW.closed = 1 AND NEW.ever_finalized = 0 BEGIN
			UPDATE hook_transcript_heads SET ever_finalized = 1 WHERE agent_id = NEW.agent_id AND session_key = NEW.session_key;
		END;
		CREATE TRIGGER IF NOT EXISTS hook_head_finalized_update AFTER UPDATE ON hook_transcript_heads WHEN (OLD.ever_finalized = 1 OR NEW.closed = 1) AND NEW.ever_finalized = 0 BEGIN
			UPDATE hook_transcript_heads SET ever_finalized = 1 WHERE agent_id = NEW.agent_id AND session_key = NEW.session_key;
		END;
	"###)?;

    Ok(())
}
