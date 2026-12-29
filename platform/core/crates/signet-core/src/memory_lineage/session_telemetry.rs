use crate::domain_authority::Permit;
use crate::domain_contract::{
    RecordSessionCandidatesPayload, RecordSessionFeedbackPayload, TrackSessionFtsPayload,
};
use crate::domain_types::ChangedRows;
use crate::executor::Tx;
use crate::isolation_contract::ReaderInput;
use crate::read_scope::{ScopeColumns, ScopePredicate, read_scope_sql};
use crate::{Error, Params, Result, Rows, Value};

const MAX_ITEMS: usize = 1200;

fn session<'a>(tx: &mut Tx<'_>, permit: &'a Permit<'_>) -> Result<&'a str> {
    let scope = permit.scope()?;
    let session = scope
        .session_key
        .as_deref()
        .ok_or(Error::AuthorityChanged)?;
    let canonical = session.strip_prefix("session:").unwrap_or(session);
    if canonical.is_empty() || scope.compartment_id.is_some() {
        return Err(Error::AuthorityChanged);
    }
    let rows = tx.query(
        "SELECT project,compartment_id,0 AS blocked FROM session_transcripts
            WHERE agent_id=?1 AND session_key IN (?2,'session:'||?2)
         UNION ALL SELECT project,NULL,blocked<>0 OR phase<>'complete' FROM session_transcript_deletions
            WHERE agent_id=?1 AND session_key IN (?2,'session:'||?2) LIMIT 5",
        Params::Positional(&[scope.agent_id.as_str().into(), canonical.into()]),
    )?;
    let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
    if authority.allowed_projects().is_some() && (rows.is_empty() || scope.project.is_none()) {
        return Err(Error::AuthorityChanged);
    }
    let unrestricted = authority.allowed_projects().is_none();
    let mut project = scope.project.as_deref();
    for row in 0..rows.len() {
        let stored = rows.value(row, "project").and_then(Value::as_str);
        if (stored != project && (!unrestricted || (stored.is_some() && project.is_some())))
            || rows.value(row, "blocked").and_then(Value::as_i64) != Some(0)
        {
            return Err(Error::AuthorityChanged);
        }
        project = project.or(stored);
        if let Some(compartment) = rows.value(row, "compartment_id").and_then(Value::as_i64) {
            permit.for_transcript_memory(tx, stored.map(str::to_owned), Some(compartment))?;
        }
    }
    Ok(session)
}

fn predicate(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    reader: Option<&ReaderInput>,
) -> Result<ScopePredicate> {
    if let Some(reader) = reader {
        let scope = permit.scope()?;
        if reader
            .projects
            .as_ref()
            .is_some_and(|p| p.len() > MAX_ITEMS)
            || reader
                .restrictions
                .as_ref()
                .is_some_and(|r| r.compartments.len() > MAX_ITEMS)
            || reader
                .session_key
                .as_ref()
                .is_some_and(|key| scope.session_key.as_ref() != Some(key))
        {
            return Err(Error::AuthorityChanged);
        }
        let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
        let scope = crate::isolation_scope::resolve_scope_in_tx(tx, authority, reader)?;
        read_scope_sql("m", &scope, &ScopeColumns::default())
    } else {
        Ok(ScopePredicate {
            sql: " AND m.agent_id=?2 AND m.compartment_id IS NULL".into(),
            params: vec![],
        })
    }
}

fn validate_ids<'a>(ids: impl Iterator<Item = &'a str>, len: usize) -> Result<()> {
    if len > MAX_ITEMS
        || ids
            .into_iter()
            .any(|id| id.trim().is_empty() || id.len() > 4096)
    {
        return Err(Error::Invalid("Invalid session memory IDs".into()));
    }
    Ok(())
}

fn encode<T: serde::Serialize>(input: &T) -> Result<String> {
    let json = serde_json::to_string(input).map_err(|error| Error::Invalid(error.to_string()))?;
    if json.len() > 1_000_000 {
        return Err(Error::LimitExceeded(
            "Session lineage input is too large".into(),
        ));
    }
    Ok(json)
}

fn write(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    reader: Option<&ReaderInput>,
    input: String,
    auxiliary: Value,
    memory_reference: &str,
    statement: &str,
) -> Result<Rows> {
    let session = permit
        .scope()?
        .session_key
        .as_deref()
        .ok_or(Error::AuthorityChanged)?;
    let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
    let ScopePredicate { sql, params } = predicate(tx, permit, reader)?;
    let mut args = vec![
        session.into(),
        permit.scope()?.agent_id.as_str().into(),
        permit.scope()?.project.as_deref().into(),
        permit.now().into(),
        input.into(),
        auxiliary,
        authority.user_id().into(),
        i64::from(authority.local()).into(),
    ];
    args.extend(params);
    tx.query(&format!("WITH available AS (
        SELECT c.key,c.value,m.id FROM json_each(?5) c JOIN memories m ON m.id={memory_reference}
        WHERE m.is_deleted=0 AND m.stale_at IS NULL AND m.superseded_by IS NULL
          AND COALESCE(m.visibility,'global')<>'archived' AND (COALESCE(m.visibility,'global')<>'private' OR ?8 OR m.author_user_id=?7)
          AND (?3 IS NULL OR m.project IS NULL OR m.project=?3){sql}) {statement} RETURNING memory_id"), Params::Positional(&args))
}

fn count(rows: Rows) -> ChangedRows {
    ChangedRows {
        changed: rows.len() as u32,
    }
}

pub(super) fn authorize_candidates(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &RecordSessionCandidatesPayload,
) -> Result<()> {
    session(tx, permit)?;
    validate_ids(
        input.candidates.iter().map(|item| item.id.as_str()),
        input.candidates.len(),
    )?;
    validate_ids(
        input.injected_ids.iter().map(String::as_str),
        input.injected_ids.len(),
    )
}

pub(super) fn record_candidates(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &RecordSessionCandidatesPayload,
) -> Result<ChangedRows> {
    write(tx, permit, input.reader.as_ref(), encode(&input.candidates)?, encode(&input.injected_ids)?.into(), "json_extract(c.value,'$.id')",
        "INSERT OR IGNORE INTO session_memories(id,session_key,agent_id,memory_id,source,effective_score,final_score,rank,was_injected,fts_hit_count,created_at,entity_slot,aspect_slot,is_constraint,structural_density,path_json)
         SELECT lower(hex(randomblob(16))),?1,?2,a.id,json_extract(a.value,'$.source'),json_extract(a.value,'$.effScore'),
           COALESCE(json_extract(a.value,'$.finalScore'),json_extract(a.value,'$.effScore')),a.key,
           EXISTS(SELECT 1 FROM json_each(?6) WHERE value=a.id),0,?4,json_extract(a.value,'$.entitySlot'),json_extract(a.value,'$.aspectSlot'),
           COALESCE(json_extract(a.value,'$.isConstraint'),0),json_extract(a.value,'$.structuralDensity'),json_extract(a.value,'$.pathJson')
         FROM available a ORDER BY a.key").map(count)
}

pub(super) fn authorize_fts(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &TrackSessionFtsPayload,
) -> Result<()> {
    session(tx, permit)?;
    validate_ids(
        input.memory_ids.iter().map(String::as_str),
        input.memory_ids.len(),
    )
}

pub(super) fn track_fts(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &TrackSessionFtsPayload,
) -> Result<ChangedRows> {
    write(tx, permit, input.reader.as_ref(), encode(&input.memory_ids)?, Value::Null, "c.value",
        "INSERT INTO session_memories(id,session_key,agent_id,memory_id,source,effective_score,final_score,rank,was_injected,fts_hit_count,created_at)
         SELECT lower(hex(randomblob(16))),?1,?2,id,'fts_only',0,0,0,0,1,?4 FROM available WHERE 1
         ON CONFLICT(session_key,agent_id,memory_id) DO UPDATE SET fts_hit_count=fts_hit_count+1").map(count)
}

pub(crate) fn authorize_feedback(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &RecordSessionFeedbackPayload,
) -> Result<()> {
    session(tx, permit)?;
    validate_ids(
        input.feedback.keys().map(String::as_str),
        input.feedback.len(),
    )?;
    if input
        .feedback
        .values()
        .any(|score| !(-1.0..=1.0).contains(score))
    {
        return Err(Error::Invalid(
            "Session feedback scores must be between -1 and 1".into(),
        ));
    }
    Ok(())
}

pub(crate) fn record_feedback(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &RecordSessionFeedbackPayload,
) -> Result<ChangedRows> {
    feedback_rows(tx, permit, input, false).map(count)
}

fn feedback_rows(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &RecordSessionFeedbackPayload,
    require_current: bool,
) -> Result<Rows> {
    let scope = permit.scope()?;
    let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
    let mut args = vec![
        scope.session_key.as_deref().into(),
        scope.agent_id.as_str().into(),
        encode(&input.feedback)?.into(),
    ];
    let restricted = !authority.local()
        || scope.project.is_some()
        || input.reader.as_ref().is_some_and(|reader| {
            reader.projects.is_some()
                || reader.restrictions.is_some()
                || reader.session_key.is_some()
        });
    let guard = if restricted || require_current {
        let ScopePredicate { sql, params } = predicate(tx, permit, input.reader.as_ref())?;
        args.extend([
            scope.project.as_deref().into(),
            authority.user_id().into(),
            i64::from(authority.local()).into(),
        ]);
        args.extend(params);
        let current = if require_current {
            " AND m.is_deleted=0 AND m.stale_at IS NULL AND m.superseded_by IS NULL
              AND COALESCE(m.visibility,'global')<>'archived'"
        } else {
            ""
        };
        format!(
            " AND EXISTS(SELECT 1 FROM memories m WHERE m.id=s.memory_id
            AND (?4 IS NULL OR m.project IS NULL OR m.project=?4)
            AND (COALESCE(m.visibility,'global')<>'private' OR ?6 OR m.author_user_id=?5){current}{sql})"
        )
    } else {
        String::new()
    };
    tx.query(&format!("UPDATE session_memories AS s SET
        agent_relevance_score=CASE WHEN s.agent_relevance_score IS NULL THEN c.value
            ELSE (s.agent_relevance_score * s.agent_feedback_count + c.value)/(s.agent_feedback_count + 1) END,
        agent_feedback_count=COALESCE(s.agent_feedback_count,0)+1
        FROM json_each(?3) c WHERE s.session_key=?1 AND s.agent_id=?2 AND s.memory_id=c.key{guard}
        RETURNING memory_id"), Params::Positional(&args))
}

pub(crate) fn record_path_feedback(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &RecordSessionFeedbackPayload,
) -> Result<Vec<String>> {
    authorize_feedback(tx, permit, input)?;
    let rows = feedback_rows(tx, permit, input, true)?;
    (0..rows.len())
        .map(|row| {
            rows.value(row, "memory_id")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or_else(|| Error::Invalid("Feedback update returned no memory id".into()))
        })
        .collect()
}
