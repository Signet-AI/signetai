use super::{has_column, has_table};
use crate::error::Result;
use crate::storage::Connection;
use crate::storage::Params;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if !has_table(conn, "entity_attributes")?
        || !has_table(conn, "entity_aspects")?
        || !has_table(conn, "entities")?
        || !has_column(conn, "entity_attributes", "source_root")?
        || !has_column(conn, "entities", "source_root")?
    {
        return Ok(());
    }
    let clock = conn.query(
        "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS now",
        Params::None,
    )?;
    let now = clock
        .first("now")
        .cloned()
        .ok_or_else(|| crate::error::Error::Invalid("migration clock is unavailable".into()))?;
    conn.execute_batch(
        r###"
		CREATE TEMP TABLE retired_source_paragraphs AS
		SELECT attr.id, attr.memory_id, attr.agent_id, asp.entity_id
		FROM entity_attributes attr
		JOIN entity_aspects asp ON asp.id = attr.aspect_id
		JOIN entities e ON e.id = asp.entity_id
		WHERE e.entity_type IN ('source_document', 'source_document_reference')
		  AND attr.source_root IS NOT NULL
		  AND attr.source_root = e.source_root
		  AND attr.source_id = e.source_id
		  AND attr.source_root NOT IN ('dreaming', 'dreaming_attention')
	"###,
    )?;
    if has_column(conn, "entity_attributes", "memory_id")? && has_table(conn, "memories")? {
        if has_table(conn, "memory_history")? {
            conn.execute(r###"INSERT INTO memory_history (id, memory_id, event, old_content, new_content, changed_by, reason, metadata, created_at)
				 SELECT lower(hex(randomblob(16))), mem.id, 'deleted', mem.content, NULL, 'migration:168',
				        'Source paragraph claims retired', '{"force":true}', ?
				 FROM memories mem
				 JOIN retired_source_paragraphs retired ON retired.memory_id = mem.id
				 WHERE mem.is_deleted = 0"###, Params::Positional(std::slice::from_ref(&now)))?;
        }
        if has_table(conn, "derived_memory_sources")? && has_column(conn, "memories", "stale_at")? {
            conn.execute(
                r###"UPDATE memories
				 SET stale_at = ?
				 WHERE stale_at IS NULL
				   AND is_deleted = 0
				   AND id IN (
				     SELECT dms.derived_memory_id
				     FROM derived_memory_sources dms
				     JOIN retired_source_paragraphs retired ON retired.agent_id = dms.agent_id
				     WHERE (dms.source_kind = 'memory' AND dms.source_id = retired.memory_id)
				        OR (dms.source_kind = 'ontology_claim' AND dms.source_id = retired.id)
				   )"###,
                Params::Positional(std::slice::from_ref(&now)),
            )?;
        }
        let mut forget = vec!["is_deleted = 1".to_owned()];
        let mut values = Vec::new();
        for name in ["deleted_at", "updated_at"] {
            if has_column(conn, "memories", name)? {
                forget.push(format!("{name} = ?"));
                values.push(now.clone());
            }
        }
        if has_column(conn, "memories", "updated_by")? {
            forget.push("updated_by = 'migration:168'".into());
        }
        if has_column(conn, "memories", "version")? {
            forget.push("version = version + 1".into());
        }
        conn.execute(&format!("UPDATE memories SET {} WHERE is_deleted = 0 AND id IN (SELECT memory_id FROM retired_source_paragraphs WHERE memory_id IS NOT NULL)",forget.join(", ")),Params::Positional(&values))?;
        if has_table(conn, "memory_entity_mentions")? {
            conn.execute_batch(
                r###"
				DELETE FROM memory_entity_mentions
				WHERE memory_id IN (SELECT memory_id FROM retired_source_paragraphs WHERE memory_id IS NOT NULL)
			"###,
            )?;
        }
    }
    if has_table(conn, "ontology_contradictions")? {
        conn.execute(r###"UPDATE ontology_contradictions
			 SET status = 'resolved', resolved_at = ?, resolution_reason = 'source paragraph claims retired', updated_at = ?
			 WHERE status = 'active'
			   AND (left_attribute_id IN (SELECT id FROM retired_source_paragraphs)
			     OR right_attribute_id IN (SELECT id FROM retired_source_paragraphs))"###, Params::Positional(&[now.clone(),now]))?;
    }
    conn.execute_batch(
        r###"
		DELETE FROM entity_attributes WHERE id IN (SELECT id FROM retired_source_paragraphs);
		DELETE FROM entity_aspects
		WHERE entity_id IN (
		    SELECT id FROM entities WHERE entity_type IN ('source_document', 'source_document_reference')
		  )
		  AND NOT EXISTS (SELECT 1 FROM entity_attributes attr WHERE attr.aspect_id = entity_aspects.id);
		DROP TABLE retired_source_paragraphs;
	"###,
    )?;
    Ok(())
}
