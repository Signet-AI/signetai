use super::{insert_premise, not_found, purge_memory_vectors};
use crate::compartments::CompartmentWriteScope;
use crate::domain_authority::Permit;
use crate::domain_contract::SaveAggregateMemoryPayload;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::isolation_admission::classifications_for_write_in_tx;
use crate::isolation_scope::resolve_scope_in_tx;
use crate::memory_write::{insert_hints, insert_row, revision, store_history};
use crate::read_scope::{ScopeColumns, read_scope_sql};
use crate::{Error, Params, Result, Value};
use std::collections::BTreeSet;

fn evidence(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SaveAggregateMemoryPayload,
) -> Result<(BTreeSet<String>, Vec<LineagePremise>)> {
    let scope = permit.scope()?;
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    let read = resolve_scope_in_tx(tx, actor, &input.scope)?;
    let mut labels: BTreeSet<_> = classifications_for_write_in_tx(
        tx,
        &CompartmentWriteScope {
            agent_id: &scope.agent_id,
            session_key: scope.session_key.as_deref(),
            source_id: Some(&input.key),
            parent_compartment: scope.compartment_id,
            principal_user_id: actor.audience_user(),
            ..Default::default()
        },
    )?
    .into_iter()
    .collect();
    let mut premises = Vec::with_capacity(input.source_uses.len());
    for source in &input.source_uses {
        let (kind, sql, columns) = match source.source_kind {
            AggregateEvidenceKind::Memory => (
                DomainEvidenceKind::Memory,
                "SELECT m.compartment_id,m.source_id FROM memories m WHERE m.id=? AND m.agent_id=? AND (? IS NULL OR m.project IS ?) AND m.is_deleted=0 AND m.stale_at IS NULL AND m.superseded_by IS NULL AND m.visibility='global' AND m.scope IS NULL AND COALESCE(m.source_type,'')<>'aggregate-recall'",
                ScopeColumns::default(),
            ),
            AggregateEvidenceKind::OntologyClaim => (
                DomainEvidenceKind::Attribute,
                "SELECT m.compartment_id,m.source_id,m.aspect_compartment,m.entity_compartment,m.memory_compartment FROM (SELECT a.*,p.compartment_id AS aspect_compartment,e.compartment_id AS entity_compartment,src.compartment_id AS memory_compartment,src.project FROM entity_attributes a JOIN entity_aspects p ON p.id=a.aspect_id AND p.agent_id=a.agent_id JOIN entities e ON e.id=p.entity_id AND e.agent_id=a.agent_id LEFT JOIN memories src ON src.id=a.memory_id WHERE a.status='active' AND a.archived_at IS NULL AND a.superseded_by IS NULL AND p.status='active' AND p.archived_at IS NULL AND e.status='active' AND e.archived_at IS NULL AND (a.memory_id IS NULL OR (src.agent_id=a.agent_id AND src.is_deleted=0 AND src.stale_at IS NULL AND src.superseded_by IS NULL))) m WHERE m.id=? AND m.agent_id=? AND (? IS NULL OR m.project IS ?)",
                ScopeColumns {
                    visibility: Some(None),
                    memory: Some(None),
                    session: Some(None),
                    ..Default::default()
                },
            ),
        };
        let predicate = read_scope_sql("m", &read, &columns)?;
        let mut args = vec![
            source.source_id.as_str().into(),
            scope.agent_id.as_str().into(),
            scope.project.as_deref().into(),
            scope.project.as_deref().into(),
        ];
        args.extend(predicate.params);
        let rows = tx.query(
            &format!("{sql}{}", predicate.sql),
            Params::Positional(&args),
        )?;
        if rows.len() != 1 {
            return Err(not_found());
        }
        for column in [
            "aspect_compartment",
            "entity_compartment",
            "memory_compartment",
        ] {
            if let Some(id) = rows.first(column).and_then(Value::as_i64) {
                if matches!(read.compartments(), crate::isolation_scope::Compartments::Only(ids) if !ids.contains(&id))
                {
                    return Err(not_found());
                }
                labels.extend(classifications_for_write_in_tx(
                    tx,
                    &CompartmentWriteScope {
                        agent_id: &scope.agent_id,
                        parent_compartment: Some(id),
                        principal_user_id: actor.audience_user(),
                        ..Default::default()
                    },
                )?);
            }
        }
        labels.extend(classifications_for_write_in_tx(
            tx,
            &CompartmentWriteScope {
                agent_id: &scope.agent_id,
                memory_id: matches!(kind, DomainEvidenceKind::Memory)
                    .then_some(source.source_id.as_str()),
                source_id: rows.first("source_id").and_then(Value::as_str),
                parent_compartment: rows.first("compartment_id").and_then(Value::as_i64),
                principal_user_id: actor.audience_user(),
                ..Default::default()
            },
        )?);
        premises.push(LineagePremise {
            kind,
            id: source.source_id.clone(),
            source_path: source.source_path.clone(),
        });
    }
    Ok((labels, premises))
}

fn visibility(input: &SaveAggregateMemoryPayload) -> &'static str {
    if input
        .source_uses
        .iter()
        .any(|source| matches!(source.source_kind, AggregateEvidenceKind::OntologyClaim))
    {
        "private"
    } else {
        "global"
    }
}

pub(super) fn authorize(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SaveAggregateMemoryPayload,
) -> Result<()> {
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    if !actor.local()
        && (input.author.user_id.as_deref() != actor.write_author_user_id()
            || input.author.credential != actor.credential())
    {
        return Err(Error::AuthorityChanged);
    }
    let bounded = |value: &str, max| !value.trim().is_empty() && value.len() <= max;
    if !bounded(&input.input.content, 2_000_000)
        || !bounded(&input.normalized_content, 2_000_000)
        || !bounded(&input.content_hash, 128)
        || !bounded(&input.key, 4096)
        || !bounded(&input.query, 16384)
        || input.id.as_deref().is_some_and(|id| !bounded(id, 4096))
        || !(1..=256).contains(&input.source_uses.len())
        || input.source_uses.iter().any(|source| {
            source.source_id.trim().is_empty()
                || source
                    .source_path
                    .as_ref()
                    .is_some_and(|path| path.len() > 16384)
        })
        || !matches!(
            (&input.input.visibility, visibility(input)),
            (None, _)
                | (Some(DomainVisibility::Global), "global")
                | (Some(DomainVisibility::Private), "private")
        )
    {
        return Err(Error::Invalid("Invalid aggregate write".into()));
    }
    evidence(tx, permit, input)?;
    Ok(())
}

pub(crate) fn authorize_replay(
    tx: &mut Tx<'_>,
    permit: &Permit,
    reply: &serde_json::Value,
) -> Result<()> {
    let reply: AggregateSaveResult =
        serde_json::from_value(reply.clone()).map_err(|_| Error::AuthorityChanged)?;
    if !reply.saved {
        return Ok(());
    }
    let row = permit.for_row(tx, permit.scope()?.project.clone(), reply.compartment_id)?;
    let current = super::scoped_memory(tx, &row, &reply.memory.id, false)?;
    super::check_version(
        &current,
        &MemoryVersion {
            id: reply.memory.id,
            version: reply.memory.version,
        },
    )?;
    if current.first("is_deleted").and_then(Value::as_i64) != Some(0)
        || current
            .first("superseded_by")
            .and_then(Value::as_str)
            .is_some()
        || current.first("stale_at").and_then(Value::as_str).is_some()
        || current.first("content").and_then(Value::as_str) != reply.memory.content.as_deref()
    {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

pub(super) fn save(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SaveAggregateMemoryPayload,
) -> Result<AggregateSaveResult> {
    let scope = permit.scope()?;
    let (labels, premises) = evidence(tx, permit, input)?;
    let labels: Vec<_> = labels.into_iter().collect();
    let compartment = tx.compartment_for(&labels, permit.now())?;
    let row_permit = permit.for_row(tx, scope.project.clone(), compartment)?;
    let key = input.key.as_str();
    let hash = input.content_hash.as_str();
    let agent = scope.agent_id.as_str();
    let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
    let existing = tx.query("SELECT * FROM memories WHERE agent_id=?1 AND project IS ?2 AND compartment_id IS ?3 AND visibility=?4
        AND (visibility<>'private' OR ?8 OR author_user_id IS ?5) AND scope IS NULL AND is_deleted=0 AND superseded_by IS NULL
        AND (idempotency_key=?6 OR content_hash=?7) ORDER BY
        CASE WHEN source_type='aggregate-recall' AND idempotency_key=?6 THEN 0 WHEN content_hash=?7 THEN 1 ELSE 2 END,id LIMIT 1",
        Params::Positional(&[agent.into(), scope.project.as_deref().into(), compartment.into(), visibility(input).into(), authority.user_id().into(), key.into(), hash.into(), i64::from(authority.uses_agent_audience()).into()]))?;
    let (id, created_at, source_id, refreshed, deduplicated, memory) = if let Some(id) =
        existing.first("id").and_then(Value::as_str)
    {
        super::scoped_memory(tx, &row_permit, id, false)?;
        if existing.first("source_type").and_then(Value::as_str) != Some("aggregate-recall") {
            return Ok(AggregateSaveResult {
                memory: MemoryRevision {
                    id: format!("{key}:unsaved"),
                    version: 0,
                    embedded: false,
                    content: None,
                    r#type: None,
                    tags: None,
                    pinned: None,
                    importance: None,
                },
                saved: false,
                deduplicated: true,
                refreshed: false,
                source_id: None,
                created_at: None,
                compartment_id: None,
            });
        }
        let stale = existing.first("stale_at").and_then(Value::as_str).is_some();
        let created = existing
            .first("created_at")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let source_id = existing
            .first("source_id")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let memory = if stale {
            let prior = tx.query("SELECT source_kind,source_id,source_path FROM derived_memory_sources WHERE derived_memory_id=? AND agent_id=? ORDER BY source_kind,source_id LIMIT 257", Params::Positional(&[id.into(),agent.into()]))?;
            if prior.len() > 256 {
                return Err(Error::LimitExceeded(
                    "Too many existing aggregate sources".into(),
                ));
            }
            let prior: Vec<_> = (0..prior.len())
                .map(|i| {
                    let text = |column| prior.value(i, column).and_then(Value::as_str);
                    serde_json::json!({"source_kind":text("source_kind"),"source_id":text("source_id"),"source_path":text("source_path")})
                })
                .collect();
            let updated = tx.query("UPDATE memories SET content=?1,normalized_content=?2,content_hash=?3,stale_at=NULL,embedding_model=NULL,updated_at=?4,updated_by='signet',update_count=COALESCE(update_count,0)+1,version=version+1
                WHERE id=?5 AND agent_id=?6 AND project IS ?7 AND compartment_id IS ?8 RETURNING *", Params::Positional(&[
                    input.input.content.as_str().into(),input.normalized_content.as_str().into(),hash.into(),permit.now().into(),id.into(),agent.into(),scope.project.as_deref().into(),compartment.into(),
                ]))?;
            store_history(
                tx,
                &row_permit,
                &MemoryHistory {
                    memory_id: id.into(),
                    event: HistoryEvent::Updated,
                    old_content: existing
                        .first("content")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    new_content: Some(input.input.content.clone()),
                    reason: Some("Aggregate evidence changed".into()),
                    changed_by: "signet".into(),
                    author: Some(input.author.clone()),
                    pass_id: None,
                    session_id: None,
                    request_id: None,
                    actor_type: None,
                    metadata: Some(
                        serde_json::json!({"priorSources":prior,"sources":input.source_uses})
                            .to_string(),
                    ),
                },
                "rederived",
            )?;
            purge_memory_vectors(tx, agent, compartment, id)?;
            revision(&updated, 0)?
        } else {
            revision(&existing, 0)?
        };
        (id.to_owned(), created, source_id, stale, !stale, memory)
    } else {
        let id = match &input.id {
            Some(id) => id.clone(),
            None => tx
                .query("SELECT lower(hex(randomblob(16))) AS id", Params::None)?
                .first("id")
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)?
                .to_owned(),
        };
        let memory = insert_row(
            tx,
            &row_permit,
            &MemoryInsert {
                id: id.clone(),
                input: Box::new(MemoryInput {
                    content: input.input.content.clone(),
                    memory_type: Some("semantic".into()),
                    tags: Some(Some(RememberTags::Text("aggregate,recall".into()))),
                    importance: Some(0.75),
                    visibility: Some(if visibility(input) == "global" {
                        DomainVisibility::Global
                    } else {
                        DomainVisibility::Private
                    }),
                    who: Some("signet".into()),
                    why: Some("aggregate recall".into()),
                    source_type: Some("aggregate-recall".into()),
                    source_id: Some(key.into()),
                    idempotency_key: Some(key.into()),
                    pinned: None,
                    created_at: None,
                    review_after: None,
                    time: None,
                    hints: None,
                    structured: None,
                    metadata: None,
                    scope: None,
                    source_path: None,
                    runtime_path: None,
                }),
                author: input.author.clone(),
                evidence: Vec::new(),
                content_hash: hash.into(),
                normalized_content: Some(input.normalized_content.clone()),
                extraction_status: None,
                embedding_model: None,
                extraction_model: None,
                updated_by: Some("signet".into()),
                memory_kind: None,
                evidence_meta: None,
            },
            compartment,
            "memory.created",
        )?;
        (
            id,
            Some(permit.now().into()),
            Some(key.into()),
            false,
            false,
            memory,
        )
    };
    for premise in &premises {
        if premise.id == id && matches!(premise.kind, DomainEvidenceKind::Memory) {
            return Err(Error::Invalid("A memory cannot cite itself".into()));
        }
        let (kind, _, _) = super::evidence_kind(&premise.kind)?;
        insert_premise(tx, &row_permit, &id, premise, kind, None)?;
    }
    insert_hints(tx, &row_permit, &id, compartment, &[input.query.trim()])?;
    Ok(AggregateSaveResult {
        memory,
        saved: true,
        deduplicated,
        refreshed,
        source_id,
        created_at,
        compartment_id: compartment,
    })
}
