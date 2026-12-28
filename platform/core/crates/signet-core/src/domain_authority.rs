use crate::domain_contract::DomainOperation;
use crate::domain_types::{
    DomainActor, DomainContinuation, DomainReadHeader, DomainScope, DomainTarget,
    DomainWriteHeader, LeaseWitness,
};
use crate::executor::{Tx, WriteResult};
use crate::isolation_admission::{CompartmentWriteScope, classifications_for_write_in_tx};
use crate::isolation_authorization::{
    Authority, require_agent_in_tx, require_permission, require_principal_in_tx, require_project,
};
use crate::isolation_contract::{
    IsolationErrorCode, IsolationPermission, IsolationPrincipal, RequestedReach,
};
use crate::isolation_scope::{ReadScope, require_reach, resolve_scope_in_tx};
use crate::{Error, Params, Result, Value};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum DomainPolicy {
    Read,
    Remember,
    Modify,
    Forget,
    Recover,
    Recall,
    Documents,
    Admin,
    Local,
    Scheduler,
    Document,
    Hints,
    Capture,
    Board,
}

pub struct Permit {
    target: DomainTarget,
    principal: Option<Authority>,
    continuation: Option<DomainContinuation>,
    now: String,
    reader: Option<ReadScope>,
}

impl Permit {
    pub fn scope(&self) -> Result<&DomainScope> {
        match &self.target {
            DomainTarget::Agent { scope } => Ok(scope),
            DomainTarget::Workspace => Err(Error::Isolation(IsolationErrorCode::AgentRequired)),
        }
    }
    pub fn target(&self) -> &DomainTarget {
        &self.target
    }
    pub fn principal(&self) -> Option<&Authority> {
        self.principal.as_ref()
    }
    pub fn continuation(&self) -> Option<&DomainContinuation> {
        self.continuation.as_ref()
    }
    pub fn reader(&self) -> Option<&ReadScope> {
        self.reader.as_ref()
    }
    pub fn now(&self) -> &str {
        &self.now
    }
}

fn invalid(message: &str) -> Error {
    Error::Invalid(message.into())
}

fn identifier(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 4096
}

fn scope_shape(scope: &DomainScope) -> Result<()> {
    if !identifier(&scope.agent_id)
        || scope
            .project
            .as_deref()
            .is_some_and(|value| !identifier(value))
        || scope
            .session_key
            .as_deref()
            .is_some_and(|value| !identifier(value))
        || scope.compartment_id.is_some_and(|value| value <= 0)
    {
        return Err(invalid("Invalid domain target"));
    }
    Ok(())
}

fn permit(
    target: &DomainTarget,
    now: &str,
    principal: Option<Authority>,
    continuation: Option<DomainContinuation>,
) -> Permit {
    Permit {
        target: target.clone(),
        now: now.into(),
        principal,
        continuation,
        reader: None,
    }
}

fn principal_in_tx(
    tx: &mut Tx<'_>,
    principal: &IsolationPrincipal,
    now: &str,
) -> Result<Authority> {
    if matches!(principal, IsolationPrincipal::SystemJob { .. }) {
        return Err(Error::Isolation(IsolationErrorCode::InvalidJob));
    }
    require_principal_in_tx(tx, principal, Some(now))
}

fn checked_time(value: &str) -> Result<chrono::DateTime<chrono::FixedOffset>> {
    chrono::DateTime::parse_from_rfc3339(value).map_err(|_| invalid("Domain time must be RFC3339"))
}

pub fn require_writable_agent_in_tx(tx: &mut Tx<'_>, scope: &DomainScope) -> Result<()> {
    if !tx
        .query(
            "SELECT 1 FROM agent_purge_progress WHERE agent_id=?1 UNION ALL SELECT 1 FROM agents WHERE id=?1 AND archived_at IS NOT NULL LIMIT 1",
            Params::Positional(&[scope.agent_id.as_str().into()]),
        )?
        .is_empty()
    {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

fn continuation_in_tx(
    tx: &mut Tx<'_>,
    scope: &DomainScope,
    policy: DomainPolicy,
    continuation: &DomainContinuation,
    now: chrono::DateTime<chrono::FixedOffset>,
) -> Result<()> {
    let (lease, sql): (&LeaseWitness, &str) = match (policy, continuation) {
        (DomainPolicy::Document, DomainContinuation::Document { lease }) => (
            lease,
            "SELECT j.lease_token, j.lease_generation, j.lease_expires_at, d.id AS target_id, d.agent_id, d.project, d.compartment_id, NULL AS session_key FROM memory_jobs j JOIN documents d ON d.id=j.document_id WHERE j.id=? AND j.job_type='document_ingest' AND j.status='leased' AND d.status NOT IN ('deleted', 'done')",
        ),
        (DomainPolicy::Hints, DomainContinuation::Hints { lease }) => (
            lease,
            "SELECT j.lease_token, j.lease_generation, j.lease_expires_at, m.id AS target_id, m.agent_id, m.project, m.compartment_id, NULL AS session_key FROM memory_jobs j JOIN memories m ON m.id=j.memory_id WHERE j.id=? AND j.job_type='prospective_index' AND j.status='leased' AND m.is_deleted=0 AND m.superseded_by IS NULL",
        ),
        (DomainPolicy::Capture, DomainContinuation::Capture { lease, .. }) => (
            lease,
            "SELECT lease_token, lease_generation, lease_expires_at, lifecycle_token, source_identity AS target_id, agent_id, project, compartment_id, session_key FROM transcript_capture_jobs WHERE id=? AND status='processing'",
        ),
        (DomainPolicy::Board, DomainContinuation::Board { lease }) => (
            lease,
            "SELECT p.lease_token, p.lease_generation, p.lease_expires_at, p.thread_id AS target_id, p.author_agent_id AS agent_id, NULL AS project, NULL AS compartment_id, p.author_session_key AS session_key FROM board_posts p JOIN board_threads t ON t.id=p.thread_id WHERE p.id=? AND p.projected_at IS NULL",
        ),
        _ => return Err(Error::Isolation(IsolationErrorCode::InvalidJob)),
    };
    if !identifier(&lease.job_id)
        || !identifier(&lease.lease_token)
        || !identifier(&lease.target_id)
        || lease.generation == 0
    {
        return Err(invalid("Invalid domain lease witness"));
    }
    let rows = tx.query(sql, Params::Positional(&[lease.job_id.as_str().into()]))?;
    let string = |name| rows.first(name).and_then(Value::as_str);
    let expires =
        string("lease_expires_at").and_then(|time| chrono::DateTime::parse_from_rfc3339(time).ok());
    if string("lease_token") != Some(lease.lease_token.as_str())
        || rows
            .first("lease_generation")
            .and_then(Value::as_i64)
            .and_then(|value| u64::try_from(value).ok())
            != Some(lease.generation)
        || string("target_id") != Some(lease.target_id.as_str())
        || string("agent_id") != Some(scope.agent_id.as_str())
        || string("project") != scope.project.as_deref()
        || rows.first("compartment_id").and_then(Value::as_i64) != scope.compartment_id
        || string("session_key") != scope.session_key.as_deref()
        || expires.is_none_or(|expires| now >= expires)
        || matches!(continuation, DomainContinuation::Capture { lifecycle_token, .. }
            if !identifier(lifecycle_token) || string("lifecycle_token") != Some(lifecycle_token.as_str()))
    {
        return Err(Error::AuthorityChanged);
    }
    require_writable_agent_in_tx(tx, scope)
}

#[derive(serde::Deserialize, serde::Serialize)]
struct LeaseReceipt {
    scope: DomainScope,
    continuation: DomainContinuation,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct LeaseReply {
    scope: DomainScope,
    lease: LeaseWitness,
    lifecycle_token: Option<String>,
}

fn lease_policy(op: DomainOperation) -> Option<DomainPolicy> {
    match op {
        DomainOperation::LeaseDocumentJob => Some(DomainPolicy::Document),
        DomainOperation::LeaseHintJob => Some(DomainPolicy::Hints),
        DomainOperation::LeaseBoardProjection => Some(DomainPolicy::Board),
        DomainOperation::LeaseCaptureJob => Some(DomainPolicy::Capture),
        _ => None,
    }
}

pub fn record_domain_reply_in_tx(
    tx: &mut Tx<'_>,
    op: DomainOperation,
    permit: &Permit,
    reply: serde_json::Value,
) -> Result<WriteResult<serde_json::Value>> {
    let Some(policy) = lease_policy(op).filter(|_| !reply.is_null()) else {
        return Ok(WriteResult::Reply(reply));
    };
    let grant: LeaseReply = serde::Deserialize::deserialize(&reply)
        .map_err(|_| invalid("Invalid domain lease grant"))?;
    let lease = grant.lease;
    let continuation = match policy {
        DomainPolicy::Document => DomainContinuation::Document { lease },
        DomainPolicy::Hints => DomainContinuation::Hints { lease },
        DomainPolicy::Board => DomainContinuation::Board { lease },
        DomainPolicy::Capture => DomainContinuation::Capture {
            lease,
            lifecycle_token: grant
                .lifecycle_token
                .ok_or_else(|| invalid("Missing capture lifecycle token"))?,
        },
        _ => return Err(Error::AuthorityChanged),
    };
    continuation_in_tx(
        tx,
        &grant.scope,
        policy,
        &continuation,
        checked_time(permit.now())?,
    )?;
    let receipt = serde_json::to_value(LeaseReceipt {
        scope: grant.scope,
        continuation,
    })
    .map_err(|_| invalid("Invalid domain lease grant"))?;
    Ok(WriteResult::Separate { reply, receipt })
}

pub fn replay_domain_reply_in_tx(
    tx: &mut Tx<'_>,
    op: DomainOperation,
    permit: &Permit,
    receipt: serde_json::Value,
    load_grant: impl FnOnce(&mut Tx<'_>, &Permit) -> Result<serde_json::Value>,
) -> Result<serde_json::Value> {
    let Some(policy) = lease_policy(op).filter(|_| !receipt.is_null()) else {
        return Ok(receipt);
    };
    let LeaseReceipt {
        scope,
        continuation,
    } = serde_json::from_value(receipt).map_err(|_| Error::AuthorityChanged)?;
    continuation_in_tx(
        tx,
        &scope,
        policy,
        &continuation,
        checked_time(permit.now())?,
    )?;
    let grant_permit = self::permit(
        &DomainTarget::Agent { scope },
        permit.now(),
        None,
        Some(continuation),
    );
    load_grant(tx, &grant_permit)
}

pub fn authorize_write_in_tx(
    tx: &mut Tx<'_>,
    op: DomainOperation,
    header: &DomainWriteHeader,
) -> Result<Permit> {
    let now = checked_time(&header.now)?;
    if !identifier(&header.request_id)
        || header.deadline_ms == 0
        || header.deadline_ms > crate::maintenance_contract::MAX_DEADLINE_MS
    {
        return Err(invalid("Invalid domain request id or deadline"));
    }
    let scope = match &header.target {
        DomainTarget::Agent { scope } => {
            scope_shape(scope)?;
            Some(scope)
        }
        DomainTarget::Workspace => None,
    };
    let policy = op.policy();
    match (&header.actor, policy) {
        (DomainActor::Scheduler {}, DomainPolicy::Scheduler) => {
            Ok(permit(&header.target, &header.now, None, None))
        }
        (
            DomainActor::Continuation { continuation },
            DomainPolicy::Document
            | DomainPolicy::Hints
            | DomainPolicy::Capture
            | DomainPolicy::Board,
        ) => {
            continuation_in_tx(
                tx,
                scope.ok_or_else(|| invalid("Continuations require an exact agent target"))?,
                policy,
                continuation,
                now,
            )?;
            Ok(permit(
                &header.target,
                &header.now,
                None,
                Some(continuation.clone()),
            ))
        }
        (DomainActor::Principal { principal }, policy) => {
            let authority = principal_in_tx(tx, principal, &header.now)?;
            let permission = match policy {
                DomainPolicy::Remember => IsolationPermission::Remember,
                DomainPolicy::Modify => IsolationPermission::Modify,
                DomainPolicy::Forget => IsolationPermission::Forget,
                DomainPolicy::Recover => IsolationPermission::Recover,
                DomainPolicy::Recall => IsolationPermission::Recall,
                DomainPolicy::Documents => IsolationPermission::Documents,
                DomainPolicy::Admin => IsolationPermission::Admin,
                DomainPolicy::Local if authority.local() => IsolationPermission::Admin,
                _ => return Err(Error::Isolation(IsolationErrorCode::Permission)),
            };
            require_permission(&authority, permission)?;
            if let Some(scope) = scope {
                require_project(&authority, scope.project.as_deref())?;
                if !matches!(
                    op,
                    DomainOperation::BeginAgentPurge
                        | DomainOperation::ArchiveAndRemoveAgent
                        | DomainOperation::SetAgentArchived
                        | DomainOperation::NextAgentPurge
                        | DomainOperation::FinishAgentPurge
                        | DomainOperation::FailAgentPurge
                        | DomainOperation::PurgeAuthoredMemoryPage
                ) {
                    require_agent_in_tx(tx, &authority, &scope.agent_id)?;
                    require_writable_agent_in_tx(tx, scope)?;
                    require_audience_in_tx(tx, &authority, scope)?;
                } else if authority.bound_agent_id().is_some()
                    || authority.allowed_projects().is_some()
                {
                    return Err(Error::Isolation(IsolationErrorCode::Permission));
                }
            } else if !authority.local()
                || !matches!(
                    op,
                    DomainOperation::RetireLegacyExtraction
                        | DomainOperation::CancelDomainJobs
                        | DomainOperation::RequeueDomainJobs
                        | DomainOperation::PruneDomainJobs
                        | DomainOperation::RequeueQuarantinedCaptures
                )
            {
                return Err(Error::Isolation(IsolationErrorCode::AgentRequired));
            }
            Ok(permit(&header.target, &header.now, Some(authority), None))
        }
        _ => Err(Error::Isolation(IsolationErrorCode::Permission)),
    }
}

fn require_audience_in_tx(
    tx: &mut Tx<'_>,
    authority: &Authority,
    scope: &DomainScope,
) -> Result<()> {
    if let Some(compartment) = scope.compartment_id
        && tx
            .query(
                "SELECT 1 FROM compartments WHERE id=?",
                Params::Positional(&[Value::Integer(compartment)]),
            )?
            .is_empty()
    {
        return Err(Error::Isolation(IsolationErrorCode::CompartmentMismatch));
    }
    classifications_for_write_in_tx(
        tx,
        &CompartmentWriteScope {
            agent_id: &scope.agent_id,
            session_key: scope.session_key.as_deref(),
            parent_compartment: scope.compartment_id,
            principal_user_id: authority.audience_user(),
            ..CompartmentWriteScope::default()
        },
    )?;
    Ok(())
}

#[derive(Clone, Copy)]
pub enum MixedParent {
    Proposal,
    SourceDeletion,
    TranscriptDeletion,
}

pub fn authorize_parent_in_tx(
    tx: &mut Tx<'_>,
    parent: MixedParent,
    principal: &IsolationPrincipal,
    scope: &DomainScope,
    now: &str,
) -> Result<Permit> {
    checked_time(now)?;
    scope_shape(scope)?;
    let authority = principal_in_tx(tx, principal, now)?;
    require_permission(
        &authority,
        match parent {
            MixedParent::Proposal => IsolationPermission::Modify,
            MixedParent::SourceDeletion => IsolationPermission::Connectors,
            MixedParent::TranscriptDeletion => IsolationPermission::Forget,
        },
    )?;
    require_agent_in_tx(tx, &authority, &scope.agent_id)?;
    require_project(&authority, scope.project.as_deref())?;
    require_writable_agent_in_tx(tx, scope)?;
    require_audience_in_tx(tx, &authority, scope)?;
    Ok(permit(
        &DomainTarget::Agent {
            scope: scope.clone(),
        },
        now,
        Some(authority),
        None,
    ))
}

pub fn authorize_read_in_tx(
    tx: &mut Tx<'_>,
    op: DomainOperation,
    header: &DomainReadHeader,
) -> Result<Permit> {
    let now = &header.reader.now;
    checked_time(now)?;
    scope_shape(&header.target)?;
    let authority = principal_in_tx(tx, &header.reader.principal, now)?;
    let permission = match op {
        DomainOperation::ReadAgentPurge | DomainOperation::PlanHeadPublication => {
            IsolationPermission::Admin
        }
        _ => IsolationPermission::Recall,
    };
    require_permission(&authority, permission)?;
    require_project(&authority, header.target.project.as_deref())?;
    if op == DomainOperation::ReadAgentPurge
        && (authority.bound_agent_id().is_some() || authority.allowed_projects().is_some())
    {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    if authority
        .bound_agent_id()
        .is_some_and(|id| id != header.target.agent_id)
    {
        return Err(Error::Isolation(IsolationErrorCode::AgentBindingConflict));
    }
    match &header.reader.requested_reach {
        RequestedReach::Own { agent_id }
        | RequestedReach::Shared { agent_id }
        | RequestedReach::Group { agent_id, .. }
            if *agent_id != header.target.agent_id =>
        {
            return Err(Error::Isolation(IsolationErrorCode::AgentNotPermitted));
        }
        RequestedReach::All if op != DomainOperation::ReadAgentPurge => {
            require_reach(
                tx,
                &authority,
                &RequestedReach::Own {
                    agent_id: header.target.agent_id.clone(),
                },
            )?;
        }
        _ => {}
    }
    let scope = resolve_scope_in_tx(tx, &authority, &header.reader)?;
    let mut admitted = permit(
        &DomainTarget::Agent {
            scope: header.target.clone(),
        },
        now,
        Some(authority),
        None,
    );
    admitted.reader = Some(scope);
    Ok(admitted)
}
