use crate::Result;
use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_parent::{
    ParentForgetMemory, ParentMutationAudit, ParentSupersedeMemory, parent_kernels,
};
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Params, Value};

const MAX_MEMORY_BATCH: usize = 256;
const MEMORY_EMBEDDING_KEY: &str = "CASE WHEN m.source_type='document' AND m.type='document_chunk' THEN 'memory:'||m.agent_id||':'||m.id||':'||m.content_hash
    WHEN m.scope IS NULL OR m.scope='' THEN m.content_hash ELSE m.content_hash||':'||m.scope END";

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

pub(crate) fn authorize_record_access(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RecordMemoryAccessPayload,
) -> Result<()> {
    permit.scope()?;
    validate_ids(input.memory_ids.iter().map(String::as_str))
}

pub(crate) fn record_access(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RecordMemoryAccessPayload,
) -> Result<ChangedRows> {
    let scope = permit.scope()?;
    let (predicate, selection) = if let Some(recall) = &input.recall {
        use crate::isolation_contract::RequestedReach;
        let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
        let reader = crate::isolation_authorization::require_principal_in_tx(
            tx,
            &recall.reader.principal,
            Some(permit.now()),
        )?;
        let same_agent = match &recall.reader.requested_reach {
            RequestedReach::All => authority.bound_agent_id().is_none(),
            RequestedReach::Own { agent_id }
            | RequestedReach::Shared { agent_id }
            | RequestedReach::Group { agent_id, .. } => *agent_id == scope.agent_id,
        };
        if !same_agent
            || authority.kind() != reader.kind()
            || authority.credential() != reader.credential()
            || authority.user_id() != reader.user_id()
            || scope.project.is_some()
            || scope.compartment_id.is_some()
            || scope.session_key.is_some()
        {
            return Err(Error::AuthorityChanged);
        }
        let read_scope =
            crate::isolation_scope::resolve_scope_in_tx(tx, authority, &recall.reader)?;
        let filter = crate::isolation_search::memory_search_filter(&recall.filters, &read_scope)?;
        (filter.sql, filter.params)
    } else {
        (
            " AND m.agent_id=? AND m.project IS ? AND m.compartment_id IS ? AND (? IS NULL OR m.source_id IN (?,'session:'||?))".into(),
            vec![scope.agent_id.as_str().into(), text(scope.project.as_deref()), nullable_compartment(scope.compartment_id),
                text(scope.session_key.as_deref()), text(scope.session_key.as_deref()), text(scope.session_key.as_deref())],
        )
    };
    let mut args = vec![permit.now().into(), json_param(&input.memory_ids)?];
    args.extend(selection);
    let rows = tx.execute(
        &format!("UPDATE memories AS m SET access_count=COALESCE(access_count,0)+1,last_accessed=datetime(?)
          WHERE m.is_deleted=0 AND m.id IN (SELECT value FROM json_each(?)){predicate}"),
        Params::Positional(&args),
    )?;
    Ok(ChangedRows {
        changed: rows.changes as u32,
    })
}

pub(crate) fn authorize_set_embedding_model(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SetMemoryEmbeddingModelPayload,
) -> Result<()> {
    if let Some(fingerprint) = &input.promotion_fingerprint {
        if permit.scope_or_workspace()?.is_some()
            || !permit
                .principal()
                .is_some_and(|authority| authority.local())
            || !input.memories.is_empty()
            || input.model.as_deref().is_none_or(|model| !valid_id(model))
            || fingerprint.is_empty()
            || fingerprint.len() > 4096
        {
            return Err(Error::Invalid("Invalid embedding model promotion".into()));
        }
        return Ok(());
    }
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
    set_embedding_model_in_tx(tx, permit, input, 5_000)
}

pub(crate) fn set_embedding_model_in_tx(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SetMemoryEmbeddingModelPayload,
    deadline_ms: u64,
) -> Result<ChangedRows> {
    if let Some(fingerprint) = &input.promotion_fingerprint {
        let model = text(input.model.as_deref());
        if tx.query("SELECT 1 FROM embedding_index_state WHERE id=1 AND state='ready' AND staging_profile_json IS NULL
            AND json_extract(active_profile_json,'$.fingerprint')=? AND json_extract(active_profile_json,'$.model')=?",
            Params::Positional(&[fingerprint.as_str().into(), model.clone()]))?.is_empty()
        {
            return Err(Error::AuthorityChanged);
        }
        let budget = crate::executor::RepairTurn::new(
            tx,
            i64::MAX,
            std::time::Duration::from_millis(deadline_ms),
        )?;
        let mut after = i64::MIN;
        let mut changed = 0u32;
        loop {
            if budget.expired() {
                return Err(Error::Deadline);
            }
            let end = tx.query("SELECT max(rowid) AS end FROM (SELECT rowid FROM memories WHERE rowid>? ORDER BY rowid LIMIT 256)",
                Params::Positional(&[after.into()]))?;
            let Some(end) = row_int(&end, "end") else {
                return Ok(ChangedRows { changed });
            };
            let rows = tx.execute("UPDATE memories AS m SET embedding_model=?1 WHERE m.rowid>?2 AND m.rowid<=?3 AND m.is_deleted=0
                AND m.embedding_model IS NOT ?1 AND EXISTS(SELECT 1 FROM embeddings e WHERE e.source_type='memory' AND e.source_id=m.id
                AND e.agent_id=m.agent_id AND e.compartment_id IS m.compartment_id)",
                Params::Positional(&[model.clone(), after.into(), end.into()]))?;
            changed = changed.saturating_add(rows.changes as u32);
            after = end;
        }
    }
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

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RepairEmbeddingItem {
    pub id: String,
    pub agent_id: String,
    pub content: String,
    pub content_hash: Option<String>,
    pub vector: Vec<f32>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RepairEmbeddings {
    pub profile_id: String,
    pub model: String,
    pub dimensions: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub lease_id: Option<String>,
    pub items: Vec<RepairEmbeddingItem>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct RepairedEmbedding {
    pub id: String,
    pub content_hash: String,
}

#[derive(Debug, Default, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct RepairEmbeddingsResult {
    pub count: u32,
    pub stale: u32,
    pub profile_changed: bool,
    pub lease_lost: bool,
    pub cross_agent_hash_conflicts: u32,
    pub projection_deferred: u32,
    pub successful: Vec<RepairedEmbedding>,
}

fn embedding_profile_matches(
    profile: &serde_json::Value,
    fingerprint: &str,
    model: &str,
    dimensions: usize,
) -> bool {
    let read = |value: &str| serde_json::from_str::<serde_json::Value>(value).ok();
    let fingerprint = read(fingerprint);
    fingerprint.is_some()
        && profile
            .get("fingerprint")
            .and_then(serde_json::Value::as_str)
            .and_then(read)
            == fingerprint
        && profile.get("model").and_then(serde_json::Value::as_str) == Some(model)
        && profile
            .get("dimensions")
            .and_then(serde_json::Value::as_u64)
            == Some(dimensions as u64)
}

pub(crate) fn repair_embeddings(
    tx: &mut Tx<'_>,
    header: &DomainWriteHeader,
    input: &RepairEmbeddings,
) -> Result<RepairEmbeddingsResult> {
    validate_ids(input.items.iter().map(|item| item.id.as_str()))?;
    let dimensions = input.dimensions as usize;
    if dimensions == 0
        || dimensions > 4096
        || input.items.iter().any(|item| {
            !valid_id(&item.agent_id)
                || item.vector.len() != dimensions
                || item.vector.iter().any(|v| !v.is_finite())
        })
    {
        return Err(Error::Invalid("Invalid repair embedding batch".into()));
    }
    let mut result = RepairEmbeddingsResult::default();
    if let Some(lease) = &input.lease_id
        && tx.query("SELECT 1 FROM embedding_repair_budget WHERE id=1 AND lease_id=?1 AND julianday(lease_expires_at)>julianday(?2)", Params::Positional(&[lease.as_str().into(),header.now.as_str().into()]))?.is_empty()
    {
        result.lease_lost = true;
        return Ok(result);
    }
    let state = tx.query("SELECT active_profile_json,state='building' AND COALESCE(json_extract(staging_profile_json,'$.projectionRebuild'),0)=1 AS rebuilding FROM embedding_index_state WHERE id=1", Params::None)?;
    if !state.is_empty()
        && (row_int(&state, "rebuilding") == Some(1)
            || !row_text(&state, "active_profile_json")
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
                .is_some_and(|profile| {
                    embedding_profile_matches(&profile, &input.profile_id, &input.model, dimensions)
                }))
    {
        result.profile_changed = true;
        return Ok(result);
    }
    for item in &input.items {
        let row = tx.query("SELECT version,project,compartment_id FROM memories m WHERE id=?1 AND agent_id=?2 AND content=?3 AND content_hash IS ?4 AND is_deleted=0
            AND NOT EXISTS(SELECT 1 FROM agent_erasure_fence p WHERE p.agent_id=m.agent_id)", Params::Positional(&[
            item.id.as_str().into(),item.agent_id.as_str().into(),item.content.as_str().into(),text(item.content_hash.as_deref()),
        ]))?;
        let Some(version) = row_int(&row, "version").and_then(|v| u64::try_from(v).ok()) else {
            result.stale += 1;
            continue;
        };
        let scope = DomainScope {
            agent_id: item.agent_id.clone(),
            project: row_text(&row, "project").map(str::to_owned),
            compartment_id: row_int(&row, "compartment_id"),
            session_key: None,
        };
        let hash = item.content_hash.clone().unwrap_or_else(|| {
            crate::normalization::normalize_and_hash_content(item.content.clone()).content_hash
        });
        if item.content_hash.is_none() {
            tx.execute("UPDATE memories SET content_hash=?1 WHERE id=?2 AND agent_id=?3 AND version=?4 AND content_hash IS NULL",Params::Positional(&[hash.as_str().into(),item.id.as_str().into(),item.agent_id.as_str().into(),(version as i64).into()]))?;
        }
        let settlement = apply_embedding_with_writer(
            tx,
            &scope,
            &header.now,
            &ApplyMemoryEmbeddingPayload {
                items: vec![EmbeddingUpdate {
                    memory: MemoryVersion {
                        id: item.id.clone(),
                        version,
                    },
                    content_hash: hash.clone(),
                    store_id: "embeddings".into(),
                    profile_id: input.profile_id.clone(),
                    model: input.model.clone(),
                    dimensions: Some(input.dimensions),
                    vector: item.vector.clone(),
                }],
            },
            EmbeddingWriter {
                compartment: scope.compartment_id,
                user: None,
                audience: None,
                agent_audience: true,
                document: None,
                defer_projection: Some(&mut result.projection_deferred),
            },
        )?;
        if settlement.written == 1 {
            prune_replaced_memory_embeddings(tx, &scope, &item.id)?;
            result.count += 1;
            result.successful.push(RepairedEmbedding {
                id: item.id.clone(),
                content_hash: hash,
            });
        } else {
            if item.content_hash.is_none() {
                tx.execute("UPDATE memories SET content_hash=NULL WHERE id=?1 AND agent_id=?2 AND version=?3 AND content_hash=?4",Params::Positional(&[item.id.as_str().into(),item.agent_id.as_str().into(),(version as i64).into(),hash.as_str().into()]))?;
            }
            result.stale += 1;
        }
    }
    Ok(result)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StageEmbeddingItem {
    pub active_id: String,
    pub agent_id: String,
    pub compartment_id: Option<i64>,
    pub source_type: String,
    pub source_id: String,
    pub content_hash: String,
    pub chunk_text: String,
    pub vector: Vec<f32>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StageEmbeddings {
    pub profile_id: String,
    pub model: String,
    pub dimensions: u32,
    pub slot: String,
    pub items: Vec<StageEmbeddingItem>,
}

pub(crate) fn authorize_stage_embeddings(
    _: &mut Tx<'_>,
    permit: &Permit,
    input: &StageEmbeddings,
) -> Result<()> {
    if permit.scope_or_workspace()?.is_some()
        || !permit
            .principal()
            .is_some_and(|authority| authority.local())
    {
        return Err(Error::Isolation(
            crate::isolation_contract::IsolationErrorCode::Permission,
        ));
    }
    validate_ids(input.items.iter().map(|item| item.active_id.as_str()))?;
    let dimensions = input.dimensions as usize;
    if !matches!(input.slot.as_str(), "active" | "staging")
        || dimensions == 0
        || dimensions > 4096
        || input.items.len().saturating_mul(dimensions) > 65_536
        || input.items.iter().any(|item| {
            !valid_id(&item.agent_id)
                || item.vector.len() != dimensions
                || item.vector.iter().any(|v| !v.is_finite())
        })
    {
        return Err(Error::Invalid("Invalid staged embedding batch".into()));
    }
    Ok(())
}

pub(crate) fn stage_embeddings_in_tx(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &StageEmbeddings,
) -> Result<ChangedRows> {
    use crate::compartments::EmbeddingProjection;
    use crate::maintenance_contract::{MaintenanceProjection, MaintenanceVectorStore};
    let state = tx.query(
        "SELECT staging_profile_json FROM embedding_index_state WHERE id=1 AND state='building'",
        Params::None,
    )?;
    let Some(profile) = row_text(&state, "staging_profile_json")
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
    else {
        return Ok(ChangedRows { changed: 0 });
    };
    if profile
        .get("projectionRebuild")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
        || profile
            .get("projectionSlot")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("staging")
            != input.slot
        || !embedding_profile_matches(
            &profile,
            &input.profile_id,
            &input.model,
            input.dimensions as usize,
        )
    {
        return Ok(ChangedRows { changed: 0 });
    }
    let store = "embeddings_staging";
    let binding = crate::isolation_index_profile::active_index_in_tx(tx)?;
    let projection = binding.bound_projection(&MaintenanceVectorStore::EmbeddingsStaging);
    let base = match projection {
        MaintenanceProjection::Embeddings => "vec_embeddings",
        MaintenanceProjection::EmbeddingsStaging => "vec_embeddings_staging",
    };
    if input.items.is_empty() {
        let rows = tx.query("SELECT s.id FROM embeddings_staging s WHERE s.agent_id IS NULL OR trim(s.agent_id)='' OR EXISTS (SELECT 1 FROM agent_erasure_fence p WHERE p.agent_id=s.agent_id)
            OR NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.content_hash=s.content_hash AND e.source_type IS s.source_type AND e.source_id IS s.source_id AND e.agent_id IS s.agent_id AND e.compartment_id IS s.compartment_id) ORDER BY s.id LIMIT 128", Params::None)?;
        let ids = row_ids(&rows)?;
        crate::isolation_shards::delete_projection_vectors_in_tx(tx, &ids, &projection)?;
        tx.execute(
            "DELETE FROM embeddings_staging WHERE id IN (SELECT value FROM json_each(?1))",
            Params::Positional(&[json_param(&ids)?]),
        )?;
        return Ok(ChangedRows {
            changed: ids.len() as u32,
        });
    }
    let mut changed = 0;
    for item in &input.items {
        let blob = vector_blob(&item.vector);
        let row = tx.query("INSERT INTO embeddings_staging(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id,compartment_id)
            SELECT COALESCE((SELECT s.id FROM embeddings_staging s WHERE s.content_hash=e.content_hash AND s.source_type=e.source_type AND s.source_id=e.source_id AND s.agent_id=e.agent_id AND s.compartment_id IS e.compartment_id ORDER BY s.id LIMIT 1),e.id),
            e.content_hash,?9,?10,e.source_type,e.source_id,e.chunk_text,?8,e.agent_id,e.compartment_id FROM embeddings e
            WHERE e.id=?1 AND e.agent_id=?2 AND e.compartment_id IS ?3 AND e.source_type=?4 AND e.source_id=?5 AND e.content_hash=?6 AND e.chunk_text=?7
              AND NOT EXISTS (SELECT 1 FROM agent_erasure_fence p WHERE p.agent_id=e.agent_id)
            ON CONFLICT(id) DO UPDATE SET vector=excluded.vector,dimensions=excluded.dimensions,chunk_text=excluded.chunk_text,created_at=excluded.created_at
            WHERE embeddings_staging.agent_id IS excluded.agent_id AND embeddings_staging.compartment_id IS excluded.compartment_id
              AND embeddings_staging.source_id IS excluded.source_id AND embeddings_staging.source_type IS excluded.source_type
              AND embeddings_staging.content_hash=excluded.content_hash RETURNING id", Params::Positional(&[
                item.active_id.as_str().into(),item.agent_id.as_str().into(),item.compartment_id.into(),item.source_type.as_str().into(),item.source_id.as_str().into(),item.content_hash.as_str().into(),item.chunk_text.as_str().into(),permit.now().into(),Value::Blob(blob.clone()),i64::from(input.dimensions).into(),
            ]))?;
        if let Some(id) = row_text(&row, "id") {
            tx.sync_portable_embedding(&EmbeddingProjection {
                store,
                id,
                projection: Some(base),
                vector: Some(&blob),
                skip_stale_dimensions: false,
                now: permit.now(),
                principal_user_id: None,
            })?;
            changed += 1;
        }
    }
    Ok(ChangedRows { changed })
}

fn prune_replaced_memory_embeddings(tx: &mut Tx<'_>, scope: &DomainScope, id: &str) -> Result<()> {
    use crate::maintenance_contract::MaintenanceVectorStore;
    let binding = crate::isolation_index_profile::active_index_in_tx(tx)?;
    let projection = binding.bound_projection(&MaintenanceVectorStore::Embeddings);
    let rows = tx.query(&format!("SELECT e.id FROM embeddings e JOIN memories m ON m.id=e.source_id AND m.agent_id=e.agent_id AND m.compartment_id IS e.compartment_id
        WHERE e.source_type='memory' AND m.id=?1 AND m.agent_id=?2 AND m.compartment_id IS ?3 AND e.content_hash IS NOT ({MEMORY_EMBEDDING_KEY}) ORDER BY e.id LIMIT 129"),
        Params::Positional(&[id.into(),scope.agent_id.as_str().into(),scope.compartment_id.into()]))?;
    let ids = row_ids(&rows)?;
    if ids.len() > 128 {
        return Err(Error::Invalid(
            "Replaced memory vector cleanup exceeds repair budget".into(),
        ));
    }
    if !ids.is_empty() {
        crate::isolation_shards::delete_projection_vectors_in_tx(tx, &ids, &projection)?;
        tx.execute(
            "DELETE FROM embeddings WHERE id IN (SELECT value FROM json_each(?1))",
            Params::Positional(&[json_param(&ids)?]),
        )?;
    }
    Ok(())
}

fn row_ids(rows: &crate::Rows) -> Result<Vec<String>> {
    rows.rows
        .iter()
        .map(|row| {
            row.first()
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or_else(|| Error::Invalid("Missing embedding ID".into()))
        })
        .collect()
}

fn vector_blob(vector: &[f32]) -> Vec<u8> {
    vector
        .iter()
        .flat_map(|value| value.to_le_bytes())
        .collect()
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

struct EmbeddingWriter<'a> {
    compartment: Option<i64>,
    user: Option<&'a str>,
    audience: Option<Option<&'a str>>,
    agent_audience: bool,
    document: Option<&'a str>,
    defer_projection: Option<&'a mut u32>,
}

fn apply_embedding(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ApplyMemoryEmbeddingPayload,
) -> Result<MemoryEmbeddingResult> {
    let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
    apply_embedding_with_writer(
        tx,
        permit.scope()?,
        permit.now(),
        input,
        EmbeddingWriter {
            compartment: permit.scope()?.compartment_id,
            user: authority.user_id(),
            audience: authority.audience_user(),
            agent_audience: authority.uses_agent_audience(),
            document: None,
            defer_projection: None,
        },
    )
}

fn apply_embedding_with_writer(
    tx: &mut Tx<'_>,
    scope: &DomainScope,
    now: &str,
    input: &ApplyMemoryEmbeddingPayload,
    mut writer: EmbeddingWriter<'_>,
) -> Result<MemoryEmbeddingResult> {
    use crate::compartments::EmbeddingProjection;
    use crate::maintenance_contract::{MaintenanceProjection, MaintenanceVectorStore};
    let mut result = MemoryEmbeddingResult {
        written: 0,
        selected: input.items.len() as u64,
        cross_agent_hash_conflicts: 0,
    };
    if let Some(session_key) = scope.session_key.as_deref() {
        let labels = crate::isolation_admission::classifications_for_write_in_tx(
            tx,
            &crate::isolation_admission::CompartmentWriteScope {
                agent_id: &scope.agent_id,
                session_key: Some(session_key),
                parent_compartment: writer.compartment,
                principal_user_id: writer.audience,
                ..Default::default()
            },
        )?;
        if !labels.is_empty()
            && tx
                .query(
                    "SELECT 1 FROM compartments WHERE id IS ?1 AND key=?2",
                    Params::Positional(&[
                        nullable_compartment(writer.compartment),
                        labels.join(",").into(),
                    ]),
                )?
                .is_empty()
        {
            return Ok(result);
        }
    }
    let state = tx.query(
        "SELECT active_profile_json,staging_profile_json,state FROM embedding_index_state WHERE id=1",
        Params::None,
    )?;
    let legacy_repair = state.is_empty() && writer.defer_projection.is_some();
    if state.is_empty() && !legacy_repair {
        return Ok(result);
    }
    let state_value = |key| state.first(key).and_then(Value::as_str);
    let stored = crate::isolation_index_profile::StoredIndexState {
        active_profile_json: state_value("active_profile_json"),
        staging_profile_json: state_value("staging_profile_json"),
        state: state_value("state"),
    };
    let index =
        crate::isolation_index_profile::parse_active_index((!legacy_repair).then_some(&stored))?;
    if !matches!(index.store, MaintenanceVectorStore::Embeddings) {
        return Ok(result);
    }
    let parse =
        |column| -> Option<serde_json::Value> { serde_json::from_str(state_value(column)?).ok() };
    let active = parse("active_profile_json");
    let staged = (state_value("state") == Some("building"))
        .then(|| parse("staging_profile_json"))
        .flatten();
    for item in &input.items {
        let (store_kind, profile) = if item.store_id == "embeddings" {
            (MaintenanceVectorStore::Embeddings, active.as_ref())
        } else {
            (MaintenanceVectorStore::EmbeddingsStaging, staged.as_ref())
        };
        if !(legacy_repair && matches!(store_kind, MaintenanceVectorStore::Embeddings))
            && !profile.is_some_and(|p| {
                embedding_profile_matches(p, &item.profile_id, &item.model, item.vector.len())
            })
        {
            continue;
        }
        let store = item.store_id.as_str();
        let base = match index.bound_projection(&store_kind) {
            MaintenanceProjection::Embeddings => "vec_embeddings",
            MaintenanceProjection::EmbeddingsStaging => "vec_embeddings_staging",
        };
        let blob = vector_blob(&item.vector);
        let key = MEMORY_EMBEDDING_KEY;
        let row = tx.query(
            &format!("INSERT INTO {store}(id,source_type,source_id,content_hash,vector,dimensions,chunk_text,created_at,agent_id,compartment_id)
              SELECT COALESCE((SELECT e.id FROM {store} e WHERE e.source_type='memory' AND e.source_id=m.id
                     AND e.content_hash={key}
                     AND e.agent_id=m.agent_id AND e.compartment_id IS m.compartment_id ORDER BY e.id LIMIT 1),lower(hex(randomblob(16)))),
                   'memory',m.id,{key},
                   ?8,?9,m.content,?10,m.agent_id,m.compartment_id
              FROM memories m WHERE m.id=?1 AND m.version=?2 AND m.content_hash=?3 AND m.agent_id=?4
                AND CASE WHEN trim(m.project,char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))='' THEN NULL ELSE m.project END IS ?5
                AND m.compartment_id IS ?6 AND m.is_deleted=0
                AND ((?12 IS NULL AND (m.visibility='global' OR ?7 OR m.author_user_id IS ?11))
                  OR (?12 IS NOT NULL AND m.source_type='document' AND m.type='document_chunk' AND m.source_id=?12 AND m.author_user_id IS ?11))
              ON CONFLICT(id) DO UPDATE SET vector=excluded.vector,dimensions=excluded.dimensions,
                chunk_text=excluded.chunk_text,created_at=excluded.created_at RETURNING id"),
            Params::Positional(&[
                item.memory.id.as_str().into(),
                Value::Integer(i64::try_from(item.memory.version).map_err(|_| Error::Invalid("Invalid memory version".into()))?),
                item.content_hash.as_str().into(), scope.agent_id.as_str().into(),
                scope.project.as_deref().map_or(Value::Null, Value::from),
                nullable_compartment(writer.compartment),
                Value::Integer(i64::from(writer.agent_audience)),
                Value::Blob(blob.clone()), Value::Integer(item.vector.len() as i64), now.into(),
                text(writer.user),text(writer.document),
            ]),
        )?;
        let Some(id) = row.first("id").and_then(Value::as_str) else {
            continue;
        };
        let projection = EmbeddingProjection {
            store,
            id,
            projection: Some(base),
            vector: Some(&blob),
            skip_stale_dimensions: false,
            now,
            principal_user_id: writer.audience,
        };
        if let Some(deferred) = writer.defer_projection.as_deref_mut() {
            let has_text_id = !tx
                .query(
                    "SELECT 1 FROM pragma_table_info(?1) WHERE name='id'",
                    Params::Positional(&[base.into()]),
                )?
                .is_empty();
            if !has_text_id {
                *deferred += 1;
            } else {
                match tx.sync_portable_embedding(&projection) {
                    Ok(_) => {}
                    Err(Error::Sqlite { code: 1811, .. }) => *deferred += 1,
                    Err(error) => return Err(error),
                }
            }
        } else {
            tx.sync_portable_embedding(&projection)?;
        }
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
    let (agent, project, compartment, session) = match permit.scope_or_workspace()? {
        None => (Value::Null, Value::Null, Value::Null, Value::Null),
        Some(scope) => (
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

fn text(value: Option<&str>) -> Value {
    value.map_or(Value::Null, Value::from)
}

fn nullable_compartment(value: Option<i64>) -> Value {
    value.map_or(Value::Null, Value::Integer)
}

fn sha256(value: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

fn memory_ids(tx: &mut Tx<'_>, count: usize) -> Result<Vec<String>> {
    tx.query(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
         SELECT lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-8'||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6))) FROM n",
        Params::Positional(&[Value::Integer(count as i64)]),
    )?.rows.into_iter().map(|row| {
        row.into_iter().next().and_then(|value| match value { Value::Text(id) => Some(id), _ => None })
            .ok_or_else(|| Error::Invalid("Cannot allocate memory id".into()))
    }).collect()
}

fn visibility(input: &MemoryInput) -> &'static str {
    match input.visibility {
        None | Some(DomainVisibility::Global) => "global",
        Some(DomainVisibility::Archived) => "archived",
        Some(DomainVisibility::Project) => "project",
        Some(DomainVisibility::Private) => "private",
    }
}

fn tags(input: Option<&RememberTags>) -> Option<String> {
    match input {
        None => None,
        Some(RememberTags::Text(value)) => Some(value.clone()),
        Some(RememberTags::Values(values)) => Some(values.join(",")),
    }
}

fn author(permit: &Permit) -> Result<DomainWriteAuthor> {
    let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
    Ok(DomainWriteAuthor {
        user_id: authority.write_author_user_id().map(str::to_owned),
        credential: authority.credential().to_owned(),
    })
}

fn write_compartment(
    tx: &mut Tx<'_>,
    permit: &Permit,
    source: Option<&str>,
    parent: Option<i64>,
) -> Result<Option<i64>> {
    let audience = permit
        .principal()
        .ok_or(Error::AuthorityChanged)?
        .audience_user();
    allocate_write_compartment(tx, permit, source, parent, audience)
}

fn allocate_write_compartment(
    tx: &mut Tx<'_>,
    permit: &Permit,
    source: Option<&str>,
    parent: Option<i64>,
    audience: Option<Option<&str>>,
) -> Result<Option<i64>> {
    let scope = permit.scope()?;
    tx.portable_compartment(
        &crate::compartments::CompartmentWriteScope {
            agent_id: &scope.agent_id,
            source_id: source,
            session_key: scope.session_key.as_deref(),
            parent_compartment: parent,
            principal_user_id: audience,
            ..Default::default()
        },
        permit.now(),
    )
}

fn evidence_compartment(
    tx: &mut Tx<'_>,
    permit: &Permit,
    evidence: &[EvidenceRef],
    allow_projectless_transcript: bool,
    mut compartment: Option<i64>,
) -> Result<Option<i64>> {
    use crate::compartments::CompartmentWriteScope;
    let scope = permit.scope()?;
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    let audience = actor.audience_user();
    for item in evidence {
        let (table, key, source, session, live) = match item.kind {
            DomainEvidenceKind::Memory => (
                "memories",
                "id",
                "source_id",
                "NULL",
                " AND is_deleted=0 AND (visibility='global' OR ?4 OR author_user_id IS ?5)",
            ),
            DomainEvidenceKind::Transcript => (
                "session_transcripts",
                "session_key",
                "source_id",
                "session_key",
                " AND NOT EXISTS (SELECT 1 FROM session_transcript_deletions d WHERE d.agent_id=session_transcripts.agent_id AND d.session_key=session_transcripts.session_key AND (d.blocked<>0 OR d.phase<>'complete'))",
            ),
            DomainEvidenceKind::Summary => {
                ("session_summaries", "id", "source_ref", "session_key", "")
            }
            DomainEvidenceKind::Artifact => (
                "memory_artifacts",
                "source_path",
                "source_id",
                "session_key",
                "",
            ),
            DomainEvidenceKind::Attribute => ("entity_attributes", "id", "source_id", "NULL", ""),
            _ => return Err(Error::Invalid("Unsupported memory evidence kind".into())),
        };
        let project = match item.kind {
            DomainEvidenceKind::Transcript
                if allow_projectless_transcript && !actor.project_required() =>
            {
                " AND (project IS ?3 OR project IS NULL)"
            }
            DomainEvidenceKind::Memory
            | DomainEvidenceKind::Transcript
            | DomainEvidenceKind::Summary
            | DomainEvidenceKind::Artifact => " AND project IS ?3",
            _ => " AND ?3 IS NULL",
        };
        let mut params = vec![
            item.id.as_str().into(),
            scope.agent_id.as_str().into(),
            text(scope.project.as_deref()),
        ];
        if matches!(item.kind, DomainEvidenceKind::Memory) {
            params.extend([
                Value::Integer(i64::from(actor.uses_agent_audience())),
                text(actor.user_id()),
            ]);
        }
        let found = tx.query(&format!("SELECT compartment_id,{source} AS source_id,{session} AS session_key FROM {table} WHERE {key}=?1 AND agent_id=?2{project}{live}"), Params::Positional(&params))?;
        if found.len() != 1 {
            return Err(Error::Invalid(
                "Memory evidence missing from target scope".into(),
            ));
        }
        let session = found.first("session_key").and_then(Value::as_str);
        let source = found.first("source_id").and_then(Value::as_str);
        if let Some(required) = &scope.session_key
            && session != Some(required.as_str())
            && !source.is_some_and(|source| {
                source == required || source.strip_prefix("session:") == Some(required)
            })
        {
            return Err(Error::Invalid(
                "Memory evidence missing from target session".into(),
            ));
        }
        let mut labels = crate::isolation_admission::classifications_for_write_in_tx(
            tx,
            &CompartmentWriteScope {
                agent_id: &scope.agent_id,
                source_id: source,
                session_key: session,
                memory_id: matches!(item.kind, DomainEvidenceKind::Memory)
                    .then_some(item.id.as_str()),
                parent_compartment: found.first("compartment_id").and_then(Value::as_i64),
                principal_user_id: audience,
            },
        )?;
        if let Some(current) = compartment {
            let members = tx.query(
                "SELECT classification_id FROM compartment_members WHERE compartment_id=?",
                Params::Positional(&[current.into()]),
            )?;
            labels.extend(
                members
                    .rows
                    .iter()
                    .filter_map(|row| row.first().and_then(Value::as_str).map(str::to_owned)),
            );
        }
        compartment = tx.compartment_for(&labels, permit.now())?;
    }
    Ok(compartment)
}

pub(crate) fn timestamp(value: &str) -> Result<String> {
    chrono::DateTime::parse_from_rfc3339(value)
        .map(|parsed| {
            parsed
                .to_utc()
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        })
        .map_err(|_| Error::Invalid("Invalid memory timestamp".into()))
}

fn audit_memory(
    tx: &mut Tx<'_>,
    permit: &Permit,
    author: &DomainWriteAuthor,
    action: &str,
    id: &str,
) -> Result<()> {
    tx.execute("INSERT INTO audit_events(id,at,actor_user_id,actor_credential,action,target_kind,target_id,agent_id,outcome)
        VALUES('aud_'||lower(hex(randomblob(16))),?,?,?,?,'memory',?,?,'ok')", Params::Positional(&[
        permit.now().into(), text(author.user_id.as_deref()), author.credential.as_str().into(), action.into(), id.into(), permit.scope()?.agent_id.as_str().into(),
    ]))?;
    Ok(())
}

fn remember_metadata(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &MemoryInput,
    id: &str,
    compartment: Option<i64>,
    hints: bool,
) -> Result<u32> {
    if let Some(time) = &input.time {
        crate::memory_lineage::store_temporal(tx, permit, id, compartment, time)?;
    }
    if !hints {
        return Ok(0);
    }
    let hint_inputs = input.hints.iter().flatten().chain(
        input
            .structured
            .iter()
            .flat_map(|structure| structure.hints.iter().flatten()),
    );
    let hints: Vec<_> = hint_inputs
        .map(|hint| hint.trim())
        .filter(|hint| (5..=300).contains(&hint.encode_utf16().count()))
        .collect();
    insert_hints(tx, permit, id, compartment, &hints)
}

pub(crate) fn insert_hints(
    tx: &mut Tx<'_>,
    permit: &Permit,
    id: &str,
    compartment: Option<i64>,
    hints: &[&str],
) -> Result<u32> {
    if hints.is_empty() {
        return Ok(0);
    }
    let rows = tx.execute(
        "INSERT OR IGNORE INTO memory_hints(id,memory_id,agent_id,hint,created_at,compartment_id)
        SELECT lower(hex(randomblob(16))),?1,?2,value,?3,?4 FROM json_each(?5)",
        Params::Positional(&[
            id.into(),
            permit.scope()?.agent_id.as_str().into(),
            permit.now().into(),
            nullable_compartment(compartment),
            json_param(&hints)?,
        ]),
    )?;
    Ok(rows.changes as u32)
}

pub(crate) fn insert_row(
    tx: &mut Tx<'_>,
    permit: &Permit,
    item: &MemoryInsert,
    compartment: Option<i64>,
    audit_action: &str,
) -> Result<MemoryRevision> {
    let input = &item.input;
    let created_at = input.created_at.as_deref().map(timestamp).transpose()?;
    let review_after = input.review_after.as_deref().map(timestamp).transpose()?;
    let created_at = created_at.as_deref().unwrap_or(permit.now());
    let who = input.who.as_deref().unwrap_or("daemon");
    let kind = input.memory_type.as_deref().unwrap_or("fact");
    let importance = input.importance.unwrap_or(0.8);
    let pinned = input.pinned.unwrap_or(false);
    let tags = tags(input.tags.as_ref().and_then(Option::as_ref));
    let evidence = item.evidence_meta.clone().or(input
        .structured
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| Error::Invalid(e.to_string()))?);
    tx.execute("INSERT INTO memories (id,content,normalized_content,content_hash,who,why,project,importance,type,tags,pinned,is_deleted,
        extraction_status,embedding_model,extraction_model,created_at,updated_at,updated_by,source_type,source_id,source_path,runtime_path,
        idempotency_key,scope,agent_id,visibility,memory_kind,evidence_meta,review_after,author_user_id,compartment_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", Params::Positional(&[
        item.id.as_str().into(), input.content.as_str().into(), item.normalized_content.as_deref().unwrap_or(&input.content).into(),
        item.content_hash.as_str().into(), who.into(), text(input.why.as_deref()), text(permit.scope()?.project.as_deref()),
        Value::Real(importance),kind.into(),text(tags.as_deref()),Value::Integer(i64::from(pinned)),
        item.extraction_status.as_deref().unwrap_or("none").into(),text(item.embedding_model.as_deref()),text(item.extraction_model.as_deref()),
        created_at.into(),created_at.into(),item.updated_by.as_deref().unwrap_or(who).into(),input.source_type.as_deref().unwrap_or("manual").into(),
        text(input.source_id.as_deref()),text(input.source_path.as_deref()),text(input.runtime_path.as_deref()),text(input.idempotency_key.as_deref()),
        text(input.scope.as_deref()),permit.scope()?.agent_id.as_str().into(),visibility(input).into(),text(item.memory_kind.as_deref()),
        text(evidence.as_deref()),text(review_after.as_deref()),text(item.author.user_id.as_deref()),nullable_compartment(compartment),
    ]))?;
    if !item.evidence.is_empty() {
        tx.execute("INSERT OR IGNORE INTO evidence_citations(derived_kind,derived_id,agent_id,evidence_kind,evidence_id)
            SELECT 'memory',?1,?2,json_extract(value,'$.kind'),json_extract(value,'$.id') FROM json_each(?3)",
            Params::Positional(&[item.id.as_str().into(),permit.scope()?.agent_id.as_str().into(),json_param(&item.evidence)?]))?;
    }
    audit_memory(tx, permit, &item.author, audit_action, &item.id)?;
    Ok(MemoryRevision {
        id: item.id.clone(),
        version: 1,
        embedded: false,
        content: Some(input.content.clone()),
        r#type: Some(kind.into()),
        tags,
        pinned: Some(pinned),
        importance: Some(importance),
    })
}

fn insert_memory(tx: &mut Tx<'_>, permit: &Permit, item: &MemoryInsert) -> Result<MemoryRevision> {
    insert_memory_for_action(tx, permit, item, "memory.created", false)
}

pub(crate) fn insert_compaction_memory_in_tx(
    tx: &mut Tx<'_>,
    permit: &Permit,
    item: &MemoryInsert,
) -> Result<MemoryRevision> {
    insert_memory_for_action(tx, permit, item, "summary.created", true)
}

fn insert_memory_for_action(
    tx: &mut Tx<'_>,
    permit: &Permit,
    item: &MemoryInsert,
    audit_action: &str,
    allow_projectless_transcript: bool,
) -> Result<MemoryRevision> {
    let actual = author(permit)?;
    if !permit
        .principal()
        .is_some_and(|principal| principal.local())
        && (item.author.user_id != actual.user_id || item.author.credential != actual.credential)
    {
        return Err(Error::AuthorityChanged);
    }
    if !valid_id(&item.id)
        || !valid_id(&item.content_hash)
        || !valid_id(&item.author.credential)
        || item.input.content.trim().is_empty()
        || item.input.content.len() > 2_000_000
        || item.evidence.len() > MAX_MEMORY_BATCH
        || item
            .input
            .hints
            .as_ref()
            .is_some_and(|hints| hints.len() > 256)
    {
        return Err(Error::Invalid("Invalid memory insert".into()));
    }
    let parent = evidence_compartment(
        tx,
        permit,
        &item.evidence,
        allow_projectless_transcript,
        permit.scope()?.compartment_id,
    )?;
    let compartment = write_compartment(tx, permit, item.input.source_id.as_deref(), parent)?;
    let revision = insert_row(tx, permit, item, compartment, audit_action)?;
    remember_metadata(tx, permit, &item.input, &item.id, compartment, true)?;
    Ok(revision)
}

pub fn write_document_memory_in_tx(
    tx: &mut Tx<'_>,
    permit: &Permit,
    document_id: &str,
    memory_id: &str,
    chunk: &DomainDocumentChunk,
) -> Result<MemoryRevision> {
    permit.require_fresh()?;
    let Some(continuation @ DomainContinuation::Document { lease }) = permit.continuation() else {
        return Err(Error::AuthorityChanged);
    };
    if lease.target_id != document_id {
        return Err(Error::AuthorityChanged);
    }
    let live = crate::domain_authority::authorize_write_in_tx(
        tx,
        DomainOperation::ApplyDocumentChunk,
        &DomainWriteHeader {
            request_id: lease.job_id.clone(),
            now: permit.now().into(),
            deadline_ms: 1,
            actor: DomainActor::Continuation {
                continuation: continuation.clone(),
            },
            target: permit.target().clone(),
        },
    )?;
    live.require_fresh()?;
    let scope = live.scope()?;
    let row=tx.query("SELECT title,author_user_id FROM documents WHERE id=?1 AND agent_id=?2 AND project IS ?3 AND compartment_id IS ?4 AND status='indexing'",Params::Positional(&[
        document_id.into(),scope.agent_id.as_str().into(),text(scope.project.as_deref()),nullable_compartment(scope.compartment_id),
    ]))?;
    if row.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    if !valid_id(memory_id) || chunk.content.trim().is_empty() || chunk.content.len() > 2_000_000 {
        return Err(Error::Invalid("Invalid document memory".into()));
    }
    let normalized = crate::normalization::normalize_and_hash_content(chunk.content.clone());
    if normalized.content_hash != chunk.content_hash {
        return Err(Error::Invalid(
            "Document memory hash does not match the content".into(),
        ));
    }
    let user = row_text(&row, "author_user_id");
    let tags = row_text(&row, "title")
        .filter(|title| !title.is_empty())
        .map(|title| RememberTags::Text(format!("document:{title}")));
    let compartment =
        allocate_write_compartment(tx, &live, Some(document_id), scope.compartment_id, None)?;
    let item = MemoryInsert {
        id: memory_id.into(),
        author: DomainWriteAuthor {
            user_id: user.map(str::to_owned),
            credential: format!("document:{document_id}"),
        },
        content_hash: normalized.content_hash,
        normalized_content: Some(normalized.normalized_content),
        evidence: Vec::new(),
        input: Box::new(MemoryInput {
            content: normalized.storage_content,
            memory_type: Some("document_chunk".into()),
            tags: Some(tags),
            importance: Some(0.3),
            pinned: Some(false),
            visibility: Some(DomainVisibility::Private),
            created_at: None,
            review_after: None,
            source_id: Some(document_id.into()),
            source_type: Some("document".into()),
            idempotency_key: None,
            who: Some(document_id.into()),
            why: Some("document_ingest".into()),
            time: None,
            hints: None,
            structured: None,
            metadata: None,
            scope: None,
            source_path: None,
            runtime_path: None,
        }),
        extraction_status: None,
        embedding_model: None,
        extraction_model: None,
        updated_by: Some("document-worker".into()),
        memory_kind: Some("episodic".into()),
        evidence_meta: None,
    };
    let mut revision = insert_row(tx, &live, &item, compartment, "memory.created")?;
    if let Some(embedding) = &chunk.embedding
        && embedding.store_id == "embeddings"
    {
        let input = ApplyMemoryEmbeddingPayload {
            items: vec![EmbeddingUpdate {
                memory: MemoryVersion {
                    id: revision.id.clone(),
                    version: revision.version,
                },
                content_hash: item.content_hash,
                store_id: embedding.store_id.clone(),
                profile_id: embedding.profile_id.clone(),
                model: embedding.model.clone(),
                vector: embedding.vector.clone(),
                dimensions: None,
            }],
        };
        if authorize_apply_embedding(tx, &live, &input).is_ok() {
            revision.embedded = apply_embedding_with_writer(
                tx,
                live.scope()?,
                live.now(),
                &input,
                EmbeddingWriter {
                    compartment,
                    user,
                    audience: None,
                    agent_audience: false,
                    document: Some(document_id),
                    defer_projection: None,
                },
            )?
            .written
                == 1;
        }
    }
    Ok(revision)
}

fn chars(value: &str) -> usize {
    value.encode_utf16().count()
}

fn prefix(value: &str) -> (&str, bool, Option<String>) {
    let value = value.trim();
    let critical = value
        .get(..9)
        .is_some_and(|head| head.eq_ignore_ascii_case("critical:"));
    let value = if critical { value[9..].trim() } else { value };
    if let Some((tags, body)) = value.strip_prefix('[').and_then(|s| s.split_once(']'))
        && let Some(body) = body.strip_prefix(':')
        && !tags.is_empty()
        && !body.is_empty()
    {
        return (
            body.trim(),
            critical,
            Some(
                tags.split(',')
                    .map(str::trim)
                    .filter(|tag| !tag.is_empty())
                    .collect::<Vec<_>>()
                    .join(",")
                    .to_lowercase(),
            ),
        );
    }
    (value, critical, None)
}

fn at_units(value: &str, limit: usize) -> usize {
    let mut units = 0;
    for (offset, ch) in value.char_indices() {
        if units + ch.len_utf16() > limit {
            return offset;
        }
        units += ch.len_utf16();
    }
    value.len()
}

fn chunks(value: &str, target: usize) -> Vec<String> {
    let mut sentences = Vec::new();
    let mut start = 0;
    let mut previous = '\n';
    let mut whitespace = false;
    for (offset, ch) in value.char_indices() {
        let tail = &value[offset..];
        if (previous == '\n' && (tail.starts_with("- ") || tail.starts_with("* ")))
            || tail.starts_with("\n## ")
        {
            if offset > start {
                sentences.push(&value[start..offset]);
            }
            start = offset;
            whitespace = false;
        } else if ch.is_whitespace() && (whitespace || matches!(previous, '.' | '!' | '?')) {
            if offset > start {
                sentences.push(&value[start..offset]);
            }
            start = offset + ch.len_utf8();
            whitespace = true;
        } else {
            whitespace = false;
        }
        previous = ch;
    }
    if start < value.len() {
        sentences.push(&value[start..]);
    }
    let mut chunks = Vec::new();
    let mut current = String::new();
    for mut sentence in sentences {
        let len = chars(sentence);
        if len > target * 2 {
            if !current.is_empty() {
                chunks.push(std::mem::take(&mut current));
            }
            while !sentence.is_empty() {
                let (head, rest) = sentence.split_at(at_units(sentence, target));
                chunks.push(head.to_owned());
                sentence = rest;
            }
        } else {
            if !current.is_empty() && chars(&current) + 1 + len > target {
                chunks.push(std::mem::take(&mut current));
            }
            if !current.is_empty() {
                current.push(' ');
            }
            current.push_str(sentence);
        }
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    let chunks: Vec<_> = chunks
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    chunks
        .iter()
        .enumerate()
        .map(|(index, part)| match chunks.get(index + 1) {
            Some(next) => format!("{part} {}", &next[..at_units(next, target / 4)])
                .trim_end()
                .to_owned(),
            None => (*part).to_owned(),
        })
        .collect()
}

fn infer_kind(body: &str) -> &'static str {
    let body = body.to_lowercase();
    for (hints, kind) in [
        (["prefer", "likes", "want"], "preference"),
        (["decided", "agreed", "will use"], "decision"),
        (["learned", "discovered", "til "], "learning"),
        (["bug", "issue", "broken"], "issue"),
        (["never", "always", "must"], "rule"),
    ] {
        if hints.iter().any(|hint| body.contains(hint)) {
            return kind;
        }
    }
    "fact"
}

fn authorize_remember(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    request: &RememberMemoryPayload,
) -> Result<()> {
    permit.scope()?;
    let body = &request.input;
    if !(50..=100_000).contains(&request.max_content_chars)
        || !(50..=50_000).contains(&request.chunk_target_chars)
        || body.content.len() > 2_000_000
        || body.hints.as_ref().is_some_and(|hints| hints.len() > 256)
        || body
            .importance
            .is_some_and(|importance| !importance.is_finite())
        || body.source_id.as_deref().is_some_and(|id| !valid_id(id))
        || body
            .idempotency_key
            .as_deref()
            .is_some_and(|id| !valid_id(id))
        || request.transcript.as_ref().is_some_and(|transcript| {
            transcript.content.len() > 2_000_000 || !valid_id(&transcript.harness)
        })
    {
        return Err(Error::Invalid("Invalid remember input".into()));
    }
    if let Some(transcript) = &request.transcript {
        if body.source_id.is_none() {
            return Err(Error::AuthorityChanged);
        }
        if let Some(captured) = &transcript.captured_at {
            timestamp(captured)?;
        }
    }
    Ok(())
}

struct ReplayLookup<'a> {
    compartment: Option<i64>,
    visibility: &'a str,
    memory_scope: Option<&'a str>,
    source_type: &'a str,
}

fn stored_revisions(
    tx: &mut Tx<'_>,
    permit: &Permit,
    partition: &ReplayLookup<'_>,
    kind: &str,
    values: &[Value],
) -> Result<crate::Rows> {
    let scope = permit.scope()?;
    let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
    let index = crate::isolation_index_profile::active_index_in_tx(tx)?;
    let store = index.store_table();
    let mut params = vec![
        scope.agent_id.as_str().into(),
        text(scope.project.as_deref()),
        nullable_compartment(partition.compartment),
        partition.visibility.into(),
        text(partition.memory_scope),
        text(authority.user_id()),
        Value::Integer(i64::from(authority.uses_agent_audience())),
        partition.source_type.into(),
    ];
    params.extend_from_slice(values);
    let predicate = match kind {
        "key" => "m.idempotency_key=?9 AND (?6 IS NULL OR m.author_user_id IS ?6)",
        "chunks" => {
            "m.source_type='chunk' AND substr(m.idempotency_key,1,length(?9)+7)=?9||':chunk:' AND (?6 IS NULL OR m.author_user_id IS ?6)"
        }
        "source" => "m.source_id=?9 AND m.source_type=?8",
        "hash" => "m.content_hash IN (SELECT value FROM json_each(?9))",
        _ => return Err(Error::Invalid("Invalid remember lookup".into())),
    };
    let labels = if let Some(audience) = authority.audience_user() {
        params.push(text(audience));
        let labels = crate::read_scope::in_flight_classification_labels_sql(
            "m",
            &crate::read_scope::ClassificationColumns::default(),
            None,
        )?;
        format!(
            " AND NOT EXISTS(SELECT 1 FROM json_each({labels}) label WHERE NOT EXISTS(SELECT 1 FROM classification_audience ca WHERE ca.classification_id=label.value AND ((ca.principal_kind='user' AND ca.principal_id=?10) OR (ca.principal_kind='group' AND ca.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?10)))))"
        )
    } else {
        String::new()
    };
    let limit = if kind == "chunks" {
        MAX_MEMORY_BATCH + 1
    } else {
        1
    };
    tx.query(&format!("SELECT m.id,m.content,m.type,m.tags,m.pinned,m.importance,m.version,m.source_id,m.idempotency_key,m.content_hash,
        EXISTS(SELECT 1 FROM {store} e WHERE e.source_type='memory' AND e.source_id=m.id AND e.agent_id=m.agent_id AND e.compartment_id IS m.compartment_id
          AND e.content_hash IN (m.content_hash,m.content_hash||':'||m.scope) AND typeof(e.vector)='blob' AND e.dimensions>0 AND length(e.vector)=4*e.dimensions) AS embedded
        FROM memories m WHERE m.agent_id=?1 AND m.project IS ?2 AND m.compartment_id IS ?3 AND COALESCE(m.visibility,'global')=?4 AND m.scope IS ?5
          AND (COALESCE(m.visibility,'global')='global' OR ?7 OR m.author_user_id IS ?6) AND m.is_deleted=0
          AND {predicate}{labels} ORDER BY m.id LIMIT {limit}"),Params::Positional(&params))
}

fn opaque_author_replay(
    tx: &mut Tx<'_>,
    permit: &Permit,
    partition: &ReplayLookup<'_>,
    key: &str,
) -> Result<Option<MemoryRevision>> {
    let scope = permit.scope()?;
    let Some(user) = permit.principal().and_then(|principal| principal.user_id()) else {
        return Ok(None);
    };
    let prior=tx.query("SELECT id FROM memories WHERE agent_id=?1 AND project IS ?2 AND COALESCE(visibility,'global')=?3 AND scope IS ?4
        AND idempotency_key=?5 AND author_user_id IS ?6 AND is_deleted=0 ORDER BY id LIMIT 1",Params::Positional(&[
        scope.agent_id.as_str().into(),text(scope.project.as_deref()),partition.visibility.into(),text(partition.memory_scope),key.into(),user.into(),
    ]))?;
    Ok(row_text(&prior, "id").map(|id| MemoryRevision {
        id: id.into(),
        version: 0,
        embedded: false,
        content: None,
        r#type: None,
        tags: None,
        pinned: None,
        importance: None,
    }))
}

pub(crate) fn revision(rows: &crate::Rows, index: usize) -> Result<MemoryRevision> {
    let col = |key| rows.value(index, key);
    let get = |key| col(key).and_then(Value::as_str).map(str::to_owned);
    Ok(MemoryRevision {
        id: get("id").ok_or_else(|| Error::Invalid("Memory row has no id".into()))?,
        version: col("version")
            .and_then(Value::as_i64)
            .and_then(|n| u64::try_from(n).ok())
            .ok_or_else(|| Error::Invalid("Memory row has no version".into()))?,
        embedded: col("embedded").and_then(Value::as_i64) == Some(1),
        content: get("content"),
        r#type: get("type"),
        tags: get("tags"),
        pinned: col("pinned").and_then(Value::as_i64).map(|n| n != 0),
        importance: match col("importance") {
            Some(Value::Real(n)) => Some(*n),
            Some(Value::Integer(n)) => Some(*n as f64),
            _ => None,
        },
    })
}

fn attach_remember_transcript(
    tx: &mut Tx<'_>,
    permit: &Permit,
    key: &str,
    transcript: &RememberTranscript,
    author: &DomainWriteAuthor,
) -> Result<()> {
    let content = transcript.content.trim();
    if content.is_empty() {
        return Ok(());
    }
    let scope = permit.scope()?;
    let canonical_key = key.strip_prefix("session:").unwrap_or(key);
    let captured = transcript
        .captured_at
        .as_deref()
        .map(timestamp)
        .transpose()?;
    let deletion = tx.query("SELECT d.generation, d.project, d.blocked, d.phase, d.watermark, d.opened_at,
        EXISTS(SELECT 1 FROM session_transcript_deleted_prefixes p WHERE p.agent_id=d.agent_id AND p.session_key IN (?2,'session:'||?2)) AS has_deleted_prefix
        FROM session_transcript_deletions d WHERE d.agent_id=?1 AND d.session_key IN (?2,'session:'||?2)",
        Params::Positional(&[scope.agent_id.as_str().into(), canonical_key.into()]))?;
    let generation = transcript.generation.unwrap_or(0);
    let admitted = if deletion.is_empty() {
        generation == 0
    } else {
        deletion.rows.len() == 1
            && transcript.generation.is_some()
            && row_int(&deletion, "generation").and_then(|n| u64::try_from(n).ok())
                == Some(generation)
            && row_text(&deletion, "project") == scope.project.as_deref()
            && row_int(&deletion, "blocked") == Some(0)
            && row_text(&deletion, "phase") == Some("complete")
            && row_int(&deletion, "has_deleted_prefix") == Some(0)
            && captured.as_deref().is_some_and(|time| {
                row_text(&deletion, "watermark").is_some_and(|watermark| time > watermark)
                    && row_text(&deletion, "opened_at").is_some_and(|opened| time >= opened)
            })
    };
    if !admitted {
        return Ok(());
    }
    let compartment = write_compartment(tx, permit, Some(key), scope.compartment_id)?;
    let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
    let allow_move = authority.allowed_projects().is_none()
        && (authority.local()
            || authority.has(crate::isolation_contract::IsolationPermission::Admin));
    let captured = captured.as_deref().unwrap_or(permit.now());
    let head = tx.query("SELECT turn_storage,turn_revision,turn_staging,content_hash,turn_storage=0 AND octet_length(content)>0 AS whole_text,turn_storage=2 AND turn_revision=0 AS unpublished,
        (?3 OR project IS ?4) AND (speaker_user_id IS NULL OR speaker_user_id=?5) AS permitted FROM session_transcripts WHERE agent_id=?1 AND session_key=?2",
        Params::Positional(&[scope.agent_id.as_str().into(),key.into(),Value::Integer(i64::from(allow_move)),text(scope.project.as_deref()),text(author.user_id.as_deref())]))?;
    if row_int(&head, "whole_text") != Some(1) {
        if row_int(&head, "unpublished") == Some(0) && row_int(&head, "permitted") != Some(1) {
            return Err(foreign_transcript());
        }
        let staged = transcript
            .staged
            .as_ref()
            .filter(|staged| staged.generation == generation)
            .ok_or(Error::TranscriptStageRequired)?;
        publish_staged_transcript(tx, &scope.agent_id, key, &head, staged, captured)?;
        tx.execute(
            "UPDATE session_transcripts SET harness=?3,project=COALESCE(?4,project),compartment_id=?5,speaker_user_id=COALESCE(speaker_user_id,?6) WHERE agent_id=?1 AND session_key=?2",
            Params::Positional(&[scope.agent_id.as_str().into(),key.into(),transcript.harness.as_str().into(),text(scope.project.as_deref()),nullable_compartment(compartment),text(author.user_id.as_deref())]),
        )?;
        return Ok(());
    }
    let result = tx.query("INSERT INTO session_transcripts(session_key,content,harness,project,agent_id,created_at,updated_at,content_hash,speaker_user_id,compartment_id)
        VALUES(?1,?2,?3,?4,?5,?6,?6,?7,?8,?9)
        ON CONFLICT(agent_id,session_key) DO UPDATE SET content=excluded.content,harness=excluded.harness,content_hash=excluded.content_hash,
        updated_at=CASE WHEN session_transcripts.content IS excluded.content THEN session_transcripts.updated_at ELSE excluded.updated_at END,
        completed_at=CASE WHEN session_transcripts.content IS excluded.content THEN session_transcripts.completed_at ELSE NULL END,
        speaker_user_id=COALESCE(session_transcripts.speaker_user_id,excluded.speaker_user_id),compartment_id=excluded.compartment_id,
        project=COALESCE(excluded.project,session_transcripts.project)
        WHERE (?10 OR session_transcripts.project IS excluded.project) AND (session_transcripts.speaker_user_id IS NULL OR session_transcripts.speaker_user_id=excluded.speaker_user_id)
        RETURNING session_key",Params::Positional(&[key.into(),content.into(),transcript.harness.as_str().into(),text(scope.project.as_deref()),
        scope.agent_id.as_str().into(),captured.into(),sha256(content).into(),text(author.user_id.as_deref()),nullable_compartment(compartment),Value::Integer(i64::from(allow_move))]))?;
    if result.is_empty() {
        return Err(foreign_transcript());
    }
    Ok(())
}

fn foreign_transcript() -> Error {
    Error::Conflict("this session's transcript belongs to another project".into())
}

fn publish_staged_transcript(
    tx: &mut Tx<'_>,
    agent: &str,
    key: &str,
    head: &crate::Rows,
    staged: &StagedTranscript,
    at: &str,
) -> Result<()> {
    let size = |n: u64| {
        i64::try_from(n).map_err(|_| Error::Invalid("Invalid staged transcript size".into()))
    };
    let revision = size(staged.revision)?;
    let progress = format!("{}:{}", staged.token, staged.batch_count);
    if row_int(head, "turn_storage") != Some(1) && row_int(head, "unpublished") != Some(1)
        || row_int(head, "turn_revision") != Some(revision)
        || row_text(head, "turn_staging") != Some(progress.as_str())
    {
        return Err(Error::TranscriptStageRequired);
    }
    if staged.batch_count == 0 {
        tx.execute(
            "UPDATE session_transcripts SET turn_staging=NULL WHERE agent_id=? AND session_key=?",
            Params::Positional(&[agent.into(), key.into()]),
        )?;
        return Ok(());
    }
    let hash = sha256(&format!(
        "{}\0{}",
        row_text(head, "content_hash").unwrap_or_default(),
        staged.change
    ));
    tx.execute(
        "UPDATE session_transcripts SET turn_storage=1,turn_revision=?3,turn_staging=NULL,turn_canceled=0,turn_count=?4,content_bytes=?5,content_hash=?6,updated_at=?7,completed_at=NULL WHERE agent_id=?1 AND session_key=?2",
        Params::Positional(&[agent.into(),key.into(),(revision + 1).into(),size(staged.turn_count)?.into(),size(staged.bytes)?.into(),hash.into(),at.into()]),
    )?;
    Ok(())
}

fn remember(
    tx: &mut Tx<'_>,
    permit: &Permit,
    request: &RememberMemoryPayload,
) -> Result<MemorySaved> {
    use crate::normalization::normalize_and_hash_content;
    let input = &request.input;
    let scope = permit.scope()?;
    let author = author(permit)?;
    let (body, critical, prefix_tags) = prefix(&input.content);
    if body.is_empty() {
        return Err(Error::Invalid("content is required".into()));
    }
    let tags = match &input.tags {
        Some(value) => tags(value.as_ref()),
        None => prefix_tags,
    };
    let importance = input.importance.unwrap_or(if critical { 1.0 } else { 0.8 });
    let pinned = input.pinned.unwrap_or(critical);
    let source_type = input.source_type.as_deref().unwrap_or("manual");
    let source = input.source_id.as_deref();
    let key = input.idempotency_key.as_deref();
    let chunked = input.structured.is_none() && chars(body) > request.max_content_chars as usize;
    if chunked && request.supersede.is_some() {
        return Err(Error::Invalid(
            "supersedes cannot be combined with oversized content (auto-chunking)".into(),
        ));
    }
    let planned: Vec<_> = (if chunked {
        chunks(body, request.chunk_target_chars as usize)
    } else {
        vec![body.to_owned()]
    })
    .into_iter()
    .map(normalize_and_hash_content)
    .filter(|item| !item.storage_content.is_empty())
    .collect();
    if planned.is_empty() || planned.len() > MAX_MEMORY_BATCH {
        return Err(Error::Invalid("Invalid remember chunk count".into()));
    }
    crate::agent_removal::register_legacy_agent_in_tx(tx, scope, permit.now())?;
    let hashes: Vec<_> = planned
        .iter()
        .map(|part| part.content_hash.as_str())
        .collect();
    let comp = write_compartment(tx, permit, source, scope.compartment_id)?;
    let lookup = ReplayLookup {
        compartment: comp,
        visibility: visibility(input),
        memory_scope: input.scope.as_deref(),
        source_type,
    };
    let mut saved = MemorySaved {
        memories: Vec::new(),
        deduplicated: false,
        group_id: None,
        hints_written: Some(0),
        structured: Some(input.structured.is_some()),
        replay_mismatch: None,
        superseded: None,
    };
    if let Some(key) = key {
        let rows = stored_revisions(tx, permit, &lookup, "chunks", &[key.into()])?;
        if !rows.is_empty() {
            if !chunked {
                return Err(Error::Conflict(
                    "idempotencyKey already used for chunked content".into(),
                ));
            }
            let group = rows
                .first("source_id")
                .and_then(Value::as_str)
                .ok_or_else(|| Error::Conflict("Missing chunk group".into()))?;
            let conflict = || {
                Error::Conflict("idempotencyKey already used for different chunked content".into())
            };
            if rows.len() != planned.len() {
                return Err(conflict());
            }
            let mut by_index = std::collections::BTreeMap::new();
            let key_prefix = format!("{key}:chunk:");
            for index in 0..rows.len() {
                let pos = rows
                    .value(index, "idempotency_key")
                    .and_then(Value::as_str)
                    .and_then(|key| key.strip_prefix(&key_prefix))
                    .and_then(|i| i.parse::<usize>().ok())
                    .and_then(|i| i.checked_sub(1))
                    .ok_or_else(conflict)?;
                if hashes.get(pos).copied()
                    != rows.value(index, "content_hash").and_then(Value::as_str)
                    || rows.value(index, "source_id").and_then(Value::as_str) != Some(group)
                    || by_index.insert(pos, revision(&rows, index)?).is_some()
                {
                    return Err(conflict());
                }
            }
            saved.memories = by_index.into_values().collect();
            saved.group_id = Some(group.to_owned());
            saved.deduplicated = true;
            return Ok(saved);
        }
    }
    if chunked
        && let Some(key) = key
        && !stored_revisions(tx, permit, &lookup, "key", &[key.into()])?.is_empty()
    {
        return Err(Error::Conflict(
            "idempotencyKey already used for non-chunk content".into(),
        ));
    }
    let mut replay = None;
    if !chunked {
        if let Some(source) = source {
            let rows = stored_revisions(tx, permit, &lookup, "source", &[source.into()])?;
            if !rows.is_empty() {
                replay = Some((revision(&rows, 0)?, false));
            }
        }
        if replay.is_none()
            && let Some(key) = key
        {
            let rows = stored_revisions(tx, permit, &lookup, "key", &[key.into()])?;
            if !rows.is_empty() {
                replay = Some((revision(&rows, 0)?, true));
            } else if let Some(prior) = opaque_author_replay(tx, permit, &lookup, key)? {
                saved.memories.push(prior);
                saved.deduplicated = true;
                return Ok(saved);
            }
        }
    }
    if replay.is_none() {
        let rows = stored_revisions(tx, permit, &lookup, "hash", &[json_param(&hashes)?])?;
        if chunked
            && (!rows.is_empty()
                || hashes
                    .iter()
                    .collect::<std::collections::BTreeSet<_>>()
                    .len()
                    != hashes.len())
        {
            return Err(Error::Conflict(
                "chunk content already exists for this agent and scope".into(),
            ));
        }
        if !rows.is_empty() {
            replay = Some((revision(&rows, 0)?, false));
        }
    }
    if let Some((memory, idempotent)) = replay {
        if idempotent {
            let part = &planned[0];
            let typ = input
                .memory_type
                .as_deref()
                .unwrap_or_else(|| infer_kind(&part.storage_content));
            saved.replay_mismatch = (memory.r#type.as_deref() != Some(typ)
                || memory.tags != tags
                || memory.pinned != Some(pinned)
                || memory.importance != Some(importance)
                || memory.content.as_ref() != Some(&part.storage_content))
            .then_some(true);
        } else {
            remember_metadata(tx, permit, input, &memory.id, comp, false)?;
            crate::isolation_shards::synchronize_fts_writes_in_tx(tx)?;
        }
        saved.memories.push(memory);
        saved.deduplicated = true;
        return Ok(saved);
    }
    if chunked {
        saved.group_id = Some(match (source, key) {
            (Some(source), _) => source.to_owned(),
            (_, Some(key)) => format!(
                "chunk-group:{}",
                &sha256(&format!(
                    "{}\0{}\0{}\0{}",
                    scope.agent_id,
                    visibility(input),
                    input.scope.as_deref().unwrap_or("__NULL__"),
                    key
                ))[..32]
            ),
            _ => memory_ids(tx, 1)?
                .pop()
                .ok_or_else(|| Error::Invalid("Cannot allocate group id".into()))?,
        });
    }
    let ids = memory_ids(tx, planned.len())?;
    let mut row = input.clone();
    row.importance = Some(importance);
    row.pinned = Some(pinned);
    row.why = Some(
        input
            .why
            .as_deref()
            .unwrap_or(if pinned {
                "explicit-critical"
            } else {
                "explicit"
            })
            .to_owned(),
    );
    row.tags = Some(tags.map(RememberTags::Text));
    row.source_type = Some(if chunked { "chunk" } else { source_type }.to_owned());
    if chunked {
        row.source_id.clone_from(&saved.group_id);
    }
    let mut item = MemoryInsert {
        id: String::new(),
        input: Box::new(row),
        author: author.clone(),
        evidence: Vec::new(),
        content_hash: String::new(),
        normalized_content: None,
        extraction_status: None,
        embedding_model: None,
        extraction_model: None,
        updated_by: None,
        memory_kind: Some("episodic".into()),
        evidence_meta: None,
    };
    for (pos, (id, part)) in ids.into_iter().zip(planned).enumerate() {
        item.id = id;
        item.input.memory_type = Some(
            input
                .memory_type
                .as_deref()
                .unwrap_or_else(|| infer_kind(&part.storage_content))
                .to_owned(),
        );
        item.input.content = part.storage_content;
        if chunked {
            item.input.idempotency_key = key.map(|key| format!("{key}:chunk:{}", pos + 1));
        }
        item.content_hash = part.content_hash;
        item.normalized_content = Some(if part.normalized_content.is_empty() {
            part.hash_basis
        } else {
            part.normalized_content
        });
        saved
            .memories
            .push(insert_row(tx, permit, &item, comp, "memory.created")?);
        *saved.hints_written.get_or_insert(0) +=
            remember_metadata(tx, permit, &item.input, &item.id, comp, true)?;
    }
    if let Some(supersede) = &request.supersede {
        saved.superseded = Some(remember_supersede(
            tx,
            permit,
            supersede,
            &saved.memories[0].id,
            comp,
            input,
        )?);
    }
    if let (Some(source), Some(transcript)) = (source, request.transcript.as_ref()) {
        attach_remember_transcript(tx, permit, source, transcript, &author)?;
    }
    crate::isolation_shards::synchronize_fts_writes_in_tx(tx)?;
    Ok(saved)
}

fn remember_supersede(
    tx: &mut Tx<'_>,
    permit: &Permit,
    supersede: &RememberSupersede,
    target: &str,
    compartment: Option<i64>,
    input: &MemoryInput,
) -> Result<String> {
    let writer = author(permit)?;
    let changed_by = writer
        .user_id
        .as_deref()
        .or(input.who.as_deref())
        .unwrap_or("daemon");
    let result = supersede_transition(
        tx,
        permit,
        &SupersedeMemoryPayload {
            changed_by: changed_by.into(),
            memory_id: supersede.memory.id.clone(),
            superseded_by: target.into(),
            reason: supersede.reason.clone(),
        },
        Some((compartment, supersede.memory.version)),
        None,
    )?;
    match result.status.as_str() {
        "superseded" => Ok(result.status),
        "supersede_narrows_audience" | "version_conflict" => Err(Error::Conflict(format!(
            "supersedes target rejected: {}",
            result.status
        ))),
        "already_superseded" | "already_superseded_by_other" => Err(Error::Invalid(
            "supersedes target rejected: already superseded by another memory".into(),
        )),
        "scope_mismatch" => Err(Error::Invalid(
            "supersedes target rejected: scope_mismatch".into(),
        )),
        _ => Err(Error::Invalid(
            "supersedes target rejected: not_found".into(),
        )),
    }
}

fn invalidate_memory_derivatives(
    tx: &mut Tx<'_>,
    permit: &Permit,
    id: &str,
    preserve_pinned: bool,
) -> Result<()> {
    tx.execute(
        "UPDATE memories SET stale_at=?1 WHERE agent_id=?2 AND is_deleted=0 AND stale_at IS NULL
        AND (?3=0 OR pinned=0) AND id IN (SELECT derived_memory_id FROM derived_memory_sources
            WHERE agent_id=?2 AND source_kind='memory' AND source_id=?4)",
        Params::Positional(&[
            permit.now().into(),
            permit.scope()?.agent_id.as_str().into(),
            Value::Integer(i64::from(preserve_pinned)),
            id.into(),
        ]),
    )?;
    Ok(())
}

fn fetch_mutation_row(
    tx: &mut Tx<'_>,
    permit: &Permit,
    id: &str,
    exact: bool,
) -> Result<crate::Rows> {
    let scope = permit.scope()?;
    mutation_rows(
        tx,
        permit.principal(),
        id,
        &MutationFilter {
            agent_id: Some(&scope.agent_id),
            project: Some(scope.project.as_deref()),
            compartment_id: exact.then_some(scope.compartment_id),
        },
        "m.*",
    )
}

struct MutationFilter<'a> {
    agent_id: Option<&'a str>,
    project: Option<Option<&'a str>>,
    compartment_id: Option<Option<i64>>,
}

fn admitted_mutation_row(tx: &mut Tx<'_>, permit: &Permit, id: &str) -> Result<crate::Rows> {
    match permit.take_admitted_memory(id) {
        Some(row) => Ok(row),
        None => fetch_mutation_row(tx, permit, id, true),
    }
}

pub(crate) fn resolve_mutation_scope_in_tx(
    tx: &mut Tx<'_>,
    authority: &crate::isolation_authorization::Authority,
    id: &str,
    agent_id: Option<&str>,
    project: Option<&str>,
) -> Result<Option<DomainScope>> {
    Ok(
        resolve_mutation_object_in_tx(tx, authority, id, agent_id, project, false)?
            .map(|(scope, _)| scope),
    )
}

pub(crate) fn resolve_mutation_object_in_tx(
    tx: &mut Tx<'_>,
    authority: &crate::isolation_authorization::Authority,
    id: &str,
    agent_id: Option<&str>,
    project: Option<&str>,
    include_memory: bool,
) -> Result<Option<(DomainScope, crate::Rows)>> {
    let row = mutation_rows(
        tx,
        Some(authority),
        id,
        &MutationFilter {
            agent_id,
            project: project.map(Some),
            compartment_id: None,
        },
        if include_memory {
            "m.*"
        } else {
            "m.agent_id,m.project,m.compartment_id"
        },
    )?;
    let Some(agent_id) = row_text(&row, "agent_id") else {
        return Ok(None);
    };
    let scope = DomainScope {
        agent_id: agent_id.into(),
        project: row_text(&row, "project").map(str::to_owned),
        compartment_id: row_int(&row, "compartment_id"),
        session_key: None,
    };
    Ok(Some((scope, row)))
}

fn mutation_rows(
    tx: &mut Tx<'_>,
    actor: Option<&crate::isolation_authorization::Authority>,
    id: &str,
    filter: &MutationFilter<'_>,
    columns: &str,
) -> Result<crate::Rows> {
    let audience = actor.and_then(|actor| actor.audience_user());
    let author = actor.and_then(|actor| actor.user_id());
    let agent_audience = actor.is_none_or(|actor| actor.uses_agent_audience());
    let organization_member =
        actor.is_some_and(|actor| actor.organization_mode() && actor.user_id().is_some());
    let labels = if audience.is_some() {
        crate::read_scope::in_flight_classification_labels_sql(
            "m",
            &crate::read_scope::ClassificationColumns::default(),
            None,
        )?
    } else {
        "'[]'".into()
    };
    tx.query(&format!("SELECT {columns} FROM memories m WHERE m.id=?1 AND length(trim(m.agent_id))>0 AND (?2 IS NULL OR m.agent_id=?2)
        AND (NOT ?8 OR m.project IS ?3) AND (NOT ?7 OR m.compartment_id IS ?4)
        AND (CASE WHEN ?10 THEN COALESCE(m.visibility,'global') <> 'archived'
          ELSE COALESCE(m.visibility,'global') IN ('global','project') OR ?5 OR m.author_user_id IS ?9 END)
        AND NOT EXISTS (SELECT 1 FROM (
          SELECT value AS classification_id FROM json_each({labels})
          UNION ALL SELECT classification_id FROM compartment_members WHERE ?10 AND compartment_id=m.compartment_id
        ) label WHERE NOT EXISTS (SELECT 1 FROM classification_audience a
          WHERE a.classification_id=label.classification_id AND ((a.principal_kind='user' AND a.principal_id=?6)
          OR (a.principal_kind='group' AND a.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?6)))))"), Params::Positional(&[
        id.into(),text(filter.agent_id),text(filter.project.flatten()),nullable_compartment(filter.compartment_id.flatten()),
        i64::from(agent_audience).into(),text(audience.flatten()),i64::from(filter.compartment_id.is_some()).into(),
        i64::from(filter.project.is_some()).into(),text(author),i64::from(organization_member).into(),
    ]))
}

fn row_text<'a>(rows: &'a crate::Rows, column: &str) -> Option<&'a str> {
    rows.first(column).and_then(Value::as_str)
}

fn row_int(rows: &crate::Rows, column: &str) -> Option<i64> {
    rows.first(column).and_then(Value::as_i64)
}

fn mutation_result(id: &str, rows: &crate::Rows, status: &str) -> MemoryMutationResult {
    MemoryMutationResult {
        status: status.into(),
        memory_id: id.into(),
        current_version: row_int(rows, "version").and_then(|v| u64::try_from(v).ok()),
        new_version: None,
        duplicate_memory_id: None,
        content_changed: None,
        embedded: None,
        superseded_by: None,
    }
}

fn mutated(result: &mut MemoryMutationResult) {
    result.new_version = result.current_version.map(|v| v + 1);
}

fn condition_matches(condition: &MemoryCondition, row: &crate::Rows) -> bool {
    condition
        .version
        .is_none_or(|v| i64::try_from(v).ok() == row_int(row, "version"))
}

fn history_name(event: &HistoryEvent) -> &'static str {
    match event {
        HistoryEvent::Created => "created",
        HistoryEvent::Updated => "updated",
        HistoryEvent::Deleted => "deleted",
        HistoryEvent::Recovered => "recovered",
        HistoryEvent::Superseded => "superseded",
        HistoryEvent::Archived => "archived",
    }
}

pub(crate) fn store_history(
    tx: &mut Tx<'_>,
    permit: &Permit,
    entry: &MemoryHistory,
    event: &str,
) -> Result<ChangedRows> {
    store_history_at(tx, permit, entry, event, permit.scope()?.compartment_id)
}

fn store_history_at(
    tx: &mut Tx<'_>,
    permit: &Permit,
    entry: &MemoryHistory,
    event: &str,
    compartment: Option<i64>,
) -> Result<ChangedRows> {
    let scope = permit.scope()?;
    let wrote = tx.query("INSERT INTO memory_history(id,memory_id,event,old_content,new_content,changed_by,reason,metadata,created_at,
        actor_type,session_id,request_id,agent_id,compartment_id,dreaming_pass_id)
        SELECT lower(hex(randomblob(16))),id,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,agent_id,compartment_id,?12 FROM memories
        WHERE id=?1 AND agent_id=?13 AND project IS ?14 AND compartment_id IS ?15 RETURNING id", Params::Positional(&[
        entry.memory_id.as_str().into(),event.into(),text(entry.old_content.as_deref()),text(entry.new_content.as_deref()),entry.changed_by.as_str().into(),
        entry.reason.as_deref().unwrap_or(event).into(),text(entry.metadata.as_deref()),permit.now().into(),text(entry.actor_type.as_deref()),
        text(entry.session_id.as_deref()),text(entry.request_id.as_deref()),text(entry.pass_id.as_deref()),scope.agent_id.as_str().into(),
        text(scope.project.as_deref()),nullable_compartment(compartment),
    ]))?;
    if wrote.is_empty() {
        return Err(Error::Invalid("history_memory_scope_missing".into()));
    }
    let fallback = author(permit).unwrap_or(DomainWriteAuthor {
        user_id: None,
        credential: "system".into(),
    });
    audit_memory(
        tx,
        permit,
        entry.author.as_ref().unwrap_or(&fallback),
        &format!("memory.{event}"),
        &entry.memory_id,
    )?;
    Ok(ChangedRows { changed: 1 })
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceRepairAudit {
    pub repair_action: String,
    pub audit: JobRepairAudit,
    pub affected: u64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub audit_request_id: Option<String>,
}

pub(crate) fn workspace_repair_audit(
    tx: &mut Tx<'_>,
    now: &str,
    input: &WorkspaceRepairAudit,
) -> Result<ChangedRows> {
    let now = timestamp(now)?;
    let actor_type = match input.audit.actor_type {
        JobRepairActor::Operator => "operator",
        JobRepairActor::Agent => "agent",
        JobRepairActor::Daemon => "daemon",
    };
    let rows = tx.execute("INSERT INTO memory_history(id,memory_id,event,changed_by,reason,metadata,created_at,actor_type,request_id)
        VALUES(lower(hex(randomblob(16))),'system','none',?1,?2,json_object('repairAction',?3,'affected',?4,'message',?5),?6,?7,?8)",Params::Positional(&[
        input.audit.actor.as_str().into(),input.audit.reason.as_str().into(),input.repair_action.as_str().into(),
        i64::try_from(input.affected).map_err(|_| Error::Invalid("Invalid repair count".into()))?.into(),
        input.message.as_str().into(),now.into(),actor_type.into(),text(input.audit_request_id.as_deref()),
    ]))?;
    Ok(ChangedRows {
        changed: rows.changes as u32,
    })
}

fn append_history(tx: &mut Tx<'_>, permit: &Permit, entry: &MemoryHistory) -> Result<ChangedRows> {
    if fetch_mutation_row(tx, permit, &entry.memory_id, true)?.is_empty() {
        return Err(Error::Invalid("history_memory_scope_missing".into()));
    }
    store_history(tx, permit, entry, history_name(&entry.event))
}

fn history(
    id: &str,
    event: HistoryEvent,
    changed_by: &str,
    reason: Option<&str>,
    metadata: serde_json::Value,
) -> MemoryHistory {
    MemoryHistory {
        memory_id: id.into(),
        event,
        old_content: None,
        new_content: None,
        reason: reason.map(str::to_owned),
        changed_by: changed_by.into(),
        author: None,
        pass_id: None,
        session_id: None,
        request_id: None,
        actor_type: None,
        metadata: Some(metadata.to_string()),
    }
}

fn authorize_condition(
    permit: &Permit,
    id: &str,
    changed_by: &str,
    reason: Option<&str>,
) -> Result<()> {
    permit.scope()?;
    if !valid_id(id) || !valid_id(changed_by) || reason.is_some_and(|r| !valid_id(r)) {
        return Err(Error::Invalid("Invalid memory mutation".into()));
    }
    Ok(())
}

fn authorize_forget(_: &mut Tx<'_>, permit: &Permit, input: &ForgetMemoryPayload) -> Result<()> {
    authorize_condition(
        permit,
        &input.memory.id,
        &input.changed_by,
        Some(&input.reason),
    )
}

pub(crate) fn forget(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ForgetMemoryPayload,
) -> Result<MemoryMutationResult> {
    forget_with_audit(tx, permit, input, None)
}

pub(crate) fn forget_from_parent(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ParentForgetMemory,
) -> Result<MemoryMutationResult> {
    authorize_forget(tx, permit, &input.mutation)?;
    forget_with_audit(tx, permit, &input.mutation, Some(&input.audit))
}

fn apply_parent_audit(
    tx: &mut Tx<'_>,
    permit: &Permit,
    entry: &mut MemoryHistory,
    context: Option<&ParentMutationAudit>,
) -> Result<()> {
    let Some(context) = context else {
        return Ok(());
    };
    if let Some(pass) = &context.pass_id {
        crate::isolation_classifications::check_memory_pass_in_tx(
            tx,
            &entry.memory_id,
            &permit.scope()?.agent_id,
            pass,
        )?;
    }
    if let Some(writer) = &context.author {
        let actual = author(permit)?;
        if !permit.principal().is_some_and(|p| p.local())
            && (actual.user_id != writer.user_id || actual.credential != writer.credential)
        {
            return Err(Error::AuthorityChanged);
        }
    }
    entry.author.clone_from(&context.author);
    entry.pass_id.clone_from(&context.pass_id);
    entry.actor_type.clone_from(&context.actor_type);
    entry.session_id.clone_from(&context.session_id);
    entry.request_id.clone_from(&context.request_id);
    Ok(())
}

fn forget_with_audit(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ForgetMemoryPayload,
    audit: Option<&ParentMutationAudit>,
) -> Result<MemoryMutationResult> {
    let id = &input.memory.id;
    let row = admitted_mutation_row(tx, permit, id)?;
    let mut result = mutation_result(id, &row, "deleted");
    let force = input.force == Some(true);
    if row.is_empty() {
        result.status = "not_found".into();
    } else if row_int(&row, "is_deleted") == Some(1) {
        result.status = "already_deleted".into();
    } else if !condition_matches(&input.memory, &row) {
        result.status = "version_conflict".into();
    } else if row_int(&row, "pinned") == Some(1) && !force {
        result.status = "pinned_requires_force".into();
    } else if row_int(&row, "pinned") == Some(1)
        && (permit.principal().is_none()
            || audit.is_some_and(|audit| audit.actor_type.as_deref() == Some("pipeline")))
    {
        result.status = "autonomous_force_denied".into();
    } else {
        let mut entry = history(
            id,
            HistoryEvent::Deleted,
            &input.changed_by,
            Some(&input.reason),
            serde_json::json!({"force":force,"ifVersion":input.memory.version}),
        );
        entry.old_content = row_text(&row, "content").map(str::to_owned);
        apply_parent_audit(tx, permit, &mut entry, audit)?;
        settle_forget(
            tx,
            permit,
            &entry,
            input.preserve_pinned_derived == Some(true),
        )?;
        mutated(&mut result);
    }
    Ok(result)
}

fn settle_forget(
    tx: &mut Tx<'_>,
    permit: &Permit,
    entry: &MemoryHistory,
    preserve_pinned_derived: bool,
) -> Result<()> {
    let id = entry.memory_id.as_str();
    tx.execute("UPDATE memories SET is_deleted=1,deleted_at=?2,updated_at=?2,updated_by=?3,version=version+1 WHERE id=?1", Params::Positional(&[id.into(),permit.now().into(),entry.changed_by.as_str().into()]))?;
    tx.execute("UPDATE memory_jobs SET status='dead',result=json_object('cancelled','memory_forgotten'),error='Source memory forgotten',failed_at=?2,updated_at=?2
        WHERE memory_id=?1 AND job_type='extract' AND status IN ('pending','leased')", Params::Positional(&[id.into(),permit.now().into()]))?;
    invalidate_memory_derivatives(tx, permit, id, preserve_pinned_derived)?;
    store_history(tx, permit, entry, "deleted")?;
    Ok(())
}

fn authorize_recover(_: &mut Tx<'_>, permit: &Permit, input: &RecoverMemoryPayload) -> Result<()> {
    authorize_condition(
        permit,
        &input.memory.id,
        &input.changed_by,
        Some(&input.reason),
    )
}

fn recover(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RecoverMemoryPayload,
) -> Result<MemoryMutationResult> {
    let id = &input.memory.id;
    let row = admitted_mutation_row(tx, permit, id)?;
    let mut result = mutation_result(id, &row, "recovered");
    let recent = row_text(&row, "deleted_at")
        .and_then(|v| chrono::DateTime::parse_from_rfc3339(v).ok())
        .zip(chrono::DateTime::parse_from_rfc3339(permit.now()).ok())
        .is_some_and(|(then, now)| {
            now.signed_duration_since(then).num_milliseconds()
                <= i64::try_from(input.retention_window_ms).unwrap_or(i64::MAX)
        });
    if row.is_empty() {
        result.status = "not_found".into();
    } else if row_int(&row, "is_deleted") != Some(1) {
        result.status = "not_deleted".into();
    } else if !condition_matches(&input.memory, &row) {
        result.status = "version_conflict".into();
    } else if !recent {
        result.status = "retention_expired".into();
    } else {
        tx.execute("UPDATE memories SET is_deleted=0,deleted_at=NULL,updated_at=?2,updated_by=?3,version=version+1 WHERE id=?1", Params::Positional(&[id.as_str().into(),permit.now().into(),input.changed_by.as_str().into()]))?;
        let mut entry = history(
            id,
            HistoryEvent::Recovered,
            &input.changed_by,
            Some(&input.reason),
            serde_json::json!({"ifVersion":input.memory.version,"retentionWindowMs":input.retention_window_ms}),
        );
        entry.new_content = row_text(&row, "content").map(str::to_owned);
        store_history(tx, permit, &entry, "recovered")?;
        mutated(&mut result);
    }
    Ok(result)
}

fn authorize_modify(_: &mut Tx<'_>, permit: &Permit, input: &ModifyMemoryPayload) -> Result<()> {
    authorize_condition(
        permit,
        &input.memory.id,
        &input.changed_by,
        Some(&input.reason),
    )?;
    if input.patch.pinned.is_some_and(|v| !matches!(v, 0 | 1))
        || input
            .patch
            .importance
            .is_some_and(|v| !(0.0..=1.0).contains(&v))
        || input
            .patch
            .content
            .as_ref()
            .is_some_and(|v| v.trim().is_empty() || chars(v) > MAX_MEMORY_BATCH * 8192)
        || input
            .embedding_vector
            .as_ref()
            .and_then(Option::as_ref)
            .is_some_and(|v| v.len() > 8192 || v.iter().any(|n| !n.is_finite()))
    {
        return Err(Error::Invalid("Invalid memory patch".into()));
    }
    Ok(())
}

fn delete_old_embeddings(tx: &mut Tx<'_>, permit: &Permit, id: &str) -> Result<()> {
    let scope = permit.scope()?;
    crate::memory_lineage::purge_memory_vectors(tx, &scope.agent_id, scope.compartment_id, id)?;
    Ok(())
}

fn modify(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ModifyMemoryPayload,
) -> Result<MemoryMutationResult> {
    let id = &input.memory.id;
    let row = admitted_mutation_row(tx, permit, id)?;
    let mut result = mutation_result(id, &row, "updated");
    let patch = &input.patch;
    let old_content = row_text(&row, "content");
    let content = patch.content.as_deref().filter(|c| Some(*c) != old_content);
    let kind = patch
        .r#type
        .as_deref()
        .filter(|s| Some(*s) != row_text(&row, "type"));
    if row.is_empty() {
        result.status = "not_found".into();
    } else if row_int(&row, "is_deleted") == Some(1) {
        result.status = "deleted".into();
    } else if !condition_matches(&input.memory, &row) {
        result.status = "version_conflict".into();
    }
    if result.status != "updated" {
        return Ok(result);
    }
    if content.is_some() || kind.is_some() {
        if row_text(&row, "memory_kind") == Some("episodic")
            || row_text(&row, "type") == Some("session_summary")
        {
            result.status = "episodic_content_immutable".into();
            return Ok(result);
        }
        if row_text(&row, "memory_kind") == Some("derived")
            && !tx
                .query(
                    "SELECT 1 FROM entity_attributes WHERE id=?1 AND memory_id=?1 AND agent_id=?2",
                    Params::Positional(&[
                        id.as_str().into(),
                        permit.scope()?.agent_id.as_str().into(),
                    ]),
                )?
                .is_empty()
        {
            result.status = "semantic_projection_content_immutable".into();
            return Ok(result);
        }
    }
    let mut fields = Vec::new();
    let mut values = Vec::new();
    let mut changed = Vec::new();
    let mut set = |field: &'static str, value: Value| {
        fields.push(format!("{field}=?"));
        values.push(value);
    };
    let mut new_hash = None;
    if let Some(c) = content {
        let normalized = crate::normalization::normalize_and_hash_content(c.to_owned());
        let (normalized, hash) = (
            patch
                .normalized_content
                .as_deref()
                .unwrap_or(&normalized.normalized_content),
            patch
                .content_hash
                .as_deref()
                .unwrap_or(&normalized.content_hash),
        );
        let scope = permit.scope()?;
        let match_ids = tx.query("SELECT id FROM memories WHERE id<>?1 AND agent_id=?2 AND project IS ?3 AND compartment_id IS ?4
           AND content_hash=?5 AND scope IS ?6 AND COALESCE(visibility,'global')=?7 AND is_deleted=0 LIMIT 1",Params::Positional(&[
            id.as_str().into(),scope.agent_id.as_str().into(),text(scope.project.as_deref()),nullable_compartment(scope.compartment_id),hash.into(),text(row_text(&row,"scope")),row_text(&row,"visibility").unwrap_or("global").into(),
        ]))?;
        if let Some(duplicate) = row_text(&match_ids, "id") {
            result.status = "duplicate_content_hash".into();
            if !fetch_mutation_row(tx, permit, duplicate, true)?.is_empty() {
                result.duplicate_memory_id = Some(duplicate.into());
            }
            return Ok(result);
        }
        set("content", c.into());
        set("normalized_content", normalized.into());
        set("content_hash", hash.into());
        set(
            "extraction_status",
            input
                .extraction_status_on_content_change
                .as_deref()
                .unwrap_or("none")
                .into(),
        );
        set(
            "extraction_model",
            text(
                input
                    .extraction_model_on_content_change
                    .as_ref()
                    .and_then(Option::as_deref),
            ),
        );
        if row_text(&row, "content_hash") != Some(hash) {
            set("embedding_model", Value::Null);
        }
        new_hash = Some(hash.to_owned());
        changed.push("content");
    }
    if let Some(k) = kind {
        set("type", k.into());
        changed.push("type");
    }
    if let Some(v) = patch
        .tags
        .as_ref()
        .filter(|v| v.as_deref() != row_text(&row, "tags"))
    {
        set("tags", text(v.as_deref()));
        changed.push("tags");
    }
    if let Some(v) = patch
        .importance
        .filter(|v| row.first("importance") != Some(&Value::Real(*v)))
    {
        set("importance", Value::Real(v));
        changed.push("importance");
    }
    if let Some(v) = patch.pinned.filter(|v| row_int(&row, "pinned") != Some(*v)) {
        set("pinned", v.into());
        changed.push("pinned");
    }
    if changed.is_empty() {
        result.status = "no_changes".into();
        return Ok(result);
    }
    set("updated_at", permit.now().into());
    set("updated_by", input.changed_by.as_str().into());
    values.push(id.as_str().into());
    tx.execute(&format!("UPDATE memories SET {},version=version+1,update_count=COALESCE(update_count,0)+1 WHERE id=?",fields.join(",")),Params::Positional(&values))?;
    mutated(&mut result);
    result.content_changed = Some(content.is_some());
    if let Some(hash) = new_hash {
        invalidate_memory_derivatives(tx, permit, id, false)?;
        if row_text(&row, "content_hash") != Some(hash.as_str()) {
            delete_old_embeddings(tx, permit, id)?;
        }
        if content.is_some() && input.embedding_vector.as_ref().is_some_and(Option::is_some) {
            result.embedded = Some(false);
        }
        if let (Some(version), Some(cfg), Some(vector)) = (
            result.new_version,
            input.embedding_config.as_ref(),
            input.embedding_vector.as_ref().and_then(Option::as_ref),
        ) && let Some(profile) = &cfg.profile
        {
            let settlement = apply_embedding(
                tx,
                permit,
                &ApplyMemoryEmbeddingPayload {
                    items: vec![EmbeddingUpdate {
                        memory: MemoryVersion {
                            id: id.clone(),
                            version,
                        },
                        content_hash: hash,
                        store_id: if cfg.index_generation.is_some() {
                            "embeddings_staging"
                        } else {
                            "embeddings"
                        }
                        .into(),
                        profile_id: profile.clone(),
                        model: cfg.model.clone(),
                        dimensions: Some(cfg.dimensions),
                        vector: vector.clone(),
                    }],
                },
            )?;
            if content.is_some() && cfg.index_generation.is_none() {
                result.embedded = Some(settlement.written == 1);
            }
        }
    }
    let mut entry = history(
        id,
        HistoryEvent::Updated,
        &input.changed_by,
        Some(&input.reason),
        serde_json::json!({"changedFields":changed,"ifVersion":input.memory.version,"contentChanged":content.is_some()}),
    );
    entry.old_content = old_content.map(str::to_owned);
    entry.new_content = content.or(old_content).map(str::to_owned);
    store_history(tx, permit, &entry, "updated")?;
    Ok(result)
}

fn authorize_supersede(
    _: &mut Tx<'_>,
    permit: &Permit,
    input: &SupersedeMemoryPayload,
) -> Result<()> {
    authorize_condition(
        permit,
        &input.memory_id,
        &input.changed_by,
        input.reason.as_deref(),
    )?;
    validate_ids(std::iter::once(input.superseded_by.as_str()))
}

fn same_scope(a: &crate::Rows, b: &crate::Rows) -> bool {
    ["agent_id", "project", "scope"]
        .iter()
        .all(|c| a.first(c) == b.first(c))
        && row_text(a, "visibility").unwrap_or("global")
            == row_text(b, "visibility").unwrap_or("global")
}

fn supersede(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SupersedeMemoryPayload,
) -> Result<MemoryMutationResult> {
    supersede_transition(tx, permit, input, None, None)
}

pub(crate) fn supersede_from_parent(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ParentSupersedeMemory,
) -> Result<MemoryMutationResult> {
    authorize_supersede(tx, permit, &input.mutation)?;
    supersede_transition(tx, permit, &input.mutation, None, Some(&input.audit))
}

fn supersede_transition(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SupersedeMemoryPayload,
    created: Option<(Option<i64>, Option<u64>)>,
    audit: Option<&ParentMutationAudit>,
) -> Result<MemoryMutationResult> {
    let id = &input.memory_id;
    let target = &input.superseded_by;
    let row = fetch_mutation_row(tx, permit, id, created.is_none())?;
    let mut result = mutation_result(id, &row, "superseded");
    if row.is_empty() {
        result.status = "not_found".into();
        return Ok(result);
    }
    let compartment = row_int(&row, "compartment_id");
    if created.is_some() {
        let scope = permit.scope()?;
        let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
        match crate::isolation_admission::classifications_for_write_in_tx(
            tx,
            &crate::compartments::CompartmentWriteScope {
                agent_id: &scope.agent_id,
                memory_id: Some(id),
                parent_compartment: compartment,
                principal_user_id: actor.audience_user(),
                ..Default::default()
            },
        ) {
            Ok(_) => {}
            Err(Error::ClassifiedDestination) => {
                result.status = "not_found".into();
                return Ok(result);
            }
            Err(error) => return Err(error),
        }
    }
    result.superseded_by = Some(target.clone());
    let previous = row_text(&row, "superseded_by");
    let current = match previous {
        Some(_) => crate::isolation_classifications::detach_narrowing_supersede_in_tx(
            tx,
            id,
            "supersede",
            id,
            permit.now(),
        )?,
        None => None,
    };
    if let Some(resolved) = permit.memory_objects() {
        match &resolved.successor {
            None => {
                result.status = "target_not_found".into();
                return Ok(result);
            }
            Some(next)
                if next.agent_id != resolved.primary.agent_id
                    || next.project != resolved.primary.project =>
            {
                result.status = "scope_mismatch".into();
                return Ok(result);
            }
            Some(_) => {}
        }
    }
    let successor = fetch_mutation_row(tx, permit, target, false)?;
    if successor.is_empty()
        || created.is_some_and(|(expected, _)| row_int(&successor, "compartment_id") != expected)
    {
        result.status = "target_not_found".into();
    } else if id == target {
        result.status = "self_supersede".into();
    } else if row_int(&row, "is_deleted") == Some(1) {
        result.status = "deleted".into();
    } else if let Some(current) = current {
        result.status = if current == *target {
            "already_superseded"
        } else {
            "already_superseded_by_other"
        }
        .into();
        result.superseded_by = Some(current);
        return Ok(result);
    }
    if result.status != "superseded" {
        return Ok(result);
    }
    if row_int(&successor, "is_deleted") == Some(1) {
        result.status = "target_deleted".into();
    } else if !same_scope(&row, &successor) {
        result.status = "scope_mismatch".into();
    } else if let Some((_, Some(version))) = created
        && row_int(&row, "version").and_then(|value| u64::try_from(value).ok()) != Some(version)
    {
        result.status = "version_conflict".into();
    } else if !crate::isolation_classifications::supersede_audience_covers_in_tx(tx, id, target)? {
        result.status = "supersede_narrows_audience".into();
    } else {
        settle_supersede(tx, permit, input, &row, compartment, audit)?;
        mutated(&mut result);
    }
    Ok(result)
}

fn settle_supersede(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SupersedeMemoryPayload,
    row: &crate::Rows,
    compartment: Option<i64>,
    audit: Option<&ParentMutationAudit>,
) -> Result<()> {
    let id = &input.memory_id;
    let target = &input.superseded_by;
    tx.execute("UPDATE memories SET superseded_by=?2,superseded_at=?3,superseded_reason=?4,updated_at=?3,updated_by=?5,version=version+1 WHERE id=?1",Params::Positional(&[id.as_str().into(),target.as_str().into(),permit.now().into(),text(input.reason.as_deref()),input.changed_by.as_str().into()]))?;
    let mut entry = history(
        id,
        HistoryEvent::Superseded,
        &input.changed_by,
        input.reason.as_deref(),
        serde_json::json!({"supersededBy":target,"previousSupersededBy":null}),
    );
    entry.old_content = row_text(row, "content").map(str::to_owned);
    apply_parent_audit(tx, permit, &mut entry, audit)?;
    store_history_at(tx, permit, &entry, "superseded", compartment)?;
    invalidate_memory_derivatives(tx, permit, id, false)
}

fn authorize_dedup(
    _: &mut Tx<'_>,
    permit: &Permit,
    input: &DeduplicateMemoryPayload,
) -> Result<()> {
    if permit.principal().is_none()
        && (input.content_hash.is_none()
            || !matches!(input.audit.actor_type, JobRepairActor::Daemon))
    {
        return Err(Error::Isolation(
            crate::isolation_contract::IsolationErrorCode::Permission,
        ));
    }
    authorize_condition(
        permit,
        &input.keeper.id,
        &input.audit.actor,
        Some(&input.audit.reason),
    )?;
    if input
        .content_hash
        .as_deref()
        .is_some_and(|hash| !valid_id(hash))
        || input
            .audit_request_id
            .as_deref()
            .is_some_and(|id| !valid_id(id))
    {
        return Err(Error::Invalid(
            "Invalid deduplication witness or audit ID".into(),
        ));
    }
    if let Some(semantic) = &input.semantic {
        let unique: std::collections::BTreeSet<_> = semantic
            .members
            .iter()
            .map(|item| &item.memory_id)
            .collect();
        if input.content_hash.is_some()
            || !(0.0..=1.0).contains(&semantic.threshold)
            || semantic.members.len() > MAX_MEMORY_BATCH
            || unique.len() != semantic.members.len()
            || !unique.contains(&semantic.seed_id)
            || !unique.contains(&input.keeper.id)
            || input
                .duplicates
                .iter()
                .any(|item| !unique.contains(&item.id))
            || semantic
                .members
                .iter()
                .any(|item| !valid_id(&item.memory_id) || !valid_id(&item.embedding_id))
            || semantic
                .members
                .iter()
                .map(|item| item.content.len())
                .sum::<usize>()
                > 2_000_000
        {
            return Err(Error::Invalid(
                "Invalid semantic deduplication witness".into(),
            ));
        }
    }
    validate_ids(input.duplicates.iter().map(|row| row.id.as_str()))
}

fn eligible_duplicate(row: &crate::Rows) -> bool {
    !row.is_empty()
        && row_int(row, "is_deleted") == Some(0)
        && row_int(row, "pinned") == Some(0)
        && row_int(row, "manual_override") == Some(0)
}

fn semantic_dedup_vector(
    tx: &mut Tx<'_>,
    permit: &Permit,
    index: &crate::isolation_index_profile::ActiveIndex,
    member: &SemanticDedupMember,
    row: &crate::Rows,
) -> Result<Option<Value>> {
    if row_text(row, "content") != Some(member.content.as_str()) {
        return Ok(None);
    }
    let projection = index.projection_table();
    let store = index.store_table();
    let scope = permit.scope()?;
    let vector = tx.query(
        &format!("SELECT v.embedding FROM {projection} v JOIN {store} e ON e.id=v.id AND e.vector=v.embedding
         WHERE e.id=?1 AND e.source_id=?2 AND e.source_type='memory' AND e.agent_id=?3 AND e.compartment_id IS ?4
         AND e.id=(SELECT id FROM {store} n WHERE n.source_type='memory' AND n.source_id=?2
                   AND n.agent_id=?3 AND n.compartment_id IS ?4 ORDER BY n.created_at DESC,n.id DESC LIMIT 1)"),
        Params::Positional(&[member.embedding_id.as_str().into(), member.memory_id.as_str().into(),
            scope.agent_id.as_str().into(), nullable_compartment(scope.compartment_id)]),
    )?;
    Ok(vector
        .first("embedding")
        .cloned()
        .filter(|v| matches!(v, Value::Blob(_))))
}

fn similar_at_settlement(
    tx: &mut Tx<'_>,
    member: &Value,
    seed: &Value,
    keeper: &Value,
    threshold: f64,
) -> Result<bool> {
    Ok(!tx
        .query(
            "SELECT 1 WHERE 1-vec_distance_cosine(?1,?2)>=?4 AND 1-vec_distance_cosine(?1,?3)>=?4",
            Params::Positional(&[
                member.clone(),
                seed.clone(),
                keeper.clone(),
                Value::Real(threshold),
            ]),
        )?
        .is_empty())
}

fn deduplicate(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &DeduplicateMemoryPayload,
) -> Result<Option<MemoryDedupResult>> {
    let id = &input.keeper.id;
    let keeper = fetch_mutation_row(tx, permit, id, true)?;
    let matches_hash = |row: &crate::Rows| {
        input
            .content_hash
            .as_deref()
            .is_none_or(|hash| row_text(row, "content_hash") == Some(hash))
    };
    if !eligible_duplicate(&keeper)
        || !condition_matches(&input.keeper, &keeper)
        || !matches_hash(&keeper)
    {
        return Ok(None);
    }
    let semantic = if let Some(witness) = &input.semantic {
        let index = crate::isolation_index_profile::active_index_in_tx(tx)?;
        let find = |id: &str| witness.members.iter().find(|item| item.memory_id == id);
        let (Some(seed_member), Some(keeper_member)) = (find(&witness.seed_id), find(id)) else {
            return Ok(None);
        };
        let seed = fetch_mutation_row(tx, permit, &witness.seed_id, true)?;
        if !eligible_duplicate(&seed)
            || !same_scope(&keeper, &seed)
            || row_text(&keeper, "author_user_id") != row_text(&seed, "author_user_id")
        {
            return Ok(None);
        }
        let (Some(seed_vector), Some(keeper_vector)) = (
            semantic_dedup_vector(tx, permit, &index, seed_member, &seed)?,
            semantic_dedup_vector(tx, permit, &index, keeper_member, &keeper)?,
        ) else {
            return Ok(None);
        };
        if !similar_at_settlement(
            tx,
            &keeper_vector,
            &seed_vector,
            &keeper_vector,
            witness.threshold,
        )? {
            return Ok(None);
        }
        Some((witness, index, seed_vector, keeper_vector))
    } else {
        None
    };
    let mut merged = Vec::<String>::new();
    let mut merge = |raw: Option<&str>| {
        for tag in raw
            .into_iter()
            .flat_map(|raw| raw.split(','))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !merged.iter().any(|s| s == tag) {
                merged.push(tag.into());
            }
        }
    };
    merge(row_text(&keeper, "tags"));
    let scope = permit.scope()?;
    let identity = serde_json::json!({
        "agentId": scope.agent_id,
        "project": scope.project.as_deref().unwrap_or_default(),
        "scope": row_text(&keeper, "scope"),
        "visibility": row_text(&keeper, "visibility").unwrap_or("global"),
        "compartmentId": scope.compartment_id,
    })
    .to_string();
    let actor_type = match input.audit.actor_type {
        JobRepairActor::Operator => "operator",
        JobRepairActor::Agent => "agent",
        JobRepairActor::Daemon => "daemon",
    };
    let mut removed = Vec::new();
    for condition in &input.duplicates {
        if condition.id == *id {
            continue;
        }
        let row = fetch_mutation_row(tx, permit, &condition.id, true)?;
        if !eligible_duplicate(&row)
            || !condition_matches(condition, &row)
            || !matches_hash(&row)
            || !same_scope(&keeper, &row)
            || row_text(&row, "author_user_id") != row_text(&keeper, "author_user_id")
        {
            continue;
        }
        if let Some((witness, index, seed, keeper)) = &semantic {
            let Some(member) = witness
                .members
                .iter()
                .find(|item| item.memory_id == condition.id)
            else {
                continue;
            };
            let Some(vector) = semantic_dedup_vector(tx, permit, index, member, &row)? else {
                continue;
            };
            if !similar_at_settlement(tx, &vector, seed, keeper, witness.threshold)? {
                continue;
            }
        }
        if !crate::isolation_classifications::supersede_audience_covers_in_tx(
            tx,
            &condition.id,
            id,
        )? {
            continue;
        }
        merge(row_text(&row, "tags"));
        let mut entry = history(
            &condition.id,
            HistoryEvent::Deleted,
            &input.audit.actor,
            Some("dedup: duplicate"),
            serde_json::json!({"duplicateOf":id,"identity":identity}),
        );
        entry.old_content = row_text(&row, "content").map(str::to_owned);
        entry.actor_type = Some(actor_type.into());
        entry.request_id.clone_from(&input.audit_request_id);
        settle_forget(tx, permit, &entry, false)?;
        removed.push(condition.id.clone());
    }
    if removed.is_empty() {
        return Ok(None);
    }
    let merged = (!merged.is_empty()).then(|| merged.join(","));
    tx.execute(
        "UPDATE memories SET tags=?2,updated_at=?3,version=version+1 WHERE id=?1",
        Params::Positional(&[
            id.as_str().into(),
            text(merged.as_deref()),
            permit.now().into(),
        ]),
    )?;
    let reason = format!("dedup: merged {} duplicate(s)", removed.len());
    let mut entry = history(
        id,
        HistoryEvent::Updated,
        &input.audit.actor,
        Some(&reason),
        serde_json::json!({"mergedFrom":removed,"mergedTags":merged,"identity":identity}),
    );
    entry.actor_type = Some(actor_type.into());
    entry.request_id.clone_from(&input.audit_request_id);
    store_history(tx, permit, &entry, "merged")?;
    Ok(Some(MemoryDedupResult {
        keeper_id: id.clone(),
        removed: removed.len() as u64,
    }))
}

fn authorize_stale(
    _: &mut Tx<'_>,
    permit: &Permit,
    input: &ForgetStaleMemoryBatchPayload,
) -> Result<()> {
    let scope = permit.scope()?;
    let inventory = input.inventory == Some(true);
    let cap = if inventory { 500 } else { MAX_MEMORY_BATCH };
    if input.memory_ids.len() > cap
        || input.memory_ids.iter().any(|id| !valid_id(id))
        || inventory
            && (scope.project.is_some()
                || scope.compartment_id.is_some()
                || scope.session_key.is_some())
        || input.audit.actor.trim().is_empty()
        || input.audit.reason.trim().is_empty()
    {
        return Err(Error::Invalid("Invalid stale memory selection".into()));
    }
    if input.limit.is_some_and(|n| n == 0 || n as usize > cap)
        || input
            .max_confidence
            .is_some_and(|x| !(0.0..=1.0).contains(&x))
        || input
            .max_access_days
            .is_some_and(|x| !x.is_finite() || x < 0.0)
    {
        return Err(Error::Invalid("Invalid stale memory filter".into()));
    }
    Ok(())
}

fn forget_stale(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ForgetStaleMemoryBatchPayload,
) -> Result<u32> {
    let scope = permit.scope()?;
    let inventory = input.inventory == Some(true);
    let ids = tx.query(
        "SELECT id FROM memories WHERE id IN (SELECT value FROM json_each(?1)) AND agent_id=?2
        AND (?9 OR (project IS ?3 AND compartment_id IS ?4)) AND is_deleted=0 AND pinned=0 AND importance<=0.8
        AND (confidence < ?5 OR julianday(?6)-julianday(COALESCE(last_accessed,created_at)) > ?7)
        ORDER BY confidence,last_accessed,id LIMIT ?8",
        Params::Positional(&[
            json_param(&input.memory_ids)?,
            scope.agent_id.as_str().into(),
            text(scope.project.as_deref()),
            nullable_compartment(scope.compartment_id),
            Value::Real(input.max_confidence.unwrap_or(0.1)),
            permit.now().into(),
            Value::Real(input.max_access_days.unwrap_or(90.0)),
            i64::from(input.limit.unwrap_or(if inventory { 500 } else { 200 })).into(),
            i64::from(inventory).into(),
        ]),
    )?;
    let mut changed = 0;
    for values in &ids.rows {
        let Some(id) = values.first().and_then(Value::as_str) else {
            continue;
        };
        let admitted;
        let permit = if inventory {
            admitted = permit.for_inventory_memory(tx, id)?;
            let Some(admitted) = admitted.as_ref() else {
                continue;
            };
            admitted
        } else {
            permit
        };
        if forget(
            tx,
            permit,
            &ForgetMemoryPayload {
                memory: MemoryCondition {
                    id: id.into(),
                    version: None,
                },
                changed_by: input.audit.actor.clone(),
                reason: input.audit.reason.clone(),
                force: None,
                preserve_pinned_derived: None,
            },
        )?
        .status
            == "deleted"
        {
            changed += 1;
        }
    }
    if inventory {
        let actor_type = match input.audit.actor_type {
            JobRepairActor::Operator => "operator",
            JobRepairActor::Agent => "agent",
            JobRepairActor::Daemon => "daemon",
        };
        tx.execute("INSERT INTO memory_history(id,memory_id,event,changed_by,reason,metadata,created_at,actor_type,request_id)
           VALUES(lower(hex(randomblob(16))),'system','none',?1,?2,json_object('repairAction','forget-dead-memories','affected',?3,'message',?4),?5,?6,?7)",Params::Positional(&[
            input.audit.actor.as_str().into(),input.audit.reason.as_str().into(),i64::from(changed).into(),
            format!("soft-deleted {changed} dead memories for agent {}", scope.agent_id).into(),permit.now().into(),actor_type.into(),permit.request_id().into(),
        ]))?;
    }
    Ok(changed)
}

fn authorize_reflection(
    _: &mut Tx<'_>,
    permit: &Permit,
    input: &AnswerReflectionPayload,
) -> Result<()> {
    let scope = permit.scope()?;
    if scope.agent_id != input.source_agent_id
        || scope.project.is_some()
        || scope.session_key.is_some()
    {
        return Err(Error::Invalid("reflection_agent_conflict".into()));
    }
    if !valid_id(&input.reflection_id)
        || !valid_id(&input.memory_id)
        || input.answer.trim().is_empty()
        || chars(&input.answer) > 16_384
    {
        return Err(Error::Invalid("Invalid reflection answer".into()));
    }
    let principal = permit.principal().ok_or(Error::AuthorityChanged)?;
    if !principal.local()
        && (principal.write_author_user_id() != input.author.user_id.as_deref()
            || principal.credential() != input.author.credential)
    {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

fn answer_reflection(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &AnswerReflectionPayload,
) -> Result<bool> {
    authorize_reflection(tx, permit, input)?;
    let scope = permit.scope()?;
    let args = [
        input.reflection_id.as_str().into(),
        scope.agent_id.as_str().into(),
        nullable_compartment(scope.compartment_id),
    ];
    let row=tx.query("SELECT memory_ids,summary_ids FROM daily_reflections WHERE id=?1 AND agent_id=?2 AND compartment_id IS ?3 AND answer IS NULL",Params::Positional(&args))?;
    if row.is_empty() {
        return Ok(false);
    }
    let refs=tx.query("SELECT evidence_kind,evidence_id FROM evidence_citations WHERE derived_kind='reflection' AND derived_id=?1 AND agent_id=?2",Params::Positional(&args[..2]))?;
    let mut evidence = Vec::new();
    for values in refs.rows {
        let (Some(kind), Some(id)) = (
            values.first().and_then(Value::as_str),
            values.get(1).and_then(Value::as_str),
        ) else {
            return Err(Error::Invalid("Invalid reflection citation".into()));
        };
        evidence.push(EvidenceRef {
            kind: serde_json::from_value(serde_json::Value::String(kind.into()))
                .map_err(|e| Error::Invalid(e.to_string()))?,
            id: id.into(),
        });
    }
    for (column, kind) in [
        ("memory_ids", DomainEvidenceKind::Memory),
        ("summary_ids", DomainEvidenceKind::Summary),
    ] {
        let ids: Vec<String> = serde_json::from_str(row_text(&row, column).unwrap_or("[]"))
            .map_err(|e| Error::Invalid(e.to_string()))?;
        evidence.extend(ids.into_iter().map(|id| EvidenceRef {
            kind: kind.clone(),
            id,
        }));
    }
    let item:MemoryInsert=serde_json::from_value(serde_json::json!({"id":input.memory_id,"contentHash":format!("reflection-a-{}",input.reflection_id),"author":input.author,"evidence":evidence,
        "input":{"content":input.answer,"who":scope.agent_id,"why":"daily-reflection-answer","importance":0.6,"memoryType":"reflection","tags":"reflection,answered","sourceType":"reflection-answer","sourceId":input.reflection_id},"memoryKind":"episodic"}))
        .map_err(|e|Error::Invalid(e.to_string()))?;
    insert_memory(tx, permit, &item)?;
    tx.execute("UPDATE daily_reflections SET answer=?4,answer_memory_id=?5,answered_at=?6 WHERE id=?1 AND agent_id=?2 AND compartment_id IS ?3 AND answer IS NULL",Params::Positional(&[
        args[0].clone(),args[1].clone(),args[2].clone(),input.answer.as_str().into(),input.memory_id.as_str().into(),permit.now().into(),
    ]))?;
    Ok(true)
}

fn semantic_revision(
    tx: &mut Tx<'_>,
    permit: &Permit,
    memory: &MemoryVersion,
    attribute_id: &str,
) -> Result<crate::Rows> {
    let row = fetch_mutation_row(tx, permit, &memory.id, true)?;
    if row_text(&row, "memory_kind") != Some("derived")
        || memory.id != attribute_id
        || row_int(&row, "version") != i64::try_from(memory.version).ok()
    {
        return Err(Error::Conflict(
            "semantic memory or revision no longer matches".into(),
        ));
    }
    Ok(row)
}

fn apply_proposal_effect(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ProposalMemoryEffect,
) -> Result<MemoryRevision> {
    let changed_by = "dreaming";
    match input {
        ProposalMemoryEffect::AttributeAuthor {
            memory_id,
            proposal_id,
        } => {
            let scope = permit.scope()?;
            let row = tx.query("UPDATE memories AS m SET author_user_id=p.author_user_id
                FROM ontology_proposals p WHERE m.id=?1 AND p.id=?2 AND m.agent_id=?3 AND p.agent_id=?3
                 AND m.project IS ?4 AND m.compartment_id IS ?5 AND p.compartment_id IS ?5
                 AND m.memory_kind='derived' AND m.is_deleted=0 AND p.status='pending'
                 AND EXISTS (SELECT 1 FROM entity_attributes a WHERE a.id=m.id AND a.memory_id=m.id
                  AND a.proposal_id=p.id AND a.agent_id=?3 AND a.compartment_id IS ?5)
                RETURNING id", Params::Positional(&[memory_id.as_str().into(),proposal_id.as_str().into(),scope.agent_id.as_str().into(),text(scope.project.as_deref()),nullable_compartment(scope.compartment_id)]))?;
            if row.is_empty() {
                return Err(Error::AuthorityChanged);
            }
            revision(&fetch_mutation_row(tx, permit, memory_id, true)?, 0)
        }
        ProposalMemoryEffect::Materialize {
            attribute_id,
            insert,
            premises,
        }
        | ProposalMemoryEffect::Supersede {
            attribute_id,
            insert,
            premises,
            ..
        } => {
            if attribute_id != &insert.id || insert.memory_kind.as_deref() != Some("derived") {
                return Err(Error::Invalid("Invalid semantic memory projection".into()));
            }
            if let ProposalMemoryEffect::Supersede { previous, .. } = input {
                semantic_revision(tx, permit, previous, &previous.id)?;
            }
            let mut item = insert.clone();
            item.evidence.extend_from_slice(premises);
            let saved = insert_memory(tx, permit, &item)?;
            if let ProposalMemoryEffect::Supersede { previous, .. } = input {
                let result = supersede(
                    tx,
                    permit,
                    &SupersedeMemoryPayload {
                        memory_id: previous.id.clone(),
                        superseded_by: saved.id.clone(),
                        changed_by: changed_by.into(),
                        reason: item.input.why.clone(),
                    },
                )?;
                if result.status != "superseded" {
                    return Err(Error::Conflict(result.status));
                }
            }
            Ok(saved)
        }
        ProposalMemoryEffect::Archive {
            attribute_id,
            memory,
        } => {
            semantic_revision(tx, permit, memory, attribute_id)?;
            let outcome = forget(
                tx,
                permit,
                &ForgetMemoryPayload {
                    memory: MemoryCondition {
                        id: memory.id.clone(),
                        version: Some(memory.version),
                    },
                    changed_by: changed_by.into(),
                    reason: "Semantic claim archived".into(),
                    force: None,
                    preserve_pinned_derived: None,
                },
            )?;
            if !matches!(outcome.status.as_str(), "deleted" | "already_deleted") {
                return Err(Error::Conflict(outcome.status));
            }
            revision(&fetch_mutation_row(tx, permit, &memory.id, true)?, 0)
        }
        ProposalMemoryEffect::Restore {
            attribute_id,
            memory,
            changed_by,
            reason,
            pass_id,
        } => {
            let row = semantic_revision(tx, permit, memory, attribute_id)?;
            let id = &memory.id;
            let changed_by = changed_by.as_deref().unwrap_or("dreaming");
            let reason = reason.as_deref().unwrap_or("Semantic claim restored");
            authorize_condition(permit, id, changed_by, Some(reason))?;
            if let Some(pass) = pass_id {
                crate::isolation_classifications::check_memory_pass_in_tx(
                    tx,
                    id,
                    &permit.scope()?.agent_id,
                    pass,
                )?;
            }
            if row_int(&row, "is_deleted") == Some(1) || row_text(&row, "superseded_by").is_some() {
                tx.execute("UPDATE memories SET is_deleted=0,deleted_at=NULL,superseded_by=NULL,superseded_at=NULL,superseded_reason=NULL,updated_at=?2,updated_by=?3,version=version+1 WHERE id=?1",Params::Positional(&[id.as_str().into(),permit.now().into(),changed_by.into()]))?;
                let mut entry = history(
                    id,
                    HistoryEvent::Recovered,
                    changed_by,
                    Some(reason),
                    serde_json::json!({"previousSupersededBy":row_text(&row,"superseded_by")}),
                );
                entry.new_content = row_text(&row, "content").map(str::to_owned);
                entry.pass_id.clone_from(pass_id);
                store_history(tx, permit, &entry, "recovered")?;
            }
            revision(&fetch_mutation_row(tx, permit, id, true)?, 0)
        }
    }
}

parent_kernels! {
    "memory.insert", insert_memory_in_tx, MemoryInsert, MemoryRevision, "insert_memory", insert_memory;
    "memory.answerReflection", answer_reflection_in_tx, AnswerReflectionPayload, bool, "memory.answerReflection", answer_reflection;
    "memory.historyAppend", append_history_in_tx, MemoryHistory, ChangedRows, "append_history", append_history;
    "memory.applySemanticEffect", apply_proposal_effect_in_tx, ProposalMemoryEffect, MemoryRevision, "apply_proposal_effect", apply_proposal_effect;
}

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
    domain_registration!(
        Write,
        DomainWriteOperation,
        RememberMemory,
        MemorySaved,
        "memory_write",
        authorize_remember,
        remember
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        ModifyMemory,
        MemoryMutationResult,
        "memory_write",
        authorize_modify,
        modify
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        ForgetMemory,
        MemoryMutationResult,
        "memory_write",
        authorize_forget,
        forget
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RecoverMemory,
        MemoryMutationResult,
        "memory_write",
        authorize_recover,
        recover
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        SupersedeMemory,
        MemoryMutationResult,
        "memory_write",
        authorize_supersede,
        supersede
    ),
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
    domain_registration!(
        Write,
        DomainWriteOperation,
        StageMemoryEmbeddings,
        ChangedRows,
        "memory_write",
        authorize_stage_embeddings,
        stage_embeddings_in_tx
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        DeduplicateMemory,
        Option<MemoryDedupResult>,
        "memory_write",
        authorize_dedup,
        deduplicate
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        ForgetStaleMemoryBatch,
        u32,
        "memory_write",
        authorize_stale,
        forget_stale
    ),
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
    domain_registration!(
        Write,
        DomainWriteOperation,
        AnswerReflection,
        bool,
        "reflection_answer",
        authorize_reflection,
        answer_reflection
    ),
];
