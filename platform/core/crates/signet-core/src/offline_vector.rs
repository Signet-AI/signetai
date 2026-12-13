use crate::{
    Error, Params, Result, Rows, Value, compartments, executor::Tx, maintenance_contract::*,
};

fn workspace(scope: &MaintenanceScope) -> Result<()> {
    scope.validate()?;
    match scope {
        MaintenanceScope::WorkspaceBackup { principal } => principal.require_workspace(),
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

fn projection_name(projection: &MaintenanceProjection) -> &'static str {
    match projection {
        MaintenanceProjection::Embeddings => "vec_embeddings",
        MaintenanceProjection::EmbeddingsStaging => "vec_embeddings_staging",
    }
}

fn store_name(store: &MaintenanceVectorStore) -> &'static str {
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

fn active(tx: &mut Tx<'_>) -> Result<(MaintenanceProjection, MaintenanceVectorStore)> {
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

fn state(tx: &mut Tx<'_>, base: &str) -> Result<Rows> {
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

fn generation(state: &Rows) -> Result<i64> {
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
    let base = projection_name(&request.projection);
    let store = if request.resolve_active_store == Some(true) {
        let (projection, store) = active(tx)?;
        if projection_name(&projection) == base {
            store_name(&store)
        } else {
            match store {
                MaintenanceVectorStore::Embeddings => "embeddings_staging",
                MaintenanceVectorStore::EmbeddingsStaging => "embeddings",
            }
        }
    } else {
        store_name(&request.store)
    };
    if !exists(tx, "vector_shard_repairs")? || !exists(tx, store)? {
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
    if request
        .expected_generation
        .is_some_and(|expected| expected != current_generation)
    {
        return Err(Error::Invalid("Vector repair generation conflict".into()));
    }
    if initial.first("job_id") != Some(&Value::Null) {
        return response(tx, base, VectorRepairPhase::Busy, 0);
    }
    let dims = vector_definition(tx, base)?
        .or(dimensions(tx, store)?)
        .ok_or_else(|| Error::Invalid("Embedding dimensions unavailable or invalid".into()))?;
    if !(1..=65536).contains(&dims) {
        return Err(Error::Invalid(
            "Embedding dimensions unavailable or invalid".into(),
        ));
    }
    run(
        tx,
        &format!(
            "CREATE VIRTUAL TABLE IF NOT EXISTS {base} USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[{dims}] distance_metric=cosine)"
        ),
        &[],
    )?;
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
    let limit = request.budget.max_rows.min(100);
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
        if needed > request.budget.max_bytes {
            return Err(Error::LimitExceeded(
                "Vector repair row exceeds byte budget".into(),
            ));
        }
        if bytes.saturating_add(needed) > request.budget.max_bytes {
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
