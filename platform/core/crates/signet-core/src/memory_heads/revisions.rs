use std::collections::HashSet;

use serde::de::DeserializeOwned;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::domain_authority::Permit;
use crate::domain_contract::{CommitMemoryHeadPayload, ReadMemoryHeadPayload};
use crate::domain_types::*;
use crate::executor::Tx;
use crate::isolation_classifications::bridge;
use crate::isolation_contract::IsolationErrorCode;
use crate::isolation_scope::{Compartments, ReadScope};
use crate::read_scope::{ScopeColumns, read_scope_sql};
use crate::{Error, Params, Result, Rows, Value};

use super::evidence::{Cache, quote_valid, trim};

const MAX_TOKENS: u32 = 1000;
const MAX_ENTRIES: usize = 200;
const MAX_INPUT_BYTES: usize = 262_144;
const MAX_SUPPORT: usize = 8;

pub(super) fn decode<T: DeserializeOwned>(value: serde_json::Value) -> Result<T> {
    serde_json::from_value(value).map_err(|e| Error::Invalid(e.to_string()))
}

fn encode<T: serde::Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|e| Error::Invalid(e.to_string()))
}

fn tokens(text: &str) -> Result<u32> {
    u32::try_from(
        tiktoken_rs::cl100k_base_singleton()
            .encode_ordinary(text)
            .len(),
    )
    .map_err(|_| Error::LimitExceeded("head token count".into()))
}

fn hash(text: &str) -> String {
    format!("{:x}", Sha256::digest(text))
}

fn render(entries: &[HeadEntry]) -> String {
    entries
        .iter()
        .map(|entry| format!("- {}", trim(&entry.text)))
        .collect::<Vec<_>>()
        .join("\n")
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct InputProblem {
    code: &'static str,
    error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_tokens: Option<u32>,
}

enum Budget {
    Valid { body: String, count: u32 },
    Invalid(InputProblem),
}

fn budget(agent: &str, input: &HeadCommit) -> Result<Budget> {
    if input.entries.len() > MAX_ENTRIES
        || input
            .entries
            .iter()
            .any(|entry| entry.support.len() > MAX_SUPPORT)
        || encode(&json!({"agentId":agent,"passId":input.pass_id,"entries":input.entries}))?.len()
            > MAX_INPUT_BYTES
    {
        return Ok(Budget::Invalid(InputProblem {
            code: "INVALID_HEAD",
            error: "head input exceeds its bounded budget".into(),
            tokens: None,
            max_tokens: None,
        }));
    }
    let body = render(&input.entries);
    let count = tokens(&body)?;
    if count > MAX_TOKENS {
        return Ok(Budget::Invalid(InputProblem {
            code: "INVALID_HEAD",
            error: format!(
                "head is {count} tokens; it must be at most {MAX_TOKENS}. Shorten or drop entries and resubmit."
            ),
            tokens: Some(count),
            max_tokens: Some(MAX_TOKENS),
        }));
    }
    Ok(Budget::Valid { body, count })
}

pub fn head_input_problem(payload: serde_json::Value) -> Result<serde_json::Value> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Input {
        agent_id: String,
        input: HeadCommit,
    }
    let input: Input = decode(payload)?;
    match budget(&input.agent_id, &input.input)? {
        Budget::Valid { .. } => Ok(serde_json::Value::Null),
        Budget::Invalid(problem) => Ok(json!(problem)),
    }
}

pub fn content_pass_revision(tx: &mut Tx<'_>, payload: serde_json::Value) -> Result<Option<i64>> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Input {
        pass_id: String,
        before: Option<i64>,
    }
    let input: Input = decode(payload)?;
    let partition: Partition = decode(bridge(
        tx,
        "classifications.dreaming_pass_partition",
        &json!({"passId":input.pass_id}),
    )?)?;
    let state = pass_state(tx, &input.pass_id)?;
    if state.first("mode").and_then(Value::as_str) != Some("incremental-content") {
        return Ok(None);
    }
    let revision = current_head(tx, &partition)?.revision;
    let base = state.first("head_base_revision").and_then(Value::as_i64);
    if let Some(before) = input.before {
        if before >= 0 && (base == Some(before) || base == Some(-1)) && base != Some(revision) {
            tx.execute("UPDATE dreaming_passes SET head_base_revision=? WHERE id=? AND mode='incremental-content' AND status='running'",
                Params::Positional(&[revision.into(), input.pass_id.as_str().into()]))?;
        }
        return Ok(None);
    }
    Ok((base == Some(revision)).then_some(revision))
}

fn select_text<'a>(rows: &'a Rows, index: usize, field: &str) -> Result<&'a str> {
    rows.value(index, field)
        .and_then(Value::as_str)
        .ok_or(Error::AuthorityChanged)
}

fn select_int(rows: &Rows, index: usize, field: &str) -> Result<i64> {
    rows.value(index, field)
        .and_then(Value::as_i64)
        .ok_or(Error::AuthorityChanged)
}

fn unsigned(value: i64) -> Result<u64> {
    u64::try_from(value).map_err(|_| Error::AuthorityChanged)
}

fn check_agent(scope: &DomainScope) -> Result<()> {
    if !scope
        .agent_id
        .bytes()
        .next()
        .is_some_and(|v| v.is_ascii_lowercase() || v.is_ascii_digit())
        || !scope
            .agent_id
            .bytes()
            .all(|v| v.is_ascii_lowercase() || v.is_ascii_digit() || v == b'-')
    {
        return Err(Error::Invalid("Invalid memory head agentId".into()));
    }
    if scope.project.is_some() || scope.session_key.is_some() {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    Ok(())
}

#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Partition {
    pub agent_id: String,
    pub compartment_id: Option<i64>,
}

impl Partition {
    fn scope(&self, tx: &mut Tx<'_>) -> Result<ReadScope> {
        let compartments = decode(bridge(
            tx,
            "classifications.dreaming_read_scope",
            &json!({"agentId":self.agent_id, "compartmentId":self.compartment_id}),
        )?)?;
        Ok(ReadScope::system(&self.agent_id, compartments))
    }
    fn args(&self) -> [Value; 2] {
        [self.agent_id.as_str().into(), self.compartment_id.into()]
    }
}

fn pass_partition(tx: &mut Tx<'_>, scope: &DomainScope, pass: &str) -> Result<Partition> {
    if pass.is_empty() || pass.len() > 4096 {
        return Err(Error::Invalid("Invalid Dreaming pass id".into()));
    }
    decode(bridge(
        tx,
        "classifications.dreaming_pass_partition",
        &json!({"passId":pass, "agentId":scope.agent_id}),
    )?)
}

#[derive(Default)]
pub(super) struct Head {
    pub revision: i64,
    pub content: String,
    pub hash: String,
    pub id: Option<String>,
    pub current: bool,
    pub tokens: u32,
}

pub(super) fn current_head(tx: &mut Tx<'_>, partition: &Partition) -> Result<Head> {
    let sql = if partition.compartment_id.is_none() {
        "SELECT h.revision,h.content,h.content_hash,h.revision_id,h.is_current,r.rendered_token_count,
         NOT EXISTS(SELECT 1 FROM memory_head_revision_entries e WHERE e.agent_id=h.agent_id AND e.revision_id=h.revision_id AND e.compartment_id IS NOT ?2) AS coherent
         FROM memory_md_heads h LEFT JOIN memory_head_revisions r ON r.id=h.revision_id AND r.agent_id=h.agent_id AND r.compartment_id IS NULL WHERE h.agent_id=?1"
    } else {
        "SELECT r.revision,r.content,r.content_hash,r.id AS revision_id,r.is_current,r.rendered_token_count,
         NOT EXISTS(SELECT 1 FROM memory_head_revision_entries e WHERE e.agent_id=r.agent_id AND e.revision_id=r.id AND e.compartment_id IS NOT ?2) AS coherent
         FROM memory_head_revisions r WHERE r.agent_id=?1 AND r.compartment_id IS ?2 ORDER BY r.revision DESC LIMIT 1"
    };
    let rows = tx.query(sql, Params::Positional(&partition.args()))?;
    if rows.is_empty() {
        return Ok(Head::default());
    }
    let current =
        select_int(&rows, 0, "is_current")? == 1 && select_int(&rows, 0, "coherent")? == 1;
    let content = select_text(&rows, 0, "content")?;
    let count = if current {
        match rows
            .first("rendered_token_count")
            .and_then(Value::as_i64)
            .and_then(|n| u32::try_from(n).ok())
        {
            Some(count) => count,
            None => tokens(content)?,
        }
    } else {
        0
    };
    Ok(Head {
        revision: select_int(&rows, 0, "revision")?,
        content: content.into(),
        hash: select_text(&rows, 0, "content_hash")?.into(),
        id: rows
            .first("revision_id")
            .and_then(Value::as_str)
            .map(str::to_owned),
        current,
        tokens: count,
    })
}

fn pass_state(tx: &mut Tx<'_>, pass: &str) -> Result<Rows> {
    tx.query(
        "SELECT mode,head_base_revision FROM dreaming_passes WHERE id=?",
        Params::Positional(&[pass.into()]),
    )
}

fn valid_support(
    tx: &mut Tx<'_>,
    partition: &Partition,
    scope: &ReadScope,
    entry: &str,
    support: &HeadSupport,
    cache: &mut Cache,
) -> Result<Option<String>> {
    Ok(
        match quote_valid(
            tx,
            &partition.agent_id,
            scope,
            &support.source_ref,
            &support.quote,
            cache,
        )? {
            None => Some(format!("entry {entry} requires scoped exact evidence")),
            Some(false) => Some(format!("entry {entry} quote is not exact scoped evidence")),
            Some(true) => None,
        },
    )
}

struct Carried {
    entries: Vec<HeadEntry>,
    unverifiable: bool,
}

fn committed_entries(
    tx: &mut Tx<'_>,
    partition: &Partition,
    scope: &ReadScope,
    revision_id: Option<&str>,
) -> Result<Carried> {
    let mut result = Carried {
        entries: vec![],
        unverifiable: false,
    };
    let Some(id) = revision_id else {
        return Ok(result);
    };
    let rows = tx.query("SELECT e.entry_id,h.canonical_text,e.provenance_json
         FROM memory_head_revisions r
         JOIN memory_head_revision_entries e ON e.agent_id=r.agent_id AND e.revision_id=r.id AND e.compartment_id IS r.compartment_id AND e.operation='add'
         JOIN memory_head_entries h ON h.agent_id=e.agent_id AND h.entry_id=e.entry_id AND h.compartment_id IS r.compartment_id
         WHERE r.id=? AND r.agent_id=? AND r.compartment_id IS ? ORDER BY e.ordinal LIMIT 201", Params::Positional(&[id.into(),partition.agent_id.as_str().into(),partition.compartment_id.into()]))?;
    if rows.len() > MAX_ENTRIES {
        return Err(Error::LimitExceeded("committed head entries".into()));
    }
    let mut cache = Cache::default();
    for idx in 0..rows.len() {
        let entry_id = select_text(&rows, idx, "entry_id")?;
        let raw = select_text(&rows, idx, "provenance_json")?;
        let Ok(values) = serde_json::from_str::<Vec<serde_json::Value>>(raw) else {
            result.unverifiable = true;
            continue;
        };
        if !values.iter().all(serde_json::Value::is_object) {
            result.unverifiable = true;
            continue;
        }
        let mut support = Vec::new();
        for value in values {
            if let Some(item) = stored_support(&value)
                && valid_support(tx, partition, scope, entry_id, &item, &mut cache)?.is_none()
            {
                support.push(item);
            }
        }
        if !support.is_empty() {
            result.entries.push(HeadEntry {
                entry_id: entry_id.into(),
                text: select_text(&rows, idx, "canonical_text")?.into(),
                support,
            });
        }
    }
    Ok(result)
}

pub(super) fn stored_support(value: &serde_json::Value) -> Option<HeadSupport> {
    Some(HeadSupport {
        source_ref: value
            .get("source_ref")
            .and_then(serde_json::Value::as_str)
            .or_else(|| value.get("sourceRef").and_then(serde_json::Value::as_str))?
            .into(),
        quote: value
            .get("quote")
            .and_then(serde_json::Value::as_str)?
            .into(),
    })
}

fn reply(ok: bool, code: &str) -> HeadCommitResult {
    HeadCommitResult {
        ok,
        code: Some(code.into()),
        error: None,
        revision: None,
        revision_id: None,
        hash: None,
        changed: None,
        changed_ids: None,
    }
}

fn rejected(code: &str, message: impl Into<String>) -> HeadCommitResult {
    HeadCommitResult {
        error: Some(message.into()),
        ..reply(false, code)
    }
}

pub(super) fn authorize_commit(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &CommitMemoryHeadPayload,
) -> Result<()> {
    authorize_head(tx, permit, &input.input)
}

pub(super) fn authorize_head(tx: &mut Tx<'_>, permit: &Permit, input: &HeadCommit) -> Result<()> {
    let scope = permit.scope()?;
    check_agent(scope)?;
    let partition = pass_partition(tx, scope, &input.pass_id)?;
    if partition.compartment_id != scope.compartment_id {
        return Err(Error::Isolation(IsolationErrorCode::CompartmentMismatch));
    }
    Ok(())
}

pub(super) fn commit(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &CommitMemoryHeadPayload,
) -> Result<HeadCommitResult> {
    commit_head(tx, permit, &payload.input)
}

pub(super) fn commit_head(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &HeadCommit,
) -> Result<HeadCommitResult> {
    let target = permit.scope()?;
    let partition = Partition {
        agent_id: target.agent_id.clone(),
        compartment_id: target.compartment_id,
    };
    let pass = pass_state(tx, &input.pass_id)?;
    if pass.first("mode").and_then(Value::as_str) != Some("incremental-content") {
        return Ok(rejected(
            "PASS_NOT_AUTHORIZED",
            "only a running scoped content pass may commit the memory head",
        ));
    }
    let head = current_head(tx, &partition)?;
    if pass.first("head_base_revision").and_then(Value::as_i64) != Some(head.revision) {
        return Ok(HeadCommitResult {
            revision: Some(unsigned(head.revision)?),
            hash: Some(head.hash),
            ..rejected(
                "STALE_HEAD",
                "evidence or head changed outside this content pass since it started",
            )
        });
    }
    let (body, token_count) = match budget(&target.agent_id, input)? {
        Budget::Valid { body, count } => (body, count),
        Budget::Invalid(problem) => return Ok(rejected(problem.code, problem.error)),
    };
    let scope = partition.scope(tx)?;
    let mut ids = HashSet::new();
    let mut cache = Cache::default();
    for entry in &input.entries {
        if !ids.insert(entry.entry_id.as_str()) {
            return Ok(rejected("INVALID_HEAD", "duplicate entry id"));
        }
        if entry.support.is_empty() {
            return Ok(rejected(
                "MISSING_PROVENANCE",
                format!("entry {} has no evidence", entry.entry_id),
            ));
        }
        for support in &entry.support {
            if let Some(message) =
                valid_support(tx, &partition, &scope, &entry.entry_id, support, &mut cache)?
            {
                return Ok(rejected("INVALID_PROVENANCE", message));
            }
        }
    }
    let noop = |hash| -> Result<_> {
        Ok(HeadCommitResult {
            revision: Some(unsigned(head.revision)?),
            hash: Some(hash),
            changed: Some(false),
            changed_ids: Some(vec![]),
            ..reply(true, "NOOP")
        })
    };
    if input.entries.is_empty() {
        if head.content.is_empty() {
            return noop(head.hash);
        }
        let carried = committed_entries(tx, &partition, &scope, head.id.as_deref())?;
        if !carried.entries.is_empty() || carried.unverifiable {
            return Ok(rejected(
                "INVALID_HEAD",
                "committed entries still have valid or unverifiable support; resubmit or replace them instead of clearing the head",
            ));
        }
    }
    let digest = hash(&body);
    if head.current && head.hash == digest {
        return noop(digest);
    }
    let write = Commit {
        input,
        partition: &partition,
        head: &head,
        body: &body,
        hash: &digest,
        count: token_count,
        now: permit.now(),
        evidence: &cache,
    };
    persist(tx, &write)
}

struct Commit<'a> {
    input: &'a HeadCommit,
    partition: &'a Partition,
    head: &'a Head,
    body: &'a str,
    hash: &'a str,
    count: u32,
    now: &'a str,
    evidence: &'a Cache,
}

fn persist(tx: &mut Tx<'_>, write: &Commit<'_>) -> Result<HeadCommitResult> {
    let agent = write.partition.agent_id.as_str();
    let compartment = write.partition.compartment_id;
    let pass = write.input.pass_id.as_str();
    let next = write
        .head
        .revision
        .checked_add(1)
        .ok_or(Error::AuthorityChanged)?;
    let revision=tx.query("INSERT INTO memory_head_revisions(id,agent_id,revision,content,content_hash,rendered_token_count,pass_id,base_revision,base_hash,created_at,compartment_id)
        VALUES(lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-8'||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6))),?,?,?,?,?,?,?,?,?,?) RETURNING id",
        Params::Positional(&[agent.into(),next.into(),write.body.into(),write.hash.into(),i64::from(write.count).into(),pass.into(),write.head.revision.into(),write.head.hash.as_str().into(),write.now.into(),compartment.into()]))?;
    let id = select_text(&revision, 0, "id")?;
    tx.execute("UPDATE memory_head_revisions SET is_current=0 WHERE agent_id=? AND compartment_id IS ? AND id!=? AND is_current=1",Params::Positional(&[agent.into(),compartment.into(),id.into()]))?;
    for (ordinal, entry) in write.input.entries.iter().enumerate() {
        let ordinal = i64::try_from(ordinal).map_err(|_| Error::AuthorityChanged)?;
        let text = trim(&entry.text);
        let persisted=tx.query("INSERT INTO memory_head_entries(id,entry_id,agent_id,canonical_text,entry_hash,status,first_revision,last_revision,created_at,updated_at,compartment_id,pass_id)
            VALUES(lower(hex(randomblob(16))),?,?,?,?,'active',?,?,?,?,?,?) ON CONFLICT(agent_id,entry_id,COALESCE(compartment_id,0)) DO UPDATE SET
                canonical_text=excluded.canonical_text,entry_hash=excluded.entry_hash,status='active',last_revision=excluded.last_revision,updated_at=excluded.updated_at,pass_id=excluded.pass_id RETURNING id",
            Params::Positional(&[entry.entry_id.as_str().into(),agent.into(),text.into(),hash(text).into(),next.into(),next.into(),write.now.into(),write.now.into(),compartment.into(),pass.into()]))?;
        let entry_id = select_text(&persisted, 0, "id")?;
        let revision_entry = encode(&[id, &entry.entry_id])?;
        tx.execute("INSERT INTO memory_head_revision_entries(agent_id,revision,entry_id,ordinal,operation,provenance_json,compartment_id,pass_id,revision_id) VALUES(?,?,?,?,'add',?,?,?,?)",
            Params::Positional(&[agent.into(),next.into(),entry.entry_id.as_str().into(),ordinal.into(),encode(&entry.support)?.into(),compartment.into(),pass.into(),id.into()]))?;
        tx.execute("INSERT INTO evidence_citations(derived_kind,derived_id,agent_id,evidence_kind,evidence_id) VALUES('head_revision',?,?,'attribute',?)",
            Params::Positional(&[revision_entry.as_str().into(),agent.into(),entry_id.into()]))?;
        tx.execute("DELETE FROM evidence_citations WHERE derived_kind='head_entry' AND derived_id=? AND agent_id=?",Params::Positional(&[entry_id.into(),agent.into()]))?;
        for support in &entry.support {
            let citation = write
                .evidence
                .source(&support.source_ref)
                .ok_or(Error::AuthorityChanged)?;
            tx.execute("INSERT OR IGNORE INTO evidence_citations(derived_kind,derived_id,agent_id,evidence_kind,evidence_id) VALUES('head_entry',?1,?3,?4,?5),('head_revision',?2,?3,?4,?5)",
                Params::Positional(&[entry_id.into(),revision_entry.as_str().into(),agent.into(),citation.kind.into(),citation.id.as_str().into()]))?;
        }
    }
    let removed=tx.query("UPDATE memory_head_entries SET status='removed',last_revision=?1,updated_at=?2 WHERE agent_id=?3 AND compartment_id IS ?4 AND status='active' AND last_revision!=?1 RETURNING entry_id",
        Params::Positional(&[next.into(),write.now.into(),agent.into(),compartment.into()]))?;
    for idx in 0..removed.len() {
        let ordinal =
            i64::try_from(write.input.entries.len() + idx).map_err(|_| Error::AuthorityChanged)?;
        tx.execute("INSERT INTO memory_head_revision_entries(agent_id,revision,entry_id,ordinal,operation,provenance_json,compartment_id,pass_id,revision_id) VALUES(?,?,?,?,'remove','[]',?,?,?)",
            Params::Positional(&[agent.into(),next.into(),select_text(&removed,idx,"entry_id")?.into(),ordinal.into(),compartment.into(),pass.into(),id.into()]))?;
    }
    if compartment.is_none() {
        tx.execute("UPDATE memory_md_heads SET content=?,content_hash=?,revision=?,revision_id=?,pass_id=?,updated_at=?,is_current=1,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL WHERE agent_id=?",
            Params::Positional(&[write.body.into(),write.hash.into(),next.into(),id.into(),pass.into(),write.now.into(),agent.into()]))?;
    }
    tx.execute(
        "UPDATE dreaming_passes SET head_revision=?,head_hash=? WHERE id=? AND agent_id=?",
        Params::Positional(&[next.into(), write.hash.into(), pass.into(), agent.into()]),
    )?;
    tx.execute("INSERT INTO memory_head_publications(agent_id,compartment_id,revision,revision_id,status,created_at,completed_at) VALUES(?1,?2,?3,?4,CASE WHEN ?2 IS NULL THEN 'pending' ELSE 'completed' END,?5,CASE WHEN ?2 IS NULL THEN NULL ELSE ?5 END)",
        Params::Positional(&[agent.into(),compartment.into(),next.into(),id.into(),write.now.into()]))?;
    Ok(HeadCommitResult {
        revision: Some(unsigned(next)?),
        revision_id: Some(id.into()),
        hash: Some(write.hash.into()),
        changed_ids: Some(
            write
                .input
                .entries
                .iter()
                .map(|e| e.entry_id.clone())
                .collect(),
        ),
        ..reply(true, "COMMITTED")
    })
}

pub(super) fn authorize_read(
    _: &mut Tx<'_>,
    permit: &Permit,
    input: &ReadMemoryHeadPayload,
) -> Result<()> {
    let target = permit.scope()?;
    check_agent(target)?;
    let reader = permit
        .reader()
        .ok_or(Error::Isolation(IsolationErrorCode::Permission))?;
    if reader.projects().is_some() || reader.session_key().is_some() {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    if input.revision.is_some_and(|v| i64::try_from(v).is_err()) {
        return Err(Error::Invalid("Invalid head revision".into()));
    }
    Ok(())
}

pub(super) fn active_entries(
    tx: &mut Tx<'_>,
    partition: &Partition,
    revision: i64,
) -> Result<Vec<ActiveHeadEntry>> {
    let rows=tx.query("SELECT entry_id,canonical_text,status FROM memory_head_entries WHERE agent_id=? AND compartment_id IS ? AND status='active' AND last_revision=? ORDER BY entry_id LIMIT 201",
        Params::Positional(&[partition.agent_id.as_str().into(),partition.compartment_id.into(),revision.into()]))?;
    if rows.len() > MAX_ENTRIES {
        return Err(Error::LimitExceeded("head entries".into()));
    }
    (0..rows.len())
        .map(|idx| {
            Ok(ActiveHeadEntry {
                entry_id: select_text(&rows, idx, "entry_id")?.into(),
                canonical_text: select_text(&rows, idx, "canonical_text")?.into(),
                status: select_text(&rows, idx, "status")?.into(),
            })
        })
        .collect()
}

fn readable_entries(
    tx: &mut Tx<'_>,
    partition: &Partition,
    scope: &ReadScope,
) -> Result<Vec<ReadableHeadEntry>> {
    let predicate = read_scope_sql(
        "e",
        scope,
        &ScopeColumns {
            visibility: Some(None),
            memory: Some(None),
            session: Some(None),
            source: Some(None),
            ..ScopeColumns::default()
        },
    )?;
    let mut args = vec![
        partition.agent_id.as_str().into(),
        partition.compartment_id.into(),
    ];
    args.extend(predicate.params);
    let rows=tx.query(&format!("SELECT e.entry_id,e.canonical_text,e.compartment_id FROM memory_head_entries e WHERE e.agent_id=? AND e.status='active' AND e.compartment_id IS NOT ? {}
        AND ((e.compartment_id IS NULL AND EXISTS(SELECT 1 FROM memory_md_heads h WHERE h.agent_id=e.agent_id AND h.is_current=1 AND h.revision=e.last_revision))
        OR (e.compartment_id IS NOT NULL AND EXISTS(SELECT 1 FROM memory_head_revisions r WHERE r.agent_id=e.agent_id AND r.compartment_id IS e.compartment_id AND r.revision=e.last_revision AND r.is_current=1 AND NOT EXISTS(SELECT 1 FROM memory_head_revisions newer WHERE newer.agent_id=r.agent_id AND newer.compartment_id IS r.compartment_id AND newer.revision>r.revision))))
        ORDER BY e.compartment_id,e.entry_id LIMIT 200",predicate.sql),Params::Positional(&args))?;
    (0..rows.len())
        .map(|idx| {
            Ok(ReadableHeadEntry {
                entry_id: select_text(&rows, idx, "entry_id")?.into(),
                canonical_text: select_text(&rows, idx, "canonical_text")?.into(),
                compartment_id: rows.value(idx, "compartment_id").and_then(Value::as_i64),
            })
        })
        .collect()
}

fn reader_allows(reader: &ReadScope, compartment: Option<i64>) -> bool {
    match (reader.compartments(), compartment) {
        (Compartments::Only(ids), Some(id)) => ids.contains(&id),
        _ => true,
    }
}

pub(super) fn read(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ReadMemoryHeadPayload,
) -> Result<HeadRevision> {
    let target = permit.scope()?;
    let reader = permit
        .reader()
        .ok_or(Error::Isolation(IsolationErrorCode::Permission))?;
    let partition = match &input.pass_id {
        Some(pass) => pass_partition(tx, target, pass)?,
        None => Partition {
            agent_id: target.agent_id.clone(),
            compartment_id: target.compartment_id,
        },
    };
    if !reader_allows(reader, partition.compartment_id)
        || target.compartment_id.is_some() && target.compartment_id != partition.compartment_id
    {
        return Err(Error::Isolation(IsolationErrorCode::CompartmentMismatch));
    }
    let mut head = snapshot(tx, &partition, input.revision)?;
    if input.pass_id.is_some() {
        let scope = partition.scope(tx)?;
        head.readable_entries = readable_entries(tx, &partition, &scope)?
            .into_iter()
            .filter(|entry| reader_allows(reader, entry.compartment_id))
            .collect();
        let entries =
            committed_entries(tx, &partition, &scope, head.revision_id.as_deref())?.entries;
        head.committed_tokens = Some(tokens(&render(&entries))?);
        head.committed_entries = Some(entries);
    }
    Ok(head)
}

pub(super) fn snapshot(
    tx: &mut Tx<'_>,
    partition: &Partition,
    revision: Option<u64>,
) -> Result<HeadRevision> {
    let head = current_head(tx, partition)?;
    if let Some(revision) = revision
        && Some(revision) != u64::try_from(head.revision).ok()
    {
        return Err(Error::Isolation(IsolationErrorCode::NotFound));
    }
    let publication=if head.current && partition.compartment_id.is_none() && !tx.query("SELECT 1 FROM memory_head_publications WHERE agent_id=? AND revision=? AND compartment_id IS NULL AND status='pending' LIMIT 1",
        Params::Positional(&[partition.agent_id.as_str().into(),head.revision.into()]))?.is_empty() { Some(PublicationState::Pending) } else { None };
    let entries = if head.current {
        active_entries(tx, partition, head.revision)?
    } else {
        vec![]
    };
    Ok(HeadRevision {
        agent_id: partition.agent_id.clone(),
        compartment_id: partition.compartment_id,
        revision: unsigned(head.revision)?,
        content: head.current.then_some(head.content),
        hash: head.hash,
        status: if head.current {
            HeadReadStatus::Current
        } else {
            HeadReadStatus::Stale
        },
        revision_id: head.id,
        entries,
        readable_entries: vec![],
        max_tokens: MAX_TOKENS,
        tokens: head.tokens,
        publication,
        committed_entries: None,
        committed_tokens: None,
    })
}
