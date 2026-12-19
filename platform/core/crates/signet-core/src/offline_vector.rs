use crate::{
    Error, Params, Result, Rows, Value, compartments, executor::Tx, maintenance_contract::*,
};

fn workspace(scope: &MaintenanceScope) -> Result<()> {
    scope.validate()?;
    match scope {
        MaintenanceScope::WorkspaceBackup { principal, .. } => principal.require_workspace(),
        _ => Err(Error::Invalid(
            "Vector maintenance requires workspace scope".into(),
        )),
    }
}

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

fn integer(rows: &Rows, field: &str) -> Result<i64> {
    rows.first(field)
        .and_then(Value::as_i64)
        .ok_or_else(|| Error::Invalid(format!("Invalid vector {field}")))
}

fn text(rows: &Rows, field: &str) -> Result<String> {
    rows.first(field)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| Error::Invalid(format!("Invalid vector {field}")))
}

fn natural(value: i64) -> Result<u64> {
    u64::try_from(value).map_err(|_| Error::Invalid("Invalid vector generation or count".into()))
}

pub(crate) fn projection_name(projection: &MaintenanceProjection) -> &'static str {
    match projection {
        MaintenanceProjection::Embeddings => "vec_embeddings",
        MaintenanceProjection::EmbeddingsStaging => "vec_embeddings_staging",
    }
}

pub(crate) fn store_name(store: &MaintenanceVectorStore) -> &'static str {
    match store {
        MaintenanceVectorStore::Embeddings => "embeddings",
        MaintenanceVectorStore::EmbeddingsStaging => "embeddings_staging",
    }
}

fn profile(encoded: Option<&Value>) -> Result<serde_json::Value> {
    let value: serde_json::Value = serde_json::from_str(
        encoded
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Invalid("Invalid embedding index profile".into()))?,
    )
    .map_err(|e| Error::Invalid(e.to_string()))?;
    if !value.is_object() {
        return Err(Error::Invalid("Invalid embedding index profile".into()));
    }
    Ok(value)
}

pub(crate) fn active(tx: &mut Tx<'_>) -> Result<(MaintenanceProjection, MaintenanceVectorStore)> {
    let default = (
        MaintenanceProjection::Embeddings,
        MaintenanceVectorStore::Embeddings,
    );
    if !exists(tx, "embedding_index_state")? {
        return Ok(default);
    }
    let state = query(
        tx,
        "SELECT active_profile_json,state,staging_profile_json FROM embedding_index_state WHERE id=1",
        &[],
    )?;
    if state.is_empty() {
        return Ok(default);
    }
    let active = profile(state.first("active_profile_json"))?;
    let projection = match active.get("projectionSlot") {
        None => MaintenanceProjection::Embeddings,
        Some(serde_json::Value::String(slot)) if slot == "active" => {
            MaintenanceProjection::Embeddings
        }
        Some(serde_json::Value::String(slot)) if slot == "staging" => {
            MaintenanceProjection::EmbeddingsStaging
        }
        _ => return Err(Error::Invalid("Invalid vector projection slot".into())),
    };
    let mut store = MaintenanceVectorStore::Embeddings;
    if state.first("state").and_then(Value::as_str) == Some("building") {
        let staged = profile(state.first("staging_profile_json"))?;
        match staged.get("projectionRebuild") {
            None | Some(serde_json::Value::Bool(false)) => {}
            Some(serde_json::Value::Bool(true)) => {
                store = MaintenanceVectorStore::EmbeddingsStaging
            }
            _ => return Err(Error::Invalid("Invalid embedding index profile".into())),
        }
    }
    Ok((projection, store))
}

fn dimensions(tx: &mut Tx<'_>, store: &str) -> Result<Option<u32>> {
    if !exists(tx, store)? {
        return Ok(None);
    }
    let columns = tx.table_columns(store)?;
    if !(0..columns.len())
        .any(|index| columns.value(index, "name").and_then(Value::as_str) == Some("dimensions"))
    {
        return Ok(None);
    }
    let rows = query(tx, &format!("SELECT dimensions FROM {store} LIMIT 1"), &[])?;
    if rows.is_empty() {
        return Ok(None);
    }
    let value = integer(&rows, "dimensions")?;
    if !(1..=65536).contains(&value) {
        return Err(Error::Invalid(
            "Embedding dimensions unavailable or invalid".into(),
        ));
    }
    Ok(Some(
        u32::try_from(value).map_err(|e| Error::Invalid(e.to_string()))?,
    ))
}

fn unresolved(tx: &mut Tx<'_>, base: &str, generation: i64) -> Result<u64> {
    if !exists(tx, "vector_shard_unresolved")? {
        return Ok(0);
    }
    natural(integer(
        &query(
            tx,
            "SELECT count(*) n FROM vector_shard_unresolved WHERE projection=? AND generation=?",
            &[base.into(), generation.into()],
        )?,
        "n",
    )?)
}

pub fn inspect(
    tx: &mut Tx<'_>,
    request: &OfflineVectorInspectRequest,
) -> Result<OfflineVectorInspectResponse> {
    workspace(&request.scope)?;
    tx.with_maintenance_budget(
        &MaintenanceBudget {
            max_rows: MAX_BUDGET_ROWS,
            max_bytes: MAX_PAGE_BYTES,
            max_work_units: MAX_WORK_UNITS,
            deadline_ms: 1000,
        },
        inspect_state,
    )
}

fn inspect_state(tx: &mut Tx<'_>) -> Result<OfflineVectorInspectResponse> {
    let (projection, store) = active(tx)?;
    let base = projection_name(&projection);
    let store_table = store_name(&store);
    let partitioned = exists(tx, "vector_shard_repairs")?;
    let count = if exists(tx, store_table)? {
        natural(integer(
            &query(tx, &format!("SELECT count(*) n FROM {store_table}"), &[])?,
            "n",
        )?)?
    } else {
        0
    };
    let generation = if partitioned {
        query(
            tx,
            "SELECT active_generation FROM vector_shard_repairs WHERE projection=?",
            &[base.into()],
        )?
        .first("active_generation")
        .and_then(Value::as_i64)
        .unwrap_or(0)
    } else {
        0
    };
    Ok(OfflineVectorInspectResponse {
        partitioned,
        count,
        dimensions: dimensions(tx, store_table)?,
        projection,
        store,
        unresolved: unresolved(tx, base, generation)?,
    })
}

pub(crate) fn state(tx: &mut Tx<'_>, base: &str) -> Result<Rows> {
    let rows = query(
        tx,
        "SELECT * FROM vector_shard_repairs WHERE projection=?",
        &[base.into()],
    )?;
    if rows.is_empty() {
        return Err(Error::Invalid("Vector repair marker missing".into()));
    }
    Ok(rows)
}

pub(crate) fn generation(state: &Rows) -> Result<i64> {
    let generation = match state.first("building_generation") {
        Some(Value::Integer(value)) => *value,
        Some(Value::Null) => integer(state, "active_generation")?,
        _ => return Err(Error::Invalid("Invalid vector generation".into())),
    };
    natural(generation)?;
    Ok(generation)
}

fn response(
    tx: &mut Tx<'_>,
    base: &str,
    phase: VectorRepairPhase,
    processed: u64,
) -> Result<IndexAdmissionRepairStepResponse> {
    let state = state(tx, base)?;
    let generation = generation(&state)?;
    let unresolved = unresolved(tx, base, generation)?;
    let complete = matches!(phase, VectorRepairPhase::Ready) && unresolved == 0;
    Ok(IndexAdmissionRepairStepResponse {
        phase,
        cursor: Some(text(&state, "cursor")?),
        generation: natural(generation)?,
        processed,
        unresolved,
        complete,
    })
}

fn vector_definition(tx: &mut Tx<'_>, base: &str) -> Result<Option<u32>> {
    let rows = query(
        tx,
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?",
        &[base.into()],
    )?;
    let Some(definition) = rows.first("sql").and_then(Value::as_str) else {
        return Ok(None);
    };
    let pattern = regex::Regex::new(r"(?i)embedding\s+FLOAT\[(\d+)\]")
        .map_err(|e| Error::Invalid(e.to_string()))?;
    pattern
        .captures(definition)
        .and_then(|capture| capture.get(1))
        .map(|value| {
            value
                .as_str()
                .parse::<u32>()
                .map_err(|e| Error::Invalid(e.to_string()))
        })
        .transpose()
}

fn generated(tx: &mut Tx<'_>, sql: &str) -> Result<()> {
    for statement in sql.split(';').map(str::trim).filter(|s| !s.is_empty()) {
        run(tx, statement, &[])?;
    }
    Ok(())
}

fn move_row(
    tx: &mut Tx<'_>,
    movement: &compartments::VectorAdmissionMove<'_>,
    id: &str,
) -> Result<()> {
    let base = movement.base;
    let store = movement.store;
    let generation = movement.generation;
    let vector_bytes = movement
        .vector_bytes
        .ok_or_else(|| Error::Invalid("Vector byte size required".into()))?;
    run(tx, "DELETE FROM _vector_admission_wanted", &[])?;
    run(
        tx,
        "INSERT INTO _vector_admission_wanted VALUES(?)",
        &[id.into()],
    )?;
    generated(tx, &compartments::vector_admission_move_sql(movement)?)?;
    let member = query(
        tx,
        "SELECT 1 FROM vector_shard_members WHERE projection=? AND generation=? AND embedding_id=?",
        &[base.into(), generation.into(), id.into()],
    )?;
    if member.is_empty() {
        let rows = compartments::vector_admission_rows_sql(store, "?", Some(base))?;
        if !query(
            tx,
            &format!(
                "SELECT 1 FROM ({rows}) r JOIN {store} e ON e.id=r.id WHERE length(e.vector)=?"
            ),
            &[id.into(), vector_bytes.into()],
        )?
        .is_empty()
        {
            return Err(Error::Invalid("Vector repair payload missing".into()));
        }
        run(
            tx,
            "INSERT OR IGNORE INTO vector_shard_unresolved VALUES(?,?,?)",
            &[base.into(), generation.into(), id.into()],
        )?;
    } else {
        run(
            tx,
            "DELETE FROM vector_shard_unresolved WHERE projection=? AND generation=? AND embedding_id=?",
            &[base.into(), generation.into(), id.into()],
        )?;
    }
    Ok(())
}

fn verify_row(
    tx: &mut Tx<'_>,
    base: &str,
    store: &str,
    table: &str,
    generation: i64,
    dims: u32,
    id: &str,
) -> Result<()> {
    let applicable = format!(
        "SELECT id FROM org_jobs WHERE (kind='classify' AND status IN ('pending','running','failed')) OR (kind='classify-preparing' AND id=(SELECT job_id FROM vector_shard_repairs WHERE projection='{base}'))"
    );
    let admission = |alias: &str| {
        format!(
            "json_array({alias}.agent_id,{alias}.visibility,{alias}.project,{alias}.compartment_id,{alias}.embedding_compartment_id,json((SELECT json_group_array(value) FROM (SELECT value FROM json_each({alias}.in_flight_jobs) WHERE value IN ({applicable}) ORDER BY value))),{alias}.recall_kind)"
        )
    };
    let rows = compartments::vector_admission_rows_sql(store, "?", Some(base))?;
    let expected = query(
        tx,
        &format!(
            "SELECT {} admission FROM ({rows}) r JOIN {store} e ON e.id=r.id WHERE length(e.vector)=?",
            admission("r")
        ),
        &[id.into(), (i64::from(dims) * 4).into()],
    )?;
    if expected.is_empty() {
        return Ok(());
    }
    let actual = query(
        tx,
        &format!(
            "SELECT {} admission FROM vector_shard_members m JOIN vector_shard_keys k ON k.id=m.partition_id JOIN {table}_rowids v ON v.id=json_array(m.embedding_id,m.generation) WHERE m.projection=? AND m.generation=? AND m.embedding_id=?",
            admission("k")
        ),
        &[base.into(), generation.into(), id.into()],
    )?;
    if actual.first("admission") != expected.first("admission") {
        return Err(Error::Invalid("Vector repair verification failed".into()));
    }
    Ok(())
}

pub fn admission_repair_step(
    tx: &mut Tx<'_>,
    request: &IndexAdmissionRepairStepRequest,
) -> Result<IndexAdmissionRepairStepResponse> {
    workspace(&request.scope)?;
    request.budget.validate()?;
    tx.with_maintenance_budget(&request.budget, |tx| repair_step(tx, request))
}

fn repair_step(
    tx: &mut Tx<'_>,
    request: &IndexAdmissionRepairStepRequest,
) -> Result<IndexAdmissionRepairStepResponse> {
    let store = if request.resolve_active_store == Some(true) {
        bound_store(tx, &request.projection)?
    } else {
        store_name(&request.store)
    };
    repair_kernel(
        tx,
        projection_name(&request.projection),
        store,
        request.expected_generation,
        &request.budget,
    )
}

pub(crate) fn bound_store(
    tx: &mut Tx<'_>,
    projection: &MaintenanceProjection,
) -> Result<&'static str> {
    let (active_projection, store) = active(tx)?;
    if projection_name(&active_projection) == projection_name(projection) {
        Ok(store_name(&store))
    } else {
        Ok(match store {
            MaintenanceVectorStore::Embeddings => "embeddings_staging",
            MaintenanceVectorStore::EmbeddingsStaging => "embeddings",
        })
    }
}

pub(crate) fn repair_kernel(
    tx: &mut Tx<'_>,
    base: &str,
    store: &str,
    expected_generation: Option<u64>,
    budget: &MaintenanceBudget,
) -> Result<IndexAdmissionRepairStepResponse> {
    if !exists(tx, "vector_shard_repairs")? || !exists(tx, store)? || !exists(tx, base)? {
        return Ok(IndexAdmissionRepairStepResponse {
            phase: VectorRepairPhase::Unavailable,
            cursor: None,
            generation: 0,
            processed: 0,
            unresolved: 0,
            complete: false,
        });
    }
    let initial = state(tx, base)?;
    let current_generation = natural(generation(&initial)?)?;
    if expected_generation.is_some_and(|expected| expected != current_generation) {
        return Err(Error::Invalid("Vector repair generation conflict".into()));
    }
    if initial.first("job_id") != Some(&Value::Null) {
        return response(tx, base, VectorRepairPhase::Busy, 0);
    }
    let Some(dims) = vector_definition(tx, base)?.or(dimensions(tx, store)?) else {
        return response(tx, base, VectorRepairPhase::Unavailable, 0);
    };
    if !(1..=65536).contains(&dims) {
        return Err(Error::Invalid(
            "Embedding dimensions unavailable or invalid".into(),
        ));
    }
    tx.prepare_vector_writer(base, store)?;
    let state = state(tx, base)?;
    let phase = text(&state, "phase")?;
    let slot = integer(&state, "active_slot")?;
    if slot != 0 && slot != 1 {
        return Err(Error::Invalid("Invalid vector slot".into()));
    }
    let target = format!("{base}__admission_{}", 1 - slot);
    if phase == "ready" {
        return response(tx, base, VectorRepairPhase::Ready, 0);
    }
    if phase == "pending" {
        run(tx, &format!("DROP TABLE IF EXISTS {target}"), &[])?;
        run(
            tx,
            &format!(
                "CREATE VIRTUAL TABLE {target} USING vec0(id TEXT PRIMARY KEY,admission INTEGER partition key,embedding FLOAT[{dims}] distance_metric=cosine,chunk_size=64)"
            ),
            &[],
        )?;
        run(
            tx,
            "UPDATE vector_shard_repairs SET phase='copying',store=?,active_generation=MAX(active_generation,1),building_generation=MAX(active_generation,last_generation)+1,last_generation=MAX(active_generation,last_generation)+1,cursor='',job_id=NULL WHERE projection=?",
            &[store.into(), base.into()],
        )?;
        tx.prepare_vector_writer(base, store)?;
        return response(tx, base, VectorRepairPhase::Copying, 0);
    }
    let generation = integer(&state, "building_generation")?;
    if generation <= integer(&state, "active_generation")? {
        return Err(Error::Invalid("Invalid vector repair generation".into()));
    }
    let limit = budget.max_rows.min(100);
    let dirty = if phase == "copying" {
        Rows::default()
    } else {
        query(
            tx,
            "SELECT embedding_id id FROM vector_shard_dirty WHERE projection=? AND generation=? ORDER BY embedding_id LIMIT ?",
            &[base.into(), generation.into(), i64::from(limit).into()],
        )?
    };
    if phase == "prepared" && dirty.is_empty() {
        run(
            tx,
            "UPDATE vector_shard_keys SET retired_generation=? WHERE projection=? AND generation<? AND retired_generation IS NULL",
            &[generation.into(), base.into(), generation.into()],
        )?;
        run(
            tx,
            "UPDATE vector_shard_repairs SET phase='ready',active_slot=1-active_slot,active_generation=building_generation,building_generation=NULL,cursor='',job_id=NULL WHERE projection=?",
            &[base.into()],
        )?;
        tx.prepare_vector_writer(base, store)?;
        return response(tx, base, VectorRepairPhase::Ready, 0);
    }
    if phase != "copying" && phase != "verify" && phase != "prepared" {
        return Err(Error::Invalid("Invalid vector repair phase".into()));
    }
    let cursor = text(&state, "cursor")?;
    let replay_dirty = !dirty.is_empty();
    let page = if replay_dirty {
        dirty
    } else {
        query(
            tx,
            &format!("SELECT id FROM {store} WHERE id>? ORDER BY id LIMIT ?"),
            &[cursor.clone().into(), i64::from(limit).into()],
        )?
    };
    run(
        tx,
        "CREATE TEMP TABLE IF NOT EXISTS _vector_admission_wanted(id TEXT PRIMARY KEY)",
        &[],
    )?;
    let previous = format!("{base}__admission_{slot}");
    let fallback = if exists(tx, &previous)? {
        previous.as_str()
    } else {
        base
    };
    let mut bytes = 0_u64;
    let mut processed = 0_u64;
    let mut last = cursor;
    for index in 0..page.len() {
        let id = page
            .value(index, "id")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Invalid("Invalid vector cursor".into()))?;
        let admission =
            compartments::vector_admission_rows_sql(store, "_budget_embedding.id", Some(base))?;
        let size = query(
            tx,
            &format!(
                "SELECT coalesce(length(_budget_embedding.vector),?)+length(CAST(_budget_embedding.id AS BLOB))+coalesce((SELECT length(CAST(json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind) AS BLOB)) FROM ({admission}) r),0) bytes FROM {store} _budget_embedding WHERE _budget_embedding.id=?"
            ),
            &[(i64::from(dims) * 4).into(), id.into()],
        )?;
        let needed = natural(size.first("bytes").and_then(Value::as_i64).unwrap_or(0))?;
        if needed > budget.max_bytes {
            return Err(Error::LimitExceeded(
                "Vector repair row exceeds byte budget".into(),
            ));
        }
        if bytes.saturating_add(needed) > budget.max_bytes {
            break;
        }
        bytes += needed;
        if phase == "copying" || replay_dirty {
            move_row(
                tx,
                &compartments::VectorAdmissionMove {
                    base,
                    store,
                    table: &target,
                    wanted: "(SELECT id FROM _vector_admission_wanted)",
                    generation,
                    preparing: true,
                    fallback_table: fallback,
                    vector_bytes: Some(i64::from(dims) * 4),
                },
                id,
            )?;
        } else {
            verify_row(tx, base, store, &target, generation, dims, id)?;
        }
        if replay_dirty {
            run(
                tx,
                "DELETE FROM vector_shard_dirty WHERE projection=? AND generation=? AND embedding_id=?",
                &[base.into(), generation.into(), id.into()],
            )?;
        }
        last = id.to_owned();
        processed += 1;
    }
    let done = processed == u64::try_from(page.len()).map_err(|e| Error::Invalid(e.to_string()))?
        && page.len() < usize::try_from(limit).map_err(|e| Error::Invalid(e.to_string()))?;
    let next_phase = if replay_dirty || (done && phase == "copying") {
        "verify"
    } else if done {
        "prepared"
    } else {
        phase.as_str()
    };
    run(
        tx,
        "UPDATE vector_shard_repairs SET phase=?,cursor=? WHERE projection=?",
        &[
            next_phase.into(),
            if replay_dirty || done {
                "".into()
            } else {
                last.into()
            },
            base.into(),
        ],
    )?;
    response(
        tx,
        base,
        match next_phase {
            "copying" => VectorRepairPhase::Copying,
            "verify" => VectorRepairPhase::Verify,
            "prepared" => VectorRepairPhase::Prepared,
            _ => return Err(Error::Invalid("Invalid vector repair phase".into())),
        },
        processed,
    )
}

fn base_name(base: &str) -> Result<&'static str> {
    match base {
        "vec_embeddings" => Ok("vec_embeddings"),
        "vec_embeddings_staging" => Ok("vec_embeddings_staging"),
        _ => Err(Error::Invalid("vector_projection_binding_invalid".into())),
    }
}

fn stored(state: &Rows) -> Result<&'static str> {
    match state.first("store").and_then(Value::as_str) {
        Some("embeddings") => Ok("embeddings"),
        Some("embeddings_staging") => Ok("embeddings_staging"),
        _ => Err(Error::Invalid("vector_repair_not_started".into())),
    }
}

fn slot(state: &Rows) -> i64 {
    i64::from(state.first("active_slot").and_then(Value::as_i64) == Some(1))
}

pub(crate) fn projection_ready(tx: &mut Tx<'_>, base: &str, store: &str) -> Result<bool> {
    let base = base_name(base)?;
    if !exists(tx, "vector_shard_repairs")? {
        return Ok(false);
    }
    let state = query(
        tx,
        "SELECT phase,store,source_root,job_id,active_slot,active_generation FROM vector_shard_repairs WHERE projection=?",
        &[base.into()],
    )?;
    if state.first("phase").and_then(Value::as_str) != Some("ready")
        || state.first("job_id") != Some(&Value::Null)
        || state.first("store").and_then(Value::as_str) != Some(store)
        || !state
            .first("active_generation")
            .and_then(Value::as_i64)
            .is_some_and(|generation| generation >= 1)
    {
        return Ok(false);
    }
    let root = query(
        tx,
        "SELECT rootpage FROM sqlite_master WHERE name=? AND type='table'",
        &[store.into()],
    )?;
    if root.first("rootpage").and_then(Value::as_i64).is_none()
        || state.first("source_root") != root.first("rootpage")
    {
        return Ok(false);
    }
    let admission = format!("{base}__admission_{}", slot(&state));
    Ok(vector_definition(tx, base)?.is_some_and(|dims| {
        vector_definition(tx, &admission)
            .ok()
            .flatten()
            .is_some_and(|actual| actual == dims)
    }))
}

pub(crate) fn begin_job(tx: &mut Tx<'_>, base: &str, store: &str, job: &str) -> Result<()> {
    let base = base_name(base)?;
    let state = query(
        tx,
        "SELECT phase,active_slot,active_generation,job_id,building_generation FROM vector_shard_repairs WHERE projection=?",
        &[base.into()],
    )?;
    let active = state
        .first("active_generation")
        .and_then(Value::as_i64)
        .ok_or_else(|| Error::Invalid("vector_repair_marker_missing".into()))?;
    let owned = state.first("job_id").and_then(Value::as_str) == Some(job);
    if owned
        && state
            .first("building_generation")
            .and_then(Value::as_i64)
            .is_some()
    {
        return Ok(());
    }
    let phase = text(&state, "phase")?;
    if phase != "ready" && phase != "pending" {
        if owned {
            return Ok(());
        }
        return Err(Error::Conflict("vector_repair_busy".into()));
    }
    if vector_definition(tx, base)?.is_none() {
        return Err(Error::Invalid("vector_projection_unavailable".into()));
    }
    if phase != "ready" || active < 1 {
        return Err(Error::Conflict("vector_repair_busy".into()));
    }
    tx.prepare_vector_writer(base, store)?;
    if query(
        tx,
        "SELECT phase FROM vector_shard_repairs WHERE projection=?",
        &[base.into()],
    )?
    .first("phase")
    .and_then(Value::as_str)
        != Some("ready")
    {
        return Err(Error::Conflict("vector_repair_busy".into()));
    }
    run(
        tx,
        "UPDATE vector_shard_repairs SET phase='pending',store=?,active_generation=MAX(active_generation,1),building_generation=MAX(active_generation,last_generation)+1,last_generation=MAX(active_generation,last_generation)+1,cursor='',job_id=? WHERE projection=?",
        &[store.into(), job.into(), base.into()],
    )?;
    tx.prepare_vector_writer(base, store)?;
    Ok(())
}

struct JobPage {
    ids: Vec<String>,
    partition: Option<i64>,
}

fn job_checkpoint(tx: &mut Tx<'_>, job: &str, path: &str, cursor: &str) -> Result<(i64, String)> {
    let version = query(
        tx,
        "SELECT json_extract(progress_json,?) version FROM org_jobs WHERE id=?",
        &[path.into(), job.into()],
    )?;
    if version.first("version").and_then(Value::as_i64) != Some(1) || cursor.is_empty() {
        return Ok((0, String::new()));
    }
    let invalid = || Error::Invalid("vector_repair_cursor_invalid".into());
    let parsed: serde_json::Value = serde_json::from_str(cursor).map_err(|_| invalid())?;
    let partition = parsed
        .get("partition")
        .and_then(serde_json::Value::as_i64)
        .filter(|partition| *partition >= 0)
        .ok_or_else(invalid)?;
    let id = parsed
        .get("id")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(invalid)?;
    Ok((partition, id.to_owned()))
}

fn job_page(
    tx: &mut Tx<'_>,
    base: &str,
    store: &str,
    generation: i64,
    checkpoint: &(i64, String),
    limit: i64,
) -> Result<JobPage> {
    let next = query(
        tx,
        "SELECT partition_id FROM vector_shard_repair_partitions WHERE projection=? AND generation=? AND partition_id>=? ORDER BY partition_id LIMIT 1",
        &[base.into(), generation.into(), checkpoint.0.into()],
    )?;
    let Some(partition) = next.first("partition_id") else {
        return Ok(JobPage {
            ids: Vec::new(),
            partition: None,
        });
    };
    let partition = partition
        .as_i64()
        .ok_or_else(|| Error::Invalid("vector_repair_cursor_invalid".into()))?;
    let after = if partition == checkpoint.0 {
        checkpoint.1.clone()
    } else {
        String::new()
    };
    let rows = query(
        tx,
        &format!(
            "SELECT m.embedding_id id FROM vector_shard_members m INDEXED BY idx_vector_shard_members_partition JOIN vector_shard_keys k ON k.id=m.partition_id JOIN {store} e ON e.id=m.embedding_id WHERE m.partition_id=? AND m.embedding_id>? AND k.retired_generation IS NULL ORDER BY m.embedding_id LIMIT ?"
        ),
        &[partition.into(), after.into(), limit.into()],
    )?;
    Ok(JobPage {
        ids: ids(&rows, "id")?,
        partition: Some(partition),
    })
}

fn ids(rows: &Rows, field: &str) -> Result<Vec<String>> {
    (0..rows.len())
        .map(|index| {
            rows.value(index, field)
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or_else(|| Error::Invalid("vector_repair_cursor_invalid".into()))
        })
        .collect()
}

struct JobRepair<'a> {
    base: &'a str,
    store: &'a str,
    job: &'a str,
    table: String,
    fallback: String,
    generation: i64,
    active: i64,
    dims: u32,
}

impl JobRepair<'_> {
    fn enroll(&self, tx: &mut Tx<'_>, id: &str) -> Result<()> {
        let rows =
            compartments::vector_admission_rows_sql(self.store, "candidate.id", Some(self.base))?;
        let parts = query(
            tx,
            &format!(
                "SELECT DISTINCT m.partition_id FROM org_jobs j CROSS JOIN {} candidate CROSS JOIN vector_shard_members m CROSS JOIN vector_shard_keys k WHERE j.id=? AND candidate.id=? AND candidate.agent_id=json_extract(j.params_json,'$.target.agentId') AND m.projection=? AND m.embedding_id=candidate.id AND k.id=m.partition_id AND k.retired_generation IS NULL AND k.generation<=? AND NOT EXISTS(SELECT 1 FROM vector_shard_repair_partitions p WHERE p.projection=? AND p.generation=? AND p.partition_id=m.partition_id) AND EXISTS(SELECT 1 FROM ({rows}) r,json_each(r.in_flight_jobs) labels WHERE labels.value=j.id) LIMIT 4097",
                self.store
            ),
            &[
                self.job.into(),
                id.into(),
                self.base.into(),
                self.active.into(),
                self.base.into(),
                self.generation.into(),
            ],
        )?;
        for index in 0..parts.len() {
            run(
                tx,
                "INSERT OR IGNORE INTO vector_shard_repair_partitions VALUES(?,?,?)",
                &[
                    self.base.into(),
                    self.generation.into(),
                    parts
                        .value(index, "partition_id")
                        .cloned()
                        .unwrap_or(Value::Null),
                ],
            )?;
        }
        if !parts.is_empty()
            && integer(
                &query(
                    tx,
                    "SELECT count(*) n FROM (SELECT 1 FROM vector_shard_repair_partitions WHERE projection=? AND generation=? LIMIT 4097)",
                    &[self.base.into(), self.generation.into()],
                )?,
                "n",
            )? == 4097
        {
            return Err(Error::LimitExceeded("vector_shard_fanout_limit".into()));
        }
        Ok(())
    }

    fn movement(&self) -> compartments::VectorAdmissionMove<'_> {
        compartments::VectorAdmissionMove {
            base: self.base,
            store: self.store,
            table: &self.table,
            wanted: "(SELECT id FROM _vector_admission_wanted)",
            generation: self.generation,
            preparing: true,
            fallback_table: &self.fallback,
            vector_bytes: Some(i64::from(self.dims) * 4),
        }
    }

    fn relocate(&self, tx: &mut Tx<'_>, id: &str) -> Result<()> {
        if query(
            tx,
            "SELECT 1 FROM vector_shard_members m JOIN vector_shard_repair_partitions p ON p.partition_id=m.partition_id JOIN vector_shard_keys k ON k.id=m.partition_id WHERE p.projection=? AND p.generation=? AND m.embedding_id=? AND k.retired_generation IS NULL LIMIT 1",
            &[self.base.into(), self.generation.into(), id.into()],
        )?
        .is_empty()
        {
            run(
                tx,
                &format!("DELETE FROM {} WHERE id=json_array(?,?)", self.table),
                &[id.into(), self.generation.into()],
            )?;
            for journal in ["vector_shard_members", "vector_shard_unresolved"] {
                run(
                    tx,
                    &format!(
                        "DELETE FROM {journal} WHERE projection=? AND generation=? AND embedding_id=?"
                    ),
                    &[self.base.into(), self.generation.into(), id.into()],
                )?;
            }
            return Ok(());
        }
        move_row(tx, &self.movement(), id)
    }

    fn checkpoint(
        &self,
        tx: &mut Tx<'_>,
        path: &str,
        page: &JobPage,
        cursor: &str,
        limit: i64,
    ) -> Result<Option<String>> {
        let Some(partition) = page.partition else {
            return Ok(None);
        };
        let finished = i64::try_from(page.ids.len()).unwrap_or(i64::MAX) < limit;
        let saved = serde_json::json!({
            "partition": if finished { partition + 1 } else { partition },
            "id": if finished { "" } else { cursor },
        })
        .to_string();
        run(
            tx,
            "UPDATE org_jobs SET progress_json=json_set(json_remove(COALESCE(progress_json,'{}'),'$.vectorPreparation'),?,1) WHERE id=?",
            &[path.into(), self.job.into()],
        )?;
        Ok(Some(saved))
    }
}

pub(crate) fn step_job(
    tx: &mut Tx<'_>,
    base: &str,
    limit: i64,
) -> Result<(VectorRepairPhase, u64)> {
    let base = base_name(base)?;
    if !(1..=100).contains(&limit) {
        return Err(Error::Invalid("vector_repair_batch_limit".into()));
    }
    let state = state(tx, base)?;
    let store = stored(&state)?;
    let generation = state
        .first("building_generation")
        .and_then(Value::as_i64)
        .ok_or_else(|| Error::Invalid("vector_repair_not_started".into()))?;
    let cursor = text(&state, "cursor")?;
    let job = text(&state, "job_id")?;
    tx.prepare_vector_writer(base, store)?;
    let table = format!("{base}__admission_{}", slot(&state));
    let fallback = if exists(tx, &table)? {
        table.clone()
    } else {
        base.to_owned()
    };
    let dims = vector_definition(tx, base)?
        .ok_or_else(|| Error::Invalid("vector_projection_unavailable".into()))?;
    run(
        tx,
        "CREATE TEMP TABLE IF NOT EXISTS _vector_admission_wanted(id TEXT PRIMARY KEY)",
        &[],
    )?;
    let repair = JobRepair {
        base,
        store,
        job: &job,
        table,
        fallback,
        generation,
        active: integer(&state, "active_generation")?,
        dims,
    };
    let phase = text(&state, "phase")?;
    if phase == "pending" {
        let page = query(
            tx,
            &format!(
                "SELECT candidate.id,candidate.rowid scan_rowid FROM {store} candidate WHERE candidate.agent_id=(SELECT json_extract(params_json,'$.target.agentId') FROM org_jobs WHERE id=?) AND candidate.rowid>CAST(? AS INTEGER) ORDER BY candidate.rowid LIMIT ?"
            ),
            &[job.as_str().into(), cursor.into(), limit.into()],
        )?;
        let mut last = String::new();
        for index in 0..page.len() {
            let id = page
                .value(index, "id")
                .and_then(Value::as_str)
                .ok_or_else(|| Error::Invalid("vector_repair_cursor_invalid".into()))?;
            let rowid = page
                .value(index, "scan_rowid")
                .and_then(Value::as_i64)
                .ok_or_else(|| Error::Invalid("vector_repair_cursor_invalid".into()))?;
            repair.enroll(tx, id)?;
            last = rowid.to_string();
        }
        let copying = i64::try_from(page.len()).unwrap_or(i64::MAX) < limit;
        run(
            tx,
            "UPDATE vector_shard_repairs SET phase=?,cursor=? WHERE projection=?",
            &[
                if copying { "copying" } else { "pending" }.into(),
                if copying { String::new() } else { last }.into(),
                base.into(),
            ],
        )?;
        let processed = natural(i64::try_from(page.len()).unwrap_or(i64::MAX))?;
        return Ok((
            if copying {
                VectorRepairPhase::Copying
            } else {
                VectorRepairPhase::Pending
            },
            processed,
        ));
    }
    let path = format!("$.vectorPreparationCursor.{base}");
    if phase == "copying" {
        let checkpoint = job_checkpoint(tx, &job, &path, &cursor)?;
        let page = job_page(tx, base, store, generation, &checkpoint, limit)?;
        for id in &page.ids {
            repair.relocate(tx, id)?;
        }
        let last = page.ids.last().cloned().unwrap_or(cursor);
        let saved = repair.checkpoint(tx, &path, &page, &last, limit)?;
        run(
            tx,
            "UPDATE vector_shard_repairs SET phase=?,cursor=? WHERE projection=?",
            &[
                if saved.is_none() { "verify" } else { "copying" }.into(),
                saved.clone().unwrap_or_default().into(),
                base.into(),
            ],
        )?;
        return Ok((
            if saved.is_none() {
                VectorRepairPhase::Verify
            } else {
                VectorRepairPhase::Copying
            },
            natural(i64::try_from(page.ids.len()).unwrap_or(i64::MAX))?,
        ));
    }
    let dirty = ids(
        &query(
            tx,
            "SELECT embedding_id FROM vector_shard_dirty WHERE projection=? AND generation=? ORDER BY embedding_id LIMIT ?",
            &[base.into(), generation.into(), limit.into()],
        )?,
        "embedding_id",
    )?;
    if !dirty.is_empty() {
        for id in &dirty {
            repair.relocate(tx, id)?;
            run(
                tx,
                "DELETE FROM vector_shard_dirty WHERE projection=? AND generation=? AND embedding_id=?",
                &[base.into(), generation.into(), id.as_str().into()],
            )?;
        }
        run(
            tx,
            "UPDATE vector_shard_repairs SET phase='verify',cursor='' WHERE projection=?",
            &[base.into()],
        )?;
        return Ok((
            VectorRepairPhase::Verify,
            natural(i64::try_from(dirty.len()).unwrap_or(i64::MAX))?,
        ));
    }
    if phase == "prepared" {
        return Ok((VectorRepairPhase::Prepared, 0));
    }
    if phase != "verify" {
        return Err(Error::Invalid("vector_repair_invalid_phase".into()));
    }
    let checkpoint = job_checkpoint(tx, &job, &path, &cursor)?;
    let page = job_page(tx, base, store, generation, &checkpoint, limit)?;
    for id in &page.ids {
        verify_row(tx, base, store, &repair.table, generation, dims, id)?;
    }
    let last = page.ids.last().cloned().unwrap_or(cursor);
    let saved = repair.checkpoint(tx, &path, &page, &last, limit)?;
    run(
        tx,
        "UPDATE vector_shard_repairs SET phase=?,cursor=? WHERE projection=?",
        &[
            if saved.is_none() {
                "prepared"
            } else {
                "verify"
            }
            .into(),
            saved.clone().unwrap_or_default().into(),
            base.into(),
        ],
    )?;
    Ok((
        if saved.is_none() {
            VectorRepairPhase::Prepared
        } else {
            VectorRepairPhase::Verify
        },
        natural(i64::try_from(page.ids.len()).unwrap_or(i64::MAX))?,
    ))
}

pub(crate) fn publish_job(tx: &mut Tx<'_>, base: &str, job: &str) -> Result<()> {
    let base = base_name(base)?;
    let state = state(tx, base)?;
    let building = state.first("building_generation").and_then(Value::as_i64);
    if state.first("phase").and_then(Value::as_str) != Some("prepared")
        || state.first("job_id").and_then(Value::as_str) != Some(job)
        || building.is_none()
    {
        return Err(Error::Invalid("vector_repair_not_prepared".into()));
    }
    let store = stored(&state)?;
    if !query(
        tx,
        "SELECT 1 FROM vector_shard_dirty WHERE projection=? AND generation=? LIMIT 1",
        &[base.into(), building.into()],
    )?
    .is_empty()
    {
        return Err(Error::Conflict(
            "vector_repair_changed_after_verification".into(),
        ));
    }
    run(
        tx,
        "UPDATE vector_shard_keys SET retired_generation=? WHERE projection=? AND generation<? AND retired_generation IS NULL AND id IN(SELECT partition_id FROM vector_shard_repair_partitions WHERE projection=? AND generation=?)",
        &[
            building.into(),
            base.into(),
            building.into(),
            base.into(),
            building.into(),
        ],
    )?;
    run(
        tx,
        "UPDATE org_jobs SET kind=CASE kind WHEN 'classify-preparing' THEN 'classify' WHEN 'unclassify-preparing' THEN 'unclassify' ELSE kind END WHERE id=?",
        &[job.into()],
    )?;
    run(
        tx,
        "UPDATE vector_shard_repairs SET phase='ready',active_generation=building_generation,building_generation=NULL,cursor='',job_id=NULL WHERE projection=?",
        &[base.into()],
    )?;
    tx.prepare_vector_writer(base, store)?;
    Ok(())
}

pub(crate) fn cancel_job(tx: &mut Tx<'_>, base: &str, job: &str) -> Result<bool> {
    let base = base_name(base)?;
    let state = query(
        tx,
        "SELECT store,active_slot,active_generation,building_generation FROM vector_shard_repairs WHERE projection=? AND job_id=?",
        &[base.into(), job.into()],
    )?;
    if state.is_empty() {
        return Ok(true);
    }
    let store = stored(&state)?;
    let generation = state.first("building_generation").and_then(Value::as_i64);
    let active = state.first("active_generation").and_then(Value::as_i64);
    let (Some(generation), Some(active)) = (generation, active) else {
        return Err(Error::Invalid("vector_cancel_generation_invalid".into()));
    };
    if generation <= active {
        return Err(Error::Invalid("vector_cancel_generation_invalid".into()));
    }
    let table = format!("{base}__admission_{}", slot(&state));
    let members = ids(
        &query(
            tx,
            "SELECT embedding_id FROM vector_shard_members WHERE projection=? AND generation=? ORDER BY embedding_id LIMIT 100",
            &[base.into(), generation.into()],
        )?,
        "embedding_id",
    )?;
    for id in &members {
        run(
            tx,
            &format!("DELETE FROM {table} WHERE id=json_array(?,?)"),
            &[id.as_str().into(), generation.into()],
        )?;
        run(
            tx,
            "DELETE FROM vector_shard_members WHERE projection=? AND generation=? AND embedding_id=?",
            &[base.into(), generation.into(), id.as_str().into()],
        )?;
    }
    for journal in ["vector_shard_dirty", "vector_shard_unresolved"] {
        run(
            tx,
            &format!(
                "DELETE FROM {journal} WHERE projection=? AND generation=? AND embedding_id IN(SELECT embedding_id FROM {journal} WHERE projection=? AND generation=? LIMIT 100)"
            ),
            &[
                base.into(),
                generation.into(),
                base.into(),
                generation.into(),
            ],
        )?;
    }
    run(
        tx,
        "DELETE FROM vector_shard_repair_partitions WHERE projection=? AND generation=? AND partition_id IN(SELECT partition_id FROM vector_shard_repair_partitions WHERE projection=? AND generation=? LIMIT 100)",
        &[
            base.into(),
            generation.into(),
            base.into(),
            generation.into(),
        ],
    )?;
    run(
        tx,
        "DELETE FROM vector_shard_keys WHERE id IN(SELECT id FROM vector_shard_keys WHERE projection=? AND generation=? AND row_count=0 LIMIT 100)",
        &[base.into(), generation.into()],
    )?;
    for remaining in [
        "vector_shard_members",
        "vector_shard_dirty",
        "vector_shard_unresolved",
        "vector_shard_repair_partitions",
        "vector_shard_keys",
    ] {
        if !query(
            tx,
            &format!("SELECT 1 FROM {remaining} WHERE projection=? AND generation=? LIMIT 1"),
            &[base.into(), generation.into()],
        )?
        .is_empty()
        {
            return Ok(false);
        }
    }
    run(
        tx,
        "UPDATE vector_shard_repairs SET phase='ready',building_generation=NULL,job_id=NULL,cursor='' WHERE projection=? AND job_id=?",
        &[base.into(), job.into()],
    )?;
    tx.prepare_vector_writer(base, store)?;
    Ok(true)
}
