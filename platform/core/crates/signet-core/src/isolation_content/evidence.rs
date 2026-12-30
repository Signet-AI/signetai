use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use regex::Regex;

use super::credentials::redact_credentials;
use super::named::scoped;
use super::{
    Reader, count, decode, decode_one, json_text, limited, object, predicate, query, transcript,
    transcript_search,
};

use crate::executor::Tx;
use crate::isolation_contract::{
    AuthoredExportRow, AuthoredExportTable, CheckpointRow, ContentRead, ContentReadResponse,
    DocumentChunk, DocumentRow, DocumentsMode, DocumentsResponse, DreamingReviewedEvidence,
    ExportContentResponse, ExportResponse, ImportFileResponse, MAX_EXPORT_RECHECK_BATCH,
    ReaderInput, ScopeFingerprint, SnapshotSource, SourceSnapshotArtifact, SourceSnapshotResponse,
    SourceSnapshotSkipped, SummariesResponse, SummaryExpandResponse, TemporalExpandMemory,
    TemporalExpandNode, TemporalExpandTranscript, TranscriptFtsCandidate, TranscriptRow,
    TranscriptSearchHit, TranscriptsMode, TranscriptsResponse,
};
use crate::maintenance_contract::{
    MaintenancePrincipal, MaintenanceScope, MaintenanceVisibility, PortableExportRow,
};
use crate::read_scope::{
    ClassificationColumns, ScopeColumns, ScopeKind, ScopePredicate,
    in_flight_classification_labels_sql, missing_classification_audience_sql, scope_kind_sql,
};
use crate::{Error, Result, Rows, Value};

const SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const EXPORT_PAGE_BYTES: usize = 4 * 1024 * 1024;
const SOURCE_SNAPSHOT_VERSION: u32 = 1;
const EXCERPT_SCAN_CHARS: usize = 2 * 1024 * 1024;
const EXCERPT_START_CHARS: usize = 1000;
const PASSAGE_BYTES: usize = 160;
const PASSAGE_LEAD_BYTES: usize = 40;
const CANDIDATE_BATCH: usize = 64;
pub(super) const COPIED_KEY: &str = "COALESCE(NULLIF(ma.session_key,''),ma.session_id)";

pub fn read(tx: &mut Tx<'_>, reader: &Reader, read: &ContentRead) -> Result<ContentReadResponse> {
    use ContentRead as R;
    use ContentReadResponse as O;
    Ok(match read {
        R::ExportContent {
            table,
            author,
            row,
            offset,
            length,
            expected_bytes,
            expected_updated_at,
            expected_revision,
            expected_scope_fingerprint,
        } => {
            let fingerprint = current_fingerprint(tx, reader, Some(expected_scope_fingerprint))?;
            O::ExportContent(ExportContentResponse {
                content_hex: export_content(
                    tx,
                    reader,
                    *table,
                    author.as_deref(),
                    &ByteRange {
                        row: *row,
                        offset: *offset,
                        length: *length,
                        expected_bytes: *expected_bytes,
                        expected_updated_at: expected_updated_at.as_deref(),
                        expected_revision: expected_revision.as_deref(),
                    },
                )?,
                scope_fingerprint: fingerprint,
            })
        }
        R::Export {
            table,
            author,
            cursor,
            limit,
            expected_scope_fingerprint,
        } => {
            let fingerprint = current_fingerprint(tx, reader, expected_scope_fingerprint.as_ref())?;
            O::Export(ExportResponse {
                rows: export(tx, reader, *table, author.as_deref(), *cursor, *limit)?,
                scope_fingerprint: fingerprint,
            })
        }
        R::ImportFile {
            job_id,
            file_id,
            cursor,
        } => O::ImportFile(import_file(tx, reader, job_id, file_id, *cursor)?),
        R::ImportBytes {
            job_id,
            file_id,
            record_id,
            offset,
            length,
        } => O::ImportBytes(import_bytes(
            tx, reader, job_id, file_id, record_id, *offset, *length,
        )?),
        R::SourceSnapshot {
            source,
            agent_id,
            include_local_discord,
            now,
        } => O::SourceSnapshot(source_snapshot(
            tx,
            reader,
            &SnapshotQuery {
                source,
                agent_id,
                include_local_discord: *include_local_discord,
                now,
            },
        )?),
        R::SourceAccess {
            source_id,
            agent_id,
        } => O::SourceAccess(source_access(tx, reader, source_id, agent_id)?),
        R::Documents {
            local_global,
            memory_reader,
            mode,
            id,
            status,
            limit,
            offset,
        } => O::Documents(documents(
            tx,
            reader,
            memory_reader.as_ref(),
            &DocumentQuery {
                local_global: *local_global,
                mode: *mode,
                id: id.as_deref(),
                status: status.as_deref(),
                limit: *limit,
                offset: *offset,
            },
        )?),
        R::SummaryExpand {
            id,
            include_transcript,
            transcript_char_limit,
            ..
        } => O::SummaryExpand(summary_expand(
            tx,
            reader,
            id,
            *include_transcript,
            *transcript_char_limit,
        )?),
        R::Transcripts {
            mode,
            session_key,
            query: text,
            exclude_session_key,
            limit,
        } => O::Transcripts(transcripts(
            tx,
            reader,
            *mode,
            session_key.as_deref(),
            text.as_deref(),
            exclude_session_key.as_deref(),
            *limit,
        )?),
        R::TranscriptFtsCandidates {
            words,
            every_word,
            limit,
            project,
            since,
            until,
        } => O::TranscriptFtsCandidates(transcript_fts_candidates(
            tx,
            reader,
            (words, *every_word),
            *limit,
            [project, since, until].map(|value| value.as_deref().filter(|v| !v.is_empty())),
        )?),
        R::Summaries {
            depth,
            session_key,
            limit,
            offset,
        } => O::Summaries(summaries(
            tx,
            reader,
            *depth,
            session_key.as_deref(),
            *limit,
            *offset,
        )?),
        R::Checkpoints {
            session_key,
            project,
            limit,
        } => O::Checkpoints(checkpoints(
            tx,
            reader,
            session_key.as_deref(),
            project.as_deref(),
            *limit,
        )?),
        R::DreamingReviewed {} => O::DreamingReviewed(dreaming_reviewed(tx, reader)?),
        _ => return Err(Error::Invalid("Unknown content read operation".into())),
    })
}

fn current_fingerprint(
    tx: &mut Tx<'_>,
    reader: &Reader,
    expected: Option<&ScopeFingerprint>,
) -> Result<ScopeFingerprint> {
    let current = reader.fingerprint(tx)?;
    match expected {
        Some(expected) if *expected != current => Err(Error::AuthorityChanged),
        _ => Ok(current),
    }
}

fn export_names(table: AuthoredExportTable) -> (&'static str, &'static str) {
    match table {
        AuthoredExportTable::Memories => ("memories", "author_user_id"),
        AuthoredExportTable::SessionTranscripts => ("session_transcripts", "speaker_user_id"),
        AuthoredExportTable::MemoryArtifacts => ("memory_artifacts", "author_user_id"),
    }
}

fn export_access(
    reader: &Reader,
    table: AuthoredExportTable,
) -> Result<crate::read_scope::ScopePredicate> {
    let memory = table == AuthoredExportTable::Memories;
    predicate(
        "r",
        &reader.scope,
        &ScopeColumns {
            visibility: Some(memory.then_some("visibility")),
            memory: Some(memory.then_some("id")),
            session: Some(Some(if memory { "source_id" } else { "session_key" })),
            source: Some(Some("source_id")),
            ..ScopeColumns::default()
        },
    )
}

struct ByteRange<'a> {
    row: i64,
    offset: u64,
    length: u32,
    expected_bytes: u64,
    expected_updated_at: Option<&'a str>,
    expected_revision: Option<&'a str>,
}

fn export_content(
    tx: &mut Tx<'_>,
    reader: &Reader,
    table: AuthoredExportTable,
    author: Option<&str>,
    range: &ByteRange<'_>,
) -> Result<Option<String>> {
    if range.offset > SAFE_INTEGER || !(1..=1024 * 1024).contains(&range.length) {
        return Err(Error::Invalid("Invalid export byte range".into()));
    }
    let (name, author_column) = export_names(table);
    let access = export_access(reader, table)?;
    if table == AuthoredExportTable::SessionTranscripts {
        let mut args: Vec<Value> = vec![
            range.row.into(),
            author.into(),
            author.into(),
            range.expected_revision.into(),
        ];
        args.extend(access.params);
        let current = query(
            tx,
            &format!(
                "SELECT r.rowid AS rowid FROM session_transcripts r WHERE r.rowid=? AND (? IS NULL OR r.speaker_user_id=?) AND {}=? AND {}{}",
                transcript::revision("r"),
                transcript::readable("r"),
                access.sql
            ),
            &args,
        )?;
        if current.is_empty() {
            return Ok(None);
        }
        return Ok(match transcript::head(tx, range.row)? {
            Some(head) => Some(super::hex(&transcript::page(
                tx,
                &head,
                range.offset,
                range.length.into(),
            )?)),
            None => None,
        });
    }
    if table == AuthoredExportTable::MemoryArtifacts
        && let Some(head) = copied_head(tx, reader, range.row)?
    {
        let mut args: Vec<Value> = vec![
            range.row.into(),
            author.into(),
            author.into(),
            range.expected_updated_at.into(),
        ];
        args.extend(access.params);
        let current = query(
            tx,
            &format!(
                "SELECT 1 FROM memory_artifacts r WHERE r.rowid=? AND (? IS NULL OR r.author_user_id=?) AND r.updated_at IS ?{}",
                access.sql
            ),
            &args,
        )?;
        if current.is_empty() || head.bytes != range.expected_bytes {
            return Ok(None);
        }
        return Ok(Some(super::hex(&transcript::page(
            tx,
            &head,
            range.offset,
            range.length.into(),
        )?)));
    }
    let mut args: Vec<Value> = vec![
        i64::try_from(range.offset + 1).unwrap_or(i64::MAX).into(),
        i64::from(range.length).into(),
        range.row.into(),
        author.into(),
        author.into(),
        i64::try_from(range.expected_bytes)
            .unwrap_or(i64::MAX)
            .into(),
        range.expected_updated_at.into(),
    ];
    args.extend(access.params);
    let rows = query(
        tx,
        &format!(
            "SELECT hex(substr(CAST(r.content AS BLOB),?,?)) AS content FROM {name} r WHERE r.rowid=? AND (? IS NULL OR r.{author_column}=?) AND length(CAST(r.content AS BLOB))=? AND r.updated_at IS ? AND COALESCE(r.is_deleted,0)=0{}",
            access.sql
        ),
        &args,
    )?;
    Ok(rows
        .first("content")
        .and_then(Value::as_str)
        .map(str::to_owned))
}

fn copied_head(
    tx: &mut Tx<'_>,
    reader: &Reader,
    artifact: i64,
) -> Result<Option<transcript::TranscriptHead>> {
    let rows = query(
        tx,
        "SELECT agent_id,COALESCE(NULLIF(session_key,''),session_id) AS session_key FROM memory_artifacts WHERE rowid=? AND source_kind='transcript' AND content='' AND COALESCE(is_deleted,0)=0",
        &[artifact.into()],
    )?;
    match (
        rows.first("agent_id").and_then(Value::as_str),
        rows.first("session_key").and_then(Value::as_str),
    ) {
        (Some(agent), Some(key)) => transcript::readable_head(tx, reader, agent, key),
        _ => Ok(None),
    }
}

fn export(
    tx: &mut Tx<'_>,
    reader: &Reader,
    table: AuthoredExportTable,
    author: Option<&str>,
    cursor: i64,
    limit: u32,
) -> Result<Vec<AuthoredExportRow>> {
    let (name, author_column) = export_names(table);
    let access = export_access(reader, table)?;
    let transcripts = table == AuthoredExportTable::SessionTranscripts;
    let columns = match table {
        AuthoredExportTable::Memories => {
            "r.id,r.type,r.importance,r.tags,r.pinned,r.agent_id,r.project,r.created_at,r.updated_at".into()
        }
        AuthoredExportTable::SessionTranscripts => format!(
            "r.session_key,r.agent_id,r.project,r.harness,r.created_at,r.updated_at,{} AS export_revision",
            transcript::revision("r")
        ),
        AuthoredExportTable::MemoryArtifacts => {
            "r.agent_id,r.source_kind,r.source_path,r.captured_at,r.updated_at".into()
        }
    };
    let (content, content_bytes, readable) = if transcripts {
        ("", transcript::bytes("r"), transcript::readable("r"))
    } else {
        (
            ",r.content",
            "length(CAST(r.content AS BLOB))".into(),
            "COALESCE(r.is_deleted,0)=0".into(),
        )
    };
    let filter = format!(
        "FROM {name} r WHERE (? IS NULL OR r.{author_column}=?) AND r.rowid>? AND {readable}{} ORDER BY r.rowid LIMIT 1",
        access.sql
    );
    let decode_row = |rows: &Rows, content: Option<String>| -> Result<Option<AuthoredExportRow>> {
        if rows.is_empty() {
            return Ok(None);
        }
        let mut fields = object(rows, 0, &["pinned"]);
        fields.insert("table".into(), name.into());
        if let Some(content) = content {
            fields.insert("content".into(), content.into());
        }
        serde_json::from_value(serde_json::Value::Object(fields))
            .map(Some)
            .map_err(|error| Error::Invalid(format!("invalid export row: {error}")))
    };
    let mut out = Vec::new();
    let mut cursor = cursor;
    let mut bytes = 0usize;
    for _ in 0..limit.clamp(1, 200) {
        let mut args: Vec<Value> = vec![author.into(), author.into(), cursor.into()];
        args.extend(access.params.iter().cloned());
        let meta = query(
            tx,
            &format!("SELECT r.rowid AS rowid,{content_bytes} AS bytes {filter}"),
            &args,
        )?;
        let head = match meta.first("rowid").and_then(Value::as_i64) {
            Some(rowid) if transcripts => transcript::head(tx, rowid)?,
            Some(rowid) if table == AuthoredExportTable::MemoryArtifacts => {
                copied_head(tx, reader, rowid)?
            }
            _ => None,
        };
        let content_size = head
            .as_ref()
            .map_or_else(|| count(&meta, "bytes"), |head| head.bytes);
        if content_size > EXPORT_PAGE_BYTES as u64 {
            if !out.is_empty() {
                break;
            }
            let large = query(
                tx,
                &format!(
                    "SELECT {columns},r.rowid AS export_cursor,r.{author_column} AS author_user_id,{content_size} AS export_content_bytes {filter}"
                ),
                &args,
            )?;
            return Ok(decode_row(&large, None)?.into_iter().collect());
        }
        let row = query(
            tx,
            &format!(
                "SELECT {columns}{content},r.rowid AS export_cursor,r.{author_column} AS author_user_id {filter}"
            ),
            &args,
        )?;
        let body = match head {
            Some(head) => Some(transcript::text(tx, &head)?),
            None => None,
        };
        let Some(decoded) = decode_row(&row, body)? else {
            break;
        };
        let size = serde_json::to_vec(&decoded).map_or(usize::MAX, |encoded| encoded.len());
        if !out.is_empty() && bytes + size > EXPORT_PAGE_BYTES {
            break;
        }
        cursor = row
            .first("export_cursor")
            .and_then(Value::as_i64)
            .ok_or_else(|| Error::Invalid("Invalid export cursor".into()))?;
        out.push(decoded);
        bytes += size;
        if bytes >= EXPORT_PAGE_BYTES {
            break;
        }
    }
    Ok(out)
}

const IMPORT_TABLES: [&str; 3] = [
    "source_import_records",
    "source_import_files",
    "source_import_jobs",
];

fn import_file(
    tx: &mut Tx<'_>,
    reader: &Reader,
    job: &str,
    file: &str,
    cursor: Option<i64>,
) -> Result<ImportFileResponse> {
    let rows = match cursor {
        None => scoped(
            tx,
            reader,
            &IMPORT_TABLES,
            "SELECT 'file' AS kind,agent_id,upload_generation,storage_state FROM source_import_files WHERE id=? AND job_id=? LIMIT 1",
            &[file.into(), job.into()],
        )?,
        Some(cursor) => scoped(
            tx,
            reader,
            &IMPORT_TABLES,
            "SELECT 'record' AS kind,id,ordinal,byte_offset,byte_length FROM source_import_records WHERE file_id=? AND job_id=? AND ordinal>? ORDER BY ordinal,id LIMIT 1",
            &[file.into(), job.into(), cursor.into()],
        )?,
    };
    Ok(decode_one(&rows, &[])?.unwrap_or(ImportFileResponse::Missing))
}

fn import_bytes(
    tx: &mut Tx<'_>,
    reader: &Reader,
    job: &str,
    file: &str,
    record: &str,
    offset: u64,
    length: u32,
) -> Result<String> {
    if offset > SAFE_INTEGER || !(1..=65536).contains(&length) {
        return Err(Error::Invalid("Invalid import read range".into()));
    }
    let start =
        i64::try_from(offset).map_err(|_| Error::Invalid("Invalid import read range".into()))?;
    let end = start + i64::from(length);
    let chunks = scoped(
        tx,
        reader,
        &IMPORT_TABLES,
        "SELECT c.byte_offset,c.content,c.checksum FROM source_import_chunks c JOIN source_import_files f ON f.id=c.file_id AND f.agent_id=c.agent_id JOIN source_import_records r ON r.file_id=f.id AND r.agent_id=f.agent_id WHERE r.id=? AND f.id=? AND f.job_id=? AND c.generation=f.upload_generation AND f.storage_state='sealed' AND r.byte_offset<=? AND r.byte_offset+r.byte_length>=? AND c.byte_offset<? AND c.byte_offset+length(c.content)>? ORDER BY c.byte_offset LIMIT 7",
        &[
            record.into(),
            file.into(),
            job.into(),
            start.into(),
            end.into(),
            end.into(),
            start.into(),
        ],
    )?;
    let mut out: Vec<u8> = Vec::with_capacity(length as usize);
    for index in 0..chunks.len() {
        let (Some(Value::Integer(at)), Some(Value::Blob(content)), Some(Value::Text(checksum))) = (
            chunks.value(index, "byte_offset"),
            chunks.value(index, "content"),
            chunks.value(index, "checksum"),
        ) else {
            return Err(Error::Invalid("source evidence unavailable".into()));
        };
        let digest: String = <sha2::Sha256 as sha2::Digest>::digest(content)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        if digest != *checksum {
            return Err(Error::Invalid("source evidence checksum mismatch".into()));
        }
        let from = usize::try_from((start - at).max(0))
            .unwrap_or(0)
            .min(content.len());
        let to = usize::try_from((end - at).max(0))
            .unwrap_or(0)
            .min(content.len());
        out.extend_from_slice(&content[from..to.max(from)]);
    }
    if out.len() != length as usize {
        return Err(Error::Invalid("source evidence unavailable".into()));
    }
    Ok(super::hex(&out).to_ascii_lowercase())
}

fn source_access(tx: &mut Tx<'_>, reader: &Reader, source: &str, agent: &str) -> Result<bool> {
    let access = predicate(
        "s",
        &reader.scope,
        &ScopeColumns {
            visibility: Some(None),
            memory: Some(None),
            session: Some(None),
            source: Some(Some("source_id")),
            ..ScopeColumns::default()
        },
    )?;
    let mut args: Vec<Value> = vec![source.into(), agent.into()];
    args.extend(access.params);
    let blocked = match reader.audience() {
        None => String::new(),
        Some(user) => {
            args.extend([user.into(), user.into()]);
            " AND NOT EXISTS(SELECT 1 FROM classification_assignments ca WHERE ca.agent_id=s.agent_id AND (ca.target_kind='agent' OR (ca.target_kind='source' AND ca.target_id=s.source_id)) AND NOT EXISTS(SELECT 1 FROM classification_audience audience WHERE audience.classification_id=ca.classification_id AND ((audience.principal_kind='user' AND audience.principal_id=?) OR (audience.principal_kind='group' AND audience.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?)))))".into()
        }
    };
    Ok(!query(
        tx,
        &format!(
            "SELECT 1 FROM (SELECT ? AS source_id,? AS agent_id,NULL AS compartment_id,NULL AS project) s WHERE 1=1{}{blocked}",
            access.sql
        ),
        &args,
    )?
    .is_empty())
}

fn has_column(tx: &mut Tx<'_>, table: &str, column: &str) -> Result<bool> {
    if !super::table_exists(tx, table)? {
        return Ok(false);
    }
    let rows = tx.table_columns(table)?;
    Ok((0..rows.len()).any(|i| rows.value(i, "name").and_then(Value::as_str) == Some(column)))
}

pub struct SnapshotQuery<'a> {
    pub source: &'a SnapshotSource,
    pub agent_id: &'a str,
    pub include_local_discord: bool,
    pub now: &'a str,
}

fn local_discord(artifact: &SourceSnapshotArtifact) -> bool {
    if artifact
        .source_path
        .starts_with("discord-cache://guild/@me/")
    {
        return true;
    }
    artifact
        .source_meta_json
        .as_deref()
        .and_then(|meta| serde_json::from_str::<serde_json::Value>(meta).ok())
        .is_some_and(|meta| meta.get("guildId").and_then(serde_json::Value::as_str) == Some("@me"))
}

pub fn source_snapshot_in_tx(
    tx: &mut Tx<'_>,
    reader: &ReaderInput,
    request: &SnapshotQuery<'_>,
) -> Result<SourceSnapshotResponse> {
    let reader = Reader::resolve(tx, reader)?;
    source_snapshot(tx, &reader, request)
}

fn source_snapshot(
    tx: &mut Tx<'_>,
    reader: &Reader,
    request: &SnapshotQuery<'_>,
) -> Result<SourceSnapshotResponse> {
    let rows = scoped(
        tx,
        reader,
        &["memory_artifacts", "session_transcripts"],
        "SELECT agent_id, author_user_id, source_path, source_sha256, source_kind, session_id, session_key, session_token, project, harness, captured_at, started_at, ended_at, manifest_path, source_node_id, memory_sentence, memory_sentence_quality, content, updated_at, source_mtime_ms, source_id, source_root, source_external_id, source_parent_path, source_meta_json FROM memory_artifacts WHERE ? IS NOT NULL AND source_id = ? AND COALESCE(is_deleted, 0) = 0 ORDER BY source_path ASC,agent_id LIMIT 1001",
        &[request.agent_id.into(), request.source.id.as_str().into()],
    )?;
    if rows.len() > 1000 {
        return Err(limited(
            "Source snapshot exceeds the 1000-artifact admission limit",
        ));
    }
    let mut skipped = 0u64;
    let artifacts = decode::<SourceSnapshotArtifact>(&rows, &[])?
        .into_iter()
        .filter(|artifact| {
            let skip = !request.include_local_discord && local_discord(artifact);
            skipped += u64::from(skip);
            !skip
        })
        .collect();
    Ok(SourceSnapshotResponse {
        version: SOURCE_SNAPSHOT_VERSION,
        exported_at: request.now.into(),
        source: request.source.clone(),
        agent_id: request.agent_id.into(),
        artifacts,
        skipped: SourceSnapshotSkipped {
            local_discord_artifacts: skipped,
        },
    })
}

struct DocumentQuery<'a> {
    local_global: bool,
    mode: DocumentsMode,
    id: Option<&'a str>,
    status: Option<&'a str>,
    limit: u32,
    offset: u32,
}

fn documents(
    tx: &mut Tx<'_>,
    reader: &Reader,
    memory_reader: Option<&ReaderInput>,
    request: &DocumentQuery<'_>,
) -> Result<DocumentsResponse> {
    let memory_scope = match memory_reader {
        Some(input) => {
            let resolved = Reader::resolve(tx, input)?;
            if resolved.authority.credential() != reader.authority.credential()
                || resolved.authority.user_id() != reader.authority.user_id()
            {
                return Err(Error::Invalid(
                    "memoryReader must use the reader principal".into(),
                ));
            }
            resolved.scope
        }
        None => reader.scope.clone(),
    };
    let table = if request.local_global {
        "(SELECT raw.*, 'global' AS read_visibility FROM documents raw)"
    } else {
        "documents"
    };
    let access = predicate(
        "d",
        &reader.scope,
        &ScopeColumns {
            visibility: Some(request.local_global.then_some("read_visibility")),
            memory: Some(None),
            session: Some(None),
            source: Some(None),
            ..ScopeColumns::default()
        },
    )?;
    let memories = predicate("m", &memory_scope, &ScopeColumns::default())?;
    let clause = format!(
        "d.status!='deleted'{}{}{}",
        access.sql,
        if request.id.is_some() {
            " AND d.id=?"
        } else {
            ""
        },
        if request.status.is_some() {
            " AND d.status=?"
        } else {
            ""
        }
    );
    let mut args = access.params;
    args.extend(request.id.map(Value::from));
    args.extend(request.status.map(Value::from));
    if request.mode == DocumentsMode::Chunks {
        if query(
            tx,
            &format!("SELECT d.id FROM {table} d WHERE {clause}"),
            &args,
        )?
        .is_empty()
        {
            return Ok(DocumentsResponse::Chunks {
                chunks: (!reader.scope.organization_mode()).then(Vec::new),
            });
        }
        let mut chunk_args = args.clone();
        chunk_args.extend(memories.params);
        return Ok(DocumentsResponse::Chunks {
            chunks: Some(decode::<DocumentChunk>(
                &query(
                    tx,
                    &format!(
                        "SELECT m.id,m.content,m.type,m.created_at,m.author_user_id,dm.chunk_index FROM document_memories dm JOIN {table} d ON d.id=dm.document_id JOIN memories m ON m.id=dm.memory_id WHERE {clause} AND COALESCE(m.is_deleted,0)=0{} ORDER BY dm.chunk_index,m.id LIMIT 1000",
                        memories.sql
                    ),
                    &chunk_args,
                )?,
                &[],
            )?),
        });
    }
    let detail = request.mode == DocumentsMode::Detail;
    let mut page = memories.params.clone();
    page.extend(args.iter().cloned());
    page.extend([
        i64::from(if detail {
            1
        } else {
            request.limit.clamp(1, 500)
        })
        .into(),
        i64::from(request.offset).into(),
    ]);
    let rows = query(
        tx,
        &format!(
            "SELECT d.id,d.source_url,d.source_type,d.content_type,d.title,d.status,d.connector_id,d.chunk_count,d.memory_count,d.metadata_json,d.agent_id,d.project,d.created_at,d.updated_at,d.author_user_id{}, (SELECT COUNT(*) FROM document_memories dm JOIN memories m ON m.id=dm.memory_id WHERE dm.document_id=d.id AND COALESCE(m.is_deleted,0)=0{}) AS readable_memory_count FROM {table} d WHERE {clause} ORDER BY d.created_at DESC,d.id LIMIT ? OFFSET ?",
            if detail { ",d.raw_content" } else { "" },
            memories.sql
        ),
        &page,
    )?;
    let mut documents: Vec<DocumentRow> = Vec::with_capacity(rows.len());
    for index in 0..rows.len() {
        let mut fields = object(&rows, index, &[]);
        let readable = fields
            .remove("readableMemoryCount")
            .unwrap_or(serde_json::Value::from(0));
        if !request.local_global {
            fields.insert("chunkCount".into(), readable.clone());
            fields.insert("memoryCount".into(), readable);
        }
        for key in ["chunkCount", "memoryCount"] {
            if fields.get(key).is_none_or(serde_json::Value::is_null) {
                fields.insert(key.into(), serde_json::Value::from(0));
            }
        }
        documents.push(
            serde_json::from_value(serde_json::Value::Object(fields))
                .map_err(|error| Error::Invalid(format!("invalid document row: {error}")))?,
        );
    }
    if detail {
        return Ok(DocumentsResponse::Detail {
            document: documents.into_iter().next().map(Box::new),
        });
    }
    let total = count(
        &query(
            tx,
            &format!("SELECT COUNT(*) AS total FROM {table} d WHERE {clause}"),
            &args,
        )?,
        "total",
    );
    Ok(DocumentsResponse::List { documents, total })
}

fn clean(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn excerpt(text: &str, anchor: &str) -> String {
    const LIMIT: usize = 420;
    let base: Vec<char> = clean(text).chars().collect();
    if base.len() <= LIMIT {
        return base.iter().collect();
    }
    let lower: Vec<char> = base.iter().flat_map(|c| c.to_lowercase()).collect();
    let anchor = clean(anchor).to_lowercase();
    let terms: Vec<&str> = anchor
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|term| term.encode_utf16().count() >= 4)
        .take(6)
        .collect();
    for term in terms {
        let needle: Vec<char> = term.chars().collect();
        let Some(index) = lower
            .windows(needle.len())
            .position(|window| window == needle.as_slice())
        else {
            continue;
        };
        let start = index.saturating_sub(160);
        let end = (index + 220).min(base.len());
        let body: String = base[start..end].iter().collect();
        return format!(
            "{}{}{}",
            if start > 0 { "..." } else { "" },
            body.trim(),
            if end < base.len() { "..." } else { "" }
        );
    }
    let head: String = base[..LIMIT - 3].iter().collect();
    format!("{}...", head.trim())
}

const NODE_COLUMNS: &str = "id, project, depth, kind, content, token_count, earliest_at, latest_at, session_key, harness, agent_id, source_type, source_ref, meta_json, created_at";

fn nodes(rows: &Rows) -> Result<Vec<TemporalExpandNode>> {
    decode::<TemporalExpandNode>(rows, &[])?
        .into_iter()
        .map(|mut node| {
            node.content = redact_credentials(&node.content)?;
            node.meta_json = node
                .meta_json
                .map(|meta| redact_credentials(&meta))
                .transpose()?;
            Ok(node)
        })
        .collect()
}

fn summary_expand(
    tx: &mut Tx<'_>,
    reader: &Reader,
    id: &str,
    include_transcript: bool,
    char_limit: Option<u32>,
) -> Result<Option<SummaryExpandResponse>> {
    let scope = &reader.scope;
    let options = ScopeColumns {
        visibility: Some(None),
        memory: Some(None),
        session: Some(Some("session_key")),
        source: Some(None),
        ..ScopeColumns::default()
    };
    if !super::table_exists(tx, "session_summaries")? {
        return Ok(None);
    }
    let node_scope = predicate("", scope, &options)?;
    let summary_scope = predicate("ss", scope, &options)?;
    let memory_scope = predicate("m", scope, &ScopeColumns::default())?;
    let transcript_scope = predicate(
        "",
        scope,
        &ScopeColumns {
            source: Some(Some("source_id")),
            ..options
        },
    )?;
    let mut args: Vec<Value> = vec![id.into()];
    args.extend(node_scope.params);
    let Some(node) = nodes(&query(
        tx,
        &format!(
            "SELECT {NODE_COLUMNS} FROM session_summaries WHERE id = ?{}",
            node_scope.sql
        ),
        &args,
    )?)?
    .into_iter()
    .next() else {
        return Ok(None);
    };
    let related = |direction: (&str, &str)| {
        format!(
            "SELECT ss.id, ss.project, ss.depth, ss.kind, ss.content, ss.token_count, ss.earliest_at, ss.latest_at, ss.session_key, ss.harness, ss.agent_id, ss.source_type, ss.source_ref, ss.meta_json, ss.created_at, rel.ordinal FROM session_summary_children rel JOIN session_summaries ss ON ss.id = rel.{} WHERE rel.{} = ?{} ORDER BY rel.ordinal ASC, ss.latest_at DESC",
            direction.0, direction.1, summary_scope.sql
        )
    };
    let mut args: Vec<Value> = vec![id.into()];
    args.extend(summary_scope.params.iter().cloned());
    let parents = nodes(&query(tx, &related(("parent_id", "child_id")), &args)?)?;
    let children = nodes(&query(tx, &related(("child_id", "parent_id")), &args)?)?;
    let mut memory_args = args.clone();
    memory_args.extend(memory_scope.params);
    let memories = query(
        tx,
        &format!(
            "SELECT ssm.memory_id AS id, CASE WHEN m.id IS NULL OR COALESCE(m.is_deleted,0)=1 THEN '[deleted memory]' ELSE m.content END AS content, COALESCE(m.type, 'unknown') AS type, COALESCE(m.created_at, ss.created_at) AS created_at, CASE WHEN m.id IS NULL OR COALESCE(m.is_deleted, 0) = 1 THEN 1 ELSE 0 END AS deleted FROM session_summary_memories ssm JOIN session_summaries ss ON ss.id = ssm.summary_id LEFT JOIN memories m ON m.id = ssm.memory_id WHERE ssm.summary_id = ?{} AND (m.id IS NULL OR (1=1{})) ORDER BY created_at DESC LIMIT 25",
            summary_scope.sql, memory_scope.sql
        ),
        &memory_args,
    )?;
    let linked_memories = decode::<TemporalExpandMemory>(&memories, &["deleted"])?
        .into_iter()
        .map(|mut memory| {
            memory.content = redact_credentials(&memory.content)?;
            Ok(memory)
        })
        .collect::<Result<_>>()?;
    let key = node
        .session_key
        .clone()
        .filter(|k| !k.trim().is_empty())
        .or_else(|| match node.source_type.as_deref() {
            Some("chunk" | "compaction" | "summary") => {
                node.source_ref.clone().filter(|r| !r.trim().is_empty())
            }
            _ => None,
        });
    let mut transcript = None;
    if include_transcript && let Some(key) = key {
        let seen = if has_column(tx, "session_transcripts", "updated_at")? {
            "COALESCE(updated_at, created_at)"
        } else {
            "created_at"
        };
        let mut args: Vec<Value> = vec![key.into()];
        args.extend(transcript_scope.params);
        let rows = query(
            tx,
            &format!(
                "SELECT rowid AS rowid, session_key, harness, project, {seen} AS seen_at FROM session_transcripts WHERE session_key = ? AND {}{}",
                transcript::readable("session_transcripts"),
                transcript_scope.sql
            ),
            &args,
        )?;
        let head = match rows.first("rowid").and_then(Value::as_i64) {
            Some(rowid) => transcript::head(tx, rowid)?,
            None => None,
        };
        if let Some(head) = head {
            let content = transcript::text(tx, &head)?;
            let limit = char_limit.unwrap_or(2000).clamp(400, 12000) as usize;
            let raw = clean(&redact_credentials(&content)?);
            let copied =
                node.source_type.as_deref() == Some("transcript") && node.content.is_empty();
            let chars: Vec<char> = raw.chars().collect();
            let body = if chars.len() <= limit {
                raw.clone()
            } else {
                format!("{}...", chars[..limit - 3].iter().collect::<String>())
            };
            transcript = Some(TemporalExpandTranscript {
                session_key: rows
                    .first("session_key")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .into(),
                harness: rows
                    .first("harness")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                project: rows
                    .first("project")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                updated_at: rows
                    .first("seen_at")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .into(),
                excerpt: excerpt(&raw, if copied { &raw } else { &node.content }),
                content: Some(body),
            });
        }
    }
    Ok(Some(SummaryExpandResponse {
        node,
        parents,
        children,
        linked_memories,
        transcript,
    }))
}

const TRANSCRIPT_COLUMNS: &str = "t.rowid AS rowid, t.session_key AS id, t.session_key AS sessionKey, t.agent_id AS agentId, t.project, t.harness, t.created_at AS createdAt, t.updated_at AS updatedAt, t.completed_at AS completedAt, t.speaker_user_id AS authorUserId, t.speaker_user_id AS speakerUserId";

#[derive(serde::Deserialize)]
struct RankedMatch {
    rowid: i64,
    #[serde(skip)]
    rank: f64,
    #[serde(skip)]
    part: Option<i64>,
}

fn words() -> Result<&'static Regex> {
    static WORDS: OnceLock<std::result::Result<Regex, String>> = OnceLock::new();
    WORDS
        .get_or_init(|| Regex::new(r"[\p{L}\p{M}\p{N}]+").map_err(|error| error.to_string()))
        .as_ref()
        .map_err(|error| Error::Invalid(error.clone()))
}

fn passage(text: &str, search: &str) -> Result<String> {
    let words = words()?;
    let mut wanted: HashMap<String, usize> = HashMap::new();
    for word in words.find_iter(search) {
        let next = wanted.len();
        wanted.entry(word.as_str().to_lowercase()).or_insert(next);
    }
    let matches: Vec<(usize, usize, usize)> = words
        .find_iter(text)
        .filter_map(|word| {
            let id = *wanted.get(&word.as_str().to_lowercase())?;
            Some((word.start(), word.end(), id))
        })
        .collect();
    let mut inside = vec![0_usize; wanted.len()];
    let (mut first, mut distinct, mut best, mut start) = (0, 0, 0, 0);
    for (at, &(_, end, id)) in matches.iter().enumerate() {
        distinct += usize::from(inside[id] == 0);
        inside[id] += 1;
        while first < at && end - matches[first].0 > PASSAGE_BYTES {
            let left = matches[first].2;
            inside[left] -= 1;
            distinct -= usize::from(inside[left] == 0);
            first += 1;
        }
        if distinct > best {
            best = distinct;
            start = matches[first].0;
        }
    }
    let mut lead = start.saturating_sub(PASSAGE_LEAD_BYTES);
    while !text.is_char_boundary(lead) {
        lead += 1;
    }
    let from = if lead == 0 {
        0
    } else {
        text[lead..start]
            .find(char::is_whitespace)
            .map_or(lead, |at| lead + at)
    };
    let mut to = (start + PASSAGE_BYTES).min(text.len());
    while !text.is_char_boundary(to) {
        to -= 1;
    }
    Ok(format!(
        "{}{}{}",
        if from > 0 { " … " } else { "" },
        text[from..to].trim(),
        if to < text.len() { " … " } else { "" }
    ))
}

fn matches(rows: &Rows) -> Result<Vec<(TranscriptRow, RankedMatch)>> {
    let transcripts: Vec<TranscriptRow> = decode(rows, &[])?;
    let matches: Vec<RankedMatch> = decode(rows, &[])?;
    Ok(transcripts.into_iter().zip(matches).collect())
}

fn hits(
    tx: &mut Tx<'_>,
    matches: Vec<(TranscriptRow, RankedMatch)>,
    chars: usize,
    search: Option<&str>,
) -> Result<Vec<TranscriptSearchHit>> {
    matches
        .into_iter()
        .map(|(transcript, found)| {
            let text = match found.part {
                Some(part) => crate::turn_text::whole_words(tx, part)?,
                None => match transcript::head(tx, found.rowid)? {
                    Some(head) => transcript::start(tx, &head, chars)?,
                    None => String::new(),
                },
            };
            Ok(TranscriptSearchHit {
                transcript,
                excerpt: match search {
                    Some(search) => passage(&text, search)?,
                    None => text,
                },
                rank: found.rank,
            })
        })
        .collect()
}

fn best_matches(
    tx: &mut Tx<'_>,
    mut found: Vec<transcript_search::Found>,
    limit: usize,
) -> Result<Vec<(TranscriptRow, RankedMatch)>> {
    found.sort_by(|a, b| a.rank.total_cmp(&b.rank));
    if let Some(last) = limit.checked_sub(1).and_then(|last| found.get(last)) {
        let last = last.rank;
        found.retain(|found| found.rank <= last);
    }
    let heads: Vec<i64> = found.iter().map(|found| found.head).collect();
    let rows = query(
        tx,
        &format!(
            "SELECT {TRANSCRIPT_COLUMNS} FROM json_each(?) wanted CROSS JOIN session_transcripts t ON t.rowid=wanted.value ORDER BY t.updated_at DESC,t.session_key"
        ),
        &[json_text(&heads)?],
    )?;
    let ranked: HashMap<i64, &transcript_search::Found> =
        found.iter().map(|found| (found.head, found)).collect();
    let mut matches = matches(&rows)?;
    for (_, matched) in &mut matches {
        if let Some(found) = ranked.get(&matched.rowid) {
            matched.rank = found.rank;
            matched.part = found.part;
        }
    }
    matches.sort_by(|(_, a), (_, b)| a.rank.total_cmp(&b.rank));
    matches.truncate(limit);
    Ok(matches)
}

fn heads_with_key(tx: &mut Tx<'_>, keys: &[Value]) -> Result<HashSet<i64>> {
    let rows = query(
        tx,
        "SELECT t.rowid AS rowid FROM session_transcripts t WHERE t.session_key IN (?,?)",
        keys,
    )?;
    Ok((0..rows.len())
        .filter_map(|index| rows.value(index, "rowid").and_then(Value::as_i64))
        .collect())
}

fn session_keys(key: Option<&str>) -> Vec<Value> {
    key.map(|key| {
        vec![
            key.into(),
            key.strip_prefix("session:").unwrap_or(key).into(),
        ]
    })
    .unwrap_or_default()
}

fn transcripts(
    tx: &mut Tx<'_>,
    reader: &Reader,
    mode: TranscriptsMode,
    session_key: Option<&str>,
    text: Option<&str>,
    exclude: Option<&str>,
    limit: u32,
) -> Result<TranscriptsResponse> {
    let mut access = predicate(
        "t",
        &reader.scope,
        &ScopeColumns {
            visibility: Some(None),
            memory: Some(None),
            session: Some(Some("session_key")),
            source: Some(Some("source_id")),
            ..ScopeColumns::default()
        },
    )?;
    let scoped = access.sql;
    access.sql = format!(" AND {}{scoped}", transcript::readable("t"));
    let session_key = session_key.filter(|k| !k.is_empty());
    let exclude = exclude.filter(|k| !k.is_empty());
    let key_sql = if session_key.is_some() {
        " AND t.session_key IN (?,?)"
    } else {
        ""
    };
    let exclude_sql = if exclude.is_some() {
        " AND t.session_key NOT IN (?,?)"
    } else {
        ""
    };
    let keys = session_keys(session_key);
    let excludes = session_keys(exclude);
    if mode == TranscriptsMode::Search {
        let raw = text.unwrap_or_default().trim();
        let mut args: Vec<Value> = vec![
            raw.into(),
            raw.strip_prefix("session:").unwrap_or(raw).into(),
        ];
        args.extend(access.params.iter().cloned());
        args.extend(keys.iter().cloned());
        args.extend(excludes.iter().cloned());
        args.push(i64::from(limit.clamp(1, 20)).into());
        let exact = query(
            tx,
            &format!(
                "SELECT {TRANSCRIPT_COLUMNS} FROM session_transcripts t WHERE t.session_key IN (?,?){}{key_sql}{exclude_sql} ORDER BY COALESCE(t.updated_at,t.created_at) DESC,t.rowid LIMIT ?",
                access.sql
            ),
            &args,
        )?;
        if !exact.is_empty() {
            return Ok(TranscriptsResponse::Search {
                hits: hits(tx, matches(&exact)?, EXCERPT_START_CHARS, None)?,
            });
        }
        let words: Vec<&str> = raw.split_whitespace().take(32).collect();
        if words.is_empty() {
            return Ok(TranscriptsResponse::Search { hits: Vec::new() });
        }
        let filter = ScopePredicate {
            sql: scoped,
            params: access.params,
        };
        let asked = ScopePredicate {
            sql: format!("{}{key_sql}{exclude_sql}", filter.sql),
            params: [&filter.params[..], &keys, &excludes].concat(),
        };
        let mut found = transcript_search::rank(tx, &reader.scope, &filter, &asked, None, &words)?;
        if !keys.is_empty() {
            let wanted = heads_with_key(tx, &keys)?;
            found.retain(|found| wanted.contains(&found.head));
        }
        if !excludes.is_empty() {
            let unwanted = heads_with_key(tx, &excludes)?;
            found.retain(|found| !unwanted.contains(&found.head));
        }
        let matches = best_matches(tx, found, limit.clamp(1, 20) as usize)?;
        return Ok(TranscriptsResponse::Search {
            hits: hits(tx, matches, EXCERPT_SCAN_CHARS, Some(&words.join(" ")))?,
        });
    }
    let detail = mode == TranscriptsMode::Detail;
    let mut args = access.params;
    args.extend(keys);
    args.push(i64::from(if detail { 1 } else { limit.clamp(1, 500) }).into());
    let rows = query(
        tx,
        &format!(
            "SELECT {TRANSCRIPT_COLUMNS} FROM session_transcripts t WHERE 1=1{}{key_sql} ORDER BY COALESCE(t.updated_at,t.created_at) DESC,t.rowid LIMIT ?",
            access.sql
        ),
        &args,
    )?;
    let mut transcripts: Vec<TranscriptRow> = decode(&rows, &[])?;
    if !detail {
        return Ok(TranscriptsResponse::List { transcripts });
    }
    if let (Some(transcript), Some(rowid)) = (
        transcripts.first_mut(),
        rows.first("rowid").and_then(Value::as_i64),
    ) && let Some(head) = transcript::head(tx, rowid)?
    {
        transcript.content = Some(transcript::text(tx, &head)?);
    }
    Ok(TranscriptsResponse::Detail {
        transcript: transcripts.into_iter().next().map(Box::new),
    })
}

fn holds_every_word(
    found: &transcript_search::Found,
    phrases: &[Vec<Vec<u8>>],
    path: &[Vec<u8>],
) -> bool {
    phrases.iter().enumerate().all(|(word, phrase)| {
        found.words.contains(&word)
            || (!phrase.is_empty() && path.windows(phrase.len()).any(|part| part == phrase))
    })
}

fn transcript_fts_candidates(
    tx: &mut Tx<'_>,
    reader: &Reader,
    (words, every_word): (&[String], bool),
    limit: u32,
    [project, since, until]: [Option<&str>; 3],
) -> Result<Vec<TranscriptFtsCandidate>> {
    if !(1..=4096).contains(&limit) {
        return Err(limited("transcript_fts_admission_limit"));
    }
    let limit = limit as usize;
    let columns = ScopeColumns {
        memory: Some(None),
        session: Some(Some("session_key")),
        source: Some(Some("source_id")),
        ..ScopeColumns::default()
    };
    let sessions = scope_kind_sql("t", &reader.scope, ScopeKind::Evidence, &columns)?;
    let access = scope_kind_sql("ma", &reader.scope, ScopeKind::Evidence, &columns)?;
    let artifacts = format!(
        " AND ma.source_kind='transcript' AND COALESCE(ma.is_deleted,0)=0{}",
        access.sql
    );
    let copies = ScopePredicate {
        sql: format!(" AND ma.content<>''{artifacts}"),
        params: access.params.clone(),
    };
    let mut unique: Vec<&str> = Vec::new();
    for word in words {
        if !unique.contains(&word.as_str()) {
            unique.push(word);
        }
    }
    let mut tokenizer = tx.tokenizer()?;
    let phrases = unique
        .iter()
        .map(|word| transcript_search::tokens(tokenizer.as_mut(), word))
        .collect::<Result<Vec<_>>>()?;
    let wanted: Vec<&str> = words.iter().map(String::as_str).collect();
    let mut found = transcript_search::rank(
        tx,
        &reader.scope,
        &sessions,
        &sessions,
        Some(&copies),
        &wanted,
    )?;
    found.sort_by(|a, b| a.rank.total_cmp(&b.rank).then_with(|| b.head.cmp(&a.head)));
    let by_head: HashMap<i64, &transcript_search::Found> =
        found.iter().map(|found| (found.head, found)).collect();
    let mut filter = String::new();
    let mut filters: Vec<Value> = access.params;
    for (sql, value) in [
        (" AND (ma.project=? OR ma.project IS NULL)", project),
        (" AND COALESCE(ma.started_at,ma.captured_at)>=?", since),
        (" AND COALESCE(ma.started_at,ma.captured_at)<=?", until),
    ] {
        if let Some(value) = value {
            filter.push_str(sql);
            filters.push(value.into());
        }
    }
    let fields = "ma.session_id,ma.source_id,ma.source_path,ma.source_sha256,ma.updated_at,ma.harness,ma.project,COALESCE(ma.started_at,ma.captured_at) AS captured_at,ma.agent_id,ma.rowid AS artifact_rowid,0.0 AS rank";
    let sql = format!(
        "SELECT wanted.key AS place,t.rowid AS stored,t.session_key AS transcript_key,{COPIED_KEY} AS copied_key,{} AS content_bytes,{fields} FROM json_each(?) wanted CROSS JOIN session_transcripts t ON t.rowid=wanted.value CROSS JOIN memory_artifacts ma INDEXED BY idx_memory_artifacts_transcript_session ON ma.agent_id=t.agent_id AND {COPIED_KEY}=+t.session_key WHERE wanted.value>0{artifacts}{filter} UNION ALL SELECT wanted.key,(SELECT s.rowid FROM session_transcripts s WHERE s.agent_id=ma.agent_id AND s.session_key={COPIED_KEY}),NULL,{COPIED_KEY},octet_length(ma.content),{fields} FROM json_each(?) wanted CROSS JOIN memory_artifacts ma ON ma.rowid=-wanted.value WHERE wanted.value<0{artifacts}{filter} ORDER BY place,updated_at DESC,source_path",
        transcript::bytes("t")
    );
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut candidates: Vec<TranscriptFtsCandidate> = Vec::new();
    for ranked in found.chunks(CANDIDATE_BATCH) {
        if candidates.len() >= limit {
            break;
        }
        let ids = json_text(&ranked.iter().map(|found| found.head).collect::<Vec<_>>())?;
        let mut args = Vec::new();
        for _ in 0..2 {
            args.push(ids.clone());
            args.extend(filters.iter().cloned());
        }
        let rows = query(tx, &sql, &args)?;
        let batch: Vec<TranscriptFtsCandidate> = decode(&rows, &[])?;
        for (index, mut candidate) in batch.into_iter().enumerate() {
            let place = rows.value(index, "place").and_then(Value::as_i64);
            let Some(hit) = place
                .and_then(|place| usize::try_from(place).ok())
                .and_then(|place| ranked.get(place))
            else {
                continue;
            };
            let path = transcript_search::tokens(tokenizer.as_mut(), &candidate.source_path)?;
            let holds = |found| !every_word || holds_every_word(found, &phrases, &path);
            let stored = rows
                .value(index, "stored")
                .and_then(Value::as_i64)
                .and_then(|head| by_head.get(&head));
            if !holds(hit)
                || (candidate.transcript_key.is_none() && stored.is_some_and(|found| holds(found)))
            {
                continue;
            }
            let key = rows
                .value(index, "copied_key")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if seen.insert((candidate.agent_id.clone(), key.to_owned())) {
                candidate.rank = hit.rank;
                candidates.push(candidate);
            }
        }
    }
    candidates.truncate(limit);
    Ok(candidates)
}

fn summaries(
    tx: &mut Tx<'_>,
    reader: &Reader,
    depth: Option<u32>,
    session_key: Option<&str>,
    limit: u32,
    offset: u32,
) -> Result<SummariesResponse> {
    let columns = ScopeColumns {
        visibility: Some(None),
        memory: Some(None),
        session: Some(Some("session_key")),
        source: Some(None),
        ..ScopeColumns::default()
    };
    let access = predicate("s", &reader.scope, &columns)?;
    let child = predicate("child", &reader.scope, &columns)?;
    let session_key = session_key.filter(|k| !k.is_empty());
    let filters = format!(
        "{}{}{}",
        access.sql,
        if depth.is_some() {
            " AND s.depth=?"
        } else {
            ""
        },
        if session_key.is_some() {
            " AND s.session_key=?"
        } else {
            ""
        }
    );
    let mut args = access.params;
    args.extend(depth.map(|d| Value::Integer(i64::from(d))));
    args.extend(session_key.map(Value::from));
    let total = count(
        &query(
            tx,
            &format!("SELECT COUNT(*) AS total FROM session_summaries s WHERE 1=1{filters}"),
            &args,
        )?,
        "total",
    );
    let mut page = child.params;
    page.extend(args);
    page.extend([i64::from(limit.min(200)).into(), i64::from(offset).into()]);
    Ok(SummariesResponse {
        summaries: decode(
            &query(
                tx,
                &format!(
                    "SELECT s.id,s.agent_id,s.project,s.depth,s.kind,s.token_count,s.earliest_at,s.latest_at,s.session_key,s.harness,s.source_type,s.source_ref,s.meta_json,s.created_at, (SELECT COUNT(*) FROM session_summary_children rel JOIN session_summaries child ON child.id=rel.child_id WHERE rel.parent_id=s.id{}) AS child_count FROM session_summaries s WHERE 1=1{filters} ORDER BY s.latest_at DESC,s.id LIMIT ? OFFSET ?",
                    child.sql
                ),
                &page,
            )?,
            &[],
        )?,
        total,
    })
}

fn checkpoints(
    tx: &mut Tx<'_>,
    reader: &Reader,
    session_key: Option<&str>,
    project: Option<&str>,
    limit: u32,
) -> Result<Vec<CheckpointRow>> {
    let access = predicate(
        "c",
        &reader.scope,
        &ScopeColumns {
            visibility: Some(None),
            checkpoint: true,
            project: Some("project_normalized"),
            ..ScopeColumns::default()
        },
    )?;
    let session = predicate(
        "checkpoint_session",
        &reader.scope,
        &ScopeColumns {
            visibility: Some(None),
            memory: Some(None),
            session: Some(Some("session_key")),
            source: Some(Some("source_id")),
            ..ScopeColumns::default()
        },
    )?;
    let session_key = session_key.filter(|k| !k.is_empty());
    let project = project.filter(|p| !p.is_empty());
    let mut args = access.params;
    args.extend(session.params);
    args.extend(session_key.map(Value::from));
    args.extend(project.map(Value::from));
    args.push(i64::from(limit.clamp(1, 500)).into());
    decode(
        &query(
            tx,
            &format!(
                "SELECT c.id,c.agent_id,c.session_key,c.harness,c.project,c.project_normalized,c.trigger,c.digest,c.prompt_count,c.memory_queries,c.recent_remembers,c.created_at FROM session_checkpoints c WHERE 1=1{} AND NOT EXISTS(SELECT 1 FROM session_transcripts checkpoint_session WHERE checkpoint_session.agent_id=c.agent_id AND checkpoint_session.session_key=c.session_key AND NOT(1=1{})){}{} ORDER BY c.created_at DESC,c.rowid DESC LIMIT ?",
                access.sql,
                session.sql,
                if session_key.is_some() {
                    " AND c.session_key=?"
                } else {
                    ""
                },
                if project.is_some() {
                    " AND c.project_normalized=?"
                } else {
                    ""
                }
            ),
            &args,
        )?,
        &[],
    )
}

pub fn dreaming_reviewed_in_tx(
    tx: &mut Tx<'_>,
    reader: &ReaderInput,
) -> Result<Vec<DreamingReviewedEvidence>> {
    let reader = Reader::resolve(tx, reader)?;
    dreaming_reviewed(tx, &reader)
}

fn dreaming_reviewed(tx: &mut Tx<'_>, reader: &Reader) -> Result<Vec<DreamingReviewedEvidence>> {
    if !super::table_exists(tx, "dreaming_evidence_reviews")? {
        return Ok(Vec::new());
    }
    let row = scope_kind_sql(
        "",
        &reader.scope,
        ScopeKind::Dreaming,
        &ScopeColumns::default(),
    )?;
    let pass = scope_kind_sql(
        "p",
        &reader.scope,
        ScopeKind::Dreaming,
        &ScopeColumns::default(),
    )?;
    let mut args = row.params;
    args.extend(pass.params);
    let rows = query(
        tx,
        &format!(
            "SELECT agent_id, source_kind, source_id, source_captured_at, source_entry_id, source_revision, reason, pass_id, reviewed_at FROM dreaming_evidence_reviews WHERE 1=1{} AND EXISTS (SELECT 1 FROM dreaming_passes p WHERE p.id = dreaming_evidence_reviews.pass_id AND p.agent_id = dreaming_evidence_reviews.agent_id{}) ORDER BY reviewed_at DESC, source_kind ASC, source_id ASC LIMIT 500",
            row.sql, pass.sql
        ),
        &args,
    )?;
    decode(&rows, &[])
}

fn live_access(alias: &str, user: &str) -> Result<(String, Vec<Value>)> {
    let columns = if alias == "m" {
        ClassificationColumns::default()
    } else {
        ClassificationColumns {
            memory: Some(None),
            session: Some(None),
            source: Some(None),
            ..ClassificationColumns::default()
        }
    };
    let pending = in_flight_classification_labels_sql(alias, &columns, None)?;
    Ok((
        format!(
            " AND NOT EXISTS(SELECT 1 FROM compartment_members label WHERE label.compartment_id={alias}.compartment_id AND {}) AND NOT EXISTS(SELECT 1 FROM json_each({pending}) label WHERE {})",
            missing_classification_audience_sql("label.classification_id"),
            missing_classification_audience_sql("label.value")
        ),
        vec![user.into(), user.into(), user.into(), user.into()],
    ))
}

fn visibility_name(value: &MaintenanceVisibility) -> &'static str {
    match value {
        MaintenanceVisibility::Global => "global",
        MaintenanceVisibility::Private => "private",
        MaintenanceVisibility::Archived => "archived",
    }
}

struct Live {
    sql: String,
    params: Vec<Value>,
}

fn live_filter(scope: &MaintenanceScope, alias: &str) -> Result<Live> {
    match scope {
        MaintenanceScope::WorkspaceBackup {
            audience_user_id, ..
        } => Ok(match audience_user_id {
            Some(user) => {
                let (sql, params) = live_access(alias, user)?;
                Live { sql, params }
            }
            None => Live {
                sql: String::new(),
                params: Vec::new(),
            },
        }),
        MaintenanceScope::Agent {
            agent_id,
            project,
            session_key,
            visibility,
            principal,
        } => {
            let author = match principal {
                MaintenancePrincipal::Agent { user_id, .. } => Some(user_id.as_str()),
                MaintenancePrincipal::WorkspaceMaintenance { .. } => None,
            };
            let mut params: Vec<Value> = vec![
                agent_id.as_str().into(),
                project.as_deref().into(),
                session_key.as_deref().into(),
                session_key.as_deref().into(),
                session_key.as_deref().into(),
                visibility_name(visibility).into(),
                author.into(),
                author.into(),
            ];
            let mut sql = format!(
                " AND {alias}.agent_id=? AND {alias}.project IS ? AND (? IS NULL OR {alias}.source_id IN (?,'session:'||?)) AND {alias}.visibility=? AND (? IS NULL OR {alias}.visibility='global' OR {alias}.author_user_id=?)"
            );
            if let Some(user) = author {
                let (access, access_params) = live_access(alias, user)?;
                sql.push_str(&access);
                params.extend(access_params);
            }
            Ok(Live { sql, params })
        }
    }
}

fn changed() -> Error {
    Error::AuthorityChanged
}

fn recheck_batch(
    tx: &mut Tx<'_>,
    sql: &str,
    expected: &impl serde::Serialize,
    params: &[Value],
) -> Result<()> {
    let mut args = vec![super::json_text(expected)?];
    args.extend_from_slice(params);
    let result = query(tx, sql, &args)?;
    if result.first("changed").and_then(Value::as_i64) != Some(0) {
        return Err(changed());
    }
    Ok(())
}

pub fn recheck_export_rows_in_tx(
    tx: &mut Tx<'_>,
    scope: &MaintenanceScope,
    rows: &[PortableExportRow],
) -> Result<()> {
    scope.validate()?;
    let memories: Vec<&crate::maintenance_contract::PortableMemory> = rows
        .iter()
        .filter_map(|row| match row {
            PortableExportRow::Memory(memory) => Some(memory.as_ref()),
            _ => None,
        })
        .collect();
    let entities: Vec<&crate::maintenance_contract::PortableEntity> = rows
        .iter()
        .filter_map(|row| match row {
            PortableExportRow::Entity(entity) => Some(entity),
            _ => None,
        })
        .collect();
    let relations: Vec<&crate::maintenance_contract::PortableRelation> = rows
        .iter()
        .filter_map(|row| match row {
            PortableExportRow::Relation(relation) => Some(relation),
            _ => None,
        })
        .collect();
    if matches!(scope, MaintenanceScope::Agent { .. })
        && (!entities.is_empty() || !relations.is_empty())
    {
        return Err(changed());
    }
    let memory_filter = live_filter(scope, "m")?;
    let memory_sql = format!(
        "WITH batch AS MATERIALIZED (
            SELECT jsonb_extract(value,'$[0]') AS ids,
                   json_extract(value,'$[1][0]') AS agent,
                   json_extract(value,'$[1][1]') AS compartment,
                   json_extract(value,'$[1][2]') AS visibility,
                   json_extract(value,'$[1][3]') AS project
            FROM jsonb_each(?)
        ) SELECT EXISTS(SELECT 1 FROM batch CROSS JOIN json_each(batch.ids) ids
            LEFT JOIN memories m ON m.id=ids.value AND m.is_deleted=0{}
            WHERE m.id IS NULL
                OR (CASE WHEN typeof(m.agent_id)='text' THEN m.agent_id END) IS NOT batch.agent
                OR (CASE WHEN typeof(m.compartment_id)='integer' THEN m.compartment_id END) IS NOT batch.compartment
                OR (CASE WHEN typeof(m.visibility)='text' THEN m.visibility END) IS NOT batch.visibility
                OR (CASE WHEN typeof(m.project)='text' THEN m.project END) IS NOT batch.project
        ) AS changed",
        memory_filter.sql
    );
    for batch in memories.chunks(MAX_EXPORT_RECHECK_BATCH) {
        let mut expected = HashMap::<_, Vec<_>>::new();
        for memory in batch {
            expected
                .entry((
                    memory.agent_id.as_deref(),
                    memory.compartment_id,
                    memory.visibility.as_ref().map(visibility_name),
                    memory.project.as_deref(),
                ))
                .or_default()
                .push(memory.id.as_str());
        }
        let expected: Vec<_> = expected
            .into_iter()
            .map(|(fields, ids)| (ids, fields))
            .collect();
        recheck_batch(tx, &memory_sql, &expected, &memory_filter.params)?;
    }
    let entity_filter = live_filter(scope, "e")?;
    let entity_sql = format!(
        "SELECT EXISTS(SELECT 1 FROM jsonb_each(?) expected WHERE NOT EXISTS(
            SELECT 1 FROM entities e WHERE e.id=json_extract(expected.value,'$[0]'){}
            AND (CASE WHEN typeof(e.agent_id)='text' THEN e.agent_id END) IS json_extract(expected.value,'$[1]')
            AND (CASE WHEN typeof(e.compartment_id)='integer' THEN e.compartment_id END) IS json_extract(expected.value,'$[2]')
        )) AS changed",
        entity_filter.sql
    );
    for batch in entities.chunks(MAX_EXPORT_RECHECK_BATCH) {
        let expected: Vec<_> = batch
            .iter()
            .map(|e| (e.id.as_str(), e.agent_id.as_deref(), e.compartment_id))
            .collect();
        recheck_batch(tx, &entity_sql, &expected, &entity_filter.params)?;
    }
    let target_filter = live_filter(scope, "t")?;
    let relation_sql = format!(
        "SELECT EXISTS(SELECT 1 FROM jsonb_each(?) expected WHERE NOT EXISTS(
            SELECT 1 FROM relations r JOIN entities e ON e.id=r.source_entity_id JOIN entities t ON t.id=r.target_entity_id
            WHERE r.id=json_extract(expected.value,'$[0]'){}{}
            AND +r.source_entity_id IS json_extract(expected.value,'$[1]')
            AND +r.target_entity_id IS json_extract(expected.value,'$[2]')
        )) AS changed",
        entity_filter.sql, target_filter.sql
    );
    let mut params = entity_filter.params;
    params.extend(target_filter.params);
    for batch in relations.chunks(MAX_EXPORT_RECHECK_BATCH) {
        let expected: Vec<_> = batch
            .iter()
            .map(|r| {
                (
                    r.id.as_str(),
                    r.source_entity_id.as_str(),
                    r.target_entity_id.as_str(),
                )
            })
            .collect();
        recheck_batch(tx, &relation_sql, &expected, &params)?;
    }
    Ok(())
}
