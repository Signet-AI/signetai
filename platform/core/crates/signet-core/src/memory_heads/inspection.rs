use std::collections::BTreeSet;
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value as Json;
use sha2::{Digest, Sha256};

use crate::domain_authority::Permit;
use crate::domain_contract::InspectMemoryHeadPayload;
use crate::domain_types::{HeadInspection, InspectedHeadStatus};
use crate::executor::Tx;
use crate::isolation_content::redact_credentials;
use crate::isolation_contract::{IsolationErrorCode, RequestedReach};
use crate::isolation_scope::{Compartments, ReadScope};
use crate::read_scope::{ScopeColumns, read_scope_sql};
use crate::{Error, Params, Result, Value};

use super::evidence::{Cache, quote_valid, source_id_candidates, trim};

const MAX_FILE_BYTES: usize = 262144;
const MAX_INSPECT_ENTRIES: usize = 1600;
const HEAD_COLUMNS: ScopeColumns<'static> = ScopeColumns {
    agent: None,
    compartment: None,
    project: None,
    visibility: Some(None),
    memory: Some(None),
    session: Some(None),
    source: Some(None),
    checkpoint: false,
    current: false,
    in_flight_jobs: None,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OwnerInput {
    agent_id: String,
    content: String,
    reach: RequestedReach,
    compartments: Option<Vec<i64>>,
    projects: Option<Vec<String>>,
    in_flight_user_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectionInput {
    agent_id: String,
    content: String,
    #[serde(default)]
    retirement: bool,
}

pub fn is_owner_projection(tx: &mut Tx<'_>, input: Json) -> Result<Json> {
    let input: ProjectionInput = super::revisions::decode(input)?;
    check_input(&input.agent_id, &input.content)?;
    if input.retirement {
        return Ok(Json::String(
            classify_retirement(tx, &input.agent_id, &input.content)?.into(),
        ));
    }
    let content = trim(&input.content);
    if revision_marker().is_match(content) {
        return Ok(Json::Bool(is_generated(tx, &input.agent_id, content)?));
    }
    Ok(Json::Bool(
        classify_retirement(tx, &input.agent_id, content)? == "owned",
    ))
}

#[derive(Serialize)]
struct OwnerResult {
    result: HeadInspection,
    dependencies: Vec<(String, String)>,
}

fn digest(text: &str) -> String {
    format!("{:x}", Sha256::digest(text))
}

fn marker(text: &str) -> Option<regex::Match<'_>> {
    static GENERATED: OnceLock<Regex> = OnceLock::new();
    GENERATED
        .get_or_init(|| {
            Regex::new(
                r"^<!-- (?:signet-generated-memory\b[^>]*|generated \d{4}-\d{2}-\d{2}[^>]*) -->",
            )
            .expect("fixed generated marker")
        })
        .find(text)
}

pub(super) fn check_input(agent: &str, text: &str) -> Result<()> {
    if agent.is_empty()
        || agent.starts_with('-')
        || !agent
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
    {
        return Err(Error::Invalid("Invalid memory head agentId".into()));
    }
    if text.len() > MAX_FILE_BYTES {
        return Err(Error::LimitExceeded(
            "Memory file exceeds inspection budget".into(),
        ));
    }
    Ok(())
}

fn revision_marker() -> &'static Regex {
    static REVISION: OnceLock<Regex> = OnceLock::new();
    REVISION.get_or_init(|| {
        Regex::new(r"^<!-- signet-generated-memory agent=([a-z0-9-]+) revision=(\d+);")
            .expect("fixed revision marker")
    })
}

fn classify_retirement(tx: &mut Tx<'_>, agent: &str, text: &str) -> Result<&'static str> {
    let text = trim(text);
    let Some(mark) = marker(text) else {
        return Ok(if text.starts_with("<!-- signet-generated-memory") {
            "uncertain"
        } else {
            "authored"
        });
    };
    let hash = digest(trim(&text[mark.end()..]));
    if let Some(fields) = revision_marker().captures(text) {
        let (Some(owner), Some(number)) = (fields.get(1), fields.get(2)) else {
            return Ok("uncertain");
        };
        if owner.as_str() != agent {
            return Ok("foreign");
        }
        let Ok(revision) = number.as_str().parse::<i64>() else {
            return Ok("uncertain");
        };
        let rows = tx.query("SELECT content,content_hash FROM memory_head_revisions WHERE agent_id=?1 AND revision=?2 AND compartment_id IS NULL
            UNION ALL SELECT content,content_hash FROM memory_md_heads WHERE agent_id=?1 AND revision=?2 LIMIT 2", Params::Positional(&[agent.into(),revision.into()]))?;
        for row in 0..rows.len() {
            if rows.value(row, "content_hash").and_then(Value::as_str) == Some(hash.as_str()) {
                return Ok("owned");
            }
            if let Some(body) = rows.value(row, "content").and_then(Value::as_str)
                && digest(trim(&redact_credentials(body)?)) == hash
            {
                return Ok("owned");
            }
        }
        return Ok("uncertain");
    }
    if mark.as_str().starts_with("<!-- generated ") && !tx.query(
        "SELECT 1 FROM memory_head_revisions WHERE agent_id=?1 AND content_hash=?2 AND compartment_id IS NULL
        UNION ALL SELECT 1 FROM memory_md_heads WHERE agent_id=?1 AND content_hash=?2 LIMIT 1",
        Params::Positional(&[agent.into(),hash.into()]),
    )?.is_empty() {
        return Ok("owned");
    }
    Ok("uncertain")
}

pub(super) fn is_generated(tx: &mut Tx<'_>, agent: &str, text: &str) -> Result<bool> {
    let text = trim(text);
    let generated = marker(text);
    let hash = digest(trim(generated.map_or(text, |m| &text[m.end()..])));
    if let Some(fields) = revision_marker().captures(text) {
        let (Some(owner), Some(number)) = (fields.get(1), fields.get(2)) else { return Ok(false); };
        if owner.as_str() != agent { return Ok(false); }
        if let Ok(revision) = number.as_str().parse::<i64>() {
            let rows = tx.query("SELECT content,content_hash FROM memory_head_revisions WHERE agent_id=? AND revision=? AND compartment_id IS NULL LIMIT 1", Params::Positional(&[agent.into(),revision.into()]))?;
            if !rows.is_empty() {
                if rows.first("content_hash").and_then(Value::as_str) == Some(hash.as_str()) { return Ok(true); }
                let Some(content) = rows.first("content").and_then(Value::as_str) else { return Ok(false); };
                return Ok(digest(&redact_credentials(content)?) == hash);
            }
        }
    } else if !tx.query("SELECT 1 FROM memory_head_revisions WHERE agent_id=?1 AND content_hash=?2 AND compartment_id IS NULL UNION ALL SELECT 1 FROM memory_md_heads WHERE agent_id=?1 AND content_hash=?2 LIMIT 1", Params::Positional(&[agent.into(),hash.into()]))?.is_empty() {
        return Ok(true);
    }
    Ok(generated.is_some())
}

fn authored_readable(tx: &mut Tx<'_>, agent: &str, scope: &ReadScope) -> Result<bool> {
    if scope.projects().is_some() {
        return Ok(false);
    }
    let label = tx.query("SELECT CASE WHEN labels.key IS NULL THEN NULL ELSE COALESCE(c.id,0) END AS compartment_id FROM (SELECT group_concat(classification_id) AS key FROM (SELECT classification_id FROM classification_assignments WHERE target_kind='agent' AND target_id=?1 AND agent_id=?1 ORDER BY classification_id)) labels LEFT JOIN compartments c ON c.key=labels.key",Params::Positional(&[agent.into()]))?;
    let filter = read_scope_sql("authored", scope, &HEAD_COLUMNS)?;
    let mut args = vec![
        agent.into(),
        label
            .first("compartment_id")
            .cloned()
            .unwrap_or(Value::Null),
    ];
    args.extend(filter.params);
    Ok(!tx
        .query(
            &format!(
                "SELECT 1 FROM (SELECT ? AS agent_id,? AS compartment_id) authored WHERE 1=1{}",
                filter.sql
            ),
            Params::Positional(&args),
        )?
        .is_empty())
}

fn support_ref(item: &Json) -> &str {
    item.get("source_ref")
        .and_then(Json::as_str)
        .or_else(|| item.get("sourceRef").and_then(Json::as_str))
        .unwrap_or_default()
}

fn body(
    tx: &mut Tx<'_>,
    agent: &str,
    revision: i64,
    scope: &ReadScope,
    restricted: bool,
) -> Result<(String, Vec<(String, String)>)> {
    if scope.projects().is_some() {
        return Ok((String::new(), Vec::new()));
    }
    let entry = read_scope_sql("h", scope, &HEAD_COLUMNS)?;
    let copy = read_scope_sql("e", scope, &HEAD_COLUMNS)?;
    let mut args = vec![agent.into()];
    let (revision_filter, ordering) = if restricted {
        (
            "e.revision=h.last_revision",
            "h.first_revision,e.ordinal,h.entry_id",
        )
    } else {
        args.push(revision.into());
        ("e.revision=?", "e.ordinal")
    };
    args.extend(entry.params);
    args.extend(copy.params);
    let rows = tx.query(&format!("SELECT h.canonical_text AS text,e.provenance_json AS support FROM memory_head_revision_entries e JOIN memory_head_entries h ON h.agent_id=e.agent_id AND h.entry_id=e.entry_id AND h.compartment_id IS e.compartment_id WHERE e.agent_id=? AND {revision_filter} AND e.operation IN ('add','update','retain') AND h.status='active'{}{} ORDER BY {ordering} LIMIT {}",entry.sql,copy.sql,MAX_INSPECT_ENTRIES+1),Params::Positional(&args))?;
    if rows.len() > MAX_INSPECT_ENTRIES {
        return Err(Error::LimitExceeded(
            "memory head inspection entries".into(),
        ));
    }
    let mut output = Vec::new();
    let mut dependencies = BTreeSet::new();
    let mut cache = Cache::default();
    for i in 0..rows.len() {
        let Some(text) = rows.value(i, "text").and_then(Value::as_str) else {
            continue;
        };
        if restricted {
            let Some(items) = rows
                .value(i, "support")
                .and_then(Value::as_str)
                .and_then(|s| serde_json::from_str::<Vec<Json>>(s).ok())
            else {
                continue;
            };
            if items.is_empty() {
                continue;
            }
            for item in &items {
                if let Some((kind, source)) = support_ref(item).split_once(':')
                    && matches!(kind, "memory" | "artifact" | "transcript" | "summary")
                {
                    dependencies.extend(
                        source_id_candidates(source)
                            .into_iter()
                            .map(|id| (kind.to_owned(), id)),
                    );
                }
            }
            let mut valid = true;
            for item in &items {
                let quote = item.get("quote").and_then(Json::as_str).unwrap_or_default();
                if quote_valid(tx, agent, scope, support_ref(item), quote, &mut cache)?
                    != Some(true)
                {
                    valid = false;
                    break;
                }
            }
            if !valid {
                continue;
            }
        }
        output.push(format!("- {}", trim(text)));
    }
    Ok((output.join("\n"), dependencies.into_iter().collect()))
}

fn inspect(tx: &mut Tx<'_>, agent: &str, file: &str, scope: &ReadScope) -> Result<OwnerResult> {
    check_input(agent, file)?;
    let scope = match scope.reach() {
        RequestedReach::Shared { agent_id } | RequestedReach::Group { agent_id, .. } => scope
            .with_reach(RequestedReach::Own {
                agent_id: agent_id.clone(),
            }),
        _ => scope.clone(),
    };
    let restricted = !matches!(scope.compartments(), Compartments::All);
    let generated = trim(file).is_empty()
        || (restricted && marker(trim(file)).is_some())
        || is_generated(tx, agent, file)?;
    let (status, content, dependencies) = if !generated {
        (
            InspectedHeadStatus::Authored,
            authored_readable(tx, agent, &scope)?.then(|| file.to_owned()),
            Vec::new(),
        )
    } else {
        let head = tx.query(
            "SELECT revision,content,is_current FROM memory_md_heads WHERE agent_id=?",
            Params::Positional(&[agent.into()]),
        )?;
        let revision = head
            .first("revision")
            .and_then(Value::as_i64)
            .unwrap_or_default();
        let current = head.first("is_current").and_then(Value::as_i64) == Some(1);
        if restricted && revision > 0 || current {
            let (content, dependencies) = body(tx, agent, revision, &scope, restricted)?;
            if restricted
                && scope.projects().is_none()
                && content.is_empty()
                && head
                    .first("content")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
            {
                (InspectedHeadStatus::Stale, None, dependencies)
            } else {
                (InspectedHeadStatus::Current, Some(content), dependencies)
            }
        } else {
            (InspectedHeadStatus::Stale, None, Vec::new())
        }
    };
    Ok(OwnerResult {
        result: HeadInspection {
            generated,
            status,
            content,
        },
        dependencies,
    })
}

pub(super) fn authorize(
    _: &mut Tx<'_>,
    permit: &Permit,
    input: &InspectMemoryHeadPayload,
) -> Result<()> {
    let scope = permit.scope()?;
    if scope.compartment_id.is_some() || scope.project.is_some() || scope.session_key.is_some() {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    check_input(&scope.agent_id, &input.content)
}

pub(super) fn read(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &InspectMemoryHeadPayload,
) -> Result<HeadInspection> {
    let scope = permit
        .reader()
        .ok_or(Error::Isolation(IsolationErrorCode::Permission))?;
    if scope.session_key().is_some() {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    Ok(inspect(tx, &permit.scope()?.agent_id, &input.content, scope)?.result)
}

pub fn inspect_owner_projection(tx: &mut Tx<'_>, input: Json) -> Result<Json> {
    let input: OwnerInput = super::revisions::decode(input)?;
    let scope = ReadScope::owner_projection(
        input.reach,
        input
            .compartments
            .map_or(Compartments::All, Compartments::Only),
        input.projects,
        input.in_flight_user_id,
    )?;
    serde_json::to_value(inspect(tx, &input.agent_id, &input.content, &scope)?)
        .map_err(|error| Error::Invalid(error.to_string()))
}
