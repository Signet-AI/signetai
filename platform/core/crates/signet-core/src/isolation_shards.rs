use std::collections::{BTreeMap, BTreeSet};

use crate::compartments::FTS_BASES;
use crate::executor::Tx;
use crate::isolation_contract::{
    FtsBase, FtsPartitionAction, FtsPartitionRequest, FtsPartitionResponse, IndexProjectMode,
    IndexProjectRequest, IndexProjectResponse, IsolationErrorCode, IsolationPrincipal,
    RequestedReach,
};
use crate::maintenance_contract::{
    MaintenanceBudget, MaintenanceProjection, MaintenanceVectorStore, VectorRepairPhase,
};
use crate::offline_vector::{self as vectors, projection_name, store_name};
use crate::shard_ops::Step;
use crate::{Error, Params, Result, Rows, Value};

pub const MAX_PROJECT_IDS: usize = 100;
pub const MAX_FANOUT: usize = 4096;
const PAGE: i64 = 100;
const PROJECT_BUDGET: MaintenanceBudget = MaintenanceBudget {
    max_rows: 100,
    max_bytes: 1024 * 1024,
    max_work_units: 100_000,
    deadline_ms: 30_000,
};

fn query(tx: &mut Tx<'_>, sql: &str, args: &[Value]) -> Result<Rows> {
    tx.query(sql, Params::Positional(args))
}

fn run(tx: &mut Tx<'_>, sql: &str, args: &[Value]) -> Result<()> {
    tx.execute(sql, Params::Positional(args))?;
    Ok(())
}

fn exists(tx: &mut Tx<'_>, table: &str) -> Result<bool> {
    Ok(!query(
        tx,
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
        &[table.into()],
    )?
    .is_empty())
}

fn natural(value: i64) -> Result<u64> {
    u64::try_from(value).map_err(|_| Error::Invalid("Invalid shard generation or count".into()))
}

fn count(value: usize) -> Result<u64> {
    u64::try_from(value).map_err(|e| Error::Invalid(e.to_string()))
}

pub fn authorize(principal: &IsolationPrincipal) -> Result<()> {
    match principal {
        IsolationPrincipal::Local {} | IsolationPrincipal::HostOperator { .. } => Ok(()),
        _ => Err(Error::Isolation(IsolationErrorCode::Unauthorized)),
    }
}

pub fn fts_base_name(base: FtsBase) -> &'static str {
    match base {
        FtsBase::MemoriesFts => "memories_fts",
        FtsBase::MemoryHintsFts => "memory_hints_fts",
        FtsBase::SessionTranscriptsFts => "session_transcripts_fts",
        FtsBase::MemoryArtifactsFts => "memory_artifacts_fts",
        FtsBase::EntitiesFts => "entities_fts",
    }
}

fn phase(value: &str) -> Result<VectorRepairPhase> {
    Ok(match value {
        "pending" => VectorRepairPhase::Pending,
        "copying" | "enroll" => VectorRepairPhase::Copying,
        "verify" => VectorRepairPhase::Verify,
        "prepared" => VectorRepairPhase::Prepared,
        "ready" => VectorRepairPhase::Ready,
        "busy" => VectorRepairPhase::Busy,
        "unavailable" => VectorRepairPhase::Unavailable,
        _ => return Err(Error::Invalid("Invalid shard repair phase".into())),
    })
}

fn current_generation(state: &Rows) -> Result<u64> {
    natural(
        state
            .first("building_generation")
            .and_then(Value::as_i64)
            .or_else(|| state.first("active_generation").and_then(Value::as_i64))
            .unwrap_or(0),
    )
}

fn expect_generation(expected: Option<u64>, actual: u64) -> Result<()> {
    if expected.is_some_and(|expected| expected != actual) {
        return Err(Error::Conflict("shard_generation_conflict".into()));
    }
    Ok(())
}

fn vector_marker(tx: &mut Tx<'_>, base: &str) -> Result<Rows> {
    if !exists(tx, "vector_shard_repairs")? {
        return Ok(Rows::default());
    }
    query(
        tx,
        "SELECT phase,active_generation,building_generation FROM vector_shard_repairs WHERE projection=?",
        &[base.into()],
    )
}

pub struct ProjectionInput<'a> {
    pub principal: &'a IsolationPrincipal,
    pub mode: &'a IndexProjectMode,
    pub store: &'a MaintenanceVectorStore,
    pub projection: &'a MaintenanceProjection,
    pub expected_generation: Option<u64>,
    pub now: &'a str,
}

pub fn index_project(
    tx: &mut Tx<'_>,
    request: &IndexProjectRequest,
) -> Result<IndexProjectResponse> {
    authorize(&request.principal)?;
    tx.with_maintenance_budget(&PROJECT_BUDGET, |tx| {
        project_in_tx(
            tx,
            &ProjectionInput {
                principal: &request.principal,
                mode: &request.mode,
                store: &request.store,
                projection: &request.projection,
                expected_generation: request.expected_generation,
                now: &request.now,
            },
        )
    })
}

pub fn project_in_tx(tx: &mut Tx<'_>, input: &ProjectionInput<'_>) -> Result<IndexProjectResponse> {
    authorize(input.principal)?;
    let base = projection_name(input.projection);
    match input.mode {
        IndexProjectMode::Sync { ids } => {
            require_bound_store(tx, input)?;
            let marker = vector_marker(tx, base)?;
            expect_generation(input.expected_generation, current_generation(&marker)?)?;
            let updated = sync_ids(tx, input, ids)?;
            vector_response(tx, base, updated)
        }
        IndexProjectMode::Reset { ids, dimensions } => {
            if !(1..=65536).contains(dimensions) {
                return Err(Error::Invalid("invalid_dimensions".into()));
            }
            if ids.len() > MAX_PROJECT_IDS {
                return Err(Error::LimitExceeded("projection_admission_limit".into()));
            }
            require_bound_store(tx, input)?;
            let marker = vector_marker(tx, base)?;
            expect_generation(input.expected_generation, current_generation(&marker)?)?;
            reset_vector_shards_in_tx(tx, input.projection)?;
            run(tx, &format!("DROP TABLE IF EXISTS {base}"), &[])?;
            run(
                tx,
                &format!(
                    "CREATE VIRTUAL TABLE {base} USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[{dimensions}] distance_metric=cosine)"
                ),
                &[],
            )?;
            let updated = sync_ids(tx, input, ids)?;
            vector_response(tx, base, updated)
        }
        IndexProjectMode::Repair {
            fts_base: Some(fts),
        } => {
            let name = fts_base_name(*fts);
            let before = tx.fts_state(name)?;
            expect_generation(input.expected_generation, current_generation(&before)?)?;
            let step = tx.fts_repair_step(name, PAGE, None)?;
            let after = tx.fts_state(name)?;
            let phase = phase(&step.phase)?;
            Ok(IndexProjectResponse {
                updated: count(step.updated)?,
                generation: current_generation(&after)?,
                complete: matches!(phase, VectorRepairPhase::Ready),
                phase,
            })
        }
        IndexProjectMode::Repair { fts_base: None } => {
            let store = vectors::bound_store(tx, input.projection)?;
            let result = vectors::repair_kernel(
                tx,
                base,
                store,
                input.expected_generation,
                &PROJECT_BUDGET,
            )?;
            Ok(IndexProjectResponse {
                updated: result.processed,
                generation: result.generation,
                phase: result.phase,
                complete: result.complete,
            })
        }
    }
}

fn require_bound_store(tx: &mut Tx<'_>, input: &ProjectionInput<'_>) -> Result<()> {
    if vectors::bound_store(tx, input.projection)? != store_name(input.store) {
        return Err(Error::Invalid("projection_store_mismatch".into()));
    }
    Ok(())
}

fn sync_ids(tx: &mut Tx<'_>, input: &ProjectionInput<'_>, ids: &[String]) -> Result<u64> {
    if ids.len() > MAX_PROJECT_IDS {
        return Err(Error::LimitExceeded("projection_admission_limit".into()));
    }
    let unique: BTreeSet<&str> = ids.iter().map(String::as_str).collect();
    for id in &unique {
        tx.sync_portable_embedding(&crate::compartments::EmbeddingProjection {
            store: store_name(input.store),
            id,
            projection: Some(projection_name(input.projection)),
            vector: None,
            skip_stale_dimensions: false,
            now: input.now,
            principal_user_id: None,
        })?;
    }
    count(unique.len())
}

fn vector_response(tx: &mut Tx<'_>, base: &str, updated: u64) -> Result<IndexProjectResponse> {
    let marker = vector_marker(tx, base)?;
    let phase = match marker.first("phase").and_then(Value::as_str) {
        Some(value) => phase(value)?,
        None => VectorRepairPhase::Unavailable,
    };
    Ok(IndexProjectResponse {
        updated,
        generation: current_generation(&marker)?,
        phase,
        complete: true,
    })
}

fn partition_cursor(state: &Rows) -> Result<Option<String>> {
    if state.first("phase").and_then(Value::as_str) == Some("ready") || state.is_empty() {
        return Ok(None);
    }
    Ok(Some(format!(
        "{}:{}:{}",
        current_generation(state)?,
        state
            .first("partition_cursor")
            .and_then(Value::as_i64)
            .unwrap_or(0),
        state.first("cursor").and_then(Value::as_i64).unwrap_or(0)
    )))
}

pub fn fts_partition(
    tx: &mut Tx<'_>,
    request: &FtsPartitionRequest,
) -> Result<FtsPartitionResponse> {
    authorize(&request.principal)?;
    request.budget.validate()?;
    tx.with_maintenance_budget(&request.budget, |tx| partition_step(tx, request))
}

fn partition_step(tx: &mut Tx<'_>, request: &FtsPartitionRequest) -> Result<FtsPartitionResponse> {
    let base = fts_base_name(request.base);
    let before = tx.fts_state(base)?;
    expect_generation(request.expected_generation, current_generation(&before)?)?;
    if request.cursor.is_some() && request.cursor != partition_cursor(&before)? {
        return Err(Error::Isolation(IsolationErrorCode::InvalidCursor));
    }
    let step = match request.action {
        FtsPartitionAction::Ensure => {
            if request.cursor.is_some() {
                return Err(Error::Isolation(IsolationErrorCode::InvalidCursor));
            }
            if base == "memories_fts" {
                tx.ensure_memories_fts(false)?;
            }
            tx.prepare_fts_writer()?;
            None
        }
        FtsPartitionAction::Rebuild => {
            if request.cursor.is_none() {
                if before.first("job_id").and_then(Value::as_str).is_some() {
                    return partition_response(tx, base, VectorRepairPhase::Busy);
                }
                if base == "memories_fts" {
                    tx.ensure_memories_fts(true)?;
                }
                tx.prepare_fts_writer()?;
                run(
                    tx,
                    "UPDATE fts_shard_repairs SET phase='pending',cursor=0,partition_cursor=0 WHERE base=? AND job_id IS NULL AND building_generation IS NULL AND source_root IS NOT NULL",
                    &[base.into()],
                )?;
            }
            let limit = i64::from(request.budget.max_rows.min(100));
            Some(tx.fts_repair_step(base, limit, None)?)
        }
    };
    let state = tx.fts_state(base)?;
    let value = match (&step, state.first("phase").and_then(Value::as_str)) {
        (Some(Step { phase: value, .. }), _) if value == "busy" || value == "unavailable" => {
            phase(value)?
        }
        (_, Some(value)) => phase(value)?,
        (_, None) => VectorRepairPhase::Unavailable,
    };
    partition_response(tx, base, value)
}

fn partition_response(
    tx: &mut Tx<'_>,
    base: &str,
    phase: VectorRepairPhase,
) -> Result<FtsPartitionResponse> {
    let state = tx.fts_state(base)?;
    Ok(FtsPartitionResponse {
        cursor: partition_cursor(&state)?,
        generation: current_generation(&state)?,
        complete: matches!(phase, VectorRepairPhase::Ready),
        phase,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FencePhase {
    Prepared,
    Preparing,
    WaitingVectorProjection,
}

pub struct JobFence {
    job_id: String,
}

impl JobFence {
    pub fn open(tx: &mut Tx<'_>, job_id: &str) -> Result<Self> {
        let job = query(
            tx,
            "SELECT json_extract(params_json,'$.target.agentId') agent_id FROM org_jobs WHERE id=?",
            &[job_id.into()],
        )?;
        if job
            .first("agent_id")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
        {
            return Err(Error::Isolation(IsolationErrorCode::JobNotPending));
        }
        Ok(Self {
            job_id: job_id.to_owned(),
        })
    }

    pub fn job_id(&self) -> &str {
        &self.job_id
    }
}

fn vector_roots(tx: &mut Tx<'_>) -> Result<Vec<(MaintenanceProjection, &'static str)>> {
    if !exists(tx, "vector_shard_repairs")? {
        return Ok(Vec::new());
    }
    let rows = query(
        tx,
        "SELECT r.projection FROM vector_shard_repairs r JOIN sqlite_master s ON s.name=r.projection AND s.type='table' WHERE lower(s.sql) LIKE '%using vec0%' ORDER BY r.projection LIMIT 3",
        &[],
    )?;
    let mut roots = Vec::new();
    for index in 0..rows.len() {
        let projection = match rows.value(index, "projection").and_then(Value::as_str) {
            Some("vec_embeddings") => MaintenanceProjection::Embeddings,
            Some("vec_embeddings_staging") => MaintenanceProjection::EmbeddingsStaging,
            _ => return Err(Error::Invalid("vector_projection_binding_invalid".into())),
        };
        let store = vectors::bound_store(tx, &projection)?;
        roots.push((projection, store));
    }
    Ok(roots)
}

pub fn prepare_fence_in_tx(tx: &mut Tx<'_>, fence: &JobFence, rows: u32) -> Result<FencePhase> {
    let job = fence.job_id();
    let roots = vector_roots(tx)?;
    for (projection, store) in &roots {
        let base = projection_name(projection);
        let owner = query(
            tx,
            "SELECT job_id FROM vector_shard_repairs WHERE projection=?",
            &[base.into()],
        )?;
        match owner.first("job_id") {
            Some(Value::Text(owner)) if owner == job => continue,
            Some(Value::Null) | None => {}
            Some(_) => return Ok(FencePhase::Preparing),
        }
        if !vectors::projection_ready(tx, base, store)? {
            return Ok(FencePhase::WaitingVectorProjection);
        }
    }
    let mut remaining = i64::from(rows.min(100));
    for _ in 0..3 {
        let mut prepared = true;
        for (projection, store) in &roots {
            if remaining == 0 {
                return Ok(FencePhase::Preparing);
            }
            let base = projection_name(projection);
            if vector_marker(tx, base)?
                .first("phase")
                .and_then(Value::as_str)
                == Some("ready")
            {
                vectors::begin_job(tx, base, store, job)?;
            }
            if vector_marker(tx, base)?
                .first("phase")
                .and_then(Value::as_str)
                != Some("prepared")
            {
                let (phase, updated) = vectors::step_job(tx, base, remaining)?;
                remaining -= i64::try_from(updated).map_err(|e| Error::Invalid(e.to_string()))?;
                if !matches!(phase, VectorRepairPhase::Prepared) {
                    prepared = false;
                }
            }
        }
        if !prepared {
            continue;
        }
        let (fts_prepared, updated) = tx.fts_prepare_fence(job, remaining)?;
        remaining -= updated;
        if fts_prepared {
            return Ok(FencePhase::Prepared);
        }
    }
    Ok(FencePhase::Preparing)
}

pub fn publish_fence_in_tx(tx: &mut Tx<'_>, fence: &JobFence) -> Result<()> {
    let job = fence.job_id();
    let roots = vector_roots(tx)?;
    for (projection, _) in &roots {
        vectors::publish_job(tx, projection_name(projection), job)?;
    }
    tx.fts_publish_fence(job)?;
    if roots.is_empty() {
        run(
            tx,
            "UPDATE org_jobs SET kind='classify' WHERE id=? AND kind='classify-preparing'",
            &[job.into()],
        )?;
    }
    Ok(())
}

pub fn cancel_fence_in_tx(tx: &mut Tx<'_>, fence: &JobFence) -> Result<bool> {
    let job = fence.job_id();
    let mut done = tx.fts_cancel_fence(job)?;
    if !exists(tx, "vector_shard_repairs")? {
        return Ok(done);
    }
    let roots = query(
        tx,
        "SELECT projection FROM vector_shard_repairs WHERE job_id=? LIMIT 3",
        &[job.into()],
    )?;
    for index in 0..roots.len() {
        let base = roots
            .value(index, "projection")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Invalid("vector_projection_binding_invalid".into()))?
            .to_owned();
        if !vectors::cancel_job(tx, &base, job)? {
            done = false;
        }
    }
    Ok(done)
}

pub struct PartitionFilter {
    pub sql: String,
    pub params: Vec<Value>,
}

pub fn fts_admission_reach(base: FtsBase, reach: &RequestedReach) -> RequestedReach {
    match (base, reach) {
        (
            FtsBase::SessionTranscriptsFts | FtsBase::MemoryArtifactsFts | FtsBase::EntitiesFts,
            RequestedReach::Shared { agent_id } | RequestedReach::Group { agent_id, .. },
        ) => RequestedReach::Own {
            agent_id: agent_id.clone(),
        },
        _ => reach.clone(),
    }
}

fn fanout_ids(rows: &Rows) -> Result<Vec<(i64, i64, String)>> {
    if rows.len() > MAX_FANOUT {
        return Err(Error::LimitExceeded("shard_fanout_limit".into()));
    }
    (0..rows.len())
        .map(|index| {
            let invalid = || Error::Invalid("invalid_admission_key".into());
            Ok((
                rows.value(index, "id")
                    .and_then(Value::as_i64)
                    .ok_or_else(invalid)?,
                rows.value(index, "row_count")
                    .and_then(Value::as_i64)
                    .filter(|count| *count >= 1)
                    .ok_or_else(invalid)?,
                rows.value(index, "admission_key")
                    .and_then(Value::as_str)
                    .ok_or_else(invalid)?
                    .to_owned(),
            ))
        })
        .collect()
}

fn filtered_args(head: &[Value], filter: &PartitionFilter) -> Vec<Value> {
    head.iter()
        .cloned()
        .chain(filter.params.iter().cloned())
        .collect()
}

pub fn admitted_fts_partitions(
    tx: &mut Tx<'_>,
    base: FtsBase,
    filter: &PartitionFilter,
) -> Result<Vec<String>> {
    let name = fts_base_name(base);
    let state = tx.fts_state(name)?;
    let active = state
        .first("active_generation")
        .and_then(Value::as_i64)
        .filter(|generation| *generation >= 1)
        .ok_or_else(|| Error::Conflict("fts_shard_repair_pending".into()))?;
    let pending = query(
        tx,
        &format!(
            "SELECT 1 FROM fts_shard_pending k WHERE k.base=?{} LIMIT 1",
            filter.sql
        ),
        &filtered_args(&[name.into()], filter),
    )?;
    if !pending.is_empty() {
        return Err(Error::Conflict("fts_shard_repair_pending".into()));
    }
    let rows = query(
        tx,
        &format!(
            "SELECT k.id,k.row_count,{} admission_key FROM fts_shard_keys k WHERE k.base=? AND k.generation<=? AND k.retired_generation IS NULL AND k.row_count>0{} ORDER BY k.id LIMIT {}",
            crate::read_scope::read_admission_key_sql("k")?,
            filter.sql,
            MAX_FANOUT + 1
        ),
        &filtered_args(&[name.into(), active.into()], filter),
    )?;
    Ok(fanout_ids(&rows)?
        .into_iter()
        .map(|(id, _, _)| format!("{name}__admission_{id}"))
        .collect())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VectorPartitions {
    pub table: String,
    pub ids: Vec<i64>,
    pub groups: Vec<Vec<i64>>,
    pub sizes: BTreeMap<i64, i64>,
}

pub fn admitted_vector_partitions(
    tx: &mut Tx<'_>,
    projection: &MaintenanceProjection,
    store: Option<&MaintenanceVectorStore>,
    filter: &PartitionFilter,
) -> Result<Option<VectorPartitions>> {
    if !exists(tx, "vector_shard_repairs")? {
        return Ok(None);
    }
    let base = projection_name(projection);
    let pending = || Error::LimitExceeded("vector_shard_repair_pending".into());
    let state = query(
        tx,
        "SELECT phase,store,source_root,job_id,active_slot,active_generation FROM vector_shard_repairs WHERE projection=?",
        &[base.into()],
    )?;
    let active = state
        .first("active_generation")
        .and_then(Value::as_i64)
        .filter(|generation| *generation >= 1)
        .ok_or_else(pending)?;
    if state.first("phase").and_then(Value::as_str) != Some("ready")
        && state.first("job_id") == Some(&Value::Null)
    {
        return Err(pending());
    }
    if let Some(store) = store {
        let store = store_name(store);
        let root = query(
            tx,
            "SELECT rootpage FROM sqlite_master WHERE name=? AND type='table'",
            &[store.into()],
        )?;
        if root.is_empty()
            || state.first("store").and_then(Value::as_str) != Some(store)
            || state.first("source_root") != root.first("rootpage")
        {
            return Err(pending());
        }
    }
    let slot = i64::from(state.first("active_slot").and_then(Value::as_i64) == Some(1));
    let table = format!("{base}__admission_{slot}");
    if !exists(tx, &table)? {
        return Err(pending());
    }
    let rows = query(
        tx,
        &format!(
            "SELECT k.id,k.row_count,{} admission_key FROM vector_shard_keys k WHERE k.projection=? AND k.generation<=? AND k.retired_generation IS NULL AND k.row_count>0{} ORDER BY k.id LIMIT {}",
            crate::read_scope::read_admission_key_sql("k")?,
            filter.sql,
            MAX_FANOUT + 1
        ),
        &filtered_args(&[base.into(), active.into()], filter),
    )?;
    let keys = fanout_ids(&rows)?;
    let mut groups: Vec<(String, Vec<i64>)> = Vec::new();
    let mut sizes = BTreeMap::new();
    for (id, size, key) in &keys {
        sizes.insert(*id, *size);
        match groups.iter_mut().find(|(existing, _)| existing == key) {
            Some((_, members)) => members.push(*id),
            None => groups.push((key.clone(), vec![*id])),
        }
    }
    Ok(Some(VectorPartitions {
        table,
        ids: keys.iter().map(|(id, _, _)| *id).collect(),
        groups: groups.into_iter().map(|(_, members)| members).collect(),
        sizes,
    }))
}

fn shard_suffix(name: &str, bases: &[&str]) -> Option<(String, Option<i64>)> {
    if bases.contains(&name) {
        return Some((name.to_owned(), None));
    }
    let (base, suffix) = name.rsplit_once("__c")?;
    if !bases.contains(&base)
        || suffix.is_empty()
        || suffix.starts_with('0')
        || !suffix.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    let compartment = suffix.parse::<i64>().ok()?;
    (compartment <= 9_007_199_254_740_991).then(|| (base.to_owned(), Some(compartment)))
}

pub fn select_shard_tables(names: &[String], readable: Option<&[i64]>) -> Result<Vec<String>> {
    let allowed = readable
        .map(|ids| {
            ids.iter()
                .map(|id| crate::compartments::validate_compartment(*id))
                .collect::<Result<BTreeSet<_>>>()
        })
        .transpose()?;
    let bases: Vec<&str> = FTS_BASES
        .iter()
        .copied()
        .chain(["vec_embeddings", "vec_embeddings_staging"])
        .collect();
    let mut selected: Vec<(String, i64, String)> = names
        .iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter_map(|name| {
            let (base, compartment) = shard_suffix(name, &bases)?;
            match compartment {
                None => Some((base, 0, name.clone())),
                Some(c) if allowed.as_ref().is_none_or(|allowed| allowed.contains(&c)) => {
                    Some((base, c, name.clone()))
                }
                Some(_) => None,
            }
        })
        .collect();
    selected.sort();
    Ok(selected.into_iter().map(|(_, _, name)| name).collect())
}

pub fn physical_shard_tables(
    tx: &mut Tx<'_>,
    base: &str,
    readable: Option<&[i64]>,
) -> Result<Vec<String>> {
    let rows = query(
        tx,
        "SELECT name FROM sqlite_master WHERE type='table' AND (name=? OR name GLOB ?) ORDER BY name",
        &[base.into(), format!("{base}__c[0-9]*").into()],
    )?;
    select_shard_tables(&names(&rows), readable)
}

fn names(rows: &Rows) -> Vec<String> {
    (0..rows.len())
        .filter_map(|index| {
            rows.value(index, "name")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .collect()
}

fn vector_tables(tx: &mut Tx<'_>, pattern: &str) -> Result<Vec<String>> {
    Ok(names(&query(
        tx,
        "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB ? ORDER BY name",
        &[pattern.into()],
    )?))
}

fn compartment_shard(name: &str) -> Option<(String, i64)> {
    let (base, compartment) = shard_suffix(name, &["vec_embeddings", "vec_embeddings_staging"])?;
    compartment.map(|c| (base, c))
}

pub fn reset_vector_shards_in_tx(
    tx: &mut Tx<'_>,
    projection: &MaintenanceProjection,
) -> Result<()> {
    let base = projection_name(projection);
    tx.reset_vector_projection(base)?;
    for name in vector_tables(tx, &format!("{base}__c[0-9]*"))? {
        if compartment_shard(&name).is_some_and(|(shard, _)| shard == base) {
            run(tx, &format!("DROP TABLE {name}"), &[])?;
        }
    }
    Ok(())
}

pub fn delete_vectors_in_tx(tx: &mut Tx<'_>, ids: &[String]) -> Result<()> {
    for name in vector_tables(tx, "vec_embeddings*")? {
        let admission = name
            .strip_suffix("__admission_0")
            .or_else(|| name.strip_suffix("__admission_1"));
        match admission {
            Some(projection)
                if ["vec_embeddings", "vec_embeddings_staging"].contains(&projection) =>
            {
                for id in ids {
                    run(
                        tx,
                        &format!(
                            "DELETE FROM {name} WHERE id IN (SELECT json_array(embedding_id,generation) FROM vector_shard_members WHERE projection=? AND embedding_id=?)"
                        ),
                        &[projection.into(), id.as_str().into()],
                    )?;
                }
            }
            Some(_) => {}
            None if ["vec_embeddings", "vec_embeddings_staging"].contains(&name.as_str())
                || compartment_shard(&name).is_some() =>
            {
                for id in ids {
                    run(
                        tx,
                        &format!("DELETE FROM {name} WHERE id=?"),
                        &[id.as_str().into()],
                    )?;
                }
            }
            None => {}
        }
    }
    if exists(tx, "vector_shard_members")? {
        for id in ids {
            run(
                tx,
                "DELETE FROM vector_shard_members WHERE projection IN ('vec_embeddings','vec_embeddings_staging') AND embedding_id=?",
                &[id.as_str().into()],
            )?;
        }
    }
    Ok(())
}

pub fn swap_vector_shards_in_tx(
    tx: &mut Tx<'_>,
    active: &MaintenanceProjection,
    staging: &MaintenanceProjection,
) -> Result<()> {
    let active = projection_name(active);
    let staging = projection_name(staging);
    if active == staging {
        return Err(Error::Invalid("invalid_projection_slots".into()));
    }
    let existing: BTreeSet<String> = vector_tables(tx, "vec_embeddings*__c[0-9]*")?
        .into_iter()
        .filter(|name| compartment_shard(name).is_some())
        .collect();
    let compartments: BTreeSet<i64> = existing
        .iter()
        .filter_map(|name| compartment_shard(name).map(|(_, c)| c))
        .collect();
    for c in compartments {
        let old = format!("{active}__c{c}");
        let next = format!("{staging}__c{c}");
        let temp = format!("vec_embeddings_swap__c{c}");
        if existing.contains(&old) {
            run(tx, &format!("ALTER TABLE {old} RENAME TO {temp}"), &[])?;
        }
        if existing.contains(&next) && next != format!("vec_embeddings__c{c}") {
            run(
                tx,
                &format!("ALTER TABLE {next} RENAME TO vec_embeddings__c{c}"),
                &[],
            )?;
        }
        if existing.contains(&old) {
            run(
                tx,
                &format!("ALTER TABLE {temp} RENAME TO vec_embeddings_staging__c{c}"),
                &[],
            )?;
        }
    }
    Ok(())
}

pub fn purge_fts_agent_in_tx(tx: &mut Tx<'_>, agent_id: &str) -> Result<usize> {
    if agent_id.trim().is_empty() {
        return Err(Error::Isolation(IsolationErrorCode::AgentRequired));
    }
    tx.fts_purge_agent(agent_id)
}

pub fn synchronize_fts_writes_in_tx(tx: &mut Tx<'_>) -> Result<usize> {
    tx.fts_synchronize_writes()
}

pub const BRIDGE_MUTATING: &[&str] = &[
    "shards.project",
    "shards.fts_repair_step",
    "shards.fts_synchronize",
    "shards.fts_prepare_writer",
    "shards.fts_purge_agent",
    "shards.fts_prepare_fence",
    "shards.fts_publish_fence",
    "shards.fts_cancel_fence",
    "shards.vector_begin",
    "shards.vector_step",
    "shards.vector_publish",
    "shards.vector_cancel",
    "shards.bind_vector_writers",
    "shards.prepare_fence",
    "shards.publish_fence",
    "shards.cancel_fence",
    "shards.delete_vectors",
    "shards.reset_vector_shards",
    "shards.swap_vector_shards",
];

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BridgeProject {
    principal: IsolationPrincipal,
    now: String,
    mode: IndexProjectMode,
    store: MaintenanceVectorStore,
    projection: MaintenanceProjection,
    expected_generation: Option<u64>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BridgeFts {
    base: FtsBase,
    limit: Option<i64>,
    agent_id: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BridgeJob {
    job_id: String,
    limit: Option<u32>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BridgeVector {
    projection: MaintenanceProjection,
    store: Option<MaintenanceVectorStore>,
    job_id: Option<String>,
    limit: Option<i64>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BridgeBind {
    selection: Option<(MaintenanceProjection, MaintenanceVectorStore)>,
    initialize: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BridgeFilter {
    base: Option<FtsBase>,
    projection: Option<MaintenanceProjection>,
    store: Option<MaintenanceVectorStore>,
    sql: String,
    params: Vec<serde_json::Value>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BridgeIds {
    ids: Vec<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BridgeSwap {
    active: MaintenanceProjection,
    staging: MaintenanceProjection,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BridgeTables {
    base: Option<String>,
    names: Option<Vec<String>>,
    readable: Option<Vec<i64>>,
    alias: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BridgePartitions {
    table: String,
    ids: Vec<i64>,
    groups: Vec<Vec<i64>>,
    sizes: Vec<(i64, i64)>,
}

fn decode<T: serde::de::DeserializeOwned>(payload: &serde_json::Value) -> Result<T> {
    serde_json::from_value(payload.clone()).map_err(|e| Error::Invalid(e.to_string()))
}

fn encode<T: serde::Serialize>(value: T) -> Result<serde_json::Value> {
    serde_json::to_value(value).map_err(|e| Error::Invalid(e.to_string()))
}

fn filter(input: &BridgeFilter) -> Result<PartitionFilter> {
    Ok(PartitionFilter {
        sql: input.sql.clone(),
        params: input
            .params
            .iter()
            .map(|value| match value {
                serde_json::Value::Null => Ok(Value::Null),
                serde_json::Value::String(text) => Ok(Value::Text(text.clone())),
                serde_json::Value::Number(number) => number
                    .as_i64()
                    .map(Value::Integer)
                    .or_else(|| number.as_f64().map(Value::Real))
                    .ok_or_else(|| Error::Invalid("Invalid partition filter number".into())),
                _ => Err(Error::Invalid("Invalid partition filter parameter".into())),
            })
            .collect::<Result<_>>()?,
    })
}

fn required<T>(value: Option<T>, field: &str) -> Result<T> {
    value.ok_or_else(|| Error::Invalid(format!("Missing shard bridge field: {field}")))
}

fn vector_phase(phase: VectorRepairPhase) -> &'static str {
    match phase {
        VectorRepairPhase::Pending => "pending",
        VectorRepairPhase::Copying => "copying",
        VectorRepairPhase::Verify => "verify",
        VectorRepairPhase::Prepared => "prepared",
        VectorRepairPhase::Ready => "ready",
        VectorRepairPhase::Busy => "busy",
        VectorRepairPhase::Unavailable => "unavailable",
        VectorRepairPhase::Degraded => "degraded",
    }
}

pub fn pure_bridge(op: &str, payload: &serde_json::Value) -> Result<serde_json::Value> {
    match op {
        "shards.select_tables" => {
            let input: BridgeTables = decode(payload)?;
            encode(select_shard_tables(
                &required(input.names, "names")?,
                input.readable.as_deref(),
            )?)
        }
        _ => Err(Error::Invalid(format!(
            "Unknown shard bridge operation: {op}"
        ))),
    }
}

pub fn bridge(tx: &mut Tx<'_>, op: &str, payload: &serde_json::Value) -> Result<serde_json::Value> {
    match op {
        "shards.project" => {
            let input: BridgeProject = decode(payload)?;
            encode(project_in_tx(
                tx,
                &ProjectionInput {
                    principal: &input.principal,
                    mode: &input.mode,
                    store: &input.store,
                    projection: &input.projection,
                    expected_generation: input.expected_generation,
                    now: &input.now,
                },
            )?)
        }
        "shards.fts_repair_step" => {
            let input: BridgeFts = decode(payload)?;
            encode(tx.fts_repair_step(
                fts_base_name(input.base),
                input.limit.unwrap_or(PAGE),
                input.agent_id.as_deref(),
            )?)
        }
        "shards.fts_has_pending" => {
            let input: BridgeFts = decode(payload)?;
            encode(tx.fts_has_pending(fts_base_name(input.base), input.agent_id.as_deref())?)
        }
        "shards.fts_synchronize" => encode(synchronize_fts_writes_in_tx(tx)?),
        "shards.fts_prepare_writer" => encode(tx.prepare_fts_writer()?),
        "shards.fts_purge_agent" => {
            let input: BridgeFts = decode(payload)?;
            encode(purge_fts_agent_in_tx(
                tx,
                &required(input.agent_id, "agentId")?,
            )?)
        }
        "shards.fts_prepare_fence" => {
            let input: BridgeJob = decode(payload)?;
            let (prepared, updated) =
                tx.fts_prepare_fence(&input.job_id, i64::from(required(input.limit, "limit")?))?;
            encode(serde_json::json!({ "prepared": prepared, "updated": updated }))
        }
        "shards.fts_publish_fence" => {
            let input: BridgeJob = decode(payload)?;
            encode(tx.fts_publish_fence(&input.job_id)?)
        }
        "shards.fts_cancel_fence" => {
            let input: BridgeJob = decode(payload)?;
            encode(tx.fts_cancel_fence(&input.job_id)?)
        }
        "shards.vector_begin" => {
            let input: BridgeVector = decode(payload)?;
            encode(vectors::begin_job(
                tx,
                projection_name(&input.projection),
                store_name(&required(input.store, "store")?),
                &required(input.job_id, "jobId")?,
            )?)
        }
        "shards.vector_step" => {
            let input: BridgeVector = decode(payload)?;
            let (phase, updated) = vectors::step_job(
                tx,
                projection_name(&input.projection),
                input.limit.unwrap_or(PAGE),
            )?;
            encode(serde_json::json!({ "phase": vector_phase(phase), "updated": updated }))
        }
        "shards.vector_publish" => {
            let input: BridgeVector = decode(payload)?;
            encode(vectors::publish_job(
                tx,
                projection_name(&input.projection),
                &required(input.job_id, "jobId")?,
            )?)
        }
        "shards.vector_cancel" => {
            let input: BridgeVector = decode(payload)?;
            encode(vectors::cancel_job(
                tx,
                projection_name(&input.projection),
                &required(input.job_id, "jobId")?,
            )?)
        }
        "shards.vector_ready" => {
            let input: BridgeVector = decode(payload)?;
            encode(vectors::projection_ready(
                tx,
                projection_name(&input.projection),
                store_name(&required(input.store, "store")?),
            )?)
        }
        "shards.bind_vector_writers" => {
            let input: BridgeBind = decode(payload)?;
            encode(bind_vector_writers_in_tx(
                tx,
                input.selection.as_ref().map(|(p, s)| (p, s)),
                input.initialize,
            )?)
        }
        "shards.prepare_fence" | "shards.publish_fence" | "shards.cancel_fence" => {
            let input: BridgeJob = decode(payload)?;
            let fence = JobFence::open(tx, &input.job_id)?;
            match op {
                "shards.prepare_fence" => encode(
                    match prepare_fence_in_tx(tx, &fence, required(input.limit, "limit")?)? {
                        FencePhase::Prepared => "prepared",
                        FencePhase::Preparing => "preparing",
                        FencePhase::WaitingVectorProjection => "waiting-vector-projection",
                    },
                ),
                "shards.publish_fence" => encode(publish_fence_in_tx(tx, &fence)?),
                _ => encode(cancel_fence_in_tx(tx, &fence)?),
            }
        }
        "shards.admitted_fts" => {
            let input: BridgeFilter = decode(payload)?;
            encode(admitted_fts_partitions(
                tx,
                required(input.base, "base")?,
                &filter(&input)?,
            )?)
        }
        "shards.admitted_vector" => {
            let input: BridgeFilter = decode(payload)?;
            encode(
                admitted_vector_partitions(
                    tx,
                    &required(input.projection.clone(), "projection")?,
                    input.store.as_ref(),
                    &filter(&input)?,
                )?
                .map(|partitions| BridgePartitions {
                    table: partitions.table,
                    ids: partitions.ids,
                    groups: partitions.groups,
                    sizes: partitions.sizes.into_iter().collect(),
                }),
            )
        }
        "shards.physical_tables" => {
            let input: BridgeTables = decode(payload)?;
            encode(physical_shard_tables(
                tx,
                &required(input.base, "base")?,
                input.readable.as_deref(),
            )?)
        }
        "shards.missing_vector_predicate" => {
            let input: BridgeTables = decode(payload)?;
            encode(tx.missing_vector_predicate(
                &required(input.base, "base")?,
                &required(input.alias, "alias")?,
            )?)
        }
        "shards.delete_vectors" => {
            let input: BridgeIds = decode(payload)?;
            encode(delete_vectors_in_tx(tx, &input.ids)?)
        }
        "shards.reset_vector_shards" => {
            let input: BridgeVector = decode(payload)?;
            encode(reset_vector_shards_in_tx(tx, &input.projection)?)
        }
        "shards.swap_vector_shards" => {
            let input: BridgeSwap = decode(payload)?;
            encode(swap_vector_shards_in_tx(tx, &input.active, &input.staging)?)
        }
        _ => pure_bridge(op, payload),
    }
}

pub fn bind_vector_writers_in_tx(
    tx: &mut Tx<'_>,
    selection: Option<(&MaintenanceProjection, &MaintenanceVectorStore)>,
    initialize: bool,
) -> Result<()> {
    if !exists(tx, "vector_shard_repairs")? {
        return Ok(());
    }
    let rows = query(
        tx,
        "SELECT projection,store FROM vector_shard_repairs ORDER BY projection LIMIT 3",
        &[],
    )?;
    for index in 0..rows.len() {
        let base = rows.value(index, "projection").and_then(Value::as_str);
        let marked = rows.value(index, "store").and_then(Value::as_str);
        let (
            Some(base @ ("vec_embeddings" | "vec_embeddings_staging")),
            Some(marked @ ("embeddings" | "embeddings_staging")),
        ) = (base, marked)
        else {
            return Err(Error::Invalid("vector_projection_binding_invalid".into()));
        };
        let store = match selection {
            None => marked.to_owned(),
            Some((projection, store)) if projection_name(projection) == base => {
                store_name(store).to_owned()
            }
            Some((_, MaintenanceVectorStore::Embeddings)) => "embeddings_staging".to_owned(),
            Some((_, MaintenanceVectorStore::EmbeddingsStaging)) => "embeddings".to_owned(),
        };
        let base = base.to_owned();
        tx.prepare_vector_writer_with(&base, &store, initialize)?;
    }
    Ok(())
}
