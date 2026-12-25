use sha2::{Digest, Sha256};

use crate::executor::Tx;
use crate::isolation_authorization::{
    Authority, AuthorityKind, denied, require_principal_in_tx, rows, table_exists, text, texts,
};
use crate::isolation_contract::{
    IsolationErrorCode, ReaderInput, RequestedReach, ScopeFingerprint, ScopeFingerprintAgent,
    ScopeFingerprintMaterial, ScopeFingerprintPrincipal,
};
use crate::maintenance_contract::{MaintenancePrincipal, MaintenanceScope};
use crate::{Error, Result, Value};

const AUDIENCE: &str = "((a.principal_kind='user' AND a.principal_id=?) OR (a.principal_kind='group' AND a.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?)))";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Compartments {
    All,
    Only(Vec<i64>),
}

impl Compartments {
    fn restrict(self, allowed: &[i64]) -> Self {
        match self {
            Self::All => Self::Only(allowed.to_vec()),
            Self::Only(held) => {
                Self::Only(held.into_iter().filter(|c| allowed.contains(c)).collect())
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct ReadScope {
    reach: RequestedReach,
    compartments: Compartments,
    projects: Option<Vec<String>>,
    in_flight_user_id: Option<String>,
    organization_mode: bool,
    session_key: Option<String>,
}

impl ReadScope {
    pub fn reach(&self) -> &RequestedReach {
        &self.reach
    }

    pub fn compartments(&self) -> &Compartments {
        &self.compartments
    }

    pub fn projects(&self) -> Option<&[String]> {
        self.projects.as_deref()
    }

    pub fn in_flight_user_id(&self) -> Option<&str> {
        self.in_flight_user_id.as_deref()
    }

    pub fn organization_mode(&self) -> bool {
        self.organization_mode
    }

    pub fn session_key(&self) -> Option<&str> {
        self.session_key.as_deref()
    }

    pub fn uses_admission_shards(&self) -> bool {
        self.organization_mode || self.in_flight_user_id.is_some()
    }

    pub fn with_reach(&self, reach: RequestedReach) -> Self {
        Self {
            reach,
            ..self.clone()
        }
    }

    pub fn without_projects(&self) -> Self {
        Self {
            projects: None,
            ..self.clone()
        }
    }

    pub fn system(agent_id: &str, compartments: Vec<i64>) -> Self {
        Self {
            reach: RequestedReach::Own {
                agent_id: agent_id.to_owned(),
            },
            compartments: Compartments::Only(compartments),
            projects: None,
            in_flight_user_id: None,
            organization_mode: false,
            session_key: None,
        }
    }

    pub fn with_all_compartments(&self) -> Self {
        Self {
            compartments: Compartments::All,
            ..self.clone()
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentReadPolicy {
    Isolated,
    Shared,
    Group,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentMemoryPolicy {
    pub read_policy: AgentReadPolicy,
    pub policy_group: Option<String>,
}

impl AgentMemoryPolicy {
    pub fn effective_scope(&self) -> &'static str {
        match self.read_policy {
            AgentReadPolicy::Isolated => "agent",
            AgentReadPolicy::Shared => "global",
            AgentReadPolicy::Group => "group",
        }
    }

    pub fn reach(&self, agent_id: &str) -> RequestedReach {
        let agent_id = agent_id.to_owned();
        match (self.read_policy, &self.policy_group) {
            (AgentReadPolicy::Shared, _) => RequestedReach::Shared { agent_id },
            (AgentReadPolicy::Group, Some(group)) if !group.is_empty() => RequestedReach::Group {
                agent_id,
                group: group.clone(),
            },
            _ => RequestedReach::Own { agent_id },
        }
    }
}

pub fn resolve_agent_memory_policy(
    read_policy: &serde_json::Value,
    policy_group: &serde_json::Value,
) -> Result<AgentMemoryPolicy> {
    let read_policy = match read_policy.as_str() {
        Some("isolated") => AgentReadPolicy::Isolated,
        Some("shared") => AgentReadPolicy::Shared,
        Some("group") => AgentReadPolicy::Group,
        _ => {
            return Err(Error::Invalid(
                "memory must be one of: isolated, shared, group".into(),
            ));
        }
    };
    let policy_group = match (read_policy, policy_group) {
        (AgentReadPolicy::Group, serde_json::Value::String(group)) if !group.is_empty() => {
            Some(group.clone())
        }
        (AgentReadPolicy::Group, _) => {
            return Err(Error::Invalid(
                "group is required when memory is group".into(),
            ));
        }
        (_, serde_json::Value::Null) => None,
        _ => {
            return Err(Error::Invalid(
                "group is only valid when memory is group".into(),
            ));
        }
    };
    Ok(AgentMemoryPolicy {
        read_policy,
        policy_group,
    })
}

pub fn normalize_read_policy(
    read_policy: &serde_json::Value,
    policy_group: &serde_json::Value,
) -> AgentMemoryPolicy {
    let isolated = AgentMemoryPolicy {
        read_policy: AgentReadPolicy::Isolated,
        policy_group: None,
    };
    match (read_policy, policy_group) {
        (serde_json::Value::String(policy), _) if policy == "shared" => AgentMemoryPolicy {
            read_policy: AgentReadPolicy::Shared,
            policy_group: None,
        },
        (serde_json::Value::Object(fields), _)
            if fields.get("type").and_then(serde_json::Value::as_str) == Some("group") =>
        {
            match fields.get("group").and_then(serde_json::Value::as_str) {
                Some(group) => AgentMemoryPolicy {
                    read_policy: AgentReadPolicy::Group,
                    policy_group: Some(group.into()),
                },
                None => isolated,
            }
        }
        (serde_json::Value::String(policy), serde_json::Value::String(group))
            if policy == "group" =>
        {
            AgentMemoryPolicy {
                read_policy: AgentReadPolicy::Group,
                policy_group: Some(group.clone()),
            }
        }
        _ => isolated,
    }
}

fn reach_agent(reach: &RequestedReach) -> Option<&str> {
    match reach {
        RequestedReach::All => None,
        RequestedReach::Own { agent_id }
        | RequestedReach::Shared { agent_id }
        | RequestedReach::Group { agent_id, .. } => Some(agent_id),
    }
}

fn hidden_agent(tx: &mut Tx<'_>, authority: &Authority, agent_id: &str) -> Result<bool> {
    if !matches!(
        authority.kind(),
        AuthorityKind::User | AuthorityKind::Legacy
    ) {
        return Ok(false);
    }
    let user = authority.user_id();
    let mut args: Vec<Value> = vec![agent_id.into(), user.into(), user.into()];
    let mut sql = format!(
        "SELECT 1 FROM classification_assignments ca WHERE ca.target_kind='agent' AND ca.target_id=? AND NOT EXISTS(SELECT 1 FROM classification_audience a WHERE a.classification_id=ca.classification_id AND {AUDIENCE})"
    );
    if table_exists(tx, "org_jobs")? {
        sql.push_str(&format!(
            " UNION ALL SELECT 1 FROM org_jobs j WHERE {} AND json_extract(j.params_json,'$.target.kind')='agent' AND json_extract(j.params_json,'$.target.agentId')=?",
            crate::read_scope::in_flight_classification_sql("j")?
        ));
        args.extend([user.into(), user.into(), agent_id.into()]);
    }
    Ok(!rows(tx, &format!("{sql} LIMIT 1"), &args)?.is_empty())
}

fn require_reach(tx: &mut Tx<'_>, authority: &Authority, reach: &RequestedReach) -> Result<()> {
    let Some(agent_id) = reach_agent(reach) else {
        return match authority.kind() {
            AuthorityKind::SystemJob => Err(denied(IsolationErrorCode::Permission)),
            _ if authority.organization_mode()
                && authority
                    .bound_agent_id()
                    .is_some_and(|bound| Some(bound) != authority.organization_agent_id()) =>
            {
                Err(denied(IsolationErrorCode::AgentBindingConflict))
            }
            _ => Ok(()),
        };
    };
    if agent_id.is_empty() {
        return Err(denied(IsolationErrorCode::AgentRequired));
    }
    if authority
        .bound_agent_id()
        .is_some_and(|bound| bound != agent_id)
    {
        return Err(denied(IsolationErrorCode::AgentBindingConflict));
    }
    if authority.local() {
        return Ok(());
    }
    let agent = rows(
        tx,
        "SELECT read_policy,policy_group,archived_at FROM agents WHERE id=?",
        &[agent_id.into()],
    )?;
    if authority.organization_mode()
        && (agent.is_empty()
            || agent
                .first("archived_at")
                .is_some_and(|v| *v != Value::Null)
            || hidden_agent(tx, authority, agent_id)?)
    {
        return Err(denied(IsolationErrorCode::NotFound));
    }
    let policy = text(&agent, "read_policy");
    if authority.organization_mode()
        && matches!(
            reach,
            RequestedReach::Shared { .. } | RequestedReach::Group { .. }
        )
    {
        return Err(denied(IsolationErrorCode::OrgPolicy));
    }
    let admitted = match reach {
        RequestedReach::Shared { .. } => policy.as_deref() == Some("shared"),
        RequestedReach::Group { group, .. } => {
            !group.is_empty()
                && policy.as_deref() == Some("group")
                && text(&agent, "policy_group").as_deref() == Some(group.as_str())
        }
        _ => true,
    };
    if admitted {
        Ok(())
    } else {
        Err(denied(IsolationErrorCode::Permission))
    }
}

fn readable(tx: &mut Tx<'_>, user_id: &str) -> Result<Vec<i64>> {
    let found = rows(
        tx,
        &format!(
            "SELECT c.id FROM compartments c WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=c.id AND NOT EXISTS(SELECT 1 FROM classification_audience a WHERE a.classification_id=cm.classification_id AND {AUDIENCE})) ORDER BY c.id"
        ),
        &[user_id.into(), user_id.into()],
    )?;
    Ok((0..found.len())
        .filter_map(|i| found.value(i, "id").and_then(Value::as_i64))
        .collect())
}

pub fn readable_compartments_in_tx(tx: &mut Tx<'_>, authority: &Authority) -> Result<Compartments> {
    match (authority.kind(), authority.user_id()) {
        (AuthorityKind::Local | AuthorityKind::SystemJob, _) => Ok(Compartments::All),
        (AuthorityKind::User, Some(user)) => readable(tx, user).map(Compartments::Only),
        _ => Ok(Compartments::Only(Vec::new())),
    }
}

pub fn user_visibility_in_tx(tx: &mut Tx<'_>, user_id: &str) -> Result<(Vec<i64>, Option<String>)> {
    if user_id.is_empty() {
        return Err(denied(IsolationErrorCode::Unauthorized));
    }
    let compartments = readable(tx, user_id)?;
    let in_flight = in_flight(tx, user_id)?.then(|| user_id.to_owned());
    Ok((compartments, in_flight))
}

pub fn stored_user_scope_in_tx(
    tx: &mut Tx<'_>,
    user_id: &str,
    reach: RequestedReach,
    projects: Option<Vec<String>>,
) -> Result<ReadScope> {
    let (compartments, in_flight_user_id) = user_visibility_in_tx(tx, user_id)?;
    Ok(ReadScope {
        reach,
        compartments: Compartments::Only(compartments),
        projects,
        in_flight_user_id,
        organization_mode: true,
        session_key: None,
    })
}

fn in_flight(tx: &mut Tx<'_>, user_id: &str) -> Result<bool> {
    if !table_exists(tx, "org_jobs")? {
        return Ok(false);
    }
    Ok(!rows(
        tx,
        &format!(
            "SELECT 1 FROM org_jobs j WHERE {} LIMIT 1",
            crate::read_scope::in_flight_classification_sql("j")?
        ),
        &[user_id.into(), user_id.into()],
    )?
    .is_empty())
}

pub fn resolve_scope_in_tx(
    tx: &mut Tx<'_>,
    authority: &Authority,
    reader: &ReaderInput,
) -> Result<ReadScope> {
    require_reach(tx, authority, &reader.requested_reach)?;
    let projects = match (&reader.projects, authority.allowed_projects()) {
        (None, allowed) => allowed.map(<[String]>::to_vec),
        (Some(requested), None) => Some(requested.clone()),
        (Some(requested), Some(allowed)) => {
            if !requested.iter().all(|p| allowed.contains(p)) {
                return Err(denied(IsolationErrorCode::ProjectNotPermitted));
            }
            Some(requested.clone())
        }
    };
    let compartments = readable_compartments_in_tx(tx, authority)?;
    let in_flight_user_id = match (authority.kind(), authority.user_id()) {
        (AuthorityKind::User, Some(user)) => in_flight(tx, user)?.then(|| user.to_owned()),
        (AuthorityKind::Legacy, _) => Some(format!("unauthenticated:{}", authority.credential())),
        _ => None,
    };
    let compartments = match &reader.restrictions {
        Some(restrictions) => {
            if restrictions.compartments.iter().any(|c| *c < 1) {
                return Err(Error::Invalid("Invalid compartment".into()));
            }
            compartments.restrict(&restrictions.compartments)
        }
        None => compartments,
    };
    Ok(ReadScope {
        reach: reader.requested_reach.clone(),
        compartments,
        projects,
        in_flight_user_id,
        organization_mode: authority.organization_mode()
            || authority.kind() == AuthorityKind::HostOperator,
        session_key: reader.session_key.clone(),
    })
}

pub fn resolve_reader_in_tx(tx: &mut Tx<'_>, reader: &ReaderInput) -> Result<ReadScope> {
    crate::scope_cache::resolve(tx, reader, |tx| {
        let authority = require_principal_in_tx(tx, &reader.principal, Some(&reader.now))?;
        resolve_scope_in_tx(tx, &authority, reader)
    })
}

fn audience_material(tx: &mut Tx<'_>, user_id: &str) -> Result<(Vec<String>, Vec<String>)> {
    if crate::isolation_authorization::organization_agent_in_tx(tx)?.is_some()
        && rows(
            tx,
            "SELECT 1 FROM users WHERE id=? AND status='active'",
            &[user_id.into()],
        )?
        .is_empty()
    {
        return Err(denied(IsolationErrorCode::Unauthorized));
    }
    let groups = rows(
        tx,
        "SELECT group_id FROM group_members WHERE user_id=? ORDER BY group_id",
        &[user_id.into()],
    )?;
    let classifications = rows(
        tx,
        &format!(
            "SELECT DISTINCT a.classification_id FROM classification_audience a WHERE {AUDIENCE} ORDER BY a.classification_id"
        ),
        &[user_id.into(), user_id.into()],
    )?;
    Ok((
        texts(&groups, "group_id"),
        texts(&classifications, "classification_id"),
    ))
}

fn agent_material(tx: &mut Tx<'_>, agent_id: &str) -> Result<Option<ScopeFingerprintAgent>> {
    let agent = rows(
        tx,
        "SELECT read_policy,policy_group,archived_at FROM agents WHERE id=?",
        &[agent_id.into()],
    )?;
    Ok((!agent.is_empty()).then(|| ScopeFingerprintAgent {
        id: agent_id.into(),
        archived: agent
            .first("archived_at")
            .is_some_and(|v| *v != Value::Null),
        read_policy: text(&agent, "read_policy"),
        policy_group: text(&agent, "policy_group"),
    }))
}

pub fn reader_scope_fingerprint_in_tx(
    tx: &mut Tx<'_>,
    authority: &Authority,
    scope: &ReadScope,
) -> Result<ScopeFingerprint> {
    let (group_ids, classification_ids) = match (authority.kind(), authority.user_id()) {
        (AuthorityKind::User, Some(user)) => audience_material(tx, user)?,
        _ => (Vec::new(), Vec::new()),
    };
    let agent = match scope.reach() {
        RequestedReach::All => None,
        RequestedReach::Own { agent_id }
        | RequestedReach::Shared { agent_id }
        | RequestedReach::Group { agent_id, .. } => agent_material(tx, agent_id)?,
    };
    let compartments = match scope.compartments() {
        Compartments::All => serde_json::Value::from("all"),
        Compartments::Only(held) => {
            let mut held = held.clone();
            held.sort_unstable();
            serde_json::Value::from(held)
        }
    };
    let material = serde_json::json!({
        "kind": format!("{:?}", authority.kind()),
        "credential": authority.credential(),
        "user": authority.user_id(),
        "groupIds": group_ids,
        "classificationIds": classification_ids,
        "agent": agent,
        "reach": scope.reach(),
        "compartments": compartments,
        "projects": scope.projects(),
        "inFlight": scope.in_flight_user_id(),
        "organizationMode": scope.organization_mode(),
    });
    let canonical =
        serde_json::to_vec(&material).map_err(|error| Error::Invalid(error.to_string()))?;
    Ok(ScopeFingerprint(
        Sha256::digest(canonical)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
    ))
}

pub fn scope_fingerprint_in_tx(
    tx: &mut Tx<'_>,
    scope: &MaintenanceScope,
) -> Result<ScopeFingerprint> {
    scope.validate()?;
    let (principal, audience) = match scope {
        MaintenanceScope::Agent { principal, .. }
        | MaintenanceScope::WorkspaceBackup { principal, .. } => match principal {
            MaintenancePrincipal::WorkspaceMaintenance { operator_id, .. } => (
                ScopeFingerprintPrincipal {
                    kind: "workspaceMaintenance".into(),
                    id: Some(operator_id.clone()),
                },
                match scope {
                    MaintenanceScope::WorkspaceBackup {
                        audience_user_id, ..
                    } => audience_user_id.as_deref(),
                    MaintenanceScope::Agent { .. } => None,
                },
            ),
            MaintenancePrincipal::Agent { user_id, .. } => (
                ScopeFingerprintPrincipal {
                    kind: "user".into(),
                    id: Some(user_id.clone()),
                },
                Some(user_id.as_str()),
            ),
        },
    };
    let (group_ids, classification_ids) = match audience {
        Some(user) => audience_material(tx, user)?,
        None => (Vec::new(), Vec::new()),
    };
    let (agent, projects) = match scope {
        MaintenanceScope::Agent {
            agent_id, project, ..
        } => (
            match agent_material(tx, agent_id)? {
                Some(agent) => Some(agent),
                None => Some(ScopeFingerprintAgent {
                    id: agent_id.clone(),
                    archived: true,
                    read_policy: None,
                    policy_group: None,
                }),
            },
            project.as_ref().map(|p| vec![p.clone()]),
        ),
        MaintenanceScope::WorkspaceBackup { .. } => (None, None),
    };
    let material = ScopeFingerprintMaterial {
        principal,
        group_ids,
        classification_ids,
        agent,
        projects,
    };
    let canonical =
        serde_json::to_vec(&material).map_err(|error| Error::Invalid(error.to_string()))?;
    Ok(ScopeFingerprint(
        Sha256::digest(canonical)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
    ))
}

const RELABELING: &str = "j.kind IN ('classify','unclassify','classify-cancelling') AND j.status IN ('running','failed')";

fn job_field(job: &str, path: &str) -> String {
    format!("json_extract({job}.params_json,'$.{path}')")
}

pub fn require_relabel_settled(
    tx: &mut Tx<'_>,
    authority: &Authority,
    reach: &RequestedReach,
) -> Result<()> {
    if !table_exists(tx, "org_jobs")?
        || rows(
            tx,
            &format!("SELECT 1 FROM org_jobs j WHERE {RELABELING} LIMIT 1"),
            &[],
        )?
        .is_empty()
    {
        return Ok(());
    }
    let outsider = match authority.kind() {
        AuthorityKind::User => authority.user_id().map(str::to_owned),
        AuthorityKind::Legacy => Some(format!("unauthenticated:{}", authority.credential())),
        _ => None,
    };
    let same = ["target.kind", "target.agentId", "target.id", "id"]
        .map(|path| format!("{}={}", job_field("done", path), job_field("j", path)))
        .join(" AND ");
    let mut sql = format!(
        "SELECT 1 FROM org_jobs j WHERE {RELABELING} AND j.started_at IS NOT NULL AND json_valid(j.params_json) AND (j.status='running' OR NOT EXISTS(SELECT 1 FROM org_jobs done WHERE done.kind IN ('classify','unclassify') AND done.status='complete' AND done.rowid>j.rowid AND json_valid(done.params_json) AND {same})) AND (? IS NULL OR j.kind<>'classify' OR NOT {})",
        crate::read_scope::missing_classification_audience_sql(&job_field("j", "id"))
    );
    let mut args: Vec<Value> = vec![outsider.as_deref().into(); 3];
    let agent = job_field("j", "target.agentId");
    match reach {
        RequestedReach::Own { agent_id } => {
            sql.push_str(&format!(" AND {agent}=?"));
            args.push(agent_id.as_str().into());
        }
        RequestedReach::Group { agent_id, group } => {
            sql.push_str(&format!(
                " AND ({agent}=? OR {agent} IN (SELECT id FROM agents WHERE policy_group=?))"
            ));
            args.extend([agent_id.as_str().into(), group.as_str().into()]);
        }
        RequestedReach::Shared { agent_id } => {
            sql.push_str(&format!(
                " AND ({agent}=? OR EXISTS(SELECT 1 FROM memories m WHERE m.agent_id={agent} AND COALESCE(m.visibility,'global')='global'))"
            ));
            args.push(agent_id.as_str().into());
        }
        RequestedReach::All => {}
    }
    if rows(tx, &format!("{sql} LIMIT 1"), &args)?.is_empty() {
        Ok(())
    } else {
        Err(denied(IsolationErrorCode::ClassificationPending))
    }
}

pub fn resolve_settled_reader_in_tx(tx: &mut Tx<'_>, reader: &ReaderInput) -> Result<ReadScope> {
    let scope = resolve_reader_in_tx(tx, reader)?;
    let authority = require_principal_in_tx(tx, &reader.principal, Some(&reader.now))?;
    require_relabel_settled(tx, &authority, &reader.requested_reach)?;
    Ok(scope)
}
