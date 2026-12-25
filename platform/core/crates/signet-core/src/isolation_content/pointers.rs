use std::collections::{BTreeMap, BTreeSet};

use super::Reader;
use super::memory::{pointer_key, pointer_readable};
use crate::executor::Tx;
use crate::isolation_contract::{
    ContentRedactPointersRequest, JsonValue, MAX_POINTER_DEPTH, MAX_POINTER_REFERENCES,
    PointerKind, PointerReference, ProjectedValue, RedactedValue,
};
use crate::{Error, Result};

const INTERNAL_FIELDS: [&str; 11] = [
    "compartment_id",
    "compartmentId",
    "content_hash",
    "contentHash",
    "normalized_content",
    "normalizedContent",
    "vector_clock",
    "vectorClock",
    "idempotency_key",
    "idempotencyKey",
    "rowid",
];

const ORGANIZATION_FIELDS: [&str; 9] = [
    "compartment_id",
    "content_hash",
    "normalized_content",
    "vector_clock",
    "idempotency_key",
    "idempotencyKey",
    "rowid",
    "author_user_id",
    "speaker_user_id",
];

const MEMORY_KEYS: [&str; 19] = [
    "supersededBy",
    "previousSupersededBy",
    "duplicateOf",
    "superseded_by",
    "supersedes",
    "memoryId",
    "memory_id",
    "parentId",
    "parent_id",
    "childId",
    "child_id",
    "linkedMemoryId",
    "parentMemoryId",
    "derivedMemoryId",
    "derivedSourceId",
    "source_memory_id",
    "target_memory_id",
    "derivedFrom",
    "derived_from",
];

const SESSION_KEYS: [&str; 4] = ["sessionId", "session_id", "sessionKey", "session_key"];

fn derived_fields(key: &str) -> &'static [&'static str] {
    match key {
        "supersedes" => &["supersededAt", "supersededReason", "detachedRecordId"],
        "supersededBy" => &["supersededAt", "supersededReason"],
        "superseded_by" => &["superseded_at", "superseded_reason"],
        "mergedFrom" => &["mergedTags"],
        _ => &[],
    }
}

fn nested() -> Error {
    Error::LimitExceeded("Pointer nesting limit exceeded".into())
}

fn public(value: &JsonValue, depth: u32) -> Result<JsonValue> {
    if depth > MAX_POINTER_DEPTH {
        return Err(nested());
    }
    Ok(match value {
        JsonValue::Array(items) => JsonValue::Array(
            items
                .iter()
                .map(|item| public(item, depth + 1))
                .collect::<Result<_>>()?,
        ),
        JsonValue::Object(fields) => {
            let mut out = BTreeMap::new();
            for (key, item) in fields {
                if INTERNAL_FIELDS.contains(&key.as_str())
                    || (key == "id" && matches!(item, JsonValue::Number(_)))
                {
                    continue;
                }
                out.insert(key.clone(), public(item, depth + 1)?);
            }
            JsonValue::Object(out)
        }
        scalar => scalar.clone(),
    })
}

pub fn public_value(value: &JsonValue, organization_mode: bool) -> Result<ProjectedValue> {
    Ok(ProjectedValue {
        value: if organization_mode {
            public(value, 0)?
        } else {
            value.clone()
        },
        complete: true,
    })
}

fn text(value: &JsonValue) -> Option<&str> {
    match value {
        JsonValue::Text(text) => Some(text),
        _ => None,
    }
}

fn reference(
    key: &str,
    value: &JsonValue,
    record: &BTreeMap<String, JsonValue>,
) -> Option<PointerReference> {
    let value = text(value).filter(|v| !v.is_empty())?;
    let has = |name: &str| record.contains_key(name);
    let source_key = key == "source_id" || key == "sourceId";
    if source_key && (has("source_kind") || has("sourceKind")) {
        return None;
    }
    let session_key = SESSION_KEYS.contains(&key);
    if session_key
        && (has("agent_id") || has("agentId"))
        && (has("digest")
            || has("depth")
            || has("memories_recalled")
            || has("speakerUserId")
            || record.get("id").and_then(text) == Some(value))
    {
        return None;
    }
    let make = |kind: PointerKind, id: &str| {
        Some(PointerReference {
            kind,
            id: id.to_owned(),
        })
    };
    if MEMORY_KEYS.contains(&key) {
        return make(PointerKind::Memory, value);
    }
    if key == "source_node_id" || key == "sourceNodeId" {
        return make(PointerKind::Summary, value);
    }
    if session_key {
        return make(PointerKind::Session, value);
    }
    if key == "sourceRef" || key == "source_ref" {
        for (prefix, kind) in [
            ("memory:", PointerKind::Memory),
            ("session:", PointerKind::Session),
            ("summary:", PointerKind::Summary),
            ("artifact:", PointerKind::Artifact),
            ("document:", PointerKind::Document),
        ] {
            if let Some(id) = value.strip_prefix(prefix) {
                return make(kind, id);
            }
        }
    }
    if source_key {
        let kind = match record.get("sourceType") {
            Some(JsonValue::Null) | None => record.get("source_type"),
            found => found,
        }
        .and_then(text);
        match kind {
            Some(kind) if kind.starts_with("session") => return make(PointerKind::Session, value),
            Some("memory" | "aggregate-recall") => return make(PointerKind::Memory, value),
            Some("document") => return make(PointerKind::Document, value),
            _ => {}
        }
    }
    None
}

struct Collected {
    order: Vec<String>,
    refs: BTreeMap<String, PointerReference>,
    organization_mode: bool,
    needs_projection: bool,
}

impl Collected {
    fn add(&mut self, reference: PointerReference) {
        let key = pointer_key(&reference);
        if !self.refs.contains_key(&key) {
            self.order.push(key.clone());
        }
        self.refs.insert(key, reference);
    }
}

fn collect(node: &JsonValue, depth: u32, metadata: bool, found: &mut Collected) -> Result<()> {
    if depth > MAX_POINTER_DEPTH {
        return Err(nested());
    }
    match node {
        JsonValue::Text(value) if metadata => found.add(PointerReference {
            kind: PointerKind::MemoryValue,
            id: value.clone(),
        }),
        JsonValue::Array(items) => {
            for item in items {
                collect(item, depth + 1, metadata, found)?;
            }
        }
        JsonValue::Object(record) => {
            for (key, item) in record {
                if !found.needs_projection {
                    found.needs_projection = (found.organization_mode
                        && ORGANIZATION_FIELDS.contains(&key.as_str()))
                        || (matches!(item, JsonValue::Null)
                            && derived_fields(key)
                                .iter()
                                .any(|field| record.contains_key(*field)));
                }
                if let Some(reference) = reference(key, item, record) {
                    found.add(reference);
                }
                collect(item, depth + 1, metadata || key == "metadata", found)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn apply(
    node: &JsonValue,
    metadata: bool,
    allowed: &BTreeSet<String>,
    organization_mode: bool,
) -> (JsonValue, bool) {
    match node {
        JsonValue::Text(value)
            if metadata && !allowed.contains(&format!("memory_value:{value}")) =>
        {
            (JsonValue::Null, true)
        }
        JsonValue::Array(items) => {
            let mut redacted = false;
            let values = items
                .iter()
                .map(|item| {
                    let (value, hidden) = apply(item, metadata, allowed, organization_mode);
                    redacted |= hidden;
                    value
                })
                .collect();
            (JsonValue::Array(values), redacted)
        }
        JsonValue::Object(record) => {
            let mut redacted = false;
            let mut derived: BTreeSet<&str> = BTreeSet::new();
            let mut out = BTreeMap::new();
            for (key, item) in record {
                if organization_mode && ORGANIZATION_FIELDS.contains(&key.as_str()) {
                    continue;
                }
                let (value, hidden) = match reference(key, item, record) {
                    Some(reference) if !allowed.contains(&pointer_key(&reference)) => {
                        (JsonValue::Null, true)
                    }
                    _ => apply(
                        item,
                        metadata || key == "metadata",
                        allowed,
                        organization_mode,
                    ),
                };
                if hidden || matches!(value, JsonValue::Null) {
                    derived.extend(derived_fields(key));
                }
                redacted |= hidden;
                out.insert(key.clone(), value);
            }
            for field in derived {
                if let Some(value) = out.get_mut(field) {
                    *value = JsonValue::Null;
                }
            }
            if redacted && let Some(reason) = out.get_mut("reason") {
                *reason = JsonValue::Null;
            }
            (JsonValue::Object(out), redacted)
        }
        scalar => (scalar.clone(), false),
    }
}

fn collected(value: &JsonValue, organization_mode: bool) -> Result<Collected> {
    let mut found = Collected {
        order: Vec::new(),
        refs: BTreeMap::new(),
        organization_mode,
        needs_projection: false,
    };
    collect(value, 0, false, &mut found)?;
    Ok(found)
}

fn redacted(input: &JsonValue, (value, redacted): (JsonValue, bool)) -> RedactedValue {
    RedactedValue {
        value: (value != *input).then_some(value),
        complete: !redacted,
    }
}

fn project_unreferenced(value: &JsonValue, found: &Collected) -> RedactedValue {
    if !found.needs_projection {
        return RedactedValue {
            value: None,
            complete: true,
        };
    }
    redacted(
        value,
        apply(value, false, &BTreeSet::new(), found.organization_mode),
    )
}

pub fn redact_unreferenced(
    value: &JsonValue,
    organization_mode: bool,
) -> Result<Option<RedactedValue>> {
    let found = collected(value, organization_mode)?;
    Ok(found
        .order
        .is_empty()
        .then(|| project_unreferenced(value, &found)))
}

fn readable_reference(
    tx: &mut Tx<'_>,
    reader: &Reader,
    reference: &PointerReference,
    escaped: bool,
) -> Result<bool> {
    const ESCAPE: char = '\u{10ffff}';
    if !escaped || !reference.id.contains(ESCAPE) {
        return pointer_readable(tx, &reader.scope, reference);
    }
    let mut id = String::with_capacity(reference.id.len());
    let mut chars = reference.id.chars().peekable();
    while let Some(ch) = chars.next() {
        let ch = if ch == ESCAPE {
            chars
                .next_if(|next| matches!(*next, ESCAPE | '\u{e000}'..='\u{e7ff}'))
                .filter(|next| *next != ESCAPE)
                .map_or(ESCAPE, |_| char::REPLACEMENT_CHARACTER)
        } else {
            ch
        };
        id.push(ch);
    }
    pointer_readable(
        tx,
        &reader.scope,
        &PointerReference {
            kind: reference.kind,
            id,
        },
    )
}

pub fn redact(
    tx: &mut Tx<'_>,
    request: &ContentRedactPointersRequest,
    escaped_utf16: bool,
) -> Result<RedactedValue> {
    let value = &request.value;
    let organization_mode = request.organization_mode;
    let found = collected(value, organization_mode)?;
    if found.order.is_empty() {
        return Ok(project_unreferenced(value, &found));
    }
    if found.order.len() > MAX_POINTER_REFERENCES {
        return Err(Error::LimitExceeded(
            "Pointer admission limit exceeded".into(),
        ));
    }
    let reader = Reader::resolve(tx, &request.reader)?;
    let mut allowed = BTreeSet::new();
    for key in &found.order {
        if let Some(reference) = found.refs.get(key)
            && readable_reference(tx, &reader, reference, escaped_utf16)?
        {
            allowed.insert(key.clone());
        }
    }
    Ok(redacted(
        value,
        apply(value, false, &allowed, organization_mode),
    ))
}
