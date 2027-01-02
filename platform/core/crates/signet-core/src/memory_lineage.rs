use crate::Result;
use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_parent::parent_kernels;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::isolation_contract::IsolationErrorCode;
use crate::{Error, Params, Value};

pub(crate) mod agent_erasure;
pub(crate) mod aggregate;
mod authored_purge;
pub(crate) mod session_telemetry;

fn not_found() -> Error {
    Error::Isolation(IsolationErrorCode::NotFound)
}

fn scoped_memory(
    tx: &mut Tx<'_>,
    permit: &Permit,
    id: &str,
    match_session: bool,
) -> Result<crate::Rows> {
    let scope = permit.scope()?;
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    if !permit.uses_authored_purge_plan() {
        let resolved = crate::memory_write::resolve_mutation_scope_in_tx(
            tx,
            actor,
            id,
            Some(&scope.agent_id),
            scope.project.as_deref(),
        )?;
        if !resolved.is_some_and(|resolved| {
            resolved.project == scope.project && resolved.compartment_id == scope.compartment_id
        }) {
            return Err(not_found());
        }
    }
    let mut args = vec![
        id.into(),
        scope.agent_id.as_str().into(),
        scope.project.as_deref().into(),
        scope.compartment_id.into(),
        if match_session {
            scope.session_key.as_deref().into()
        } else {
            Value::Null
        },
    ];
    let read = transcript_resume_filter(permit, "m", None, &mut args)?;
    let rows = tx.query(
        &format!("SELECT m.* FROM memories m WHERE id=?1 AND agent_id=?2 AND project IS ?3 AND compartment_id IS ?4
            AND (?5 IS NULL OR source_id IN (?5,'session:'||?5)){read}"),
        Params::Positional(&args),
    )?;
    if rows.is_empty() {
        return Err(not_found());
    }
    Ok(rows)
}

fn check_version(rows: &crate::Rows, input: &MemoryVersion) -> Result<()> {
    if rows
        .first("version")
        .and_then(Value::as_i64)
        .and_then(|version| u64::try_from(version).ok())
        != Some(input.version)
    {
        return Err(Error::Conflict("Memory version changed".into()));
    }
    Ok(())
}

fn erase_cold_rows(tx: &mut Tx<'_>, permit: &Permit, input: &MemoryVersion) -> Result<ChangedRows> {
    let scope = permit.scope()?;
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    let removed = tx.query(
        "DELETE FROM memories_cold WHERE memory_id=?1 AND agent_id=?2 AND project IS ?3 AND compartment_id IS ?4
          AND provenance_resolved=1 AND (COALESCE(json_extract(original_row_json,'$.visibility'),'global') IN ('global','project') OR ?5 OR author_user_id=?6)
          AND (?7 IS NULL OR source_id IN (?7,'session:'||?7) OR cold_source_id IN (?7,'session:'||?7))
          AND ((CASE WHEN json_valid(original_row_json) THEN COALESCE(json_extract(original_row_json,'$.version'),1) ELSE 1 END)=?8 OR EXISTS (SELECT 1 FROM memories WHERE id=?1 AND agent_id=?2 AND project IS ?3 AND compartment_id IS ?4 AND version=?8)) RETURNING archive_id",
        Params::Positional(&[
            input.id.as_str().into(), scope.agent_id.as_str().into(),
            scope.project.as_deref().map_or(Value::Null, Value::from), scope.compartment_id.map_or(Value::Null, Value::from),
            i64::from(actor.uses_agent_audience()).into(), actor.user_id().into(),
            scope.session_key.as_deref().map_or(Value::Null, Value::from),
            i64::try_from(input.version).map_err(|_| Error::Invalid("Invalid memory version".into()))?.into(),
        ]),
    )?;
    Ok(ChangedRows {
        changed: removed.len() as u32,
    })
}

pub(crate) fn purge_memory_vectors(
    tx: &mut Tx<'_>,
    agent: &str,
    compartment: Option<i64>,
    id: &str,
) -> Result<u32> {
    Ok(purge_vectors(
        tx,
        "memory",
        agent,
        &id_list(&[id]),
        Some(compartment),
        None,
    )?
    .0)
}

fn id_list(ids: &[&str]) -> String {
    serde_json::json!(ids).to_string()
}

fn purge_vectors(
    tx: &mut Tx<'_>,
    kind: &str,
    agent: &str,
    source: &str,
    compartment: Option<Option<i64>>,
    source_page: Option<(&Permit, i64)>,
) -> Result<(u32, bool)> {
    use crate::maintenance_contract::MaintenanceProjection;
    let mut changed = 0;
    let mut complete = true;
    let limit = source_page.map_or(128, |(_, limit)| limit);
    let sources = if kind == "memory" {
        "source_id IN (SELECT value FROM json_each(?5))"
    } else {
        "source_id>=?5||':' AND source_id<?5||':'||char(65535)"
    };
    for (table, projection) in [
        ("embeddings", MaintenanceProjection::Embeddings),
        (
            "embeddings_staging",
            MaintenanceProjection::EmbeddingsStaging,
        ),
    ] {
        loop {
            let batch = tx.query(&format!("SELECT id,compartment_id FROM {table} WHERE source_type=?1 AND agent_id=?2 AND (?3 IS NULL OR compartment_id IS ?4)
                AND {sources} LIMIT ?6"), Params::Positional(&[
                    kind.into(), agent.into(), compartment.map(|_| 1_i64).into(), compartment.flatten().into(), source.into(), limit.into(),
                ]))?;
            if batch.is_empty() {
                break;
            }
            if let Some((permit, _)) = source_page {
                for index in 0..batch.len() {
                    permit.for_source_row(
                        tx,
                        None,
                        batch.value(index, "compartment_id").and_then(Value::as_i64),
                    )?;
                }
            }
            let ids = batch
                .rows
                .iter()
                .map(|row| {
                    row.first()
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .ok_or_else(|| Error::Invalid("Missing embedding ID".into()))
                })
                .collect::<Result<Vec<_>>>()?;
            crate::isolation_shards::delete_projection_vectors_in_tx(tx, &ids, &projection)?;
            tx.execute(
                &format!("DELETE FROM {table} WHERE +agent_id=?1 AND id IN (SELECT value FROM json_each(?2))"),
                Params::Positional(&[agent.into(), serde_json::json!(ids).to_string().into()]),
            )?;
            changed += ids.len() as u32;
            if source_page.is_some() {
                complete &= batch.len() < limit as usize;
                break;
            }
        }
    }
    Ok((changed, complete))
}

fn erase_cold(tx: &mut Tx<'_>, permit: &Permit, input: &MemoryVersion) -> Result<ChangedRows> {
    let removed = erase_cold_rows(tx, permit, input)?;
    if removed.changed == 0 {
        return Ok(removed);
    }
    purge_orphaned_memory(tx, permit, &input.id)?;
    crate::isolation_shards::synchronize_fts_writes_in_tx(tx)?;
    Ok(removed)
}

fn purge_cold_archive(tx: &mut Tx<'_>, permit: &Permit, archive_id: &str) -> Result<ChangedRows> {
    let scope = permit.scope()?;
    let removed = tx.query("DELETE FROM memories_cold WHERE archive_id=? AND agent_id=? AND project IS ? AND compartment_id IS ? AND provenance_resolved=1 RETURNING memory_id",
        Params::Positional(&[archive_id.into(),scope.agent_id.as_str().into(),scope.project.as_deref().into(),scope.compartment_id.into()]))?;
    if let Some(id) = removed.first("memory_id").and_then(Value::as_str) {
        purge_orphaned_memory(tx, permit, id)?;
        crate::isolation_shards::synchronize_fts_writes_in_tx(tx)?;
    }
    Ok(ChangedRows {
        changed: removed.len() as u32,
    })
}

fn purge_cold_evidence(tx: &mut Tx<'_>, permit: &Permit, source: &str) -> Result<()> {
    let scope = permit.scope()?;
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    let archives = tx.query(
        &format!("SELECT archive_id,memory_id FROM memories_cold WHERE agent_id=?1 AND (source_id=?2 OR cold_source_id=?2)
         AND {} AND compartment_id IS ?4 LIMIT 257", project_grant_sql("project", 3)),
        Params::Positional(&[
            scope.agent_id.as_str().into(),
            source.into(),
            project_grant(actor)?,
            scope.compartment_id.into(),
        ]),
    )?;
    if archives.len() > 256 {
        return Err(Error::LimitExceeded(
            "Too many evidence archives to purge atomically".into(),
        ));
    }
    for index in 0..archives.len() {
        let archive = archives
            .value(index, "archive_id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        let memory = archives
            .value(index, "memory_id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        tx.execute(
            "DELETE FROM memories_cold WHERE archive_id=? AND agent_id=?",
            Params::Positional(&[archive.into(), scope.agent_id.as_str().into()]),
        )?;
        purge_orphaned_memory(tx, permit, memory)?;
    }
    Ok(())
}

fn purge_orphaned_memory(tx: &mut Tx<'_>, permit: &Permit, id: &str) -> Result<()> {
    let agent = permit.scope()?.agent_id.as_str();
    let siblings = tx.query("SELECT agent_id FROM memories WHERE id=?1 UNION SELECT agent_id FROM memories_cold WHERE memory_id=?1", Params::Positional(&[id.into()]))?;
    if !siblings
        .rows
        .iter()
        .any(|row| row.first().and_then(Value::as_str) == Some(agent))
    {
        if !permit.agent_erasure() {
            purge_dependents(tx, permit, "memory", id, 0)?;
        }
        tx.execute("DELETE FROM evidence_citations WHERE agent_id=?2 AND ((derived_kind='memory' AND derived_id=?1) OR (evidence_kind='memory' AND evidence_id=?1))", Params::Positional(&[id.into(), agent.into()]))?;
        let ids = id_list(&[id]);
        let unambiguous = if siblings.is_empty() { &ids } else { "[]" };
        purge_memory_children(tx, permit, &ids, unambiguous)?;
    }
    Ok(())
}

fn erase_memory(tx: &mut Tx<'_>, permit: &Permit, input: &MemoryVersion) -> Result<ChangedRows> {
    erase_memory_at_depth(tx, permit, input, true, 0)
}

fn erase_memory_at_depth(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &MemoryVersion,
    match_session: bool,
    depth: usize,
) -> Result<ChangedRows> {
    if depth >= 64 {
        return Err(Error::LimitExceeded(
            "Memory lineage is too deep to purge".into(),
        ));
    }
    let row = scoped_memory(tx, permit, &input.id, match_session)?;
    check_version(&row, input)?;
    if row.first("pinned").and_then(Value::as_i64) == Some(1) {
        return Err(Error::Conflict(
            "Pinned memories cannot be purged by source deletion".into(),
        ));
    }
    let scope = permit.scope()?;
    let id = input.id.as_str();
    let agent = scope.agent_id.as_str();
    purge_dependents(tx, permit, "memory", id, depth + 1)?;
    let attributes = tx.query(
        "SELECT id FROM entity_attributes WHERE memory_id=? AND agent_id=? LIMIT 257",
        Params::Positional(&[id.into(), agent.into()]),
    )?;
    if attributes.len() > 256 {
        return Err(Error::LimitExceeded(
            "Too many memory attributes to purge".into(),
        ));
    }
    for row in &attributes.rows {
        let attribute = row
            .first()
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Invalid("Missing attribute ID".into()))?;
        purge_dependents(tx, permit, "attribute", attribute, depth + 1)?;
    }
    tx.execute(
        "DELETE FROM memories_cold WHERE memory_id=? AND agent_id=? AND compartment_id IS ?",
        Params::Positional(&[id.into(), agent.into(), scope.compartment_id.into()]),
    )?;
    let sibling = tx.query(
        "SELECT 1 FROM memories_cold WHERE memory_id=?1 AND agent_id<>?2 LIMIT 1",
        Params::Positional(&[id.into(), agent.into()]),
    )?;
    let ids = id_list(&[id]);
    let unambiguous = if sibling.is_empty() { &ids } else { "[]" };
    purge_memory_children(tx, permit, &ids, unambiguous)?;
    purge_declared_memory_dependents(tx, permit, &ids)?;
    tx.execute(
        "DELETE FROM memories WHERE id=? AND agent_id=?",
        Params::Positional(&[id.into(), agent.into()]),
    )?;
    crate::isolation_shards::synchronize_fts_writes_in_tx(tx)?;
    Ok(ChangedRows { changed: 1 })
}

fn purge_declared_memory_dependents(tx: &mut Tx<'_>, permit: &Permit, ids: &str) -> Result<()> {
    let scope = permit.scope()?;
    let rows = tx.query(r#"SELECT s.name AS table_name, f."from" AS column_name,
        EXISTS (SELECT 1 FROM pragma_table_info(s.name) WHERE name='agent_id') AS scoped,
        EXISTS (SELECT 1 FROM pragma_table_info(s.name) WHERE name='compartment_id') AS partitioned
        FROM sqlite_schema s, pragma_foreign_key_list(s.name) f
        WHERE s.type='table' AND s.name NOT LIKE 'sqlite_%' AND s.name NOT IN ('memories','memories_cold')
          AND f."table"='memories' AND (f."to"='id' OR f."to" IS NULL)
          AND (SELECT count(*) FROM pragma_foreign_key_list(s.name) member WHERE member.id=f.id)=1
        LIMIT 257"#, Params::None)?;
    if rows.len() > 256 {
        return Err(Error::LimitExceeded(
            "Too many declared memory projections".into(),
        ));
    }
    for i in 0..rows.len() {
        let name = rows
            .value(i, "table_name")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        let column = rows
            .value(i, "column_name")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        let quote = |value: &str| format!("\"{}\"", value.replace('"', "\"\""));
        let mut args = vec![ids.into()];
        let mut filter = String::new();
        if rows.value(i, "scoped").and_then(Value::as_i64) == Some(1) {
            filter.push_str(" AND +agent_id=?");
            args.push(scope.agent_id.as_str().into());
        }
        if !permit.agent_erasure()
            && rows.value(i, "partitioned").and_then(Value::as_i64) == Some(1)
        {
            filter.push_str(" AND +compartment_id IS ?");
            args.push(scope.compartment_id.into());
        }
        tx.execute(
            &format!(
                "DELETE FROM {} WHERE {} IN (SELECT value FROM json_each(?)){filter}",
                quote(name),
                quote(column)
            ),
            Params::Positional(&args),
        )?;
    }
    Ok(())
}

fn purge_memory_children(
    tx: &mut Tx<'_>,
    permit: &Permit,
    ids: &str,
    unambiguous: &str,
) -> Result<()> {
    const IDS: &str = "IN (SELECT value FROM json_each(?1))";
    let scope = permit.scope()?;
    let agent = scope.agent_id.as_str();
    let compartment = (!permit.agent_erasure()).then_some(scope.compartment_id);
    purge_vectors(tx, "memory", agent, ids, compartment, None)?;
    for (table, filter) in [
        (
            "aggregate_evidence_sources",
            format!(
                "(aggregate_memory_id {IDS} OR (source_kind='memory' AND source_id {IDS})) AND agent_id=?2"
            ),
        ),
        (
            "aggregate_memory_sources",
            format!("(aggregate_memory_id {IDS} OR source_memory_id {IDS}) AND agent_id=?2"),
        ),
        (
            "derived_memory_sources",
            format!(
                "(derived_memory_id {IDS} OR (source_kind='memory' AND source_id {IDS})) AND agent_id=?2"
            ),
        ),
        (
            "entity_attributes",
            format!("memory_id {IDS} AND +agent_id=?2"),
        ),
        (
            "memory_entity_mentions",
            format!("memory_id {IDS} AND +agent_id=?2"),
        ),
        ("memory_hints", format!("memory_id {IDS} AND +agent_id=?2")),
        (
            "memory_history",
            format!("memory_id {IDS} AND +agent_id=?2"),
        ),
        (
            "path_feedback_events",
            format!("memory_id {IDS} AND +agent_id=?2"),
        ),
        (
            "session_memories",
            format!("memory_id {IDS} AND +agent_id=?2"),
        ),
        (
            "memory_thread_heads",
            format!("node_id {IDS} AND agent_id=?2"),
        ),
        (
            "temporal_edges",
            format!("subject_type='memory' AND subject_id {IDS} AND agent_id=?2"),
        ),
        (
            "dreaming_evidence_consumption",
            format!("source_kind='memory' AND source_id {IDS} AND agent_id=?2"),
        ),
        (
            "dreaming_evidence_reviews",
            format!("source_kind='memory' AND source_id {IDS} AND agent_id=?2"),
        ),
        (
            "dreaming_evidence_exclusions",
            format!("source_kind='memory' AND source_id {IDS} AND agent_id=?2"),
        ),
        (
            "classification_assignments",
            format!("target_kind='memory' AND target_id {IDS} AND agent_id=?2"),
        ),
    ] {
        tx.execute(
            &format!("DELETE FROM {table} WHERE {filter}"),
            Params::Positional(&[ids.into(), agent.into()]),
        )?;
    }
    if permit.agent_erasure() {
        for table in ["memory_entity_mentions", "memory_history", "memory_hints"] {
            tx.execute(
                &format!("DELETE FROM {table} WHERE memory_id {IDS} AND +agent_id IS NULL"),
                Params::Positional(&[unambiguous.into()]),
            )?;
        }
    }
    for table in [
        "document_memories",
        "embedding_repair_backoff",
        "legacy_markdown_chunks",
        "memory_jobs",
        "session_summary_memories",
        "vector_shard_recall_rows",
    ] {
        tx.execute(
            &format!("DELETE FROM {table} WHERE memory_id {IDS}"),
            Params::Positional(&[unambiguous.into()]),
        )?;
    }
    Ok(())
}

fn purge_dependents(
    tx: &mut Tx<'_>,
    permit: &Permit,
    kind: &str,
    id: &str,
    depth: usize,
) -> Result<()> {
    if permit.uses_authored_purge_plan() {
        return Ok(());
    }
    let agent = permit.scope()?.agent_id.as_str();
    let params = [agent.into(), kind.into(), id.into()];
    let rows = tx.query("SELECT m.id,m.version,m.pinned,EXISTS(SELECT 1 FROM evidence_citations kept
        WHERE kept.derived_kind='memory' AND kept.derived_id=m.id AND kept.agent_id=?1
        AND (kept.evidence_kind<>?2 OR kept.evidence_id<>?3)) AS mixed
        FROM evidence_citations c JOIN memories m ON m.id=c.derived_id AND m.agent_id=c.agent_id
        WHERE c.derived_kind='memory' AND c.agent_id=?1 AND c.evidence_kind=?2 AND c.evidence_id=?3 LIMIT 257", Params::Positional(&params))?;
    if rows.len() > 256 {
        return Err(Error::LimitExceeded(
            "Too many dependent memories to purge".into(),
        ));
    }
    for index in 0..rows.len() {
        let memory_id = rows
            .value(index, "id")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Invalid("Missing dependent memory ID".into()))?;
        if rows.value(index, "pinned").and_then(Value::as_i64) == Some(1)
            || rows.value(index, "mixed").and_then(Value::as_i64) == Some(1)
        {
            scoped_memory(tx, permit, memory_id, false)?;
            tx.execute("UPDATE memories SET stale_at=COALESCE(stale_at,?1) WHERE id=?2 AND agent_id=?3 AND pinned=0", Params::Positional(&[permit.now().into(),memory_id.into(),agent.into()]))?;
            let source_kind = if kind == "attribute" {
                "ontology_claim"
            } else {
                kind
            };
            tx.execute("DELETE FROM derived_memory_sources WHERE agent_id=? AND source_kind=? AND source_id=? AND derived_memory_id=?", Params::Positional(&[agent.into(),source_kind.into(),id.into(),memory_id.into()]))?;
            tx.execute("DELETE FROM evidence_citations WHERE agent_id=? AND evidence_kind=? AND evidence_id=? AND derived_kind='memory' AND derived_id=?", Params::Positional(&[agent.into(),kind.into(),id.into(),memory_id.into()]))?;
        } else {
            let version = rows
                .value(index, "version")
                .and_then(Value::as_i64)
                .and_then(|n| u64::try_from(n).ok())
                .ok_or_else(|| Error::Invalid("Missing dependent memory version".into()))?;
            erase_memory_at_depth(
                tx,
                permit,
                &MemoryVersion {
                    id: memory_id.into(),
                    version,
                },
                false,
                depth,
            )?;
        }
    }
    Ok(())
}

fn purge_summary(tx: &mut Tx<'_>, permit: &Permit, input: &SummaryDeletion) -> Result<ChangedRows> {
    let scope = permit.scope()?;
    let id = input.summary_id.as_str();
    let agent = scope.agent_id.as_str();
    let row = tx.query("SELECT source_ref,session_key,compartment_id FROM session_summaries WHERE id=?1 AND agent_id=?2 AND project IS ?3 AND compartment_id IS ?4 AND (?5 IS NULL OR session_key=?5)", Params::Positional(&[
        id.into(),agent.into(),scope.project.as_deref().map_or(Value::Null,Value::from),scope.compartment_id.map_or(Value::Null,Value::from),scope.session_key.as_deref().map_or(Value::Null,Value::from),
    ]))?;
    if row.is_empty() {
        return Err(not_found());
    }
    if !permit.agent_erasure() {
        let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
        let labels = crate::isolation_admission::classifications_for_write_in_tx(
            tx,
            &crate::compartments::CompartmentWriteScope {
                agent_id: agent,
                source_id: row.first("source_ref").and_then(Value::as_str),
                session_key: row.first("session_key").and_then(Value::as_str),
                parent_compartment: scope.compartment_id,
                principal_user_id: actor.audience_user(),
                ..Default::default()
            },
        )?;
        if tx.compartment_for(&labels, permit.now())? != scope.compartment_id {
            return Err(Error::AuthorityChanged);
        }
        purge_dependents(tx, permit, "summary", id, 0)?;
        purge_cold_evidence(tx, permit, id)?;
    }
    for sql in [
        "DELETE FROM session_summary_children WHERE parent_id=?1 OR child_id=?1",
        "DELETE FROM session_summary_memories WHERE summary_id=?1",
    ] {
        tx.execute(sql, Params::Positional(&[id.into()]))?;
    }
    crate::memory_heads::unlink_summary_thread(tx, agent, id, None, None)?;
    tx.execute(
        "DELETE FROM session_summaries WHERE id=?1 AND agent_id=?2",
        Params::Positional(&[id.into(), agent.into()]),
    )?;
    Ok(ChangedRows { changed: 1 })
}

fn evidence_kind(kind: &DomainEvidenceKind) -> Result<(&'static str, &'static str, &'static str)> {
    match kind {
        DomainEvidenceKind::Memory => Ok(("memory", "memories", "id")),
        DomainEvidenceKind::Transcript => Ok(("transcript", "session_transcripts", "session_key")),
        DomainEvidenceKind::Artifact => Ok(("artifact", "memory_artifacts", "source_path")),
        DomainEvidenceKind::Summary => Ok(("summary", "session_summaries", "id")),
        DomainEvidenceKind::Attribute | DomainEvidenceKind::Claim => {
            Ok(("attribute", "entity_attributes", "id"))
        }
        DomainEvidenceKind::Document => Err(Error::Invalid("Unsupported lineage evidence".into())),
    }
}

pub(crate) const ACTIVE_PREMISE: &str = "SELECT a.compartment_id,a.source_id,NULL AS session_key,m.project FROM entity_attributes a
            JOIN entity_aspects p ON p.id=a.aspect_id AND p.agent_id=a.agent_id
            JOIN entities e ON e.id=p.entity_id AND e.agent_id=a.agent_id
            LEFT JOIN memories m ON m.id=a.memory_id WHERE a.id=?1 AND a.agent_id=?2 AND (?4 OR m.project IS ?3)
            AND a.status='active' AND a.superseded_by IS NULL AND a.archived_at IS NULL
            AND p.status='active' AND p.archived_at IS NULL AND e.status='active' AND e.archived_at IS NULL
            AND (a.memory_id IS NULL OR (m.agent_id=a.agent_id AND m.is_deleted=0 AND m.stale_at IS NULL AND m.superseded_by IS NULL))";

fn validate_premise(
    tx: &mut Tx<'_>,
    permit: &Permit,
    evidence: &LineagePremise,
    proposal: bool,
) -> Result<&'static str> {
    let scope = permit.scope()?;
    let (kind, table, key) = evidence_kind(&evidence.kind)?;
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    if kind == "memory" && !proposal {
        let row = scoped_memory(tx, permit, &evidence.id, false)?;
        if row.first("is_deleted").and_then(Value::as_i64) == Some(1)
            || row.first("stale_at").and_then(Value::as_str).is_some()
            || row.first("superseded_by").and_then(Value::as_str).is_some()
        {
            return Err(not_found());
        }
        return Ok(kind);
    }
    let params = [
        evidence.id.as_str().into(),
        scope.agent_id.as_str().into(),
        scope.project.as_deref().map_or(Value::Null, Value::from),
        i64::from(proposal).into(),
    ];
    let rows = if kind == "attribute" {
        tx.query(ACTIVE_PREMISE, Params::Positional(&params))?
    } else if kind == "memory" {
        if crate::memory_write::resolve_mutation_scope_in_tx(
            tx,
            actor,
            &evidence.id,
            Some(&scope.agent_id),
            None,
        )?
        .is_none()
        {
            return Err(not_found());
        }
        tx.query("SELECT compartment_id,source_id,NULL AS session_key,project FROM memories WHERE id=?1 AND agent_id=?2
            AND (?4 OR project IS ?3) AND is_deleted=0 AND stale_at IS NULL AND superseded_by IS NULL", Params::Positional(&params))?
    } else {
        let source = if kind == "summary" {
            "source_ref"
        } else {
            "source_id"
        };
        tx.query(&format!("SELECT compartment_id,{source} AS source_id,session_key,project FROM {table} WHERE {key}=?1 AND agent_id=?2 AND (?4 OR project IS ?3)"), Params::Positional(&params))?
    };
    if rows.len() != 1 {
        return Err(not_found());
    }
    let project = rows.first("project").and_then(Value::as_str);
    if project.is_none() && actor.project_required() {
        return Err(not_found());
    }
    crate::isolation_authorization::require_project(actor, project)?;
    let labels = crate::isolation_admission::classifications_for_write_in_tx(
        tx,
        &crate::compartments::CompartmentWriteScope {
            agent_id: &scope.agent_id,
            memory_id: (kind == "memory").then_some(evidence.id.as_str()),
            source_id: rows.first("source_id").and_then(Value::as_str),
            session_key: rows.first("session_key").and_then(Value::as_str),
            parent_compartment: rows.first("compartment_id").and_then(Value::as_i64),
            principal_user_id: actor.audience_user(),
        },
    )?;
    for label in labels {
        if tx.query("SELECT 1 FROM compartment_members WHERE compartment_id IS ? AND classification_id=?", Params::Positional(&[scope.compartment_id.map_or(Value::Null, Value::from),label.into()]))?.is_empty() {
            return Err(Error::ClassifiedDestination);
        }
    }
    Ok(kind)
}

fn lineage_source_kind(kind: &str) -> &str {
    if kind == "attribute" {
        "ontology_claim"
    } else {
        kind
    }
}

fn authorize_invalidation(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &InvalidateMemoryLineagePayload,
) -> Result<()> {
    if permit.scope()?.session_key.is_some() || input.evidence.id.trim().is_empty() {
        return Err(Error::Invalid("Invalid lineage invalidation target".into()));
    }
    validate_premise(
        tx,
        permit,
        &LineagePremise {
            kind: input.evidence.kind.clone(),
            id: input.evidence.id.clone(),
            source_path: None,
        },
        false,
    )?;
    Ok(())
}

fn mark_lineage_stale(
    tx: &mut Tx<'_>,
    permit: &Permit,
    source_kind: &str,
    source_id: &str,
    preserve_pinned: bool,
    exact_project: bool,
) -> Result<ChangedRows> {
    let scope = permit.scope()?;
    let rows = tx.query(
        "SELECT child.id,child.project,child.compartment_id FROM derived_memory_sources d
          JOIN memories child ON child.id=d.derived_memory_id AND child.agent_id=d.agent_id
          WHERE d.agent_id=?1 AND d.source_kind=?2 AND d.source_id=?3
            AND child.compartment_id IS ?4 AND d.compartment_id IS child.compartment_id
            AND (NOT ?5 OR child.project IS ?6) AND (NOT ?7 OR child.pinned=0)
            AND child.is_deleted=0 AND child.stale_at IS NULL LIMIT 257",
        Params::Positional(&[
            scope.agent_id.as_str().into(),
            source_kind.into(),
            source_id.into(),
            scope.compartment_id.into(),
            i64::from(exact_project).into(),
            scope.project.as_deref().into(),
            i64::from(preserve_pinned).into(),
        ]),
    )?;
    mark_candidates_stale(tx, permit, rows)
}

fn mark_candidates_stale(
    tx: &mut Tx<'_>,
    permit: &Permit,
    rows: crate::Rows,
) -> Result<ChangedRows> {
    if rows.len() > 256 {
        return Err(Error::LimitExceeded(
            "Too many dependent memories to invalidate".into(),
        ));
    }
    let mut ids = Vec::with_capacity(rows.len());
    for row in 0..rows.len() {
        let id = rows
            .value(row, "id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        let project = rows
            .value(row, "project")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let compartment = rows.value(row, "compartment_id").and_then(Value::as_i64);
        let child = permit.for_row(tx, project, compartment)?;
        scoped_memory(tx, &child, id, false)?;
        ids.push(id);
    }
    let ids = serde_json::to_string(&ids).map_err(|error| Error::Invalid(error.to_string()))?;
    let updated = tx.query(
        "UPDATE memories SET stale_at=?1 WHERE agent_id=?2 AND is_deleted=0 AND stale_at IS NULL
       AND id IN (SELECT value FROM json_each(?3)) RETURNING id",
        Params::Positional(&[
            permit.now().into(),
            permit.scope()?.agent_id.as_str().into(),
            ids.into(),
        ]),
    )?;
    Ok(ChangedRows {
        changed: updated.len() as u32,
    })
}

fn invalidate_lineage(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &InvalidateMemoryLineagePayload,
) -> Result<ChangedRows> {
    let (kind, _, _) = evidence_kind(&input.evidence.kind)?;
    mark_lineage_stale(
        tx,
        permit,
        lineage_source_kind(kind),
        &input.evidence.id,
        false,
        true,
    )
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProposalInvalidation {
    pub proposal_id: String,
    pub memory_id: String,
}

fn invalidate_proposal(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ProposalInvalidation,
) -> Result<ChangedRows> {
    let exact = permit.scope()?.project.is_some()
        || permit
            .principal()
            .ok_or(Error::AuthorityChanged)?
            .allowed_projects()
            .is_some();
    mark_lineage_stale(tx, permit, "ontology_claim", &input.memory_id, false, exact)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImportedSourceInvalidation {
    pub source_id: String,
}

fn invalidate_imported_source(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ImportedSourceInvalidation,
) -> Result<ChangedRows> {
    let scope = permit.scope()?;
    if scope.project.is_some()
        || scope.session_key.is_some()
        || scope.compartment_id.is_some()
        || permit
            .principal()
            .ok_or(Error::AuthorityChanged)?
            .allowed_projects()
            .is_some()
        || input.source_id.trim().is_empty()
        || input.source_id.len() > 4096
    {
        return Err(Error::AuthorityChanged);
    }
    let args = [
        scope.agent_id.as_str().into(),
        input.source_id.as_str().into(),
        permit.now().into(),
    ];
    if tx.query("SELECT 1 FROM imported_source_lifecycle WHERE agent_id=?1 AND source_id=?2 AND status='unsupported' AND removed_at=?3", Params::Positional(&args))?.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    let rows = tx.query("SELECT DISTINCT m.id,m.project,m.compartment_id FROM imported_source_lifecycle l
        JOIN derived_memory_sources d ON d.agent_id=l.agent_id AND d.source_id=l.source_id
        JOIN memories m ON m.id=d.derived_memory_id AND m.agent_id=d.agent_id AND m.compartment_id IS d.compartment_id
        WHERE l.agent_id=?1 AND l.source_id=?2 AND l.status='unsupported' AND l.removed_at=?3
          AND m.is_deleted=0 AND m.stale_at IS NULL LIMIT 257", Params::Positional(&args))?;
    mark_candidates_stale(tx, permit, rows)
}

fn link_premises(tx: &mut Tx<'_>, permit: &Permit, input: &EvidenceLink) -> Result<ChangedRows> {
    if input.premises.len() > 256 {
        return Err(Error::LimitExceeded("Too many lineage premises".into()));
    }
    scoped_memory(tx, permit, &input.memory_id, true)?;
    let scope = permit.scope()?;
    let pass = if let Some(proposal_id) = &input.proposal_id {
        let row = tx.query("SELECT dreaming_pass_id FROM ontology_proposals WHERE id=? AND agent_id=? AND status='pending'",
          Params::Positional(&[proposal_id.as_str().into(), scope.agent_id.as_str().into()]))?;
        if row.len() != 1 {
            return Err(Error::AuthorityChanged);
        }
        row.first("dreaming_pass_id")
            .and_then(Value::as_str)
            .map(str::to_owned)
    } else {
        None
    };
    let mut changed = 0;
    for premise in &input.premises {
        if premise.id.is_empty()
            || premise
                .source_path
                .as_ref()
                .is_some_and(|path| path.len() > 16384)
        {
            return Err(Error::Invalid("Invalid lineage premise".into()));
        }
        let kind = validate_premise(tx, permit, premise, input.proposal_id.is_some())?;
        if pass.is_some() {
            crate::isolation_classifications::bridge(
                tx,
                "classifications.evidence_citation",
                &serde_json::json!({"partition":{"agentId":scope.agent_id,"compartmentId":scope.compartment_id},"evidence":[{"kind":kind,"id":premise.id}]}),
            )?;
        }
        if kind == "memory" && premise.id == input.memory_id {
            return Err(Error::Invalid("A memory cannot cite itself".into()));
        }
        changed += insert_premise(tx, permit, &input.memory_id, premise, kind, pass.as_deref())?;
    }
    Ok(ChangedRows { changed })
}

fn insert_premise(
    tx: &mut Tx<'_>,
    permit: &Permit,
    id: &str,
    premise: &LineagePremise,
    kind: &str,
    pass: Option<&str>,
) -> Result<u32> {
    let scope = permit.scope()?;
    let source_kind = lineage_source_kind(kind);
    let added = tx.query("INSERT OR IGNORE INTO derived_memory_sources (derived_memory_id,source_kind,source_id,agent_id,created_at,compartment_id,source_path,dreaming_pass_id)
            VALUES (?,?,?,?,?,?,?,?) RETURNING source_id", Params::Positional(&[
                id.into(), source_kind.into(), premise.id.as_str().into(), scope.agent_id.as_str().into(), permit.now().into(),scope.compartment_id.map_or(Value::Null, Value::from),premise.source_path.as_deref().into(),pass.into(),
            ]))?;
    tx.execute("INSERT OR IGNORE INTO evidence_citations (derived_kind,derived_id,agent_id,evidence_kind,evidence_id)
            VALUES ('memory',?,?,?,?)", Params::Positional(&[
                id.into(),scope.agent_id.as_str().into(),kind.into(),premise.id.as_str().into(),
            ]))?;
    Ok(added.len() as u32)
}

struct CompactionWitness {
    admitted: bool,
    transcript: Option<EvidenceRef>,
}

fn timestamp(value: &str) -> Result<chrono::DateTime<chrono::FixedOffset>> {
    chrono::DateTime::parse_from_rfc3339(value)
        .map_err(|_| Error::Invalid("Invalid lineage timestamp".into()))
}

fn compaction_witness(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &CompactionInput,
) -> Result<CompactionWitness> {
    let scope = permit.scope()?;
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    if !actor.local()
        && (input.author.user_id.as_deref() != actor.write_author_user_id()
            || input.author.credential != actor.credential())
    {
        return Err(Error::AuthorityChanged);
    }
    if input.summary.trim().is_empty()
        || input.summary.len() > 2_000_000
        || input.summary_id.trim().is_empty()
        || input.summary_id.len() > 4096
        || input.harness.trim().is_empty()
        || input.harness.len() > 128
    {
        return Err(Error::Invalid("Invalid compaction summary".into()));
    }
    let mut witness = CompactionWitness {
        admitted: true,
        transcript: None,
    };
    let Some(session) = scope.session_key.as_deref() else {
        return Ok(witness);
    };
    let at = input.captured_at.as_deref().unwrap_or_default();
    witness.admitted =
        crate::capture_jobs::open_session_generation(tx, &scope.agent_id, session, at, false)?
            .is_some();
    let project = scope.project.as_deref();
    let matches_project =
        |stored: Option<&str>| stored == project || (stored.is_none() && !actor.project_required());
    let row = tx.query(
        "SELECT project FROM session_transcripts WHERE agent_id=? AND session_key=?",
        Params::Positional(&[scope.agent_id.as_str().into(), session.into()]),
    )?;
    if !row.is_empty() {
        if !matches_project(row.first("project").and_then(Value::as_str)) {
            return Err(Error::Invalid(
                "Compaction transcript is outside the resolved scope".into(),
            ));
        }
        witness.transcript = Some(EvidenceRef {
            kind: DomainEvidenceKind::Transcript,
            id: session.into(),
        });
    }
    Ok(witness)
}

fn authorize_compaction_replay(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &CommitMemoryCompactionPayload,
) -> Result<()> {
    if let Some(request) = permit.request_id()
        && !tx
            .query(
                "SELECT 1 FROM core_request_results WHERE request_id=?",
                Params::Positional(&[request.into()]),
            )?
            .is_empty()
        && !compaction_witness(tx, permit, &payload.input)?.admitted
    {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

fn compaction_head(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &CompactionInput,
    node: &str,
) -> Result<()> {
    let scope = permit.scope()?;
    let project = scope
        .project
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty());
    let session = scope
        .session_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let harness = input.harness.trim();
    let thread = |separator: &str| match (project, session) {
        (Some(p), Some(s)) => {
            format!("project:{p}{separator}source:{s}{separator}harness:{harness}")
        }
        (None, Some(s)) => format!("source:{s}{separator}harness:{harness}"),
        (Some(p), None) => format!("project:{p}{separator}harness:{harness}"),
        (None, None) => format!("harness:{harness}"),
    };
    crate::memory_heads::upsert_thread_in_tx(
        tx,
        permit,
        &ThreadHead {
            thread_key: thread("|"),
            node: ThreadNode {
                kind: ThreadNodeKind::Summary,
                id: node.to_owned(),
            },
            label: thread("#"),
            summary: String::new(),
            latest_at: permit.now().to_owned(),
            author_user_id: input.author.user_id.clone(),
        },
    )?;
    Ok(())
}

fn commit_compaction(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &CommitMemoryCompactionPayload,
) -> Result<bool> {
    let input = &payload.input;
    let CompactionWitness {
        admitted,
        transcript,
    } = compaction_witness(tx, permit, input)?;
    if !admitted {
        return Ok(false);
    }
    let scope = permit.scope()?;
    let normalized = crate::normalization::normalize_and_hash_content(input.summary.clone());
    let content = serde_json::from_value(serde_json::json!({
        "content": input.summary, "memoryType": "session_summary", "who":"system",
        "tags":format!("session,summary,{}", input.harness), "sourceId":scope.session_key,
        "sourceType":input.harness,
    }))
    .map_err(|err| Error::Invalid(format!("Invalid compaction memory: {err}")))?;
    let item = MemoryInsert {
        id: input.summary_id.clone(),
        input: Box::new(content),
        author: input.author.clone(),
        evidence: transcript.into_iter().collect(),
        content_hash: normalized.content_hash,
        normalized_content: Some(normalized.normalized_content),
        extraction_status: None,
        embedding_model: None,
        extraction_model: None,
        updated_by: Some("system".into()),
        memory_kind: None,
        evidence_meta: None,
    };
    crate::memory_write::insert_compaction_memory_in_tx(tx, permit, &item)?;
    let node_id = match scope.session_key.as_deref() {
        Some(session) => {
            let key = serde_json::to_string(&[scope.agent_id.as_str(), session])
                .map_err(|err| Error::Invalid(err.to_string()))?;
            format!(
                "{key}:compaction:{}",
                timestamp(permit.now())?.timestamp_millis()
            )
        }
        None => input.summary_id.clone(),
    };
    let count = i64::try_from(input.summary.encode_utf16().count().div_ceil(4))
        .map_err(|_| Error::Invalid("Compaction summary too long".into()))?;
    let node = tx.query("INSERT INTO session_summaries (id,project,depth,kind,content,token_count,earliest_at,latest_at,session_key,harness,agent_id,source_type,source_ref,meta_json,created_at,compartment_id,author_user_id)
        SELECT ?1,m.project,0,'session',m.content,?2,?3,?3,?4,?5,m.agent_id,'compaction',?4,json_object('source','compaction-complete'),?3,m.compartment_id,m.author_user_id FROM memories m WHERE m.id=?6 AND m.agent_id=?7
        ON CONFLICT(id) DO UPDATE SET content=excluded.content,token_count=excluded.token_count,latest_at=excluded.latest_at,compartment_id=excluded.compartment_id,author_user_id=excluded.author_user_id
        WHERE session_summaries.agent_id=excluded.agent_id AND session_summaries.project IS excluded.project AND session_summaries.compartment_id IS excluded.compartment_id RETURNING compartment_id",
        Params::Positional(&[node_id.as_str().into(),count.into(),permit.now().into(),scope.session_key.as_deref().map_or(Value::Null,Value::from),input.harness.as_str().into(),item.id.as_str().into(),scope.agent_id.as_str().into()]))?;
    let compartment = node
        .first("compartment_id")
        .ok_or(Error::AuthorityChanged)?;
    tx.execute("INSERT OR IGNORE INTO evidence_citations(derived_kind,derived_id,agent_id,evidence_kind,evidence_id)
        SELECT 'memory',?1,agent_id,'summary',id FROM session_summaries WHERE id=?2 AND agent_id=?3 AND project IS ?4", Params::Positional(&[
        item.id.as_str().into(), node_id.as_str().into(), scope.agent_id.as_str().into(),scope.project.as_deref().map_or(Value::Null,Value::from),
    ]))?;
    if matches!(compartment, Value::Null) {
        compaction_head(tx, permit, input, &node_id)?;
    }
    crate::isolation_shards::synchronize_fts_writes_in_tx(tx)?;
    Ok(true)
}

fn delete_source_lineage(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SourceDeletion,
) -> Result<DomainProgress> {
    let scope = permit.scope()?;
    let agent = scope.agent_id.as_str();
    let source = input.source_id.as_str();
    if input.page.cursor.is_some() {
        return Err(Error::Invalid("Invalid source lineage page".into()));
    }
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    crate::isolation_admission::classifications_for_write_in_tx(
        tx,
        &crate::compartments::CompartmentWriteScope {
            agent_id: agent,
            source_id: Some(source),
            principal_user_id: actor.audience_user(),
            ..Default::default()
        },
    )?;
    erase_source_projections(tx, permit, source, input.page.limit)
}

pub(crate) const EXTERNAL_SOURCE_FILE_PROJECTION: &str =
    "source_kind IN ('source_obsidian_markdown','obsidian_note')";

pub(crate) fn erase_fenced_source_projections_in_tx(
    tx: &mut Tx<'_>,
    permit: &Permit,
    source: &str,
    limit: u32,
) -> Result<DomainProgress> {
    if !permit.agent_erasure() {
        return Err(Error::AuthorityChanged);
    }
    erase_source_projections(tx, permit, source, limit)
}

fn erase_source_projections(
    tx: &mut Tx<'_>,
    permit: &Permit,
    source: &str,
    limit: u32,
) -> Result<DomainProgress> {
    if source.trim().is_empty() || !(1..=256).contains(&limit) {
        return Err(Error::Invalid("Invalid source lineage page".into()));
    }
    let agent = permit.scope()?.agent_id.as_str();
    let limit = i64::from(limit);
    let params = [agent.into(), source.into(), limit.into()];
    let mut changed = 0;
    let cold = tx.query(
        "SELECT archive_id,memory_id,project,compartment_id FROM memories_cold
        WHERE agent_id=?1 AND (source_id=?2 OR cold_source_id=?2) ORDER BY archive_id LIMIT ?3",
        Params::Positional(&params),
    )?;
    for index in 0..cold.len() {
        let archive = cold
            .value(index, "archive_id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        let memory = cold
            .value(index, "memory_id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        let row_permit = permit.for_source_row(
            tx,
            cold.value(index, "project")
                .and_then(Value::as_str)
                .map(str::to_owned),
            cold.value(index, "compartment_id").and_then(Value::as_i64),
        )?;
        tx.execute(
            "DELETE FROM memories_cold WHERE archive_id=? AND agent_id=?",
            Params::Positional(&[archive.into(), agent.into()]),
        )?;
        purge_orphaned_memory(tx, &row_permit, memory)?;
        changed += 1;
    }
    let artifact_filter = if permit.agent_erasure() {
        EXTERNAL_SOURCE_FILE_PROJECTION
    } else {
        "1"
    };
    let artifacts = tx.query(
        &format!(
            "SELECT source_path,project,compartment_id FROM memory_artifacts
        WHERE agent_id=?1 AND source_id=?2 AND {artifact_filter} ORDER BY source_path LIMIT ?3"
        ),
        Params::Positional(&params),
    )?;
    for index in 0..artifacts.len() {
        let path = artifacts
            .value(index, "source_path")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        let row_permit = permit.for_source_row(
            tx,
            artifacts
                .value(index, "project")
                .and_then(Value::as_str)
                .map(str::to_owned),
            artifacts
                .value(index, "compartment_id")
                .and_then(Value::as_i64),
        )?;
        if !row_permit.agent_erasure() {
            purge_dependents(tx, &row_permit, "artifact", path, 0)?;
        }
        tx.execute(
            "DELETE FROM memory_artifacts WHERE agent_id=? AND source_path=?",
            Params::Positional(&[agent.into(), path.into()]),
        )?;
        changed += 1;
    }
    let (vectors, vectors_complete) = purge_vectors(
        tx,
        "source_chunk",
        agent,
        source,
        None,
        Some((permit, limit)),
    )?;
    changed += vectors;
    let mut registry_complete = true;
    for sql in [
        "DELETE FROM import_content_registry WHERE rowid IN (SELECT rowid FROM import_content_registry WHERE agent_id=?1 AND source_id=?2 LIMIT ?3)",
        "DELETE FROM document_import_jobs WHERE rowid IN (SELECT rowid FROM document_import_jobs WHERE agent_id=?1 AND source_id=?2 LIMIT ?3)",
    ] {
        let removed = tx.execute(sql, Params::Positional(&params))?.changes;
        registry_complete &= removed < limit as u64;
        changed += u32::try_from(removed).map_err(|_| Error::AuthorityChanged)?;
    }
    crate::isolation_shards::synchronize_fts_writes_in_tx(tx)?;
    Ok(DomainProgress {
        changed,
        cursor: None,
        complete: registry_complete
            && vectors_complete
            && cold.len() < limit as usize
            && artifacts.len() < limit as usize,
    })
}

pub(crate) fn project_grant(actor: &crate::isolation_authorization::Authority) -> Result<Value> {
    let Some(projects) = actor.allowed_projects() else {
        return Ok(Value::Null);
    };
    let projectless = (!actor.project_required()).then_some(None);
    let granted: Vec<Option<&str>> = projects
        .iter()
        .map(|project| Some(project.as_str()))
        .chain(projectless)
        .collect();
    serde_json::to_string(&granted)
        .map(Value::from)
        .map_err(|error| Error::Invalid(error.to_string()))
}

pub(crate) fn project_grant_sql(column: &str, grant: usize) -> String {
    format!(
        "(?{grant} IS NULL OR {column} IN (SELECT value FROM json_each(?{grant}))
          OR ({column} IS NULL AND EXISTS(SELECT 1 FROM json_each(?{grant}) WHERE type='null')))"
    )
}

fn authorize_transcript_derivatives(
    tx: &mut Tx<'_>,
    permit: &Permit,
    session: &str,
    hard: bool,
) -> Result<()> {
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    if actor.allowed_projects().is_none() && actor.audience_user().is_none() {
        return Ok(());
    }
    let derivatives = tx.query(
        "WITH evidence(kind,id) AS (VALUES('transcript',?2),('transcript','session:'||?2)
            UNION ALL SELECT 'summary',id FROM session_summaries WHERE agent_id=?1 AND session_key IN (?2,'session:'||?2)
        ), derived(id) AS (
            SELECT m.id FROM evidence e CROSS JOIN memories m INDEXED BY idx_memories_session_delete_source ON m.agent_id=?1 AND m.source_id=e.id WHERE e.kind='transcript'
              AND (m.type='session_summary' OR m.source_type IN ('transcript','session','session_summary','checkpoint'))
            UNION SELECT d.derived_memory_id FROM evidence e CROSS JOIN derived_memory_sources d ON d.agent_id=?1 AND d.source_kind=e.kind AND d.source_id=e.id
            UNION SELECT c.derived_id FROM evidence e CROSS JOIN evidence_citations c INDEXED BY idx_evidence_citations_reverse ON c.agent_id=?1 AND c.evidence_kind=e.kind AND c.evidence_id=e.id AND c.derived_kind='memory'
        )
        SELECT m.project,m.compartment_id FROM derived CROSS JOIN memories m ON m.id=derived.id AND m.agent_id=?1 WHERE ?3 OR m.is_deleted=0
        UNION SELECT project,compartment_id FROM session_summaries WHERE agent_id=?1 AND session_key IN (?2,'session:'||?2)
        UNION SELECT project,compartment_id FROM transcript_capture_jobs WHERE agent_id=?1 AND session_key IN (?2,'session:'||?2)
        UNION SELECT project,compartment_id FROM memories_cold WHERE agent_id=?1
          AND (source_id IN (SELECT id FROM evidence) OR cold_source_id IN (SELECT id FROM evidence))",
        Params::Positional(&[
            permit.scope()?.agent_id.as_str().into(),
            session.into(),
            i64::from(hard).into(),
        ]),
    )?;
    for i in 0..derivatives.len() {
        let project = derivatives
            .value(i, "project")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if project.is_none() && actor.project_required() {
            return Err(Error::Isolation(IsolationErrorCode::ProjectNotPermitted));
        }
        permit.for_transcript_memory(
            tx,
            project,
            derivatives
                .value(i, "compartment_id")
                .and_then(Value::as_i64),
        )?;
    }
    Ok(())
}

pub(crate) fn transcript_resume_filter(
    permit: &Permit,
    alias: &str,
    session_column: Option<&str>,
    args: &mut Vec<Value>,
) -> Result<String> {
    let Some(reader) = permit.reader() else {
        return Ok(String::new());
    };
    let columns = if let Some(session) = session_column {
        crate::read_scope::ScopeColumns {
            visibility: Some(None),
            memory: Some(None),
            session: Some((!session.is_empty()).then_some(session)),
            source: Some(None),
            ..Default::default()
        }
    } else {
        Default::default()
    };
    let predicate = crate::read_scope::read_scope_sql(alias, reader, &columns)?;
    let mut index = args.len();
    let mut sql = String::new();
    for part in predicate.sql.split_inclusive('?') {
        sql.push_str(part);
        if part.ends_with('?') {
            index += 1;
            sql.push_str(&index.to_string());
        }
    }
    args.extend(predicate.params);
    Ok(sql)
}

fn cleanup_transcript_projections(
    tx: &mut Tx<'_>,
    permit: &Permit,
    session: &str,
    limit: u32,
) -> Result<(u32, u32)> {
    let scope = permit.scope()?;
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    let args = vec![
        scope.agent_id.as_str().into(),
        session.into(),
        project_grant(actor)?,
        i64::from(limit).into(),
        scope.compartment_id.into(),
        i64::from(actor.audience_user().is_none()).into(),
        actor.audience_user().flatten().into(),
    ];
    let audience = "AND (?6 OR NOT EXISTS(SELECT 1 FROM compartment_members m WHERE m.compartment_id=t.compartment_id
                 AND NOT EXISTS(SELECT 1 FROM classification_audience a WHERE a.classification_id=m.classification_id
                    AND ((a.principal_kind='user' AND a.principal_id=?7) OR (a.principal_kind='group'
                    AND a.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?7))))))";
    let partition = format!(
        "t.agent_id=?1 AND {} AND (?5 IS NULL OR t.compartment_id IS ?5)",
        project_grant_sql("t.project", 3)
    );
    let mut cold_args = args.clone();
    let cold_filter = transcript_resume_filter(permit, "t", Some(""), &mut cold_args)?;
    let cold = tx.query(&format!("SELECT t.archive_id,t.memory_id,t.project,t.compartment_id FROM memories_cold t
        WHERE {partition} AND (t.source_id IN (?2,'session:'||?2) OR t.cold_source_id IN (?2,'session:'||?2))
        {audience}{cold_filter} ORDER BY t.archive_id LIMIT ?4"),Params::Positional(&cold_args))?;
    for i in 0..cold.len() {
        let archive = cold
            .value(i, "archive_id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        let memory = cold
            .value(i, "memory_id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        let member = permit.for_transcript_memory(
            tx,
            cold.value(i, "project")
                .and_then(Value::as_str)
                .map(str::to_owned),
            cold.value(i, "compartment_id").and_then(Value::as_i64),
        )?;
        let labels = crate::isolation_admission::classifications_for_write_in_tx(
            tx,
            &crate::compartments::CompartmentWriteScope {
                agent_id: scope.agent_id.as_str(),
                memory_id: Some(memory),
                session_key: Some(session),
                parent_compartment: member.scope()?.compartment_id,
                principal_user_id: actor.audience_user(),
                ..Default::default()
            },
        )?;
        if tx.compartment_for(&labels, permit.now())? != member.scope()?.compartment_id {
            return Err(Error::AuthorityChanged);
        }
        tx.execute(
            "DELETE FROM memories_cold WHERE archive_id=? AND agent_id=?",
            Params::Positional(&[archive.into(), scope.agent_id.as_str().into()]),
        )?;
        purge_orphaned_memory(tx, &member, memory)?;
    }
    let archived = cold.len() as u32;
    if archived == limit {
        return Ok((archived, 0));
    }
    let mut args = args;
    args[3] = i64::from(limit - archived).into();
    let read = transcript_resume_filter(permit, "t", Some("session_key"), &mut args)?;
    let summaries = tx.query(
        &format!(
            "SELECT t.id,t.project,t.compartment_id FROM session_summaries t WHERE {partition}
        AND t.session_key IN (?2,'session:'||?2) {audience}{read} ORDER BY t.id LIMIT ?4"
        ),
        Params::Positional(&args),
    )?;
    for i in 0..summaries.len() {
        let id = summaries
            .value(i, "id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        let member = permit.for_transcript_memory(
            tx,
            summaries
                .value(i, "project")
                .and_then(Value::as_str)
                .map(str::to_owned),
            summaries.value(i, "compartment_id").and_then(Value::as_i64),
        )?;
        purge_summary_in_tx(
            tx,
            &member,
            &SummaryDeletion {
                summary_id: id.into(),
            },
        )?;
    }
    Ok((archived, summaries.len() as u32))
}

const COMPACTION_SQL: &str = "EXISTS(
    SELECT 1 FROM evidence_citations c JOIN lost s ON s.kind='summary' AND s.id=c.evidence_id
    JOIN session_summaries n ON n.agent_id=c.agent_id AND n.id=c.evidence_id
    WHERE c.agent_id=m.agent_id AND c.derived_kind='memory' AND c.derived_id=m.id AND c.evidence_kind='summary'
      AND n.source_type='compaction' AND n.harness=m.source_type AND n.source_ref=m.source_id)";

fn detach_transcript(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &TranscriptDeletion,
) -> Result<DomainProgress> {
    let scope = permit.scope()?;
    let agent = scope.agent_id.as_str();
    let session = scope
        .session_key
        .as_deref()
        .ok_or(Error::AuthorityChanged)?;
    if session != input.session_key
        || input.page.cursor.is_some()
        || !(1..=64).contains(&input.page.limit)
    {
        return Err(Error::AuthorityChanged);
    }
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    use crate::isolation_contract::IsolationPermission::{Admin, Forget};
    if let Some(hard) = input.admit_hard {
        if input.purge.is_some() && !hard {
            return Err(Error::AuthorityChanged);
        }
        if !permit.transcript_purge() && permit.reader().is_none() {
            crate::isolation_authorization::require_permission(
                actor,
                if hard { Admin } else { Forget },
            )?;
            let aliases = tx.query(
                "SELECT source_id,project,compartment_id FROM session_transcripts
                WHERE agent_id=?1 AND session_key IN (?2,'session:'||?2)",
                Params::Positional(&[agent.into(), session.into()]),
            )?;
            for i in 0..aliases.len() {
                permit.for_transcript_memory(
                    tx,
                    aliases
                        .value(i, "project")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    aliases.value(i, "compartment_id").and_then(Value::as_i64),
                )?;
                crate::isolation_admission::classifications_for_write_in_tx(
                    tx,
                    &crate::compartments::CompartmentWriteScope {
                        agent_id: agent,
                        session_key: Some(session),
                        source_id: aliases.value(i, "source_id").and_then(Value::as_str),
                        parent_compartment: aliases
                            .value(i, "compartment_id")
                            .and_then(Value::as_i64),
                        principal_user_id: actor.audience_user(),
                        ..Default::default()
                    },
                )?;
            }
            authorize_transcript_derivatives(tx, permit, session, hard)?;
        }
        return Ok(DomainProgress {
            changed: 0,
            cursor: None,
            complete: true,
        });
    }
    let changed_by = input
        .changed_by
        .as_deref()
        .filter(|s| !s.trim().is_empty() && s.len() <= 4096)
        .ok_or_else(|| Error::Invalid("Transcript deletion audit actor is required".into()))?;
    let generation = i64::try_from(input.generation).map_err(|_| Error::AuthorityChanged)?;
    let scope_args = [
        agent.into(),
        session.into(),
        generation.into(),
        scope.project.as_deref().into(),
        if input.cleanup == Some(true) {
            "cleanup"
        } else {
            "memories"
        }
        .into(),
    ];
    let receipt = tx.query("SELECT watermark,hard,counts FROM session_transcript_deletions WHERE agent_id=?1 AND session_key=?2
        AND generation=?3 AND receipt_generation=?3 AND project IS ?4 AND blocked=1 AND phase=?5",Params::Positional(&scope_args))?;
    let watermark = receipt
        .first("watermark")
        .and_then(Value::as_str)
        .ok_or(Error::AuthorityChanged)?;
    let hard = receipt.first("hard").and_then(Value::as_i64) == Some(1);
    if input.purge.is_some() && !hard {
        return Err(Error::AuthorityChanged);
    }
    if !permit.transcript_purge() {
        crate::isolation_authorization::require_permission(
            actor,
            if hard { Admin } else { Forget },
        )?;
    }
    let stored: serde_json::Map<String, serde_json::Value> = serde_json::from_str(
        receipt
            .first("counts")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?,
    )
    .map_err(|err| Error::Invalid(err.to_string()))?;
    let mut counts: std::collections::BTreeMap<String, u64> = stored
        .iter()
        .filter_map(|(key, value)| Some((key.clone(), value.as_u64()?)))
        .collect();
    let owns_private = !matches!(
        input.purge,
        Some(TranscriptPurgeAuthority::UserOffboard { .. })
    );
    if input.cleanup == Some(true) {
        let (archived, summaries) =
            cleanup_transcript_projections(tx, permit, session, input.page.limit)?;
        if archived != 0 {
            *counts.entry("coldMemories".into()).or_default() += u64::from(archived);
        }
        if summaries != 0 {
            *counts.entry("summaries".into()).or_default() += u64::from(summaries);
        }
        let counts =
            serde_json::to_string(&counts).map_err(|err| Error::Invalid(err.to_string()))?;
        tx.execute("UPDATE session_transcript_deletions SET counts=json_patch(counts,?4) WHERE agent_id=?1 AND session_key=?2 AND generation=?3 AND phase='cleanup'",
            Params::Positional(&[agent.into(),session.into(),generation.into(),counts.into()]))?;
        crate::isolation_shards::synchronize_fts_writes_in_tx(tx)?;
        let changed = archived + summaries;
        return Ok(DomainProgress {
            changed,
            cursor: None,
            complete: changed < input.page.limit,
        });
    }
    let limit = i64::from(input.page.limit);
    let user = actor.audience_user().flatten();
    let labels = if actor.audience_user().is_some() {
        crate::read_scope::in_flight_classification_labels_sql(
            "m",
            &crate::read_scope::ClassificationColumns::default(),
            None,
        )?
    } else {
        "'[]'".into()
    };
    let mut args = vec![
        scope_args[0].clone(),
        scope_args[1].clone(),
        scope_args[2].clone(),
        project_grant(actor)?,
        i64::from(hard).into(),
        scope.compartment_id.into(),
        i64::from(owns_private).into(),
        user.into(),
        i64::from(actor.audience_user().is_none()).into(),
    ];
    let project = project_grant_sql("m.project", 4);
    let read = transcript_resume_filter(permit, "m", None, &mut args)?;
    let mut changed = 0;
    for _ in 0..limit {
        let candidate = tx.query(&format!("WITH lost AS (SELECT kind,id FROM session_transcript_deleted_sources WHERE agent_id=?1 AND session_key=?2 AND generation=?3 AND outcome='deleted'),
            links AS (
                SELECT m.derived_memory_id AS id FROM lost l CROSS JOIN derived_memory_sources m ON (l.kind,l.id)=(m.source_kind,m.source_id) WHERE m.agent_id=?1
                UNION SELECT c.derived_id FROM lost l CROSS JOIN evidence_citations c INDEXED BY idx_evidence_citations_reverse ON (l.kind,l.id)=(c.evidence_kind,c.evidence_id) WHERE c.agent_id=?1 AND c.derived_kind='memory'
                UNION SELECT a.aggregate_memory_id FROM lost l CROSS JOIN aggregate_evidence_sources a ON (l.kind,l.id)=(a.source_kind,a.source_id) WHERE a.agent_id=?1
                UNION SELECT a.aggregate_memory_id FROM aggregate_memory_sources a JOIN lost l ON l.kind='memory' AND l.id=a.source_memory_id WHERE a.agent_id=?1
            ), candidates AS (
                SELECT id FROM links
                UNION SELECT id FROM memories INDEXED BY idx_memories_session_delete_source WHERE agent_id=?1 AND source_id IN (?2,'session:'||?2)
                UNION SELECT id FROM lost WHERE ?5 AND kind='memory'
            ), eligible AS (
                SELECT m.id,m.version,m.project,m.compartment_id,m.pinned,previous.outcome AS previous,
                    EXISTS (SELECT 1 FROM lost WHERE id=m.source_id AND kind=CASE
                        WHEN m.source_type IN ('session','session_summary','checkpoint') OR (m.type='session_summary' AND (m.source_type IS NULL OR {COMPACTION_SQL})) THEN 'transcript'
                        ELSE m.source_type END) AS direct,
                    m.type='session_summary' AND {COMPACTION_SQL} AS compaction,
                    EXISTS (SELECT 1 FROM derived_memory_sources d WHERE d.agent_id=?1 AND d.derived_memory_id=m.id AND NOT EXISTS(SELECT 1 FROM lost WHERE (kind,id)=(d.source_kind,d.source_id)))
                     OR EXISTS (SELECT 1 FROM evidence_citations c WHERE c.agent_id=?1 AND c.derived_kind='memory' AND c.derived_id=m.id AND NOT EXISTS (SELECT 1 FROM lost WHERE (kind,id)=(c.evidence_kind,c.evidence_id)))
                     OR EXISTS (SELECT 1 FROM aggregate_evidence_sources a WHERE a.agent_id=?1 AND a.aggregate_memory_id=m.id AND NOT EXISTS (SELECT 1 FROM lost WHERE (kind,id)=(a.source_kind,a.source_id)))
                     OR EXISTS (SELECT 1 FROM aggregate_memory_sources a WHERE a.agent_id=?1 AND a.aggregate_memory_id=m.id AND NOT EXISTS (SELECT 1 FROM lost WHERE kind='memory' AND id=a.source_memory_id)) AS independent
                FROM candidates CROSS JOIN memories m ON m.id=candidates.id
                LEFT JOIN session_transcript_deleted_sources previous ON previous.agent_id=?1 AND previous.session_key=?2 AND previous.generation=?3 AND previous.kind='memory' AND previous.id=m.id
                WHERE m.agent_id=?1 AND {project} AND (?6 IS NULL OR m.compartment_id IS ?6){read}
                AND (COALESCE(m.visibility,'global') IN ('global','project') OR ?7 OR m.author_user_id=?8)
                AND (?9 OR NOT EXISTS (SELECT 1 FROM (SELECT value AS label FROM json_each({labels}) UNION SELECT classification_id FROM compartment_members WHERE compartment_id=m.compartment_id) required
                    WHERE NOT EXISTS (SELECT 1 FROM classification_audience a WHERE a.classification_id=required.label AND ((a.principal_kind='user' AND a.principal_id=?8) OR (a.principal_kind='group' AND a.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?8))))))
                AND ((previous.outcome IS NULL AND m.source_id IN (?2,'session:'||?2) AND (m.type='session_summary' OR m.source_type IN ('transcript','session','session_summary','checkpoint')))
                    OR (COALESCE(previous.outcome,'') NOT IN ('deleted','pinned') AND EXISTS(SELECT 1 FROM links WHERE id=m.id))
                    OR (?5 AND previous.outcome='deleted'))
            )
            SELECT eligible.*, independent OR (NOT direct AND (SELECT source_id FROM memories WHERE id=eligible.id) IS NOT NULL) AS mixed
            FROM eligible ORDER BY id LIMIT 1"),Params::Positional(&args))?;
        if candidate.is_empty() {
            break;
        }
        let id = candidate
            .first("id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        let version = candidate
            .first("version")
            .and_then(Value::as_i64)
            .and_then(|n| u64::try_from(n).ok())
            .ok_or(Error::AuthorityChanged)?;
        let member = permit
            .for_transcript_memory(
                tx,
                candidate
                    .first("project")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                candidate.first("compartment_id").and_then(Value::as_i64),
            )?
            .with_mutation_time(watermark)?;
        scoped_memory(tx, &member, id, false)?;
        let flag = |name| candidate.first(name).and_then(Value::as_i64) == Some(1);
        let previous = candidate.first("previous").and_then(Value::as_str);
        let classified = if flag("pinned") {
            "pinned"
        } else if previous != Some("deleted") && flag("mixed") {
            "mixed"
        } else {
            "deleted"
        };
        let links = [agent.into(), session.into(), generation.into(), id.into()];
        if classified == "deleted" {
            let removed = purge_memory_vectors(tx, agent, member.scope()?.compartment_id, id)?;
            *counts.entry("embeddings".into()).or_default() += u64::from(removed);
            if hard || flag("compaction") {
                erase_memory_at_depth(
                    tx,
                    &member,
                    &MemoryVersion {
                        id: id.into(),
                        version,
                    },
                    false,
                    0,
                )?;
            } else {
                let result = crate::memory_write::forget(
                    tx,
                    &member,
                    &ForgetMemoryPayload {
                        memory: MemoryCondition {
                            id: id.into(),
                            version: Some(version),
                        },
                        changed_by: changed_by.into(),
                        reason: "session transcript deleted".into(),
                        force: Some(false),
                        preserve_pinned_derived: Some(true),
                    },
                )?;
                if result.status != "deleted" && result.status != "already_deleted" {
                    return Err(Error::AuthorityChanged);
                }
                tx.execute("UPDATE entity_attributes SET status='archived',archived_at=?1,archive_reason='session transcript deleted' WHERE memory_id=?2 AND agent_id=?3",Params::Positional(&[watermark.into(),id.into(),agent.into()]))?;
            }
            if previous != Some("deleted") {
                *counts.entry("memories".into()).or_default() += 1;
            }
            if previous == Some("mixed") {
                let retained = counts.entry("retainedMixed".into()).or_default();
                *retained = retained.saturating_sub(1);
            }
        } else {
            tx.execute("UPDATE memories SET source_id=CASE WHEN ?4 THEN NULL ELSE source_id END,
                source_type=CASE WHEN ?4 THEN NULL ELSE source_type END,
                stale_at=CASE WHEN ?5='mixed' THEN COALESCE(stale_at,?3) ELSE stale_at END WHERE agent_id=?1 AND id=?2",Params::Positional(&[agent.into(),id.into(),watermark.into(),i64::from(flag("direct")).into(),classified.into()]))?;
            if classified == "mixed" {
                tx.execute("INSERT INTO dreaming_attention(id,agent_id,kind,subject_ref,details_json,priority,compartment_id)
                    VALUES(lower(hex(randomblob(16))),?1,'evidence_requeue','memory:'||?2,json_object('reason','source_removed','sourceRef','transcript:'||?3),60,?4)
                    ON CONFLICT(agent_id,kind,subject_ref,COALESCE(compartment_id,0)) DO UPDATE SET
                    details_json=excluded.details_json,priority=max(dreaming_attention.priority,excluded.priority),
                    generation=dreaming_attention.generation+1,resolved_at=NULL,resolved_by_pass_id=NULL",
                Params::Positional(&[agent.into(),id.into(),session.into(),member.scope()?.compartment_id.into()]))?;
            }
            if previous != Some(classified) {
                *counts
                    .entry(
                        if classified == "mixed" {
                            "retainedMixed"
                        } else {
                            "retainedPinned"
                        }
                        .into(),
                    )
                    .or_default() += 1;
            }
        }
        for (table, key, kind, source, memory_only) in [
            (
                "derived_memory_sources",
                "derived_memory_id",
                "source_kind",
                "source_id",
                false,
            ),
            (
                "evidence_citations",
                "derived_id",
                "evidence_kind",
                "evidence_id",
                false,
            ),
            (
                "aggregate_evidence_sources",
                "aggregate_memory_id",
                "source_kind",
                "source_id",
                false,
            ),
            (
                "aggregate_memory_sources",
                "aggregate_memory_id",
                "'memory'",
                "source_memory_id",
                true,
            ),
        ] {
            let kind_guard = if table == "evidence_citations" {
                " AND derived_kind='memory'"
            } else {
                ""
            };
            let memory_guard = if memory_only {
                " AND kind='memory'"
            } else {
                ""
            };
            let erased = tx.query(&format!("DELETE FROM {table} WHERE agent_id=?1 AND {key}=?4{kind_guard} AND ({kind},{source}) IN
                (SELECT kind,id FROM session_transcript_deleted_sources WHERE agent_id=?1 AND session_key=?2 AND generation=?3 AND outcome='deleted'{memory_guard}) RETURNING {source}"),Params::Positional(&links))?;
            if table == "derived_memory_sources" {
                *counts.entry("sourceEdges".into()).or_default() += erased.len() as u64;
            }
        }
        tx.execute("INSERT INTO session_transcript_deleted_sources (agent_id,session_key,generation,kind,id,outcome)
            VALUES (?1,?2,?3,'memory',?4,?5) ON CONFLICT(agent_id,session_key,generation,kind,id) DO UPDATE SET outcome=excluded.outcome",Params::Positional(&[links[0].clone(),links[1].clone(),links[2].clone(),links[3].clone(),classified.into()]))?;
        changed += 1;
    }
    let complete = i64::from(changed) < limit;
    let counts = serde_json::to_string(&counts).map_err(|err| Error::Invalid(err.to_string()))?;
    tx.execute("UPDATE session_transcript_deletions SET counts=json_patch(counts,?4),phase=CASE WHEN ?5 THEN 'cleanup' ELSE phase END
        WHERE agent_id=?1 AND session_key=?2 AND generation=?3 AND phase='memories'",Params::Positional(&[agent.into(),session.into(),generation.into(),counts.into(),i64::from(complete).into()]))?;
    crate::isolation_shards::synchronize_fts_writes_in_tx(tx)?;
    Ok(DomainProgress {
        changed,
        cursor: None,
        complete,
    })
}

fn temporal_stamp(value: &str) -> Result<String> {
    crate::memory_write::timestamp(value)
}

struct TemporalWrite<'a> {
    facet: &'a str,
    start: &'a str,
    end: Option<&'a str>,
    provenance: &'a str,
    metadata: Option<&'a str>,
}

fn upsert_temporal(
    tx: &mut Tx<'_>,
    permit: &Permit,
    id: &str,
    compartment: Option<i64>,
    edge: TemporalWrite<'_>,
) -> Result<u32> {
    let TemporalWrite {
        facet,
        start,
        end: stop,
        provenance,
        metadata,
    } = edge;
    let agent = permit.scope()?.agent_id.as_str();
    static TEMPORAL_ID_SANITIZER: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| {
            regex::Regex::new("[^a-zA-Z0-9:._-]+").expect("valid temporal ID regex")
        });
    let key = format!("temporal:{agent}:memory:{id}:{facet}:{start}");
    let key = TEMPORAL_ID_SANITIZER.replace_all(&key, "-");
    let rows = tx.query("INSERT INTO temporal_edges(id,agent_id,subject_type,subject_id,facet,start_at,end_at,confidence,provenance_json,metadata_json,created_at,updated_at,compartment_id)
            VALUES(?,?,'memory',?,?,?,?,1,json_object('source',?),?,?,?,?) ON CONFLICT(id) DO UPDATE SET
            end_at=excluded.end_at,confidence=1,provenance_json=excluded.provenance_json,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at,compartment_id=excluded.compartment_id WHERE temporal_edges.agent_id=excluded.agent_id AND temporal_edges.subject_id=excluded.subject_id RETURNING id",
            Params::Positional(&[key.as_ref().into(),agent.into(),id.into(),facet.into(),start.into(),stop.map_or(Value::Null, Value::from),provenance.into(), metadata.into(), permit.now().into(),permit.now().into(),compartment.map_or(Value::Null, Value::from)]))?;
    if rows.is_empty() {
        return Err(Error::Conflict("Temporal edge identity collision".into()));
    }
    Ok(rows.len() as u32)
}

pub(crate) fn store_temporal(
    tx: &mut Tx<'_>,
    permit: &Permit,
    id: &str,
    compartment: Option<i64>,
    time: &MemoryTime,
) -> Result<ChangedRows> {
    let mut changed = 0;
    let end = time
        .valid_until
        .as_deref()
        .map(temporal_stamp)
        .transpose()?;
    for (facet, start, provenance) in [
        (
            "source",
            &time.source_created_at,
            "remember.sourceCreatedAt",
        ),
        ("observed", &time.observed_at, "remember.observedAt"),
        ("occurred", &time.occurred_at, "remember.occurredAt"),
        ("valid", &time.valid_from, "remember.validRange"),
    ] {
        let Some(start) = start.as_deref().map(temporal_stamp).transpose()? else {
            continue;
        };
        let stop = if facet == "valid" {
            end.as_deref()
        } else {
            Some(start.as_str())
        };
        if facet == "valid" && stop.is_some_and(|stop| stop <= start.as_str()) {
            return Err(Error::Invalid("validUntil must be after validFrom".into()));
        }
        changed += upsert_temporal(
            tx,
            permit,
            id,
            compartment,
            TemporalWrite {
                facet,
                start: &start,
                end: stop,
                provenance,
                metadata: None,
            },
        )?;
    }
    Ok(ChangedRows { changed })
}

fn write_temporal(tx: &mut Tx<'_>, permit: &Permit, input: &TemporalMemory) -> Result<ChangedRows> {
    scoped_memory(tx, permit, &input.memory_id, true)?;
    let compartment = permit.scope()?.compartment_id;
    let Some(edges) = &input.claim_edges else {
        return store_temporal(tx, permit, &input.memory_id, compartment, &input.time);
    };
    if edges.len() > 2
        || input.time.source_created_at.is_some()
        || input.time.observed_at.is_some()
        || input.time.occurred_at.is_some()
        || input.time.valid_from.is_some()
        || input.time.valid_until.is_some()
    {
        return Err(Error::Invalid("Invalid claim temporal edge set".into()));
    }
    let mut changed = 0;
    let mut facets = std::collections::BTreeSet::new();
    for edge in edges {
        let (facet, provenance) = match edge.facet {
            ClaimTemporalFacet::Occurred => ("occurred", "dreaming.claim.occurred"),
            ClaimTemporalFacet::Valid => ("valid", "dreaming.claim.valid"),
        };
        let start = temporal_stamp(&edge.start_at)?;
        let end = edge.end_at.as_deref().map(temporal_stamp).transpose()?;
        let metadata =
            serde_json::to_string(&edge.metadata).map_err(|e| Error::Invalid(e.to_string()))?;
        if !facets.insert(facet)
            || edge.metadata.attribute_id != input.memory_id
            || Some(edge.metadata.proposal_id.as_str()) != input.proposal_id.as_deref()
            || metadata.len() > 16_384
            || end
                .as_ref()
                .is_some_and(|end| end < &start || (facet == "valid" && end == &start))
        {
            return Err(Error::Invalid("Invalid claim temporal edge".into()));
        }
        changed += upsert_temporal(
            tx,
            permit,
            &input.memory_id,
            compartment,
            TemporalWrite {
                facet,
                start: &start,
                end: end.as_deref(),
                provenance,
                metadata: Some(&metadata),
            },
        )?;
    }
    Ok(ChangedRows { changed })
}

parent_kernels! {
    "memory.purgeAuthoredPage", purge_authored_page_in_tx, PurgeAuthoredMemoryPagePayload, AuthoredPurgeProgress, "memory.purgeAuthoredPage", authored_purge::mixed;
    "memory.commitCompaction", commit_memory_compaction_in_tx, CommitMemoryCompactionPayload, bool, "memory.commitCompaction", commit_compaction;
    "lineage.link", link_premises_in_tx, EvidenceLink, ChangedRows, "link_premises", link_premises;
    "lineage.invalidateProposal", invalidate_proposal_in_tx, ProposalInvalidation, ChangedRows, "lineage.invalidateProposal", invalidate_proposal;
    "lineage.invalidateImportedSource", invalidate_imported_source_in_tx, ImportedSourceInvalidation, ChangedRows, "lineage.invalidateImportedSource", invalidate_imported_source;
    "lineage.temporal", write_temporal_in_tx, TemporalMemory, ChangedRows, "write_temporal", write_temporal;
    "lineage.deleteSource", delete_source_lineage_in_tx, SourceDeletion, DomainProgress, "delete_source_lineage", delete_source_lineage;
    "lineage.detachTranscript", detach_transcript_in_tx, TranscriptDeletion, DomainProgress, "detach_transcript", detach_transcript;
    "memory.purge", purge_memory_in_tx, MemoryVersion, ChangedRows, "purge_memory", erase_memory;
    "memory.purgeCold", purge_cold_memory_in_tx, MemoryVersion, ChangedRows, "purge_cold_memory", erase_cold;
    "lineage.purgeSummary", purge_summary_in_tx, SummaryDeletion, ChangedRows, "purge_summary", purge_summary;
}

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
    domain_registration!(
        Write,
        DomainWriteOperation,
        InvalidateMemoryLineage,
        ChangedRows,
        "memory_lineage",
        authorize_invalidation,
        invalidate_lineage
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RecordSessionCandidates,
        ChangedRows,
        "memory_lineage",
        session_telemetry::authorize_candidates,
        session_telemetry::record_candidates
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        TrackSessionFts,
        ChangedRows,
        "memory_lineage",
        session_telemetry::authorize_fts,
        session_telemetry::track_fts
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RecordSessionFeedback,
        ChangedRows,
        "memory_lineage",
        session_telemetry::authorize_feedback,
        session_telemetry::record_feedback
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        SaveAggregateMemory,
        AggregateSaveResult,
        "memory_lineage",
        aggregate::authorize,
        aggregate::save
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        CommitMemoryCompaction,
        bool,
        "session_compaction_summary",
        authorize_compaction_replay,
        commit_compaction
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        PurgeAuthoredMemoryPage,
        AuthoredPurgeProgress,
        "organization_memory_purge",
        authored_purge::authorize,
        authored_purge::standalone
    ),
];
