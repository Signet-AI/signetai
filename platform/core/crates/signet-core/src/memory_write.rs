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
        user_id: authority.user_id().map(str::to_owned),
        credential: authority.credential().to_owned(),
    })
}

fn write_compartment(
    tx: &mut Tx<'_>,
    permit: &Permit,
    source: Option<&str>,
    parent: Option<i64>,
) -> Result<Option<i64>> {
    let scope = permit.scope()?;
    let audience = permit
        .principal()
        .ok_or(Error::AuthorityChanged)?
        .audience_user();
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
    mut compartment: Option<i64>,
) -> Result<Option<i64>> {
    use crate::compartments::CompartmentWriteScope;
    let scope = permit.scope()?;
    let audience = permit
        .principal()
        .ok_or(Error::AuthorityChanged)?
        .audience_user();
    for item in evidence {
        let (table, key, source, session, live) = match item.kind {
            DomainEvidenceKind::Memory => (
                "memories",
                "id",
                "source_id",
                "NULL",
                " AND is_deleted=0 AND (visibility='global' OR ?4 OR author_user_id=?5)",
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
            let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
            params.extend([
                Value::Integer(i64::from(authority.local())),
                text(authority.user_id()),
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

fn timestamp(value: &str) -> Result<String> {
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
    let agent = permit.scope()?.agent_id.as_str();
    if let Some(time) = &input.time {
        static TEMPORAL_ID_SANITIZER: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| {
                regex::Regex::new("[^a-zA-Z0-9:._-]+").expect("valid temporal ID regex")
            });
        let end = time.valid_until.as_deref().map(timestamp).transpose()?;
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
            let Some(start) = start.as_deref().map(timestamp).transpose()? else {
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
            let key = format!("temporal:{agent}:memory:{id}:{facet}:{start}");
            let key = TEMPORAL_ID_SANITIZER.replace_all(&key, "-");
            tx.execute("INSERT INTO temporal_edges(id,agent_id,subject_type,subject_id,facet,start_at,end_at,confidence,provenance_json,created_at,updated_at,compartment_id)
                VALUES(?,?,'memory',?,?,?,?,1,json_object('source',?),?,?,?) ON CONFLICT(id) DO UPDATE SET
                end_at=excluded.end_at,confidence=1,provenance_json=excluded.provenance_json,metadata_json=NULL,updated_at=excluded.updated_at,compartment_id=excluded.compartment_id",
                Params::Positional(&[key.as_ref().into(),agent.into(),id.into(),facet.into(),start.as_str().into(),text(stop),provenance.into(),permit.now().into(),permit.now().into(),nullable_compartment(compartment)]))?;
        }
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
    if hints.is_empty() {
        return Ok(0);
    }
    let rows = tx.execute(
        "INSERT OR IGNORE INTO memory_hints(id,memory_id,agent_id,hint,created_at,compartment_id)
        SELECT lower(hex(randomblob(16))),?1,?2,value,?3,?4 FROM json_each(?5)",
        Params::Positional(&[
            id.into(),
            agent.into(),
            permit.now().into(),
            nullable_compartment(compartment),
            json_param(&hints)?,
        ]),
    )?;
    Ok(rows.changes as u32)
}

fn insert_row(
    tx: &mut Tx<'_>,
    permit: &Permit,
    item: &MemoryInsert,
    compartment: Option<i64>,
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
    audit_memory(tx, permit, &item.author, "memory.created", &item.id)?;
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
    let parent = evidence_compartment(tx, permit, &item.evidence, permit.scope()?.compartment_id)?;
    let compartment = write_compartment(tx, permit, item.input.source_id.as_deref(), parent)?;
    let revision = insert_row(tx, permit, item, compartment)?;
    remember_metadata(tx, permit, &item.input, &item.id, compartment, true)?;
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
    let scope = permit.scope()?;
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
        if body.source_id.is_none()
            || scope
                .session_key
                .as_ref()
                .is_some_and(|session| Some(session) != body.source_id.as_ref())
        {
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
        Value::Integer(i64::from(authority.local())),
        text(scope.session_key.as_deref()),
        partition.source_type.into(),
    ];
    params.extend_from_slice(values);
    let predicate = match kind {
        "key" => "m.idempotency_key=?10 AND (?6 IS NULL OR m.author_user_id=?6)",
        "chunks" => {
            "m.source_type='chunk' AND substr(m.idempotency_key,1,length(?10)+7)=?10||':chunk:' AND (?6 IS NULL OR m.author_user_id=?6)"
        }
        "source" => "m.source_id=?10 AND m.source_type=?9",
        "hash" => "m.content_hash IN (SELECT value FROM json_each(?10))",
        _ => return Err(Error::Invalid("Invalid remember lookup".into())),
    };
    let labels = if authority.audience_user().is_some() {
        let labels = crate::read_scope::in_flight_classification_labels_sql(
            "m",
            &crate::read_scope::ClassificationColumns::default(),
            None,
        )?;
        format!(
            " AND NOT EXISTS(SELECT 1 FROM json_each({labels}) label WHERE NOT EXISTS(SELECT 1 FROM classification_audience ca WHERE ca.classification_id=label.value AND ((ca.principal_kind='user' AND ca.principal_id=?6) OR (ca.principal_kind='group' AND ca.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?6)))))"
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
          AND (COALESCE(m.visibility,'global')='global' OR ?7 OR m.author_user_id=?6) AND m.is_deleted=0 AND (?8 IS NULL OR m.source_id IN (?8,'session:'||?8))
          AND {predicate}{labels} ORDER BY m.id LIMIT {limit}"),Params::Positional(&params))
}

fn revision(rows: &crate::Rows, index: usize) -> Result<MemoryRevision> {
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
    let deletion = tx.query("SELECT generation FROM session_transcript_deletions WHERE agent_id=?1 AND session_key IN (?2,'session:'||?2)",
        Params::Positional(&[scope.agent_id.as_str().into(), canonical_key.into()]))?;
    if !deletion.is_empty()
        || transcript
            .generation
            .is_some_and(|generation| generation != 0)
    {
        return Ok(());
    }
    let compartment = write_compartment(tx, permit, Some(key), scope.compartment_id)?;
    let captured = transcript
        .captured_at
        .as_deref()
        .map(timestamp)
        .transpose()?;
    let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
    let allow_move = authority.allowed_projects().is_none()
        && (authority.local()
            || authority.has(crate::isolation_contract::IsolationPermission::Admin));
    let captured = captured.as_deref().unwrap_or(permit.now());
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
        return Err(Error::Conflict(
            "this session's transcript belongs to another project".into(),
        ));
    }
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
        saved.memories.push(insert_row(tx, permit, &item, comp)?);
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
    let scope = permit.scope()?;
    let writer = author(permit)?;
    let existing = tx.query("SELECT id,content,version,superseded_by FROM memories WHERE id=?1 AND agent_id=?2 AND project IS ?3 AND compartment_id IS ?4
        AND visibility=?5 AND scope IS ?6 AND is_deleted=0 AND (visibility='global' OR ?7 OR author_user_id=?8)
        AND (?9 IS NULL OR source_id IN (?9,'session:'||?9))",Params::Positional(&[
        supersede.memory.id.as_str().into(),scope.agent_id.as_str().into(),text(scope.project.as_deref()),nullable_compartment(compartment),
        visibility(input).into(),text(input.scope.as_deref()),Value::Integer(i64::from(permit.principal().is_some_and(|p|p.local()))),
        text(writer.user_id.as_deref()),text(scope.session_key.as_deref()),
    ]))?;
    if existing.is_empty() {
        return Err(Error::Invalid(
            "supersedes target rejected: not_found".into(),
        ));
    }
    if existing
        .first("superseded_by")
        .and_then(Value::as_str)
        .is_some()
    {
        return Err(Error::Invalid(
            "supersedes target rejected: already superseded by another memory".into(),
        ));
    }
    if supersede.memory.version.is_some_and(|v| {
        existing
            .first("version")
            .and_then(Value::as_i64)
            .and_then(|n| u64::try_from(n).ok())
            != Some(v)
    }) {
        return Err(Error::Conflict(
            "supersedes target rejected: version_conflict".into(),
        ));
    }
    if !crate::isolation_classifications::supersede_audience_covers_in_tx(
        tx,
        &supersede.memory.id,
        target,
    )? {
        return Err(Error::Conflict(
            "supersedes target rejected: supersede_narrows_audience".into(),
        ));
    }
    let changed_by = writer
        .user_id
        .as_deref()
        .or(input.who.as_deref())
        .unwrap_or("daemon");
    tx.execute("UPDATE memories SET superseded_by=?2,superseded_at=?3,superseded_reason=?4,updated_at=?3,updated_by=?5,version=version+1 WHERE id=?1",Params::Positional(&[
        supersede.memory.id.as_str().into(),target.into(),permit.now().into(),text(supersede.reason.as_deref()),changed_by.into(),
    ]))?;
    tx.execute("INSERT INTO memory_history(id,memory_id,event,old_content,changed_by,reason,metadata,created_at,agent_id,compartment_id)
        VALUES(lower(hex(randomblob(16))),?1,'superseded',?2,?3,?4,json_object('supersededBy',?5,'previousSupersededBy',NULL),?6,?7,?8)",Params::Positional(&[
        supersede.memory.id.as_str().into(),text(existing.first("content").and_then(Value::as_str)),changed_by.into(),supersede.reason.as_deref().unwrap_or("superseded").into(),
        target.into(),permit.now().into(),scope.agent_id.as_str().into(),nullable_compartment(compartment),
    ]))?;
    audit_memory(
        tx,
        permit,
        &writer,
        "memory.superseded",
        &supersede.memory.id,
    )?;
    invalidate_memory_derivatives(tx, permit, &supersede.memory.id, false)?;
    Ok("superseded".into())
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

parent_kernels! {
    "memory.insert", insert_memory_in_tx, MemoryInsert, MemoryRevision, "insert_memory", insert_memory;
    "memory.answerReflection", answer_reflection_in_tx, AnswerReflectionPayload, bool, "memory.answerReflection";
    "memory.historyAppend", append_history_in_tx, MemoryHistory, ChangedRows, "append_history";
    "memory.applySemanticEffect", apply_proposal_effect_in_tx, ProposalMemoryEffect, MemoryRevision, "apply_proposal_effect";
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
