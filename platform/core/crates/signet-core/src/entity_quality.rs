use crate::memory_heads::ecmascript_space;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

const CONCRETE_ENTITY_TYPES: &[&str] = &[
    "person",
    "organization",
    "project",
    "product",
    "system",
    "tool",
    "artifact",
    "document",
    "source",
    "place",
    "event",
];

const ABSTRACT_OR_OPERATIONAL_TYPES: &[&str] = &[
    "concept",
    "task",
    "skill",
    "agent",
    "policy",
    "action",
    "workflow",
    "object_type",
    "interface",
    "observation",
    "claim_slot",
    "claim_value",
    "chunk_group",
];

const GENERIC_CANONICAL_NAMES: &[&str] = &[
    "a",
    "an",
    "and",
    "are",
    "author",
    "because",
    "being",
    "but",
    "can",
    "current",
    "current work",
    "did",
    "do",
    "does",
    "for",
    "from",
    "had",
    "has",
    "have",
    "he",
    "her",
    "him",
    "his",
    "i",
    "in",
    "intent",
    "is",
    "it",
    "its",
    "let",
    "of",
    "on",
    "or",
    "pending tasks",
    "primary request",
    "read",
    "recipient",
    "result",
    "sender",
    "she",
    "someone",
    "status",
    "summary",
    "that",
    "the",
    "their",
    "them",
    "they",
    "this",
    "to",
    "understand",
    "update",
    "want",
    "was",
    "we",
    "we're",
    "were",
    "with",
    "write",
    "you",
    "your",
];

const METADATA_LABELS: &[&str] = &[
    "assistant",
    "author",
    "current work",
    "intent",
    "pending tasks",
    "primary request",
    "recipient",
    "sender",
    "system",
    "user",
];

const DISCOURSE_WORDS: &[&str] = &[
    "because",
    "despite",
    "however",
    "let",
    "once",
    "read",
    "summary",
    "understand",
    "want",
    "write",
];

const ROLES: &[&str] = &[
    "user",
    "assistant",
    "system",
    "sender",
    "recipient",
    "author",
];

const EVENT_SIGNAL: &str = r"(?-u:\b)(?:(?i-u:announce(?:d|ment)?|created|decided|deployed|digest|installed|launched|meeting|merged|published|released|started|stopped|updated|[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{1,2}:[0-9]{2}|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|today|yesterday)|(?i-u:last)[\x09-\x0d\x20\u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+(?i-u:night|week|month|year|daily))(?-u:\b)";

pub(crate) fn lowercase_words(value: &str) -> String {
    value
        .to_lowercase()
        .split(ecmascript_space)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn normalize_entity_name(value: &str) -> String {
    static PUNCTUATION: OnceLock<Regex> = OnceLock::new();
    let punctuation = PUNCTUATION.get_or_init(|| {
        Regex::new(r"^[\p{P}\p{S}]+|[\p{P}\p{S}]+$").expect("static punctuation pattern")
    });
    let normalized = value
        .trim_matches(ecmascript_space)
        .replace(['“', '”'], "\"")
        .replace(['‘', '’'], "'");
    lowercase_words(&punctuation.replace_all(&normalized, ""))
}

fn separator(character: char) -> bool {
    character == '-' || ecmascript_space(character)
}

fn normalize_entity_type(value: &str) -> String {
    let mut normalized = String::with_capacity(value.len());
    let mut separated = false;
    for character in value.trim_matches(ecmascript_space).to_lowercase().chars() {
        if !separator(character) {
            normalized.push(character);
        } else if !separated {
            normalized.push('_');
        }
        separated = separator(character);
    }
    normalized
}

fn has_role_prefix(name: &str) -> bool {
    ROLES.iter().any(|role| {
        name.split_at_checked(role.len())
            .is_some_and(|(prefix, rest)| {
                prefix.eq_ignore_ascii_case(role)
                    && rest.starts_with(|next| next == ':' || separator(next))
            })
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
pub struct EntityQualityResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub reason: Option<EntityQualityReason>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum EntityQualityReason {
    TooShort,
    PunctuationOnly,
    NumericOnly,
    GenericOrScaffoldingName,
    MetadataRole,
    DiscourseFragment,
    RolePrefixedScaffolding,
    NonConcreteEntityType,
    UnknownEntityType,
    EventWithoutTimeOrEventSignal,
}

pub fn classify_entity_quality(name: &str, entity_type: Option<&str>) -> EntityQualityResult {
    let reason = quality_reason(name, entity_type.unwrap_or_default());
    EntityQualityResult {
        ok: reason.is_none(),
        reason,
    }
}

fn quality_reason(name: &str, entity_type: &str) -> Option<EntityQualityReason> {
    use EntityQualityReason::*;
    let canonical = normalize_entity_name(name);
    let normalized_type = normalize_entity_type(entity_type);
    let concrete = CONCRETE_ENTITY_TYPES.contains(&normalized_type.as_str());
    let name = name.trim_matches(ecmascript_space);
    if canonical.is_empty() {
        return Some(if name.is_empty() {
            TooShort
        } else {
            PunctuationOnly
        });
    }
    if canonical.bytes().all(|byte| byte.is_ascii_digit()) {
        return Some(NumericOnly);
    }
    if GENERIC_CANONICAL_NAMES.contains(&canonical.as_str()) {
        return Some(GenericOrScaffoldingName);
    }
    if METADATA_LABELS.contains(&canonical.as_str())
        && !(canonical == "user" && normalized_type == "person")
    {
        return Some(MetadataRole);
    }
    if DISCOURSE_WORDS.contains(&canonical.as_str()) {
        return Some(DiscourseFragment);
    }
    if has_role_prefix(name) {
        return Some(RolePrefixedScaffolding);
    }
    if !concrete && canonical.encode_utf16().count() < 4 {
        return Some(TooShort);
    }
    match normalized_type.as_str() {
        "" | "extracted" | "unknown" => return None,
        kind if !concrete => {
            return Some(if ABSTRACT_OR_OPERATIONAL_TYPES.contains(&kind) {
                NonConcreteEntityType
            } else {
                UnknownEntityType
            });
        }
        "event" => {
            static SIGNAL: OnceLock<Regex> = OnceLock::new();
            let signal =
                SIGNAL.get_or_init(|| Regex::new(EVENT_SIGNAL).expect("static event pattern"));
            if !signal.is_match(name) {
                return Some(EventWithoutTimeOrEventSignal);
            }
        }
        _ => {}
    }
    None
}
