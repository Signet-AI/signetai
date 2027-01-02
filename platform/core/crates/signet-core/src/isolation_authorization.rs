use crate::executor::Tx;
use crate::isolation_contract::{
    ClassificationImportRequest, ClassificationMutateRequest, IsolationCredential,
    IsolationCredentialKind, IsolationErrorCode, IsolationPermission, IsolationPrincipal,
    IsolationRequest, IsolationRole,
};
use crate::{Error, Params, Result, Rows, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthorityKind {
    Local,
    HostOperator,
    Legacy,
    User,
    SystemJob,
}

#[derive(Debug, Clone)]
pub struct Authority {
    kind: AuthorityKind,
    user_id: Option<String>,
    legacy_author_user_id: Option<String>,
    credential: String,
    role: IsolationRole,
    permissions: Vec<IsolationPermission>,
    compliance: bool,
    group_ids: Vec<String>,
    bound_agent_id: Option<String>,
    allowed_projects: Option<Vec<String>>,
    project_required: bool,
    organization_agent_id: Option<String>,
    job_id: Option<String>,
}

impl Authority {
    pub fn kind(&self) -> AuthorityKind {
        self.kind
    }

    pub fn local(&self) -> bool {
        self.kind == AuthorityKind::Local
    }

    pub(crate) fn unscoped_personal(&self) -> bool {
        self.local()
            || (self.kind == AuthorityKind::Legacy
                && !self.organization_mode()
                && self.bound_agent_id.is_none()
                && self.allowed_projects.is_none())
    }

    pub(crate) fn uses_agent_audience(&self) -> bool {
        self.local() || (self.kind == AuthorityKind::Legacy && !self.organization_mode())
    }

    pub fn user_id(&self) -> Option<&str> {
        self.user_id.as_deref()
    }

    pub fn write_author_user_id(&self) -> Option<&str> {
        self.legacy_author_user_id.as_deref().or(self.user_id())
    }

    pub fn credential(&self) -> &str {
        &self.credential
    }

    pub fn role(&self) -> IsolationRole {
        self.role
    }

    pub fn has(&self, permission: IsolationPermission) -> bool {
        self.permissions.contains(&permission)
    }

    pub fn compliance(&self) -> bool {
        self.compliance && self.has(IsolationPermission::Classify)
    }

    pub fn group_ids(&self) -> &[String] {
        &self.group_ids
    }

    pub fn bound_agent_id(&self) -> Option<&str> {
        self.bound_agent_id.as_deref()
    }

    pub fn allowed_projects(&self) -> Option<&[String]> {
        self.allowed_projects.as_deref()
    }

    pub(crate) fn project_required(&self) -> bool {
        self.project_required
    }

    pub fn organization_mode(&self) -> bool {
        self.organization_agent_id.is_some()
    }

    pub fn organization_agent_id(&self) -> Option<&str> {
        self.organization_agent_id.as_deref()
    }

    pub fn job_id(&self) -> Option<&str> {
        self.job_id.as_deref()
    }

    pub fn audience_user(&self) -> Option<Option<&str>> {
        match self.kind {
            AuthorityKind::Local | AuthorityKind::SystemJob => None,
            AuthorityKind::User => Some(self.user_id()),
            AuthorityKind::HostOperator | AuthorityKind::Legacy => Some(None),
        }
    }
}

pub(crate) fn denied(code: IsolationErrorCode) -> Error {
    Error::Isolation(code)
}

pub fn role_permissions(role: IsolationRole, compliance: bool) -> Vec<IsolationPermission> {
    use IsolationPermission::*;
    let granted: &[IsolationPermission] = match role {
        IsolationRole::Admin => &[
            Remember,
            Recall,
            Modify,
            Forget,
            Recover,
            Admin,
            Documents,
            Connectors,
            Diagnostics,
            Analytics,
            Audit,
        ],
        IsolationRole::Operator => &[
            Remember,
            Recall,
            Modify,
            Forget,
            Recover,
            Documents,
            Connectors,
            Diagnostics,
            Analytics,
        ],
        IsolationRole::Member | IsolationRole::Agent => {
            &[Remember, Recall, Modify, Forget, Recover, Documents]
        }
        IsolationRole::Readonly => &[Recall],
    };
    let mut set = granted.to_vec();
    if compliance {
        set.extend(
            [Classify, Audit]
                .into_iter()
                .filter(|p| !granted.contains(p)),
        );
    }
    set
}

pub(crate) fn rows(tx: &mut Tx<'_>, sql: &str, args: &[Value]) -> Result<Rows> {
    tx.query(sql, Params::Positional(args))
}

pub(crate) fn text(rows: &Rows, column: &str) -> Option<String> {
    rows.first(column)
        .and_then(Value::as_str)
        .map(str::to_owned)
}

pub(crate) fn texts(rows: &Rows, column: &str) -> Vec<String> {
    (0..rows.len())
        .filter_map(|i| rows.value(i, column).and_then(Value::as_str))
        .map(str::to_owned)
        .collect()
}

pub(crate) fn table_exists(tx: &mut Tx<'_>, name: &str) -> Result<bool> {
    Ok(!rows(
        tx,
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
        &[name.into()],
    )?
    .is_empty())
}

fn has_column(tx: &mut Tx<'_>, table: &str, column: &str) -> Result<bool> {
    Ok(!rows(
        tx,
        "SELECT 1 FROM pragma_table_info(?) WHERE name=?",
        &[table.into(), column.into()],
    )?
    .is_empty())
}

pub fn organization_agent_in_tx(tx: &mut Tx<'_>) -> Result<Option<String>> {
    if !table_exists(tx, "organization")? {
        return Ok(None);
    }
    let agent = if has_column(tx, "organization", "organization_agent_id")? {
        "organization_agent_id"
    } else {
        "'default' AS organization_agent_id"
    };
    let row = rows(
        tx,
        &format!("SELECT {agent} FROM organization WHERE id=1 AND claimed_at IS NOT NULL"),
        &[],
    )?;
    Ok(text(&row, "organization_agent_id"))
}

fn unauthorized() -> Error {
    denied(IsolationErrorCode::Unauthorized)
}

fn expiry(
    at: Option<String>,
    now: Option<&str>,
) -> Result<(bool, Option<chrono::DateTime<chrono::FixedOffset>>)> {
    let (Some(at), Some(now)) = (at, now) else {
        return Ok((false, None));
    };
    let now = chrono::DateTime::parse_from_rfc3339(now)
        .map_err(|error| Error::Invalid(error.to_string()))?;
    Ok(match chrono::DateTime::parse_from_rfc3339(&at) {
        Ok(at) => (at <= now, Some(at)),
        Err(_) => (true, None),
    })
}

fn expired(at: Option<String>, now: Option<&str>) -> Result<bool> {
    Ok(expiry(at, now)?.0)
}

fn expired_in(tx: &mut Tx<'_>, at: Option<String>, now: Option<&str>) -> Result<bool> {
    let (expired, at) = expiry(at, now)?;
    if let Some(at) = at {
        tx.observe_expiry(at, expired);
    }
    Ok(expired)
}

pub(crate) fn identifier(value: &str) -> Result<&str> {
    if value.is_empty() || value.trim() != value || value.contains('\0') {
        return Err(denied(IsolationErrorCode::PrincipalRequired));
    }
    Ok(value)
}

fn api_key(tx: &mut Tx<'_>, id: &str, now: Option<&str>) -> Result<Rows> {
    if !table_exists(tx, "api_keys")? {
        return Err(unauthorized());
    }
    let legacy = if has_column(tx, "api_keys", "legacy")? {
        "legacy"
    } else {
        "1 AS legacy"
    };
    let user = if has_column(tx, "api_keys", "user_id")? {
        "user_id"
    } else {
        "NULL AS user_id"
    };
    let key = rows(
        tx,
        &format!(
            "SELECT revoked_at,expires_at,role,agent_id,allowed_projects_json,permissions_json,scope_json,{legacy},{user} FROM api_keys WHERE id=?"
        ),
        &[id.into()],
    )?;
    if key.is_empty()
        || key.first("revoked_at").is_some_and(|v| *v != Value::Null)
        || expired_in(tx, text(&key, "expires_at"), now)?
    {
        return Err(unauthorized());
    }
    Ok(key)
}

fn credential_text(credential: &IsolationCredential, id: &str) -> String {
    let kind = match credential.kind {
        IsolationCredentialKind::Session => "session",
        IsolationCredentialKind::ApiKey => "api_key",
        IsolationCredentialKind::Token => "token",
    };
    format!("{kind}:{id}")
}

fn legacy_authority(
    tx: &mut Tx<'_>,
    credential: &IsolationCredential,
    role: IsolationRole,
    permissions: &[IsolationPermission],
    bound_agent_id: Option<&str>,
    allowed_projects: Option<&[String]>,
    now: Option<&str>,
) -> Result<Authority> {
    let id = identifier(&credential.id)?;
    let organization_agent_id = organization_agent_in_tx(tx)?;
    let project_claimed = allowed_projects.is_some();
    let mut legacy_author_user_id = None;
    let mut bound_agent_id = bound_agent_id.map(str::to_owned);
    let (role, allowed_projects, stored_permissions) = match credential.kind {
        IsolationCredentialKind::ApiKey => {
            let key = api_key(tx, id, now)?;
            if key.first("user_id").is_some_and(|v| *v != Value::Null) {
                return Err(unauthorized());
            }
            bound_agent_id = stored_binding(text(&key, "agent_id"), bound_agent_id.as_deref())?;
            if organization_agent_id.is_some() {
                if key.first("legacy").and_then(Value::as_i64) != Some(1) {
                    return Err(unauthorized());
                }
                let deadline = rows(
                    tx,
                    "SELECT legacy_key_deadline FROM organization WHERE id=1",
                    &[],
                )?;
                if expired_in(tx, text(&deadline, "legacy_key_deadline"), now)? {
                    return Err(unauthorized());
                }
            } else {
                legacy_author_user_id = scope_user(text(&key, "scope_json"));
            }
            (
                narrower(role, stored_role(text(&key, "role").as_deref())),
                stored_projects(
                    project_list(text(&key, "allowed_projects_json"))?,
                    allowed_projects,
                )?,
                legacy_key_permissions(text(&key, "permissions_json")),
            )
        }
        IsolationCredentialKind::Token if organization_agent_id.is_none() => {
            (role, allowed_projects.map(<[String]>::to_vec), None)
        }
        IsolationCredentialKind::Token | IsolationCredentialKind::Session => {
            return Err(unauthorized());
        }
    };
    let granted = role_permissions(role, false);
    Ok(Authority {
        kind: AuthorityKind::Legacy,
        user_id: None,
        legacy_author_user_id,
        credential: credential_text(credential, id),
        role,
        permissions: permissions
            .iter()
            .copied()
            .filter(|p| {
                granted.contains(p) && stored_permissions.as_ref().is_none_or(|s| s.contains(p))
            })
            .collect(),
        compliance: false,
        group_ids: Vec::new(),
        bound_agent_id,
        project_required: project_claimed
            || (organization_agent_id.is_some() && allowed_projects.is_some()),
        allowed_projects,
        organization_agent_id,
        job_id: None,
    })
}

fn rank(role: IsolationRole) -> u8 {
    match role {
        IsolationRole::Readonly => 0,
        IsolationRole::Member | IsolationRole::Agent => 1,
        IsolationRole::Operator => 2,
        IsolationRole::Admin => 3,
    }
}

fn stored_role(role: Option<&str>) -> IsolationRole {
    match role {
        Some("admin") => IsolationRole::Admin,
        Some("operator") => IsolationRole::Operator,
        Some("member") => IsolationRole::Member,
        Some("readonly") => IsolationRole::Readonly,
        _ => IsolationRole::Agent,
    }
}

fn narrower(claimed: IsolationRole, stored: IsolationRole) -> IsolationRole {
    if rank(claimed) <= rank(stored) {
        claimed
    } else {
        stored
    }
}

fn stored_binding(stored: Option<String>, claimed: Option<&str>) -> Result<Option<String>> {
    match (stored, claimed) {
        (Some(stored), Some(claimed)) if stored != claimed => Err(unauthorized()),
        (Some(stored), _) => Ok(Some(stored)),
        (None, claimed) => Ok(claimed.map(str::to_owned)),
    }
}

fn project_list(stored: Option<String>) -> Result<Option<Vec<String>>> {
    stored
        .map(|stored| serde_json::from_str(&stored).map_err(|_| unauthorized()))
        .transpose()
}

fn stored_projects(
    stored: Option<Vec<String>>,
    claimed: Option<&[String]>,
) -> Result<Option<Vec<String>>> {
    let Some(stored) = stored else {
        return Ok(claimed.map(<[String]>::to_vec));
    };
    match claimed {
        None => Ok(Some(stored)),
        Some(claimed) if claimed.iter().all(|p| stored.contains(p)) => Ok(Some(claimed.to_vec())),
        Some(_) => Err(unauthorized()),
    }
}

fn intersect<T: PartialEq>(left: Option<Vec<T>>, right: Option<Vec<T>>) -> Option<Vec<T>> {
    match (left, right) {
        (None, other) | (other, None) => other,
        (Some(left), Some(right)) => Some(left.into_iter().filter(|p| right.contains(p)).collect()),
    }
}

#[derive(serde::Deserialize, serde::Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionCeiling {
    pub permissions: Vec<IsolationPermission>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub agent_id: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub projects: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "present_text",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "typegen", ts(optional))]
    pub expires_at: Option<String>,
}

fn present_text<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<String>, D::Error> {
    <String as serde::Deserialize>::deserialize(deserializer).map(Some)
}

fn utc_instant(at: &str) -> bool {
    let bytes = at.as_bytes();
    let fraction = at.get(19..at.len().saturating_sub(1));
    bytes.len() >= 20
        && bytes[10] == b'T'
        && bytes[16] == b':'
        && at.ends_with('Z')
        && at.get(17..19).is_some_and(|second| second < "60")
        && fraction.is_some_and(|fraction| {
            fraction.is_empty()
                || fraction.strip_prefix('.').is_some_and(|digits| {
                    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
                })
        })
        && chrono::DateTime::parse_from_rfc3339(at).is_ok()
}

fn session_ceiling(raw: Option<String>) -> Result<SessionCeiling> {
    let ceiling: SessionCeiling = stored_json(raw)?;
    let valid = ceiling.permissions.len() <= role_permissions(IsolationRole::Admin, true).len()
        && ceiling
            .agent_id
            .as_ref()
            .is_none_or(|agent| (1..=200).contains(&agent.chars().count()))
        && ceiling.projects.as_ref().is_none_or(|projects| {
            projects.len() <= 100
                && projects
                    .iter()
                    .all(|project| (1..=4096).contains(&project.chars().count()))
        })
        && ceiling.expires_at.as_deref().is_none_or(utc_instant);
    if valid {
        Ok(ceiling)
    } else {
        Err(unauthorized())
    }
}

#[derive(serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredSessionCeilings {
    pub source_key_id: Option<String>,
    pub source_key_ceiling_json: Option<String>,
    pub permission_ceiling_json: Option<String>,
}

#[derive(serde::Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SessionBinding {
    pub source_key_id: Option<String>,
    pub ceiling: SessionCeiling,
}

#[derive(serde::Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum SessionBindingOutcome {
    Binding(Option<SessionBinding>),
    Denied(SessionDenial),
}

pub fn session_binding(stored: StoredSessionCeilings) -> Result<SessionBindingOutcome> {
    match stored_session_binding(stored) {
        Ok(binding) => Ok(SessionBindingOutcome::Binding(binding)),
        Err(Error::Isolation(IsolationErrorCode::Unauthorized)) => Ok(
            SessionBindingOutcome::Denied(SessionDenial::InvalidCredential),
        ),
        Err(error) => Err(error),
    }
}

fn stored_session_binding(stored: StoredSessionCeilings) -> Result<Option<SessionBinding>> {
    match stored {
        StoredSessionCeilings {
            source_key_id: None,
            source_key_ceiling_json: None,
            permission_ceiling_json: None,
        } => Ok(None),
        StoredSessionCeilings {
            source_key_id: None,
            source_key_ceiling_json: Some(_),
            ..
        } => Err(unauthorized()),
        StoredSessionCeilings {
            source_key_id,
            source_key_ceiling_json,
            permission_ceiling_json,
        } => Ok(Some(SessionBinding {
            ceiling: session_ceiling(if source_key_id.is_some() {
                source_key_ceiling_json
            } else {
                permission_ceiling_json
            })?,
            source_key_id,
        })),
    }
}

#[derive(serde::Deserialize)]
struct KeyScope {
    user: Option<String>,
    agent: Option<String>,
    project: Option<String>,
}

fn scope_user(stored: Option<String>) -> Option<String> {
    let scope: serde_json::Value = serde_json::from_str(&stored?).ok()?;
    scope.get("user")?.as_str().map(str::to_owned)
}

fn stored_json<T: serde::de::DeserializeOwned>(value: Option<String>) -> Result<T> {
    value
        .and_then(|value| serde_json::from_str(&value).ok())
        .ok_or_else(unauthorized)
}

fn key_permissions(key: &Rows) -> Result<Option<Vec<IsolationPermission>>> {
    let permissions: Vec<IsolationPermission> = stored_json(text(key, "permissions_json"))?;
    Ok(
        (!permissions.is_empty() || text(key, "kind").as_deref() != Some("legacy"))
            .then_some(permissions),
    )
}

fn legacy_key_permissions(stored: Option<String>) -> Option<Vec<IsolationPermission>> {
    let permissions: Vec<IsolationPermission> = stored
        .and_then(|stored| serde_json::from_str::<Vec<serde_json::Value>>(&stored).ok())
        .unwrap_or_default()
        .into_iter()
        .filter_map(|permission| serde_json::from_value(permission).ok())
        .collect();
    (!permissions.is_empty()).then_some(permissions)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum SessionDenial {
    InvalidCredential,
    Revoked,
    Expired,
    DeviceRevoked,
    AgentBindingConflict,
}

#[derive(Debug, Default, serde::Serialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SessionLimits {
    pub source_key_id: Option<String>,
    pub permissions: Option<Vec<IsolationPermission>>,
    pub agent_id: Option<String>,
    pub projects: Option<Vec<String>>,
    pub expires_at: Option<String>,
    pub valid_until: Option<String>,
}

pub type SessionLimitOutcome = std::result::Result<Option<SessionLimits>, SessionDenial>;

pub fn session_limits_in_tx(
    tx: &mut Tx<'_>,
    session_id: &str,
    now: &str,
) -> Result<SessionLimitOutcome> {
    let session = rows(
        tx,
        "SELECT user_id,source_key_id,source_key_ceiling_json,permission_ceiling_json FROM auth_sessions WHERE id=?",
        &[identifier(session_id)?.into()],
    )?;
    let Some(user_id) = text(&session, "user_id") else {
        return Ok(Err(SessionDenial::InvalidCredential));
    };
    session_limits(tx, &session, &user_id, Some(now))
}

fn session_limits(
    tx: &mut Tx<'_>,
    session: &Rows,
    user_id: &str,
    now: Option<&str>,
) -> Result<SessionLimitOutcome> {
    match stored_session_limits(tx, session, user_id, now) {
        Err(Error::Isolation(IsolationErrorCode::Unauthorized)) => {
            Ok(Err(SessionDenial::InvalidCredential))
        }
        outcome => outcome,
    }
}

fn live_ancestry(
    tx: &mut Tx<'_>,
    key_id: &str,
    now: Option<&str>,
) -> Result<Option<Option<String>>> {
    if !has_column(tx, "api_keys", "parent_key_id")? {
        return Ok(Some(None));
    }
    let ancestry = rows(
        tx,
        "WITH RECURSIVE ancestry(id,parent_key_id,user_id,expires_at,revoked_at,depth) AS (SELECT id,parent_key_id,user_id,expires_at,revoked_at,0 FROM api_keys WHERE id=? UNION ALL SELECT p.id,p.parent_key_id,p.user_id,p.expires_at,p.revoked_at,a.depth+1 FROM ancestry a JOIN api_keys p ON p.id=a.parent_key_id WHERE a.depth<64) SELECT (SELECT min(expires_at) FROM ancestry WHERE depth>0) AS ancestor_expires_at,NOT EXISTS(SELECT 1 FROM ancestry a WHERE a.depth>=64 OR (a.depth>0 AND (a.revoked_at IS NOT NULL OR a.user_id IS NOT (SELECT user_id FROM api_keys WHERE id=?))) OR (a.parent_key_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM api_keys p WHERE p.id=a.parent_key_id))) AS live",
        &[key_id.into(), key_id.into()],
    )?;
    let expiry = text(&ancestry, "ancestor_expires_at");
    Ok((ancestry.first("live").and_then(Value::as_i64) == Some(1)
        && !expired_in(tx, expiry.clone(), now)?)
    .then_some(expiry))
}

fn stored_session_limits(
    tx: &mut Tx<'_>,
    session: &Rows,
    user_id: &str,
    now: Option<&str>,
) -> Result<SessionLimitOutcome> {
    use SessionDenial::*;
    let Some(binding) = stored_session_binding(StoredSessionCeilings {
        source_key_id: text(session, "source_key_id"),
        source_key_ceiling_json: text(session, "source_key_ceiling_json"),
        permission_ceiling_json: text(session, "permission_ceiling_json"),
    })?
    else {
        return Ok(Ok(None));
    };
    let ceiling = binding.ceiling;
    let Some(source) = binding.source_key_id else {
        return Ok(Ok(Some(SessionLimits {
            source_key_id: None,
            permissions: Some(ceiling.permissions),
            agent_id: ceiling.agent_id,
            projects: ceiling.projects,
            expires_at: None,
            valid_until: None,
        })));
    };
    let Some(ceiling_expiry) = ceiling.expires_at else {
        return Ok(Err(InvalidCredential));
    };
    let key = rows(
        tx,
        "SELECT user_id,kind,revoked_at,expires_at,agent_id,allowed_projects_json,permissions_json,scope_json,device_id FROM api_keys WHERE id=?",
        &[identifier(&source)?.into()],
    )?;
    if key.is_empty()
        || text(&key, "user_id").as_deref() != Some(user_id)
        || text(&key, "kind").as_deref() != Some("personal")
    {
        return Ok(Err(InvalidCredential));
    }
    let Some(ancestor_expiry) = live_ancestry(tx, &source, now)? else {
        return Ok(Err(InvalidCredential));
    };
    if key.first("revoked_at").is_some_and(|v| *v != Value::Null) {
        return Ok(Err(Revoked));
    }
    if let Some(device) = text(&key, "device_id")
        && rows(
            tx,
            "SELECT 1 FROM devices WHERE id=? AND user_id=? AND revoked_at IS NULL",
            &[device.into(), user_id.into()],
        )?
        .is_empty()
    {
        return Ok(Err(DeviceRevoked));
    }
    let expires_at = match text(&key, "expires_at") {
        Some(key_expiry) if key_expiry < ceiling_expiry => key_expiry,
        _ => ceiling_expiry,
    };
    if expired_in(tx, Some(expires_at.clone()), now)? {
        return Ok(Err(Expired));
    }
    let scope: KeyScope = stored_json(text(&key, "scope_json"))?;
    let permissions: Vec<IsolationPermission> = stored_json(text(&key, "permissions_json"))?;
    let key_projects = project_list(text(&key, "allowed_projects_json"))?;
    let key_agent = text(&key, "agent_id");
    if scope.user.as_deref().is_some_and(|user| user != user_id)
        || key_agent
            .as_ref()
            .zip(scope.agent.as_ref())
            .is_some_and(|(key, scope)| key != scope)
    {
        return Ok(Err(InvalidCredential));
    }
    let live = key_agent.or(scope.agent);
    if let (Some(ceiling), Some(live)) = (&ceiling.agent_id, &live)
        && ceiling != live
    {
        return Ok(Err(AgentBindingConflict));
    }
    Ok(Ok(Some(SessionLimits {
        source_key_id: Some(source),
        permissions: Some(
            ceiling
                .permissions
                .into_iter()
                .filter(|permission| permissions.contains(permission))
                .collect(),
        ),
        agent_id: ceiling.agent_id.or(live),
        projects: intersect(
            ceiling.projects,
            intersect(key_projects, scope.project.map(|project| vec![project])),
        ),
        valid_until: Some(match ancestor_expiry {
            Some(ancestor) if ancestor < expires_at => ancestor,
            _ => expires_at.clone(),
        }),
        expires_at: Some(expires_at),
    })))
}

struct UserClaims<'a> {
    user_id: &'a str,
    credential: &'a IsolationCredential,
    role: IsolationRole,
    permissions: &'a [IsolationPermission],
    compliance: bool,
    session_id: Option<&'a str>,
    source_key_id: Option<&'a str>,
    bound_agent_id: Option<&'a str>,
    allowed_projects: Option<&'a [String]>,
}

fn user_authority(tx: &mut Tx<'_>, claims: UserClaims<'_>, now: Option<&str>) -> Result<Authority> {
    let user_id = identifier(claims.user_id)?;
    let credential_id = identifier(&claims.credential.id)?;
    let Some(organization_agent_id) = organization_agent_in_tx(tx)? else {
        return Err(unauthorized());
    };
    let user = rows(
        tx,
        "SELECT role,compliance FROM users WHERE id=? AND status='active'",
        &[user_id.into()],
    )?;
    let current_role = match text(&user, "role").as_deref() {
        Some("admin") => IsolationRole::Admin,
        Some("operator") => IsolationRole::Operator,
        Some("member") => IsolationRole::Member,
        Some("readonly") => IsolationRole::Readonly,
        _ => return Err(unauthorized()),
    };
    let current_compliance = user.first("compliance").and_then(Value::as_i64) == Some(1);
    let (stored_role, session_id, permission_limit, bound_agent_id, allowed_projects) = match claims
        .credential
        .kind
    {
        IsolationCredentialKind::Session => {
            let session = rows(
                tx,
                "SELECT access_expires_at,source_key_id,source_key_ceiling_json,permission_ceiling_json FROM auth_sessions WHERE id=? AND user_id=? AND revoked_at IS NULL",
                &[credential_id.into(), user_id.into()],
            )?;
            if session.is_empty() || expired_in(tx, text(&session, "access_expires_at"), now)? {
                return Err(unauthorized());
            }
            let source = text(&session, "source_key_id");
            if claims
                .source_key_id
                .is_some_and(|claimed| source.as_deref() != Some(claimed))
            {
                return Err(unauthorized());
            }
            let limits = match session_limits(tx, &session, user_id, now)? {
                Ok(limits) => limits.unwrap_or_default(),
                Err(SessionDenial::AgentBindingConflict) => {
                    return Err(denied(IsolationErrorCode::AgentBindingConflict));
                }
                Err(_) => return Err(unauthorized()),
            };
            (
                current_role,
                Some(credential_id.to_owned()),
                limits.permissions,
                stored_binding(limits.agent_id, claims.bound_agent_id)?,
                stored_projects(limits.projects, claims.allowed_projects)?,
            )
        }
        IsolationCredentialKind::ApiKey => {
            let key = api_key(tx, credential_id, now)?;
            if text(&key, "user_id").as_deref() != Some(user_id) {
                return Err(unauthorized());
            }
            let user_key = rows(
                tx,
                "SELECT kind,session_id,permissions_json FROM api_keys WHERE id=?",
                &[credential_id.into()],
            )?;
            let role = if text(&user_key, "kind").as_deref() == Some("connector") {
                narrower(current_role, IsolationRole::Member)
            } else {
                current_role
            };
            (
                role,
                text(&user_key, "session_id"),
                key_permissions(&user_key)?,
                stored_binding(text(&key, "agent_id"), claims.bound_agent_id)?,
                stored_projects(
                    project_list(text(&key, "allowed_projects_json"))?,
                    claims.allowed_projects,
                )?,
            )
        }
        IsolationCredentialKind::Token => return Err(unauthorized()),
    };
    if claims
        .session_id
        .is_some_and(|claimed| session_id.as_deref() != Some(claimed))
    {
        return Err(unauthorized());
    }
    if let Some(source) = claims.source_key_id
        && text(&api_key(tx, identifier(source)?, now)?, "user_id").as_deref() != Some(user_id)
    {
        return Err(unauthorized());
    }
    let granted = intersect(
        Some(role_permissions(stored_role, current_compliance)),
        permission_limit,
    )
    .unwrap_or_default();
    let groups = rows(
        tx,
        "SELECT group_id FROM group_members WHERE user_id=? ORDER BY group_id",
        &[user_id.into()],
    )?;
    Ok(Authority {
        kind: AuthorityKind::User,
        user_id: Some(user_id.into()),
        legacy_author_user_id: None,
        credential: credential_text(claims.credential, credential_id),
        role: narrower(claims.role, stored_role),
        permissions: claims
            .permissions
            .iter()
            .copied()
            .filter(|p| granted.contains(p))
            .collect(),
        compliance: claims.compliance && current_compliance,
        group_ids: texts(&groups, "group_id"),
        bound_agent_id,
        project_required: allowed_projects.is_some(),
        allowed_projects,
        organization_agent_id: Some(organization_agent_id),
        job_id: None,
    })
}

pub(crate) const JOB_AGENT: &str =
    "COALESCE(json_extract(params_json,'$.target.agentId'),json_extract(params_json,'$.agentId'))";

fn job_authority(tx: &mut Tx<'_>, job_id: &str, agent_id: &str) -> Result<Authority> {
    let job_id = identifier(job_id)?;
    if agent_id.is_empty() {
        return Err(denied(IsolationErrorCode::AgentRequired));
    }
    if !table_exists(tx, "org_jobs")? {
        return Err(unauthorized());
    }
    let job = rows(
        tx,
        &format!(
            "SELECT {JOB_AGENT} AS agent_id FROM org_jobs WHERE id=? AND status IN ('pending','running') AND json_valid(params_json)"
        ),
        &[job_id.into()],
    )?;
    if job.is_empty() {
        return Err(unauthorized());
    }
    if text(&job, "agent_id").as_deref() != Some(agent_id) {
        return Err(denied(IsolationErrorCode::AgentBindingConflict));
    }
    Ok(Authority {
        kind: AuthorityKind::SystemJob,
        user_id: None,
        legacy_author_user_id: None,
        credential: format!("job:{job_id}"),
        role: IsolationRole::Agent,
        permissions: Vec::new(),
        compliance: false,
        group_ids: Vec::new(),
        bound_agent_id: Some(agent_id.into()),
        allowed_projects: None,
        project_required: false,
        organization_agent_id: organization_agent_in_tx(tx)?,
        job_id: Some(job_id.into()),
    })
}

fn host_authority(
    tx: &mut Tx<'_>,
    kind: AuthorityKind,
    credential: String,
    compliance: bool,
) -> Result<Authority> {
    Ok(Authority {
        kind,
        user_id: None,
        legacy_author_user_id: None,
        credential,
        role: IsolationRole::Admin,
        permissions: role_permissions(IsolationRole::Admin, compliance),
        compliance: false,
        group_ids: Vec::new(),
        bound_agent_id: None,
        allowed_projects: None,
        project_required: false,
        organization_agent_id: organization_agent_in_tx(tx)?,
        job_id: None,
    })
}

pub fn require_principal_in_tx(
    tx: &mut Tx<'_>,
    principal: &IsolationPrincipal,
    now: Option<&str>,
) -> Result<Authority> {
    match principal {
        IsolationPrincipal::Local {} => {
            host_authority(tx, AuthorityKind::Local, "local".into(), true)
        }
        IsolationPrincipal::HostOperator { uid, username } => host_authority(
            tx,
            AuthorityKind::HostOperator,
            format!("local:{uid}:{}", identifier(username)?),
            false,
        ),
        IsolationPrincipal::Legacy {
            allowed_projects: Some(projects),
            ..
        }
        | IsolationPrincipal::User {
            allowed_projects: Some(projects),
            ..
        } if projects.iter().any(String::is_empty) => Err(Error::Invalid(
            "allowedProjects entries must be non-empty".into(),
        )),
        IsolationPrincipal::Legacy {
            credential,
            author_user_id,
            role,
            permissions,
            bound_agent_id,
            allowed_projects,
        } => {
            if author_user_id.is_some() && credential.kind != IsolationCredentialKind::Token {
                return Err(unauthorized());
            }
            let mut authority = legacy_authority(
                tx,
                credential,
                *role,
                permissions,
                bound_agent_id.as_deref(),
                allowed_projects.as_deref(),
                now,
            )?;
            if author_user_id.is_some() {
                authority.legacy_author_user_id.clone_from(author_user_id);
            }
            Ok(authority)
        }
        IsolationPrincipal::User {
            user_id,
            credential,
            role,
            permissions,
            compliance,
            session_id,
            source_key_id,
            bound_agent_id,
            allowed_projects,
        } => user_authority(
            tx,
            UserClaims {
                user_id,
                credential,
                role: *role,
                permissions,
                compliance: *compliance,
                session_id: session_id.as_deref(),
                source_key_id: source_key_id.as_deref(),
                bound_agent_id: bound_agent_id.as_deref(),
                allowed_projects: allowed_projects.as_deref(),
            },
            now,
        ),
        IsolationPrincipal::SystemJob { job_id, agent_id } => job_authority(tx, job_id, agent_id),
    }
}

struct AgentAccess {
    permitted: bool,
    archived: bool,
}

fn agent_access_in_tx(
    tx: &mut Tx<'_>,
    authority: &Authority,
    agent_id: &str,
) -> Result<Option<AgentAccess>> {
    if agent_id.is_empty() {
        return Err(denied(IsolationErrorCode::AgentRequired));
    }
    if authority
        .bound_agent_id()
        .is_some_and(|bound| bound != agent_id)
    {
        return Err(denied(IsolationErrorCode::AgentBindingConflict));
    }
    let Some(organization_agent) = authority.organization_agent_id() else {
        return Ok(None);
    };
    let agent = rows(
        tx,
        "SELECT kind,owner_user_id,owner_group_id,archived_at FROM agents WHERE id=?",
        &[agent_id.into()],
    )?;
    if agent.is_empty() {
        return Err(denied(IsolationErrorCode::NotFound));
    }
    let kind = text(&agent, "kind").unwrap_or_default();
    let api_key = authority.credential.starts_with("api_key:");
    let bound = authority.bound_agent_id() == Some(agent_id);
    let permitted = match authority.kind {
        AuthorityKind::Local | AuthorityKind::HostOperator => true,
        AuthorityKind::SystemJob => bound,
        _ if kind == "organization" && agent_id != organization_agent => {
            authority.kind == AuthorityKind::User && authority.role == IsolationRole::Admin
        }
        AuthorityKind::Legacy if api_key && bound => true,
        _ if kind == "legacy" => authority.role == IsolationRole::Admin || (api_key && bound),
        AuthorityKind::Legacy => kind == "organization" && api_key,
        AuthorityKind::User => match kind.as_str() {
            "organization" => true,
            "personal" => text(&agent, "owner_user_id").as_deref() == authority.user_id(),
            _ => text(&agent, "owner_group_id")
                .is_some_and(|group| authority.group_ids.contains(&group)),
        },
    };
    Ok(Some(AgentAccess {
        permitted,
        archived: text(&agent, "archived_at").is_some(),
    }))
}

pub fn require_agent_in_tx(tx: &mut Tx<'_>, authority: &Authority, agent_id: &str) -> Result<()> {
    match agent_access_in_tx(tx, authority, agent_id)? {
        Some(access) if access.archived || !access.permitted => {
            Err(denied(IsolationErrorCode::AgentNotPermitted))
        }
        _ => Ok(()),
    }
}

pub(crate) fn owns_archived_agent_in_tx(
    tx: &mut Tx<'_>,
    authority: &Authority,
    agent_id: &str,
) -> Result<bool> {
    Ok(agent_access_in_tx(tx, authority, agent_id)?
        .is_some_and(|access| access.archived && access.permitted))
}

pub fn require_project(authority: &Authority, project: Option<&str>) -> Result<()> {
    match (project, authority.allowed_projects()) {
        (Some(project), Some(allowed)) if !allowed.iter().any(|p| p == project) => {
            Err(denied(IsolationErrorCode::ProjectNotPermitted))
        }
        _ => Ok(()),
    }
}

pub fn require_permission(authority: &Authority, permission: IsolationPermission) -> Result<()> {
    if authority.has(permission) {
        Ok(())
    } else {
        Err(denied(IsolationErrorCode::Permission))
    }
}

fn require_kind(authority: &Authority, kinds: &[AuthorityKind]) -> Result<()> {
    if kinds.contains(&authority.kind) {
        Ok(())
    } else {
        Err(denied(IsolationErrorCode::Permission))
    }
}

fn require_job(authority: &Authority, job_id: &str) -> Result<()> {
    if authority.local() || authority.job_id() == Some(job_id) {
        Ok(())
    } else {
        Err(denied(IsolationErrorCode::Permission))
    }
}

fn require_compliance(authority: &Authority) -> Result<()> {
    if authority.local() || authority.compliance() {
        Ok(())
    } else {
        Err(denied(IsolationErrorCode::Permission))
    }
}

fn principal_of(request: &IsolationRequest) -> Option<&IsolationPrincipal> {
    use ClassificationImportRequest as I;
    use ClassificationMutateRequest as M;
    match request {
        IsolationRequest::ClassificationMutate(
            M::Create { principal, .. }
            | M::Update { principal, .. }
            | M::Audience { principal, .. }
            | M::Appliers { principal, .. }
            | M::Enqueue { principal, .. }
            | M::Execute { principal, .. }
            | M::Cancel { principal, .. }
            | M::Rearm { principal, .. }
            | M::RecordError { principal, .. }
            | M::Rebuild { principal, .. }
            | M::Recover { principal, .. },
        )
        | IsolationRequest::ClassificationImport(
            I::ImportIdentity { principal, .. }
            | I::ImportCreate { principal, .. }
            | I::ImportBind { principal, .. }
            | I::ImportDocument { principal, .. },
        ) => Some(principal),
        IsolationRequest::ClassificationReconcileSupersede(request) => Some(&request.principal),
        IsolationRequest::IndexProject(request) => Some(&request.principal),
        IsolationRequest::FtsPartition(request) => Some(&request.principal),
        _ => None,
    }
}

pub fn authorize_request_in_tx(tx: &mut Tx<'_>, request: &IsolationRequest) -> Result<Authority> {
    use ClassificationImportRequest as I;
    use ClassificationMutateRequest as M;
    let (Some(principal), Some((_, now))) = (principal_of(request), request.mutation()) else {
        return Err(Error::Invalid(
            "authorization applies to mutating isolation requests".into(),
        ));
    };
    let authority = require_principal_in_tx(tx, principal, Some(now))?;
    match request {
        IsolationRequest::ClassificationMutate(
            M::Create { .. }
            | M::Update { .. }
            | M::Audience { .. }
            | M::Appliers { .. }
            | M::Recover { .. }
            | M::Rebuild { .. },
        ) => require_compliance(&authority)?,
        IsolationRequest::ClassificationMutate(M::Rearm { .. }) => {
            require_kind(&authority, &[AuthorityKind::Local])?
        }
        IsolationRequest::ClassificationMutate(M::Enqueue { .. } | M::Cancel { .. }) => {
            require_kind(&authority, &[AuthorityKind::Local, AuthorityKind::User])?
        }
        IsolationRequest::ClassificationMutate(
            M::Execute { job_id, .. } | M::RecordError { job_id, .. },
        ) => require_job(&authority, job_id)?,
        IsolationRequest::ClassificationImport(
            I::ImportIdentity { agent_id, .. }
            | I::ImportCreate { agent_id, .. }
            | I::ImportBind { agent_id, .. }
            | I::ImportDocument { agent_id, .. },
        ) => {
            match authority.kind {
                AuthorityKind::Local | AuthorityKind::HostOperator => {}
                AuthorityKind::Legacy | AuthorityKind::User => {
                    require_permission(&authority, IsolationPermission::Remember)?
                }
                AuthorityKind::SystemJob => return Err(denied(IsolationErrorCode::Permission)),
            }
            require_agent_in_tx(tx, &authority, agent_id)?;
        }
        IsolationRequest::ClassificationReconcileSupersede(_) => match authority.kind {
            AuthorityKind::Local | AuthorityKind::SystemJob => {}
            _ => require_permission(&authority, IsolationPermission::Modify)?,
        },
        IsolationRequest::IndexProject(_) | IsolationRequest::FtsPartition(_) => {
            match authority.kind {
                AuthorityKind::Local | AuthorityKind::HostOperator | AuthorityKind::SystemJob => {}
                _ => require_permission(&authority, IsolationPermission::Admin)?,
            }
        }
        _ => {}
    }
    Ok(authority)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthMode {
    Local,
    Hybrid,
    Team,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct TokenScope<'a> {
    pub project: Option<&'a str>,
    pub agent: Option<&'a str>,
    pub user: Option<&'a str>,
}

impl TokenScope<'_> {
    fn is_empty(&self) -> bool {
        [self.project, self.agent, self.user]
            .iter()
            .all(|field| field.is_none_or(str::is_empty))
    }
}

#[derive(Debug, Clone, Copy)]
pub struct TokenClaims<'a> {
    pub role: IsolationRole,
    pub permissions: Option<&'a [IsolationPermission]>,
    pub scope: TokenScope<'a>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyDecision {
    Allowed,
    EmptyScope,
    Denied(String),
}

fn wire_name<T: serde::Serialize>(value: T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default()
}

pub fn check_permission(
    claims: Option<&TokenClaims<'_>>,
    permission: IsolationPermission,
    mode: AuthMode,
) -> PolicyDecision {
    if mode == AuthMode::Local {
        return PolicyDecision::Allowed;
    }
    let Some(claims) = claims else {
        return PolicyDecision::Denied("authentication required".into());
    };
    if !role_permissions(claims.role, false).contains(&permission) {
        return PolicyDecision::Denied(format!(
            "role '{}' lacks '{}' permission",
            wire_name(claims.role),
            wire_name(permission)
        ));
    }
    if claims
        .permissions
        .is_some_and(|granted| !granted.contains(&permission))
    {
        return PolicyDecision::Denied(format!(
            "credential lacks '{}' permission",
            wire_name(permission)
        ));
    }
    PolicyDecision::Allowed
}

pub fn check_scope(
    claims: Option<&TokenClaims<'_>>,
    target: &TokenScope<'_>,
    mode: AuthMode,
) -> PolicyDecision {
    if mode == AuthMode::Local {
        return PolicyDecision::Allowed;
    }
    let Some(claims) = claims else {
        return PolicyDecision::Denied("authentication required".into());
    };
    if claims.role == IsolationRole::Admin {
        return PolicyDecision::Allowed;
    }
    let scope = claims.scope;
    if scope.is_empty() {
        return PolicyDecision::EmptyScope;
    }
    for (name, held, wanted) in [
        ("project", scope.project, target.project),
        ("agent", scope.agent, target.agent),
        ("user", scope.user, target.user),
    ] {
        if let (Some(held), Some(wanted)) = (
            held.filter(|v| !v.is_empty()),
            wanted.filter(|v| !v.is_empty()),
        ) && held != wanted
        {
            return PolicyDecision::Denied(format!("scope restricted to {name} '{held}'"));
        }
    }
    PolicyDecision::Allowed
}

#[derive(Debug, Clone, Copy)]
pub struct ApiKeyFacts {
    pub legacy: bool,
    pub user_bound: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct CredentialContext<'a> {
    pub mode: AuthMode,
    pub organization_claimed: bool,
    pub legacy_key_deadline: Option<&'a str>,
    pub loopback: bool,
    pub now: &'a str,
}

pub fn admit_credential(
    context: &CredentialContext<'_>,
    claims: Option<&TokenClaims<'_>>,
    key: Option<ApiKeyFacts>,
) -> Result<PolicyDecision> {
    let empty =
        |claims: &TokenClaims<'_>| claims.role != IsolationRole::Admin && claims.scope.is_empty();
    Ok(match (context.mode, claims) {
        (AuthMode::Local, _) => PolicyDecision::Allowed,
        (AuthMode::Team, _) if context.organization_claimed => match key {
            None => PolicyDecision::Denied("legacy_token".into()),
            Some(key)
                if key.legacy
                    && expired(
                        context.legacy_key_deadline.map(str::to_owned),
                        Some(context.now),
                    )? =>
            {
                PolicyDecision::Denied("legacy_key_expired".into())
            }
            Some(key) if !key.user_bound && !key.legacy => {
                PolicyDecision::Denied("empty_scope".into())
            }
            Some(_) => PolicyDecision::Allowed,
        },
        (AuthMode::Hybrid, None) if context.loopback => PolicyDecision::Allowed,
        (_, None) => PolicyDecision::Denied("authentication required".into()),
        (AuthMode::Hybrid, Some(claims)) if empty(claims) => PolicyDecision::EmptyScope,
        (AuthMode::Hybrid, Some(_)) => PolicyDecision::Allowed,
        (AuthMode::Team, Some(claims)) => {
            if empty(claims) && !key.is_some_and(|key| key.legacy) {
                PolicyDecision::Denied("empty_scope".into())
            } else {
                PolicyDecision::Allowed
            }
        }
    })
}
