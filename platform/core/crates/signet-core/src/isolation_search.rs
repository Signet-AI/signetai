use std::cmp::Ordering;
use std::collections::{BTreeMap, BinaryHeap, HashMap};
use std::sync::OnceLock;

use regex::Regex;

use crate::executor::Tx;
use crate::isolation_content::redact_credentials;
use crate::isolation_contract::{
    FtsBase, FtsFamily, MemorySearchFilters, RequestedReach, ScoredId, SearchCompleteness,
    SearchDegradation, SearchHybridRequest, SearchHybridResponse, SearchKeywordRequest,
    SearchKeywordResponse, SearchResult, SearchSource, SearchVectorRequest, SearchVectorResponse,
};
use crate::isolation_index_profile::{ActiveIndex, active_index_in_tx};
use crate::isolation_relabel::resolve_settled_reader_in_tx;
use crate::isolation_scope::{Compartments, ReadScope};
use crate::isolation_shards::{
    PartitionFilter, VectorPartitions, admitted_fts_partitions, admitted_vector_partitions,
    fts_admission_reach, fts_base_name, physical_shard_tables,
};
use crate::read_scope::{ScopeColumns, ScopePredicate, read_scope_sql};
use crate::{Error, Params, Result, Rows, Value};

pub const MAX_KEYWORD_LIMIT: u32 = 4096;
pub const MAX_KNN_WINDOW: i64 = 4096;
pub const MAX_COSINE_SCAN_ROWS: u32 = 10_000;
pub const MAX_VECTOR_DIMENSIONS: usize = 65_536;
const AUTHORIZE_BATCH: usize = 400;
const ADMITTED_SCAN_ROWS: i64 = 1_048_576;
const ADMITTED_SCAN_BYTES: i64 = 256 * 1024 * 1024;
const ADMITTED_SCAN_CHUNKS: usize = 16_384;
const SINGLE_PASS_PARTITION_ROWS: i64 = 64;
const MAX_TAG_FILTER_BYTES: usize = 4096;
const MAX_TAG_FILTERS: usize = 64;
const SQLITE_INTERRUPT: i32 = 9;
const ACTIVE_MEMORY: &str = " AND m.is_deleted = 0 AND m.stale_at IS NULL";
const CURRENT_MEMORY: &str = " AND m.superseded_by IS NULL";
const FANOUT_LIMIT: &str = "shard_fanout_limit";

pub struct VectorQuery<'a> {
    pub embedding: &'a [f32],
    pub filters: &'a MemorySearchFilters,
    pub current_only: bool,
    pub limit: u32,
    pub max_scan_rows: u32,
}

fn query(tx: &mut Tx<'_>, sql: &str, args: &[Value]) -> Result<Rows> {
    tx.query(sql, Params::Positional(args))
}

fn marks(count: usize) -> String {
    vec!["?"; count].join(",")
}

fn number(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(Value::Real(v)) => Some(*v),
        Some(Value::Integer(v)) => Some(*v as f64),
        _ => None,
    }
}

fn limited(message: &str) -> Error {
    Error::LimitExceeded(message.into())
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

fn tags(filters: &MemorySearchFilters) -> Vec<&str> {
    filters
        .tags
        .as_deref()
        .map(|tags| {
            tags.split(',')
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

pub fn memory_search_filter(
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
    for tag in tags(filters) {
        parts.push("m.tags LIKE ? ESCAPE '\\'".into());
        params.push(like(tag).into());
    }
    if let Some(who) = filters.who.as_deref().filter(|v| !v.is_empty()) {
        parts.push("m.who = ?".into());
        params.push(who.into());
    }
    if filters.pinned == Some(true) {
        parts.push("m.pinned = 1".into());
    }
    if let Some(min) = filters.importance_min {
        if !min.is_finite() {
            return Err(Error::Invalid("Invalid importance filter".into()));
        }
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
    let access = read_scope_sql(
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

pub fn admission_filter(scope: &ReadScope) -> Result<PartitionFilter> {
    let parent = read_scope_sql(
        "k",
        scope,
        &ScopeColumns {
            in_flight_jobs: Some("in_flight_jobs"),
            ..ScopeColumns::default()
        },
    )?;
    let child = read_scope_sql(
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

pub fn fts_tables(tx: &mut Tx<'_>, base: FtsBase, scope: &ReadScope) -> Result<Vec<String>> {
    if scope.uses_admission_shards() || base == FtsBase::SessionTranscriptTurnsFts {
        let scope = scope.with_reach(fts_admission_reach(base, scope.reach()));
        return admitted_fts_partitions(tx, base, &admission_filter(&scope)?);
    }
    physical_shard_tables(tx, fts_base_name(base), compartments(scope))
}

fn fts_terms() -> Result<&'static Regex> {
    static TERMS: OnceLock<std::result::Result<Regex, String>> = OnceLock::new();
    TERMS
        .get_or_init(|| Regex::new(r"[^\p{L}\p{N}_]+").map_err(|error| error.to_string()))
        .as_ref()
        .map_err(|error| Error::Invalid(error.clone()))
}

pub fn fts_match_query(text: &str) -> Result<Option<String>> {
    let lowered = text.to_lowercase();
    let terms: Vec<String> = fts_terms()?
        .split(&lowered)
        .map(str::trim)
        .filter(|term| !term.is_empty())
        .map(|term| format!("\"{}\"", term.replace('"', "\"\"")))
        .collect();
    Ok((!terms.is_empty()).then(|| terms.join(" ")))
}

pub fn keyword_rows(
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
    let child = read_scope_sql(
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
            "SELECT m.id, bm25({table}) AS raw_score FROM {table} CROSS JOIN memories m ON {table}.rowid=m.rowid WHERE {table} MATCH ?{ACTIVE_MEMORY}{} ORDER BY raw_score,m.id LIMIT +?",
            filter.sql
        ),
        _ => format!(
            "SELECT h.memory_id AS id,h.hint AS hint,bm25({table}) AS raw_score FROM {table} CROSS JOIN {hint_table} h ON {table}.rowid=h.rowid CROSS JOIN memories m ON m.id=h.memory_id WHERE {table} MATCH ? AND h.agent_id=m.agent_id{}{ACTIVE_MEMORY}{} ORDER BY raw_score,h.memory_id LIMIT +?",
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
            &format!("{prefix}{sql} ORDER BY raw_score,id,_fts_ordinal LIMIT +?"),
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
    let (Some(score), Some(id)) = (merged.column("raw_score"), merged.column("id")) else {
        return Ok(merged);
    };
    let mut keyed = Vec::with_capacity(merged.rows.len());
    for row in merged.rows {
        let value =
            number(row.get(score)).ok_or_else(|| Error::Invalid("invalid_keyword_score".into()))?;
        let key = row
            .get(id)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        keyed.push((value, key, row));
    }
    keyed.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    merged.rows = keyed
        .into_iter()
        .take(limit as usize)
        .map(|(_, _, row)| row)
        .collect();
    Ok(merged)
}

fn keyword_candidates(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    text: &str,
    limit: u32,
    filters: &MemorySearchFilters,
) -> Result<Vec<ScoredId>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    if limit > MAX_KEYWORD_LIMIT {
        return Err(limited("keyword_admission_limit"));
    }
    let Some(matched) = fts_match_query(text)? else {
        return Ok(Vec::new());
    };
    let rows = keyword_rows(tx, scope, FtsFamily::Memory, &matched, limit, filters)?;
    (0..rows.len())
        .map(|index| {
            let invalid = || Error::Invalid("invalid_keyword_candidate".into());
            let id = rows
                .value(index, "id")
                .and_then(Value::as_str)
                .ok_or_else(invalid)?;
            let raw = number(rows.value(index, "raw_score")).ok_or_else(invalid)?;
            Ok(ScoredId {
                id: id.to_owned(),
                score: 1.0 / (1.0 + raw.abs()),
            })
        })
        .collect()
}

fn parse_tags(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_str)
        .and_then(|raw| serde_json::from_str::<Vec<String>>(raw).ok())
        .unwrap_or_default()
}

fn authorized_rows(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    filters: &MemorySearchFilters,
    ids: &[&str],
    columns: &str,
    extra: &str,
) -> Result<HashMap<String, Vec<Value>>> {
    let filter = memory_search_filter(filters, scope)?;
    let mut found = HashMap::new();
    for batch in ids.chunks(AUTHORIZE_BATCH) {
        let mut args: Vec<Value> = batch.iter().map(|id| (*id).into()).collect();
        args.extend(filter.params.iter().cloned());
        let rows = query(
            tx,
            &format!(
                "SELECT {columns} FROM memories m WHERE m.id IN ({}){ACTIVE_MEMORY}{extra}{}",
                marks(batch.len()),
                filter.sql
            ),
            &args,
        )?;
        for index in 0..rows.len() {
            if let Some(id) = rows.value(index, "id").and_then(Value::as_str) {
                found.insert(id.to_owned(), rows.rows[index].clone());
            }
        }
    }
    Ok(found)
}

fn unique_ids<'a>(scored: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    let mut seen = std::collections::HashSet::new();
    scored.filter(|id| seen.insert(*id)).collect()
}

const HYDRATED: [&str; 5] = ["id", "content", "type", "tags", "confidence"];

fn hydrate(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    filters: &MemorySearchFilters,
    scored: &[(ScoredId, SearchSource)],
    limit: u32,
    round: bool,
) -> Result<Vec<SearchResult>> {
    let ids = unique_ids(scored.iter().map(|(row, _)| row.id.as_str()));
    let rows = authorized_rows(
        tx,
        scope,
        filters,
        &ids,
        "m.id AS id,m.content AS content,m.type AS type,m.tags AS tags,m.confidence AS confidence",
        "",
    )?;
    let mut results = Vec::new();
    for (row, source) in scored {
        if results.len() >= limit as usize {
            break;
        }
        let Some(values) = rows.get(&row.id) else {
            continue;
        };
        let cell = |name: &str| {
            HYDRATED
                .iter()
                .position(|c| *c == name)
                .and_then(|i| values.get(i))
        };
        let content = cell("content").and_then(Value::as_str).unwrap_or_default();
        results.push(SearchResult {
            id: row.id.clone(),
            content: redact_credentials(content)?,
            score: if round {
                (row.score * 100.0).round() / 100.0
            } else {
                row.score
            },
            r#type: cell("type")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            source: *source,
            tags: Some(parse_tags(cell("tags"))),
            confidence: number(cell("confidence")),
        });
    }
    Ok(results)
}

pub fn search_keyword(
    tx: &mut Tx<'_>,
    request: &SearchKeywordRequest,
) -> Result<SearchKeywordResponse> {
    let scope = resolve_settled_reader_in_tx(tx, &request.reader)?;
    let scored = keyword_candidates(tx, &scope, &request.query, request.limit, &request.filters)?
        .into_iter()
        .map(|row| (row, SearchSource::Keyword))
        .collect::<Vec<_>>();
    Ok(SearchKeywordResponse {
        results: hydrate(tx, &scope, &request.filters, &scored, request.limit, false)?,
        completeness: SearchCompleteness::Complete,
        lag: None,
    })
}

pub fn validate_embedding(embedding: &[f32]) -> Result<()> {
    if embedding.is_empty()
        || embedding.len() > MAX_VECTOR_DIMENSIONS
        || embedding.iter().any(|v| !v.is_finite())
    {
        return Err(Error::Invalid("Invalid query vector".into()));
    }
    Ok(())
}

fn declared_dimensions(tx: &mut Tx<'_>, projection: &str) -> Result<Option<usize>> {
    static DIMENSIONS: OnceLock<std::result::Result<Regex, String>> = OnceLock::new();
    let pattern = DIMENSIONS
        .get_or_init(|| Regex::new(r"(?i)float\[(\d+)\]").map_err(|error| error.to_string()))
        .as_ref()
        .map_err(|error| Error::Invalid(error.clone()))?;
    let rows = query(
        tx,
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name IN (?,?,?) ORDER BY name",
        &[
            projection.into(),
            format!("{projection}__admission_0").into(),
            format!("{projection}__admission_1").into(),
        ],
    )?;
    Ok((0..rows.len()).find_map(|index| {
        let sql = rows.value(index, "sql").and_then(Value::as_str)?;
        pattern.captures(sql)?.get(1)?.as_str().parse().ok()
    }))
}

fn embedding_predicate(scope: &ReadScope) -> Result<ScopePredicate> {
    read_scope_sql(
        "e",
        &own_or_all(scope),
        &ScopeColumns {
            visibility: Some(None),
            memory: Some(Some("source_id")),
            source: Some(Some("source_id")),
            session: Some(None),
            ..ScopeColumns::default()
        },
    )
}

struct EmbeddingSource {
    cte: String,
    table: String,
}

impl EmbeddingSource {
    fn new(store: &str, scope: &ReadScope) -> Self {
        if scope.projects().is_none() {
            return Self {
                cte: String::new(),
                table: store.to_owned(),
            };
        }
        Self {
            cte: format!(
                "scoped_store AS (SELECT s.rowid AS rowid,s.*,(SELECT owner.project FROM memories owner WHERE owner.id=s.source_id) AS project FROM {store} s)"
            ),
            table: "scoped_store".into(),
        }
    }

    fn with(&self) -> String {
        if self.cte.is_empty() {
            String::new()
        } else {
            format!("WITH {} ", self.cte)
        }
    }

    fn with_hits(&self) -> String {
        if self.cte.is_empty() {
            "WITH ".into()
        } else {
            format!("WITH {},", self.cte)
        }
    }
}

struct VectorFilter {
    sql: String,
    params: Vec<Value>,
}

fn vector_filter(
    scope: &ReadScope,
    request: &VectorQuery<'_>,
    embedding_scope: bool,
) -> Result<VectorFilter> {
    let memory = memory_search_filter(request.filters, scope)?;
    let mut sql = format!("{ACTIVE_MEMORY}{}", memory.sql);
    let mut params = memory.params;
    if request.current_only {
        sql.push_str(CURRENT_MEMORY);
    }
    if embedding_scope {
        let embedding = embedding_predicate(scope)?;
        sql.push_str(&embedding.sql);
        params.extend(embedding.params);
    }
    Ok(VectorFilter { sql, params })
}

fn vector_blob(vector: &[f32]) -> Value {
    Value::Blob(vector.iter().flat_map(|v| v.to_le_bytes()).collect())
}

fn standard(request: &VectorQuery<'_>) -> bool {
    let filters = request.filters;
    request.current_only
        && filters.scope.is_none()
        && filters.r#type.as_deref().is_none_or(str::is_empty)
        && tags(filters).is_empty()
        && filters.who.as_deref().is_none_or(str::is_empty)
        && filters.pinned != Some(true)
        && filters.importance_min.is_none()
        && filters.since.as_deref().is_none_or(str::is_empty)
        && filters.until.as_deref().is_none_or(str::is_empty)
        && filters.project.as_deref().is_none_or(str::is_empty)
}

fn score(distance: f64) -> f64 {
    (1.0 - distance).max(0.0)
}

fn distance_rows(rows: &Rows, id: &str) -> Result<Vec<(String, f64)>> {
    (0..rows.len())
        .map(|index| {
            let invalid = || limited("vector_shard_invalid_metadata");
            Ok((
                rows.value(index, id)
                    .and_then(Value::as_str)
                    .ok_or_else(invalid)?
                    .to_owned(),
                number(rows.value(index, "distance")).ok_or_else(invalid)?,
            ))
        })
        .collect()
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

struct AdmittedSearch<'a> {
    request: &'a VectorQuery<'a>,
    index: &'a ActiveIndex,
    partitions: &'a VectorPartitions,
    filter: VectorFilter,
    limit: i64,
}

fn admitted_vector_search(tx: &mut Tx<'_>, search: &AdmittedSearch<'_>) -> Result<Vec<ScoredId>> {
    let limit = search.limit;
    let partitions = search.partitions;
    let mut row_count = 0i64;
    for ids in &partitions.groups {
        let mut candidates = 0i64;
        for id in ids {
            let size = *partitions
                .sizes
                .get(id)
                .ok_or_else(|| limited("vector_shard_invalid_metadata"))?;
            row_count += size;
            candidates += size.min(limit);
        }
        if candidates > MAX_KNN_WINDOW {
            return Err(limited("vector_shard_candidate_limit"));
        }
    }
    if row_count > ADMITTED_SCAN_ROWS || limit > MAX_KNN_WINDOW {
        return Err(limited("vector_shard_scan_limit"));
    }
    let raw_tags = search.request.filters.tags.as_deref().unwrap_or_default();
    if raw_tags.len() > MAX_TAG_FILTER_BYTES || tags(search.request.filters).len() > MAX_TAG_FILTERS
    {
        return Err(limited("vector_shard_filter_limit"));
    }
    if partitions
        .sizes
        .values()
        .any(|size| *size > SINGLE_PASS_PARTITION_ROWS)
    {
        indexed_partitions(tx, search)
    } else {
        scanned_partitions(tx, search)
    }
}

fn indexed_partitions(tx: &mut Tx<'_>, search: &AdmittedSearch<'_>) -> Result<Vec<ScoredId>> {
    let (limit, partitions) = (search.limit, search.partitions);
    let store = search.index.store_table();
    let projection = search.index.projection_table();
    let table = &partitions.table;
    let standard = standard(search.request);
    let aggregate = if search.request.filters.exclude_aggregate_recall == Some(true) {
        " AND f.is_aggregate=0"
    } else {
        ""
    };
    let predicate = &search.filter.sql;
    let eligible = if standard {
        format!(
            "SELECT json_array(f.embedding_id,s.generation) native_id,f.memory_id source_id FROM vector_shard_recall_rows f CROSS JOIN vector_shard_members s ON s.partition_id=f.partition_id AND s.embedding_id=f.embedding_id WHERE f.partition_id=? AND s.projection=? AND f.is_current=1 AND f.memory_scope IS NULL{aggregate}"
        )
    } else {
        format!(
            "SELECT r.id native_id,e.source_id FROM vector_shard_members s CROSS JOIN {store} e ON e.id=s.embedding_id CROSS JOIN memories m ON m.id=e.source_id AND m.agent_id=e.agent_id CROSS JOIN {table}_rowids r ON r.id=json_array(s.embedding_id,s.generation) WHERE s.partition_id=? AND s.projection=? AND e.source_type='memory'{predicate}"
        )
    };
    let eligible_args: &[Value] = if standard { &[] } else { &search.filter.params };
    let blob = vector_blob(search.request.embedding);
    let mut scores: BTreeMap<String, f64> = BTreeMap::new();
    for partition in &partitions.ids {
        let statistics = query(
            tx,
            "SELECT row_count,recall_indexed_count,recall_eligible_count,recall_kind FROM vector_shard_keys WHERE id=?",
            &[(*partition).into()],
        )?;
        let size = partitions.sizes.get(partition).copied();
        if statistics
            .first("recall_indexed_count")
            .and_then(Value::as_i64)
            != size
        {
            return Err(limited("vector_shard_repair_pending"));
        }
        if statistics.first("recall_kind").and_then(Value::as_i64) == Some(0) {
            continue;
        }
        let mut args: Vec<Value> = vec![(*partition).into(), projection.into()];
        args.extend(eligible_args.iter().cloned());
        let headroom = query(
            tx,
            &format!("SELECT COUNT(*)-COUNT(DISTINCT source_id) n FROM ({eligible})"),
            &args,
        )?
        .first("n")
        .and_then(Value::as_i64)
        .filter(|headroom| headroom + limit <= MAX_KNN_WINDOW)
        .ok_or_else(|| limited("vector_shard_candidate_limit"))?;
        let counts = (
            statistics.first("row_count").and_then(Value::as_i64),
            statistics
                .first("recall_eligible_count")
                .and_then(Value::as_i64),
        );
        let padded = match counts {
            (Some(rows), Some(eligible_rows)) if standard => {
                rows.min(limit + headroom + rows - eligible_rows)
            }
            _ => MAX_KNN_WINDOW + 1,
        };
        let hits = if padded <= MAX_KNN_WINDOW {
            let mut args: Vec<Value> = vec![blob.clone(), padded.into(), (*partition).into()];
            args.extend(search.filter.params.iter().cloned());
            args.push(limit.into());
            query(
                tx,
                &format!(
                    "WITH hits AS MATERIALIZED(SELECT id,distance FROM {table} WHERE embedding MATCH ? AND k=? AND admission=?) SELECT e.source_id,MIN(h.distance) distance FROM hits h CROSS JOIN {store} e ON e.id=json_extract(h.id,'$[0]') CROSS JOIN memories m ON m.id=e.source_id AND m.agent_id=e.agent_id WHERE e.source_type='memory'{predicate} GROUP BY e.source_id ORDER BY distance,e.source_id LIMIT ?"
                ),
                &args,
            )?
        } else {
            let mut args: Vec<Value> = vec![(*partition).into(), projection.into()];
            args.extend(eligible_args.iter().cloned());
            args.extend([
                blob.clone(),
                (limit + headroom).into(),
                (*partition).into(),
                limit.into(),
            ]);
            query(
                tx,
                &format!(
                    "WITH eligible AS MATERIALIZED({eligible}),hits AS MATERIALIZED(SELECT id,distance FROM {table} WHERE embedding MATCH ? AND k=? AND admission=? AND id IN(SELECT native_id FROM eligible)) SELECT e.source_id,MIN(h.distance) distance FROM hits h CROSS JOIN {store} e ON e.id=json_extract(h.id,'$[0]') GROUP BY e.source_id ORDER BY distance,e.source_id LIMIT ?"
                ),
                &args,
            )?
        };
        for (id, distance) in distance_rows(&hits, "source_id")? {
            let entry = scores.entry(id).or_insert(0.0);
            *entry = entry.max(score(distance));
        }
    }
    Ok(rank(scores, usize::try_from(limit).unwrap_or(0)))
}

struct Chunk {
    vectors: Vec<u8>,
    rowids: Vec<u8>,
    validity: Vec<u8>,
    eligibility: Vec<u8>,
    identities: Vec<u8>,
}

struct Member {
    rowid: i64,
    offset: usize,
    identity: Option<u32>,
}

fn blob(value: Option<&Value>) -> Result<Vec<u8>> {
    match value {
        Some(Value::Blob(bytes)) => Ok(bytes.clone()),
        _ => Err(limited("vector_shard_invalid_payload")),
    }
}

fn scanned_partitions(tx: &mut Tx<'_>, search: &AdmittedSearch<'_>) -> Result<Vec<ScoredId>> {
    let partitions = search.partitions;
    let store = search.index.store_table();
    let projection = search.index.projection_table();
    let table = &partitions.table;
    let admitted = serde_json::to_string(&partitions.ids)
        .map_err(|error| Error::Invalid(error.to_string()))?;
    let aggregate = if search.request.filters.exclude_aggregate_recall == Some(true) {
        " AND f.is_aggregate=0"
    } else {
        ""
    };
    let rows = if standard(search.request) {
        query(
            tx,
            &format!(
                "WITH admitted AS MATERIALIZED(SELECT value id FROM json_each(?)) SELECT r.rowid native_rowid,r.chunk_id,r.chunk_offset,f.memory_id source_id,CASE WHEN f.is_current=1 AND f.memory_scope IS NULL{aggregate} THEN 1 ELSE 0 END eligible,c.vector singleton FROM admitted a CROSS JOIN vector_shard_members s ON s.partition_id=a.id AND s.projection=? CROSS JOIN {table}_rowids r ON r.id=json_array(s.embedding_id,s.generation) CROSS JOIN vector_shard_keys k ON k.id=s.partition_id CROSS JOIN vector_shard_recall_rows f ON f.partition_id=s.partition_id AND f.embedding_id=s.embedding_id LEFT JOIN vector_shard_singletons c ON k.row_count=1 AND c.partition_id=k.id"
            ),
            &[admitted.into(), projection.into()],
        )?
    } else {
        let mut args: Vec<Value> = vec![admitted.into(), projection.into()];
        args.extend(search.filter.params.iter().cloned());
        query(
            tx,
            &format!(
                "WITH admitted AS MATERIALIZED(SELECT value id FROM json_each(?)),members AS MATERIALIZED(SELECT r.rowid native_rowid,r.chunk_id,r.chunk_offset,s.partition_id,k.row_count,e.source_id,e.source_type,e.agent_id FROM admitted a CROSS JOIN vector_shard_members s ON s.partition_id=a.id AND s.projection=? CROSS JOIN {table}_rowids r ON r.id=json_array(s.embedding_id,s.generation) CROSS JOIN {store} e ON e.id=s.embedding_id CROSS JOIN vector_shard_keys k ON k.id=s.partition_id),memory_rows AS MATERIALIZED(SELECT * FROM members WHERE source_type='memory'),eligible AS MATERIALIZED(SELECT p.native_rowid FROM memory_rows p CROSS JOIN memories m ON m.id=p.source_id AND m.agent_id=p.agent_id WHERE 1{}) SELECT p.native_rowid,p.chunk_id,p.chunk_offset,p.source_id,CASE WHEN eligible.native_rowid IS NULL THEN 0 ELSE 1 END eligible,c.vector singleton FROM members p LEFT JOIN eligible ON eligible.native_rowid=p.native_rowid LEFT JOIN vector_shard_singletons c ON p.row_count=1 AND c.partition_id=p.partition_id",
                search.filter.sql
            ),
            &args,
        )?
    };
    let expected: i64 = partitions.sizes.values().sum();
    if i64::try_from(rows.len()).ok() != Some(expected) {
        return Err(limited("vector_shard_repair_pending"));
    }
    let invalid = || limited("vector_shard_invalid_metadata");
    let mut chunks: Vec<Chunk> = Vec::new();
    let mut bulk: BTreeMap<i64, Vec<Member>> = BTreeMap::new();
    let mut identities: HashMap<String, u32> = HashMap::new();
    let mut bytes = 0i64;
    for index in 0..rows.len() {
        let rowid = rows
            .value(index, "native_rowid")
            .and_then(Value::as_i64)
            .filter(|rowid| *rowid >= 1)
            .ok_or_else(invalid)?;
        let chunk_id = rows
            .value(index, "chunk_id")
            .and_then(Value::as_i64)
            .ok_or_else(invalid)?;
        let offset = rows
            .value(index, "chunk_offset")
            .and_then(Value::as_i64)
            .and_then(|offset| usize::try_from(offset).ok())
            .ok_or_else(invalid)?;
        let identity = match rows.value(index, "eligible").and_then(Value::as_i64) {
            Some(0) => None,
            Some(1) => {
                let source = rows
                    .value(index, "source_id")
                    .and_then(Value::as_str)
                    .ok_or_else(invalid)?;
                let next = u32::try_from(identities.len() + 1).map_err(|_| invalid())?;
                Some(*identities.entry(source.to_owned()).or_insert(next))
            }
            _ => return Err(invalid()),
        };
        match rows.value(index, "singleton") {
            Some(Value::Blob(vectors)) => {
                let Some(identity) = identity else {
                    continue;
                };
                bytes += i64::try_from(vectors.len()).map_err(|_| invalid())?;
                chunks.push(Chunk {
                    vectors: vectors.clone(),
                    rowids: rowid.to_le_bytes().to_vec(),
                    validity: vec![1],
                    eligibility: vec![1],
                    identities: identity.to_le_bytes().to_vec(),
                });
            }
            _ => bulk.entry(chunk_id).or_default().push(Member {
                rowid,
                offset,
                identity,
            }),
        }
    }
    let wanted: Vec<i64> = bulk
        .iter()
        .filter(|(_, members)| members.iter().any(|member| member.identity.is_some()))
        .map(|(id, _)| *id)
        .collect();
    let requested =
        serde_json::to_string(&wanted).map_err(|error| Error::Invalid(error.to_string()))?;
    let total = query(
        tx,
        &format!(
            "WITH wanted AS MATERIALIZED(SELECT value id FROM json_each(?)) SELECT COALESCE(SUM(length(v.vectors)),0) bytes FROM wanted a CROSS JOIN {table}_vector_chunks00 v ON v.rowid=a.id"
        ),
        &[requested.clone().into()],
    )?
    .first("bytes")
    .and_then(Value::as_i64)
    .ok_or_else(|| limited("vector_shard_scan_limit"))?;
    if total + bytes > ADMITTED_SCAN_BYTES {
        return Err(limited("vector_shard_scan_limit"));
    }
    let payloads = query(
        tx,
        &format!(
            "WITH wanted AS MATERIALIZED(SELECT value id FROM json_each(?)) SELECT c.chunk_id,c.validity,c.rowids,v.vectors FROM wanted a CROSS JOIN {table}_chunks c ON c.chunk_id=a.id CROSS JOIN {table}_vector_chunks00 v ON v.rowid=c.chunk_id ORDER BY c.chunk_id"
        ),
        &[requested.into()],
    )?;
    if payloads.len() != wanted.len() {
        return Err(limited("vector_shard_repair_pending"));
    }
    let pending = || limited("vector_shard_repair_pending");
    for index in 0..payloads.len() {
        let chunk_id = payloads
            .value(index, "chunk_id")
            .and_then(Value::as_i64)
            .ok_or_else(invalid)?;
        let members = bulk.get(&chunk_id).ok_or_else(invalid)?;
        let rowids = blob(payloads.value(index, "rowids"))?;
        let validity = blob(payloads.value(index, "validity"))?;
        let mut eligibility = vec![0u8; validity.len()];
        let mut identity_bytes = vec![0u8; rowids.len() / 2];
        for member in members {
            let start = member.offset * 8;
            let stored = rowids
                .get(start..start + 8)
                .and_then(|bytes| <[u8; 8]>::try_from(bytes).ok())
                .map(i64::from_le_bytes)
                .ok_or_else(pending)?;
            let mask = 1u8 << (member.offset & 7);
            if validity
                .get(member.offset >> 3)
                .is_none_or(|bits| bits & mask == 0)
                || stored != member.rowid
            {
                return Err(pending());
            }
            if let Some(identity) = member.identity {
                eligibility[member.offset >> 3] |= mask;
                identity_bytes[member.offset * 4..member.offset * 4 + 4]
                    .copy_from_slice(&identity.to_le_bytes());
            }
        }
        chunks.push(Chunk {
            vectors: blob(payloads.value(index, "vectors"))?,
            rowids,
            validity,
            eligibility,
            identities: identity_bytes,
        });
    }
    let hits = scan_admitted(search.request.embedding, &chunks, search.limit)?;
    let encoded = serde_json::to_string(
        &hits
            .iter()
            .map(|(rowid, distance)| serde_json::json!({"rowid": rowid, "distance": distance}))
            .collect::<Vec<_>>(),
    )
    .map_err(|error| Error::Invalid(error.to_string()))?;
    let found = query(
        tx,
        &format!(
            "SELECT e.source_id,json_extract(k.value,'$.distance') distance FROM json_each(?) k CROSS JOIN {table}_rowids r ON r.rowid=json_extract(k.value,'$.rowid') CROSS JOIN {store} e ON e.id=json_extract(r.id,'$[0]') WHERE e.source_type='memory' ORDER BY k.key"
        ),
        &[encoded.into()],
    )?;
    Ok(distance_rows(&found, "source_id")?
        .into_iter()
        .map(|(id, distance)| ScoredId {
            id,
            score: score(distance),
        })
        .collect())
}

#[derive(PartialEq)]
struct Candidate {
    rowid: i64,
    identity: u32,
    distance: f32,
}

impl Eq for Candidate {}

impl PartialOrd for Candidate {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Candidate {
    fn cmp(&self, other: &Self) -> Ordering {
        self.distance
            .total_cmp(&other.distance)
            .then(self.rowid.cmp(&other.rowid))
    }
}

fn float(bytes: &[u8], index: usize) -> f32 {
    let start = index * 4;
    f32::from_le_bytes([
        bytes[start],
        bytes[start + 1],
        bytes[start + 2],
        bytes[start + 3],
    ])
}

fn scan_admitted(query: &[f32], chunks: &[Chunk], limit: i64) -> Result<Vec<(i64, f64)>> {
    let dimensions = query.len();
    let limit = usize::try_from(limit).map_err(|_| limited("vector_shard_scan_limit"))?;
    if dimensions == 0
        || dimensions > MAX_VECTOR_DIMENSIONS
        || limit == 0
        || limit > MAX_KNN_WINDOW as usize
        || chunks.len() > ADMITTED_SCAN_CHUNKS
    {
        return Err(limited("vector_shard_scan_limit"));
    }
    let mut total_rows = 0usize;
    for chunk in chunks {
        let rows = chunk.rowids.len() / 8;
        total_rows = total_rows.saturating_add(rows);
        if chunk.rowids.len() % 8 != 0
            || chunk.vectors.len() != rows * dimensions * 4
            || chunk.validity.len() != rows.div_ceil(8)
            || chunk.eligibility.len() != rows.div_ceil(8)
            || chunk.identities.len() != rows * 4
        {
            return Err(limited("vector_shard_invalid_payload"));
        }
    }
    if total_rows > ADMITTED_SCAN_ROWS as usize {
        return Err(limited("vector_shard_scan_limit"));
    }
    let magnitude: f32 = query.iter().map(|v| v * v).sum();
    let mut heap: BinaryHeap<Candidate> = BinaryHeap::with_capacity(limit);
    for chunk in chunks {
        for row in 0..chunk.rowids.len() / 8 {
            let mask = 1u8 << (row & 7);
            if chunk.validity[row >> 3] & mask == 0 || chunk.eligibility[row >> 3] & mask == 0 {
                continue;
            }
            let mut dot = 0f32;
            let mut length = 0f32;
            for (dimension, q) in query.iter().enumerate() {
                let value = float(&chunk.vectors, row * dimensions + dimension);
                dot += q * value;
                length += value * value;
            }
            let denominator = f64::from(magnitude).sqrt() * f64::from(length).sqrt();
            let distance = (1f64 - f64::from(dot) / denominator) as f32;
            if !distance.is_finite() {
                continue;
            }
            let rowid = i64::from_le_bytes(
                <[u8; 8]>::try_from(&chunk.rowids[row * 8..row * 8 + 8])
                    .map_err(|_| limited("vector_shard_invalid_payload"))?,
            );
            let identity = u32::from_le_bytes(
                <[u8; 4]>::try_from(&chunk.identities[row * 4..row * 4 + 4])
                    .map_err(|_| limited("vector_shard_invalid_payload"))?,
            );
            let candidate = Candidate {
                rowid,
                identity,
                distance,
            };
            if let Some(existing) = heap.iter().find(|hit| hit.identity == identity) {
                if candidate >= *existing {
                    continue;
                }
                heap.retain(|hit| hit.identity != identity);
            }
            if heap.len() < limit {
                heap.push(candidate);
            } else if heap.peek().is_some_and(|worst| candidate < *worst) {
                heap.pop();
                heap.push(candidate);
            }
        }
    }
    Ok(heap
        .into_sorted_vec()
        .into_iter()
        .map(|hit| (hit.rowid, f64::from(hit.distance)))
        .collect())
}

fn physical_vector_search(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    request: &VectorQuery<'_>,
    index: &ActiveIndex,
) -> Result<Vec<ScoredId>> {
    let limit = i64::from(request.limit);
    let filter = vector_filter(scope, request, true)?;
    let shards = physical_shard_tables(tx, index.projection_table(), compartments(scope))?;
    if shards.is_empty() {
        return Err(Error::Invalid("Vector projection unavailable".into()));
    }
    let source = EmbeddingSource::new(index.store_table(), scope);
    let (with, with_hits, store) = (source.with(), source.with_hits(), &source.table);
    let blob = vector_blob(request.embedding);
    let mut projection_rows = 0i64;
    let mut results: Vec<ScoredId> = Vec::new();
    for table in &shards {
        let size = query(
            tx,
            &format!("SELECT COUNT(*) AS count FROM {table}_rowids"),
            &[],
        )?
        .first("count")
        .and_then(Value::as_i64)
        .ok_or_else(|| Error::Invalid("Vector shard size unavailable".into()))?;
        projection_rows += size;
        if limit > MAX_KNN_WINDOW {
            return Err(Error::Invalid(
                "Requested vector window exceeds KNN admission".into(),
            ));
        }
        let mut requested = size.min(limit * 4).min(MAX_KNN_WINDOW);
        while requested > 0 {
            let mut args: Vec<Value> = vec![blob.clone(), requested.into()];
            args.extend(filter.params.iter().cloned());
            args.push(limit.into());
            let mut rows = query(
                tx,
                &format!(
                    "{with_hits}hits AS MATERIALIZED(SELECT id,distance FROM {table} WHERE embedding MATCH ? AND k=?) SELECT e.source_id,hits.distance FROM hits CROSS JOIN {store} e ON e.id=hits.id CROSS JOIN memories m ON m.id=e.source_id WHERE 1{} ORDER BY hits.distance,m.id LIMIT ?",
                    filter.sql
                ),
                &args,
            )?;
            let found = i64::try_from(rows.len()).unwrap_or(i64::MAX);
            let selective =
                found < limit && requested < size && requested >= MAX_KNN_WINDOW.min(limit * 8);
            if selective {
                args[1] = limit.into();
                rows = query(
                    tx,
                    &format!(
                        "{with}SELECT e.source_id,v.distance FROM {table} v JOIN {store} e ON e.id=v.id WHERE v.embedding MATCH ? AND k=? AND v.id IN (SELECT eligible.id FROM {table}_rowids eligible JOIN {store} e ON e.id=eligible.id JOIN memories m ON m.id=e.source_id WHERE 1{}) ORDER BY v.distance,e.source_id LIMIT ?",
                        filter.sql
                    ),
                    &args,
                )?;
            }
            if selective || found >= limit || requested >= size {
                for index in 0..rows.len() {
                    if let (Some(Value::Text(id)), Some(distance)) = (
                        rows.value(index, "source_id"),
                        number(rows.value(index, "distance")),
                    ) {
                        results.push(ScoredId {
                            id: id.clone(),
                            score: score(distance),
                        });
                    }
                }
                break;
            }
            requested = size.min(requested * 2).min(MAX_KNN_WINDOW);
        }
    }
    if projection_rows == 0 {
        return Err(Error::Invalid("Vector projection is empty".into()));
    }
    results.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.id.cmp(&b.id)));
    results.truncate(request.limit as usize);
    Ok(results)
}

fn cosine(query: &[f32], vector: &[u8]) -> f64 {
    let mut dot = 0f64;
    let mut left = 0f64;
    let mut right = 0f64;
    for (index, q) in query.iter().enumerate() {
        let value = f64::from(float(vector, index));
        if !value.is_finite() {
            return 0.0;
        }
        dot += value * f64::from(*q);
        left += value * value;
        right += f64::from(*q) * f64::from(*q);
    }
    let denominator = left.sqrt() * right.sqrt();
    if denominator.is_finite() && denominator > 0.0 {
        (dot / denominator).clamp(-1.0, 1.0)
    } else {
        0.0
    }
}

fn cosine_fallback(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    request: &VectorQuery<'_>,
    index: &ActiveIndex,
) -> Result<SearchVectorResponse> {
    let max_scan = request.max_scan_rows.clamp(1, MAX_COSINE_SCAN_ROWS);
    let filter = vector_filter(scope, request, true)?;
    let source = EmbeddingSource::new(index.store_table(), scope);
    let mut args: Vec<Value> = vec![
        i64::try_from(request.embedding.len())
            .unwrap_or(i64::MAX)
            .into(),
    ];
    args.extend(filter.params);
    args.push(i64::from(max_scan + 1).into());
    let rows = query(
        tx,
        &format!(
            "{}SELECT e.source_id,e.vector FROM {} e JOIN memories m ON e.source_id=m.id WHERE e.vector IS NOT NULL AND e.dimensions = ?{} ORDER BY e.rowid DESC LIMIT ?",
            source.with(),
            source.table,
            filter.sql
        ),
        &args,
    )?;
    let truncated = rows.len() > max_scan as usize;
    let expected = request.embedding.len() * 4;
    let mut results: Vec<ScoredId> = (0..rows.len().min(max_scan as usize))
        .filter_map(|index| {
            let (Some(Value::Text(id)), Some(Value::Blob(vector))) =
                (rows.value(index, "source_id"), rows.value(index, "vector"))
            else {
                return None;
            };
            if vector.len() != expected {
                return None;
            }
            let score = cosine(request.embedding, vector).clamp(0.0, 1.0);
            (score > 0.0).then(|| ScoredId {
                id: id.clone(),
                score,
            })
        })
        .collect();
    results.sort_by(|a, b| b.score.total_cmp(&a.score));
    results.truncate(request.limit as usize);
    Ok(SearchVectorResponse {
        results,
        completeness: if truncated {
            SearchCompleteness::RecentWindow
        } else {
            SearchCompleteness::Complete
        },
        searched_window: truncated.then_some(max_scan),
        degraded: None,
        lag: None,
    })
}

fn unavailable(degraded: bool) -> SearchVectorResponse {
    SearchVectorResponse {
        results: Vec::new(),
        completeness: SearchCompleteness::Unavailable,
        searched_window: None,
        degraded: degraded.then(|| vec![SearchDegradation::VectorFanoutCap]),
        lag: None,
    }
}

fn complete(results: Vec<ScoredId>) -> SearchVectorResponse {
    SearchVectorResponse {
        results,
        completeness: SearchCompleteness::Complete,
        searched_window: None,
        degraded: None,
        lag: None,
    }
}

fn indexed_vector_search(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    request: &VectorQuery<'_>,
    index: &ActiveIndex,
) -> Result<Vec<ScoredId>> {
    let partitions = match admitted_vector_partitions(
        tx,
        &index.projection,
        Some(&index.store),
        &admission_filter(scope)?,
    )? {
        Some(partitions) => partitions,
        None => {
            return physical_vector_search(tx, scope, request, index).map_err(
                |error| match error {
                    Error::LimitExceeded(message) => Error::Invalid(message),
                    other => other,
                },
            );
        }
    };
    let search = AdmittedSearch {
        request,
        index,
        partitions: &partitions,
        filter: vector_filter(scope, request, false)?,
        limit: i64::from(request.limit),
    };
    admitted_vector_search(tx, &search).map_err(|error| match error {
        error @ Error::LimitExceeded(_) => error,
        error if fatal(&error) => error,
        _ => limited("vector_shard_native_failed"),
    })
}

fn authorize(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    request: &VectorQuery<'_>,
    results: Vec<ScoredId>,
) -> Result<Vec<ScoredId>> {
    let ids = unique_ids(results.iter().map(|row| row.id.as_str()));
    let current = if request.current_only {
        CURRENT_MEMORY
    } else {
        ""
    };
    let allowed = authorized_rows(tx, scope, request.filters, &ids, "m.id AS id", current)?;
    let mut seen = std::collections::HashSet::new();
    Ok(results
        .into_iter()
        .filter(|row| {
            row.score.is_finite()
                && row.score > 0.0
                && allowed.contains_key(&row.id)
                && seen.insert(row.id.clone())
        })
        .collect())
}

pub fn vector_search_in_tx(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    request: &VectorQuery<'_>,
) -> Result<SearchVectorResponse> {
    validate_embedding(request.embedding)?;
    if request.limit == 0 {
        return Ok(complete(Vec::new()));
    }
    let index = match active_index_in_tx(tx) {
        Ok(index) => index,
        Err(error) if fatal(&error) => return Err(error),
        Err(_) => return Ok(unavailable(false)),
    };
    if let Some(declared) = declared_dimensions(tx, index.projection_table())?
        && declared != request.embedding.len()
    {
        return Err(Error::Invalid("Query vector dimension mismatch".into()));
    }
    let mut response = match indexed_vector_search(tx, scope, request, &index) {
        Ok(results) => complete(results),
        Err(error) if fatal(&error) => return Err(error),
        Err(Error::LimitExceeded(message)) => return Ok(unavailable(message == FANOUT_LIMIT)),
        Err(_) => match cosine_fallback(tx, scope, request, &index) {
            Ok(response) => response,
            Err(error) if fatal(&error) => return Err(error),
            Err(_) => return Ok(unavailable(false)),
        },
    };
    response.results = authorize(tx, scope, request, response.results)?;
    Ok(response)
}

pub fn search_vector(
    tx: &mut Tx<'_>,
    request: &SearchVectorRequest,
) -> Result<SearchVectorResponse> {
    let scope = resolve_settled_reader_in_tx(tx, &request.reader)?;
    vector_search_in_tx(
        tx,
        &scope,
        &VectorQuery {
            embedding: &request.query_embedding,
            filters: &request.filters,
            current_only: request.current_only,
            limit: request.limit,
            max_scan_rows: request.max_scan_rows,
        },
    )
}

pub fn merge_hybrid_scores(
    vector: &[ScoredId],
    keyword: &[ScoredId],
    alpha: f64,
    min_score: f64,
) -> Vec<(ScoredId, SearchSource)> {
    let vector_scores: HashMap<&str, f64> = vector
        .iter()
        .map(|row| (row.id.as_str(), row.score))
        .collect();
    let keyword_scores: HashMap<&str, f64> = keyword
        .iter()
        .map(|row| (row.id.as_str(), row.score))
        .collect();
    let ids = vector.iter().map(|row| row.id.as_str()).chain(
        keyword
            .iter()
            .map(|row| row.id.as_str())
            .filter(|id| !vector_scores.contains_key(id)),
    );
    let mut merged: Vec<(ScoredId, SearchSource)> = ids
        .filter_map(|id| {
            let v = vector_scores.get(id).copied().unwrap_or(0.0);
            let k = keyword_scores.get(id).copied().unwrap_or(0.0);
            let (score, source) = if v > 0.0 && k > 0.0 {
                (alpha * v + (1.0 - alpha) * k, SearchSource::Hybrid)
            } else if v > 0.0 {
                (v, SearchSource::Vector)
            } else {
                (k, SearchSource::Keyword)
            };
            (score >= min_score).then(|| {
                (
                    ScoredId {
                        id: id.to_owned(),
                        score,
                    },
                    source,
                )
            })
        })
        .collect();
    merged.sort_by(|a, b| b.0.score.partial_cmp(&a.0.score).unwrap_or(Ordering::Equal));
    merged
}

pub fn search_hybrid(
    tx: &mut Tx<'_>,
    request: &SearchHybridRequest,
) -> Result<SearchHybridResponse> {
    if !request.alpha.is_finite() || !request.min_score.is_finite() {
        return Err(Error::Invalid("Invalid hybrid weights".into()));
    }
    let scope = resolve_settled_reader_in_tx(tx, &request.reader)?;
    let vector = match &request.query_embedding {
        Some(embedding) => vector_search_in_tx(
            tx,
            &scope,
            &VectorQuery {
                embedding,
                filters: &request.filters,
                current_only: false,
                limit: request.top_k,
                max_scan_rows: MAX_COSINE_SCAN_ROWS,
            },
        )?,
        None => complete(Vec::new()),
    };
    let keyword = keyword_candidates(tx, &scope, &request.query, request.top_k, &request.filters)?;
    let merged = merge_hybrid_scores(&vector.results, &keyword, request.alpha, request.min_score);
    Ok(SearchHybridResponse {
        results: hydrate(tx, &scope, &request.filters, &merged, request.limit, true)?,
        completeness: vector.completeness,
        searched_window: vector.searched_window,
        degraded: vector.degraded,
        lag: None,
    })
}
