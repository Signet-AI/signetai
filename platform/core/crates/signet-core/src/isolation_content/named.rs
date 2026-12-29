use super::{
    Reader, count, decode, decode_one, limited, marks, object, predicate, query, texts, transcript,
};
use crate::executor::Tx;
use crate::isolation_contract::{
    ContentRead, ContentReadResponse, CountResponse, ImportFileRow, ImportJobRow, ImportRecordRow,
    PathRange, ProjectionSummaryRow, RequestedReach, SourceArtifactHealth, SourceChunkRange,
    TranscriptExportCursor,
};
use crate::isolation_scope::Compartments;
use crate::read_scope::ScopeColumns;
use crate::{Error, Result, Rows, Value};

const COUNT_COLUMNS: [&str; 5] = ["total", "imported", "duplicate", "rejected", "pending"];
const HIDDEN_IMPORT_COLUMNS: [&str; 14] = [
    "total",
    "imported",
    "duplicate",
    "rejected",
    "pending",
    "record_count",
    "size_bytes",
    "upload_size",
    "upload_offset",
    "updated_at",
    "error",
    "lease_token",
    "content_hash",
    "upload_digest",
];
const IMPORT_TABLES: [&str; 3] = [
    "source_import_records",
    "source_import_files",
    "source_import_jobs",
];
const HEALTH_PAGE: u32 = 500;
const PREVIEW_SCAN_CHARS: usize = 4096;
const EXPORT_CONTENT_BYTES: u64 = 1024 * 1024;

pub(crate) struct Views {
    pub sql: String,
    pub params: Vec<Value>,
}

fn columns(tx: &mut Tx<'_>, table: &str) -> Result<Vec<String>> {
    let rows = tx.table_columns(table)?;
    Ok((0..rows.len())
        .filter(|i| {
            rows.value(*i, "hidden")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                == 0
        })
        .filter_map(|i| {
            rows.value(i, "name")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .collect())
}

fn audience_gate(source: bool, session: bool) -> String {
    format!(
        " AND NOT EXISTS(SELECT 1 FROM classification_assignments ca WHERE ca.agent_id=_content.agent_id AND (ca.target_kind='agent'{}{}) AND NOT EXISTS(SELECT 1 FROM classification_audience audience WHERE audience.classification_id=ca.classification_id AND ((audience.principal_kind='user' AND audience.principal_id=?) OR (audience.principal_kind='group' AND audience.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?)))))",
        if source {
            " OR (ca.target_kind='source' AND ca.target_id=_content.source_id)"
        } else {
            ""
        },
        if session {
            " OR (ca.target_kind='session' AND (ca.target_id=_content.canonical_key OR 'session:'||ca.target_id=_content.canonical_key OR ca.target_id='session:'||_content.canonical_key))"
        } else {
            ""
        }
    )
}

fn import_view(
    reader: &Reader,
    table: &str,
    columns: &[String],
    params: &mut Vec<Value>,
) -> Result<String> {
    let scope = &reader.scope;
    let has = |name: &str| columns.iter().any(|c| c == name);
    let projected_out = scope.projects().is_some();
    let access = if projected_out {
        None
    } else {
        Some(predicate(
            "_content",
            scope,
            &ScopeColumns {
                visibility: Some(None),
                memory: Some(None),
                session: Some(has("canonical_key").then_some("canonical_key")),
                source: Some(has("source_id").then_some("source_id")),
                ..ScopeColumns::default()
            },
        )?)
    };
    let filter = |access: &Option<crate::read_scope::ScopePredicate>| match access {
        Some(access) => access.sql.clone(),
        None => " AND 0".into(),
    };
    let raw = format!("(SELECT raw.*,NULL AS compartment_id FROM main.{table} raw) _content");
    if *scope.compartments() == Compartments::All {
        let sql = format!(
            "{table} AS (SELECT {} FROM {raw} WHERE 1=1{})",
            columns
                .iter()
                .map(|c| format!("_content.{c}"))
                .collect::<Vec<_>>()
                .join(","),
            filter(&access)
        );
        params.extend(access.map(|a| a.params).unwrap_or_default());
        return Ok(sql);
    }
    let owner = reader.audience().flatten().map(str::to_owned);
    let mut projected: Vec<String> = columns
        .iter()
        .filter(|c| !HIDDEN_IMPORT_COLUMNS.contains(&c.as_str()))
        .map(|c| format!("_content.{c}"))
        .collect();
    let counts = |status: Option<&str>| {
        format!(
            "(SELECT COUNT(*) FROM source_import_records readable WHERE readable.{}=_content.id{})",
            if table == "source_import_files" {
                "file_id"
            } else {
                "job_id"
            },
            status
                .map(|s| format!(" AND readable.status='{s}'"))
                .unwrap_or_default()
        )
    };
    let uploader = "EXISTS(SELECT 1 FROM main.source_import_jobs upload_owner WHERE upload_owner.id=_content.job_id AND upload_owner.agent_id=_content.agent_id AND upload_owner.author_user_id=?)";
    if table == "source_import_jobs" {
        for status in COUNT_COLUMNS {
            projected.push(format!(
                "{} AS {status}",
                counts((status != "total").then_some(status))
            ));
        }
    }
    if table == "source_import_files" {
        projected.push(format!("{} AS record_count", counts(None)));
        for size in ["size_bytes", "upload_size", "upload_offset"] {
            let readable = "(SELECT COALESCE(SUM(readable.byte_length),0) FROM source_import_records readable WHERE readable.file_id=_content.id)";
            match &owner {
                Some(user) => {
                    projected.push(format!(
                        "CASE WHEN {uploader} THEN _content.{size} ELSE {readable} END AS {size}"
                    ));
                    params.push(user.as_str().into());
                }
                None => projected.push(format!("{readable} AS {size}")),
            }
        }
    }
    if has("updated_at") {
        projected.push("_content.created_at AS updated_at".into());
    }
    for column in ["error", "lease_token", "content_hash", "upload_digest"] {
        if !has(column) {
            continue;
        }
        match (
            &owner,
            table == "source_import_files" && column == "upload_digest",
        ) {
            (Some(user), true) => {
                projected.push(format!(
                    "CASE WHEN {uploader} THEN _content.upload_digest ELSE NULL END AS upload_digest"
                ));
                params.push(user.as_str().into());
            }
            _ => projected.push(format!("NULL AS {column}")),
        }
    }
    let sql = filter(&access);
    params.extend(access.map(|a| a.params).unwrap_or_default());
    let gate = match reader.audience() {
        None => String::new(),
        Some(user) => {
            params.extend([user.into(), user.into()]);
            audience_gate(has("source_id"), has("canonical_key"))
        }
    };
    Ok(format!(
        "{table} AS (SELECT {} FROM {raw} WHERE 1=1{sql}{gate}{})",
        projected.join(","),
        files_exist(table)
    ))
}

fn files_exist(table: &str) -> &'static str {
    if table == "source_import_jobs" {
        " AND EXISTS(SELECT 1 FROM source_import_files readable WHERE readable.job_id=_content.id)"
    } else {
        ""
    }
}

pub(crate) fn scoped_views(tx: &mut Tx<'_>, reader: &Reader, tables: &[&str]) -> Result<Views> {
    let scope = &reader.scope;
    let mut params = Vec::new();
    let mut views = Vec::new();
    for table in tables {
        let table = *table;
        let columns = columns(tx, table)?;
        let has = |name: &str| columns.iter().any(|c| c == name);
        if table == "memory_thread_heads" {
            let access = predicate(
                "_content",
                scope,
                &ScopeColumns {
                    visibility: Some(None),
                    memory: Some(None),
                    session: Some(Some("session_key")),
                    source: Some(None),
                    ..ScopeColumns::default()
                },
            )?;
            views.push(format!(
                "memory_thread_heads AS (SELECT _content.* FROM (SELECT head.*,parent.compartment_id FROM main.memory_thread_heads head LEFT JOIN main.session_summaries parent ON parent.id=head.node_id AND parent.agent_id=head.agent_id{}) _content WHERE 1=1{})",
                if scope.organization_mode() {
                    " WHERE parent.id IS NOT NULL"
                } else {
                    ""
                },
                access.sql
            ));
            params.extend(access.params);
            continue;
        }
        if !has("compartment_id") {
            views.push(import_view(reader, table, &columns, &mut params)?);
            continue;
        }
        let projected = scope.projects().is_some() && !has("project");
        if table == "entity_aspects" {
            let all = columns
                .iter()
                .map(|c| format!("_content.{c}"))
                .collect::<Vec<_>>()
                .join(",");
            if scope.projects().is_some() {
                views.push(format!("entity_aspects AS (SELECT {all} FROM main.entity_aspects _content JOIN main.entities parent ON parent.id=_content.entity_id AND parent.agent_id=_content.agent_id WHERE 0)"));
                continue;
            }
            let parent = predicate(
                "parent",
                scope,
                &ScopeColumns {
                    visibility: Some(None),
                    memory: Some(None),
                    session: Some(None),
                    source: Some(Some("source_id")),
                    ..ScopeColumns::default()
                },
            )?;
            views.push(format!("entity_aspects AS (SELECT {all} FROM main.entity_aspects _content JOIN main.entities parent ON parent.id=_content.entity_id AND parent.agent_id=_content.agent_id WHERE 1=1{})", parent.sql));
            params.extend(parent.params);
            continue;
        }
        if projected {
            views.push(format!(
                "{table} AS (SELECT _content.*, _content.rowid AS rowid FROM main.{table} _content WHERE 0)"
            ));
            continue;
        }
        let access = predicate(
            "_content",
            scope,
            &ScopeColumns {
                visibility: Some(has("visibility").then_some("visibility")),
                memory: Some((table == "memories").then_some("id")),
                session: Some(if has("session_key") {
                    Some("session_key")
                } else if table == "memories" {
                    Some("source_id")
                } else {
                    None
                }),
                source: Some(has("source_id").then_some("source_id")),
                ..ScopeColumns::default()
            },
        )?;
        views.push(format!(
            "{table} AS (SELECT _content.*, _content.rowid AS rowid FROM main.{table} _content WHERE 1=1{})",
            access.sql
        ));
        params.extend(access.params);
    }
    Ok(Views {
        sql: if views.is_empty() {
            String::new()
        } else {
            format!("WITH {} ", views.join(","))
        },
        params,
    })
}

pub(crate) fn scoped(
    tx: &mut Tx<'_>,
    reader: &Reader,
    tables: &[&str],
    sql: &str,
    args: &[Value],
) -> Result<Rows> {
    let views = scoped_views(tx, reader, tables)?;
    let mut params = views.params;
    params.extend(args.iter().cloned());
    query(tx, &format!("{}{sql}", views.sql), &params)
}

fn source_paths(paths: Option<&PathRange>) -> (&'static str, Vec<Value>) {
    match paths {
        Some(range) => (
            "(source_id = ? OR (harness = 'obsidian' AND source_id IS NULL AND source_path >= ? AND source_path < ?))",
            vec![range.start.as_str().into(), range.end.as_str().into()],
        ),
        None => ("source_id = ?", Vec::new()),
    }
}

fn path_args(agent: &str, source: &str, extra: Vec<Value>) -> Vec<Value> {
    let mut args: Vec<Value> = vec![agent.into(), source.into()];
    args.extend(extra);
    args
}

fn chunk_args(agent: &str, chunks: &SourceChunkRange) -> Result<(String, Vec<Value>)> {
    if chunks.source_types.is_empty() || chunks.source_types.len() > 8 {
        return Err(Error::Invalid("Invalid source chunk types".into()));
    }
    let mut args: Vec<Value> = vec![agent.into()];
    args.extend(texts(&chunks.source_types));
    args.extend([chunks.start.as_str().into(), chunks.end.as_str().into()]);
    Ok((
        format!(
            "? IS NOT NULL AND source_type IN ({}) AND source_id >= ? AND source_id < ?",
            marks(chunks.source_types.len())
        ),
        args,
    ))
}

fn counted(rows: &Rows) -> CountResponse {
    CountResponse {
        count: count(rows, "count"),
    }
}

fn import_agent(reader: &Reader, agent: Option<&str>) -> Result<(&'static str, Vec<Value>)> {
    if matches!(reader.scope.reach(), RequestedReach::All) {
        return Ok(("1=1", Vec::new()));
    }
    let agent = agent
        .filter(|a| !a.is_empty())
        .or(reader.reach_agent())
        .ok_or(Error::Isolation(
            crate::isolation_contract::IsolationErrorCode::AgentRequired,
        ))?;
    Ok(("agent_id = ?", vec![agent.into()]))
}

fn jobs(rows: &Rows) -> Result<Vec<ImportJobRow>> {
    (0..rows.len())
        .map(|index| {
            let mut fields = object(rows, index, &[]);
            let counts: serde_json::Map<String, serde_json::Value> = COUNT_COLUMNS
                .iter()
                .map(|c| {
                    (
                        (*c).to_owned(),
                        fields.remove(*c).unwrap_or(serde_json::Value::from(0)),
                    )
                })
                .collect();
            fields.insert("counts".into(), serde_json::Value::Object(counts));
            serde_json::from_value(serde_json::Value::Object(fields))
                .map_err(|error| Error::Invalid(format!("invalid import job row: {error}")))
        })
        .collect()
}

const JOB_COLUMNS: &str = "id,kind,agent_id,schema_id,adapter_version,state,control_request,generation,total,imported,duplicate,rejected,pending,error,created_at,updated_at,started_at,completed_at,reconciled_at";

pub fn read(tx: &mut Tx<'_>, reader: &Reader, read: &ContentRead) -> Result<ContentReadResponse> {
    use ContentRead as R;
    use ContentReadResponse as O;
    Ok(match read {
        R::SourcesStatsArtifacts {
            agent_id,
            source_id,
            obsidian_paths,
        } => {
            let (paths, extra) = source_paths(obsidian_paths.as_ref());
            O::SourcesStatsArtifacts(counted(&scoped(
                tx,
                reader,
                &["memory_artifacts"],
                &format!(
                    "SELECT COUNT(*) AS count FROM memory_artifacts WHERE ? IS NOT NULL AND {paths} AND COALESCE(is_deleted, 0) = 0"
                ),
                &path_args(agent_id, source_id, extra),
            )?))
        }
        R::SourcesStatsChunks { agent_id, chunks } => {
            let (clause, args) = chunk_args(agent_id, chunks)?;
            O::SourcesStatsChunks(counted(&scoped(
                tx,
                reader,
                &["embeddings"],
                &format!("SELECT COUNT(*) AS count FROM embeddings WHERE {clause}"),
                &args,
            )?))
        }
        R::SourcesHealthOrphanChunks {
            agent_id,
            chunks,
            after_rowid,
            limit,
        } => {
            let (clause, mut args) = chunk_args(agent_id, chunks)?;
            args.extend([
                (*after_rowid).into(),
                i64::from((*limit).clamp(1, HEALTH_PAGE)).into(),
            ]);
            O::SourcesHealthOrphanChunks(decode(
                &scoped(
                    tx,
                    reader,
                    &["embeddings"],
                    &format!(
                        "SELECT rowid, source_id, CASE WHEN instr(tail, char(10)) > 0 THEN substr(tail, 1, instr(tail, char(10)) - 1) ELSE tail END AS chunk_text FROM (SELECT rowid, source_id, CASE WHEN header_at > 0 THEN substr(framed, header_at + 1, 1024) END AS tail FROM (SELECT rowid, source_id, char(10) || chunk_text AS framed, instr(char(10) || lower(chunk_text), char(10) || 'source_path:') AS header_at FROM embeddings WHERE {clause} AND rowid > ? ORDER BY rowid LIMIT ?))"
                    ),
                    &args,
                )?,
                &[],
            )?)
        }
        R::SourcesHealthLivePaths {
            agent_id,
            source_id,
            obsidian_paths,
            after_rowid,
            limit,
        } => {
            let (paths, extra) = source_paths(obsidian_paths.as_ref());
            let mut args = path_args(agent_id, source_id, extra);
            args.extend([
                (*after_rowid).into(),
                i64::from((*limit).clamp(1, HEALTH_PAGE)).into(),
            ]);
            O::SourcesHealthLivePaths(decode(
                &scoped(
                    tx,
                    reader,
                    &["memory_artifacts"],
                    &format!(
                        "SELECT rowid, source_path FROM memory_artifacts WHERE ? IS NOT NULL AND COALESCE(is_deleted, 0) = 0 AND {paths} AND rowid > ? ORDER BY rowid LIMIT ?"
                    ),
                    &args,
                )?,
                &[],
            )?)
        }
        R::SourcesHealthArtifacts {
            agent_id,
            source_id,
            obsidian_paths,
        } => {
            let (paths, extra) = source_paths(obsidian_paths.as_ref());
            O::SourcesHealthArtifacts(
                decode_one(
                    &scoped(
                        tx,
                        reader,
                        &["memory_artifacts"],
                        &format!("SELECT MAX(updated_at) AS latest_artifact_at, SUM(CASE WHEN COALESCE(is_deleted, 0) = 1 THEN 1 ELSE 0 END) AS deleted_artifacts, SUM(CASE WHEN COALESCE(is_deleted, 0) = 1 AND (content <> '' OR memory_sentence IS NOT NULL) THEN 1 ELSE 0 END) AS retained_artifacts FROM memory_artifacts WHERE ? IS NOT NULL AND {paths}"),
                        &path_args(agent_id, source_id, extra),
                    )?,
                    &[],
                )?
                .unwrap_or(SourceArtifactHealth {
                    latest_artifact_at: None,
                    deleted_artifacts: None,
                    retained_artifacts: None,
                }),
            )
        }
        R::SourcesHealthFailures {
            agent_id,
            source_id,
            source_kind,
        } => O::SourcesHealthFailures(decode(
            &scoped(
                tx,
                reader,
                &["memory_artifacts"],
                "SELECT source_meta_json FROM memory_artifacts WHERE ? IS NOT NULL AND source_id = ? AND source_kind = ? AND COALESCE(is_deleted, 0) = 0",
                &[
                    agent_id.as_str().into(),
                    source_id.as_str().into(),
                    source_kind.as_str().into(),
                ],
            )?,
            &[],
        )?),
        R::SourcesHealthDiscord {
            agent_id,
            source_id,
        } => O::SourcesHealthDiscord(decode(
            &scoped(
                tx,
                reader,
                &["memory_artifacts"],
                "SELECT source_kind, source_meta_json, updated_at FROM memory_artifacts WHERE ? IS NOT NULL AND source_id = ? AND source_kind IN ('source_discord_failure', 'source_discord_checkpoint') AND COALESCE(is_deleted, 0) = 0",
                &[agent_id.as_str().into(), source_id.as_str().into()],
            )?,
            &[],
        )?),
        R::SourcesHealthEntities {
            agent_id,
            source_id,
        } => O::SourcesHealthEntities(entity_count(tx, reader, "entities", agent_id, source_id)?),
        R::SourcesHealthDocumentEntity {
            agent_id,
            source_id,
        } => O::SourcesHealthDocumentEntity(decode_one(
            &scoped(
                tx,
                reader,
                &["entities"],
                "SELECT id FROM entities WHERE ? IS NOT NULL AND source_id = ? AND entity_type = 'source_document' ORDER BY updated_at DESC LIMIT 1",
                &[agent_id.as_str().into(), source_id.as_str().into()],
            )?,
            &[],
        )?),
        R::SourcesHealthAspects {
            agent_id,
            source_id,
        } => O::SourcesHealthAspects(counted(&scoped(
            tx,
            reader,
            &["entities", "entity_aspects"],
            "SELECT COUNT(*) AS count FROM entity_aspects AS a JOIN entities AS e ON e.id = a.entity_id AND e.agent_id = a.agent_id WHERE ? IS NOT NULL AND e.source_id = ?",
            &[agent_id.as_str().into(), source_id.as_str().into()],
        )?)),
        R::SourcesHealthAttributes {
            agent_id,
            source_id,
        } => O::SourcesHealthAttributes(entity_count(
            tx,
            reader,
            "entity_attributes",
            agent_id,
            source_id,
        )?),
        R::SourcesHealthDependencies {
            agent_id,
            source_id,
        } => O::SourcesHealthDependencies(entity_count(
            tx,
            reader,
            "entity_dependencies",
            agent_id,
            source_id,
        )?),
        R::SourcesHealthCommunities {
            agent_id,
            source_id,
        } => O::SourcesHealthCommunities(entity_count(
            tx,
            reader,
            "entity_communities",
            agent_id,
            source_id,
        )?),
        R::SourcesImportList { agent_id } => {
            let (agent, args) = import_agent(reader, agent_id.as_deref())?;
            O::SourcesImportList(jobs(&scoped(
                tx,
                reader,
                &IMPORT_TABLES,
                &format!(
                    "SELECT {JOB_COLUMNS} FROM source_import_jobs WHERE {agent} ORDER BY created_at DESC LIMIT 100"
                ),
                &args,
            )?)?)
        }
        R::SourcesImportExport {
            agent_id,
            harnesses,
            since,
            until,
            cursor,
            offset,
        } => O::SourcesImportExport(import_export(
            tx,
            reader,
            &TranscriptExport {
                agent: agent_id.as_deref(),
                harnesses,
                since: since.as_deref(),
                until: until.as_deref(),
                cursor: cursor.as_ref(),
                offset: *offset,
            },
        )?),
        R::SourcesImportExportContent {
            agent_id,
            session_key,
            created_at,
            revision,
            offset,
        } => {
            let rows = scoped(
                tx,
                reader,
                &["session_transcripts"],
                &format!(
                    "SELECT rowid AS rowid FROM session_transcripts WHERE agent_id = ? AND session_key = ? AND created_at = ? AND {} = ?",
                    transcript::revision("session_transcripts")
                ),
                &[
                    agent_id.as_str().into(),
                    session_key.as_str().into(),
                    created_at.as_str().into(),
                    revision.as_str().into(),
                ],
            )?;
            let head = match rows.first("rowid").and_then(Value::as_i64) {
                Some(rowid) => transcript::head(tx, rowid)?,
                None => None,
            };
            O::SourcesImportExportContent(match head {
                Some(head) => Some(super::hex(&transcript::page(
                    tx,
                    &head,
                    *offset,
                    EXPORT_CONTENT_BYTES,
                )?)),
                None => None,
            })
        }
        R::SourcesImportStatus { agent_id, job_id } => {
            let (agent, mut args) = import_agent(reader, agent_id.as_deref())?;
            args.insert(0, job_id.as_str().into());
            O::SourcesImportStatus(
                jobs(&scoped(
                    tx,
                    reader,
                    &IMPORT_TABLES,
                    &format!(
                        "SELECT {JOB_COLUMNS} FROM source_import_jobs WHERE id = ? AND {agent}"
                    ),
                    &args,
                )?)?
                .into_iter()
                .next(),
            )
        }
        R::SourcesImportFiles { agent_id, job_id } => {
            let (agent, mut args) = import_agent(reader, agent_id.as_deref())?;
            args.insert(0, job_id.as_str().into());
            O::SourcesImportFiles(decode::<ImportFileRow>(
                &scoped(
                    tx,
                    reader,
                    &IMPORT_TABLES,
                    &format!(
                        "SELECT id,job_id,source_id,agent_id,ordinal,name,size_bytes,state,record_count,created_at,updated_at,upload_generation,upload_offset,upload_size,upload_digest,storage_state FROM source_import_files WHERE job_id = ? AND {agent} ORDER BY ordinal"
                    ),
                    &args,
                )?,
                &[],
            )?)
        }
        R::SourcesImportRejections {
            agent_id,
            job_id,
            after_id,
        } => {
            let (agent, mut args) = import_agent(reader, agent_id.as_deref())?;
            args.insert(0, job_id.as_str().into());
            args.push(after_id.as_str().into());
            O::SourcesImportRejections(decode::<ImportRecordRow>(
                &scoped(
                    tx,
                    reader,
                    &IMPORT_TABLES,
                    &format!(
                        "SELECT id,job_id,file_id,source_id,agent_id,ordinal,line_number,byte_length,status,canonical_id,canonical_key,rejection_code,created_at,updated_at FROM source_import_records WHERE job_id = ? AND {agent} AND status = 'rejected' AND id > ? ORDER BY id LIMIT 100"
                    ),
                    &args,
                )?,
                &[],
            )?)
        }
        R::SourcesImportReconciliation { agent_id, job_id } => {
            let (agent, mut args) = import_agent(reader, agent_id.as_deref())?;
            args.insert(0, job_id.as_str().into());
            O::SourcesImportReconciliation(decode_one(
                &scoped(
                    tx,
                    reader,
                    &IMPORT_TABLES,
                    &format!(
                        "SELECT total,imported,duplicate,rejected,pending FROM source_import_jobs WHERE id = ? AND {agent}"
                    ),
                    &args,
                )?,
                &[],
            )?)
        }
        R::MemoryProjectionThreads { agent_id } => O::MemoryProjectionThreads(decode(
            &scoped(
                tx,
                reader,
                &["memory_thread_heads"],
                "SELECT label,source_type,latest_at,sample,node_id,project,session_key,harness FROM memory_thread_heads WHERE agent_id=? ORDER BY latest_at DESC,thread_key LIMIT 12",
                &[agent_id.as_str().into()],
            )?,
            &[],
        )?),
        R::MemoryProjectionTop {} => O::MemoryProjectionTop(decode(
            &scoped(
                tx,
                reader,
                &["memories"],
                "SELECT m.id,m.content,m.type,m.importance,m.project FROM memories m WHERE m.is_deleted=0 ORDER BY m.pinned DESC,m.importance DESC,m.created_at DESC,m.id LIMIT 32",
                &[],
            )?,
            &[],
        )?),
        R::MemoryProjectionTemporal { agent_id } => {
            let mut nodes: Vec<ProjectionSummaryRow> = decode(
                &scoped(
                    tx,
                    reader,
                    &["session_summaries"],
                    "SELECT id,kind,COALESCE(source_type,kind) AS source_type,depth,latest_at,project,session_key,source_ref,content FROM session_summaries WHERE agent_id=? ORDER BY latest_at DESC,id LIMIT 20",
                    &[agent_id.as_str().into()],
                )?,
                &[],
            )?;
            for node in &mut nodes {
                if node.source_type == "transcript"
                    && node.content.is_empty()
                    && let Some(key) = node.session_key.as_deref()
                    && let Some(head) = transcript::readable_head(tx, reader, agent_id, key)?
                {
                    node.content = transcript::start(tx, &head, PREVIEW_SCAN_CHARS)?;
                }
            }
            O::MemoryProjectionTemporal(nodes)
        }
        R::MemoryProjectionLedger { agent_id, since } => O::MemoryProjectionLedger(decode(
            &scoped(
                tx,
                reader,
                &["memory_artifacts"],
                "SELECT agent_id,source_path,source_sha256,source_kind,session_id,session_key,session_token,project,harness,captured_at,started_at,ended_at,source_node_id,memory_sentence,memory_sentence_quality,content FROM memory_artifacts WHERE agent_id=? AND source_kind IN ('summary','transcript','compaction','manifest') AND COALESCE(ended_at,captured_at)>=? ORDER BY COALESCE(ended_at,captured_at) DESC,captured_at DESC LIMIT 5000",
                &[agent_id.as_str().into(), since.as_str().into()],
            )?,
            &[],
        )?),
        _ => return Err(Error::Invalid("Unknown content read operation".into())),
    })
}

fn entity_count(
    tx: &mut Tx<'_>,
    reader: &Reader,
    table: &str,
    agent: &str,
    source: &str,
) -> Result<CountResponse> {
    Ok(counted(&scoped(
        tx,
        reader,
        &[table],
        &format!("SELECT COUNT(*) AS count FROM {table} WHERE ? IS NOT NULL AND source_id = ?"),
        &[agent.into(), source.into()],
    )?))
}

#[derive(Clone, Copy)]
struct TranscriptExport<'a> {
    agent: Option<&'a str>,
    harnesses: &'a [String],
    since: Option<&'a str>,
    until: Option<&'a str>,
    cursor: Option<&'a TranscriptExportCursor>,
    offset: u32,
}

fn import_export(
    tx: &mut Tx<'_>,
    reader: &Reader,
    request: &TranscriptExport<'_>,
) -> Result<Option<crate::isolation_contract::TranscriptExportRow>> {
    let TranscriptExport {
        agent,
        harnesses,
        since,
        until,
        cursor,
        offset,
    } = *request;
    if harnesses.len() > 64 {
        return Err(limited("Too many harness filters"));
    }
    let offset = if cursor.is_some() { 0 } else { offset };
    if offset > 10000 {
        return Err(Error::Invalid("Invalid export offset".into()));
    }
    let (agent, mut args) = import_agent(reader, agent)?;
    let mut clauses = vec![agent.to_owned()];
    if !harnesses.is_empty() {
        clauses.push(format!("harness IN ({})", marks(harnesses.len())));
        args.extend(texts(harnesses));
    }
    for (clause, value) in [("created_at >= ?", since), ("created_at <= ?", until)] {
        if let Some(value) = value.filter(|v| !v.is_empty()) {
            clauses.push(clause.into());
            args.push(value.into());
        }
    }
    if let Some(cursor) = cursor {
        clauses.push("(created_at,session_key,agent_id) > (?,?,?)".into());
        args.extend([
            cursor.created_at.as_str().into(),
            cursor.session_key.as_str().into(),
            cursor.agent_id.as_str().into(),
        ]);
    }
    args.push(i64::from(offset).into());
    decode_one(
        &scoped(
            tx,
            reader,
            &["session_transcripts"],
            &format!(
                "SELECT speaker_user_id,session_key,{} AS bytes,{} AS revision,harness,project,agent_id,created_at FROM session_transcripts WHERE {} AND {} ORDER BY created_at,session_key,agent_id LIMIT 1 OFFSET ?",
                transcript::bytes("session_transcripts"),
                transcript::revision("session_transcripts"),
                transcript::readable("session_transcripts"),
                clauses.join(" AND ")
            ),
            &args,
        )?,
        &[],
    )
}
