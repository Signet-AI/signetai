use super::{Reader, predicate, query};
use crate::compartments::visible_turn_sql;
use crate::executor::Tx;
use crate::isolation_contract::TranscriptExportTurn;
use crate::read_scope::{ScopeColumns, ScopePredicate};
use crate::{Error, Result, Value};

pub(super) struct TranscriptHead {
    pub rowid: i64,
    pub bytes: u64,
    revision: String,
}

pub(super) fn readable(head: &str) -> String {
    format!("{head}.turn_storage IN (0,1)")
}

pub(super) fn bytes(head: &str) -> String {
    format!(
        "CASE {head}.turn_storage WHEN 0 THEN octet_length({head}.content) WHEN 1 THEN {head}.content_bytes END"
    )
}

pub(super) fn revision(head: &str) -> String {
    format!(
        "json_array({head}.turn_storage,{head}.turn_revision,{head}.content_hash,{head}.updated_at,{})",
        bytes(head)
    )
}

pub(super) fn access(reader: &Reader) -> Result<ScopePredicate> {
    predicate(
        "t",
        &reader.scope,
        &ScopeColumns {
            visibility: Some(None),
            memory: Some(None),
            session: Some(Some("session_key")),
            source: Some(Some("source_id")),
            ..ScopeColumns::default()
        },
    )
}

pub(super) fn readable_head(
    tx: &mut Tx<'_>,
    reader: &Reader,
    agent: &str,
    session_key: &str,
) -> Result<Option<TranscriptHead>> {
    let access = access(reader)?;
    let mut args = vec![agent.into(), session_key.into()];
    args.extend(access.params);
    let rows = query(
        tx,
        &format!(
            "SELECT t.rowid AS rowid FROM session_transcripts t WHERE t.agent_id=? AND t.session_key=?{}",
            access.sql
        ),
        &args,
    )?;
    match rows.first("rowid").and_then(Value::as_i64) {
        Some(rowid) => head(tx, rowid),
        None => Ok(None),
    }
}

pub(super) fn head(tx: &mut Tx<'_>, rowid: i64) -> Result<Option<TranscriptHead>> {
    let rows = query(
        tx,
        &format!(
            "SELECT {} AS bytes,{} AS revision FROM session_transcripts t WHERE t.rowid=? AND {}",
            bytes("t"),
            revision("t"),
            readable("t")
        ),
        &[rowid.into()],
    )?;
    Ok(rows
        .first("revision")
        .and_then(Value::as_str)
        .map(|revision| TranscriptHead {
            rowid,
            bytes: super::count(&rows, "bytes"),
            revision: revision.to_owned(),
        }))
}

fn byte_position(value: u64) -> Result<i64> {
    i64::try_from(value).map_err(|_| Error::Invalid("Invalid transcript byte range".into()))
}

pub(super) fn page(
    tx: &mut Tx<'_>,
    head: &TranscriptHead,
    offset: u64,
    length: u64,
) -> Result<Vec<u8>> {
    let rows = query(
        tx,
        &format!(
            "SELECT CASE t.turn_storage WHEN 0 THEN COALESCE(substr(CAST(t.content AS BLOB),wanted.start+1,wanted.length),x'') ELSE COALESCE((SELECT substr(CAST(group_concat(body.content,'' ORDER BY size.first) AS BLOB),wanted.start+2-MIN(size.first),wanted.length) FROM (SELECT part.id,octet_length(part.content) AS bytes,SUM(octet_length(part.content)) OVER (ORDER BY part.position,part.part)-octet_length(part.content) AS first FROM session_transcript_turns part WHERE part.agent_id=t.agent_id AND part.session_key=t.session_key AND {}) size JOIN session_transcript_turns body ON body.id=size.id WHERE size.first<wanted.start+1+wanted.length AND size.first+size.bytes>wanted.start+1),x'') END AS body FROM session_transcripts t CROSS JOIN (SELECT ? AS start,? AS length) wanted WHERE t.rowid=? AND {} AND {}=?",
            visible_turn_sql("part", "t"),
            readable("t"),
            revision("t")
        ),
        &[
            byte_position(offset)?.into(),
            byte_position(length)?.into(),
            head.rowid.into(),
            head.revision.as_str().into(),
        ],
    )?;
    match rows.first("body") {
        Some(Value::Blob(body))
            if body.len() as u64 == length.min(head.bytes.saturating_sub(offset)) =>
        {
            Ok(body.clone())
        }
        _ => Err(Error::Invalid("Transcript changed while reading".into())),
    }
}

pub(super) fn imported_turns(
    tx: &mut Tx<'_>,
    head: &TranscriptHead,
    offset: u64,
    length: u64,
) -> Result<Vec<TranscriptExportTurn>> {
    let rows = query(
        tx,
        &format!(
            "SELECT role,first AS start FROM (SELECT part.role,part.part,SUM(octet_length(part.content)) OVER (ORDER BY part.position,part.part)-octet_length(part.content) AS first FROM session_transcripts t JOIN session_transcript_turns part ON part.agent_id=t.agent_id AND part.session_key=t.session_key WHERE t.rowid=? AND t.turn_storage=1 AND t.source_record_id IS NOT NULL AND {}) JOIN (SELECT ? AS page) WHERE part=0 AND (first>page OR page=0) AND first<=page+? ORDER BY first",
            visible_turn_sql("part", "t")
        ),
        &[
            head.rowid.into(),
            byte_position(offset)?.into(),
            byte_position(length)?.into(),
        ],
    )?;
    super::decode(&rows, &[])
}

pub(super) fn text(tx: &mut Tx<'_>, head: &TranscriptHead) -> Result<String> {
    let body = page(tx, head, 0, head.bytes)?;
    Ok(String::from_utf8(body)
        .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned()))
}

pub(super) fn start(tx: &mut Tx<'_>, head: &TranscriptHead, chars: usize) -> Result<String> {
    let body = page(tx, head, 0, (chars as u64 * 4).min(head.bytes))?;
    Ok(String::from_utf8_lossy(&body).chars().take(chars).collect())
}
