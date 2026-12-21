use super::Artifacts;
use crate::{Connection, Result};

pub(super) const ARTIFACTS: Artifacts = Artifacts {
    tables: &[],
    indexes: &[],
    columns: &[],
};

fn visible(label: &str) -> String {
    let subset = |row: &str| {
        format!(
            "({row}.compartment_id IS NULL OR ({label} IS NOT NULL AND NOT EXISTS (\n SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id={row}.compartment_id AND NOT EXISTS (\n SELECT 1 FROM compartment_members audience WHERE audience.compartment_id={label} AND audience.classification_id=evidence.classification_id))))"
        )
    };
    format!("({} OR {})", subset("OLD"), subset("NEW"))
}

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let revision_visible = visible("memory_head_revisions.compartment_id");
    let pass_visible = visible("dreaming_passes.compartment_id");
    conn.execute_batch(&format!(r###"DROP TRIGGER IF EXISTS memory_artifacts_head_freshness_au;
				CREATE TRIGGER memory_artifacts_head_freshness_au AFTER UPDATE ON memory_artifacts WHEN  (OLD.agent_id IS NOT NEW.agent_id OR OLD.compartment_id IS NOT NEW.compartment_id OR OLD.is_deleted IS NOT NEW.is_deleted OR (OLD.ended_at IS NOT NULL AND (OLD.content IS NOT NEW.content OR NEW.ended_at IS NULL))) BEGIN
					UPDATE memory_md_heads SET revision=revision+1,is_current=0 WHERE agent_id IN (OLD.agent_id,NEW.agent_id) AND (OLD.compartment_id IS NULL OR NEW.compartment_id IS NULL);
					UPDATE memory_head_revisions SET is_current=0 WHERE agent_id IN (OLD.agent_id,NEW.agent_id) AND {revision_visible};
					UPDATE dreaming_passes SET head_base_revision=-1 WHERE status='running' AND mode='incremental-content' AND agent_id IN (OLD.agent_id,NEW.agent_id) AND {pass_visible};
				END;"###))
}
