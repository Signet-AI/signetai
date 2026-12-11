use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    super::v079_transcript_capture_jobs::up(db, _ctx)?;
    if super::helpers::has_table(db, "documents")? {
        preserve_document_scope(db, _ctx)?;
    }
    super::v081_aggregate_evidence_sources::up(db, _ctx)?;

    super::helpers::add_column(db, "memories", "superseded_by", "TEXT")?;
    super::helpers::add_column(db, "memories", "superseded_at", "TEXT")?;
    super::helpers::add_column(db, "memories", "superseded_reason", "TEXT")?;
    db.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_memories_superseded_by ON memories(superseded_by)",
    )?;
    db.execute_batch("CREATE INDEX IF NOT EXISTS idx_memories_active_supersession ON memories(is_deleted, superseded_by)")?;

    if !super::helpers::has_table(db, "relations")?
        || !super::helpers::has_table(db, "entity_dependencies")?
    {
        return Ok(());
    }

    super::helpers::add_column(db, "entity_dependencies", "confidence", "REAL")?;
    super::helpers::add_column(db, "entity_dependencies", "reason", "TEXT")?;
    super::helpers::add_column(db, "entity_dependencies", "source_id", "TEXT")?;
    super::helpers::add_column(db, "entity_dependencies", "source_kind", "TEXT")?;
    super::helpers::add_column(
        db,
        "entity_dependencies",
        "proposal_evidence",
        "TEXT NOT NULL DEFAULT '[]'",
    )?;
    super::helpers::add_column(
        db,
        "entity_dependencies",
        "status",
        "TEXT NOT NULL DEFAULT 'active'",
    )?;

    let relation_confidence = if super::helpers::has_column(db, "relations", "confidence")? {
        "r.confidence"
    } else {
        "NULL"
    };
    let relation_updated_at = if super::helpers::has_column(db, "relations", "updated_at")? {
        "r.updated_at"
    } else {
        "r.created_at"
    };
    let source_agent_id = if super::helpers::has_column(db, "entities", "agent_id")? {
        "COALESCE(NULLIF(TRIM(src.agent_id), ''), 'default')"
    } else {
        "'default'"
    };
    let target_agent_id = if super::helpers::has_column(db, "entities", "agent_id")? {
        "COALESCE(NULLIF(TRIM(dst.agent_id), ''), 'default')"
    } else {
        "'default'"
    };

    db.execute_batch(&format!(r###"
		INSERT OR IGNORE INTO entity_dependencies (
			id,
			source_entity_id,
			target_entity_id,
			agent_id,
			dependency_type,
			strength,
			confidence,
			reason,
			created_at,
			updated_at,
			source_id,
			source_kind,
			proposal_evidence,
			status
		)
		SELECT
			'relation:' || r.id,
			r.source_entity_id,
			r.target_entity_id,
			COALESCE({}, {}, 'default'),
			CASE WHEN r.relation_type IN ({}) THEN r.relation_type ELSE 'related_to' END,
			MAX(0.1, MIN(1.0, COALESCE(r.strength, 0.5))),
			MAX(0.1, MIN(1.0, COALESCE({}, 0.7))),
			'legacy relation backfill: ' || r.relation_type,
			COALESCE(r.created_at, datetime('now')),
			COALESCE({}, r.created_at, datetime('now')),
			r.id,
			'relation',
			'[]',
			'active'
		FROM relations r
		JOIN entities src ON src.id = r.source_entity_id
		JOIN entities dst ON dst.id = r.target_entity_id
		WHERE r.source_entity_id <> r.target_entity_id
		  AND {} = {}
	"###, source_agent_id, target_agent_id, "'uses', 'requires', 'owned_by', 'owns', 'blocks', 'informs', 'maintains', 'implements', 'built', 'depends_on', 'related_to', 'learned_from', 'teaches', 'knows', 'assumes', 'supports_claim', 'authored_by', 'links_to', 'contains', 'contains_note', 'contradicts', 'supersedes', 'part_of', 'produced_artifact', 'precedes', 'follows', 'triggers', 'may_execute', 'requires_approval_from', 'impacts', 'produces', 'consumes'", relation_confidence, relation_updated_at, source_agent_id, target_agent_id))?;

    Ok(())
}
fn preserve_document_scope(
    db: &mut dyn Connection,
    _ctx: &crate::migrations::Context,
) -> Result<()> {
    let agent = super::helpers::has_column(db, "documents", "agent_id")?;
    let project = super::helpers::has_column(db, "documents", "project")?;
    if agent {
        db.execute_batch(
            r###"
			CREATE TEMP TABLE __signet_doc_agent_guard AS
			SELECT id, agent_id FROM documents
			WHERE NULLIF(TRIM(agent_id), '') IS NOT NULL
			  AND NULLIF(TRIM(agent_id), '') <> 'default'
		"###,
        )?;
    }
    if project {
        db.execute_batch(
            r###"
			CREATE TEMP TABLE __signet_doc_project_guard AS
			SELECT id, project FROM documents
			WHERE NULLIF(TRIM(project), '') IS NOT NULL
		"###,
        )?;
    }
    let result = (|| -> Result<()> {
        super::v080_document_scope_columns::up(db, _ctx)?;
        if agent {
            db.execute_batch(r###"
				UPDATE documents
				SET agent_id = (SELECT agent_id FROM __signet_doc_agent_guard WHERE __signet_doc_agent_guard.id = documents.id)
				WHERE EXISTS (SELECT 1 FROM __signet_doc_agent_guard WHERE __signet_doc_agent_guard.id = documents.id)
			"###)?;
        }
        if project {
            db.execute_batch(r###"
				UPDATE documents
				SET project = (SELECT project FROM __signet_doc_project_guard WHERE __signet_doc_project_guard.id = documents.id)
				WHERE EXISTS (SELECT 1 FROM __signet_doc_project_guard WHERE __signet_doc_project_guard.id = documents.id)
			"###)?;
        }
        Ok(())
    })();
    db.execute_batch("DROP TABLE IF EXISTS temp.__signet_doc_agent_guard")?;
    db.execute_batch("DROP TABLE IF EXISTS temp.__signet_doc_project_guard")?;
    result
}
