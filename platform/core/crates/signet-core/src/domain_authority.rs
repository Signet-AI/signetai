use crate::domain_contract::{DomainOperation, DomainWriteOperation};
use crate::domain_types::{
    CaptureSourceVersion, DomainActor, DomainContinuation, DomainReadHeader, DomainScope,
    DomainTarget, DomainWriteHeader, LeaseWitness,
};
use crate::executor::{Tx, WriteResult};
use crate::isolation_admission::{CompartmentWriteScope, classifications_for_write_in_tx};
use crate::isolation_authorization::{
    Authority, owns_archived_agent_in_tx, require_agent_in_tx, require_permission,
    require_principal_in_tx, require_project,
};
use crate::isolation_contract::{
    IsolationErrorCode, IsolationPermission, IsolationPrincipal, ReadLimits, RequestedReach,
};
use crate::isolation_scope::{
    Compartments, ReadScope, limited_scope_in_tx, reached_scope_in_tx, require_reach,
    resolve_scope_in_tx,
};
use crate::{Error, Params, Result, Rows, Value};
use std::cell::RefCell;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum DomainPolicy {
    Read,
    Remember,
    Modify,
    Assertion,
    Forget,
    Recover,
    Recall,
    Delivery,
    Documents,
    Admin,
    Local,
    Scheduler,
    Document,
    Hints,
    Capture,
    Board,
}

enum ContinuationUse {
    Live,
    Settled,
    Removed(i64),
}

enum PermitPrincipal<'a> {
    Owned(Box<Authority>),
    Borrowed(&'a Authority),
}

pub struct Permit<'a> {
    target: DomainTarget,
    memory_objects: Option<MemoryObjects>,
    admitted_memory: RefCell<Option<Rows>>,
    principal: Option<PermitPrincipal<'a>>,
    continuation: Option<DomainContinuation>,
    now: String,
    reader: Option<ReadScope>,
    request_id: Option<String>,
    continuation_use: ContinuationUse,
    agent_erasure: bool,
    agent_purge_worker: bool,
    transcript_purge: bool,
    authored_purge_plan: bool,
}

#[derive(PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct MemoryObjects {
    pub primary: DomainScope,
    pub successor: Option<DomainScope>,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct MemoryObjectReceipt {
    objects: MemoryObjects,
    reply: serde_json::Value,
}

impl Permit<'_> {
    pub(crate) fn uses_authored_purge_plan(&self) -> bool {
        self.authored_purge_plan
    }
    pub(crate) fn authored_purge_row(mut self) -> Self {
        self.authored_purge_plan = true;
        self
    }
    pub(crate) fn transcript_purge(&self) -> bool {
        self.transcript_purge
    }
    pub fn require_fresh(&self) -> Result<()> {
        if self.replay_only() {
            return Err(Error::AuthorityChanged);
        }
        Ok(())
    }
    pub fn replay_only(&self) -> bool {
        !matches!(self.continuation_use, ContinuationUse::Live)
    }
    pub fn scope(&self) -> Result<&DomainScope> {
        self.scope_or_workspace()?
            .ok_or(Error::Isolation(IsolationErrorCode::AgentRequired))
    }
    pub(crate) fn scope_or_workspace(&self) -> Result<Option<&DomainScope>> {
        match &self.target {
            DomainTarget::Agent { scope } => Ok(Some(scope)),
            DomainTarget::Workspace => Ok(None),
            DomainTarget::Memory { .. } => Err(Error::AuthorityChanged),
        }
    }
    pub(crate) fn memory_objects(&self) -> Option<&MemoryObjects> {
        self.memory_objects.as_ref()
    }
    pub(crate) fn take_admitted_memory(&self, id: &str) -> Option<Rows> {
        self.admitted_memory
            .borrow_mut()
            .take_if(|row| row.first("id").and_then(Value::as_str) == Some(id))
    }
    pub(crate) fn read_scope(&self, tx: &mut Tx<'_>, limits: &ReadLimits) -> Result<ReadScope> {
        let scope = self.scope()?;
        let authority = self.principal().ok_or(Error::AuthorityChanged)?;
        let same_agent = match &limits.requested_reach {
            RequestedReach::All => true,
            RequestedReach::Own { agent_id }
            | RequestedReach::Shared { agent_id }
            | RequestedReach::Group { agent_id, .. } => *agent_id == scope.agent_id,
        };
        if !same_agent
            || scope.project.is_some()
            || scope.compartment_id.is_some()
            || scope.session_key.is_some()
        {
            return Err(Error::AuthorityChanged);
        }
        require_reach(tx, authority, &limits.requested_reach)?;
        limited_scope_in_tx(tx, authority, limits)
    }
    pub fn target(&self) -> &DomainTarget {
        &self.target
    }
    pub fn principal(&self) -> Option<&Authority> {
        self.principal.as_ref().map(|principal| match principal {
            PermitPrincipal::Owned(authority) => authority.as_ref(),
            PermitPrincipal::Borrowed(authority) => *authority,
        })
    }
    pub(crate) fn for_inventory_memory(&self, tx: &mut Tx<'_>, id: &str) -> Result<Option<Self>> {
        let authority = self.principal().ok_or(Error::AuthorityChanged)?;
        let agent_id = &self.scope()?.agent_id;
        let Some((scope, _)) =
            resolve_memory_object(tx, authority, id, Some(agent_id), None, false)?
        else {
            return Ok(None);
        };
        require_writable_agent_in_tx(tx, &scope)?;
        let mut admitted = permit(
            &DomainTarget::Agent { scope },
            &self.now,
            Some(authority.clone()),
            None,
        );
        admitted.request_id = self.request_id.clone();
        Ok(Some(admitted))
    }
    pub(crate) fn job_operator(&self, has_reader: bool) -> Result<&Authority> {
        let authority = self.principal().ok_or(Error::AuthorityChanged)?;
        if has_reader
            || authority.local()
            || (matches!(self.target(), DomainTarget::Workspace) && authority.unscoped_personal())
        {
            return Ok(authority);
        }
        Err(Error::Isolation(IsolationErrorCode::Permission))
    }
    pub fn continuation(&self) -> Option<&DomainContinuation> {
        self.continuation.as_ref()
    }
    pub(crate) fn for_row(
        &self,
        tx: &mut Tx<'_>,
        project: Option<String>,
        compartment_id: Option<i64>,
    ) -> Result<Permit<'_>> {
        self.admit_row(tx, project, compartment_id, false)
    }
    pub(crate) fn for_source_row(
        &self,
        tx: &mut Tx<'_>,
        project: Option<String>,
        compartment_id: Option<i64>,
    ) -> Result<Permit<'_>> {
        if !self.agent_erasure() {
            return self.for_row(tx, project, compartment_id);
        }
        self.require_fresh()?;
        let root = self.scope()?;
        if root.project.is_some() || root.compartment_id.is_some() || root.session_key.is_some() {
            return Err(Error::AuthorityChanged);
        }
        let scope = DomainScope {
            agent_id: root.agent_id.clone(),
            project,
            compartment_id,
            session_key: None,
        };
        scope_shape(&scope)?;
        let mut child = scoped_permit(&DomainTarget::Agent { scope }, self.now(), None, None);
        child.agent_erasure = true;
        Ok(child)
    }
    pub(crate) fn for_transcript_memory(
        &self,
        tx: &mut Tx<'_>,
        project: Option<String>,
        compartment_id: Option<i64>,
    ) -> Result<Permit<'_>> {
        let session_derived = self.scope()?.session_key.is_some()
            && (project.is_some()
                || self
                    .principal()
                    .is_some_and(|actor| !actor.project_required()));
        self.admit_row(tx, project, compartment_id, session_derived)
    }
    fn admit_row(
        &self,
        tx: &mut Tx<'_>,
        project: Option<String>,
        compartment_id: Option<i64>,
        session_derived: bool,
    ) -> Result<Permit<'_>> {
        let current = self.scope()?;
        let authority = self.principal().ok_or(Error::AuthorityChanged)?;
        if (!session_derived
            && current
                .project
                .as_ref()
                .is_some_and(|p| Some(p) != project.as_ref()))
            || current
                .compartment_id
                .is_some_and(|c| Some(c) != compartment_id)
        {
            return Err(Error::AuthorityChanged);
        }
        require_project(authority, project.as_deref())?;
        let scope = DomainScope {
            agent_id: current.agent_id.clone(),
            project,
            compartment_id,
            session_key: None,
        };
        require_audience_in_tx(tx, authority, &scope)?;
        let mut child = scoped_permit(
            &DomainTarget::Agent { scope },
            self.now(),
            Some(PermitPrincipal::Borrowed(authority)),
            None,
        );
        child.reader.clone_from(&self.reader);
        Ok(child)
    }
    pub fn reader(&self) -> Option<&ReadScope> {
        self.reader.as_ref()
    }
    pub fn request_id(&self) -> Option<&str> {
        self.request_id.as_deref()
    }
    pub(crate) fn with_mutation_time(mut self, now: &str) -> Result<Self> {
        checked_time(now)?;
        self.now = now.to_owned();
        Ok(self)
    }
    pub(crate) fn agent_erasure(&self) -> bool {
        self.agent_erasure
    }
    pub(crate) fn agent_purge_worker(&self) -> bool {
        self.agent_purge_worker
    }
    pub(crate) fn authorize_agent_erasure_in_tx(
        &self,
        tx: &mut Tx<'_>,
        scope: DomainScope,
        job: &str,
        generation: u64,
    ) -> Result<Self> {
        self.require_fresh()?;
        let target = self.scope()?;
        let actor = self.principal();
        if let Some(actor) = actor {
            require_permission(actor, IsolationPermission::Admin)?;
            if actor.bound_agent_id().is_some() || actor.allowed_projects().is_some() {
                return Err(Error::AuthorityChanged);
            }
        } else if !self.agent_purge_worker() {
            return Err(Error::AuthorityChanged);
        }
        if scope.agent_id != target.agent_id
            || target.project.is_some()
            || target.compartment_id.is_some()
            || target.session_key.is_some()
            || scope.session_key.is_some()
        {
            return Err(Error::AuthorityChanged);
        }
        let generation = i64::try_from(generation).map_err(|_| Error::AuthorityChanged)?;
        if tx.query(
            "SELECT 1 FROM agent_purge_progress p JOIN org_jobs j ON j.id=p.job_id
            WHERE p.agent_id=?1 AND p.job_id=?2 AND p.generation=?3
              AND p.phase IN ('authored_evidence','sources') AND j.kind='agent_purge'
              AND (j.created_by IS ?4 OR ?5) AND j.status='running' AND json_extract(j.params_json,'$.agentId')=p.agent_id",
            Params::Positional(&[scope.agent_id.as_str().into(), job.into(), generation.into(), actor.and_then(Authority::user_id).into(), i64::from(self.agent_purge_worker()).into()]),
        )?.is_empty() {
            return Err(Error::AuthorityChanged);
        }
        scope_shape(&scope)?;
        let mut admitted = permit(&DomainTarget::Agent { scope }, self.now(), None, None);
        admitted.agent_erasure = true;
        Ok(admitted)
    }
    pub fn now(&self) -> &str {
        &self.now
    }
}

fn invalid(message: &str) -> Error {
    Error::Invalid(message.into())
}

const DOMAIN_IDENTIFIER_BYTES: usize = 4096;

fn identifier(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= DOMAIN_IDENTIFIER_BYTES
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
            .is_some_and(|value| value.trim().is_empty())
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
) -> Permit<'static> {
    scoped_permit(
        target,
        now,
        principal.map(|authority| PermitPrincipal::Owned(Box::new(authority))),
        continuation,
    )
}

fn scoped_permit<'a>(
    target: &DomainTarget,
    now: &str,
    principal: Option<PermitPrincipal<'a>>,
    continuation: Option<DomainContinuation>,
) -> Permit<'a> {
    Permit {
        target: target.clone(),
        memory_objects: None,
        admitted_memory: RefCell::new(None),
        now: now.into(),
        principal,
        continuation,
        reader: None,
        request_id: None,
        continuation_use: ContinuationUse::Live,
        agent_erasure: false,
        agent_purge_worker: false,
        transcript_purge: false,
        authored_purge_plan: false,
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
            "SELECT 1 FROM agent_write_fence WHERE agent_id=? LIMIT 1",
            Params::Positional(&[scope.agent_id.as_str().into()]),
        )?
        .is_empty()
    {
        return Err(Error::AuthorityChanged);
    }
    Ok(())
}

fn consumes_lease(op: DomainOperation) -> bool {
    matches!(
        op,
        DomainOperation::SettleDocumentJob
            | DomainOperation::SettleHintJob
            | DomainOperation::ReleaseHintJob
            | DomainOperation::FailHintJob
            | DomainOperation::SettleBoardProjection
            | DomainOperation::FinishCaptureJob
            | DomainOperation::FailCaptureJob
            | DomainOperation::ReleaseCaptureJob
            | DomainOperation::DropCaptureJob
            | DomainOperation::DeferCaptureJob
    )
}

fn may_remove_capture_job(op: DomainOperation) -> bool {
    matches!(
        op,
        DomainOperation::FinishCaptureJob | DomainOperation::DropCaptureJob
    )
}

impl DomainContinuation {
    fn witness(&self) -> &LeaseWitness {
        match self {
            Self::Document { lease }
            | Self::Hints { lease }
            | Self::Capture { lease, .. }
            | Self::Board { lease } => lease,
        }
    }
}

fn continuation_in_tx(
    tx: &mut Tx<'_>,
    scope: &DomainScope,
    policy: DomainPolicy,
    continuation: &DomainContinuation,
    now: chrono::DateTime<chrono::FixedOffset>,
    settled_by: Option<(&str, DomainOperation)>,
) -> Result<ContinuationUse> {
    let sql = match (policy, continuation) {
        (DomainPolicy::Document, DomainContinuation::Document { .. }) => {
            "SELECT j.lease_token, j.lease_generation, j.lease_expires_at, j.settled_request_id, j.status='leased' AND d.status<>'done' AS active, d.id AS target_id, d.agent_id, d.project, d.compartment_id, NULL AS session_key FROM memory_jobs j JOIN documents d ON d.id=j.document_id WHERE j.id=? AND j.job_type='document_ingest' AND d.status<>'deleted'"
        }
        (DomainPolicy::Hints, DomainContinuation::Hints { .. }) => {
            "SELECT j.lease_token, j.lease_generation, j.lease_expires_at, j.settled_request_id, j.status='leased' AS active, m.id AS target_id, m.agent_id, m.project, m.compartment_id, NULL AS session_key FROM memory_jobs j JOIN memories m ON m.id=j.memory_id WHERE j.id=? AND j.job_type='prospective_index' AND m.is_deleted=0 AND m.superseded_by IS NULL"
        }
        (DomainPolicy::Capture, DomainContinuation::Capture { .. }) => {
            "SELECT lease_token, lease_generation, lease_expires_at, settled_request_id, status='processing' AS active, lifecycle_token, source_sha256, source_size_bytes, source_mtime_ms, source_identity AS target_id, agent_id, project, compartment_id, session_key FROM transcript_capture_jobs WHERE id=?"
        }
        (DomainPolicy::Board, DomainContinuation::Board { .. }) => {
            "SELECT p.lease_token, p.lease_generation, p.lease_expires_at, p.settled_request_id, p.projected_at IS NULL AND p.lease_token IS NOT NULL AS active, p.thread_id AS target_id, p.author_agent_id AS agent_id, NULL AS project, NULL AS compartment_id, p.author_session_key AS session_key FROM board_posts p JOIN board_threads t ON t.id=p.thread_id WHERE p.id=?"
        }
        _ => return Err(Error::Isolation(IsolationErrorCode::InvalidJob)),
    };
    let lease = continuation.witness();
    if !identifier(&lease.job_id)
        || !identifier(&lease.lease_token)
        || lease.target_id.trim().is_empty()
        || lease.generation == 0
    {
        return Err(invalid("Invalid domain lease witness"));
    }
    let rows = tx.query(sql, Params::Positional(&[lease.job_id.as_str().into()]))?;
    if rows.is_empty() && settled_by.is_some_and(|(_, op)| may_remove_capture_job(op)) {
        require_writable_agent_in_tx(tx, scope)?;
        return Ok(ContinuationUse::Removed(capture_session_generation(
            tx, scope,
        )?));
    }

    let string = |name| rows.first(name).and_then(Value::as_str);
    if rows
        .first("lease_generation")
        .and_then(Value::as_i64)
        .and_then(|value| u64::try_from(value).ok())
        != Some(lease.generation)
        || string("target_id") != Some(lease.target_id.as_str())
        || string("agent_id") != Some(scope.agent_id.as_str())
        || string("project") != scope.project.as_deref()
        || rows.first("compartment_id").and_then(Value::as_i64) != scope.compartment_id
        || string("session_key") != scope.session_key.as_deref()
        || matches!(continuation, DomainContinuation::Capture { lifecycle_token, .. }
            if !identifier(lifecycle_token) || string("lifecycle_token") != Some(lifecycle_token.as_str()))
    {
        return Err(Error::AuthorityChanged);
    }
    require_writable_agent_in_tx(tx, scope)?;
    if rows.first("active").and_then(Value::as_i64) == Some(0)
        && settled_by.is_some_and(|(id, _)| string("settled_request_id") == Some(id))
    {
        return Ok(ContinuationUse::Settled);
    }
    if let DomainContinuation::Capture { source, .. } = continuation {
        let size = rows
            .first("source_size_bytes")
            .and_then(Value::as_i64)
            .and_then(|n| u64::try_from(n).ok());
        let mtime = rows.first("source_mtime_ms").and_then(|value| match value {
            Value::Real(n) => Some(*n),
            Value::Integer(n) => Some(*n as f64),
            _ => None,
        });
        if string("source_sha256") != source.source_sha256.as_deref()
            || size != source.source_size_bytes
            || mtime != source.source_mtime_ms
        {
            return Err(Error::AuthorityChanged);
        }
    }
    let expires =
        string("lease_expires_at").and_then(|time| chrono::DateTime::parse_from_rfc3339(time).ok());
    if rows.first("active").and_then(Value::as_i64) != Some(1)
        || string("lease_token") != Some(lease.lease_token.as_str())
        || expires.is_none_or(|expires| now >= expires)
    {
        return Err(Error::AuthorityChanged);
    }
    Ok(ContinuationUse::Live)
}

fn mark_settlement_in_tx(
    tx: &mut Tx<'_>,
    continuation: &DomainContinuation,
    request_id: &str,
) -> Result<()> {
    let sql = match continuation {
        DomainContinuation::Document { .. } | DomainContinuation::Hints { .. } => {
            "UPDATE memory_jobs SET settled_request_id=? WHERE id=? AND lease_generation=? AND status<>'leased'"
        }
        DomainContinuation::Capture { .. } => {
            "UPDATE transcript_capture_jobs SET settled_request_id=? WHERE id=? AND lease_generation=? AND status<>'processing'"
        }
        DomainContinuation::Board { .. } => {
            "UPDATE board_posts SET settled_request_id=? WHERE id=? AND lease_generation=? AND (projected_at IS NOT NULL OR lease_token IS NULL)"
        }
    };
    let witness = continuation.witness();
    let generation = i64::try_from(witness.generation).map_err(|_| Error::AuthorityChanged)?;
    tx.execute(
        sql,
        Params::Positional(&[
            request_id.into(),
            witness.job_id.as_str().into(),
            generation.into(),
        ]),
    )?;
    Ok(())
}

fn capture_session_generation(tx: &mut Tx<'_>, scope: &DomainScope) -> Result<i64> {
    let session = scope
        .session_key
        .as_deref()
        .ok_or(Error::AuthorityChanged)?;
    let rows = tx.query(
        "SELECT generation, blocked FROM session_transcript_deletions WHERE agent_id=? AND session_key=?",
        Params::Positional(&[scope.agent_id.as_str().into(), session.into()]),
    )?;
    if rows.is_empty() {
        return Ok(0);
    }
    if rows.first("blocked").and_then(Value::as_i64) != Some(0) {
        return Err(Error::AuthorityChanged);
    }
    rows.first("generation")
        .and_then(Value::as_i64)
        .ok_or(Error::AuthorityChanged)
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemovedSettlement {
    session_generation: i64,
    reply: u32,
}

const LIVE_TURN_OPERATION: &str = "capture.commitLiveTurn";

fn live_turn_fingerprint(header: &DomainWriteHeader, content_digest: &str) -> Result<String> {
    let identity = serde_json::to_vec(&(&header.actor, &header.target, content_digest))
        .map_err(|_| invalid("Invalid live turn identity"))?;
    Ok(format!(
        "{:x}",
        <sha2::Sha256 as sha2::Digest>::digest(identity)
    ))
}

pub(crate) fn settle_live_turn_in_tx(
    tx: &mut Tx<'_>,
    header: &DomainWriteHeader,
    permit: &Permit,
    content_digest: &str,
    outcome: crate::domain_types::LiveTurnOutcome,
) -> Result<()> {
    let continuation = permit.continuation().ok_or(Error::AuthorityChanged)?;
    mark_settlement_in_tx(tx, continuation, &header.request_id)?;
    let settlement = RemovedSettlement {
        session_generation: capture_session_generation(tx, permit.scope()?)?,
        reply: u32::from(outcome.dropped),
    };
    tx.keep_reply(
        &header.request_id,
        LIVE_TURN_OPERATION,
        &live_turn_fingerprint(header, content_digest)?,
        &header.now,
        &settlement,
    )
}

pub(crate) fn settled_live_turn_in_tx(
    tx: &mut Tx<'_>,
    header: &DomainWriteHeader,
    content_digest: &str,
) -> Result<Option<crate::domain_types::LiveTurnOutcome>> {
    let permit = authorize_write_in_tx(tx, DomainOperation::FinishCaptureJob, header)?;
    if !permit.replay_only() {
        return Ok(None);
    }
    let settlement: RemovedSettlement = tx
        .kept_reply(
            &header.request_id,
            LIVE_TURN_OPERATION,
            &live_turn_fingerprint(header, content_digest)?,
            &header.now,
        )?
        .ok_or(Error::AuthorityChanged)?;
    if settlement.session_generation != capture_session_generation(tx, permit.scope()?)? {
        return Err(Error::AuthorityChanged);
    }
    Ok(Some(crate::domain_types::LiveTurnOutcome {
        dropped: settlement.reply != 0,
    }))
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
    source: Option<CaptureSourceVersion>,
}

fn require_grant_target(permit: &Permit, scope: &DomainScope) -> Result<()> {
    match permit.target() {
        DomainTarget::Agent { scope: target } if target != scope => Err(Error::AuthorityChanged),
        _ => Ok(()),
    }
}

pub(crate) const fn lease_policy(op: DomainOperation) -> Option<DomainPolicy> {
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
    request_id: &str,
    reply: serde_json::Value,
) -> Result<WriteResult<serde_json::Value>> {
    if op == DomainOperation::DropConflictingCapture
        && permit.continuation().is_some()
        && reply.is_null()
    {
        return Ok(WriteResult::Unrecorded(reply));
    }
    if let Some(objects) = permit.memory_objects() {
        let receipt = serde_json::json!({"objects": objects, "reply": reply});
        return Ok(WriteResult::Separate { reply, receipt });
    }
    if op.policy() == DomainPolicy::Assertion {
        return Ok(match crate::ontology::assertion_receipt(&reply) {
            Some(receipt) => WriteResult::Separate { reply, receipt },
            None => WriteResult::Unrecorded(reply),
        });
    }
    if consumes_lease(op)
        && let Some(continuation) = permit.continuation()
    {
        mark_settlement_in_tx(tx, continuation, request_id)?;
        if may_remove_capture_job(op)
            && tx
                .query(
                    "SELECT 1 FROM transcript_capture_jobs WHERE id=?",
                    Params::Positional(&[continuation.witness().job_id.as_str().into()]),
                )?
                .is_empty()
        {
            let count = reply
                .as_u64()
                .and_then(|value| u32::try_from(value).ok())
                .ok_or_else(|| invalid("Invalid removed capture settlement"))?;
            let receipt = serde_json::to_value(RemovedSettlement {
                session_generation: capture_session_generation(tx, permit.scope()?)?,
                reply: count,
            })
            .map_err(|_| invalid("Invalid removed capture settlement"))?;
            return Ok(WriteResult::Separate { reply, receipt });
        }
    }
    let Some(policy) = lease_policy(op).filter(|_| !reply.is_null()) else {
        return Ok(WriteResult::Reply(reply));
    };
    let grant: LeaseReply = serde::Deserialize::deserialize(&reply)
        .map_err(|_| invalid("Invalid domain lease grant"))?;
    require_grant_target(permit, &grant.scope)?;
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
            source: grant
                .source
                .ok_or_else(|| invalid("Missing capture source version"))?,
        },
        _ => return Err(Error::AuthorityChanged),
    };
    continuation_in_tx(
        tx,
        &grant.scope,
        policy,
        &continuation,
        checked_time(permit.now())?,
        None,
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
    if let Some(objects) = permit.memory_objects() {
        let receipt: MemoryObjectReceipt =
            serde_json::from_value(receipt).map_err(|_| Error::AuthorityChanged)?;
        if &receipt.objects != objects {
            return Err(Error::AuthorityChanged);
        }
        return Ok(receipt.reply);
    }
    if let ContinuationUse::Removed(session_generation) = permit.continuation_use {
        let result: RemovedSettlement =
            serde_json::from_value(receipt).map_err(|_| Error::AuthorityChanged)?;
        if result.session_generation != session_generation {
            return Err(Error::AuthorityChanged);
        }
        return Ok(result.reply.into());
    }
    if op.policy() == DomainPolicy::Assertion {
        return crate::ontology::replay_assertion_in_tx(tx, permit, receipt);
    }
    if op == DomainOperation::SaveAggregateMemory {
        crate::memory_lineage::aggregate::authorize_replay(tx, permit, &receipt)?;
    }
    let Some(policy) = lease_policy(op).filter(|_| !receipt.is_null()) else {
        return Ok(receipt);
    };
    let LeaseReceipt {
        scope,
        continuation,
    } = serde_json::from_value(receipt).map_err(|_| Error::AuthorityChanged)?;
    require_grant_target(permit, &scope)?;
    continuation_in_tx(
        tx,
        &scope,
        policy,
        &continuation,
        checked_time(permit.now())?,
        None,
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
) -> Result<Permit<'static>> {
    authorize_write(tx, op, header, None)
}

pub fn authorize_dispatch_in_tx(
    tx: &mut Tx<'_>,
    operation: &DomainWriteOperation,
    header: &DomainWriteHeader,
) -> Result<Permit<'static>> {
    let objects = match operation {
        DomainWriteOperation::ModifyMemory(input) => Some((input.memory.id.as_str(), None)),
        DomainWriteOperation::ForgetMemory(input) => Some((input.memory.id.as_str(), None)),
        DomainWriteOperation::RecoverMemory(input) => Some((input.memory.id.as_str(), None)),
        DomainWriteOperation::SupersedeMemory(input) => {
            Some((input.memory_id.as_str(), Some(input.superseded_by.as_str())))
        }
        _ => None,
    };
    authorize_write(tx, operation.operation(), header, objects)
}

fn authorize_write(
    tx: &mut Tx<'_>,
    op: DomainOperation,
    header: &DomainWriteHeader,
    objects: Option<(&str, Option<&str>)>,
) -> Result<Permit<'static>> {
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
        DomainTarget::Memory { .. } => {
            if objects.is_none() || !matches!(header.actor, DomainActor::Principal { .. }) {
                return Err(invalid("Operation does not accept a memory target"));
            }
            None
        }
    };
    let policy = match (&header.actor, op) {
        (DomainActor::Continuation { .. }, DomainOperation::DropConflictingCapture) => {
            DomainPolicy::Capture
        }
        _ => op.policy(),
    };
    match (&header.actor, policy) {
        (DomainActor::Scheduler {}, DomainPolicy::Admin)
            if op == DomainOperation::DeduplicateMemory
                && crate::isolation_authorization::organization_agent_in_tx(tx)?.is_none() =>
        {
            let scope =
                scope.ok_or_else(|| invalid("Deduplication requires an exact agent target"))?;
            if scope.compartment_id.is_some() || scope.session_key.is_some() {
                return Err(Error::Isolation(IsolationErrorCode::Permission));
            }
            require_writable_agent_in_tx(tx, scope)?;
            Ok(permit(&header.target, &header.now, None, None))
        }
        (DomainActor::Scheduler {}, DomainPolicy::Admin)
            if matches!(
                op,
                DomainOperation::NextAgentPurge
                    | DomainOperation::FinishAgentPurge
                    | DomainOperation::FailAgentPurge
            ) =>
        {
            let scope = scope.ok_or(Error::Isolation(IsolationErrorCode::AgentRequired))?;
            if scope.project.is_some()
                || scope.compartment_id.is_some()
                || scope.session_key.is_some()
            {
                return Err(Error::Isolation(IsolationErrorCode::Permission));
            }
            let mut admitted = permit(&header.target, &header.now, None, None);
            admitted.agent_purge_worker = true;
            admitted.request_id = Some(header.request_id.clone());
            Ok(admitted)
        }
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
            let continuation_use = continuation_in_tx(
                tx,
                scope.ok_or_else(|| invalid("Continuations require an exact agent target"))?,
                policy,
                continuation,
                now,
                consumes_lease(op).then_some((header.request_id.as_str(), op)),
            )?;
            let mut admitted = permit(
                &header.target,
                &header.now,
                None,
                Some(continuation.clone()),
            );
            admitted.continuation_use = continuation_use;
            Ok(admitted)
        }
        (DomainActor::Principal { principal }, policy) => {
            let authority = principal_in_tx(tx, principal, &header.now)?;
            let permission = match policy {
                DomainPolicy::Remember => IsolationPermission::Remember,
                DomainPolicy::Modify | DomainPolicy::Assertion => IsolationPermission::Modify,
                DomainPolicy::Forget => IsolationPermission::Forget,
                DomainPolicy::Recover => IsolationPermission::Recover,
                DomainPolicy::Recall => IsolationPermission::Recall,
                DomainPolicy::Delivery => delivery_permission(&authority),
                DomainPolicy::Documents => IsolationPermission::Documents,
                DomainPolicy::Admin => IsolationPermission::Admin,
                DomainPolicy::Local if authority.local() => IsolationPermission::Admin,
                _ => return Err(Error::Isolation(IsolationErrorCode::Permission)),
            };
            if op != DomainOperation::PurgeAuthoredMemoryPage {
                require_permission(&authority, permission)?;
            }
            if let DomainTarget::Memory { agent_id, project } = &header.target {
                let (id, successor) =
                    objects.ok_or_else(|| invalid("Operation does not accept a memory target"))?;
                if !identifier(id)
                    || successor.is_some_and(|value| !identifier(value))
                    || agent_id.as_deref().is_some_and(|value| !identifier(value))
                    || project.as_deref().is_some_and(|value| !identifier(value))
                {
                    return Err(invalid("Invalid memory target"));
                }
                let retain_row = matches!(
                    op,
                    DomainOperation::ModifyMemory
                        | DomainOperation::ForgetMemory
                        | DomainOperation::RecoverMemory
                );
                let resolved = |tx: &mut Tx<'_>, id, full| {
                    resolve_memory_object(
                        tx,
                        &authority,
                        id,
                        agent_id.as_deref(),
                        project.as_deref(),
                        full,
                    )
                };
                let (primary, row) = resolved(tx, id, retain_row)?
                    .ok_or(Error::Isolation(IsolationErrorCode::NotFound))?;
                require_writable_agent_in_tx(tx, &primary)?;
                let successor = match successor {
                    Some(id) => resolved(tx, id, false)?.map(|(scope, _)| scope),
                    None => None,
                };
                let mut admitted = permit(
                    &DomainTarget::Agent {
                        scope: primary.clone(),
                    },
                    &header.now,
                    Some(authority),
                    None,
                );
                admitted.memory_objects = Some(MemoryObjects { primary, successor });
                *admitted.admitted_memory.get_mut() = retain_row.then_some(row);
                return Ok(admitted);
            }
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
                    if op == DomainOperation::AdvanceRecallEpoch {
                        require_writable_agent_in_tx(tx, scope)?;
                        require_agent_in_tx(tx, &authority, &scope.agent_id)?;
                    } else {
                        if policy == DomainPolicy::Delivery {
                            let agent_id = scope.agent_id.clone();
                            require_reach(tx, &authority, &RequestedReach::Own { agent_id })?;
                        } else {
                            require_agent_in_tx(tx, &authority, &scope.agent_id)?;
                        }
                        require_writable_agent_in_tx(tx, scope)?;
                    }
                    if policy != DomainPolicy::Assertion {
                        require_audience_in_tx(tx, &authority, scope)?;
                    }
                } else if op != DomainOperation::PurgeAuthoredMemoryPage
                    && (authority.bound_agent_id().is_some()
                        || authority.allowed_projects().is_some())
                {
                    return Err(Error::Isolation(IsolationErrorCode::Permission));
                }
            } else if !matches!(
                op,
                DomainOperation::CancelDomainJobs
                    | DomainOperation::RequeueDomainJobs
                    | DomainOperation::PruneDomainJobs
            ) && (!authority.local()
                || !matches!(
                    op,
                    DomainOperation::RetireLegacyExtraction
                        | DomainOperation::SetMemoryEmbeddingModel
                        | DomainOperation::StageMemoryEmbeddings
                        | DomainOperation::RequeueQuarantinedCaptures
                ))
            {
                return Err(Error::Isolation(IsolationErrorCode::AgentRequired));
            }
            let mut admitted = permit(&header.target, &header.now, Some(authority), None);
            admitted.request_id = Some(header.request_id.clone());
            Ok(admitted)
        }
        _ => Err(Error::Isolation(IsolationErrorCode::Permission)),
    }
}

fn delivery_permission(authority: &Authority) -> IsolationPermission {
    if authority.has(IsolationPermission::Remember) {
        IsolationPermission::Remember
    } else {
        IsolationPermission::Recall
    }
}

fn resolve_memory_object(
    tx: &mut Tx<'_>,
    authority: &Authority,
    id: &str,
    agent_id: Option<&str>,
    project: Option<&str>,
    full: bool,
) -> Result<Option<(DomainScope, Rows)>> {
    let Some((scope, row)) = crate::memory_write::resolve_mutation_object_in_tx(
        tx, authority, id, agent_id, project, full,
    )?
    else {
        return Ok(None);
    };
    scope_shape(&scope)?;
    if scope.project.is_none() && authority.organization_mode() && authority.project_required() {
        return Ok(None);
    }
    let checked = require_project(authority, scope.project.as_deref())
        .and_then(|()| require_agent_in_tx(tx, authority, &scope.agent_id))
        .and_then(|()| {
            require_reach(
                tx,
                authority,
                &RequestedReach::Own {
                    agent_id: scope.agent_id.clone(),
                },
            )
        })
        .and_then(|()| require_audience_in_tx(tx, authority, &scope));
    match checked {
        Ok(()) => Ok(Some((scope, row))),
        Err(Error::Isolation(_) | Error::ClassifiedDestination) => Ok(None),
        Err(error) => Err(error),
    }
}

fn require_compartment_in_tx(tx: &mut Tx<'_>, compartment: i64) -> Result<()> {
    if tx
        .query(
            "SELECT 1 FROM compartments WHERE id=?",
            Params::Positional(&[Value::Integer(compartment)]),
        )?
        .is_empty()
    {
        return Err(Error::Isolation(IsolationErrorCode::CompartmentMismatch));
    }
    Ok(())
}

fn require_audience_in_tx(
    tx: &mut Tx<'_>,
    authority: &Authority,
    scope: &DomainScope,
) -> Result<()> {
    if let Some(compartment) = scope.compartment_id {
        require_compartment_in_tx(tx, compartment)?;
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

pub(crate) fn authorize_capture_repair_parent_in_tx(
    tx: &mut Tx<'_>,
    header: &DomainWriteHeader,
) -> Result<Permit<'static>> {
    if !matches!(&header.target, DomainTarget::Workspace) {
        return authorize_write_in_tx(tx, DomainOperation::RequeueQuarantinedCaptures, header);
    }
    checked_time(&header.now)?;
    let DomainActor::Principal { principal } = &header.actor else {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    };
    let authority = principal_in_tx(tx, principal, &header.now)?;
    require_permission(&authority, IsolationPermission::Admin)?;
    if authority.bound_agent_id().is_some() || authority.allowed_projects().is_some() {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    Ok(permit(&header.target, &header.now, Some(authority), None))
}

#[derive(Clone, Copy)]
pub enum MixedParent {
    Proposal,
    Reflection,
    Compaction,
    Dreaming,
    BoardDeletion,
    SourceDeletion,
    ImportedSourceInvalidation,
    TranscriptDeletion,
    TranscriptDetach,
}

fn transcript_purge_permit(
    scope: &DomainScope,
    now: &str,
    authority: Authority,
) -> Permit<'static> {
    let mut permit = permit(
        &DomainTarget::Agent {
            scope: scope.clone(),
        },
        now,
        Some(authority),
        None,
    );
    permit.transcript_purge = true;
    permit
}

pub(crate) fn authorize_transcript_erasure_in_tx(
    tx: &mut Tx<'_>,
    actor: &DomainActor,
    scope: &DomainScope,
    job_id: &str,
    generation: u64,
    now: &str,
) -> Result<Permit<'static>> {
    checked_time(now)?;
    scope_shape(scope)?;
    let session = scope
        .session_key
        .as_deref()
        .ok_or(Error::AuthorityChanged)?;
    let scheduler = matches!(actor, DomainActor::Scheduler {});
    let principal = match actor {
        DomainActor::Principal { principal } => principal,
        DomainActor::Scheduler {} => &IsolationPrincipal::Local {},
        DomainActor::Continuation { .. } => return Err(Error::AuthorityChanged),
    };
    let authority = principal_in_tx(tx, principal, now)?;
    require_permission(&authority, IsolationPermission::Admin)?;
    if authority.bound_agent_id().is_some()
        || authority.allowed_projects().is_some()
        || !identifier(job_id)
        || scope.compartment_id.is_some()
    {
        return Err(Error::AuthorityChanged);
    }
    let generation = i64::try_from(generation).map_err(|_| Error::AuthorityChanged)?;
    if tx.query("SELECT 1 FROM agent_purge_progress p JOIN org_jobs j ON j.id=p.job_id LEFT JOIN agents a ON a.id=p.agent_id
        WHERE p.agent_id=?1 AND p.job_id=?2 AND p.generation=?3 AND p.phase='transcripts'
          AND ((a.archived_at IS NOT NULL AND a.kind<>'organization')
            OR (a.id IS NULL AND json_extract(j.params_json,'$.rosterAlreadyRemoved')=1))
          AND p.cursor IN (?4,'session:'||?4) AND j.kind='agent_purge' AND j.status='running'
          AND (j.created_by IS ?5 OR ?7) AND json_extract(j.params_json,'$.agentId')=p.agent_id
          AND (EXISTS(SELECT 1 FROM session_transcripts t WHERE t.agent_id=?1 AND t.session_key IN (?4,'session:'||?4) AND t.project IS ?6)
            OR EXISTS(SELECT 1 FROM session_transcript_deletions d WHERE d.agent_id=?1 AND d.session_key=?4 AND d.project IS ?6))",
        Params::Positional(&[scope.agent_id.as_str().into(),job_id.into(),generation.into(),session.into(),authority.user_id().into(),scope.project.as_deref().into(),i64::from(scheduler).into()]))?.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    Ok(transcript_purge_permit(scope, now, authority))
}

pub(crate) fn authorize_user_transcript_offboard_in_tx(
    tx: &mut Tx<'_>,
    principal: &IsolationPrincipal,
    scope: &DomainScope,
    job_id: &str,
    generation: u64,
    admitting: bool,
    now: &str,
) -> Result<Permit<'static>> {
    checked_time(now)?;
    scope_shape(scope)?;
    let session = scope
        .session_key
        .as_deref()
        .ok_or(Error::AuthorityChanged)?;
    let authority = principal_in_tx(tx, principal, now)?;
    if authority
        .bound_agent_id()
        .is_some_and(|agent| agent != scope.agent_id)
        || !identifier(job_id)
    {
        return Err(Error::AuthorityChanged);
    }
    require_project(&authority, scope.project.as_deref())?;
    require_writable_agent_in_tx(tx, scope)?;
    require_audience_in_tx(tx, &authority, scope)?;
    let reader = crate::isolation_scope::resolve_reader_in_tx(
        tx,
        &crate::isolation_contract::ReaderInput {
            principal: principal.clone(),
            requested_reach: authority
                .bound_agent_id()
                .map_or(RequestedReach::All, |agent| RequestedReach::Own {
                    agent_id: agent.into(),
                }),
            projects: authority.allowed_projects().map(<[String]>::to_vec),
            now: now.into(),
            session_key: None,
            restrictions: None,
        },
    )?;
    let visibility = crate::read_scope::read_scope_sql(
        "t",
        &reader,
        &crate::read_scope::ScopeColumns {
            visibility: Some(None),
            memory: Some(None),
            session: Some(Some("session_key")),
            source: Some(Some("source_id")),
            ..Default::default()
        },
    )?;
    let generation = i64::try_from(generation).map_err(|_| Error::AuthorityChanged)?;
    let mut args = vec![
        scope.agent_id.as_str().into(),
        session.into(),
        generation.into(),
        job_id.into(),
        authority.user_id().into(),
        scope.project.as_deref().into(),
        i64::from(admitting).into(),
    ];
    args.extend(visibility.params);
    let allowed = tx.query(&format!("SELECT j.kind FROM org_jobs j JOIN users u ON u.id=json_extract(j.params_json,'$.userId')
        WHERE j.id=?4 AND j.status='running' AND j.created_by=?5 AND u.status='deactivated'
          AND ((j.kind='offboard' AND json_extract(j.params_json,'$.mode')='purge')
            OR (j.kind='classification_author_purge' AND EXISTS(SELECT 1 FROM classification_audience a
                WHERE a.classification_id=json_extract(j.params_json,'$.classificationId')
                  AND ((a.principal_kind='user' AND a.principal_id=?5) OR (a.principal_kind='group'
                    AND a.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?5))))))
          AND (EXISTS(SELECT 1 FROM session_transcript_deleted_sources s JOIN session_transcript_deletions d
              ON d.agent_id=s.agent_id AND d.session_key=s.session_key AND d.generation=s.generation
              WHERE s.agent_id=?1 AND s.session_key=?2 AND s.generation=?3 AND s.kind='offboardAuthority' AND s.id=?4 AND d.project IS ?6)
            OR (?7 AND ?3=COALESCE((SELECT generation FROM session_transcript_deletions WHERE agent_id=?1 AND session_key=?2),1)
              AND EXISTS(SELECT 1 FROM session_transcripts t WHERE t.agent_id=?1 AND t.session_key IN (?2,'session:'||?2) AND t.project IS ?6)
              AND NOT EXISTS(SELECT 1 FROM session_transcripts t WHERE t.agent_id=?1 AND t.session_key IN (?2,'session:'||?2)
                AND (NOT (1 {}) OR t.speaker_user_id IS NOT u.id OR (j.kind='classification_author_purge' AND NOT EXISTS(SELECT 1 FROM compartment_members m
                  WHERE m.compartment_id=t.compartment_id AND m.classification_id=json_extract(j.params_json,'$.classificationId')))))))", visibility.sql),
        Params::Positional(&args))?;
    match allowed.first("kind").and_then(Value::as_str) {
        Some("offboard") => require_permission(&authority, IsolationPermission::Admin)?,
        Some("classification_author_purge") if authority.compliance() => {
            require_permission(&authority, IsolationPermission::Classify)?
        }
        _ => return Err(Error::AuthorityChanged),
    }
    if admitting {
        tx.execute("INSERT OR IGNORE INTO session_transcript_deleted_sources(agent_id,session_key,generation,kind,id,outcome)
            VALUES(?1,?2,?3,'offboardAuthority',?4,'admitted')",Params::Positional(&args[..4]))?;
    }
    Ok(transcript_purge_permit(scope, now, authority))
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum StoredCompartments {
    Name(String),
    Ids(Vec<i64>),
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredDeletionScope {
    reach: RequestedReach,
    compartments: StoredCompartments,
    projects: Option<Vec<String>>,
    in_flight_user_id: Option<String>,
}

pub(crate) fn authorize_legacy_transcript_resume_in_tx(
    tx: &mut Tx<'_>,
    header: &DomainWriteHeader,
    input: &crate::domain_types::TranscriptDeletion,
) -> Result<Permit<'static>> {
    let DomainTarget::Agent { scope } = &header.target else {
        return Err(Error::AuthorityChanged);
    };
    checked_time(&header.now)?;
    scope_shape(scope)?;
    if scope.session_key.as_deref() != Some(&input.session_key) || scope.compartment_id.is_some() {
        return Err(Error::AuthorityChanged);
    }
    let generation = i64::try_from(input.generation).map_err(|_| Error::AuthorityChanged)?;
    let row = tx.query(
        "SELECT json_extract(counts,'$.request.readScope') AS scope FROM session_transcript_deletions
         WHERE agent_id=?1 AND session_key=?2 AND generation=?3 AND receipt_generation=?3
           AND project IS ?4 AND blocked=1 AND phase<>'complete' AND (?6 IS NULL OR hard=?6)
           AND json_type(counts,'$.request.principal') IS NULL
           AND json_extract(counts,'$.request.changedBy')=?5",
        Params::Positional(&[scope.agent_id.as_str().into(), input.session_key.as_str().into(), generation.into(),
            scope.project.as_deref().into(), input.changed_by.as_deref().into(), input.admit_hard.map(i64::from).into()]),
    )?;
    let json = row
        .first("scope")
        .and_then(Value::as_str)
        .ok_or(Error::AuthorityChanged)?;
    let stored: serde_json::Value =
        serde_json::from_str(json).map_err(|_| Error::AuthorityChanged)?;
    if stored.get("projects").is_none() {
        return Err(Error::AuthorityChanged);
    }
    let read: StoredDeletionScope =
        serde_json::from_value(stored).map_err(|_| Error::AuthorityChanged)?;
    match &read.reach {
        RequestedReach::All => {}
        RequestedReach::Own { agent_id }
        | RequestedReach::Shared { agent_id }
        | RequestedReach::Group { agent_id, .. }
            if *agent_id == scope.agent_id => {}
        _ => return Err(Error::AuthorityChanged),
    }
    let compartments = match read.compartments {
        StoredCompartments::Name(name) if name == "all" => Compartments::All,
        StoredCompartments::Ids(ids) => Compartments::Only(ids),
        _ => return Err(Error::AuthorityChanged),
    };
    let read_scope = ReadScope::owner_projection(
        read.reach,
        compartments,
        read.projects,
        read.in_flight_user_id,
    )?;
    require_writable_agent_in_tx(tx, scope)?;
    let authority = principal_in_tx(tx, &IsolationPrincipal::Local {}, &header.now)?;
    let mut admitted = permit(&header.target, &header.now, Some(authority), None);
    admitted.reader = Some(read_scope);
    Ok(admitted)
}

pub fn authorize_parent_in_tx(
    tx: &mut Tx<'_>,
    parent: MixedParent,
    principal: &IsolationPrincipal,
    scope: &DomainScope,
    now: &str,
) -> Result<Permit<'static>> {
    checked_time(now)?;
    scope_shape(scope)?;
    let authority = principal_in_tx(tx, principal, now)?;
    require_permission(
        &authority,
        match parent {
            MixedParent::Proposal | MixedParent::ImportedSourceInvalidation => {
                IsolationPermission::Modify
            }
            MixedParent::Reflection | MixedParent::Compaction => IsolationPermission::Remember,
            MixedParent::Dreaming => IsolationPermission::Admin,
            MixedParent::BoardDeletion => IsolationPermission::Forget,
            MixedParent::SourceDeletion => IsolationPermission::Connectors,
            MixedParent::TranscriptDeletion => IsolationPermission::Forget,
            MixedParent::TranscriptDetach if authority.has(IsolationPermission::Admin) => {
                IsolationPermission::Admin
            }
            MixedParent::TranscriptDetach => IsolationPermission::Forget,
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
) -> Result<Permit<'static>> {
    let now = &header.reader.now;
    checked_time(now)?;
    scope_shape(&header.target)?;
    let authority = principal_in_tx(tx, &header.reader.principal, now)?;
    let permission = match op {
        DomainOperation::ReadAgentPurge | DomainOperation::PlanHeadPublication => {
            IsolationPermission::Admin
        }
        DomainOperation::CheckRecall | DomainOperation::ReadRecallLedger => {
            delivery_permission(&authority)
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
    let scope = match resolve_scope_in_tx(tx, &authority, &header.reader) {
        Err(Error::Isolation(IsolationErrorCode::NotFound))
            if op == DomainOperation::CheckRecall
                && owns_archived_agent_in_tx(tx, &authority, &header.target.agent_id)? =>
        {
            reached_scope_in_tx(tx, &authority, &header.reader)?
        }
        resolved => resolved?,
    };
    if let Some(compartment) = header.target.compartment_id {
        if matches!(scope.compartments(), Compartments::Only(ids) if !ids.contains(&compartment)) {
            return Err(Error::Isolation(IsolationErrorCode::CompartmentMismatch));
        }
        require_compartment_in_tx(tx, compartment)?;
    }
    if header.target.session_key.is_some()
        && header.target.session_key.as_deref() != scope.session_key()
    {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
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
