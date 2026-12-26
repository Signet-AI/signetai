mod credentials;
mod evidence;
mod memory;
mod named;
mod pointers;
mod telemetry;

use serde::de::DeserializeOwned;

use crate::executor::Tx;
use crate::isolation_authorization::{Authority, require_principal_in_tx};
use crate::isolation_contract::{
    ContentPublicResponseRequest, ContentRead, ContentReadRequest, ContentReadResponse,
    ContentRedactPointersRequest, ProjectedValue, ProjectionQuery, ProjectionRowsResponse,
    ReaderInput, RedactedValue, RequestedReach, ScopeFingerprint,
};
use crate::isolation_relabel::{RelabelQuery, require_relabel_settled};
use crate::isolation_scope::{ReadScope, resolve_scope_in_tx};
use crate::read_scope::{ScopeColumns, ScopePredicate, read_scope_sql};
use crate::{Error, Params, Result, Rows, Value};

pub use credentials::redact_credentials;
pub use evidence::{
    SnapshotQuery, dreaming_reviewed_in_tx, recheck_export_rows_in_tx, source_snapshot_in_tx,
};
pub use telemetry::{BlackboxQuery, blackbox_in_tx, timeline_in_tx};

pub(crate) struct Reader {
    pub scope: ReadScope,
    pub authority: Authority,
}

impl Reader {
    pub fn resolve(tx: &mut Tx<'_>, input: &ReaderInput) -> Result<Self> {
        let authority = require_principal_in_tx(tx, &input.principal, Some(&input.now))?;
        let scope = resolve_scope_in_tx(tx, &authority, input)?;
        Ok(Self { scope, authority })
    }

    fn require_settled(&self, tx: &mut Tx<'_>, input: &ReaderInput) -> Result<()> {
        require_relabel_settled(tx, &self.authority, input, RelabelQuery::default())
    }

    pub fn audience(&self) -> Option<Option<&str>> {
        self.authority.audience_user()
    }

    pub fn reach_agent(&self) -> Option<&str> {
        match self.scope.reach() {
            RequestedReach::All => None,
            RequestedReach::Own { agent_id }
            | RequestedReach::Shared { agent_id }
            | RequestedReach::Group { agent_id, .. } => Some(agent_id),
        }
    }

    pub fn fingerprint(&self, tx: &mut Tx<'_>) -> Result<ScopeFingerprint> {
        crate::isolation_scope::reader_scope_fingerprint_in_tx(tx, &self.authority, &self.scope)
    }
}

pub(crate) fn query(tx: &mut Tx<'_>, sql: &str, args: &[Value]) -> Result<Rows> {
    tx.query(sql, Params::Positional(args))
}

pub(crate) fn predicate(
    alias: &str,
    scope: &ReadScope,
    cols: &ScopeColumns<'_>,
) -> Result<ScopePredicate> {
    read_scope_sql(alias, scope, cols)
}

pub(crate) fn marks(count: usize) -> String {
    vec!["?"; count].join(",")
}

pub(crate) fn texts(values: &[String]) -> Vec<Value> {
    values.iter().map(|value| value.as_str().into()).collect()
}

pub(crate) fn json_text<T: serde::Serialize + ?Sized>(value: &T) -> Result<Value> {
    serde_json::to_string(value)
        .map(Value::Text)
        .map_err(|error| Error::Invalid(error.to_string()))
}

fn camel(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut upper = false;
    for c in name.chars() {
        if c == '_' && !out.is_empty() {
            upper = true;
        } else if upper {
            out.extend(c.to_uppercase());
            upper = false;
        } else {
            out.push(c);
        }
    }
    out
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02X}")).collect()
}

fn json_value(value: &Value) -> serde_json::Value {
    match value {
        Value::Null => serde_json::Value::Null,
        Value::Integer(v) => serde_json::Value::from(*v),
        Value::Real(v) => serde_json::Number::from_f64(*v)
            .map_or(serde_json::Value::Null, serde_json::Value::Number),
        Value::Text(v) => serde_json::Value::from(v.as_str()),
        Value::Blob(v) => serde_json::Value::from(hex(v)),
    }
}

pub(crate) fn object(
    rows: &Rows,
    index: usize,
    bools: &[&str],
) -> serde_json::Map<String, serde_json::Value> {
    rows.columns
        .iter()
        .zip(rows.rows[index].iter())
        .map(|(column, value)| {
            let value = match (bools.contains(&column.as_str()), value) {
                (true, Value::Integer(v)) => serde_json::Value::Bool(*v != 0),
                (_, value) => json_value(value),
            };
            (camel(column), value)
        })
        .collect()
}

pub(crate) fn decode<T: DeserializeOwned>(rows: &Rows, bools: &[&str]) -> Result<Vec<T>> {
    (0..rows.len())
        .map(|index| {
            serde_json::from_value(serde_json::Value::Object(object(rows, index, bools)))
                .map_err(|error| Error::Invalid(format!("invalid content row: {error}")))
        })
        .collect()
}

pub(crate) fn decode_one<T: DeserializeOwned>(rows: &Rows, bools: &[&str]) -> Result<Option<T>> {
    Ok(decode(rows, bools)?.into_iter().next())
}

pub(crate) fn count(rows: &Rows, column: &str) -> u64 {
    match rows.first(column) {
        Some(Value::Integer(v)) => u64::try_from(*v).unwrap_or(0),
        _ => 0,
    }
}

pub(crate) fn table_exists(tx: &mut Tx<'_>, name: &str) -> Result<bool> {
    Ok(!query(
        tx,
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
        &[name.into()],
    )?
    .is_empty())
}

pub(crate) fn limited(message: &str) -> Error {
    Error::LimitExceeded(message.into())
}

fn serves_content(read: &ContentRead) -> bool {
    !matches!(
        read,
        ContentRead::ResultAttribution { .. }
            | ContentRead::DreamPassReview { .. }
            | ContentRead::ReadablePointers { .. }
            | ContentRead::DedupeCompartment { .. }
            | ContentRead::ForgetCandidates { .. }
            | ContentRead::Shards { .. }
            | ContentRead::ImportFile { .. }
            | ContentRead::ImportBytes { .. }
            | ContentRead::SourceSnapshot { .. }
            | ContentRead::SourceAccess { .. }
            | ContentRead::DreamingReviewed {}
    )
}

pub fn content_read(tx: &mut Tx<'_>, request: &ContentReadRequest) -> Result<ContentReadResponse> {
    let reader = Reader::resolve(tx, &request.reader)?;
    if serves_content(&request.read) {
        reader.require_settled(tx, &request.reader)?;
    }
    match &request.read {
        ContentRead::FtsCandidates { .. }
        | ContentRead::SourceVectorCandidates { .. }
        | ContentRead::ResultAttribution { .. }
        | ContentRead::DreamPassReview { .. }
        | ContentRead::MemoryList { .. }
        | ContentRead::ReadablePointers { .. }
        | ContentRead::Continuity { .. }
        | ContentRead::DedupeCompartment { .. }
        | ContentRead::ForgetCandidates { .. }
        | ContentRead::ProjectionRows { .. }
        | ContentRead::Similar { .. }
        | ContentRead::Embeddings { .. }
        | ContentRead::Shards { .. } => memory::read(tx, &reader, &request.read),
        ContentRead::Timeline { .. }
        | ContentRead::BlackboxList { .. }
        | ContentRead::Blackbox { .. } => telemetry::read(tx, &reader, &request.read),
        ContentRead::ExportContent { .. }
        | ContentRead::ImportFile { .. }
        | ContentRead::ImportBytes { .. }
        | ContentRead::SourceSnapshot { .. }
        | ContentRead::SourceAccess { .. }
        | ContentRead::Documents { .. }
        | ContentRead::SummaryExpand { .. }
        | ContentRead::Transcripts { .. }
        | ContentRead::TranscriptFtsCandidates { .. }
        | ContentRead::Summaries { .. }
        | ContentRead::Checkpoints { .. }
        | ContentRead::Export { .. }
        | ContentRead::DreamingReviewed {} => evidence::read(tx, &reader, &request.read),
        named => named::read(tx, &reader, named),
    }
}

pub fn projection_rows_in_tx(
    tx: &mut Tx<'_>,
    reader: &ReaderInput,
    request: &ProjectionQuery,
) -> Result<ProjectionRowsResponse> {
    let reader = Reader::resolve(tx, reader)?;
    memory::projection_page(tx, &reader, request)
}

pub fn content_public_response(
    tx: &mut Tx<'_>,
    request: &ContentPublicResponseRequest,
) -> Result<ProjectedValue> {
    Reader::resolve(tx, &request.reader)?;
    pointers::public_value(&request.value, request.organization_mode)
}

pub fn content_redact_unreferenced(
    value: &crate::isolation_contract::JsonValue,
    organization_mode: bool,
) -> Result<Option<RedactedValue>> {
    pointers::redact_unreferenced(value, organization_mode)
}

pub fn content_redact_pointers(
    tx: &mut Tx<'_>,
    request: &ContentRedactPointersRequest,
    escaped_utf16: bool,
) -> Result<RedactedValue> {
    pointers::redact(tx, request, escaped_utf16)
}
