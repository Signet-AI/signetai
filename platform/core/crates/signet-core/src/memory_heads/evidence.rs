use std::collections::HashMap;
use std::sync::OnceLock;

use regex::{Captures, Regex};
use serde_json::Value as Json;

use crate::domain_types::HeadQuote;
use crate::executor::Tx;
use crate::isolation_content::redact_credentials;
use crate::isolation_contract::RequestedReach;
use crate::isolation_scope::ReadScope;
use crate::read_scope::{ScopeColumns, read_scope_sql};
use crate::{Error, Params, Result, Value};

use super::ecmascript_space;
use super::quotes::{contains_units, quote_units};
use super::transcript_json::{self, Json as TranscriptJson};

pub(crate) fn trim(value: &str) -> &str {
    value.trim_matches(ecmascript_space)
}

pub(crate) struct EvidenceSource {
    pub kind: &'static str,
    pub id: String,
}

struct Evidence {
    source: EvidenceSource,
    rendered: Rendered,
}

struct Rendered {
    text: String,
    transcript: bool,
}

impl Rendered {
    fn includes(&self, text: &str) -> bool {
        if !self.transcript || !self.text.contains(transcript_json::SURROGATE) {
            return self.text.contains(text);
        }
        let quote: Vec<u16> = text.encode_utf16().collect();
        quote.is_empty() || contains_units(transcript_json::units(&self.text, true), &quote)
    }

    fn contains(&self, quote: &HeadQuote, units: &[u16]) -> bool {
        if let HeadQuote::Text(text) = quote
            && (!self.transcript || !self.text.contains(transcript_json::SURROGATE))
        {
            return self.text.contains(trim(text));
        }
        contains_units(transcript_json::units(&self.text, self.transcript), units)
    }
}

#[derive(Default)]
pub(super) struct Cache {
    sources: HashMap<String, Option<EvidenceSource>>,
    rendered: HashMap<String, Rendered>,
}

impl Cache {
    pub(super) fn source(&self, reference: &str) -> Option<&EvidenceSource> {
        self.sources.get(reference).and_then(Option::as_ref)
    }
}
const MAX_CACHE_BYTES: usize = 16 * 1024 * 1024;
const MAX_CACHE_ENTRIES: usize = 128;
const REF_KINDS: [&str; 6] = [
    "memory",
    "artifact",
    "source",
    "transcript",
    "session",
    "summary",
];

pub(super) fn source_id_candidates(value: &str) -> Vec<String> {
    let raw = trim(value);
    let stripped = raw
        .split_once(':')
        .filter(|(kind, _)| REF_KINDS.contains(kind))
        .map_or(raw, |(_, rest)| rest);
    [raw.to_owned(), stripped.to_owned()]
        .into_iter()
        .filter(|id| !id.is_empty())
        .chain(REF_KINDS.map(|kind| format!("{kind}:{stripped}")))
        .collect()
}

fn source_ids(value: &str) -> Result<String> {
    serde_json::to_string(&source_id_candidates(value))
        .map_err(|err| Error::Invalid(err.to_string()))
}

fn normalize_body(text: &str) -> String {
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<&str> = text
        .split('\n')
        .map(|line| line.trim_end_matches([' ', '\t']))
        .collect();
    while lines.last() == Some(&"") {
        lines.pop();
    }
    lines.join("\n")
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Accept {
    Finished,
    Unfinished,
}

fn read_source(
    tx: &mut Tx<'_>,
    agent: &str,
    scope: &ReadScope,
    reference: &str,
    accept: Accept,
) -> Result<Option<Evidence>> {
    let Some((kind, suffix)) = trim(reference).split_once(':') else {
        return Ok(None);
    };
    let (kind, table, id, selected, condition, order) = match kind {
        "memory" => (
            "memory",
            "memories",
            "id",
            "source_type, evidence_meta, NULL AS external_id, (is_deleted=0 AND superseded_by IS NULL AND stale_at IS NULL) AS complete",
            "memory_kind='episodic' AND COALESCE(is_deleted,0)=0 AND visibility!='archived' AND scope IS NULL AND id IN (SELECT value FROM json_each(?))",
            "created_at DESC",
        ),
        "artifact" => (
            "artifact",
            "memory_artifacts",
            "source_path",
            "source_kind AS source_type, NULL AS evidence_meta, NULLIF(trim(source_id),'') AS external_id, ended_at IS NOT NULL AS complete",
            "COALESCE(is_deleted,0)=0 AND (source_path=? OR EXISTS(SELECT 1 FROM json_each(?) WHERE value IN (source_node_id, session_id, session_key, session_token)))",
            "captured_at DESC",
        ),
        "transcript" => (
            "transcript",
            "session_transcripts",
            "session_key",
            "'transcript' AS source_type, NULL AS evidence_meta, source_id AS external_id, completed_at IS NOT NULL AS complete",
            "s.turn_storage IN (0,1) AND session_key IN (SELECT value FROM json_each(?))",
            "COALESCE(completed_at,updated_at,created_at) DESC,created_at DESC",
        ),
        "summary" => (
            "summary",
            "session_summaries",
            "id",
            "source_type, NULL AS evidence_meta, NULL AS external_id, 1 AS complete",
            "depth=0 AND COALESCE(source_type,'summary') IN ('summary','compaction','checkpoint') AND EXISTS(SELECT 1 FROM json_each(?) WHERE value IN (s.id,s.source_ref))",
            "latest_at DESC",
        ),
        _ => return Ok(None),
    };
    let cols = ScopeColumns {
        visibility: if kind == "memory" { None } else { Some(None) },
        memory: Some((kind == "memory").then_some("id")),
        session: Some(Some(if kind == "memory" {
            "source_id"
        } else {
            "session_key"
        })),
        source: Some((kind != "summary").then_some("source_id")),
        ..ScopeColumns::default()
    };
    let predicate = read_scope_sql("s", scope, &cols)?;
    let (body, mut args) = match kind {
        "artifact" => {
            let session = read_scope_sql("copied", scope, &cols)?;
            (
                crate::transcript_sql::artifact_text("s", &session.sql),
                session.params,
            )
        }
        "transcript" => (crate::transcript_sql::text("s"), Vec::new()),
        _ => ("s.content".into(), Vec::new()),
    };
    args.push(agent.into());
    args.extend(predicate.params);
    if kind == "artifact" {
        args.push(suffix.into());
    }
    let ids = source_ids(if matches!(kind, "memory" | "artifact") {
        suffix
    } else {
        reference
    })?;
    args.push(ids.into());
    let rows = tx.query(&format!("SELECT s.{id} AS evidence_id,{body} AS content,{selected} FROM {table} s WHERE s.agent_id=?{} AND {condition} ORDER BY {order} LIMIT 1", predicate.sql), Params::Positional(&args))?;
    let finished = rows.first("complete").and_then(Value::as_i64) == Some(1);
    if accept == Accept::Finished && !finished {
        return Ok(None);
    }
    let field = |name| rows.first(name).and_then(Value::as_str);
    let (Some(id), Some(content)) = (field("evidence_id"), field("content")) else {
        return Ok(None);
    };
    let transcript = field("source_type") == Some("transcript");
    let mut text = if transcript {
        let copy;
        sanitize(
            if kind == "artifact" {
                copy = normalize_body(content);
                &copy
            } else {
                content
            },
            field("external_id").is_some_and(|v| kind != "artifact" || !trim(v).is_empty()),
        )?
    } else {
        content.to_owned()
    };
    if let Some(metadata) = field("evidence_meta").and_then(structured) {
        text.push('\n');
        if transcript {
            text.push_str(&metadata.replace(transcript_json::SURROGATE, transcript_json::ESCAPED));
        } else {
            text.push_str(&metadata);
        }
    }
    Ok(Some(Evidence {
        source: EvidenceSource {
            kind,
            id: id.into(),
        },
        rendered: Rendered {
            text: redact_credentials(&text)?,
            transcript,
        },
    }))
}

pub(crate) fn cited_source(
    tx: &mut Tx<'_>,
    agent: &str,
    scope: &ReadScope,
    reference: &str,
    quote: Option<&str>,
) -> Result<Option<(EvidenceSource, bool)>> {
    let scope = match scope.reach() {
        RequestedReach::Shared { agent_id } if !reference.starts_with("memory:") => scope
            .with_reach(RequestedReach::Own {
                agent_id: agent_id.clone(),
            }),
        _ => scope.clone(),
    };
    Ok(
        read_source(tx, agent, &scope, reference, Accept::Unfinished)?.map(|found| {
            let quoted = quote.is_none_or(|quote| found.rendered.includes(quote));
            (found.source, quoted)
        }),
    )
}

pub(crate) struct SourceOrigin {
    pub path: Option<String>,
    pub entry: String,
}

pub(crate) fn source_origin(
    tx: &mut Tx<'_>,
    agent: &str,
    reference: &str,
) -> Result<Option<SourceOrigin>> {
    const MEMORY: &str = "SELECT COALESCE(NULLIF(trim(source_path),''),NULLIF(trim(runtime_path),'')) AS path,COALESCE(source_id,id) AS entry
        FROM memories WHERE agent_id=?1 AND memory_kind='episodic' AND COALESCE(is_deleted,0)=0 AND visibility!='archived' AND scope IS NULL
        AND id IN (SELECT value FROM json_each(?2)) AND ?3 IS NOT NULL ORDER BY created_at DESC LIMIT 1";
    const ARTIFACT: &str = "SELECT source_path AS path,COALESCE(NULLIF(trim(source_id),''),source_node_id,session_key,session_id,session_token) AS entry
        FROM memory_artifacts WHERE agent_id=?1 AND COALESCE(is_deleted,0)=0
        AND (source_path=?3 OR EXISTS(SELECT 1 FROM json_each(?2) WHERE value IN (source_node_id,session_id,session_key,session_token))) ORDER BY captured_at DESC LIMIT 1";
    const TRANSCRIPT: &str = "SELECT CASE WHEN json_valid(source_meta_json) THEN NULLIF(trim(json_extract(source_meta_json,'$.managedPath')),'') END AS path,COALESCE(source_id,source_record_id,session_key) AS entry
        FROM session_transcripts WHERE agent_id=?1 AND turn_storage IN (0,1) AND session_key IN (SELECT value FROM json_each(?2)) AND ?3 IS NOT NULL
        ORDER BY COALESCE(completed_at,updated_at,created_at) DESC,created_at DESC LIMIT 1";
    let reference = trim(reference);
    let (tables, id) = match reference.split_once(':') {
        Some(("memory", id)) => (&[MEMORY][..], id),
        Some(("artifact" | "source", id)) => (&[ARTIFACT][..], id),
        Some(("transcript" | "session", _)) => (&[TRANSCRIPT][..], reference),
        Some(("summary", _)) => return Ok(None),
        _ => (&[MEMORY, ARTIFACT, TRANSCRIPT][..], reference),
    };
    for sql in tables {
        let args = [agent.into(), source_ids(id)?.into(), id.into()];
        let rows = tx.query(sql, Params::Positional(&args))?;
        let text = |name| rows.first(name).and_then(Value::as_str).map(str::to_owned);
        if let Some(entry) = text("entry") {
            return Ok(Some(SourceOrigin {
                path: text("path"),
                entry,
            }));
        }
    }
    Ok(None)
}

pub(super) fn quote_valid(
    tx: &mut Tx<'_>,
    agent: &str,
    scope: &ReadScope,
    reference: &str,
    quote: &HeadQuote,
    cache: &mut Cache,
) -> Result<Option<bool>> {
    let Some(units) = quote_units(quote) else {
        return Ok(None);
    };
    if !reference.split_once(':').is_some_and(|(kind, id)| {
        matches!(kind, "memory" | "artifact" | "transcript" | "summary")
            && !id.is_empty()
            && !id.contains(['\n', '\r', '\u{2028}', '\u{2029}'])
    }) {
        return Ok(None);
    }
    if let Some(rendered) = cache.rendered.get(reference) {
        return Ok(Some(rendered.contains(quote, &units)));
    }
    if cache.sources.get(reference).is_some_and(Option::is_none) {
        return Ok(Some(false));
    }
    let Some(Evidence { source, rendered }) =
        read_source(tx, agent, scope, reference, Accept::Finished)?
    else {
        cache.sources.insert(reference.into(), None);
        return Ok(Some(false));
    };
    let matches = rendered.contains(quote, &units);
    let bytes: usize = cache.rendered.values().map(|v| v.text.len()).sum();
    if cache.rendered.len() == MAX_CACHE_ENTRIES
        || bytes.saturating_add(rendered.text.len()) > MAX_CACHE_BYTES
    {
        cache.rendered.clear();
    }
    cache.sources.insert(reference.into(), Some(source));
    cache.rendered.insert(reference.into(), rendered);
    Ok(Some(matches))
}

fn structured(metadata: &str) -> Option<String> {
    let value: Json = serde_json::from_str(metadata).ok()?;
    let mut rows = Vec::<String>::new();
    let field = |row: &Json, key| {
        row.get(key)
            .and_then(Json::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    if let Some(entities) = value
        .get("entities")
        .and_then(Json::as_array)
        .filter(|items| !items.is_empty())
    {
        rows.push("structured_entities:".into());
        for row in entities {
            let (source, target, relation) = (
                field(row, "source"),
                field(row, "target"),
                field(row, "relationship"),
            );
            if !(source.is_empty() && target.is_empty() && relation.is_empty()) {
                let relation = if relation.is_empty() {
                    String::new()
                } else {
                    format!("[{relation}] ")
                };
                rows.push(trim(&format!("- {source} {relation}{target}")).into());
            }
        }
    }
    if let Some(aspects) = value
        .get("aspects")
        .and_then(Json::as_array)
        .filter(|items| !items.is_empty())
    {
        rows.push("structured_aspects:".into());
        for row in aspects {
            let (entity, aspect) = (field(row, "entityName"), field(row, "aspect"));
            if !(entity.is_empty() && aspect.is_empty()) {
                rows.push(trim(&format!("- {entity}/{aspect}")).into());
            }
        }
    }
    (!rows.is_empty()).then(|| format!("structured_evidence:\n{}", rows.join("\n")))
}

fn transcript_string<'a>(value: TranscriptJson<'a>, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(TranscriptJson::text)
        .map(trim)
        .filter(|s| !s.is_empty())
}

fn first<'a>(value: TranscriptJson<'a>, keys: &[&str]) -> Option<TranscriptJson<'a>> {
    keys.iter()
        .find_map(|key| value.get(key).filter(|entry| !entry.is_null()))
}

fn first_string<'a>(value: TranscriptJson<'a>, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|key| transcript_string(value, key))
}

fn has_type(record: TranscriptJson<'_>, tags: &[&str]) -> bool {
    transcript_string(record, "type").is_some_and(|name| {
        let name = name.to_lowercase();
        tags.iter().any(|tag| name.contains(tag))
    })
}

fn reasoning(record: TranscriptJson<'_>) -> bool {
    let role = transcript_string(record, "role")
        .unwrap_or_default()
        .to_lowercase();
    let empty = record
        .get("content")
        .is_none_or(|v| v.is_null() || v.text().is_some_and(|s| trim(s).is_empty()));
    has_type(
        record,
        &[
            "analysis",
            "thought",
            "thinking",
            "reasoning",
            "redacted_thinking",
        ],
    ) || matches!(role.as_str(), "reasoning" | "thinking")
        || (role == "assistant"
            && empty
            && ["reasoning", "reasoning_content", "thinking"]
                .iter()
                .any(|key| record.get(key).is_some()))
        || record.get("thought").is_some_and(TranscriptJson::is_true)
}

fn tool_result(record: TranscriptJson<'_>) -> bool {
    let mut cursor = Some(record);
    while let Some(record) = cursor {
        if has_type(
            record,
            &[
                "tool_result",
                "tool_response",
                "function_call_output",
                "function_result",
                "tool_output",
                "tool_return",
            ],
        ) || transcript_string(record, "role")
            .is_some_and(|r| matches!(r.to_lowercase().as_str(), "tool" | "function"))
        {
            return true;
        }
        cursor = record.get("payload").filter(|v| v.is_object());
    }
    false
}

fn tool_call(record: TranscriptJson<'_>) -> bool {
    has_type(
        record,
        &["tool_use", "tool_call", "function_call", "function_calling"],
    )
}

fn marker(record: TranscriptJson<'_>) -> String {
    let mut cursor = record;
    let name = loop {
        if let Some(name) = cursor
            .get("function")
            .and_then(|v| transcript_string(v, "name"))
            .or_else(|| {
                first_string(
                    cursor,
                    &["name", "tool", "tool_name", "toolName", "recipient_name"],
                )
            })
        {
            break name;
        }
        let next = cursor
            .get("item")
            .filter(|v| v.is_object())
            .or_else(|| cursor.get("payload").filter(|v| v.is_object()));
        let Some(next) = next else {
            break "tool";
        };
        cursor = next;
    };
    format!("[tool call: {name}]")
}

fn block_text(value: TranscriptJson<'_>) -> Option<String> {
    if let Some(text) = value.text() {
        return (!trim(text).is_empty()).then(|| trim(text).into());
    }
    if !value.is_object() || reasoning(value) || tool_result(value) {
        return None;
    }
    if tool_call(value) {
        return Some(marker(value));
    }
    first_string(value, &["text", "input_text", "content"]).map(str::to_owned)
}

fn transcript_line(record: TranscriptJson<'_>, preserve_authors: bool) -> (Vec<String>, bool) {
    if !record.is_object() {
        return (vec![], false);
    }
    let item = first(record, &["item", "message", "payload"])
        .filter(|v| v.is_object())
        .unwrap_or(record);
    if [record, item]
        .into_iter()
        .any(|value| reasoning(value) || tool_result(value))
    {
        return (vec![], true);
    }
    if tool_call(item) || tool_call(record) {
        return (vec![marker(item)], false);
    }
    let content = first(item, &["content", "text", "message"]);
    let excluded = item
        .get("content")
        .and_then(TranscriptJson::array)
        .is_some_and(|mut items| {
            items.len() != 0
                && items.all(|entry| entry.is_object() && (reasoning(entry) || tool_result(entry)))
        });
    let mut text: Vec<_> = content.map_or_else(Vec::new, |value| {
        if let Some(blocks) = value.array() {
            blocks.filter_map(block_text).collect()
        } else {
            block_text(value).into_iter().collect()
        }
    });
    let role = transcript_string(item, "role")
        .or_else(|| transcript_string(record, "role"))
        .unwrap_or_default()
        .to_lowercase();
    let author = if preserve_authors {
        [
            item.get("author"),
            record.get("author"),
            item.get("speaker"),
            record.get("speaker"),
        ]
        .into_iter()
        .flatten()
        .find(|author| !author.is_null())
        .and_then(|author| {
            author
                .text()
                .map(trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    first_string(author, &["displayName", "display_name", "name", "username"])
                })
        })
    } else {
        None
    };
    let label = author.or(match role.as_str() {
        "user" => Some("User"),
        "assistant" => Some("Assistant"),
        "reasoning" => Some("Assistant reasoning"),
        _ => None,
    });
    if let Some(label) = label {
        for text in &mut text {
            *text = format!("{label}: {text}");
        }
    }
    if let Some(calls) = first(item, &["tool_calls", "toolCalls", "calls"]) {
        if let Some(calls) = calls.array() {
            text.extend(calls.filter(|c| c.is_object()).map(marker));
        } else if calls.is_object() {
            text.push(marker(calls));
        }
    }
    if let Some(call) = item.get("function_call").filter(|v| v.is_object()) {
        text.push(marker(call));
    }
    (text, excluded)
}

const SPACE: &str = r"[\x09-\x0d\x20\u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
const PATTERNS: [&str; 11] = [
    r"<(?i-u:(?:antml:)?(?:think|thinking|reasoning|analysis|redacted_thinking)\b)[^>]*>[\s\S]*?</(?i-u:(?:antml:)?(?:think|thinking|reasoning|analysis|redacted_thinking))>",
    r"<(?i-u:(?:antml:)?(?:tool_result|tool_output|function_result|function_output|tool_response))>[\s\S]*?</(?i-u:(?:antml:)?(?:tool_result|tool_output|function_result|function_output|tool_response))>",
    r"<(?i-u:antml:invoke|(?:antml:)?(?:tool_call|tool_use|function_call))(?:%SPACE%+([^>]*))?>[\s\S]*?</(?i-u:antml:invoke|(?:antml:)?(?:tool_call|tool_use|function_call))>",
    r#"(?i-u:name|tool)=["']([^"']+)["']"#,
    r"^(?i-u:tool|function)%SPACE%*:",
    r"^(?i-u:user|human|assistant|system|developer)%SPACE%*:",
    r"^(?:(?i-u:assistant)%SPACE%+)?(?i-u:reasoning|thinking|thought|analysis)%SPACE%*:",
    r"^(?i-u:(?:tool[_ -]?(?:output|result)|function[_ -]?(?:output|result)|<tool_result|<tool_response)\b)",
    r"^(?i-u:(?:tool[_ -]?(?:call|use)|function[_ -]?call)\b)",
    r"\n{3,}",
    r"(?:%SPACE%|[\[({])[^\r\n\u{2028}\u{2029}]*$",
];

fn plain(text: &str) -> Result<String> {
    static COMPILED: OnceLock<std::result::Result<Vec<Regex>, String>> = OnceLock::new();
    let re = COMPILED
        .get_or_init(|| {
            PATTERNS
                .into_iter()
                .map(|pattern| Regex::new(&pattern.replace("%SPACE%", SPACE)))
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(|e| Error::Invalid(e.clone()))?;
    let raw = re[0].replace_all(text, "");
    let raw = re[1].replace_all(&raw, "");
    let raw = re[2].replace_all(&raw, |capture: &Captures<'_>| {
        let name = capture
            .get(1)
            .and_then(|attrs| re[3].captures(attrs.as_str()))
            .and_then(|caps| caps.get(1))
            .map_or("tool", |v| v.as_str());
        format!("[tool call: {name}]")
    });
    let mut kept = Vec::new();
    let mut omitting = false;
    for line in raw.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let value = trim(line);
        if re[5].is_match(value) {
            omitting = false;
        }
        if [4, 6, 7].into_iter().any(|idx| re[idx].is_match(value)) {
            omitting = true;
            continue;
        }
        if omitting {
            continue;
        }
        if re[8].is_match(value) {
            let name = value
                .split([':', '='])
                .nth(1)
                .map(trim)
                .filter(|v| !v.is_empty())
                .unwrap_or("tool");
            let name = re[10].replace(name, "");
            kept.push(format!("[tool call: {name}]"));
        } else {
            kept.push(line.into());
        }
    }
    Ok(trim(&re[9].replace_all(&kept.join("\n"), "\n\n")).into())
}

fn sanitize(content: &str, preserve_authors: bool) -> Result<String> {
    let mut all_json = true;
    let mut json = Vec::new();
    let mut mixed = Vec::new();
    for line in content.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let value = trim(line);
        if value.is_empty() {
            mixed.push(line.into());
            continue;
        }
        match transcript_json::parse(value) {
            Some(parsed) => {
                let (rendered, excluded) = transcript_line(parsed.root(), preserve_authors);
                if rendered.is_empty() && !excluded {
                    mixed.push(line.replace(transcript_json::SURROGATE, transcript_json::ESCAPED));
                } else {
                    json.extend(rendered.iter().cloned());
                    mixed.extend(rendered);
                }
            }
            None => {
                all_json = false;
                mixed.push(line.replace(transcript_json::SURROGATE, transcript_json::ESCAPED));
            }
        }
    }
    if all_json && !json.is_empty() {
        return Ok(trim(&json.join("\n")).into());
    }
    plain(&mixed.join("\n"))
}
