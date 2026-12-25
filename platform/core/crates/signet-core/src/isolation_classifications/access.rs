use super::graph::{Cursor, target_kind, target_relations};
use super::store::{ContentRow, Row, Store, cell, denied, invalid, json, present, text};
use crate::isolation_authorization::Authority;
use crate::isolation_contract::{
    ClassificationDefinition, ClassificationItem, ClassificationItemMemory,
    ClassificationItemsPage, ClassificationPreview, ClassificationPrincipalKind,
    ClassificationPrincipalRef, ClassificationPrincipalView, ClassificationTarget,
    ClassificationTargetKind, IsolationErrorCode, IsolationPrincipal, ReadRestrictions,
    ReaderInput, RequestedReach,
};
use crate::isolation_scope::{
    Compartments, ReadScope, readable_compartments_in_tx, resolve_scope_in_tx,
    stored_user_scope_in_tx,
};
use crate::read_scope::{ScopeColumns, read_scope_sql};
use crate::{Result, Value};

pub(super) const AUDIENCE: &str = "classification_audience";
pub(super) const APPLIERS: &str = "classification_appliers";
const DEFINITION_AUDIENCE: &str = "(?=1 OR EXISTS(SELECT 1 FROM classification_audience a WHERE a.classification_id=c.id AND ((a.principal_kind='user' AND a.principal_id=?) OR (a.principal_kind='group' AND a.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?)))))";
const MAX_PRINCIPALS: usize = 1000;
const ITEMS_PAGE: i64 = 100;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Actor {
    pub user_id: Option<String>,
    pub group_ids: Vec<String>,
    pub local: bool,
    pub compliance: bool,
    pub bound_agent_id: Option<String>,
    pub allowed_projects: Option<Vec<String>>,
    pub credential: String,
}

impl Actor {
    pub fn of(authority: &Authority) -> Self {
        Self {
            user_id: authority.user_id().map(str::to_owned),
            group_ids: authority.group_ids().to_vec(),
            local: authority.local(),
            compliance: authority.compliance(),
            bound_agent_id: authority.bound_agent_id().map(str::to_owned),
            allowed_projects: authority.allowed_projects().map(<[String]>::to_vec),
            credential: authority.credential().to_owned(),
        }
    }

    pub fn privileged(&self) -> bool {
        self.local || self.compliance
    }
}

pub(super) struct Caller<'p> {
    pub authority: &'p Authority,
    pub principal: &'p IsolationPrincipal,
    pub now: &'p str,
    pub actor: Actor,
}

impl<'p> Caller<'p> {
    pub fn new(authority: &'p Authority, principal: &'p IsolationPrincipal, now: &'p str) -> Self {
        Self {
            actor: Actor::of(authority),
            authority,
            principal,
            now,
        }
    }

    pub fn scope(
        &self,
        tx: &mut crate::executor::Tx<'_>,
        reach: RequestedReach,
    ) -> Result<ReadScope> {
        resolve_scope_in_tx(tx, self.authority, &reader(self, reach))
    }
}

pub(super) fn forbidden(actor: &Actor, code: IsolationErrorCode) -> crate::Error {
    denied(if actor.privileged() {
        code
    } else {
        IsolationErrorCode::NotFound
    })
}

fn principal_kind(kind: ClassificationPrincipalKind) -> &'static str {
    match kind {
        ClassificationPrincipalKind::User => "user",
        ClassificationPrincipalKind::Group => "group",
    }
}

pub(super) fn reader(caller: &Caller<'_>, reach: RequestedReach) -> ReaderInput {
    ReaderInput {
        principal: caller.principal.clone(),
        requested_reach: reach,
        projects: None,
        now: caller.now.to_owned(),
        session_key: None,
        restrictions: None,
    }
}

pub(super) fn restricted(reader: ReaderInput, compartments: Vec<i64>) -> ReaderInput {
    ReaderInput {
        restrictions: Some(ReadRestrictions { compartments }),
        ..reader
    }
}

impl Store<'_, '_> {
    pub fn matches(&mut self, table: &str, classification: &str, actor: &Actor) -> Result<bool> {
        if actor.local {
            return Ok(true);
        }
        let Some(user) = &actor.user_id else {
            return Ok(false);
        };
        self.exists(
            &format!("SELECT 1 FROM {table} p WHERE p.classification_id=? AND ((p.principal_kind='user' AND p.principal_id=?) OR (p.principal_kind='group' AND p.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?))) LIMIT 1"),
            &[classification.into(), user.as_str().into(), user.as_str().into()],
        )
    }

    fn definition_args(actor: &Actor) -> [Value; 3] {
        [
            i64::from(actor.privileged()).into(),
            actor.user_id.clone().into(),
            actor.user_id.clone().into(),
        ]
    }

    pub fn definition(&mut self, classification: &str, actor: &Actor) -> Result<Row> {
        let [privileged, user, group] = Self::definition_args(actor);
        self.one(
            &format!("SELECT c.* FROM classifications c WHERE c.id=? AND {DEFINITION_AUDIENCE}"),
            &[classification.into(), privileged, user, group],
        )?
        .ok_or_else(|| denied(IsolationErrorCode::NotFound))
    }

    fn principal_views(
        &mut self,
        table: &str,
        classification: &str,
    ) -> Result<Vec<ClassificationPrincipalView>> {
        Ok(self
            .rows(
                &format!("SELECT p.principal_kind AS kind,p.principal_id AS id,COALESCE(u.display_name,g.name,p.principal_id) AS displayName FROM {table} p LEFT JOIN users u ON p.principal_kind='user' AND u.id=p.principal_id LEFT JOIN groups g ON p.principal_kind='group' AND g.id=p.principal_id WHERE p.classification_id=? ORDER BY p.principal_kind,p.principal_id LIMIT 1000"),
                &[classification.into()],
            )?
            .iter()
            .filter_map(|row| {
                Some(ClassificationPrincipalView {
                    kind: match text(row, "kind")? {
                        "user" => ClassificationPrincipalKind::User,
                        "group" => ClassificationPrincipalKind::Group,
                        _ => return None,
                    },
                    id: text(row, "id")?.to_owned(),
                    display_name: super::store::display(&cell(row, "displayName")),
                })
            })
            .collect())
    }

    pub fn definition_view(
        &mut self,
        row: &Row,
        actor: &Actor,
        include_principals: bool,
    ) -> Result<ClassificationDefinition> {
        let id = text(row, "id")
            .ok_or_else(|| invalid("invalid_classification"))?
            .to_owned();
        let principals = include_principals && actor.privileged();
        let owned = |column: &str| text(row, column).map(str::to_owned);
        Ok(ClassificationDefinition {
            name: owned("name").unwrap_or_default(),
            color: owned("color"),
            description: owned("description"),
            created_by: owned("created_by"),
            created_at: owned("created_at"),
            updated_at: owned("updated_at"),
            archived_at: owned("archived_at"),
            audience: if principals {
                Some(self.principal_views(AUDIENCE, &id)?)
            } else {
                None
            },
            appliers: if principals {
                Some(self.principal_views(APPLIERS, &id)?)
            } else {
                None
            },
            id,
        })
    }

    pub fn list_definitions(
        &mut self,
        actor: &Actor,
        include_principals: bool,
    ) -> Result<Vec<ClassificationDefinition>> {
        let rows = self.rows(
            &format!(
                "SELECT c.* FROM classifications c WHERE {DEFINITION_AUDIENCE} ORDER BY c.name"
            ),
            &Self::definition_args(actor),
        )?;
        rows.iter()
            .map(|row| self.definition_view(row, actor, include_principals))
            .collect()
    }

    pub fn audit(
        &mut self,
        actor: &Actor,
        action: &str,
        target: Option<&ClassificationTarget>,
        classification: &str,
        detail: &serde_json::Value,
        outcome: &str,
    ) -> Result<()> {
        let id = self.id("aud");
        let now = self.now.clone();
        self.run(
            "INSERT INTO audit_events(id,at,actor_user_id,actor_credential,action,target_kind,target_id,agent_id,outcome,detail_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
            &[
                id.into(),
                now.into(),
                actor.user_id.clone().into(),
                actor.credential.as_str().into(),
                action.into(),
                target.map_or("classification", |t| target_kind(t.kind)).into(),
                target.map_or(classification, |t| t.id.as_str()).into(),
                target.map(|t| t.agent_id.as_str()).into(),
                outcome.into(),
                json(detail)?.into(),
            ],
        )?;
        Ok(())
    }

    pub fn principals(
        &mut self,
        table: &str,
        classification: &str,
        values: &[ClassificationPrincipalRef],
    ) -> Result<()> {
        if values.len() > MAX_PRINCIPALS {
            return Err(denied(IsolationErrorCode::TooManyPrincipals));
        }
        for p in values {
            let source = match p.kind {
                ClassificationPrincipalKind::User => "users",
                ClassificationPrincipalKind::Group => "groups",
            };
            if !self.exists(
                &format!("SELECT 1 FROM {source} WHERE id=?"),
                &[p.id.as_str().into()],
            )? {
                return Err(denied(IsolationErrorCode::PrincipalNotFound));
            }
        }
        self.run(
            &format!("DELETE FROM {table} WHERE classification_id=?"),
            &[classification.into()],
        )?;
        for p in values {
            self.run(
                &format!("INSERT OR IGNORE INTO {table} VALUES (?,?,?)"),
                &[
                    classification.into(),
                    principal_kind(p.kind).into(),
                    p.id.as_str().into(),
                ],
            )?;
        }
        Ok(())
    }

    pub fn can_act_as(&mut self, agent: &Row, actor: &Actor) -> Result<bool> {
        if actor.privileged() {
            return Ok(true);
        }
        let Some(user) = &actor.user_id else {
            return Ok(false);
        };
        Ok(match text(agent, "kind") {
            Some("personal") => text(agent, "owner_user_id") == Some(user.as_str()),
            Some("team") => self.exists(
                "SELECT 1 FROM group_members WHERE group_id=? AND user_id=?",
                &[cell(agent, "owner_group_id"), user.as_str().into()],
            )?,
            Some("legacy" | "organization") => true,
            _ => false,
        })
    }

    fn readable_target(
        &mut self,
        target: &ClassificationTarget,
        scope: &ReadScope,
    ) -> Result<bool> {
        for (table, key) in target_relations(target.kind) {
            let visibility = self.has_column(table, "visibility")?;
            let columns = ScopeColumns {
                visibility: Some(visibility.then_some("visibility")),
                ..self.scope_columns(table)?
            };
            let clause = read_scope_sql("r", scope, &columns)?;
            let mut args: Vec<Value> =
                vec![target.agent_id.as_str().into(), target.id.as_str().into()];
            args.extend(clause.params);
            if self.exists(
                &format!(
                    "SELECT 1 FROM {table} r WHERE r.agent_id=? AND r.{key}=? {} LIMIT 1",
                    clause.sql
                ),
                &args,
            )? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn authorize(
        &mut self,
        target: &ClassificationTarget,
        classification: &str,
        actor: &Actor,
        caller: Option<&Caller<'_>>,
        remove: bool,
        preview_only: bool,
    ) -> Result<()> {
        let def = self.definition(classification, actor)?;
        if actor
            .bound_agent_id
            .as_deref()
            .is_some_and(|bound| bound != target.agent_id)
        {
            return Err(forbidden(actor, IsolationErrorCode::AgentBindingConflict));
        }
        let agent = self
            .one(
                "SELECT * FROM agents WHERE id=?",
                &[target.agent_id.as_str().into()],
            )?
            .ok_or_else(|| denied(IsolationErrorCode::NotFound))?;
        if (!remove && present(&agent, "archived_at"))
            || (target.kind == ClassificationTargetKind::Agent && target.id != target.agent_id)
            || !self.can_act_as(&agent, actor)?
        {
            return Err(denied(IsolationErrorCode::NotFound));
        }
        let relations = target_relations(target.kind);
        if target.kind != ClassificationTargetKind::Agent {
            let mut found = false;
            for (table, key) in relations {
                if self.exists(
                    &format!("SELECT 1 FROM {table} WHERE agent_id=? AND {key}=? LIMIT 1"),
                    &[target.agent_id.as_str().into(), target.id.as_str().into()],
                )? {
                    found = true;
                    break;
                }
            }
            if !found {
                return Err(denied(IsolationErrorCode::NotFound));
            }
        }
        if let Some(projects) = &actor.allowed_projects {
            if target.kind == ClassificationTargetKind::Agent {
                return Err(forbidden(actor, IsolationErrorCode::ProjectNotPermitted));
            }
            for (table, key) in relations {
                let outside = if projects.is_empty() {
                    "1".to_owned()
                } else {
                    format!("project NOT IN ({})", vec!["?"; projects.len()].join(","))
                };
                let mut args: Vec<Value> =
                    vec![target.agent_id.as_str().into(), target.id.as_str().into()];
                args.extend(projects.iter().map(|p| Value::from(p.as_str())));
                if !self.has_column(table, "project")?
                    || self.exists(
                        &format!("SELECT 1 FROM {table} WHERE agent_id=? AND {key}=? AND (project IS NULL OR {outside}) LIMIT 1"),
                        &args,
                    )?
                {
                    return Err(forbidden(actor, IsolationErrorCode::ProjectNotPermitted));
                }
            }
        }
        if !actor.privileged() && target.kind != ClassificationTargetKind::Agent {
            let reach = RequestedReach::Own {
                agent_id: target.agent_id.clone(),
            };
            let scope = match caller {
                Some(caller) => caller.scope(self.tx, reach)?,
                None => stored_user_scope_in_tx(
                    self.tx,
                    actor.user_id.as_deref().unwrap_or_default(),
                    reach,
                    actor.allowed_projects.clone(),
                )?,
            };
            if !self.readable_target(target, &scope)? {
                return Err(denied(IsolationErrorCode::NotFound));
            }
        }
        if preview_only {
            return Ok(());
        }
        if !remove && present(&def, "archived_at") {
            return Err(denied(IsolationErrorCode::ArchivedClassification));
        }
        if remove {
            if target.kind == ClassificationTargetKind::Agent
                && actor.user_id.is_some()
                && text(&def, "owner_user_id") == actor.user_id.as_deref()
                && text(&agent, "kind") == Some("personal")
                && text(&agent, "owner_user_id") == actor.user_id.as_deref()
            {
                return Ok(());
            }
            return compliance(actor);
        }
        if actor.privileged() {
            return Ok(());
        }
        let user = actor.user_id.clone().unwrap_or_default();
        let personal_owner = text(&agent, "kind") == Some("personal")
            && text(&agent, "owner_user_id") == Some(user.as_str());
        let team_owner = text(&agent, "kind") == Some("team")
            && self.exists(
                "SELECT 1 FROM group_members WHERE group_id=? AND user_id=? AND role='owner'",
                &[cell(&agent, "owner_group_id"), user.as_str().into()],
            )?;
        let mut author = !relations.is_empty();
        for (table, key) in relations {
            let column = if *table == "session_transcripts" {
                "speaker_user_id"
            } else {
                "author_user_id"
            };
            if self.exists(
                &format!("SELECT 1 FROM {table} WHERE agent_id=? AND {key}=? AND {column} IS NOT ? LIMIT 1"),
                &[target.agent_id.as_str().into(), target.id.as_str().into(), user.as_str().into()],
            )? {
                author = false;
                break;
            }
        }
        if !personal_owner && !team_owner && !author {
            return Err(denied(IsolationErrorCode::NotFound));
        }
        if self.exists(
            "SELECT 1 FROM classification_appliers WHERE classification_id=? LIMIT 1",
            &[classification.into()],
        )? && !self.matches(APPLIERS, classification, actor)?
        {
            return Err(denied(IsolationErrorCode::Permission));
        }
        Ok(())
    }

    fn visible_count(&mut self, rows: &[ContentRow], scope: &ReadScope) -> Result<u64> {
        let mut count = 0;
        let mut tables: Vec<&str> = Vec::new();
        for row in rows {
            if !tables.contains(&row.table.as_str()) {
                tables.push(&row.table);
            }
        }
        for table in tables {
            let Some(info) = self.table(table)? else {
                continue;
            };
            if !info.columns.contains("agent_id")
                || (scope.projects().is_some() && !info.columns.contains("project"))
            {
                continue;
            }
            let columns = ScopeColumns {
                visibility: Some(info.columns.contains("visibility").then_some("visibility")),
                checkpoint: table == "session_checkpoints",
                ..self.scope_columns(table)?
            };
            let clause = read_scope_sql("r", scope, &columns)?;
            let ids: Vec<i64> = rows
                .iter()
                .filter(|r| r.table == table)
                .map(|r| r.rowid)
                .collect();
            for chunk in ids.chunks(500) {
                let mut args: Vec<Value> = chunk.iter().map(|id| Value::Integer(*id)).collect();
                args.extend(clause.params.iter().cloned());
                let row = self.one(
                    &format!(
                        "SELECT count(*) n FROM {table} r WHERE rowid IN ({}) {}",
                        vec!["?"; chunk.len()].join(","),
                        clause.sql
                    ),
                    &args,
                )?;
                count += row
                    .and_then(|r| r.get("n").and_then(Value::as_i64))
                    .and_then(|n| u64::try_from(n).ok())
                    .unwrap_or_default();
            }
        }
        Ok(count)
    }

    pub fn preview(
        &mut self,
        target: &ClassificationTarget,
        scope: &ReadScope,
    ) -> Result<ClassificationPreview> {
        let mut cursor = Cursor::START;
        let mut evidence = 0;
        let mut derived = 0;
        loop {
            let (page, next, done) = self.batch(Some(&target.agent_id), &cursor, 2000)?;
            let context = self.context_for(page.clone())?;
            let mut selected = Vec::new();
            for row in page {
                if self.covers(target, &row, &context)? {
                    selected.push(row);
                }
            }
            let evidence_rows: Vec<ContentRow> = selected
                .iter()
                .filter(|r| {
                    r.kind
                        .is_some_and(|k| super::graph::EVIDENCE_KINDS.contains(&k))
                })
                .cloned()
                .collect();
            evidence += self.visible_count(&evidence_rows, scope)?;
            let mut related = super::graph::Ordered::default();
            for item in &selected {
                if item.kind.is_none() {
                    continue;
                }
                for link in self.rows(
                    "SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=? AND evidence_kind=? AND evidence_id=?",
                    &[cell(&item.row, "agent_id"), item.kind.into(), item.key.as_str().into()],
                )? {
                    for row in self.referenced_rows(&cell(&link, "derived_kind"), &cell(&link, "derived_id"), &cell(&item.row, "agent_id"))? {
                        related.set(row);
                    }
                }
            }
            derived += self.visible_count(related.rows(), scope)?;
            if done {
                break;
            }
            cursor = next;
        }
        Ok(ClassificationPreview { evidence, derived })
    }

    pub fn items(
        &mut self,
        classification: &str,
        actor: &Actor,
        cursor: Option<&str>,
        scope: &ReadScope,
    ) -> Result<ClassificationItemsPage> {
        self.definition(classification, actor)?;
        let audience = self.matches(AUDIENCE, classification, actor)?;
        let predicate = read_scope_sql("m", scope, &ScopeColumns::default())?;
        let mut args: Vec<Value> = vec![classification.into()];
        let mut filter = String::new();
        if audience || actor.bound_agent_id.is_some() || scope.projects().is_some() {
            let item_scope = if audience {
                scope.clone()
            } else {
                scope.with_all_compartments()
            };
            let mut checks = Vec::new();
            for (kind, table, key) in [
                ("memory", "memories", "id"),
                ("session", "session_transcripts", "session_key"),
                ("source", "memory_artifacts", "source_id"),
                ("source", "session_transcripts", "source_id"),
                ("agent", "memories", "agent_id"),
            ] {
                let columns = ScopeColumns {
                    visibility: Some((table == "memories").then_some("visibility")),
                    ..self.scope_columns(table)?
                };
                let clause = read_scope_sql("r", &item_scope, &columns)?;
                checks.push(format!(
                    "(a.target_kind='{kind}' AND EXISTS(SELECT 1 FROM {table} r WHERE r.{key}=a.target_id AND r.agent_id=a.agent_id {}))",
                    clause.sql
                ));
                args.extend(clause.params);
            }
            filter = format!(" AND ({})", checks.join(" OR "));
        }
        let position: [String; 3] = match cursor {
            Some(cursor) => serde_json::from_str(cursor)
                .map_err(|_| denied(IsolationErrorCode::InvalidCursor))?,
            None => Default::default(),
        };
        args.extend(position.iter().map(|v| Value::from(v.as_str())));
        args.push(ITEMS_PAGE.into());
        let rows = self.rows(
            &format!("SELECT target_kind,target_id,agent_id FROM classification_assignments a WHERE classification_id=? {filter} AND (target_kind,agent_id,target_id)>(?,?,?) ORDER BY target_kind,agent_id,target_id LIMIT ?"),
            &args,
        )?;
        let mut items = Vec::new();
        for row in &rows {
            let (Some(kind), Some(id), Some(agent)) = (
                text(row, "target_kind").and_then(super::graph::parse_target_kind),
                text(row, "target_id"),
                text(row, "agent_id"),
            ) else {
                continue;
            };
            let memory = if audience && kind == ClassificationTargetKind::Memory {
                let mut params: Vec<Value> = vec![id.into(), agent.into()];
                params.extend(predicate.params.iter().cloned());
                self.one(
                    &format!(
                        "SELECT id,content FROM memories m WHERE id=? AND agent_id=? {}",
                        predicate.sql
                    ),
                    &params,
                )?
                .and_then(|m| {
                    Some(ClassificationItemMemory {
                        id: text(&m, "id")?.to_owned(),
                        content: text(&m, "content")?.to_owned(),
                    })
                })
            } else {
                None
            };
            items.push(ClassificationItem {
                target_kind: kind,
                target_id: id.to_owned(),
                agent_id: agent.to_owned(),
                memory,
            });
        }
        let next_cursor = match rows.last() {
            Some(last) if i64::try_from(rows.len()).unwrap_or_default() == ITEMS_PAGE => {
                Some(json(&[
                    text(last, "target_kind").unwrap_or_default(),
                    text(last, "agent_id").unwrap_or_default(),
                    text(last, "target_id").unwrap_or_default(),
                ])?)
            }
            _ => None,
        };
        Ok(ClassificationItemsPage { items, next_cursor })
    }

    pub fn readable(&mut self, authority: &Authority) -> Result<Compartments> {
        readable_compartments_in_tx(self.tx, authority)
    }
}

pub(super) fn compliance(actor: &Actor) -> Result<()> {
    if actor.privileged() {
        Ok(())
    } else {
        Err(denied(IsolationErrorCode::Permission))
    }
}
