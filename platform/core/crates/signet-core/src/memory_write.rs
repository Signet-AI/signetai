use crate::Result;
use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_parent::parent_kernels;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Params, Value};

const MAX_MEMORY_BATCH: usize = 256;

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= 4096
}

fn validate_ids<'a>(ids: impl ExactSizeIterator<Item = &'a str>) -> Result<()> {
    if ids.len() > MAX_MEMORY_BATCH || !ids.into_iter().all(valid_id) {
        return Err(Error::Invalid("Invalid memory batch".into()));
    }
    Ok(())
}

fn json_param(value: &impl serde::Serialize) -> Result<Value> {
    serde_json::to_string(value)
        .map(Value::Text)
        .map_err(|err| Error::Invalid(err.to_string()))
}

fn authorize_record_access(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RecordMemoryAccessPayload,
) -> Result<()> {
    permit.scope()?;
    validate_ids(input.memory_ids.iter().map(String::as_str))
}

fn record_access(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RecordMemoryAccessPayload,
) -> Result<ChangedRows> {
    let scope = permit.scope()?;
    let rows = tx.execute(
        "UPDATE memories SET access_count=COALESCE(access_count,0)+1,last_accessed=datetime(?5)
         WHERE agent_id=?1 AND project IS ?2 AND compartment_id IS ?3
           AND (?4 IS NULL OR source_id IN (?4,'session:'||?4)) AND is_deleted=0
           AND id IN (SELECT value FROM json_each(?6))",
        Params::Positional(&[
            scope.agent_id.as_str().into(),
            scope.project.as_deref().map_or(Value::Null, Value::from),
            scope.compartment_id.map_or(Value::Null, Value::from),
            scope
                .session_key
                .as_deref()
                .map_or(Value::Null, Value::from),
            permit.now().into(),
            json_param(&input.memory_ids)?,
        ]),
    )?;
    Ok(ChangedRows {
        changed: rows.changes as u32,
    })
}

fn authorize_set_embedding_model(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SetMemoryEmbeddingModelPayload,
) -> Result<()> {
    permit.scope()?;
    validate_ids(input.memories.iter().map(|row| row.id.as_str()))?;
    if input.model.as_deref().is_some_and(|model| !valid_id(model))
        || input
            .memories
            .iter()
            .any(|row| row.version == 0 || i64::try_from(row.version).is_err())
    {
        return Err(Error::Invalid(
            "Invalid embedding model or memory version".into(),
        ));
    }
    Ok(())
}

fn set_embedding_model(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SetMemoryEmbeddingModelPayload,
) -> Result<ChangedRows> {
    let scope = permit.scope()?;
    let rows = tx.execute(
        "UPDATE memories SET embedding_model=?5
         WHERE agent_id=?1 AND project IS ?2 AND compartment_id IS ?3
           AND (?4 IS NULL OR source_id IN (?4,'session:'||?4)) AND is_deleted=0
           AND (id,version) IN (SELECT json_extract(value,'$.id'),json_extract(value,'$.version') FROM json_each(?6))",
        Params::Positional(&[
            scope.agent_id.as_str().into(),
            scope.project.as_deref().map_or(Value::Null, Value::from),
            scope.compartment_id.map_or(Value::Null, Value::from),
            scope.session_key.as_deref().map_or(Value::Null, Value::from),
            input.model.as_deref().map_or(Value::Null, Value::from),
            json_param(&input.memories)?,
        ]),
    )?;
    Ok(ChangedRows {
        changed: rows.changes as u32,
    })
}

fn authorize_apply_embedding(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ApplyMemoryEmbeddingPayload,
) -> Result<()> {
    permit.scope()?;
    validate_ids(input.items.iter().map(|item| item.memory.id.as_str()))?;
    let mut destinations = std::collections::BTreeSet::new();
    let mut dimensions = 0;
    for item in &input.items {
        dimensions += item.vector.len();
        if !matches!(item.store_id.as_str(), "embeddings" | "embeddings_staging")
            || !valid_id(&item.model)
            || !valid_id(&item.profile_id)
            || !valid_id(&item.content_hash)
            || item.memory.version == 0
            || i64::try_from(item.memory.version).is_err()
            || item.vector.is_empty()
            || item.vector.len() > 4096
            || item
                .dimensions
                .is_some_and(|n| n as usize != item.vector.len())
            || item.vector.iter().any(|component| !component.is_finite())
            || !destinations.insert((&item.memory.id, &item.store_id))
        {
            return Err(Error::Invalid("Invalid embedding settlement".into()));
        }
    }
    if dimensions > 65_536 {
        return Err(Error::Invalid(
            "Embedding settlement exceeds vector budget".into(),
        ));
    }
    Ok(())
}

fn apply_embedding(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ApplyMemoryEmbeddingPayload,
) -> Result<MemoryEmbeddingResult> {
    use crate::compartments::EmbeddingProjection;
    use crate::maintenance_contract::{MaintenanceProjection, MaintenanceVectorStore};
    let scope = permit.scope()?;
    let mut result = MemoryEmbeddingResult {
        written: 0,
        selected: input.items.len() as u64,
        cross_agent_hash_conflicts: 0,
    };
    let state = tx.query(
        "SELECT active_profile_json,staging_profile_json,state FROM embedding_index_state WHERE id=1",
        Params::None,
    )?;
    if state.is_empty() {
        return Ok(result);
    }
    let text = |key| state.first(key).and_then(Value::as_str);
    let index = crate::isolation_index_profile::parse_active_index(Some(
        &crate::isolation_index_profile::StoredIndexState {
            active_profile_json: text("active_profile_json"),
            staging_profile_json: text("staging_profile_json"),
            state: text("state"),
        },
    ))?;
    if !matches!(index.store, MaintenanceVectorStore::Embeddings) {
        return Ok(result);
    }
    let parse = |column| -> Option<serde_json::Value> { serde_json::from_str(text(column)?).ok() };
    let active = parse("active_profile_json");
    let staged = (text("state") == Some("building"))
        .then(|| parse("staging_profile_json"))
        .flatten();
    let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
    for item in &input.items {
        let (store_kind, profile) = if item.store_id == "embeddings" {
            (MaintenanceVectorStore::Embeddings, active.as_ref())
        } else {
            (MaintenanceVectorStore::EmbeddingsStaging, staged.as_ref())
        };
        let Some(profile) = profile else { continue };
        let same_fingerprint = profile
            .get("fingerprint")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|fingerprint| {
                serde_json::from_str::<serde_json::Value>(fingerprint)
                    .ok()
                    .is_some_and(|current| {
                        serde_json::from_str::<serde_json::Value>(&item.profile_id)
                            .is_ok_and(|witness| current == witness)
                    })
            });
        if !same_fingerprint
            || profile.get("model").and_then(serde_json::Value::as_str) != Some(item.model.as_str())
            || profile
                .get("dimensions")
                .and_then(serde_json::Value::as_u64)
                != Some(item.vector.len() as u64)
        {
            continue;
        }
        let store = item.store_id.as_str();
        let base = match index.bound_projection(&store_kind) {
            MaintenanceProjection::Embeddings => "vec_embeddings",
            MaintenanceProjection::EmbeddingsStaging => "vec_embeddings_staging",
        };
        let blob: Vec<u8> = item
            .vector
            .iter()
            .flat_map(|value| value.to_le_bytes())
            .collect();
        let row = tx.query(
            &format!("INSERT INTO {store}(id,source_type,source_id,content_hash,vector,dimensions,chunk_text,created_at,agent_id,compartment_id)
              SELECT COALESCE((SELECT e.id FROM {store} e WHERE e.source_type='memory' AND e.source_id=m.id
                     AND e.content_hash=CASE WHEN m.scope IS NULL OR m.scope='' THEN m.content_hash ELSE m.content_hash||':'||m.scope END
                     AND e.agent_id=m.agent_id AND e.compartment_id IS m.compartment_id ORDER BY e.id LIMIT 1),lower(hex(randomblob(16)))),
                   'memory',m.id,CASE WHEN m.scope IS NULL OR m.scope='' THEN m.content_hash ELSE m.content_hash||':'||m.scope END,
                   ?9,?10,m.content,?11,m.agent_id,m.compartment_id
              FROM memories m WHERE m.id=?1 AND m.version=?2 AND m.content_hash=?3 AND m.agent_id=?4 AND m.project IS ?5
                AND m.compartment_id IS ?6 AND m.is_deleted=0 AND (m.visibility='global' OR ?7 OR m.author_user_id=?12)
                AND (?8 IS NULL OR m.source_id IN (?8,'session:'||?8))
              ON CONFLICT(id) DO UPDATE SET vector=excluded.vector,dimensions=excluded.dimensions,
                chunk_text=excluded.chunk_text,created_at=excluded.created_at RETURNING id"),
            Params::Positional(&[
                item.memory.id.as_str().into(),
                Value::Integer(i64::try_from(item.memory.version).map_err(|_| Error::Invalid("Invalid memory version".into()))?),
                item.content_hash.as_str().into(), scope.agent_id.as_str().into(),
                scope.project.as_deref().map_or(Value::Null, Value::from),
                scope.compartment_id.map_or(Value::Null, Value::from),
                Value::Integer(i64::from(authority.local())),
                scope.session_key.as_deref().map_or(Value::Null, Value::from),
                Value::Blob(blob.clone()), Value::Integer(item.vector.len() as i64), permit.now().into(),
                authority.user_id().map_or(Value::Null, Value::from),
            ]),
        )?;
        let Some(id) = row.first("id").and_then(Value::as_str) else {
            continue;
        };
        tx.sync_portable_embedding(&EmbeddingProjection {
            store,
            id,
            projection: Some(base),
            vector: Some(&blob),
            skip_stale_dimensions: false,
            now: permit.now(),
            principal_user_id: authority.audience_user(),
        })?;
        if matches!(store_kind, MaintenanceVectorStore::Embeddings) {
            tx.execute(
                "UPDATE memories SET embedding_model=? WHERE id=?",
                Params::Positional(&[item.model.as_str().into(), item.memory.id.as_str().into()]),
            )?;
        }
        result.written += 1;
    }
    Ok(result)
}

fn authorize_retire_legacy_extraction(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    input: &RetireLegacyExtractionPayload,
) -> Result<()> {
    if !(1..=MAX_MEMORY_BATCH as u32).contains(&input.page.limit)
        || input
            .page
            .cursor
            .as_deref()
            .is_some_and(|cursor| !valid_id(cursor))
    {
        return Err(Error::Invalid("Invalid legacy extraction page".into()));
    }
    Ok(())
}

fn retire_legacy_extraction(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RetireLegacyExtractionPayload,
) -> Result<DomainProgress> {
    let (agent, project, compartment, session) = match permit.target() {
        DomainTarget::Workspace => (Value::Null, Value::Null, Value::Null, Value::Null),
        DomainTarget::Agent { scope } => (
            scope.agent_id.as_str().into(),
            scope.project.as_deref().map_or(Value::Null, Value::from),
            scope.compartment_id.map_or(Value::Null, Value::from),
            scope
                .session_key
                .as_deref()
                .map_or(Value::Null, Value::from),
        ),
    };
    let selected = tx.query(
        "SELECT j.id FROM memory_jobs j LEFT JOIN memories m ON m.id=j.memory_id
         WHERE j.job_type='extract' AND j.status IN ('pending','leased') AND j.id>COALESCE(?1,'')
           AND (?2 IS NULL OR (m.agent_id=?2 AND m.project IS ?3 AND m.compartment_id IS ?4
                AND (?5 IS NULL OR m.source_id IN (?5,'session:'||?5))))
         ORDER BY j.id LIMIT ?6",
        Params::Positional(&[
            input
                .page
                .cursor
                .as_deref()
                .map_or(Value::Null, Value::from),
            agent,
            project,
            compartment,
            session,
            Value::Integer(i64::from(input.page.limit) + 1),
        ]),
    )?;
    let limit = input.page.limit as usize;
    let complete = selected.len() <= limit;
    let ids = selected
        .rows
        .iter()
        .take(limit)
        .map(|row| {
            row.first()
                .and_then(Value::as_str)
                .ok_or_else(|| Error::Invalid("Invalid legacy extraction job id".into()))
        })
        .collect::<Result<Vec<_>>>()?;
    let cursor = if complete {
        None
    } else {
        ids.last().map(|id| (*id).to_owned())
    };
    if ids.is_empty() {
        return Ok(DomainProgress {
            changed: 0,
            cursor,
            complete,
        });
    }
    let batch = json_param(&ids)?;
    tx.execute(
        "UPDATE memories SET extraction_status='retired'
         WHERE id IN (SELECT memory_id FROM memory_jobs WHERE id IN (SELECT value FROM json_each(?)))",
        Params::Positional(std::slice::from_ref(&batch)),
    )?;
    let result = tx.execute(
        "UPDATE memory_jobs SET status='dead',error='Dreaming cutover: legacy extraction worker not started',
           failed_at=?1,updated_at=?1
         WHERE id IN (SELECT value FROM json_each(?2))",
        Params::Positional(&[permit.now().into(),batch]),
    )?;
    Ok(DomainProgress {
        changed: result.changes as u32,
        cursor,
        complete,
    })
}

parent_kernels! {
    "memory.answerReflection", answer_reflection_in_tx, AnswerReflectionPayload, bool, "memory.answerReflection";
    "memory.insert", insert_memory_in_tx, MemoryInsert, MemoryRevision, "insert_memory";
    "memory.historyAppend", append_history_in_tx, MemoryHistory, ChangedRows, "append_history";
    "memory.applySemanticEffect", apply_proposal_effect_in_tx, ProposalMemoryEffect, MemoryRevision, "apply_proposal_effect";
}

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
    domain_registration!(RememberMemory, MemorySaved, "memory_write"),
    domain_registration!(ModifyMemory, MemoryMutationResult, "memory_write"),
    domain_registration!(ForgetMemory, MemoryMutationResult, "memory_write"),
    domain_registration!(RecoverMemory, MemoryMutationResult, "memory_write"),
    domain_registration!(SupersedeMemory, MemoryMutationResult, "memory_write"),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RecordMemoryAccess,
        ChangedRows,
        "memory_write",
        authorize_record_access,
        record_access
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        ApplyMemoryEmbedding,
        MemoryEmbeddingResult,
        "memory_write",
        authorize_apply_embedding,
        apply_embedding
    ),
    domain_registration!(DeduplicateMemory, Option<MemoryDedupResult>, "memory_write"),
    domain_registration!(ForgetStaleMemoryBatch, u32, "memory_write"),
    domain_registration!(
        Write,
        DomainWriteOperation,
        SetMemoryEmbeddingModel,
        ChangedRows,
        "memory_write",
        authorize_set_embedding_model,
        set_embedding_model
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RetireLegacyExtraction,
        DomainProgress,
        "memory_write",
        authorize_retire_legacy_extraction,
        retire_legacy_extraction
    ),
    domain_registration!(AnswerReflection, bool, "reflection_answer"),
];
