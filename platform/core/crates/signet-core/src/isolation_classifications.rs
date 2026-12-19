mod access;
mod closure;
mod graph;
mod imports;
mod jobs;
mod store;
mod supersede;

use access::{APPLIERS, AUDIENCE, Actor, Caller, compliance};
use imports::{ImportBind, ImportCreate, ImportIdentity};
use store::{Store, denied, text};

use crate::executor::Tx;
use crate::isolation_authorization::{
    Authority, AuthorityKind, require_agent_in_tx, require_principal_in_tx,
};
use crate::isolation_contract::{
    AllCompartments, ClassificationDefinition, ClassificationImportRequest,
    ClassificationImportResponse, ClassificationMutateRequest, ClassificationMutateResponse,
    ClassificationRead, ClassificationReadRequest, ClassificationReadResponse,
    ClassificationReconcileSupersedeRequest, ClassificationReconcileSupersedeResponse,
    ClassificationTextUpdate, ClassificationVisibility, CompartmentSet, IdRow, IsolationErrorCode,
    IsolationPrincipal, IsolationRequest, SupersedeOutcome,
};
use crate::isolation_scope::{Compartments, resolve_scope_in_tx};
use crate::{Result, Value};

fn compartment_set(compartments: &Compartments) -> CompartmentSet {
    match compartments {
        Compartments::All => CompartmentSet::All(AllCompartments::All),
        Compartments::Only(ids) => CompartmentSet::Ids(ids.clone()),
    }
}

fn mutation_principal(request: &ClassificationMutateRequest) -> (&IsolationPrincipal, &str, &str) {
    use ClassificationMutateRequest as M;
    match request {
        M::Create {
            principal,
            request_id,
            now,
            ..
        }
        | M::Update {
            principal,
            request_id,
            now,
            ..
        }
        | M::Audience {
            principal,
            request_id,
            now,
            ..
        }
        | M::Appliers {
            principal,
            request_id,
            now,
            ..
        }
        | M::Enqueue {
            principal,
            request_id,
            now,
            ..
        }
        | M::Execute {
            principal,
            request_id,
            now,
            ..
        }
        | M::Cancel {
            principal,
            request_id,
            now,
            ..
        }
        | M::RecordError {
            principal,
            request_id,
            now,
            ..
        }
        | M::Rebuild {
            principal,
            request_id,
            now,
            ..
        }
        | M::Recover {
            principal,
            request_id,
            now,
            ..
        } => (principal, request_id, now),
    }
}

fn import_principal(request: &ClassificationImportRequest) -> (&IsolationPrincipal, &str, &str) {
    use ClassificationImportRequest as I;
    match request {
        I::ImportIdentity {
            principal,
            request_id,
            now,
            ..
        }
        | I::ImportCreate {
            principal,
            request_id,
            now,
            ..
        }
        | I::ImportBind {
            principal,
            request_id,
            now,
            ..
        }
        | I::ImportDocument {
            principal,
            request_id,
            now,
            ..
        } => (principal, request_id, now),
    }
}

fn require_job_principal(authority: &Authority, job_id: &str) -> Result<()> {
    match authority.kind() {
        AuthorityKind::Local => Ok(()),
        AuthorityKind::SystemJob if authority.job_id() == Some(job_id) => Ok(()),
        _ => Err(denied(IsolationErrorCode::Permission)),
    }
}

fn check_mutation(
    store: &mut Store<'_, '_>,
    caller: &Caller<'_>,
    request: &ClassificationMutateRequest,
) -> Result<()> {
    use ClassificationMutateRequest as M;
    match request {
        M::Create { .. } | M::Recover { .. } => compliance(&caller.actor),
        M::Rebuild { agent_id, .. } => {
            compliance(&caller.actor)?;
            match agent_id {
                Some(agent) => require_agent_in_tx(store.tx, caller.authority, agent),
                None => Ok(()),
            }
        }
        M::Update { id, .. } | M::Audience { id, .. } | M::Appliers { id, .. } => {
            compliance(&caller.actor)?;
            store.definition(id, &caller.actor).map(drop)
        }
        M::Enqueue {
            id, target, remove, ..
        } => store.authorize(target, id, &caller.actor, Some(caller), *remove, false),
        M::Cancel { job_id, .. } => {
            compliance(&caller.actor)?;
            if caller.actor.allowed_projects.is_some() {
                return Err(denied(IsolationErrorCode::Permission));
            }
            let job = store
                .one(
                    "SELECT params_json FROM org_jobs WHERE id=? AND kind IN('classify','classify-preparing','classify-cancelling') AND (? IS NULL OR json_extract(params_json,'$.target.agentId')=?)",
                    &[
                        job_id.as_str().into(),
                        caller.actor.bound_agent_id.clone().into(),
                        caller.actor.bound_agent_id.clone().into(),
                    ],
                )?
                .ok_or_else(|| denied(IsolationErrorCode::NotFound))?;
            let enqueued = jobs::Enqueued::parse(text(&job, "params_json"))
                .ok_or_else(|| store::invalid("invalid_job"))?;
            store.authorize(
                &enqueued.target,
                &enqueued.id,
                &caller.actor,
                Some(caller),
                true,
                false,
            )
        }
        M::Execute { job_id, .. } | M::RecordError { job_id, .. } => {
            require_job_principal(caller.authority, job_id)
        }
    }
}

fn check_import(
    store: &mut Store<'_, '_>,
    caller: &Caller<'_>,
    request: &ClassificationImportRequest,
) -> Result<()> {
    use ClassificationImportRequest as I;
    if caller.authority.kind() == AuthorityKind::SystemJob {
        return Err(denied(IsolationErrorCode::Permission));
    }
    match request {
        I::ImportIdentity {
            agent_id,
            classification_id,
            job_id: None,
            ..
        }
        | I::ImportCreate {
            agent_id,
            classification_id,
            ..
        }
        | I::ImportDocument {
            agent_id,
            classification_id,
            ..
        } => {
            require_agent_in_tx(store.tx, caller.authority, agent_id)?;
            store
                .import_labels(caller, agent_id, classification_id.as_deref())
                .map(drop)
        }
        I::ImportIdentity { agent_id, .. } | I::ImportBind { agent_id, .. } => {
            require_agent_in_tx(store.tx, caller.authority, agent_id)
        }
    }
}

fn check_reconcile(
    store: &mut Store<'_, '_>,
    caller: &Caller<'_>,
    request: &ClassificationReconcileSupersedeRequest,
) -> Result<()> {
    let agent = store
        .one(
            "SELECT agent_id FROM memories WHERE id=?",
            &[request.memory_id.as_str().into()],
        )?
        .and_then(|r| text(&r, "agent_id").map(str::to_owned))
        .ok_or_else(|| denied(IsolationErrorCode::NotFound))?;
    match caller.authority.kind() {
        AuthorityKind::Local => Ok(()),
        AuthorityKind::SystemJob if caller.authority.bound_agent_id() == Some(agent.as_str()) => {
            Ok(())
        }
        AuthorityKind::SystemJob => Err(denied(IsolationErrorCode::NotFound)),
        _ => require_agent_in_tx(store.tx, caller.authority, &agent),
    }
}

pub fn authorize_in_tx(
    tx: &mut Tx<'_>,
    request: &IsolationRequest,
    authority: &Authority,
) -> Result<()> {
    match request {
        IsolationRequest::ClassificationMutate(request) => {
            let (principal, request_id, now) = mutation_principal(request);
            let mut store = Store::new(tx, request_id, now)?;
            check_mutation(&mut store, &Caller::new(authority, principal), request)
        }
        IsolationRequest::ClassificationImport(request) => {
            let (principal, request_id, now) = import_principal(request);
            let mut store = Store::new(tx, request_id, now)?;
            check_import(&mut store, &Caller::new(authority, principal), request)
        }
        IsolationRequest::ClassificationReconcileSupersede(request) => {
            let mut store = Store::new(tx, &request.request_id, &request.now)?;
            check_reconcile(
                &mut store,
                &Caller::new(authority, &request.principal),
                request,
            )
        }
        _ => Ok(()),
    }
}

pub fn classification_read(
    tx: &mut Tx<'_>,
    request: &ClassificationReadRequest,
) -> Result<ClassificationReadResponse> {
    let authority = require_principal_in_tx(tx, &request.reader.principal, None)?;
    let caller = Caller::new(&authority, &request.reader.principal);
    let mut store = Store::reader(tx);
    Ok(match &request.read {
        ClassificationRead::Readable => {
            ClassificationReadResponse::Readable(compartment_set(&store.readable(&authority)?))
        }
        ClassificationRead::Visibility => {
            ClassificationReadResponse::Visibility(match authority.kind() {
                AuthorityKind::Local => ClassificationVisibility {
                    organization_mode: false,
                    compartments: CompartmentSet::All(AllCompartments::All),
                    in_flight_user_id: None,
                },
                AuthorityKind::HostOperator => ClassificationVisibility {
                    organization_mode: true,
                    compartments: CompartmentSet::Ids(Vec::new()),
                    in_flight_user_id: None,
                },
                AuthorityKind::User => {
                    let scope = resolve_scope_in_tx(store.tx, &authority, &request.reader)?;
                    ClassificationVisibility {
                        organization_mode: true,
                        compartments: compartment_set(scope.compartments()),
                        in_flight_user_id: scope.in_flight_user_id().map(str::to_owned),
                    }
                }
                AuthorityKind::Legacy | AuthorityKind::SystemJob => {
                    return Err(denied(IsolationErrorCode::Unauthorized));
                }
            })
        }
        ClassificationRead::List { include_principals } => ClassificationReadResponse::List(
            store.list_definitions(&caller.actor, *include_principals)?,
        ),
        ClassificationRead::Get {
            id,
            include_principals,
        } => {
            let row = store.definition(id, &caller.actor)?;
            ClassificationReadResponse::Get(store.definition_view(
                &row,
                &caller.actor,
                *include_principals,
            )?)
        }
        ClassificationRead::Preview { id, target } => {
            store.authorize(target, id, &caller.actor, Some(&caller), false, true)?;
            let scope = resolve_scope_in_tx(store.tx, &authority, &request.reader)?;
            ClassificationReadResponse::Preview(store.preview(target, &scope)?)
        }
        ClassificationRead::Items { id, cursor } => {
            let scope = resolve_scope_in_tx(store.tx, &authority, &request.reader)?;
            ClassificationReadResponse::Items(store.items(
                id,
                &caller.actor,
                cursor.as_deref(),
                &scope,
            )?)
        }
    })
}

fn updated_definition(
    store: &mut Store<'_, '_>,
    id: &str,
    actor: &Actor,
) -> Result<ClassificationDefinition> {
    let row = store.definition(id, actor)?;
    store.definition_view(&row, actor, true)
}

fn text_update(update: Option<&ClassificationTextUpdate>, old: Value) -> Value {
    match update {
        None => old,
        Some(ClassificationTextUpdate::Set { value }) => value.as_str().into(),
        Some(ClassificationTextUpdate::Clear) => Value::Null,
    }
}

pub fn classification_mutate(
    tx: &mut Tx<'_>,
    request: &ClassificationMutateRequest,
) -> Result<ClassificationMutateResponse> {
    use ClassificationMutateRequest as M;
    let (principal, request_id, now) = mutation_principal(request);
    let authority = require_principal_in_tx(tx, principal, Some(now))?;
    let caller = Caller::new(&authority, principal);
    let mut store = Store::new(tx, request_id, now)?;
    check_mutation(&mut store, &caller, request)?;
    let actor = &caller.actor;
    Ok(match request {
        M::Create {
            name,
            color,
            description,
            audience,
            appliers,
            ..
        } => {
            if store.exists(
                "SELECT 1 FROM classifications WHERE name=?",
                &[name.as_str().into()],
            )? {
                return Err(denied(IsolationErrorCode::NameConflict));
            }
            let id = store.id("cls");
            let at = store.now.clone();
            store.run(
                "INSERT INTO classifications(id,name,color,description,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
                &[
                    id.as_str().into(),
                    name.as_str().into(),
                    color.clone().into(),
                    description.clone().into(),
                    actor.user_id.clone().into(),
                    at.as_str().into(),
                    at.into(),
                ],
            )?;
            store.principals(AUDIENCE, &id, audience)?;
            store.principals(APPLIERS, &id, appliers)?;
            store.audit(
                actor,
                "classification.create",
                None,
                &id,
                &serde_json::json!({}),
                "ok",
            )?;
            ClassificationMutateResponse::Create(IdRow { id })
        }
        M::Update {
            id,
            name,
            color,
            description,
            archived,
            ..
        } => {
            let old = store.definition(id, actor)?;
            if let Some(name) = name
                && store.exists(
                    "SELECT 1 FROM classifications WHERE name=? AND id<>?",
                    &[name.as_str().into(), id.as_str().into()],
                )?
            {
                return Err(denied(IsolationErrorCode::NameConflict));
            }
            let at = store.now.clone();
            let archived_at = match archived {
                None => store::cell(&old, "archived_at"),
                Some(true) => at.as_str().into(),
                Some(false) => Value::Null,
            };
            store.run(
                "UPDATE classifications SET name=?,color=?,description=?,archived_at=?,updated_at=? WHERE id=?",
                &[
                    name.clone().map_or_else(|| store::cell(&old, "name"), Value::from),
                    text_update(color.as_ref(), store::cell(&old, "color")),
                    text_update(description.as_ref(), store::cell(&old, "description")),
                    archived_at,
                    at.into(),
                    id.as_str().into(),
                ],
            )?;
            store.audit(
                actor,
                "classification.update",
                None,
                id,
                &serde_json::json!({}),
                "ok",
            )?;
            ClassificationMutateResponse::Update(updated_definition(&mut store, id, actor)?)
        }
        M::Audience { id, principals, .. } => {
            store.principals(AUDIENCE, id, principals)?;
            store.audit(
                actor,
                "classification.audience",
                None,
                id,
                &serde_json::json!({}),
                "ok",
            )?;
            ClassificationMutateResponse::Audience(updated_definition(&mut store, id, actor)?)
        }
        M::Appliers { id, principals, .. } => {
            store.principals(APPLIERS, id, principals)?;
            store.audit(
                actor,
                "classification.appliers",
                None,
                id,
                &serde_json::json!({}),
                "ok",
            )?;
            ClassificationMutateResponse::Appliers(updated_definition(&mut store, id, actor)?)
        }
        M::Enqueue {
            id, target, remove, ..
        } => ClassificationMutateResponse::Enqueue(store.enqueue(&caller, id, target, *remove)?),
        M::Execute { job_id, .. } => ClassificationMutateResponse::Execute(store.execute(job_id)?),
        M::Cancel { job_id, .. } => {
            ClassificationMutateResponse::Cancel(store.cancel_job(&caller, job_id)?)
        }
        M::RecordError { job_id, error, .. } => {
            ClassificationMutateResponse::RecordError(store.record_error(job_id, error)?)
        }
        M::Rebuild {
            agent_id, cursor, ..
        } => ClassificationMutateResponse::Rebuild(
            store.rebuild(agent_id.as_deref(), cursor.as_ref())?,
        ),
        M::Recover { cursor, .. } => {
            ClassificationMutateResponse::Recover(store.recover(cursor.as_deref())?)
        }
    })
}

pub fn classification_import(
    tx: &mut Tx<'_>,
    request: &ClassificationImportRequest,
) -> Result<ClassificationImportResponse> {
    use ClassificationImportRequest as I;
    let (principal, request_id, now) = import_principal(request);
    let authority = require_principal_in_tx(tx, principal, Some(now))?;
    let caller = Caller::new(&authority, principal);
    let mut store = Store::new(tx, request_id, now)?;
    check_import(&mut store, &caller, request)?;
    Ok(match request {
        I::ImportIdentity {
            agent_id,
            classification_id,
            job_id,
            content_hash,
            new_generation,
            legacy_sources,
            ..
        } => ClassificationImportResponse::ImportIdentity(store.import_identity(
            &caller,
            &ImportIdentity {
                agent_id,
                classification_id: classification_id.as_deref(),
                job_id: job_id.as_deref(),
                content_hash,
                new_generation: *new_generation,
                legacy_sources,
            },
        )?),
        I::ImportCreate {
            job_id,
            agent_id,
            schema_id,
            duplicate_mode,
            files,
            classification_id,
            ..
        } => ClassificationImportResponse::ImportCreate(store.import_create(
            &caller,
            &ImportCreate {
                job_id,
                agent_id,
                schema_id: schema_id.as_deref(),
                duplicate_mode: *duplicate_mode,
                files,
                classification_id: classification_id.as_deref(),
            },
        )?),
        I::ImportBind {
            agent_id,
            job_id,
            file_id,
            generation,
            source_id,
            duplicate_source_id,
            ..
        } => ClassificationImportResponse::ImportBind(store.import_bind(
            &caller,
            &ImportBind {
                agent_id,
                job_id,
                file_id,
                generation: *generation,
                source_id,
                duplicate_source_id: duplicate_source_id.as_deref(),
            },
        )?),
        I::ImportDocument {
            job_id,
            agent_id,
            source_id,
            duplicate_source_id,
            classification_id,
            ..
        } => ClassificationImportResponse::ImportDocument(store.import_document(
            &caller,
            job_id,
            agent_id,
            source_id,
            duplicate_source_id.as_deref(),
            classification_id.as_deref(),
        )?),
    })
}

pub fn classification_reconcile_supersede(
    tx: &mut Tx<'_>,
    request: &ClassificationReconcileSupersedeRequest,
) -> Result<ClassificationReconcileSupersedeResponse> {
    let authority = require_principal_in_tx(tx, &request.principal, Some(&request.now))?;
    let caller = Caller::new(&authority, &request.principal);
    let mut store = Store::new(tx, &request.request_id, &request.now)?;
    check_reconcile(&mut store, &caller, request)?;
    let before = superseder(&mut store, &request.memory_id)?;
    store.reconcile_supersede(&request.memory_id, &request.cause)?;
    let after = superseder(&mut store, &request.memory_id)?;
    Ok(ClassificationReconcileSupersedeResponse {
        memory_id: request.memory_id.clone(),
        outcome: match (&before, &after) {
            (Some(_), None) => SupersedeOutcome::Detached,
            (None, Some(_)) => SupersedeOutcome::Restored,
            _ => SupersedeOutcome::Unchanged,
        },
        superseder_id: after,
    })
}

fn superseder(store: &mut Store<'_, '_>, memory: &str) -> Result<Option<String>> {
    Ok(store
        .one(
            "SELECT superseded_by FROM memories WHERE id=?",
            &[memory.into()],
        )?
        .and_then(|r| text(&r, "superseded_by").map(str::to_owned)))
}

pub fn reconcile_supersede_in_tx(
    tx: &mut Tx<'_>,
    memory_id: &str,
    cause: &str,
    request_id: &str,
    now: &str,
) -> Result<()> {
    Store::new(tx, request_id, now)?.reconcile_supersede(memory_id, cause)
}

pub fn detach_narrowing_supersede_in_tx(
    tx: &mut Tx<'_>,
    memory_id: &str,
    cause: &str,
    request_id: &str,
    now: &str,
) -> Result<Option<String>> {
    Store::new(tx, request_id, now)?.detach_narrowing_supersede_link(memory_id, cause)
}

pub fn supersede_audience_covers_in_tx(
    tx: &mut Tx<'_>,
    predecessor: &str,
    superseder: &str,
) -> Result<bool> {
    Store::reader(tx).supersede_audience_covers(predecessor, superseder)
}

pub fn admit_import_in_tx(
    tx: &mut Tx<'_>,
    agent_id: &str,
    source_id: &str,
    encoded_labels: Option<&str>,
    author_user_id: Option<&str>,
    now: &str,
) -> Result<Vec<String>> {
    if agent_id.is_empty() {
        return Err(denied(IsolationErrorCode::AgentRequired));
    }
    Ok(Store::new(tx, "", now)?
        .admit_import_source(agent_id, source_id, encoded_labels, author_user_id)?
        .into_iter()
        .collect())
}

pub struct ClosureRoot<'a> {
    pub table: &'a str,
    pub key: &'a str,
    pub agent_id: &'a str,
}

pub const MAX_CLOSURE_ROOTS: usize = 100;

pub fn classification_closure_in_tx(
    tx: &mut Tx<'_>,
    roots: &[ClosureRoot<'_>],
    request_id: &str,
    now: &str,
) -> Result<u64> {
    if roots.len() > MAX_CLOSURE_ROOTS {
        return Err(store::invalid("too_many_closure_roots"));
    }
    let mut store = Store::new(tx, request_id, now)?;
    let mut selected = Vec::new();
    for root in roots {
        if root.agent_id.is_empty() {
            return Err(denied(IsolationErrorCode::AgentRequired));
        }
        let Some(info) = store.table(root.table)? else {
            continue;
        };
        selected.extend(store.content_rows(
            root.table,
            &format!("{}=? AND agent_id=?", info.key),
            &[root.key.into(), root.agent_id.into()],
            None,
        )?);
    }
    let updated = store.recompute(selected, true, Some(jobs::TURN_ROWS))?;
    u64::try_from(updated).map_err(|e| store::invalid(&e.to_string()))
}
