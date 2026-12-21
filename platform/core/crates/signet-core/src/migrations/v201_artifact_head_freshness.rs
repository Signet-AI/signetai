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

const SUPPORT_REF: &str = "trim(COALESCE(json_extract(support.value,'$.source_ref'),json_extract(support.value,'$.sourceRef'),''))";
const PREFIXES: &str = "SELECT 'memory:' AS prefix UNION ALL SELECT 'artifact:' UNION ALL SELECT 'source:' UNION ALL SELECT 'transcript:' UNION ALL SELECT 'session:' UNION ALL SELECT 'summary:'";

fn affected_revisions() -> String {
    let id = format!("substr({SUPPORT_REF},10)");
    format!(
        r###"SELECT rev.id, rev.agent_id, rev.compartment_id FROM memory_head_revisions rev
	WHERE (rev.is_current=1 OR EXISTS (SELECT 1 FROM memory_md_heads h WHERE h.revision_id=rev.id AND h.is_current=1))
	AND EXISTS (
		SELECT 1 FROM memory_head_revision_entries e,
			json_each(CASE WHEN json_valid(e.provenance_json) THEN e.provenance_json ELSE '[]' END) support,
			memory_artifacts ma
		WHERE e.revision_id=rev.id AND e.operation!='remove' AND support.type='object'
			AND substr({SUPPORT_REF},1,9)='artifact:'
			AND ma.agent_id=rev.agent_id AND ma.ended_at IS NULL
			AND (ma.source_path={id} OR EXISTS (
				SELECT 1 FROM ({PREFIXES}) kind, (SELECT '' AS prefix UNION ALL {PREFIXES}) candidate
				WHERE candidate.prefix || CASE WHEN substr({id},1,length(kind.prefix))=kind.prefix THEN substr({id},length(kind.prefix)+1) ELSE {id} END
					IN (ma.source_node_id, ma.session_id, ma.session_key, ma.session_token)
			))
	)"###
    )
}

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let revision_visible = visible("memory_head_revisions.compartment_id");
    let pass_visible = visible("dreaming_passes.compartment_id");
    let affected = affected_revisions();
    conn.execute_batch(&format!(
        r###"UPDATE dreaming_passes SET head_base_revision=-1 WHERE status='running' AND mode='incremental-content'
			AND EXISTS (SELECT 1 FROM ({affected}) affected WHERE affected.agent_id=dreaming_passes.agent_id AND affected.compartment_id IS dreaming_passes.compartment_id);
		UPDATE memory_md_heads SET revision=revision+1,is_current=0 WHERE is_current=1 AND revision_id IN (SELECT id FROM ({affected}));
		UPDATE memory_head_revisions SET is_current=0 WHERE id IN (SELECT id FROM ({affected}));"###
    ))?;
    conn.execute_batch(&format!(r###"DROP TRIGGER IF EXISTS memory_artifacts_head_freshness_au;
				CREATE TRIGGER memory_artifacts_head_freshness_au AFTER UPDATE ON memory_artifacts WHEN  (OLD.agent_id IS NOT NEW.agent_id OR OLD.compartment_id IS NOT NEW.compartment_id OR OLD.is_deleted IS NOT NEW.is_deleted OR (OLD.ended_at IS NOT NULL AND (OLD.content IS NOT NEW.content OR NEW.ended_at IS NULL))) BEGIN
					UPDATE memory_md_heads SET revision=revision+1,is_current=0 WHERE agent_id IN (OLD.agent_id,NEW.agent_id) AND (OLD.compartment_id IS NULL OR NEW.compartment_id IS NULL);
					UPDATE memory_head_revisions SET is_current=0 WHERE agent_id IN (OLD.agent_id,NEW.agent_id) AND {revision_visible};
					UPDATE dreaming_passes SET head_base_revision=-1 WHERE status='running' AND mode='incremental-content' AND agent_id IN (OLD.agent_id,NEW.agent_id) AND {pass_visible};
				END;"###))
}
