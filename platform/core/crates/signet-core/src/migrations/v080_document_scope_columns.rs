use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if !super::helpers::has_column(db, "documents", "agent_id")? {
        db.execute_batch(
            "ALTER TABLE documents ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'default'",
        )?;
    }
    if !super::helpers::has_column(db, "documents", "project")? {
        db.execute_batch("ALTER TABLE documents ADD COLUMN project TEXT")?;
    }

    db.execute_batch(
        r###"
		UPDATE documents
		SET agent_id = NULLIF(TRIM(json_extract(metadata_json, '$.signet.agentId')), '')
		WHERE metadata_json IS NOT NULL
		  AND json_valid(metadata_json)
		  AND json_type(metadata_json, '$.signet.agentId') = 'text'
		  AND NULLIF(TRIM(json_extract(metadata_json, '$.signet.agentId')), '') IS NOT NULL
	"###,
    )?;

    db.execute_batch(
        r###"
		UPDATE documents
		SET project = NULLIF(TRIM(json_extract(metadata_json, '$.signet.project')), '')
		WHERE metadata_json IS NOT NULL
		  AND json_valid(metadata_json)
		  AND json_type(metadata_json, '$.signet.project') = 'text'
	"###,
    )?;

    db.execute_batch(
        r###"
		WITH linked_scope AS (
			SELECT
				dm.document_id,
				m.agent_id,
				m.project,
				ROW_NUMBER() OVER (
					PARTITION BY dm.document_id
					ORDER BY COUNT(*) DESC, m.agent_id, COALESCE(m.project, '')
				) AS rank
			FROM document_memories dm
			JOIN memories m ON m.id = dm.memory_id
			WHERE m.agent_id IS NOT NULL
			  AND NULLIF(TRIM(m.agent_id), '') IS NOT NULL
			GROUP BY dm.document_id, m.agent_id, m.project
		)
		UPDATE documents
		SET
			agent_id = COALESCE((
				SELECT agent_id FROM linked_scope
				WHERE linked_scope.document_id = documents.id AND rank = 1
			), agent_id),
			project = (
				SELECT project FROM linked_scope
				WHERE linked_scope.document_id = documents.id AND rank = 1
			)
		WHERE EXISTS (
			SELECT 1 FROM linked_scope
			WHERE linked_scope.document_id = documents.id AND rank = 1
		)
		AND NOT (
			metadata_json IS NOT NULL
			AND json_valid(metadata_json)
			AND json_type(metadata_json, '$.signet.agentId') = 'text'
			AND NULLIF(TRIM(json_extract(metadata_json, '$.signet.agentId')), '') IS NOT NULL
		)
	"###,
    )?;

    if super::helpers::has_column(db, "memories", "visibility")?
        && super::helpers::has_column(db, "memories", "type")?
        && super::helpers::has_column(db, "memories", "source_type")?
    {
        db.execute_batch(
            r###"
			UPDATE memories
			SET visibility = 'private'
			WHERE id IN (SELECT memory_id FROM document_memories)
			  AND type = 'document_chunk'
			  AND source_type = 'document'
			  AND (visibility IS NULL OR visibility = 'global')
		"###,
        )?;
    }

    if super::helpers::has_column(db, "memories", "content_hash")?
        && super::helpers::has_column(db, "memories", "agent_id")?
        && super::helpers::has_column(db, "memories", "project")?
        && super::helpers::has_column(db, "memories", "scope")?
        && super::helpers::has_column(db, "memories", "visibility")?
        && super::helpers::has_column(db, "memories", "is_deleted")?
    {
        db.execute_batch("DROP INDEX IF EXISTS idx_memories_content_hash_unique")?;
        db.execute_batch(
            r###"
			CREATE UNIQUE INDEX idx_memories_content_hash_unique
			ON memories(
				content_hash,
				COALESCE(NULLIF(agent_id, ''), 'default'),
				COALESCE(project, ''),
				COALESCE(scope, '__NULL__'),
				COALESCE(visibility, 'global')
			)
			WHERE content_hash IS NOT NULL AND is_deleted = 0
		"###,
        )?;
    }
    db.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_documents_agent_project ON documents(agent_id, project)",
    )?;
    db.execute_batch("CREATE INDEX IF NOT EXISTS idx_documents_source_scope ON documents(source_url, agent_id, project)")?;

    Ok(())
}
