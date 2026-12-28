mod evidence;
mod inspection;
mod revisions;

pub use inspection::{inspect_owner_projection, is_owner_projection};
mod retirement;
pub use retirement::{admit_head_retirement, erase_head_page_in_tx, plan_head_retirement_in_tx};

use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_parent::parent_kernels;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::isolation_contract::IsolationErrorCode;
use crate::{Error, Params, Result, Value};

#[derive(Debug, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeadRetirement {
    pub agent_id: String,
    pub job_id: String,
    pub generation: u64,
}

#[derive(Debug, serde::Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HeadArtifact {
    pub artifact_key: &'static str,
    pub path: String,
}

parent_kernels! {
    "head.finalizeDreaming", finalize_dreaming_heads_in_tx, DreamingHeadEffects, Option<HeadRevision>, "finalize_dreaming_heads", finalize_heads;
    "head.upsertThread", upsert_thread_in_tx, ThreadHead, ChangedRows, "upsert_thread", upsert_thread;
    "head.unlinkThread", unlink_thread_in_tx, ThreadNode, ChangedRows, "unlink_thread", unlink_thread;
}

fn finalize_heads(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &DreamingHeadEffects,
) -> Result<Option<HeadRevision>> {
    if !permit
        .principal()
        .is_some_and(|authority| authority.local())
    {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    if input.threads.len() > 200 {
        return Err(Error::LimitExceeded("Dreaming thread heads".into()));
    }
    let Some(head) = &input.head else {
        for thread in &input.threads {
            upsert_thread_in_tx(tx, permit, thread)?;
        }
        return Ok(None);
    };
    let scope = permit.scope()?;
    revisions::authorize_head(tx, permit, head)?;
    if tx.query("SELECT 1 FROM dreaming_passes WHERE id=? AND agent_id=? AND compartment_id IS ? AND status='running'",
        Params::Positional(&[head.pass_id.as_str().into(),scope.agent_id.as_str().into(),scope.compartment_id.into()]))?.is_empty() {
        return Err(Error::Isolation(IsolationErrorCode::AgentNotPermitted));
    }
    for thread in &input.threads {
        upsert_thread_in_tx(tx, permit, thread)?;
    }
    let committed = revisions::commit_head(tx, permit, head)?;
    if !committed.ok {
        return Err(Error::Invalid(format!(
            "Content pass finalization requires a successful memory-head commit ({}): {}",
            committed.code.as_deref().unwrap_or("unknown"),
            committed.error.as_deref().unwrap_or("commit was rejected")
        )));
    }
    let manifest =
        serde_json::to_string(&committed).map_err(|error| Error::Invalid(error.to_string()))?;
    tx.execute("UPDATE dreaming_passes SET runbook_json=json_set(
        CASE WHEN json_valid(runbook_json) THEN CASE WHEN json_type(runbook_json)='object' THEN runbook_json ELSE '{}' END ELSE '{}' END,
        '$.memoryHead',json(?)) WHERE id=? AND agent_id=?",
        Params::Positional(&[manifest.into(),head.pass_id.as_str().into(),scope.agent_id.as_str().into()]))?;
    let partition = revisions::Partition {
        agent_id: scope.agent_id.clone(),
        compartment_id: scope.compartment_id,
    };
    revisions::snapshot(tx, &partition, committed.revision).map(Some)
}

fn thread_scope<'a>(permit: &'a Permit, node: &ThreadNode) -> Result<&'a DomainScope> {
    if !matches!(node.kind, ThreadNodeKind::Summary) || node.id.is_empty() || node.id.len() > 4096 {
        return Err(Error::Invalid("Thread head requires a summary node".into()));
    }
    let scope = permit.scope()?;
    if scope.compartment_id.is_some() {
        return Err(Error::Isolation(IsolationErrorCode::CompartmentMismatch));
    }
    Ok(scope)
}

fn upsert_thread(tx: &mut Tx<'_>, permit: &Permit, input: &ThreadHead) -> Result<ChangedRows> {
    let scope = thread_scope(permit, &input.node)?;
    if input.thread_key.trim().is_empty()
        || input.label.trim().is_empty()
        || input.thread_key.len() > 8192
        || input.label.len() > 8192
        || input.summary.encode_utf16().count() > 240
        || chrono::DateTime::parse_from_rfc3339(&input.latest_at).is_err()
    {
        return Err(Error::Invalid("Invalid thread head".into()));
    }
    let witness = [
        scope.agent_id.as_str().into(),
        input.node.id.as_str().into(),
        scope.project.as_deref().into(),
        scope.session_key.as_deref().into(),
        input.author_user_id.as_deref().into(),
    ];
    let summary = tx.query(
        "SELECT content, project, session_key, COALESCE(source_type,kind,'summary') AS source_type, source_ref, harness, compartment_id
         FROM session_summaries WHERE agent_id=?1 AND id=?2
           AND (?3 IS NULL OR project=?3) AND (?4 IS NULL OR session_key=?4) AND (?5 IS NULL OR author_user_id IS ?5)",
        Params::Positional(&witness),
    )?;
    if summary.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    if summary.first("compartment_id") != Some(&Value::Null) {
        return Ok(ChangedRows { changed: 0 });
    }
    let column = |name| summary.first(name).cloned().unwrap_or(Value::Null);
    let content = summary
        .first("content")
        .and_then(Value::as_str)
        .ok_or(Error::AuthorityChanged)?;
    let sample = thread_sample(content);
    let changed = tx.execute(
        "INSERT INTO memory_thread_heads(agent_id,thread_key,label,project,session_key,source_type,source_ref,harness,node_id,latest_at,sample,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(agent_id,thread_key) DO UPDATE SET
           label=excluded.label,project=excluded.project,session_key=excluded.session_key,source_type=excluded.source_type,
           source_ref=excluded.source_ref,harness=excluded.harness,node_id=excluded.node_id,latest_at=excluded.latest_at,
           sample=excluded.sample,updated_at=excluded.updated_at WHERE excluded.latest_at>=memory_thread_heads.latest_at",
        Params::Positional(&[
            scope.agent_id.as_str().into(), input.thread_key.as_str().into(), input.label.as_str().into(),
            column("project"), column("session_key"), column("source_type"), column("source_ref"), column("harness"),
            input.node.id.as_str().into(), input.latest_at.as_str().into(),            sample.into(), permit.now().into(),
        ]),
    )?;
    Ok(ChangedRows {
        changed: thread_changes(changed.changes)?,
    })
}

fn ecmascript_space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn thread_sample(content: &str) -> String {
    let mut width = 0;
    let mut output = Vec::with_capacity(241);
    for part in content
        .split(ecmascript_space)
        .filter(|part| !part.is_empty())
    {
        if width != 0 {
            output.push(u16::from(b' '));
            width += 1;
        }
        for unit in part.encode_utf16().take(241usize.saturating_sub(width)) {
            output.push(unit);
            width += 1;
        }
        if width > 240 {
            return format!(
                "{}...",
                String::from_utf16_lossy(&output[..237]).trim_end_matches(ecmascript_space)
            );
        }
    }
    String::from_utf16_lossy(&output)
}

fn thread_changes(count: u64) -> Result<u32> {
    u32::try_from(count).map_err(|_| Error::LimitExceeded("thread head rows".into()))
}

fn unlink_thread(tx: &mut Tx<'_>, permit: &Permit, input: &ThreadNode) -> Result<ChangedRows> {
    let scope = thread_scope(permit, input)?;
    let changed = tx.execute(
        "DELETE FROM memory_thread_heads WHERE agent_id=?1 AND node_id=?2
           AND (?3 IS NULL OR project=?3) AND (?4 IS NULL OR session_key=?4)",
        Params::Positional(&[
            scope.agent_id.as_str().into(),
            input.id.as_str().into(),
            scope.project.as_deref().into(),
            scope.session_key.as_deref().into(),
        ]),
    )?;
    Ok(ChangedRows {
        changed: thread_changes(changed.changes)?,
    })
}

const CURRENT_PUBLICATION: &str = "FROM memory_md_heads h
    JOIN memory_head_publications p ON p.agent_id=h.agent_id AND p.revision=h.revision
      AND p.revision_id IS h.revision_id AND p.compartment_id IS NULL
    WHERE h.agent_id=?1 AND h.is_current=1 AND (?2 IS NULL OR h.revision=?2)
      AND NOT EXISTS(SELECT 1 FROM agent_purge_progress q WHERE q.agent_id=h.agent_id)
      AND NOT EXISTS(SELECT 1 FROM memory_head_revision_entries e
        WHERE e.agent_id=h.agent_id AND e.revision_id=h.revision_id AND e.compartment_id IS NOT NULL)";

const REBUILD_PUBLICATION: &str = "FROM memory_head_revisions r
    WHERE r.agent_id=?1 AND (?2 IS NULL OR r.revision=?2) AND r.compartment_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM agent_purge_progress q WHERE q.agent_id=r.agent_id)
      AND r.is_current=1 AND r.entry_id IS NULL AND r.operation IS NULL
      AND NOT EXISTS(SELECT 1 FROM memory_head_revisions newer WHERE newer.agent_id=r.agent_id
        AND newer.compartment_id IS NULL AND newer.revision>r.revision)
      AND NOT EXISTS(SELECT 1 FROM memory_head_revision_entries e WHERE e.agent_id=r.agent_id
        AND e.revision_id=r.id AND e.compartment_id IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM memory_md_heads h WHERE h.agent_id=r.agent_id
        AND (h.revision IS NOT r.revision OR h.revision_id IS NOT r.id OR h.is_current!=1 OR h.content_hash IS NOT r.content_hash))
      AND NOT EXISTS(SELECT 1 FROM memory_head_publications p WHERE p.agent_id=r.agent_id
        AND p.compartment_id IS NULL AND p.revision=r.revision AND p.revision_id IS NOT r.id)
      AND (NOT EXISTS(SELECT 1 FROM memory_md_heads h WHERE h.agent_id=r.agent_id)
        OR NOT EXISTS(SELECT 1 FROM memory_head_publications p WHERE p.agent_id=r.agent_id
          AND p.compartment_id IS NULL AND p.revision=r.revision AND p.revision_id=r.id))";

fn public_scope<'a>(permit: &'a Permit<'_>) -> Result<&'a DomainScope> {
    let scope = permit.scope()?;
    if scope.compartment_id.is_some() || scope.project.is_some() || scope.session_key.is_some() {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    Ok(scope)
}

fn authorize_plan(
    _: &mut Tx<'_>,
    permit: &Permit,
    input: &PlanHeadPublicationPayload,
) -> Result<()> {
    public_scope(permit)?;
    let reader = permit
        .reader()
        .ok_or(Error::Isolation(IsolationErrorCode::Permission))?;
    if reader.projects().is_some()
        || reader.session_key().is_some()
        || !matches!(
            reader.compartments(),
            crate::isolation_scope::Compartments::All
        )
    {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    if input
        .revision
        .is_some_and(|revision| i64::try_from(revision).is_err())
    {
        return Err(Error::Invalid("Invalid head revision".into()));
    }
    Ok(())
}

fn publication_plan(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &PlanHeadPublicationPayload,
) -> Result<Option<HeadPublicationPlan>> {
    let scope = public_scope(permit)?;
    let revision = input
        .revision
        .map(i64::try_from)
        .transpose()
        .map_err(|_| Error::Invalid("Invalid head revision".into()))?;
    let rows = tx.query(
        &format!(
            "SELECT h.revision, h.content_hash, h.content {CURRENT_PUBLICATION}
            AND (p.status='pending' OR (?2 IS NOT NULL AND p.status='completed'))
            UNION ALL SELECT r.revision,r.content_hash,r.content {REBUILD_PUBLICATION} LIMIT 1"
        ),
        Params::Positional(&[scope.agent_id.as_str().into(), revision.into()]),
    )?;
    if rows.is_empty() {
        return Ok(None);
    }
    let text = |name| {
        rows.first(name)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or(Error::AuthorityChanged)
    };
    let revision = rows
        .first("revision")
        .and_then(Value::as_i64)
        .and_then(|v| u64::try_from(v).ok())
        .ok_or(Error::AuthorityChanged)?;
    Ok(Some(HeadPublicationPlan {
        agent_id: scope.agent_id.clone(),
        revision,
        hash: text("content_hash")?,
        content: text("content")?,
    }))
}

fn authorize_ack(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &AckHeadPublicationPayload,
) -> Result<()> {
    let scope = public_scope(permit)?;
    let revision = i64::try_from(input.revision)
        .map_err(|_| Error::Invalid("Invalid head revision".into()))?;
    if revision == 0 || input.content_hash.is_empty() || input.content_hash.len() > 64 {
        return Err(Error::Invalid("Invalid publication witness".into()));
    }
    if tx.query(&format!("SELECT 1 {CURRENT_PUBLICATION} AND h.content_hash=?3 AND p.status IN ('pending','completed')
        UNION ALL SELECT 1 {REBUILD_PUBLICATION} AND r.content_hash=?3 LIMIT 1"),
        Params::Positional(&[scope.agent_id.as_str().into(), revision.into(), input.content_hash.as_str().into()]))?.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

fn acknowledge(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &AckHeadPublicationPayload,
) -> Result<ChangedRows> {
    let scope = public_scope(permit)?;
    let revision = i64::try_from(input.revision)
        .map_err(|_| Error::Invalid("Invalid head revision".into()))?;
    let args = [
        scope.agent_id.as_str().into(),
        revision.into(),
        input.content_hash.as_str().into(),
        permit.now().into(),
    ];
    tx.execute(&format!("INSERT INTO memory_md_heads(agent_id,content,content_hash,revision,revision_id,pass_id,updated_at,is_current)
        SELECT r.agent_id,r.content,r.content_hash,r.revision,r.id,r.pass_id,?4,1 {REBUILD_PUBLICATION}
          AND r.content_hash=?3 AND NOT EXISTS(SELECT 1 FROM memory_md_heads h WHERE h.agent_id=r.agent_id)"),
        Params::Positional(&args))?;
    let inserted = tx.execute("INSERT INTO memory_head_publications(agent_id,compartment_id,revision,revision_id,status,created_at,completed_at)
        SELECT h.agent_id,NULL,h.revision,h.revision_id,'completed',?4,?4 FROM memory_md_heads h
        WHERE h.agent_id=?1 AND h.revision=?2 AND h.content_hash=?3 AND h.is_current=1 AND NOT EXISTS(
          SELECT 1 FROM memory_head_publications p WHERE p.agent_id=h.agent_id AND p.revision=h.revision AND p.compartment_id IS NULL)",
        Params::Positional(&args))?;
    let written = tx.execute(
        "UPDATE memory_head_publications SET status='completed', completed_at=?1
        WHERE agent_id=?2 AND compartment_id IS NULL AND revision=?3 AND status='pending'",
        Params::Positional(&[
            permit.now().into(),
            scope.agent_id.as_str().into(),
            revision.into(),
        ]),
    )?;
    Ok(ChangedRows {
        changed: thread_changes(inserted.changes.saturating_add(written.changes))?,
    })
}

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
    domain_registration!(
        Write,
        DomainWriteOperation,
        CommitMemoryHead,
        HeadCommitResult,
        "memory_head",
        revisions::authorize_commit,
        revisions::commit
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        AckHeadPublication,
        ChangedRows,
        "memory_head",
        authorize_ack,
        acknowledge
    ),
    domain_registration!(
        Read,
        DomainReadOperation,
        ReadMemoryHead,
        HeadRevision,
        "memory_head",
        revisions::authorize_read,
        revisions::read
    ),
    domain_registration!(
        Read,
        DomainReadOperation,
        InspectMemoryHead,
        HeadInspection,
        "memory_head",
        inspection::authorize,
        inspection::read
    ),
    domain_registration!(
        Read,
        DomainReadOperation,
        PlanHeadPublication,
        Option<HeadPublicationPlan>,
        "memory_head",
        authorize_plan,
        publication_plan
    ),
];
