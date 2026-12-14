mod record;
use crate::{Error, Params, Result, Value, executor::Tx, maintenance_contract::*};
use record::record;
use sha2::{Digest, Sha256};

fn required<'a>(value: &'a str, label: &str) -> Result<&'a str> {
    if value.trim().is_empty() || value.contains('\0') {
        return Err(Error::Invalid(format!("{label} must not be empty")));
    }
    Ok(value)
}

fn record_size(record: &impl serde::Serialize, label: &str) -> Result<()> {
    let bytes =
        serde_json::to_vec(record).map_err(|error| Error::Invalid(format!("{label}: {error}")))?;
    if bytes.len() as u64 > MAX_PORTABLE_RECORD_BYTES {
        return Err(Error::LimitExceeded(format!(
            "{label} exceeds portable record byte limit"
        )));
    }
    Ok(())
}

pub fn restore_admission(tx: &mut Tx<'_>, principal: &MaintenancePrincipal) -> Result<()> {
    principal.require_workspace()?;
    if !tx
        .query(
            "SELECT 1 FROM organization WHERE id=1 AND claimed_at IS NOT NULL",
            Params::None,
        )?
        .is_empty()
    {
        return Err(Error::Invalid("org_policy".into()));
    }
    Ok(())
}

fn agent<'a>(target: Option<&'a str>, row: Option<&'a str>, label: &str) -> Result<&'a str> {
    let value = target
        .or(row)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| {
            Error::Invalid(format!(
                "{label} has no agent_id; pass an explicit target agent"
            ))
        })?;
    required(value, "agent_id")
}

fn visibility(value: &MaintenanceVisibility) -> &'static str {
    match value {
        MaintenanceVisibility::Global => "global",
        MaintenanceVisibility::Private => "private",
        MaintenanceVisibility::Archived => "archived",
    }
}

fn memory_visibility<'a>(
    memory: &'a PortableMemory,
    target: Option<&str>,
    label: &str,
) -> Result<&'a MaintenanceVisibility> {
    memory
        .visibility
        .as_ref()
        .or_else(|| target.map(|_| &MaintenanceVisibility::Private))
        .ok_or_else(|| {
            Error::Invalid(format!(
                "{label} has no visibility; pass an explicit target agent"
            ))
        })
}

pub fn import_chunk(
    tx: &mut Tx<'_>,
    request: &OfflineImportChunkRequest,
) -> Result<OfflineImportBundleResponse> {
    restore_admission(tx, &request.principal)?;
    if request
        .bundle
        .memories
        .len()
        .saturating_add(request.bundle.entities.len())
        .saturating_add(request.bundle.relations.len())
        > MAX_IMPORT_CHUNK_ROWS
    {
        return Err(Error::LimitExceeded("Bundle exceeds record cap".into()));
    }
    let target = request.target_agent_id.as_deref();
    if let Some(target) = target {
        required(target, "Target agent")?;
    }
    for (index, memory) in request.bundle.memories.iter().enumerate() {
        let label = format!("memories.jsonl line {}", index + 1);
        record_size(memory, &format!("memories {}", memory.id))?;
        required(&memory.id, &format!("{label} id"))?;
        required(&memory.content, &format!("{label} content"))?;
        let hash =
            crate::normalization::normalize_and_hash_content(memory.content.clone()).content_hash;
        if memory
            .content_hash
            .as_ref()
            .is_some_and(|value| value != &hash)
        {
            return Err(Error::Invalid(format!(
                "{label} content_hash does not match content"
            )));
        }
        agent(target, memory.agent_id.as_deref(), &label)?;
        memory_visibility(memory, target, &label)?;
        if memory.session_key.is_some() && memory.session_key != memory.source_id {
            return Err(Error::Invalid("Session scope must match source_id".into()));
        }
    }
    for (index, entity) in request.bundle.entities.iter().enumerate() {
        let label = format!("entities.jsonl line {}", index + 1);
        record_size(entity, &format!("entities {}", entity.id))?;
        required(&entity.id, &format!("{label} id"))?;
        required(&entity.name, &format!("{label} name"))?;
        agent(target, entity.agent_id.as_deref(), &label)?;
    }
    let mut result = OfflineImportBundleResponse {
        embeddings_restored: 0,
        embeddings_skipped: 0,
        memories_imported: 0,
        memories_skipped: 0,
        entities_imported: 0,
        relations_imported: 0,
    };
    tx.prepare_fts_writer()?;
    for memory in &request.bundle.memories {
        let agent_id = agent(target, memory.agent_id.as_deref(), "memory")?;
        if !tx
            .query(
                "SELECT id FROM memories WHERE id=?",
                Params::Positional(&[memory.id.as_str().into()]),
            )?
            .is_empty()
        {
            result.memories_skipped += 1;
            result.embeddings_skipped += u64::from(memory.embedding.is_some());
            continue;
        }
        let compartment = tx.portable_compartment(
            &crate::compartments::CompartmentWriteScope {
                agent_id,
                memory_id: Some(&memory.id),
                source_id: memory.source_id.as_deref(),
                session_key: memory.session_key.as_deref(),
                parent_compartment: None,
                principal_user_id: None,
            },
            &request.now,
        )?;
        if memory.compartment_id.is_some() && memory.compartment_id != compartment {
            return Err(Error::ClassifiedDestination);
        }
        let values = [
            memory.id.as_str().into(),
            memory.content.as_str().into(),
            memory.r#type.as_deref().unwrap_or("fact").into(),
            memory.category.as_deref().into(),
            memory.confidence.unwrap_or(0.8).into(),
            memory.source_type.as_deref().unwrap_or("import").into(),
            memory.source_id.as_deref().into(),
            memory.tags.as_deref().into(),
            memory.importance.unwrap_or(0.3).into(),
            memory.pinned.unwrap_or(0).into(),
            memory.who.as_deref().into(),
            memory.project.as_deref().into(),
            agent_id.into(),
            memory.scope.as_deref().into(),
            visibility(memory_visibility(memory, target, "memory")?).into(),
            memory.created_at.as_deref().unwrap_or(&request.now).into(),
            memory.updated_at.as_deref().unwrap_or(&request.now).into(),
            memory.author_user_id.as_deref().into(),
            compartment.into(),
            memory.content_hash.as_deref().into(),
        ];
        tx.execute("INSERT INTO memories(id,content,type,category,confidence,source_type,source_id,tags,importance,pinned,who,project,agent_id,scope,visibility,created_at,updated_at,author_user_id,compartment_id,content_hash,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'signet-import')", Params::Positional(&values))?;
        if memory.embedding.is_some() {
            if restore_embedding(
                tx,
                memory,
                request.bundle.embedding_profile.as_ref(),
                &request.now,
            )? {
                result.embeddings_restored += 1;
            } else {
                result.embeddings_skipped += 1;
            }
        }
        result.memories_imported += 1;
    }
    for entity in &request.bundle.entities {
        let agent_id = agent(target, entity.agent_id.as_deref(), "entity")?;
        let existing = tx.query(
            "SELECT agent_id FROM entities WHERE id=?",
            Params::Positional(&[entity.id.as_str().into()]),
        )?;
        if !existing.is_empty()
            && existing.first("agent_id").and_then(Value::as_str) != Some(agent_id)
        {
            return Err(Error::Invalid(
                "Entity scope conflicts with existing identity".into(),
            ));
        }
        let compartment = tx.offline_compartment(agent_id, "", None, &request.now)?;
        if entity.compartment_id.is_some() && entity.compartment_id != compartment {
            return Err(Error::ClassifiedDestination);
        }
        let values = [
            entity.id.as_str().into(),
            entity.name.as_str().into(),
            entity.canonical_name.as_deref().into(),
            entity.entity_type.as_deref().unwrap_or("unknown").into(),
            entity.description.as_deref().into(),
            entity.mentions.unwrap_or(1).into(),
            agent_id.into(),
            entity.created_at.as_deref().unwrap_or(&request.now).into(),
            entity.updated_at.as_deref().unwrap_or(&request.now).into(),
            compartment.into(),
        ];
        let inserted = tx.execute("INSERT OR IGNORE INTO entities(id,name,canonical_name,entity_type,description,mentions,agent_id,created_at,updated_at,compartment_id) VALUES(?,?,?,?,?,?,?,?,?,?)", Params::Positional(&values))?;
        result.entities_imported += inserted.changes;
    }
    for relation in &request.bundle.relations {
        record_size(relation, &format!("relations {}", relation.id))?;
        required(&relation.id, "relation id")?;
        required(&relation.source_entity_id, "relation source_entity_id")?;
        required(&relation.target_entity_id, "relation target_entity_id")?;
        let endpoints = tx.query("SELECT s.agent_id source_agent,t.agent_id target_agent,s.compartment_id source_compartment,t.compartment_id target_compartment FROM entities s JOIN entities t ON t.id=? WHERE s.id=?", Params::Positional(&[relation.target_entity_id.as_str().into(), relation.source_entity_id.as_str().into()]))?;
        if endpoints
            .first("source_agent")
            .and_then(Value::as_str)
            .is_none_or(|value| value.trim().is_empty())
            || endpoints.first("source_agent") != endpoints.first("target_agent")
            || endpoints.first("source_compartment") != endpoints.first("target_compartment")
        {
            return Err(Error::Invalid(
                "Relation endpoints have incompatible scope".into(),
            ));
        }
        let values = [
            relation.id.as_str().into(),
            relation.source_entity_id.as_str().into(),
            relation.target_entity_id.as_str().into(),
            relation
                .relation_type
                .as_deref()
                .unwrap_or("related")
                .into(),
            relation.strength.unwrap_or(1.0).into(),
            relation.mentions.unwrap_or(1).into(),
            relation.confidence.unwrap_or(0.8).into(),
            relation.metadata.as_deref().into(),
            relation
                .created_at
                .as_deref()
                .unwrap_or(&request.now)
                .into(),
        ];
        let inserted = tx.execute("INSERT OR IGNORE INTO relations(id,source_entity_id,target_entity_id,relation_type,strength,mentions,confidence,metadata,created_at) VALUES(?,?,?,?,?,?,?,?,?)", Params::Positional(&values))?;
        result.relations_imported += inserted.changes;
    }
    tx.repair_fts_writer("memories_fts")?;
    Ok(result)
}

pub fn embedding_profile(tx: &mut Tx<'_>) -> Result<Option<PortableEmbeddingProfile>> {
    if tx
        .query(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='embedding_index_state'",
            Params::None,
        )?
        .is_empty()
    {
        return Ok(None);
    }
    let rows = tx.query(
        "SELECT active_profile_json FROM embedding_index_state WHERE id=1",
        Params::None,
    )?;
    let Some(value) = rows.first("active_profile_json").and_then(Value::as_str) else {
        return Ok(None);
    };
    let profile: serde_json::Value = serde_json::from_str(value)
        .map_err(|e| Error::Invalid(format!("Invalid active embedding profile: {e}")))?;
    let model = profile
        .get("model")
        .and_then(serde_json::Value::as_str)
        .filter(|v| !v.trim().is_empty() && v.len() <= 4096);
    let dimensions = profile
        .get("dimensions")
        .and_then(serde_json::Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|v| *v > 0 && *v <= 65536);
    match (model, dimensions) {
        (Some(model), Some(dimensions)) => Ok(Some(PortableEmbeddingProfile {
            model: model.to_owned(),
            dimensions,
        })),
        _ => Err(Error::Invalid(
            "Invalid active embedding model or dimensions".into(),
        )),
    }
}

fn restore_embedding(
    tx: &mut Tx<'_>,
    memory: &PortableMemory,
    source: Option<&PortableEmbeddingProfile>,
    now: &str,
) -> Result<bool> {
    let Some(vector) = &memory.embedding else {
        return Ok(false);
    };
    let target = embedding_profile(tx)?;
    let Some(profile) = source.filter(|profile| {
        Some(*profile) == target.as_ref() && profile.dimensions as usize == vector.len()
    }) else {
        return Ok(false);
    };
    if vector.iter().any(|value| !value.is_finite()) {
        return Err(Error::Invalid(format!(
            "Invalid embedding for memory {}",
            memory.id
        )));
    }
    let (projection, store) = crate::offline_vector::active(tx)?;
    let projection = match projection {
        MaintenanceProjection::Embeddings => "vec_embeddings",
        MaintenanceProjection::EmbeddingsStaging => "vec_embeddings_staging",
    };
    let store = match store {
        MaintenanceVectorStore::Embeddings => "embeddings",
        MaintenanceVectorStore::EmbeddingsStaging => "embeddings_staging",
    };
    let bytes: Vec<u8> = vector
        .iter()
        .flat_map(|value| value.to_le_bytes())
        .collect();
    let hash = memory.content_hash.clone().unwrap_or_else(|| {
        crate::normalization::normalize_and_hash_content(memory.content.clone()).content_hash
    });
    let identity =
        serde_json::to_vec(&(&memory.id, &hash)).map_err(|e| Error::Invalid(e.to_string()))?;
    let id = format!("portable:{:x}", Sha256::digest(identity));
    tx.prepare_vector_writer(projection, store)?;
    tx.execute(
        "UPDATE memories SET content_hash=?,embedding_model=? WHERE id=?",
        Params::Positional(&[
            hash.as_str().into(),
            profile.model.as_str().into(),
            memory.id.as_str().into(),
        ]),
    )?;
    tx.execute(&format!("INSERT INTO {store}(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id,compartment_id) SELECT ?,?,?,?,'memory',id,content,?,agent_id,compartment_id FROM memories WHERE id=?"), Params::Positional(&[id.as_str().into(), hash.into(), Value::Blob(bytes), i64::from(profile.dimensions).into(), now.into(), memory.id.as_str().into()]))?;
    tx.sync_portable_embedding(&crate::compartments::EmbeddingProjection {
        store,
        id: &id,
        projection: Some(projection),
        vector: None,
        skip_stale_dimensions: false,
        now,
        principal_user_id: None,
    })?;
    Ok(true)
}

pub fn import_log_chunk(
    tx: &mut Tx<'_>,
    request: &OfflineImportLogChunkRequest,
) -> Result<OfflineImportLogChunkResponse> {
    restore_admission(tx, &request.principal)?;
    required(&request.agent_id, "agentId")?;
    if let Some(author) = &request.author_user_id {
        required(author, "authorUserId")?;
    }
    required(&request.text, "text")?;
    if request.text.len() > MAX_LOG_CHUNK_BYTES {
        return Err(Error::LimitExceeded("Log chunk exceeds byte cap".into()));
    }
    if chrono::NaiveDate::parse_from_str(&request.date, "%Y-%m-%d").is_err()
        || request.file != format!("{}.md", request.date)
        || request.date.len() != 10
    {
        return Err(Error::Invalid("Invalid log file/date".into()));
    }
    if request.source_hash.len() != 64
        || !request
            .source_hash
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(Error::Invalid(
            "Invalid sourceHash: expected SHA-256 hex".into(),
        ));
    }
    let identity = serde_json::to_vec(&(
        &request.agent_id,
        &request.author_user_id,
        "global",
        &request.source_hash,
        &request.file,
        &request.date,
        request.chunk_ordinal,
    ))
    .map_err(|error| Error::Invalid(error.to_string()))?;
    let key = format!("log:{:x}", Sha256::digest(identity));
    let existing = tx.query("SELECT id,content FROM memories WHERE agent_id=? AND idempotency_key=? AND is_deleted=0 AND visibility='global' AND project IS NULL AND scope IS NULL AND author_user_id IS ? AND source_id=? LIMIT 1", Params::Positional(&[request.agent_id.as_str().into(), key.as_str().into(), Value::from(request.author_user_id.as_deref()), request.file.as_str().into()]))?;
    if let Some(id) = existing.first("id").and_then(Value::as_str) {
        if existing.first("content").and_then(Value::as_str) != Some(request.text.as_str()) {
            return Err(Error::Invalid(
                "Log chunk identity conflicts with committed content".into(),
            ));
        }
        return Ok(OfflineImportLogChunkResponse {
            imported: false,
            skipped: true,
            memory_id: id.to_owned(),
        });
    }
    let id = format!(
        "log-{:x}",
        Sha256::digest(format!("{}:{}", request.request_id, key))
    );
    let compartment =
        tx.offline_compartment(&request.agent_id, &id, Some(&request.file), &request.now)?;
    tx.prepare_fts_writer()?;
    let values = [
        id.as_str().into(),
        request.date.as_str().into(),
        request.text.as_str().into(),
        request.file.as_str().into(),
        key.into(),
        request.now.as_str().into(),
        request.now.as_str().into(),
        request.agent_id.as_str().into(),
        Value::from(request.author_user_id.as_deref()),
        compartment.into(),
    ];
    tx.execute("INSERT INTO memories(id,type,category,content,confidence,source_type,source_id,idempotency_key,tags,created_at,updated_at,updated_by,vector_clock,manual_override,memory_kind,agent_id,author_user_id,compartment_id,visibility) VALUES(?,'daily-log',?,?,1,'import',?,?,'[\"imported\",\"daily-log\"]',?,?,'signet-import','{}',0,'episodic',?,?,?,'global')", Params::Positional(&values))?;
    let history = format!("{id}:import");
    tx.execute("INSERT INTO memory_history(id,memory_id,event,new_content,changed_by,reason,created_at) VALUES(?,?,'created',?,'signet-import','memory-log import',?)", Params::Positional(&[history.into(), id.as_str().into(), request.text.as_str().into(), request.now.as_str().into()]))?;
    tx.repair_fts_writer("memories_fts")?;
    Ok(OfflineImportLogChunkResponse {
        imported: true,
        skipped: false,
        memory_id: id,
    })
}

fn export_access(alias: &str) -> Result<String> {
    let columns = if alias == "m" {
        crate::read_scope::ClassificationColumns::default()
    } else {
        crate::read_scope::ClassificationColumns {
            memory: Some(None),
            session: Some(None),
            source: Some(None),
            ..Default::default()
        }
    };
    let pending = crate::read_scope::in_flight_classification_labels_sql(alias, &columns, None)?;
    let denied = crate::read_scope::missing_classification_audience_sql("label.classification_id")
        .replace('?', "?6");
    let denied_pending =
        crate::read_scope::missing_classification_audience_sql("label.value").replace('?', "?6");
    Ok(format!(
        "(?6 IS NULL OR (NOT EXISTS(SELECT 1 FROM compartment_members label WHERE label.compartment_id={alias}.compartment_id AND {denied}) AND NOT EXISTS(SELECT 1 FROM json_each({pending}) label WHERE {denied_pending})))"
    ))
}

pub fn export_snapshot_page(
    tx: &mut Tx<'_>,
    request: &OfflineExportPageRequest,
) -> Result<OfflineExportPageResponse> {
    request.scope.validate()?;
    required(&request.snapshot_id, "snapshotId")?;
    if request.snapshot_id.len() > 256 {
        return Err(Error::Invalid("Invalid snapshot token".into()));
    }
    if request.max_rows == 0
        || request.max_rows > MAX_EXPORT_PAGE_ROWS
        || request.max_bytes == 0
        || request.max_bytes > MAX_PAGE_BYTES
    {
        return Err(Error::LimitExceeded(
            "Export page exceeds native caps".into(),
        ));
    }
    let (mut phase, mut last) = match request.cursor.as_deref() {
        None => (0_u8, String::new()),
        Some(cursor) if cursor.len() <= 4096 => serde_json::from_str::<(u8, String)>(cursor)
            .map_err(|error| Error::Invalid(error.to_string()))?,
        _ => return Err(Error::Invalid("Invalid export cursor".into())),
    };
    if phase > 2 {
        return Err(Error::Invalid("Invalid export cursor phase".into()));
    }
    let mut rows = Vec::new();
    let mut encoded = Vec::with_capacity(1024);
    let mut bytes = 0_u64;
    let response_overhead = serde_json::to_vec(&OfflineExportPageResponse {
        snapshot_id: request.snapshot_id.clone(),
        rows: Vec::new(),
        next_cursor: Some(String::new()),
        complete: false,
    })
    .map_err(|error| Error::Invalid(error.to_string()))?
    .len() as u64;
    'page: while phase < 3 {
        if phase > 0 && matches!(request.scope, MaintenanceScope::Agent { .. }) {
            phase = 3;
            break;
        }
        let mut args = vec![last.as_str().into()];
        let memory_filter = match &request.scope {
            MaintenanceScope::WorkspaceBackup {
                audience_user_id, ..
            } => {
                if let Some(user_id) = audience_user_id {
                    args.extend([
                        Value::Null,
                        Value::Null,
                        Value::Null,
                        Value::Null,
                        user_id.as_str().into(),
                    ]);
                    format!(
                        " AND {}",
                        export_access(if phase == 0 { "m" } else { "e" })?
                    )
                } else {
                    String::new()
                }
            }
            MaintenanceScope::Agent {
                agent_id,
                project,
                session_key,
                visibility: requested_visibility,
                principal,
            } => {
                args.extend([
                    agent_id.as_str().into(),
                    project.as_deref().into(),
                    session_key.as_deref().into(),
                    visibility(requested_visibility).into(),
                ]);
                let author = match principal {
                    MaintenancePrincipal::Agent { user_id, .. } => Some(user_id.as_str()),
                    _ => None,
                };
                args.push(author.into());
                let memory_access = export_access("m")?;
                format!(
                    " AND m.agent_id=?2 AND m.project IS ?3 AND (?4 IS NULL OR m.source_id IN (?4,'session:'||?4)) AND m.visibility=?5 AND (?6 IS NULL OR m.visibility='global' OR m.author_user_id=?6) AND {memory_access}"
                )
            }
        };
        if phase == 0 && request.include_embeddings {
            let profile = embedding_profile(tx)?;
            args.resize(6, Value::Null);
            args.push(
                profile
                    .as_ref()
                    .map(|profile| profile.model.as_str())
                    .into(),
            );
            args.push(
                profile
                    .as_ref()
                    .map(|profile| i64::from(profile.dimensions))
                    .into(),
            );
        }
        let page_limit = request.max_rows as usize - rows.len() + 1;
        let embedding_store = if phase == 0 && request.include_embeddings {
            match crate::offline_vector::active(tx)?.1 {
                MaintenanceVectorStore::Embeddings => "embeddings",
                MaintenanceVectorStore::EmbeddingsStaging => "embeddings_staging",
            }
        } else {
            "embeddings"
        };
        let sql = match phase {
            0 => format!(
                "SELECT m.id,m.content,m.type,m.category,m.confidence,m.source_type,m.source_id,m.tags,m.importance,m.pinned,m.who,m.project,m.agent_id,m.scope,m.author_user_id,m.visibility,m.compartment_id,m.created_at,m.updated_at{} FROM memories m INDEXED BY sqlite_autoindex_memories_1 WHERE m.is_deleted=0 AND m.id>?1{memory_filter} ORDER BY m.id LIMIT {page_limit}",
                if request.include_embeddings {
                    format!(
                        ",m.content_hash, (SELECT e.vector FROM {embedding_store} e WHERE e.source_type='memory' AND e.source_id=m.id AND e.content_hash=m.content_hash AND e.agent_id=m.agent_id AND e.compartment_id IS m.compartment_id AND (?7 IS NULL OR (m.embedding_model=?7 AND e.dimensions=?8)) ORDER BY e.id LIMIT 1) embedding"
                    )
                } else {
                    String::new()
                }
            ),
            1 => format!(
                "SELECT e.id,e.name,e.canonical_name,e.entity_type,e.description,e.mentions,e.agent_id,e.compartment_id,e.created_at,e.updated_at FROM entities e WHERE e.id>?1{memory_filter} ORDER BY e.id LIMIT {page_limit}"
            ),
            _ => {
                let target_filter = if memory_filter.is_empty() {
                    String::new()
                } else {
                    format!(" AND {}", export_access("t")?)
                };
                format!(
                    "SELECT r.id,r.source_entity_id,r.target_entity_id,r.relation_type,r.strength,r.mentions,r.confidence,r.metadata,r.created_at FROM relations r JOIN entities e ON e.id=r.source_entity_id JOIN entities t ON t.id=r.target_entity_id WHERE r.id>?1{memory_filter}{target_filter} ORDER BY r.id LIMIT {page_limit}"
                )
            }
        };
        let mut selected = false;
        let mut full = false;
        let selected_page =
            tx.query_each(&sql, Params::Positional(&args), &mut |columns, values| {
                selected = true;
                let next_id = values
                    .first()
                    .and_then(Value::as_str)
                    .ok_or_else(|| Error::Invalid("Missing export id".into()))?
                    .to_owned();
                let table = match phase {
                    0 => "memories",
                    1 => "entities",
                    _ => "relations",
                };
                let decoded = (|| {
                    Ok(match phase {
                        0 => PortableExportRow::Memory(Box::new(record(columns, values)?)),
                        1 => PortableExportRow::Entity(record(columns, values)?),
                        _ => PortableExportRow::Relation(record(columns, values)?),
                    })
                })();
                let row = decoded.map_err(|error: Error| {
                    Error::Invalid(format!("{table} {next_id}: {error}"))
                })?;
                encoded.clear();
                serde_json::to_writer(&mut encoded, &row)
                    .map_err(|error| Error::Invalid(error.to_string()))?;
                let size = encoded.len() as u64;
                if size > MAX_PORTABLE_RECORD_BYTES {
                    let label = format!("{table} {next_id}");
                    match &row {
                        PortableExportRow::Memory(memory) => record_size(memory, &label)?,
                        PortableExportRow::Entity(entity) => record_size(entity, &label)?,
                        PortableExportRow::Relation(relation) => record_size(relation, &label)?,
                    }
                }
                let next_cursor = serde_json::to_string(&(phase, &next_id))
                    .map_err(|error| Error::Invalid(error.to_string()))?;
                if next_cursor.len() > 4096 {
                    return Err(Error::LimitExceeded(
                        "Export key exceeds cursor limit".into(),
                    ));
                }
                let overhead = response_overhead
                    + serde_json::to_vec(&next_cursor)
                        .map_err(|error| Error::Invalid(error.to_string()))?
                        .len() as u64
                    - 2;
                if rows.len() >= request.max_rows as usize
                    || (!rows.is_empty()
                        && overhead
                            .saturating_add(bytes)
                            .saturating_add(size)
                            .saturating_add(rows.len() as u64)
                            > request.max_bytes)
                {
                    full = true;
                    return Ok(false);
                }
                last = next_id;
                bytes += size;
                rows.push(row);
                Ok(true)
            });
        if matches!(&selected_page, Err(Error::LimitExceeded(message)) if message == "Query row exceeds maintenance byte budget")
        {
            args[0] = last.as_str().into();
            let identity = tx.query(
                &format!("SELECT id FROM ({sql}) LIMIT 1"),
                Params::Positional(&args),
            )?;
            let id = identity
                .first("id")
                .and_then(Value::as_str)
                .ok_or_else(|| Error::Invalid("Oversize export row identity unavailable".into()))?;
            let table = match phase {
                0 => "memories",
                1 => "entities",
                _ => "relations",
            };
            return Err(Error::LimitExceeded(format!(
                "{table} {id} exceeds portable record byte limit"
            )));
        }
        selected_page?;
        if full {
            break 'page;
        }
        if !selected {
            phase += 1;
            last.clear();
        }
    }
    Ok(OfflineExportPageResponse {
        snapshot_id: request.snapshot_id.clone(),
        rows,
        next_cursor: if phase < 3 {
            Some(
                serde_json::to_string(&(phase, last))
                    .map_err(|error| Error::Invalid(error.to_string()))?,
            )
        } else {
            None
        },
        complete: phase == 3,
    })
}
