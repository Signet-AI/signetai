use super::invalid;
use crate::domain_authority::Permit;
use crate::domain_contract::RetainMemoryPagePayload;
use crate::domain_types::{DomainProgress, RetentionPageResult, RetentionPhase};
use crate::executor::Tx;
use crate::maintenance_contract::MaintenanceVectorStore;
use crate::{Error, Params, Result, Rows, Value};

pub(super) fn retain_memory_page(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RetainMemoryPagePayload,
) -> Result<RetentionPageResult> {
    let scope = permit.scope_or_workspace()?;
    let history = matches!(input.phase, RetentionPhase::History);
    if scope.is_some_and(|scope| history || scope.session_key.is_some()) {
        return Err(Error::AuthorityChanged);
    }
    let rows = if history {
        tx.query(
            "SELECT id FROM memory_history WHERE created_at<?1 AND id>COALESCE(?2,'')
               AND event NOT IN ('supersede_detached','supersede_restored') ORDER BY id LIMIT ?3",
            Params::Positional(&[
                input.cutoff.as_str().into(),
                input.page.cursor.as_deref().into(),
                i64::from(input.page.limit + 1).into(),
            ]),
        )?
    } else {
        tx.query(
            "SELECT m.id FROM memories m WHERE m.is_deleted=1 AND m.deleted_at<?1 AND m.id>COALESCE(?2,'')
               AND m.agent_id IS NOT NULL AND trim(m.agent_id)<>''
               AND (?3 IS NULL OR (m.agent_id=?3 AND m.project IS ?4 AND m.compartment_id IS ?5))
               AND NOT EXISTS(SELECT 1 FROM agent_write_fence f WHERE f.agent_id=m.agent_id)
             ORDER BY m.id LIMIT ?6",
            Params::Positional(&[
                input.cutoff.as_str().into(),
                input.page.cursor.as_deref().into(),
                scope.map(|scope| scope.agent_id.as_str()).into(),
                scope.and_then(|scope| scope.project.as_deref()).into(),
                scope.and_then(|scope| scope.compartment_id).into(),
                i64::from(input.page.limit + 1).into(),
            ]),
        )?
    };
    let limit = input.page.limit as usize;
    let complete = rows.len() <= limit;
    let page_ids = ids(&rows, limit)?;
    let changed = page_ids.len() as u32;
    let mut output = RetentionPageResult {
        progress: DomainProgress {
            changed,
            cursor: page_ids.last().filter(|_| !complete).cloned(),
            complete,
        },
        completed_jobs_purged: None,
        dead_jobs_purged: None,
        completed_transcript_capture_jobs_purged: None,
        dead_transcript_capture_jobs_purged: None,
        session_recall_events_purged: None,
        graph_links_purged: (!history).then_some(0),
        embeddings_purged: (!history).then_some(0),
        tombstones_purged: (!history).then_some(u64::from(changed)),
        history_purged: history.then_some(u64::from(changed)),
    };
    if page_ids.is_empty() {
        return Ok(output);
    }
    let batch = json_param(&page_ids)?;
    let params = Params::Positional(std::slice::from_ref(&batch));
    if history {
        tx.execute(
            "DELETE FROM memory_history WHERE id IN (SELECT value FROM json_each(?))",
            params,
        )?;
        return Ok(output);
    }

    let columns = tx.query(
        "SELECT name FROM pragma_table_info('memories') ORDER BY cid",
        Params::None,
    )?;
    let fields = ids_from_columns(&columns)?;
    tx.execute(&format!("INSERT INTO memories_cold(
               archive_id,memory_id,type,category,content,confidence,importance,source_id,source_type,tags,who,why,project,
               content_hash,normalized_content,extraction_status,embedding_model,extraction_model,update_count,original_created_at,
               archived_at,archived_reason,cold_source_id,agent_id,original_row_json,compartment_id,author_user_id,provenance_resolved)
             SELECT lower(hex(randomblob(16))),m.id,m.type,m.category,m.content,m.confidence,m.importance,m.source_id,m.source_type,
               m.tags,m.who,m.why,m.project,m.content_hash,m.normalized_content,m.extraction_status,m.embedding_model,
               m.extraction_model,m.update_count,m.created_at,?2,'retention_decay',NULL,m.agent_id,json_object({fields}),
               m.compartment_id,m.author_user_id,1 FROM memories m WHERE m.id IN (SELECT value FROM json_each(?1))"),
        Params::Positional(&[batch.clone(), permit.now().into()]))?;

    tx.execute(
        "UPDATE entities SET mentions=MAX(0,entities.mentions-counts.n)
      FROM (SELECT entity_id,COUNT(*) n FROM memory_entity_mentions
        WHERE memory_id IN (SELECT value FROM json_each(?)) GROUP BY entity_id) counts
      WHERE entities.id=counts.entity_id",
        params,
    )?;
    let removed_mentions = tx.execute(
        "DELETE FROM memory_entity_mentions WHERE memory_id IN (SELECT value FROM json_each(?))",
        params,
    )?;
    output.graph_links_purged = Some(removed_mentions.changes);

    let index = crate::isolation_index_profile::active_index_in_tx(tx)?;
    for (table, store) in [
        ("embeddings", MaintenanceVectorStore::Embeddings),
        (
            "embeddings_staging",
            MaintenanceVectorStore::EmbeddingsStaging,
        ),
    ] {
        let projection = index.bound_projection(&store);
        let mut count = 0;
        loop {
            let rows = tx.query(
                &format!(
                    "SELECT id FROM {table} WHERE source_type='memory'
                 AND source_id IN (SELECT value FROM json_each(?)) LIMIT 128"
                ),
                params,
            )?;
            let vectors = ids(&rows, 128)?;
            if vectors.is_empty() {
                break;
            }
            crate::isolation_shards::delete_projection_vectors_in_tx(tx, &vectors, &projection)
                .map_err(|error| {
                    invalid(&format!(
                        "failed to reconcile vec_embeddings before retention purge: {error}"
                    ))
                })?;
            tx.execute(
                &format!("DELETE FROM {table} WHERE id IN (SELECT value FROM json_each(?))"),
                Params::Positional(&[json_param(&vectors)?]),
            )?;
            count += vectors.len() as u64;
        }
        if table == "embeddings" {
            output.embeddings_purged = Some(count);
        }
    }
    tx.execute("DELETE FROM temporal_edges WHERE subject_type='memory' AND subject_id IN (SELECT value FROM json_each(?))", params)?;
    loop {
        let hints = tx.query("DELETE FROM memory_hints WHERE rowid IN (
            SELECT rowid FROM memory_hints WHERE memory_id IN (SELECT value FROM json_each(?)) LIMIT 128
        ) RETURNING rowid", params)?;
        if hints.is_empty() {
            break;
        }
        tx.fts_reconcile_removed_rows("memory_hints_fts", &hints)?;
    }
    let removed = tx.query(
        "DELETE FROM memories WHERE id IN (SELECT value FROM json_each(?)) RETURNING rowid",
        params,
    )?;
    tx.fts_reconcile_removed_rows("memories_fts", &removed)?;
    Ok(output)
}

fn json_param(ids: &[String]) -> Result<Value> {
    serde_json::to_string(ids)
        .map(Value::from)
        .map_err(|err| invalid(&err.to_string()))
}

fn ids(rows: &Rows, limit: usize) -> Result<Vec<String>> {
    rows.rows
        .iter()
        .take(limit)
        .map(|row| {
            row.first()
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or(Error::AuthorityChanged)
        })
        .collect()
}

fn ids_from_columns(rows: &Rows) -> Result<String> {
    let names = ids(rows, rows.len())?;
    Ok(names
        .iter()
        .map(|name| {
            format!(
                "'{}',m.\"{}\"",
                name.replace('\'', "''"),
                name.replace('"', "\"\"")
            )
        })
        .collect::<Vec<_>>()
        .join(","))
}
