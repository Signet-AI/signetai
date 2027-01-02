mod access;
mod closure;
mod dreaming;
mod graph;
mod imports;
mod jobs;
mod store;
mod supersede;

use access::{APPLIERS, AUDIENCE, Actor, Caller, compliance};
pub(crate) use dreaming::{
    DreamingMutationTable, EvidenceKind, EvidenceRef, ScopeSource, SemanticCitationKind,
};
use imports::{ImportBind, ImportCreate, ImportIdentity};
pub(crate) use store::Store;
use store::{denied, text};

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DreamingPartition {
    pub agent_id: String,
    pub compartment_id: Option<i64>,
}

pub(crate) fn check_memory_pass_in_tx(
    tx: &mut Tx<'_>,
    id: &str,
    agent: &str,
    pass: &str,
) -> Result<()> {
    let mut store = Store::reader(tx);
    let partition = store.dreaming_pass_partition(pass, Some(agent))?;
    store.assert_dreaming_mutation_label(DreamingMutationTable::Memories, id, &partition)
}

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
    IsolationPermission, IsolationPrincipal, IsolationRequest, IsolationRole, SupersedeOutcome,
};
use crate::isolation_relabel::{RelabelQuery, relabel_marker};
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
        | M::Rearm {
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
        M::Create { .. } | M::Rearm { .. } | M::Recover { .. } | M::Rebuild { .. } => {
            compliance(&caller.actor)
        }
        M::Update { id, .. } | M::Audience { id, .. } | M::Appliers { id, .. } => {
            compliance(&caller.actor)?;
            store.definition(id, &caller.actor).map(drop)
        }
        M::Enqueue {
            id, target, remove, ..
        } => store.authorize(target, id, &caller.actor, Some(caller), *remove, false),
        M::Cancel { job_id, .. } => store.authorize_cancel(caller, job_id),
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
            check_mutation(&mut store, &Caller::new(authority, principal, now), request)
        }
        IsolationRequest::ClassificationImport(request) => {
            let (principal, request_id, now) = import_principal(request);
            let mut store = Store::new(tx, request_id, now)?;
            check_import(&mut store, &Caller::new(authority, principal, now), request)
        }
        IsolationRequest::ClassificationReconcileSupersede(request) => {
            let mut store = Store::new(tx, &request.request_id, &request.now)?;
            check_reconcile(
                &mut store,
                &Caller::new(authority, &request.principal, &request.now),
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
    let authority =
        require_principal_in_tx(tx, &request.reader.principal, Some(&request.reader.now))?;
    let caller = Caller::new(&authority, &request.reader.principal, &request.reader.now);
    let mut store = Store::reader(tx);
    Ok(match &request.read {
        ClassificationRead::Readable => {
            ClassificationReadResponse::Readable(compartment_set(&store.readable(&authority)?))
        }
        ClassificationRead::Settled {
            memory_id,
            messages,
            since,
            message_id,
        } => {
            resolve_scope_in_tx(store.tx, &authority, &request.reader)?;
            let query = RelabelQuery {
                memory_id: memory_id.as_deref(),
                messages: *messages,
                message_id: message_id.as_deref(),
            };
            ClassificationReadResponse::Settled(relabel_marker(
                store.tx,
                &authority,
                &request.reader,
                query,
                since.as_deref(),
            )?)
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
        ClassificationRead::ReadableBy { user_id } => {
            let inspector = authority.local()
                || authority.user_id() == Some(user_id.as_str())
                || (authority.has(IsolationPermission::Audit)
                    && (authority.role() == IsolationRole::Admin || authority.compliance()));
            if !inspector {
                return Err(denied(IsolationErrorCode::Permission));
            }
            let subject = Actor {
                user_id: Some(user_id.clone()),
                group_ids: Vec::new(),
                local: false,
                compliance: false,
                bound_agent_id: None,
                allowed_projects: None,
                credential: "system:access-inspection".into(),
            };
            ClassificationReadResponse::ReadableBy(store.list_definitions(&subject, false)?)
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
    let caller = Caller::new(&authority, principal, now);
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
            let progress = store.cancel_job(&caller, job_id)?;
            crate::isolation_shards::sync_removal_writers_in_tx(store.tx)?;
            ClassificationMutateResponse::Cancel(progress)
        }
        M::Rearm { job_id, .. } => {
            let progress = store.rearm(job_id)?;
            crate::isolation_shards::sync_removal_writers_in_tx(store.tx)?;
            ClassificationMutateResponse::Rearm(progress)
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
    let caller = Caller::new(&authority, principal, now);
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
    let caller = Caller::new(&authority, &request.principal, &request.now);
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

fn user_visibility(tx: &mut Tx<'_>, user_id: &str) -> Result<serde_json::Value> {
    let (compartments, in_flight_user_id) =
        crate::isolation_scope::user_visibility_in_tx(tx, user_id)?;
    encode(ClassificationVisibility {
        organization_mode: true,
        compartments: CompartmentSet::Ids(compartments),
        in_flight_user_id,
    })
}

pub const BRIDGE_MUTATING: &[&str] = &[
    "classifications.semantic_write_partition",
    "classifications.record_semantic_citations",
    "classifications.reconcile_supersede",
    "classifications.detach_narrowing_supersede",
];

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BridgeInput {
    agent_id: Option<String>,
    compartment_id: Option<i64>,
    pass_id: Option<String>,
    table: Option<DreamingMutationTable>,
    id: Option<String>,
    partition: Option<DreamingPartition>,
    scope: Option<ScopeSource>,
    payload: Option<serde_json::Map<String, serde_json::Value>>,
    evidence: Option<Vec<EvidenceRef>>,
    parents: Option<Vec<i64>>,
    kind: Option<SemanticCitationKind>,
    subject: Option<String>,
    source_id: Option<String>,
    labels: Option<String>,
    author_user_id: Option<String>,
    memory_id: Option<String>,
    superseder_id: Option<String>,
    cause: Option<String>,
    request_id: Option<String>,
    now: Option<String>,
}

fn required<T>(value: Option<T>, field: &str) -> Result<T> {
    value.ok_or_else(|| store::invalid(&format!("Missing classification bridge field: {field}")))
}

fn encode<T: serde::Serialize>(value: T) -> Result<serde_json::Value> {
    serde_json::to_value(value).map_err(|e| crate::Error::Invalid(e.to_string()))
}

fn json_value(value: &Value) -> serde_json::Value {
    match value {
        Value::Null | Value::Blob(_) => serde_json::Value::Null,
        Value::Integer(v) => (*v).into(),
        Value::Real(v) => (*v).into(),
        Value::Text(v) => v.as_str().into(),
    }
}

pub const MAX_BRIDGE_EVIDENCE: usize = 1000;

pub fn bridge(tx: &mut Tx<'_>, op: &str, payload: &serde_json::Value) -> Result<serde_json::Value> {
    let input: BridgeInput = serde_json::from_value(payload.clone())
        .map_err(|e| crate::Error::Invalid(e.to_string()))?;
    if input
        .evidence
        .as_ref()
        .is_some_and(|e| e.len() > MAX_BRIDGE_EVIDENCE)
        || input
            .parents
            .as_ref()
            .is_some_and(|p| p.len() > MAX_BRIDGE_EVIDENCE)
    {
        return Err(store::invalid("classification bridge input too large"));
    }
    let mut store = match &input.now {
        Some(now) => Store::new(tx, input.request_id.as_deref().unwrap_or_default(), now)?,
        None if BRIDGE_MUTATING.contains(&op) => {
            return Err(store::invalid("Missing classification bridge field: now"));
        }
        None => Store::reader(tx),
    };
    match op {
        "classifications.dreaming_read_scope" => {
            encode(store.dreaming_compartments(
                &required(input.agent_id, "agentId")?,
                input.compartment_id,
            )?)
        }
        "classifications.assert_dreaming_agent" => {
            encode(store.assert_dreaming_agent(&required(input.agent_id, "agentId")?)?)
        }
        "classifications.dreaming_pass_partition" => encode(store.dreaming_pass_partition(
            &required(input.pass_id, "passId")?,
            input.agent_id.as_deref(),
        )?),
        "classifications.assert_dreaming_mutation_label" => {
            encode(store.assert_dreaming_mutation_label(
                required(input.table, "table")?,
                &required(input.id, "id")?,
                &required(input.partition, "partition")?,
            )?)
        }
        "classifications.graph_read_tables" => {
            let predicate = store.graph_read_tables(
                &required(input.agent_id, "agentId")?,
                &required(input.scope, "scope")?,
            )?;
            Ok(serde_json::json!({
                "sql": predicate.sql,
                "params": predicate.params.iter().map(json_value).collect::<Vec<_>>(),
            }))
        }
        "classifications.ontology_target_labels" => encode(store.ontology_target_labels(
            &required(input.agent_id, "agentId")?,
            &required(input.scope, "scope")?,
            &required(input.payload, "payload")?,
        )?),
        "classifications.semantic_write_partition" => encode(store.semantic_write_partition(
            &required(input.agent_id, "agentId")?,
            &required(input.scope, "scope")?,
            &input.evidence.unwrap_or_default(),
            &input.parents.unwrap_or_default(),
        )?),
        "classifications.dreaming_evidence_record" => encode(store.dreaming_evidence_record(
            &required(input.agent_id, "agentId")?,
            &required(
                input.evidence.and_then(|e| e.into_iter().next()),
                "evidence",
            )?,
        )?),
        "classifications.evidence_citation" => encode(serde_json::json!({
            "authorUserId": store.evidence_citation(
                &required(input.partition, "partition")?,
                &required(input.evidence.and_then(|e| e.into_iter().next()), "evidence")?,
            )?
        })),
        "classifications.record_semantic_citations" => encode(store.record_semantic_citations(
            required(input.kind, "kind")?,
            &required(input.id, "id")?,
            &required(input.partition, "partition")?,
            &input.evidence.unwrap_or_default(),
        )?),
        "classifications.assert_dreaming_attention_subject" => {
            encode(store.assert_dreaming_attention_subject(
                &required(input.partition, "partition")?,
                input.subject.as_deref(),
            )?)
        }
        "classifications.admit_import_source" => {
            let agent = required(input.agent_id, "agentId")?;
            if agent.is_empty() {
                return Err(denied(IsolationErrorCode::AgentRequired));
            }
            encode(store.admit_import_source(
                &agent,
                &required(input.source_id, "sourceId")?,
                input.labels.as_deref(),
                input.author_user_id.as_deref(),
            )?)
        }
        "classifications.reconcile_supersede" => encode(store.reconcile_supersede(
            &required(input.memory_id, "memoryId")?,
            &required(input.cause, "cause")?,
        )?),
        "classifications.detach_narrowing_supersede" => {
            encode(store.detach_narrowing_supersede_link(
                &required(input.memory_id, "memoryId")?,
                &required(input.cause, "cause")?,
            )?)
        }
        "classifications.user_visibility" => {
            user_visibility(store.tx, &required(input.author_user_id, "authorUserId")?)
        }
        "classifications.supersede_audience_covers" => encode(store.supersede_audience_covers(
            &required(input.memory_id, "memoryId")?,
            &required(input.superseder_id, "supersederId")?,
        )?),
        _ => Err(crate::Error::Unsupported(op.to_owned())),
    }
}
