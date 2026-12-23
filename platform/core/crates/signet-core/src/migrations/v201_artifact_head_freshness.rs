use super::Artifacts;
use crate::{Connection, Result};

pub(super) const ARTIFACTS: Artifacts = Artifacts {
    tables: &[],
    indexes: &[],
    columns: &[],
    verify: None,
};

const WHITESPACE: &str = "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
const PREFIXES: &str = "SELECT 'memory:' AS prefix UNION ALL SELECT 'artifact:' UNION ALL SELECT 'source:' UNION ALL SELECT 'transcript:' UNION ALL SELECT 'session:' UNION ALL SELECT 'summary:'";
const VISIBLE_COMPARTMENTS: &str = "SELECT c.id FROM compartments c WHERE EXISTS (SELECT 1 FROM compartment_members own WHERE own.compartment_id=c.id) AND NOT EXISTS (SELECT 1 FROM compartment_members member WHERE member.compartment_id=c.id AND NOT EXISTS (SELECT 1 FROM compartment_members allowed WHERE allowed.compartment_id=rev.compartment_id AND allowed.classification_id=member.classification_id))";

fn readable(alias: &str, id: &str) -> String {
    let trimmed = format!("trim({id},{WHITESPACE})");
    let stripped = format!(
        "COALESCE((SELECT substr({trimmed},length(p.prefix)+1) FROM ({PREFIXES}) p WHERE substr({trimmed},1,length(p.prefix))=p.prefix),{trimmed})"
    );
    format!(
        r###"{alias}.agent_id=rev.agent_id AND COALESCE({alias}.is_deleted,0)=0
			AND ({alias}.compartment_id IS NULL OR {alias}.compartment_id IN ({VISIBLE_COMPARTMENTS}))
			AND ({alias}.source_path={id} OR EXISTS (
				SELECT 1 FROM (SELECT NULLIF({trimmed},'') AS candidate UNION ALL SELECT NULLIF({stripped},'') UNION ALL SELECT kind.prefix || {stripped} FROM ({PREFIXES}) kind) ids
				WHERE ids.candidate IN ({alias}.source_node_id, {alias}.session_id, {alias}.session_key, {alias}.session_token)
			))"###
    )
}

fn affected_revisions() -> String {
    let support_ref = format!(
        "trim(CASE WHEN json_type(support.value,'$.source_ref')='text' THEN json_extract(support.value,'$.source_ref') WHEN json_type(support.value,'$.sourceRef')='text' THEN json_extract(support.value,'$.sourceRef') ELSE '' END,{WHITESPACE})"
    );
    let id = format!("substr({support_ref},10)");
    let live = readable("ma", &id);
    let finished = readable("done", &id);
    format!(
        r###"SELECT rev.id, rev.agent_id, rev.compartment_id FROM memory_head_revisions rev
	WHERE (rev.is_current=1 OR EXISTS (SELECT 1 FROM memory_md_heads h WHERE h.revision_id=rev.id AND h.is_current=1))
	AND EXISTS (
		SELECT 1 FROM memory_head_revision_entries e,
			json_each(CASE WHEN json_valid(e.provenance_json) THEN e.provenance_json ELSE '[]' END) support,
			memory_artifacts ma
		WHERE e.revision_id=rev.id AND e.operation!='remove' AND support.type='object'
			AND substr({support_ref},1,9)='artifact:'
			AND ma.ended_at IS NULL AND {live}
			AND NOT EXISTS (
				SELECT 1 FROM memory_artifacts done
				WHERE done.ended_at IS NOT NULL AND done.captured_at > ma.captured_at AND {finished}
			)
	)"###
    )
}

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let affected = affected_revisions();
    conn.execute_batch(&format!(
        r###"UPDATE dreaming_passes SET head_base_revision=-1 WHERE status='running' AND mode='incremental-content'
			AND EXISTS (SELECT 1 FROM ({affected}) affected WHERE affected.agent_id=dreaming_passes.agent_id AND affected.compartment_id IS dreaming_passes.compartment_id);
		UPDATE memory_md_heads SET revision=revision+1,is_current=0 WHERE is_current=1 AND revision_id IN (SELECT id FROM ({affected}));
		UPDATE memory_head_revisions SET is_current=0 WHERE id IN (SELECT id FROM ({affected}));"###
    ))?;
    super::range_c::v179_dreaming_evidence_leases::install_head_freshness_trigger(
        conn,
        "memory_artifacts",
        "UPDATE",
    )
}
