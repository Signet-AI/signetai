use std::collections::BTreeMap;

use super::{Reader, count, decode, hex, json_text, limited, marks, predicate, query, texts};
use crate::executor::Tx;
use crate::isolation_contract::{
    AttributedMemory, AttributionAgent, AttributionAuthor, ContentRead, ContentReadResponse,
    ContinuityResponse, DreamPassReview, FtsBase, FtsCandidate, FtsCandidatesResponse, FtsFamily,
    FtsHintCandidate, MemoryListItem, MemoryListResponse, MemoryListStats, MemoryMutationScope,
    MemorySearchFilters, NamedRef, PointerKind, PointerReference, ProjectionFilters,
    ProjectionInputRow, ProjectionQuery, ProjectionRowsResponse, RequestedReach,
    ResultAttributionResponse, ScoredId, SearchCompleteness, SimilarMethod, SimilarResponse,
    SourceVectorCandidate, SourceVectorCandidatesResponse, SystemAuthor, SystemAuthorKind,
};
use crate::isolation_scope::{Compartments, ReadScope};
use crate::isolation_shards::{
    PartitionFilter, VectorPartitions, admitted_fts_partitions, admitted_vector_partitions,
    fts_admission_reach, fts_base_name, physical_shard_tables,
};
use crate::maintenance_contract::{MaintenanceProjection, MaintenanceVectorStore};
use crate::read_scope::{ScopeColumns, ScopePredicate, in_flight_classification_sql};
use crate::{Error, Result, Rows, Value};

const MAX_RESULT_BYTES: usize = 1_048_576;
const UMAP_MAX_DIMENSIONS: usize = 64;
const SCAN_TOTAL_LIMIT: i64 = 1_048_576;
const SCAN_GROUP_LIMIT: i64 = 4096;
const SQLITE_INTERRUPT: i32 = 9;

pub fn read(tx: &mut Tx<'_>, reader: &Reader, read: &ContentRead) -> Result<ContentReadResponse> {
    Ok(match read {
        ContentRead::FtsCandidates {
            family,
            include_hints,
            r#match,
            limit,
            filters,
        } => ContentReadResponse::FtsCandidates(fts_candidates(
            tx,
            &reader.scope,
            *family,
            *include_hints,
            r#match,
            *limit,
            filters,
        )?),
        ContentRead::SourceVectorCandidates {
            projection,
            vector,
            excluded_source_ids,
            limit,
            body_byte_limit,
            work_unit_limit,
        } => ContentReadResponse::SourceVectorCandidates(source_vector_candidates(
            tx,
            &reader.scope,
            &VectorQuery {
                projection,
                vector,
                excluded: excluded_source_ids,
                limit: *limit,
                body_bytes: *body_byte_limit,
                work_units: *work_unit_limit,
            },
        )?),
        ContentRead::ResultAttribution {
            authors,
            agents,
            memories,
            artifact_paths,
        } => ContentReadResponse::ResultAttribution(result_attribution(
            tx,
            reader,
            authors,
            agents,
            memories,
            artifact_paths,
        )?),
        ContentRead::DreamPassReview { ids } => {
            ContentReadResponse::DreamPassReview(dream_pass_review(tx, &reader.scope, ids)?)
        }
        ContentRead::MemoryList {
            limit,
            offset,
            r#type,
            author,
            team,
            classification,
        } => ContentReadResponse::MemoryList(memory_list(
            tx,
            &reader.scope,
            &MemoryListQuery {
                limit: *limit,
                offset: *offset,
                kind: r#type.as_deref(),
                author: author.as_deref(),
                team: team.as_deref(),
                classification: classification.as_deref(),
            },
        )?),
        ContentRead::ReadablePointers { references } => {
            ContentReadResponse::ReadablePointers(readable_pointers(tx, &reader.scope, references)?)
        }
        ContentRead::Continuity {
            latest,
            project,
            limit,
        } => ContentReadResponse::Continuity(continuity(
            tx,
            &reader.scope,
            *latest,
            project.as_deref(),
            *limit,
        )?),
        ContentRead::DedupeCompartment { destination } => {
            ContentReadResponse::DedupeCompartment(dedupe_compartment(tx, reader, destination)?)
        }
        ContentRead::ForgetCandidates {
            legacy,
            query: request,
            ids,
            mutation,
        } => ContentReadResponse::ForgetCandidates(forget_candidates(
            tx,
            reader,
            *legacy,
            request,
            ids.as_deref(),
            mutation,
        )?),
        ContentRead::ProjectionRows { query: request } => {
            ContentReadResponse::ProjectionRows(projection_page(tx, reader, request)?)
        }
        ContentRead::Similar {
            vector,
            exclude_id,
            limit,
            r#type,
        } => ContentReadResponse::Similar(similar(
            tx,
            &reader.scope,
            vector,
            exclude_id,
            *limit,
            r#type.as_deref(),
        )?),
        ContentRead::Embeddings {
            vectors,
            limit,
            offset,
        } => ContentReadResponse::Embeddings(embeddings(
            tx,
            &reader.scope,
            *vectors,
            *limit,
            *offset,
        )?),
        ContentRead::Shards { base } => {
            ContentReadResponse::Shards(fts_tables(tx, *base, &reader.scope)?)
        }
        _ => return Err(Error::Invalid("Unknown content read operation".into())),
    })
}

fn compartments(scope: &ReadScope) -> Option<&[i64]> {
    match scope.compartments() {
        Compartments::All => None,
        Compartments::Only(held) => Some(held),
    }
}

fn own_or_all(scope: &ReadScope) -> ReadScope {
    match scope.reach() {
        RequestedReach::Own { .. } => scope.clone(),
        _ => scope.with_reach(RequestedReach::All),
    }
}

pub(crate) fn admission_filter(scope: &ReadScope) -> Result<PartitionFilter> {
    let parent = predicate(
        "k",
        scope,
        &ScopeColumns {
            in_flight_jobs: Some("in_flight_jobs"),
            ..ScopeColumns::default()
        },
    )?;
    let child = predicate(
        "k",
        &own_or_all(scope),
        &ScopeColumns {
            visibility: Some(None),
            compartment: Some("embedding_compartment_id"),
            in_flight_jobs: Some("in_flight_jobs"),
            ..ScopeColumns::default()
        },
    )?;
    Ok(PartitionFilter {
        sql: format!("{}{}", parent.sql, child.sql),
        params: parent.params.into_iter().chain(child.params).collect(),
    })
}

pub(crate) fn fts_tables(tx: &mut Tx<'_>, base: FtsBase, scope: &ReadScope) -> Result<Vec<String>> {
    if scope.uses_admission_shards() {
        let scope = scope.with_reach(fts_admission_reach(base, scope.reach()));
        let filter = admission_filter(&scope)?;
        return admitted_fts_partitions(tx, base, &filter);
    }
    physical_shard_tables(tx, fts_base_name(base), compartments(scope))
}

fn vector_partitions(
    tx: &mut Tx<'_>,
    projection: &MaintenanceProjection,
    scope: &ReadScope,
    limit: i64,
) -> Result<Option<VectorPartitions>> {
    let filter = admission_filter(scope)?;
    let admitted = admitted_vector_partitions(
        tx,
        projection,
        Some(&MaintenanceVectorStore::Embeddings),
        &filter,
    )?;
    if let Some(admitted) = &admitted {
        let total: i64 = admitted.sizes.values().sum();
        let wide = admitted.groups.iter().any(|ids| {
            ids.iter()
                .map(|id| admitted.sizes.get(id).copied().unwrap_or(0).min(limit))
                .sum::<i64>()
                > SCAN_GROUP_LIMIT
        });
        if total > SCAN_TOTAL_LIMIT || wide {
            return Err(limited("vector_shard_scan_limit"));
        }
    }
    Ok(admitted)
}

fn like(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('%');
    for c in text.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

pub(crate) fn memory_search_filter(
    filters: &MemorySearchFilters,
    scope: &ReadScope,
) -> Result<ScopePredicate> {
    let mut parts: Vec<String> = Vec::new();
    let mut params: Vec<Value> = Vec::new();
    match &filters.scope {
        Some(value) => {
            parts.push("m.scope = ?".into());
            params.push(value.as_str().into());
        }
        None => parts.push("m.scope IS NULL".into()),
    }
    if let Some(kind) = filters.r#type.as_deref().filter(|v| !v.is_empty()) {
        parts.push("m.type = ?".into());
        params.push(kind.into());
    }
    if let Some(tags) = &filters.tags {
        for tag in tags.split(',').map(str::trim).filter(|t| !t.is_empty()) {
            parts.push("m.tags LIKE ? ESCAPE '\\'".into());
            params.push(like(tag).into());
        }
    }
    if let Some(who) = filters.who.as_deref().filter(|v| !v.is_empty()) {
        parts.push("m.who = ?".into());
        params.push(who.into());
    }
    if filters.pinned == Some(true) {
        parts.push("m.pinned = 1".into());
    }
    if let Some(min) = filters.importance_min {
        parts.push("m.importance >= ?".into());
        params.push(min.into());
    }
    if filters.exclude_aggregate_recall == Some(true) {
        parts.push("COALESCE(m.source_type, '') != 'aggregate-recall'".into());
    }
    for (column, value) in [
        ("m.created_at >= ?", &filters.since),
        ("m.created_at <= ?", &filters.until),
        ("m.project = ?", &filters.project),
    ] {
        if let Some(value) = value.as_deref().filter(|v| !v.is_empty()) {
            parts.push(column.into());
            params.push(value.into());
        }
    }
    let access = predicate(
        "m",
        scope,
        &ScopeColumns {
            current: true,
            ..ScopeColumns::default()
        },
    )?;
    params.extend(access.params);
    Ok(ScopePredicate {
        sql: format!(" AND {}{}", parts.join(" AND "), access.sql),
        params,
    })
}

const ACTIVE_MEMORY: &str = " AND m.is_deleted = 0 AND m.stale_at IS NULL";

fn fts_candidates(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    family: FtsFamily,
    include_hints: bool,
    text: &str,
    limit: u32,
    filters: &MemorySearchFilters,
) -> Result<FtsCandidatesResponse> {
    if !(1..=4096).contains(&limit) {
        return Err(limited("keyword_admission_limit"));
    }
    let mut response = FtsCandidatesResponse {
        memories: Vec::new(),
        hints: Vec::new(),
        hints_unavailable: false,
    };
    match family {
        FtsFamily::Memory => {
            response.memories = decode(
                &keyword_rows(tx, scope, FtsFamily::Memory, text, limit, filters)?,
                &[],
            )?
        }
        FtsFamily::Hint => {
            response.hints = decode(
                &keyword_rows(tx, scope, FtsFamily::Hint, text, limit, filters)?,
                &[],
            )?
        }
        FtsFamily::Combined => {
            response.memories = decode::<FtsCandidate>(
                &keyword_rows(tx, scope, FtsFamily::Memory, text, limit, filters)?,
                &[],
            )?;
            if include_hints {
                match keyword_rows(tx, scope, FtsFamily::Hint, text, limit, filters)
                    .and_then(|rows| decode::<FtsHintCandidate>(&rows, &[]))
                {
                    Ok(hints) => response.hints = hints,
                    Err(error) if fatal(&error) => return Err(error),
                    Err(_) => response.hints_unavailable = true,
                }
            }
        }
    }
    Ok(response)
}

fn fatal(error: &Error) -> bool {
    matches!(
        error,
        Error::Deadline
            | Error::Sqlite {
                code: SQLITE_INTERRUPT,
                ..
            }
    )
}

fn keyword_rows(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    family: FtsFamily,
    text: &str,
    limit: u32,
    filters: &MemorySearchFilters,
) -> Result<Rows> {
    let base = if family == FtsFamily::Memory {
        FtsBase::MemoriesFts
    } else {
        FtsBase::MemoryHintsFts
    };
    let tables = fts_tables(tx, base, scope)?;
    let filter = memory_search_filter(filters, scope)?;
    let child = predicate(
        "h",
        &scope.with_reach(RequestedReach::All),
        &ScopeColumns {
            visibility: Some(None),
            memory: Some(Some("memory_id")),
            source: Some(None),
            session: Some(None),
            ..ScopeColumns::default()
        },
    )?;
    let hints = if scope.projects().is_some() {
        "WITH hint_rows AS (SELECT memory_hints.rowid AS rowid,memory_hints.*,(SELECT owner.project FROM memories owner WHERE owner.id=memory_hints.memory_id) AS project FROM memory_hints) "
    } else {
        ""
    };
    let hint_table = if hints.is_empty() {
        "memory_hints"
    } else {
        "hint_rows"
    };
    let statement = |table: &str| match family {
        FtsFamily::Memory => format!(
            "SELECT m.id, bm25({table}) AS raw_score FROM {table} CROSS JOIN memories m ON {table}.rowid=m.rowid WHERE {table} MATCH ?{ACTIVE_MEMORY}{} ORDER BY raw_score LIMIT ?",
            filter.sql
        ),
        _ => format!(
            "SELECT h.memory_id AS id,h.hint AS hint,bm25({table}) AS raw_score FROM {table} CROSS JOIN {hint_table} h ON {table}.rowid=h.rowid CROSS JOIN memories m ON m.id=h.memory_id WHERE {table} MATCH ? AND h.agent_id=m.agent_id{}{ACTIVE_MEMORY}{} ORDER BY raw_score LIMIT ?",
            child.sql, filter.sql
        ),
    };
    let mut parameters: Vec<Value> = vec![text.into()];
    if family != FtsFamily::Memory {
        parameters.extend(child.params.iter().cloned());
    }
    parameters.extend(filter.params.iter().cloned());
    parameters.push(i64::from(limit).into());
    let prefix = if family == FtsFamily::Memory {
        ""
    } else {
        hints
    };
    if let [single] = tables.as_slice() {
        return query(tx, &format!("{prefix}{}", statement(single)), &parameters);
    }
    let mut merged = Rows::default();
    for batch in tables.chunks(256) {
        let sql = batch
            .iter()
            .enumerate()
            .map(|(index, table)| {
                format!(
                    "SELECT shard.*,{index} AS _fts_ordinal FROM ({}) shard",
                    statement(table)
                )
            })
            .collect::<Vec<_>>()
            .join(" UNION ALL ");
        let mut args: Vec<Value> = batch.iter().flat_map(|_| parameters.clone()).collect();
        args.push(i64::from(limit).into());
        let rows = query(
            tx,
            &format!("{prefix}{sql} ORDER BY raw_score,_fts_ordinal LIMIT ?"),
            &args,
        )?;
        let keep: Vec<usize> = (0..rows.columns.len())
            .filter(|i| rows.columns[*i] != "_fts_ordinal")
            .collect();
        merged.columns = keep.iter().map(|i| rows.columns[*i].clone()).collect();
        merged.rows.extend(
            rows.rows
                .into_iter()
                .map(|row| keep.iter().map(|i| row[*i].clone()).collect()),
        );
    }
    let score = merged
        .column("raw_score")
        .ok_or_else(|| Error::Invalid("invalid_keyword_score".into()))
        .or_else(|error| {
            if merged.rows.is_empty() {
                Ok(0)
            } else {
                Err(error)
            }
        })?;
    let mut keyed = Vec::with_capacity(merged.rows.len());
    for row in merged.rows {
        let value = match row.get(score) {
            Some(Value::Real(v)) => *v,
            Some(Value::Integer(v)) => *v as f64,
            _ => return Err(Error::Invalid("invalid_keyword_score".into())),
        };
        keyed.push((value, row));
    }
    keyed.sort_by(|a, b| a.0.total_cmp(&b.0));
    merged.rows = keyed
        .into_iter()
        .take(limit as usize)
        .map(|(_, row)| row)
        .collect();
    Ok(merged)
}

struct VectorQuery<'a> {
    projection: &'a MaintenanceProjection,
    vector: &'a [f32],
    excluded: &'a [String],
    limit: u32,
    body_bytes: u32,
    work_units: u32,
}

fn vector_blob(vector: &[f32]) -> Value {
    Value::Blob(vector.iter().flat_map(|v| v.to_le_bytes()).collect())
}

fn source_vector_candidates(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    request: &VectorQuery<'_>,
) -> Result<SourceVectorCandidatesResponse> {
    if !(1..=4096).contains(&request.limit)
        || !(1..=65536).contains(&request.body_bytes)
        || !(1..=10000).contains(&request.work_units)
        || request.vector.is_empty()
        || request.vector.len() > 65536
        || request.vector.iter().any(|v| !v.is_finite())
        || request.excluded.len() > 4096
        || request
            .excluded
            .iter()
            .any(|id| id.encode_utf16().count() > 4096)
    {
        return Err(limited("source_vector_admission_limit"));
    }
    match source_vector_scan(tx, scope, request) {
        Err(Error::LimitExceeded(_)) => Ok(SourceVectorCandidatesResponse::Unavailable),
        other => other,
    }
}

fn source_vector_scan(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    request: &VectorQuery<'_>,
) -> Result<SourceVectorCandidatesResponse> {
    let limit = i64::from(request.limit);
    let Some(admitted) = vector_partitions(tx, request.projection, scope, limit)? else {
        return Ok(SourceVectorCandidatesResponse::Unpartitioned);
    };
    let mut rows = Vec::new();
    let mut indexed_queries = 0u64;
    let mut work_units = 0i64;
    if scope.projects().is_some() {
        return Ok(SourceVectorCandidatesResponse::Candidates {
            rows,
            indexed_queries,
            work_units: 0,
            budget_limited: false,
        });
    }
    let access = predicate(
        "e",
        scope,
        &ScopeColumns {
            visibility: Some(None),
            memory: Some(Some("source_id")),
            session: Some(None),
            source: Some(Some("source_id")),
            ..ScopeColumns::default()
        },
    )?;
    let eligible = format!(
        "e.source_type IN ('source_chunk','source_obsidian_chunk'){} AND length(CAST(e.chunk_text AS BLOB))<=? AND e.source_id NOT IN(SELECT value FROM json_each(?))",
        access.sql
    );
    let mut eligible_args = access.params.clone();
    eligible_args.push(i64::from(request.body_bytes).into());
    eligible_args.push(json_text(&request.excluded)?);
    let projection = crate::offline_vector::projection_name(request.projection);
    let blob = vector_blob(request.vector);
    for partition in &admitted.ids {
        let size = *admitted
            .sizes
            .get(partition)
            .ok_or_else(|| limited("vector_shard_invalid_metadata"))?;
        let mut requested = size.min(limit * 4).min(4096);
        let mut prefiltered = false;
        loop {
            if work_units + requested > i64::from(request.work_units) {
                return Ok(SourceVectorCandidatesResponse::Candidates {
                    rows,
                    indexed_queries,
                    work_units: u64::try_from(work_units).unwrap_or(0),
                    budget_limited: true,
                });
            }
            indexed_queries += 1;
            work_units += requested;
            let candidates = if prefiltered {
                let mut args: Vec<Value> = vec![(*partition).into(), projection.into()];
                args.extend(eligible_args.iter().cloned());
                args.extend([blob.clone(), requested.into(), (*partition).into()]);
                query(
                    tx,
                    &format!(
                        "WITH eligible AS MATERIALIZED(SELECT json_array(s.embedding_id,s.generation) native_id FROM vector_shard_members s CROSS JOIN embeddings e ON e.id=s.embedding_id WHERE s.partition_id=? AND s.projection=? AND {eligible}),hits AS MATERIALIZED(SELECT id,distance FROM {} WHERE embedding MATCH ? AND k=? AND admission=? AND id IN(SELECT native_id FROM eligible)) SELECT e.id,e.source_id,e.source_type,e.created_at,h.distance FROM hits h CROSS JOIN embeddings e ON e.id=json_extract(h.id,'$[0]') ORDER BY h.distance,e.id",
                        admitted.table
                    ),
                    &args,
                )?
            } else {
                let mut args: Vec<Value> =
                    vec![blob.clone(), requested.into(), (*partition).into()];
                args.extend(eligible_args.iter().cloned());
                args.push(limit.into());
                query(
                    tx,
                    &format!(
                        "WITH hits AS MATERIALIZED(SELECT id,distance FROM {} WHERE embedding MATCH ? AND k=? AND admission=?) SELECT e.id,e.source_id,e.source_type,e.created_at,h.distance FROM hits h CROSS JOIN embeddings e ON e.id=json_extract(h.id,'$[0]') WHERE {eligible} ORDER BY h.distance,e.id LIMIT ?",
                        admitted.table
                    ),
                    &args,
                )?
            };
            let found = candidates.len() as i64;
            if prefiltered || found >= limit || requested >= size {
                rows.extend(
                    decode::<SourceVectorCandidate>(&candidates, &[])
                        .map_err(|_| Error::Invalid("invalid_source_vector_candidate".into()))?,
                );
                break;
            }
            if found * 2 < limit || requested >= 4096 {
                prefiltered = true;
                requested = limit.min(4096);
            } else {
                requested = size.min(requested * 2).min(4096);
            }
        }
    }
    Ok(SourceVectorCandidatesResponse::Candidates {
        rows,
        indexed_queries,
        work_units: u64::try_from(work_units).unwrap_or(0),
        budget_limited: false,
    })
}

fn dedupe_compartment(
    tx: &mut Tx<'_>,
    reader: &Reader,
    destination: &crate::isolation_contract::DedupeDestination,
) -> Result<crate::isolation_contract::DedupeCompartmentResponse> {
    crate::isolation_authorization::require_agent_in_tx(
        tx,
        &reader.authority,
        &destination.agent_id,
    )?;
    let key = crate::isolation_admission::classifications_for_write_in_tx(
        tx,
        &crate::isolation_admission::CompartmentWriteScope {
            agent_id: &destination.agent_id,
            session_key: destination.session_key.as_deref(),
            source_id: destination.source_id.as_deref(),
            memory_id: destination.memory_id.as_deref(),
            parent_compartment: destination.parent_compartment,
            principal_user_id: None,
        },
    )?
    .join(",");
    if key.is_empty() {
        return Ok(crate::isolation_contract::DedupeCompartmentResponse {
            exists: true,
            id: None,
            key,
        });
    }
    let id = query(
        tx,
        "SELECT id FROM compartments WHERE key=?",
        &[key.as_str().into()],
    )?
    .first("id")
    .and_then(Value::as_i64);
    Ok(crate::isolation_contract::DedupeCompartmentResponse {
        exists: id.is_some(),
        id,
        key,
    })
}

fn audience_sql(column: &str) -> String {
    format!(
        "NOT EXISTS(SELECT 1 FROM classification_audience audience WHERE audience.classification_id={column} AND ((audience.principal_kind='user' AND audience.principal_id=?) OR (audience.principal_kind='group' AND audience.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?))))"
    )
}

fn result_attribution(
    tx: &mut Tx<'_>,
    reader: &Reader,
    authors: &[String],
    agents: &[String],
    memories: &[String],
    artifact_paths: &[String],
) -> Result<ResultAttributionResponse> {
    if [authors, agents, memories, artifact_paths]
        .iter()
        .any(|ids| ids.len() > 100)
    {
        return Err(limited("Attribution admission limit exceeded"));
    }
    let scope = &reader.scope;
    let mut found: Vec<AttributedMemory> = Vec::new();
    if !memories.is_empty() {
        let access = predicate("m", scope, &ScopeColumns::default())?;
        let mut args = texts(memories);
        args.extend(access.params);
        found = decode(
            &query(
                tx,
                &format!(
                    "SELECT m.id,m.author_user_id,m.agent_id FROM memories m WHERE m.id IN ({}){} LIMIT 100",
                    marks(memories.len()),
                    access.sql
                ),
                &args,
            )?,
            &[],
        )?;
    }
    let attributes: Vec<String> = memories
        .iter()
        .filter_map(|id| id.strip_prefix("ontology-claim:").map(str::to_owned))
        .collect();
    if !attributes.is_empty() && scope.projects().is_none() {
        let access = predicate(
            "m",
            scope,
            &ScopeColumns {
                visibility: Some(None),
                memory: Some(Some("memory_id")),
                session: Some(None),
                source: Some(Some("source_id")),
                ..ScopeColumns::default()
            },
        )?;
        let mut args = texts(&attributes);
        args.extend(access.params);
        let rows = query(
            tx,
            &format!(
                "SELECT m.id,m.agent_id FROM entity_attributes m WHERE m.id IN ({}){} LIMIT 100",
                marks(attributes.len()),
                access.sql
            ),
            &args,
        )?;
        for index in 0..rows.len() {
            if let (Some(id), Some(agent)) = (
                rows.value(index, "id").and_then(Value::as_str),
                rows.value(index, "agent_id").and_then(Value::as_str),
            ) {
                found.push(AttributedMemory {
                    id: format!("ontology-claim:{id}"),
                    agent_id: agent.into(),
                    author_user_id: None,
                    author_kind: Some(SystemAuthorKind::System),
                    source_path: None,
                });
            }
        }
    }
    if !artifact_paths.is_empty() {
        let access = predicate(
            "m",
            scope,
            &ScopeColumns {
                visibility: Some(None),
                memory: Some(None),
                session: Some(Some("session_key")),
                source: Some(Some("source_id")),
                ..ScopeColumns::default()
            },
        )?;
        let mut args = texts(artifact_paths);
        args.extend(access.params);
        found.extend(decode::<AttributedMemory>(
            &query(
                tx,
                &format!(
                    "SELECT m.source_path AS id,m.source_path,m.agent_id,m.author_user_id FROM memory_artifacts m WHERE m.source_path IN ({}){} GROUP BY m.source_path HAVING COUNT(DISTINCT m.agent_id)=1 AND COUNT(DISTINCT COALESCE(m.author_user_id,''))=1 LIMIT 100",
                    marks(artifact_paths.len()),
                    access.sql
                ),
                &args,
            )?,
            &[],
        )?);
    }
    let mut author_ids: Vec<String> = Vec::new();
    for id in authors
        .iter()
        .cloned()
        .chain(found.iter().filter_map(|m| m.author_user_id.clone()))
    {
        if !author_ids.contains(&id) {
            author_ids.push(id);
        }
    }
    let mut agent_ids: Vec<String> = Vec::new();
    for id in agents
        .iter()
        .cloned()
        .chain(found.iter().map(|m| m.agent_id.clone()))
    {
        if !agent_ids.contains(&id) {
            agent_ids.push(id);
        }
    }
    let authority = &reader.authority;
    let directory = authority.local()
        || ((authority.has(crate::isolation_contract::IsolationPermission::Admin)
            || authority.compliance())
            && authority.bound_agent_id().is_none()
            && authority.allowed_projects().is_none());
    let audience = reader.audience();
    let user: Value = audience.flatten().into();
    let authors_found: Vec<AttributionAuthor> = if author_ids.is_empty() {
        Vec::new()
    } else {
        let mut args = texts(&author_ids);
        args.extend([i64::from(directory).into(), user.clone()]);
        decode(
            &query(
                tx,
                &format!(
                    "SELECT id,display_name AS name,username AS handle FROM users WHERE id IN ({}) AND (?=1 OR id=?) LIMIT 400",
                    marks(author_ids.len())
                ),
                &args,
            )?,
            &[],
        )?
    };
    let (restricted, mut reach_args): (&str, Vec<Value>) = match scope.reach() {
        RequestedReach::All => ("", Vec::new()),
        RequestedReach::Own { agent_id } => (" AND a.id=?", vec![agent_id.as_str().into()]),
        RequestedReach::Group { agent_id, group } => (
            " AND (a.id=? OR (a.read_policy='group' AND a.policy_group=?))",
            vec![agent_id.as_str().into(), group.as_str().into()],
        ),
        RequestedReach::Shared { agent_id } => (
            " AND (a.id=? OR a.read_policy='shared')",
            vec![agent_id.as_str().into()],
        ),
    };
    let agents_found: Vec<AttributionAgent> = if agent_ids.is_empty() {
        Vec::new()
    } else {
        let gate = match audience {
            None => String::new(),
            Some(_) => format!(
                " AND NOT EXISTS(SELECT 1 FROM classification_assignments ca WHERE ca.target_kind='agent' AND ca.target_id=a.id AND {}) AND NOT EXISTS(SELECT 1 FROM org_jobs j WHERE {} AND json_extract(j.params_json,'$.target.kind')='agent' AND json_extract(j.params_json,'$.target.agentId')=a.id)",
                audience_sql("ca.classification_id"),
                in_flight_classification_sql("j")?
            ),
        };
        let mut args = texts(&agent_ids);
        args.append(&mut reach_args);
        if audience.is_some() {
            args.extend([user.clone(), user.clone(), user.clone(), user]);
        }
        decode(
            &query(
                tx,
                &format!(
                    "SELECT a.id,a.name FROM agents a WHERE a.id IN ({}){restricted}{gate} LIMIT 400",
                    marks(agent_ids.len())
                ),
                &args,
            )?,
            &[],
        )?
    };
    Ok(ResultAttributionResponse {
        authors: authors_found,
        agents: agents_found,
        memories: found,
        organization_mode: scope.organization_mode(),
    })
}

fn labels(tx: &mut Tx<'_>, compartment: &Value) -> Result<Vec<NamedRef>> {
    decode(
        &query(
            tx,
            "SELECT c.id,c.name FROM classifications c JOIN compartment_members cm ON cm.classification_id=c.id WHERE cm.compartment_id=? ORDER BY c.id",
            std::slice::from_ref(compartment),
        )?,
        &[],
    )
}

fn dream_pass_review(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    ids: &[String],
) -> Result<Vec<DreamPassReview>> {
    if ids.len() > 100 {
        return Err(limited("Dream pass review admission limit exceeded"));
    }
    if scope.projects().is_some() {
        return Ok(Vec::new());
    }
    let access = predicate(
        "p",
        scope,
        &ScopeColumns {
            visibility: Some(None),
            memory: Some(None),
            source: Some(None),
            session: Some(None),
            ..ScopeColumns::default()
        },
    )?;
    let mut args = vec![json_text(&ids)?];
    args.extend(access.params);
    let rows = query(
        tx,
        &format!(
            "SELECT p.id,p.compartment_id,g.id AS team_id,g.name AS team_name FROM dreaming_passes p LEFT JOIN agents a ON a.id=p.agent_id LEFT JOIN groups g ON g.id=a.owner_group_id WHERE p.id IN (SELECT value FROM json_each(?)) {}",
            access.sql
        ),
        &args,
    )?;
    let mut out = Vec::with_capacity(rows.len());
    for index in 0..rows.len() {
        let text = |name: &str| {
            rows.value(index, name)
                .and_then(Value::as_str)
                .map(str::to_owned)
        };
        let found = labels(
            tx,
            rows.value(index, "compartment_id").unwrap_or(&Value::Null),
        )?;
        out.push(DreamPassReview {
            id: text("id").unwrap_or_default(),
            author: SystemAuthor {
                kind: SystemAuthorKind::System,
                name: "Dreaming".into(),
            },
            team: text("team_id").map(|id| NamedRef {
                id,
                name: text("team_name").unwrap_or_default(),
            }),
            classifications: (!found.is_empty()).then_some(found),
        });
    }
    Ok(out)
}

struct MemoryListQuery<'a> {
    limit: u32,
    offset: u32,
    kind: Option<&'a str>,
    author: Option<&'a str>,
    team: Option<&'a str>,
    classification: Option<&'a str>,
}

fn memory_list(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    request: &MemoryListQuery<'_>,
) -> Result<MemoryListResponse> {
    let access = predicate(
        "m",
        scope,
        &ScopeColumns {
            current: true,
            ..ScopeColumns::default()
        },
    )?;
    let mut args = access.params;
    let mut clause = format!("COALESCE(m.is_deleted,0)=0{}", access.sql);
    for (column, value) in [
        ("m.type", request.kind),
        ("m.author_user_id", request.author),
    ] {
        if let Some(value) = value {
            clause.push_str(&format!(" AND {column}=?"));
            args.push(value.into());
        }
    }
    if let Some(team) = request.team {
        clause.push_str(
            " AND EXISTS(SELECT 1 FROM agents a WHERE a.id=m.agent_id AND a.owner_group_id=?)",
        );
        args.push(team.into());
    }
    if let Some(classification) = request.classification {
        clause.push_str(" AND EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=m.compartment_id AND cm.classification_id=?)");
        args.push(classification.into());
    }
    let mut page = args.clone();
    page.extend([
        i64::from(request.limit).into(),
        i64::from(request.offset).into(),
    ]);
    let rows = query(
        tx,
        &format!(
            "SELECT m.id,m.content,m.author_user_id,m.created_at,m.who,m.importance,m.tags,m.source_type,m.pinned,m.type,m.agent_id,m.project,m.compartment_id FROM memories m WHERE {clause} ORDER BY m.created_at DESC,m.id LIMIT ? OFFSET ?"
        ),
        &page,
    )?;
    let stats = query(
        tx,
        &format!(
            "SELECT COUNT(*) AS total,COALESCE(SUM(CASE WHEN m.importance>=0.9 THEN 1 ELSE 0 END),0) AS critical,COALESCE(SUM(CASE WHEN EXISTS(SELECT 1 FROM embeddings e WHERE e.source_type='memory' AND e.source_id=m.id AND e.agent_id=m.agent_id) THEN 1 ELSE 0 END),0) AS with_embeddings FROM memories m WHERE {clause}"
        ),
        &args,
    )?;
    let mut memories: Vec<MemoryListItem> = decode(&rows, &["pinned"])?;
    if scope.organization_mode() {
        for (index, memory) in memories.iter_mut().enumerate() {
            let found = labels(
                tx,
                rows.value(index, "compartment_id").unwrap_or(&Value::Null),
            )?;
            memory.classifications = (!found.is_empty()).then_some(found);
        }
    }
    let response = MemoryListResponse {
        memories,
        stats: MemoryListStats {
            total: count(&stats, "total"),
            critical: count(&stats, "critical"),
            with_embeddings: count(&stats, "with_embeddings"),
        },
    };
    let bytes = serde_json::to_vec(&response).map_or(usize::MAX, |encoded| encoded.len());
    if bytes > MAX_RESULT_BYTES {
        return Err(limited("Memory list exceeds the DB owner result budget"));
    }
    Ok(response)
}

pub(crate) fn session_read_owners(
    scope: &ReadScope,
    keys: &[String],
) -> Result<(String, Vec<Value>)> {
    let key_where = |alias: &str| {
        if keys.is_empty() {
            String::new()
        } else {
            format!(" WHERE {alias}session_key IN ({})", marks(keys.len()))
        }
    };
    let access = predicate(
        "t",
        scope,
        &ScopeColumns {
            visibility: Some(None),
            memory: Some(None),
            session: Some(Some("session_key")),
            source: Some(Some("source_id")),
            ..ScopeColumns::default()
        },
    )?;
    let (blocked, held): (String, Vec<Value>) = match scope.compartments() {
        Compartments::All => (String::new(), Vec::new()),
        Compartments::Only(held) => (
            format!(
                " AND (t.is_claim=0 OR NOT EXISTS(SELECT 1 FROM classification_assignments ca WHERE ca.agent_id=t.agent_id AND (ca.target_kind='agent' OR (ca.target_kind='session' AND ca.target_id=t.session_key)) AND NOT EXISTS(SELECT 1 FROM compartment_members readable_label WHERE readable_label.classification_id=ca.classification_id AND readable_label.compartment_id IN ({}))))",
                if held.is_empty() {
                    "NULL".into()
                } else {
                    marks(held.len())
                }
            ),
            held.iter().map(|c| Value::Integer(*c)).collect(),
        ),
    };
    let plain = key_where("");
    let checkpoint = key_where("c.");
    let cte = format!(
        "WITH known_owners AS (SELECT session_key,agent_id FROM session_transcripts{plain} UNION SELECT session_key,agent_id FROM session_claims{plain} UNION SELECT session_key,agent_id FROM session_summaries{plain}), owners AS (SELECT session_key,agent_id,compartment_id,project,source_id,0 AS is_claim FROM session_transcripts{plain} UNION ALL SELECT session_key,agent_id,NULL,NULL,NULL,1 FROM session_claims{plain} UNION ALL SELECT session_key,agent_id,compartment_id,project,NULL,0 FROM session_summaries{plain} UNION ALL SELECT c.session_key,COALESCE(c.agent_id,k.agent_id),c.compartment_id,c.project,NULL,0 FROM session_checkpoints c LEFT JOIN known_owners k ON c.agent_id IS NULL AND k.session_key=c.session_key{checkpoint}),readable AS (SELECT t.session_key,t.agent_id,t.compartment_id,t.project,t.source_id,t.is_claim FROM owners t WHERE 1=1{}{blocked}),readable_sessions AS (SELECT DISTINCT t.session_key FROM readable t WHERE NOT EXISTS(SELECT 1 FROM owners o WHERE o.session_key=t.session_key AND NOT EXISTS(SELECT 1 FROM readable r WHERE r.session_key=o.session_key AND r.agent_id IS o.agent_id AND r.compartment_id IS o.compartment_id AND r.project IS o.project AND r.source_id IS o.source_id AND r.is_claim=o.is_claim)))",
        access.sql
    );
    let mut args: Vec<Value> = (0..7).flat_map(|_| texts(keys)).collect();
    args.extend(access.params);
    args.extend(held);
    Ok((cte, args))
}

fn readable_pointers(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    references: &[PointerReference],
) -> Result<Vec<String>> {
    if references.len() > 2000 {
        return Err(limited("Pointer admission limit exceeded"));
    }
    let mut allowed = Vec::new();
    for reference in references {
        if pointer_readable(tx, scope, reference)? {
            allowed.push(pointer_key(reference));
        }
    }
    Ok(allowed)
}

pub(crate) fn pointer_kind(kind: PointerKind) -> &'static str {
    match kind {
        PointerKind::Memory => "memory",
        PointerKind::MemoryValue => "memory_value",
        PointerKind::Session => "session",
        PointerKind::Summary => "summary",
        PointerKind::Artifact => "artifact",
        PointerKind::Document => "document",
    }
}

pub(crate) fn pointer_key(reference: &PointerReference) -> String {
    format!("{}:{}", pointer_kind(reference.kind), reference.id)
}

pub(crate) fn pointer_readable(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    reference: &PointerReference,
) -> Result<bool> {
    let id = reference.id.as_str();
    if reference.kind == PointerKind::Session {
        let bare = id.strip_prefix("session:").unwrap_or(id);
        let keys = [bare.to_owned(), id.to_owned()];
        let (cte, mut args) = session_read_owners(scope, &keys)?;
        args.extend([bare.into(), id.into()]);
        return Ok(!query(
            tx,
            &format!("{cte} SELECT 1 FROM readable_sessions WHERE session_key IN (?,?) LIMIT 1"),
            &args,
        )?
        .is_empty());
    }
    let memory = matches!(
        reference.kind,
        PointerKind::Memory | PointerKind::MemoryValue
    );
    let (table, key) = match reference.kind {
        PointerKind::Memory | PointerKind::MemoryValue => ("memories", "id"),
        PointerKind::Summary => ("session_summaries", "id"),
        PointerKind::Artifact => ("memory_artifacts", "source_path"),
        PointerKind::Document | PointerKind::Session => ("documents", "id"),
    };
    let access = predicate(
        "target",
        scope,
        &ScopeColumns {
            visibility: Some(memory.then_some("visibility")),
            memory: Some(memory.then_some("id")),
            session: Some(match reference.kind {
                PointerKind::Memory | PointerKind::MemoryValue => Some("source_id"),
                PointerKind::Document => None,
                _ => Some("session_key"),
            }),
            source: Some(match reference.kind {
                PointerKind::Summary => None,
                PointerKind::Document => Some("id"),
                _ => Some("source_id"),
            }),
            ..ScopeColumns::default()
        },
    )?;
    let missing = if reference.kind == PointerKind::MemoryValue {
        "NOT EXISTS(SELECT 1 FROM memories WHERE id=?) OR "
    } else {
        ""
    };
    let mut args: Vec<Value> = Vec::new();
    if reference.kind == PointerKind::MemoryValue {
        args.push(id.into());
    }
    args.extend([id.into(), id.into()]);
    args.extend(access.params);
    Ok(!query(
        tx,
        &format!(
            "SELECT 1 WHERE {missing}EXISTS(SELECT 1 FROM {table} target WHERE target.{key} IN (?,?){})",
            access.sql
        ),
        &args,
    )?
    .is_empty())
}

fn continuity(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    latest: bool,
    project: Option<&str>,
    limit: u32,
) -> Result<ContinuityResponse> {
    let (cte, mut args) = session_read_owners(scope, &[])?;
    let project = project.filter(|p| !p.is_empty());
    let filtered = format!(
        "{cte},filtered AS (SELECT s.id,s.session_key,s.project,s.harness,s.score,s.memories_recalled,s.memories_used,s.novel_context_count,s.reasoning,s.created_at FROM session_scores s JOIN readable_sessions r ON r.session_key=s.session_key{})",
        if project.is_some() {
            " WHERE s.project=?"
        } else {
            ""
        }
    );
    if let Some(project) = project {
        args.push(project.into());
    }
    args.push(i64::from(limit.clamp(1, 500)).into());
    Ok(if latest {
        ContinuityResponse::Latest(decode(
            &query(
                tx,
                &format!(
                    "{filtered} SELECT project,score,created_at FROM (SELECT project,score,created_at,ROW_NUMBER() OVER(PARTITION BY project ORDER BY created_at DESC,id) AS rank FROM filtered WHERE project IS NOT NULL) WHERE rank=1 ORDER BY created_at DESC LIMIT ?"
                ),
                &args,
            )?,
            &[],
        )?)
    } else {
        ContinuityResponse::Sessions(decode(
            &query(
                tx,
                &format!(
                    "{filtered} SELECT id,session_key,project,harness,score,memories_recalled,memories_used,novel_context_count,reasoning,created_at FROM filtered ORDER BY created_at DESC,id LIMIT ?"
                ),
                &args,
            )?,
            &[],
        )?)
    })
}

fn mutation_scope(reader: &Reader, mutation: &MemoryMutationScope) -> Result<ScopePredicate> {
    if reader.scope.organization_mode() {
        let agent = mutation
            .agent_id
            .as_deref()
            .filter(|a| !a.is_empty())
            .ok_or(Error::Isolation(
                crate::isolation_contract::IsolationErrorCode::AgentRequired,
            ))?;
        return predicate(
            "m",
            &reader.scope.with_reach(RequestedReach::Own {
                agent_id: agent.into(),
            }),
            &ScopeColumns::default(),
        );
    }
    let mut sql = String::new();
    let mut params = Vec::new();
    if let Some(agent) = mutation.agent_id.as_deref().filter(|a| !a.is_empty()) {
        sql.push_str(" AND m.agent_id = ?");
        params.push(agent.into());
    }
    if let Some(project) = mutation.project.as_deref().filter(|p| !p.is_empty()) {
        sql.push_str(" AND m.project = ?");
        params.push(project.into());
    }
    Ok(ScopePredicate { sql, params })
}

fn forget_filter(request: &crate::isolation_contract::ForgetCandidatesQuery) -> ScopePredicate {
    let mut parts: Vec<String> = Vec::new();
    let mut params: Vec<Value> = Vec::new();
    if !request.r#type.is_empty() {
        parts.push("m.type = ?".into());
        params.push(request.r#type.as_str().into());
    }
    for tag in request
        .tags
        .split(',')
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        parts.push("m.tags LIKE ?".into());
        params.push(format!("%{tag}%").into());
    }
    if !request.who.is_empty() {
        parts.push("m.who = ?".into());
        params.push(request.who.as_str().into());
    }
    if !request.source_type.is_empty() {
        parts.push("m.source_type = ?".into());
        params.push(request.source_type.as_str().into());
    }
    match &request.scope {
        Some(scope) => {
            parts.push("m.scope = ?".into());
            params.push(scope.as_str().into());
        }
        None => parts.push("m.scope IS NULL".into()),
    }
    if !request.since.is_empty() {
        parts.push("m.created_at >= ?".into());
        params.push(request.since.as_str().into());
    }
    if !request.until.is_empty() {
        parts.push("m.created_at <= ?".into());
        params.push(request.until.as_str().into());
    }
    ScopePredicate {
        sql: format!(" AND {}", parts.join(" AND ")),
        params,
    }
}

fn fts_syntax(error: &Error) -> bool {
    let Error::Sqlite { message, .. } = error else {
        return false;
    };
    let message = message.to_ascii_lowercase();
    [
        "fts5: syntax error",
        "no such column",
        "malformed match",
        "unknown special query",
        "unterminated string",
    ]
    .iter()
    .any(|needle| message.contains(needle))
}

fn forget_candidates(
    tx: &mut Tx<'_>,
    reader: &Reader,
    legacy: bool,
    request: &crate::isolation_contract::ForgetCandidatesQuery,
    ids: Option<&[String]>,
    mutation: &MemoryMutationScope,
) -> Result<Vec<crate::isolation_contract::ForgetCandidate>> {
    use crate::isolation_contract::ForgetCandidate;
    let scope = &reader.scope;
    let limit = i64::from(request.limit.clamp(1, 200));
    let table = if legacy {
        "(SELECT raw.rowid,raw.*,CASE WHEN raw.visibility='archived' THEN 'private' ELSE raw.visibility END AS read_visibility FROM memories raw)"
    } else {
        "memories"
    };
    let access = predicate(
        "m",
        scope,
        &ScopeColumns {
            visibility: Some(Some(if legacy {
                "read_visibility"
            } else {
                "visibility"
            })),
            ..ScopeColumns::default()
        },
    )?;
    let mutation = mutation_scope(reader, mutation)?;
    let scope_sql = format!("{}{}", mutation.sql, access.sql);
    let scope_args: Vec<Value> = mutation.params.into_iter().chain(access.params).collect();
    let filter = forget_filter(request);
    if let Some(ids) = ids {
        let mut unique: Vec<String> = Vec::new();
        for id in ids.iter().map(|id| id.trim()).filter(|id| !id.is_empty()) {
            if !unique.iter().any(|u| u == id) {
                unique.push(id.into());
            }
        }
        unique.truncate(usize::try_from(limit).unwrap_or(200));
        if unique.is_empty() {
            return Ok(Vec::new());
        }
        let mut args = texts(&unique);
        args.extend(scope_args);
        let rows: Vec<ForgetCandidate> = decode(
            &query(
                tx,
                &format!(
                    "SELECT m.id,m.pinned,m.version,0 AS score FROM {table} m WHERE m.is_deleted=0 AND m.id IN ({}){scope_sql}",
                    marks(unique.len())
                ),
                &args,
            )?,
            &["pinned"],
        )?;
        return Ok(unique
            .iter()
            .filter_map(|id| rows.iter().find(|row| &row.id == id).cloned())
            .collect());
    }
    let text = request.query.trim();
    if !text.is_empty() {
        let tables = fts_tables(tx, FtsBase::MemoriesFts, scope)?;
        let mut args: Vec<Value> = Vec::new();
        let branches: Vec<String> = tables
            .iter()
            .map(|fts| {
                args.push(request.query.as_str().into());
                args.extend(filter.params.iter().cloned());
                args.extend(scope_args.iter().cloned());
                format!(
                    "SELECT m.id,m.pinned,m.version,bm25({fts}) AS raw_score FROM {fts} JOIN {table} m ON m.rowid={fts}.rowid WHERE {fts} MATCH ? AND m.is_deleted=0{}{scope_sql}",
                    filter.sql
                )
            })
            .collect();
        if branches.is_empty() {
            return Ok(Vec::new());
        }
        args.push(limit.into());
        match query(
            tx,
            &format!(
                "SELECT * FROM ({}) ORDER BY raw_score,id LIMIT ?",
                branches.join(" UNION ALL ")
            ),
            &args,
        ) {
            Ok(rows) => {
                return decode::<ForgetRaw>(&rows, &["pinned"]).map(|found| {
                    found
                        .into_iter()
                        .map(|row| ForgetCandidate {
                            id: row.id,
                            pinned: row.pinned,
                            version: row.version,
                            score: 1.0 / (1.0 + row.raw_score.abs()),
                        })
                        .collect()
                });
            }
            Err(error) if fts_syntax(&error) => {
                let pattern = format!("%{}%", request.query);
                let mut args: Vec<Value> = vec![pattern.clone().into(), pattern.into()];
                args.extend(filter.params.iter().cloned());
                args.extend(scope_args.iter().cloned());
                args.push(limit.into());
                return decode(
                    &query(
                        tx,
                        &format!(
                            "SELECT m.id,m.pinned,m.version,0 AS score FROM {table} m WHERE m.is_deleted=0 AND (m.content LIKE ? OR m.tags LIKE ?){}{scope_sql} ORDER BY m.updated_at DESC,m.id LIMIT ?",
                            filter.sql
                        ),
                        &args,
                    )?,
                    &["pinned"],
                );
            }
            Err(error) => return Err(error),
        }
    }
    let mut args = filter.params;
    args.extend(scope_args);
    args.push(limit.into());
    decode(
        &query(
            tx,
            &format!(
                "SELECT m.id,m.pinned,m.version,0 AS score FROM {table} m WHERE m.is_deleted=0{}{scope_sql} ORDER BY m.pinned DESC,m.importance DESC,m.updated_at DESC,m.id LIMIT ?",
                filter.sql
            ),
            &args,
        )?,
        &["pinned"],
    )
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForgetRaw {
    id: String,
    pinned: Option<bool>,
    version: Option<i64>,
    raw_score: f64,
}

fn embeddings(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    vectors: bool,
    limit: u32,
    offset: u32,
) -> Result<crate::isolation_contract::EmbeddingsResponse> {
    let access = predicate(
        "m",
        scope,
        &ScopeColumns {
            current: true,
            ..ScopeColumns::default()
        },
    )?;
    let live = format!(
        "e.source_type='memory' AND COALESCE(m.is_deleted,0)=0{}",
        access.sql
    );
    let total = count(
        &query(
            tx,
            &format!(
                "SELECT COUNT(*) AS total FROM embeddings e JOIN memories m ON m.id=e.source_id WHERE {live}"
            ),
            &access.params,
        )?,
        "total",
    );
    let mut args = access.params;
    args.extend([
        i64::from(limit.clamp(1, 5000)).into(),
        i64::from(offset).into(),
    ]);
    let rows = query(
        tx,
        &format!(
            "SELECT m.id,m.content,m.author_user_id,m.who,m.importance,m.type,m.tags,m.source_type,m.source_id,m.created_at{} FROM embeddings e JOIN memories m ON m.id=e.source_id WHERE {live} ORDER BY m.created_at DESC,m.id LIMIT ? OFFSET ?",
            if vectors {
                ",hex(e.vector) AS vector_hex,e.dimensions"
            } else {
                ""
            }
        ),
        &args,
    )?;
    Ok(crate::isolation_contract::EmbeddingsResponse {
        rows: decode(&rows, &[])?,
        total,
    })
}

fn rank(scores: BTreeMap<String, f64>, limit: usize) -> Vec<ScoredId> {
    let mut results: Vec<ScoredId> = scores
        .into_iter()
        .map(|(id, score)| ScoredId { id, score })
        .collect();
    results.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.id.cmp(&b.id)));
    results.truncate(limit);
    results
}

fn similar(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    vector: &[f32],
    exclude_id: &str,
    limit: u32,
    kind: Option<&str>,
) -> Result<SimilarResponse> {
    if vector.is_empty() || vector.len() > 65536 || vector.iter().any(|v| !v.is_finite()) {
        return Err(Error::Invalid("Invalid query vector".into()));
    }
    let limit = i64::from(limit.clamp(1, 1000));
    let access = predicate(
        "m",
        scope,
        &ScopeColumns {
            current: true,
            ..ScopeColumns::default()
        },
    )?;
    let kind = kind.filter(|k| !k.is_empty());
    let live = format!(
        "e.source_type='memory' AND COALESCE(m.is_deleted,0)=0{} AND m.id!=? AND COALESCE(m.source_type,'')!='aggregate-recall'{}",
        access.sql,
        if kind.is_some() { " AND m.type=?" } else { "" }
    );
    let mut live_args = access.params;
    live_args.push(exclude_id.into());
    if let Some(kind) = kind {
        live_args.push(kind.into());
    }
    let mut partitioned = false;
    let indexed = similar_indexed(
        tx,
        scope,
        vector,
        limit,
        &live,
        &live_args,
        &mut partitioned,
    );
    match indexed {
        Ok(response) => Ok(response),
        Err(error) if fatal(&error) => Err(error),
        Err(error)
            if matches!(error, Error::LimitExceeded(_))
                || partitioned
                || scope.organization_mode() =>
        {
            Ok(SimilarResponse {
                results: Vec::new(),
                completeness: SearchCompleteness::Unavailable,
                searched_window: None,
                method: None,
                index_unavailable: None,
            })
        }
        Err(_) => similar_scan(tx, vector, limit, &live, &live_args),
    }
}

fn similar_indexed(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    vector: &[f32],
    limit: i64,
    live: &str,
    live_args: &[Value],
    partitioned: &mut bool,
) -> Result<SimilarResponse> {
    let (projection, _) = crate::offline_vector::active(tx)?;
    let blob = vector_blob(vector);
    let name = crate::offline_vector::projection_name(&projection);
    let admitted = vector_partitions(tx, &projection, scope, limit)?;
    *partitioned = admitted.is_some();
    let mut scores: BTreeMap<String, f64> = BTreeMap::new();
    let mut record = |rows: &Rows| -> Result<()> {
        for index in 0..rows.len() {
            let (Some(Value::Text(id)), Some(distance)) =
                (rows.value(index, "id"), rows.value(index, "distance"))
            else {
                return Err(Error::Invalid("invalid_vector_candidate".into()));
            };
            let distance = match distance {
                Value::Real(v) => *v,
                Value::Integer(v) => *v as f64,
                _ => return Err(Error::Invalid("invalid_vector_candidate".into())),
            };
            let score = (1.0 - distance).max(0.0);
            let entry = scores.entry(id.clone()).or_insert(0.0);
            *entry = entry.max(score);
        }
        Ok(())
    };
    if let Some(admitted) = admitted {
        for partition in &admitted.ids {
            let mut args: Vec<Value> = vec![(*partition).into(), name.into()];
            args.extend(live_args.iter().cloned());
            args.extend([blob.clone(), limit.into(), (*partition).into()]);
            record(&query(
                tx,
                &format!(
                    "WITH eligible AS MATERIALIZED(SELECT json_array(s.embedding_id,s.generation) native_id FROM vector_shard_members s CROSS JOIN embeddings e ON e.id=s.embedding_id CROSS JOIN memories m ON m.id=e.source_id AND m.agent_id=e.agent_id WHERE s.partition_id=? AND s.projection=? AND {live}),hits AS MATERIALIZED(SELECT id,distance FROM {} WHERE embedding MATCH ? AND k=? AND admission=? AND id IN(SELECT native_id FROM eligible)) SELECT e.source_id id,h.distance FROM hits h CROSS JOIN embeddings e ON e.id=json_extract(h.id,'$[0]') ORDER BY h.distance,e.source_id",
                    admitted.table
                ),
                &args,
            )?)?;
        }
    } else {
        if scope.organization_mode() {
            return Err(limited("vector_shard_repair_pending"));
        }
        let tables = physical_shard_tables(tx, name, compartments(scope))?;
        if tables.is_empty() {
            return Err(Error::Invalid("Vector index unavailable".into()));
        }
        let mut rows = Vec::new();
        for table in &tables {
            let mut args: Vec<Value> = vec![blob.clone(), limit.into()];
            args.extend(live_args.iter().cloned());
            rows.push(query(
                tx,
                &format!(
                    "SELECT e.source_id AS id,v.distance FROM {table} v JOIN embeddings e ON e.id=v.id JOIN memories m ON m.id=e.source_id WHERE v.embedding MATCH ? AND k=? AND v.rowid IN (SELECT candidate.rowid FROM {table} candidate JOIN embeddings e ON e.id=candidate.id JOIN memories m ON m.id=e.source_id WHERE {live}) ORDER BY v.distance"
                ),
                &args,
            )?);
        }
        let mut all: Vec<ScoredId> = Vec::new();
        for found in &rows {
            for index in 0..found.len() {
                if let (Some(Value::Text(id)), Some(distance)) =
                    (found.value(index, "id"), found.value(index, "distance"))
                {
                    let distance = match distance {
                        Value::Real(v) => *v,
                        Value::Integer(v) => *v as f64,
                        _ => continue,
                    };
                    all.push(ScoredId {
                        id: id.clone(),
                        score: (1.0 - distance).max(0.0),
                    });
                }
            }
        }
        all.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.id.cmp(&b.id)));
        all.truncate(usize::try_from(limit).unwrap_or(1000));
        return Ok(complete(all));
    }
    Ok(complete(rank(
        scores,
        usize::try_from(limit).unwrap_or(1000),
    )))
}

fn complete(results: Vec<ScoredId>) -> SimilarResponse {
    SimilarResponse {
        results,
        completeness: SearchCompleteness::Complete,
        searched_window: None,
        method: None,
        index_unavailable: None,
    }
}

fn similar_scan(
    tx: &mut Tx<'_>,
    vector: &[f32],
    limit: i64,
    live: &str,
    live_args: &[Value],
) -> Result<SimilarResponse> {
    let max_scan = (4 * 1024 * 1024 / (vector.len() * 4)).clamp(1, 10000);
    let mut args = live_args.to_vec();
    args.extend([
        i64::try_from(vector.len()).unwrap_or(0).into(),
        i64::try_from(max_scan + 1).unwrap_or(10001).into(),
    ]);
    let rows = query(
        tx,
        &format!(
            "SELECT e.source_id AS id,e.vector FROM embeddings e JOIN memories m ON m.id=e.source_id WHERE {live} AND e.dimensions=? AND e.vector IS NOT NULL ORDER BY e.rowid DESC LIMIT ?"
        ),
        &args,
    )?;
    let right: f64 = vector.iter().map(|v| f64::from(*v) * f64::from(*v)).sum();
    let mut results = Vec::new();
    for index in 0..rows.len().min(max_scan) {
        let (Some(Value::Text(id)), Some(Value::Blob(bytes))) =
            (rows.value(index, "id"), rows.value(index, "vector"))
        else {
            continue;
        };
        if bytes.len() != vector.len() * 4 {
            continue;
        }
        let mut dot = 0.0f64;
        let mut left = 0.0f64;
        for (chunk, query) in bytes.as_chunks::<4>().0.iter().zip(vector) {
            let value = f64::from(f32::from_le_bytes(*chunk));
            dot += value * f64::from(*query);
            left += value * value;
        }
        let score = if left != 0.0 && right != 0.0 {
            (dot / (left * right).sqrt()).clamp(0.0, 1.0)
        } else {
            0.0
        };
        if score > 0.0 {
            results.push(ScoredId {
                id: id.clone(),
                score,
            });
        }
    }
    results.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.id.cmp(&b.id)));
    results.truncate(usize::try_from(limit).unwrap_or(1000));
    let windowed = rows.len() > max_scan;
    Ok(SimilarResponse {
        results,
        completeness: if windowed {
            SearchCompleteness::RecentWindow
        } else {
            SearchCompleteness::Complete
        },
        searched_window: windowed.then(|| u32::try_from(max_scan).unwrap_or(10000)),
        method: Some(SimilarMethod::ScopedCosine),
        index_unavailable: Some(true),
    })
}

fn normalized(values: &Option<Vec<String>>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for value in values
        .iter()
        .flatten()
        .map(|v| v.trim())
        .filter(|v| !v.is_empty())
    {
        if !out.iter().any(|o| o == value) {
            out.push(value.into());
        }
    }
    out
}

fn projection_where(filters: Option<&ProjectionFilters>) -> ScopePredicate {
    let mut parts: Vec<String> = Vec::new();
    let mut params: Vec<Value> = Vec::new();
    let Some(filters) = filters else {
        return ScopePredicate {
            sql: String::new(),
            params,
        };
    };
    if let Some(text) = filters
        .query
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        let pattern = like(text);
        parts.push("(m.content LIKE ? ESCAPE '\\' OR m.tags LIKE ? ESCAPE '\\' OR m.who LIKE ? ESCAPE '\\' OR m.type LIKE ? ESCAPE '\\' OR m.source_type LIKE ? ESCAPE '\\' OR m.source_id LIKE ? ESCAPE '\\')".into());
        params.extend((0..6).map(|_| Value::from(pattern.as_str())));
    }
    for (column, values) in [
        ("m.who", &filters.who),
        ("m.type", &filters.types),
        ("m.source_type", &filters.source_types),
    ] {
        let values = normalized(values);
        if !values.is_empty() {
            parts.push(format!(
                "{column} IN ({})",
                vec!["?"; values.len()].join(", ")
            ));
            params.extend(texts(&values));
        }
    }
    for tag in normalized(&filters.tags) {
        parts.push("m.tags LIKE ? ESCAPE '\\'".into());
        params.push(like(&tag).into());
    }
    if let Some(pinned) = filters.pinned {
        parts.push("m.pinned = ?".into());
        params.push(i64::from(pinned).into());
    }
    for (column, value) in [
        ("m.created_at >= ?", &filters.since),
        ("m.created_at <= ?", &filters.until),
    ] {
        if let Some(value) = value.as_deref().filter(|v| !v.is_empty()) {
            parts.push(column.into());
            params.push(value.into());
        }
    }
    for (column, value) in [
        ("m.importance >= ?", filters.importance_min),
        ("m.importance <= ?", filters.importance_max),
    ] {
        if let Some(value) = value.filter(|v| v.is_finite()) {
            parts.push(column.into());
            params.push(value.into());
        }
    }
    ScopePredicate {
        sql: if parts.is_empty() {
            String::new()
        } else {
            format!(" AND {}", parts.join(" AND "))
        },
        params,
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectionRaw {
    id: String,
    content: String,
    author_user_id: Option<String>,
    who: Option<String>,
    importance: Option<f64>,
    r#type: Option<String>,
    tags: Option<String>,
    pinned: Option<bool>,
    source_type: Option<String>,
    source_id: Option<String>,
    created_at: String,
    dimensions: Option<i64>,
    row_version: String,
}

pub(crate) fn projection_page(
    tx: &mut Tx<'_>,
    reader: &Reader,
    request: &ProjectionQuery,
) -> Result<ProjectionRowsResponse> {
    let scope = &reader.scope;
    let offset = request.offset.unwrap_or(0);
    let limit = request.limit.unwrap_or(100).clamp(1, 100);
    let filter = projection_where(request.filters.as_ref());
    let access = predicate(
        "m",
        scope,
        &ScopeColumns {
            current: true,
            ..ScopeColumns::default()
        },
    )?;
    let from = format!(
        "FROM embeddings e INNER JOIN memories m ON m.id = e.source_id WHERE e.source_type = 'memory' AND e.vector IS NOT NULL AND length(e.vector) > 0{}{} AND COALESCE(m.is_deleted,0)=0",
        filter.sql, access.sql
    );
    let mut params = filter.params;
    params.extend(access.params);
    let mut page = params.clone();
    page.extend([i64::from(limit + 1).into(), i64::from(offset).into()]);
    let raw = query(
        tx,
        &format!(
            "SELECT m.id,m.content,m.author_user_id,m.who,m.importance,m.type,m.tags,m.pinned,m.source_type,m.source_id,m.created_at,e.vector,e.dimensions,json_array(m.version,m.updated_at,m.compartment_id,e.id,e.content_hash) AS row_version {from} ORDER BY m.created_at DESC,m.id LIMIT ? OFFSET ?"
        ),
        &page,
    )?;
    let mut rows = Vec::new();
    let mut valid = 0usize;
    for index in 0..raw.len() {
        let Some(Value::Blob(vector)) = raw.value(index, "vector") else {
            continue;
        };
        let typed = matches!(
            (
                raw.value(index, "id"),
                raw.value(index, "content"),
                raw.value(index, "created_at")
            ),
            (
                Some(Value::Text(_)),
                Some(Value::Text(_)),
                Some(Value::Text(_))
            )
        );
        if !typed {
            continue;
        }
        valid += 1;
        if rows.len() >= limit as usize {
            continue;
        }
        let mut object = super::object(&raw, index, &["pinned"]);
        object.remove("vector");
        let value: ProjectionRaw = serde_json::from_value(serde_json::Value::Object(object))
            .map_err(|error| Error::Invalid(format!("invalid projection row: {error}")))?;
        let width = value
            .dimensions
            .and_then(|d| usize::try_from(d).ok())
            .unwrap_or(vector.len() / 4)
            .min(UMAP_MAX_DIMENSIONS);
        let head = &vector[..vector.len().min(UMAP_MAX_DIMENSIONS * 4)];
        rows.push(ProjectionInputRow {
            id: value.id,
            content: value.content,
            author_user_id: value.author_user_id,
            who: value.who,
            importance: value.importance,
            r#type: value.r#type,
            tags: value.tags,
            pinned: value.pinned,
            source_type: value.source_type,
            source_id: value.source_id,
            created_at: value.created_at,
            dimensions: u32::try_from(width).unwrap_or(0),
            vector_hex: hex(head).to_ascii_lowercase(),
            version: value.row_version,
        });
    }
    let total = count(
        &query(
            tx,
            &format!("SELECT COUNT(*) AS count {from} AND typeof(e.vector) = 'blob'"),
            &params,
        )?,
        "count",
    );
    let mut has_more = valid > limit as usize;
    if raw.len() != valid && !has_more {
        has_more = u64::from(offset) + (rows.len() as u64) < total;
    }
    let agents = query(
        tx,
        "SELECT id FROM agents WHERE archived_at IS NULL ORDER BY id LIMIT 10001",
        &[],
    )?;
    Ok(ProjectionRowsResponse {
        rows,
        total,
        offset,
        limit,
        has_more,
        agents: (0..agents.len())
            .filter_map(|i| {
                agents
                    .value(i, "id")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .collect(),
        scope_fingerprint: reader.fingerprint(tx)?,
    })
}
