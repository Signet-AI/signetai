use super::{not_found, purge_cold_archive, purge_memory_in_tx, purge_summary_in_tx};
use crate::domain_authority::Permit;
use crate::domain_contract::PurgeAuthoredMemoryPagePayload;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::isolation_authorization::{require_permission, require_project};
use crate::isolation_contract::IsolationPermission;
use crate::isolation_scope::{ReadScope, resolve_scope_in_tx};
use crate::read_scope::{ScopeColumns, ScopePredicate, read_scope_sql};
use crate::{Error, Params, Result, Rows, Value};

mod plan;
use plan::{Entry, Kind, Plan, SELECT_LIMIT};

struct Admission {
    reader: Option<ReadScope>,
    job: Option<String>,
    plan: Option<String>,
}

fn admit(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &PurgeAuthoredMemoryPagePayload,
) -> Result<Admission> {
    let scope = permit.scope()?;
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    if scope.session_key.is_some()
        || scope.compartment_id.is_some()
        || !(1..=50).contains(&input.page.limit)
        || actor
            .bound_agent_id()
            .is_some_and(|agent| agent != scope.agent_id)
        || input
            .page
            .cursor
            .as_ref()
            .is_some_and(|cursor| cursor != &scope.agent_id)
        || [
            &input.job_id,
            &input.runtime_id,
            &input.author_user_id,
            &input.classification_id,
        ]
        .into_iter()
        .flatten()
        .any(|value| value.trim().is_empty() || value.len() > 4096)
    {
        return Err(Error::AuthorityChanged);
    }
    let Some(job) = &input.job_id else {
        if !actor.local()
            || input.author_user_id.is_none()
            || input.runtime_id.is_some()
            || input.classification_id.is_some()
            || input.reader.is_some()
        {
            return Err(Error::AuthorityChanged);
        }
        crate::domain_authority::require_writable_agent_in_tx(tx, scope)?;
        return Ok(Admission {
            reader: None,
            job: None,
            plan: None,
        });
    };
    let started = tx.query("SELECT j.kind,json_extract(j.params_json,'$.authoredPurge') AS plan FROM org_jobs j
        WHERE j.id=?1 AND j.status='running' AND j.created_by IS ?2 AND (
          (j.kind='agent_purge' AND ?3 IS NULL AND ?4 IS NULL AND json_extract(j.params_json,'$.agentId')=?5
            AND json_extract(j.params_json,'$.runtimeId')=?6 AND julianday(j.created_at)>=julianday(?7,'-60 seconds')
            AND EXISTS(SELECT 1 FROM agents a WHERE a.id=?5 AND a.archived_at IS NOT NULL AND a.kind<>'organization'))
          OR (j.kind IN ('offboard','classification_author_purge') AND ?6 IS NULL
            AND json_extract(j.params_json,'$.userId')=?3
            AND EXISTS(SELECT 1 FROM users u WHERE u.id=?3 AND u.status='deactivated')
            AND ((j.kind='offboard' AND ?4 IS NULL AND json_extract(j.params_json,'$.mode')='purge')
              OR (j.kind='classification_author_purge' AND json_extract(j.params_json,'$.classificationId')=?4
                AND EXISTS(SELECT 1 FROM classification_audience a WHERE a.classification_id=?4
                  AND ((a.principal_kind='user' AND a.principal_id=?2) OR (a.principal_kind='group'
                    AND a.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?2))))))))",
        Params::Positional(&[job.as_str().into(),actor.user_id().into(),input.author_user_id.as_deref().into(),input.classification_id.as_deref().into(),scope.agent_id.as_str().into(),input.runtime_id.as_deref().into(),permit.now().into()]))?;
    let kind = started
        .first("kind")
        .and_then(Value::as_str)
        .ok_or(Error::AuthorityChanged)?;
    let reader = if kind == "agent_purge" {
        require_permission(actor, IsolationPermission::Admin)?;
        if actor.bound_agent_id().is_some()
            || actor.allowed_projects().is_some()
            || input.reader.is_some()
            || scope.project.is_some()
        {
            return Err(Error::AuthorityChanged);
        }
        None
    } else {
        if kind == "classification_author_purge" {
            require_permission(actor, IsolationPermission::Classify)?;
            if !actor.compliance() {
                return Err(Error::AuthorityChanged);
            }
        } else {
            require_permission(actor, IsolationPermission::Admin)?;
        }
        if tx
            .query(
                "SELECT 1 FROM agents WHERE id=? AND archived_at IS NULL",
                Params::Positional(&[scope.agent_id.as_str().into()]),
            )?
            .is_empty()
        {
            return Err(not_found());
        }
        let reader = input.reader.as_ref().ok_or(Error::AuthorityChanged)?;
        if reader.session_key.is_some() {
            return Err(Error::AuthorityChanged);
        }
        Some(resolve_scope_in_tx(tx, actor, reader)?)
    };
    Ok(Admission {
        reader,
        job: Some(job.clone()),
        plan: started
            .first("plan")
            .and_then(Value::as_str)
            .map(str::to_owned),
    })
}

pub(super) fn authorize(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &PurgeAuthoredMemoryPagePayload,
) -> Result<()> {
    admit(tx, permit, input)?;
    Ok(())
}

fn visibility(
    alias: &str,
    kind: Kind,
    reader: Option<&ReadScope>,
    classification: Option<&str>,
) -> Result<ScopePredicate> {
    let mut clause = match reader {
        Some(reader) => read_scope_sql(
            alias,
            reader,
            &match kind {
                Kind::Memory => ScopeColumns::default(),
                _ => ScopeColumns {
                    visibility: Some(None),
                    memory: Some(None),
                    session: Some(
                        if matches!(kind, Kind::Artifact | Kind::Summary | Kind::Transcript) {
                            Some("session_key")
                        } else {
                            None
                        },
                    ),
                    source: Some(if matches!(kind, Kind::Artifact | Kind::Transcript) {
                        Some("source_id")
                    } else {
                        None
                    }),
                    ..Default::default()
                },
            },
        )?,
        None => ScopePredicate {
            sql: String::new(),
            params: Vec::new(),
        },
    };
    if let Some(classification) = classification {
        clause.sql += &format!(
            " AND EXISTS(SELECT 1 FROM compartment_members WHERE compartment_id={alias}.compartment_id AND classification_id=?)"
        );
        clause.params.push(classification.into());
    }
    Ok(clause)
}

fn live_row(
    tx: &mut Tx<'_>,
    entry: &Entry,
    reader: Option<&ReadScope>,
    classification: Option<&str>,
) -> Result<Rows> {
    let kind = entry.key.kind;
    let (table, id) = kind.table();
    let clause = visibility("x", kind, reader, classification)?;
    let mut args = vec![
        entry.key.id.as_str().into(),
        entry.key.agent.as_str().into(),
        entry.project.as_deref().into(),
        entry.compartment.into(),
    ];
    args.extend(clause.params);
    tx.query(&format!("SELECT x.* FROM {table} x WHERE x.{id}=? AND x.agent_id=? AND x.project IS ? AND x.compartment_id IS ?{}",clause.sql),Params::Positional(&args))
}

fn audit(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &PurgeAuthoredMemoryPagePayload,
    kind: Kind,
    id: &str,
) -> Result<()> {
    let actor = permit.principal().ok_or(Error::AuthorityChanged)?;
    let agent = permit.scope()?.agent_id.as_str();
    let name = kind.name();
    let details = serde_json::json!({"offboardUserId":input.author_user_id,"jobId":input.job_id,"purgedAgentId":if input.runtime_id.is_some() { Some(agent) } else { None }}).to_string();
    tx.execute("INSERT INTO audit_events(id,at,actor_user_id,actor_credential,action,target_kind,target_id,agent_id,outcome,detail_json)
        VALUES (lower(hex(randomblob(16))),?,?,?,?,?,?,?,'ok',?)",Params::Positional(&[permit.now().into(),actor.user_id().into(),actor.credential().into(),format!("{name}.purged").into(),name.into(),id.into(),agent.into(),details.into()]))?;
    Ok(())
}

fn unlink_mixed(tx: &mut Tx<'_>, permit: &Permit, entry: &Entry) -> Result<()> {
    let id = entry.key.id.as_str();
    let scope = permit.scope()?;
    let agent = scope.agent_id.as_str();
    for removed in &entry.unlink {
        let kind = removed.kind.name();
        let key = removed.id.as_str();
        let params = [agent.into(), id.into(), kind.into(), key.into()];
        for sql in [
            "DELETE FROM derived_memory_sources WHERE agent_id=?1 AND derived_memory_id=?2 AND source_kind=?3 AND source_id=?4",
            "DELETE FROM aggregate_evidence_sources WHERE agent_id=?1 AND aggregate_memory_id=?2 AND source_kind=?3 AND source_id=?4",
            "DELETE FROM aggregate_memory_sources WHERE agent_id=?1 AND aggregate_memory_id=?2 AND 'memory'=?3 AND source_memory_id=?4",
        ] {
            tx.execute(sql, Params::Positional(&params))?;
        }
        tx.execute("DELETE FROM evidence_citations WHERE agent_id=?1 AND derived_kind='memory' AND derived_id=?2 AND evidence_kind=?3 AND evidence_id=?4",Params::Positional(&[agent.into(),id.into(),if kind=="ontology_claim" { "attribute" } else { kind }.into(),key.into()]))?;
    }
    tx.execute(
        "UPDATE memories SET stale_at=COALESCE(stale_at,?1) WHERE agent_id=?2 AND id=?3",
        Params::Positional(&[permit.now().into(), agent.into(), id.into()]),
    )?;
    tx.execute("INSERT INTO dreaming_attention(id,agent_id,kind,subject_ref,details_json,priority,compartment_id)
        VALUES(lower(hex(randomblob(16))),?1,'evidence_requeue','memory:'||?2,'{\"reason\":\"source_removed\"}',60,?3)
        ON CONFLICT(agent_id,kind,subject_ref,COALESCE(compartment_id,0)) DO UPDATE SET
        details_json=excluded.details_json,priority=MAX(dreaming_attention.priority,60),generation=dreaming_attention.generation+1,resolved_at=NULL,resolved_by_pass_id=NULL",
        Params::Positional(&[agent.into(),id.into(),scope.compartment_id.into()]))?;
    Ok(())
}

fn remove_evidence(
    tx: &mut Tx<'_>,
    permit: &Permit,
    entry: &Entry,
    row: &Rows,
    parent: bool,
    handoffs: &mut Vec<AuthoredPurgeSourceStructure>,
) -> Result<()> {
    let scope = permit.scope()?;
    let agent = scope.agent_id.as_str();
    let id = entry.key.id.as_str();
    let source = row.first("source_id").and_then(Value::as_str);
    if entry.key.kind == Kind::Artifact
        && let Some(source) = source
    {
        if !parent {
            return Err(Error::Invalid(
                "Source graph cleanup requires the authored purge parent".into(),
            ));
        }
        for table in ["entity_attributes", "entities", "entity_dependencies"] {
            if !tx.query(&format!("SELECT 1 FROM {table} WHERE agent_id=? AND source_id=? AND source_path=? AND compartment_id IS NOT ? LIMIT 1"),Params::Positional(&[agent.into(),source.into(),id.into(),scope.compartment_id.into()]))?.is_empty() {
                return Err(Error::AuthorityChanged);
            }
        }
        handoffs.push(AuthoredPurgeSourceStructure {
            agent_id: agent.into(),
            source_id: source.into(),
            source_path: id.into(),
        });
    }
    let archives = tx.query("SELECT archive_id FROM memories_cold WHERE agent_id=?1 AND project IS ?2 AND compartment_id IS ?3 AND provenance_resolved=1 AND (source_id=?4 OR cold_source_id=?4) LIMIT 51",Params::Positional(&[agent.into(),scope.project.as_deref().into(),scope.compartment_id.into(),id.into()]))?;
    if archives.len() > 50 {
        return Err(Error::LimitExceeded(
            "Too many evidence archives in one purge page".into(),
        ));
    }
    for index in 0..archives.len() {
        let archive = archives
            .value(index, "archive_id")
            .and_then(Value::as_str)
            .ok_or(Error::AuthorityChanged)?;
        purge_cold_archive(tx, permit, archive)?;
    }
    match entry.key.kind {
        Kind::Document => {
            let jobs = tx.query("SELECT COALESCE(MAX(lease_generation),0) AS generation FROM (SELECT lease_generation FROM memory_jobs WHERE document_id=? LIMIT 101)", Params::Positional(&[id.into()]))?;
            let generation = jobs
                .first("generation")
                .and_then(Value::as_i64)
                .and_then(|value| u64::try_from(value).ok())
                .ok_or(Error::AuthorityChanged)?;
            crate::jobs::purge_document_in_tx(
                tx,
                permit,
                &DocumentDeletion {
                    document_id: id.into(),
                    generation,
                    page: DomainPage {
                        limit: 100,
                        cursor: None,
                    },
                },
            )?;
        }
        Kind::Artifact => {
            tx.execute(
                "DELETE FROM memory_artifacts WHERE source_path=? AND agent_id=?",
                Params::Positional(&[id.into(), agent.into()]),
            )?;
        }
        _ => return Err(Error::AuthorityChanged),
    }
    Ok(())
}

fn apply(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &PurgeAuthoredMemoryPagePayload,
    entry: &Entry,
    admission: &Admission,
    parent: bool,
    output: &mut AuthoredPurgeProgress,
) -> Result<()> {
    if entry.key.agent != permit.scope()?.agent_id {
        return Err(Error::AuthorityChanged);
    }
    require_project(
        permit.principal().ok_or(Error::AuthorityChanged)?,
        entry.project.as_deref(),
    )?;
    let row_permit = permit
        .for_row(tx, entry.project.clone(), entry.compartment)?
        .authored_purge_row();
    let row = live_row(
        tx,
        entry,
        admission.reader.as_ref(),
        input.classification_id.as_deref(),
    )?;
    if row.is_empty() {
        let (table, key) = entry.key.kind.table();
        if tx
            .query(
                &format!("SELECT 1 FROM {table} WHERE {key}=? AND agent_id=? LIMIT 1"),
                Params::Positional(&[
                    entry.key.id.as_str().into(),
                    entry.key.agent.as_str().into(),
                ]),
            )?
            .is_empty()
        {
            return Ok(());
        }
        return Err(Error::AuthorityChanged);
    }
    let clock = match entry.key.kind {
        Kind::Cold => "archived_at",
        Kind::Summary => "created_at",
        _ => "updated_at",
    };
    if row.first("author_user_id").and_then(Value::as_str) != entry.author.as_deref()
        || row.first(clock).and_then(Value::as_str) != entry.revision_at.as_deref()
    {
        return Err(Error::AuthorityChanged);
    }
    if let Some(version) = entry.version {
        super::check_version(
            &row,
            &MemoryVersion {
                id: entry.key.id.clone(),
                version,
            },
        )?;
    }
    if !entry.unlink.is_empty() {
        unlink_mixed(tx, &row_permit, entry)?;
        return Ok(());
    }
    let id = entry.key.id.as_str();
    match entry.key.kind {
        Kind::Cold => {
            output.counts.memories_cold += purge_cold_archive(tx, &row_permit, id)?.changed
        }
        Kind::Memory => {
            output.counts.memories += purge_memory_in_tx(
                tx,
                &row_permit,
                &MemoryVersion {
                    id: id.into(),
                    version: entry.version.ok_or(Error::AuthorityChanged)?,
                },
            )?
            .changed
        }
        Kind::Summary => {
            output.counts.session_summaries += purge_summary_in_tx(
                tx,
                &row_permit,
                &SummaryDeletion {
                    summary_id: id.into(),
                },
            )?
            .changed
        }
        Kind::Document | Kind::Artifact => {
            remove_evidence(
                tx,
                &row_permit,
                entry,
                &row,
                parent,
                &mut output.source_structures,
            )?;
            if entry.key.kind == Kind::Document {
                output.counts.documents += 1;
            } else {
                output.counts.memory_artifacts += 1;
            }
        }
        _ => return Err(Error::AuthorityChanged),
    }
    audit(tx, &row_permit, input, entry.key.kind, id)
}

fn page(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &PurgeAuthoredMemoryPagePayload,
    parent: bool,
) -> Result<AuthoredPurgeProgress> {
    let admission = admit(tx, permit, input)?;
    let scope = permit.scope()?;
    let mut plan = if let Some(saved) = &admission.plan {
        if saved.len() > 2_000_000 {
            return Err(Error::LimitExceeded("Authored purge plan too large".into()));
        }
        let parsed: Plan = serde_json::from_str(saved).map_err(|_| Error::AuthorityChanged)?;
        if parsed.project != scope.project || parsed.entries.len() > SELECT_LIMIT {
            return Err(Error::AuthorityChanged);
        }
        parsed
    } else {
        plan::build(tx, permit, input, &admission)?
    };
    let mut output = AuthoredPurgeProgress {
        progress: DomainProgress {
            changed: 0,
            cursor: None,
            complete: false,
        },
        remaining: 0,
        counts: AuthoredPurgeCounts {
            memories: 0,
            memories_cold: 0,
            documents: 0,
            memory_artifacts: 0,
            session_summaries: 0,
        },
        blocked: plan.blocked,
        hidden_material_remains: plan.hidden,
        source_structures: Vec::new(),
    };
    if plan.blocked {
        return Ok(output);
    }
    if input.page.cursor.is_some()
        && plan
            .entries
            .first()
            .is_some_and(|entry| entry.key.agent != scope.agent_id)
    {
        return Err(Error::AuthorityChanged);
    }
    let count = plan
        .entries
        .iter()
        .take(input.page.limit as usize)
        .take_while(|entry| entry.key.agent == scope.agent_id)
        .count();
    if admission.job.is_none() && count != plan.entries.len() {
        return Err(Error::LimitExceeded(
            "A multi-page authored purge requires a durable job".into(),
        ));
    }
    let memory_ids: Vec<_> = plan.entries[..count]
        .iter()
        .filter(|entry| entry.key.kind == Kind::Memory && entry.unlink.is_empty())
        .map(|entry| entry.key.id.as_str())
        .collect();
    if !memory_ids.is_empty() {
        let current = plan::load_premises(tx, &memory_ids)?;
        for entry in &plan.entries[..count] {
            if entry.key.kind == Kind::Memory
                && entry.unlink.is_empty()
                && current
                    .get(&(entry.key.id.clone(), entry.key.agent.clone()))
                    .is_some_and(|(keys, unknown)| {
                        *unknown || keys.iter().any(|key| !entry.premises.contains(key))
                    })
            {
                return Err(Error::AuthorityChanged);
            }
        }
    }
    for entry in plan.entries.drain(..count) {
        apply(tx, permit, input, &entry, &admission, parent, &mut output)?;
    }
    output.progress.changed = count as u32;
    output.remaining = plan.entries.len() as u32;
    output.progress.complete = plan.entries.is_empty();
    output.progress.cursor = plan.entries.first().map(|entry| entry.key.agent.clone());
    if let Some(job) = admission.job {
        if plan.entries.is_empty() {
            tx.execute("UPDATE org_jobs SET params_json=json_remove(params_json,'$.authoredPurge') WHERE id=? AND status='running'",Params::Positional(&[job.as_str().into()]))?;
        } else {
            let serialized = serde_json::to_string(&plan).map_err(|_| Error::AuthorityChanged)?;
            if serialized.len() > 2_000_000 {
                return Err(Error::LimitExceeded("Authored purge plan too large".into()));
            }
            tx.execute("UPDATE org_jobs SET params_json=json_set(params_json,'$.authoredPurge',json(?)) WHERE id=? AND status='running'",Params::Positional(&[serialized.into(),job.as_str().into()]))?;
        }
    }
    Ok(output)
}

pub(super) fn standalone(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &PurgeAuthoredMemoryPagePayload,
) -> Result<AuthoredPurgeProgress> {
    page(tx, permit, input, false)
}

pub(super) fn mixed(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &PurgeAuthoredMemoryPagePayload,
) -> Result<AuthoredPurgeProgress> {
    page(tx, permit, input, true)
}
