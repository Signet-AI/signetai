use std::collections::{BTreeMap, BTreeSet};

use super::store::{ContentRow, DERIVED, Row, Store, cell, display, invalid, present, text};
use crate::isolation_contract::{ClassificationTarget, ClassificationTargetKind};
use crate::read_scope::ScopeColumns;
use crate::{Result, Value};

pub(super) const EVIDENCE_KINDS: [&str; 4] = ["memory", "transcript", "artifact", "summary"];

pub(super) fn target_kind(kind: ClassificationTargetKind) -> &'static str {
    match kind {
        ClassificationTargetKind::Memory => "memory",
        ClassificationTargetKind::Session => "session",
        ClassificationTargetKind::Source => "source",
        ClassificationTargetKind::Agent => "agent",
    }
}

pub(super) fn parse_target_kind(kind: &str) -> Option<ClassificationTargetKind> {
    match kind {
        "memory" => Some(ClassificationTargetKind::Memory),
        "session" => Some(ClassificationTargetKind::Session),
        "source" => Some(ClassificationTargetKind::Source),
        "agent" => Some(ClassificationTargetKind::Agent),
        _ => None,
    }
}

fn either(row: &Row, first: &str, second: &str) -> Option<String> {
    match row.get(first) {
        Some(value) if *value != Value::Null => Some(display(value)),
        _ => row.get(second).filter(|v| **v != Value::Null).map(display),
    }
}

fn session_keys(id: &str) -> [String; 2] {
    [id.to_owned(), format!("session:{id}")]
}

#[derive(Default)]
pub(super) struct Ordered {
    rows: Vec<ContentRow>,
    index: BTreeMap<String, usize>,
}

impl Ordered {
    pub fn from(rows: impl IntoIterator<Item = ContentRow>) -> Self {
        let mut ordered = Self::default();
        for row in rows {
            ordered.set(row);
        }
        ordered
    }

    pub fn set(&mut self, row: ContentRow) {
        let id = row.id();
        match self.index.get(&id) {
            Some(i) => self.rows[*i] = row,
            None => {
                self.index.insert(id, self.rows.len());
                self.rows.push(row);
            }
        }
    }

    pub fn insert_missing(&mut self, row: ContentRow) -> bool {
        if self.index.contains_key(&row.id()) {
            return false;
        }
        self.set(row);
        true
    }

    pub fn get(&self, id: &str) -> Option<&ContentRow> {
        self.index.get(id).map(|i| &self.rows[*i])
    }

    pub fn len(&self) -> usize {
        self.rows.len()
    }

    pub fn rows(&self) -> &[ContentRow] {
        &self.rows
    }

    pub fn into_rows(self) -> Vec<ContentRow> {
        self.rows
    }
}

pub(super) fn child_parent_refs(item: &ContentRow) -> Vec<(&'static str, &'static str, Value)> {
    let r = &item.row;
    match item.table.as_str() {
        "memory_entity_mentions" => vec![
            ("memories", "id", cell(r, "memory_id")),
            ("entities", "id", cell(r, "entity_id")),
        ],
        "memory_history" | "memories_cold" => vec![("memories", "id", cell(r, "memory_id"))],
        "relations" => vec![
            ("entities", "id", cell(r, "source_entity_id")),
            ("entities", "id", cell(r, "target_entity_id")),
        ],
        "derived_memory_sources" => {
            let mut refs = vec![("memories", "id", cell(r, "derived_memory_id"))];
            let source = match text(r, "source_kind") {
                Some("ontology_claim") => Some(("entity_attributes", "id")),
                Some("memory") => Some(("memories", "id")),
                Some("transcript") => Some(("session_transcripts", "session_key")),
                Some("artifact") => Some(("memory_artifacts", "source_path")),
                Some("summary") => Some(("session_summaries", "id")),
                _ => None,
            };
            if let Some((table, key)) = source {
                refs.push((table, key, cell(r, "source_id")));
            }
            refs
        }
        _ => Vec::new(),
    }
}

impl Store<'_, '_> {
    pub fn checkpoint_owners(&mut self, key: &Value) -> Result<Vec<String>> {
        self.strings(
            "SELECT agent_id FROM session_transcripts WHERE session_key=? UNION SELECT agent_id FROM session_claims WHERE session_key=?",
            &[key.clone(), key.clone()],
            "agent_id",
        )
    }

    pub fn context_for(&mut self, initial: Vec<ContentRow>) -> Result<Vec<ContentRow>> {
        let mut result = Ordered::from(initial);
        let mut i = 0;
        while i < result.len() {
            let item = result.rows()[i].clone();
            i += 1;
            let agent = item
                .row
                .get("agent_id")
                .filter(|v| **v != Value::Null)
                .cloned();
            let memory = if item.table == "memory_hints" {
                cell(&item.row, "memory_id")
            } else if item.text("source_type") == Some("memory") {
                cell(&item.row, "source_id")
            } else {
                Value::Null
            };
            let mut lookups = child_parent_refs(&item);
            lookups.push(("memories", "id", memory));
            lookups.push((
                "memory_artifacts",
                "source_path",
                cell(&item.row, "source_id"),
            ));
            lookups.push((
                "session_transcripts",
                "session_key",
                cell(&item.row, "source_id"),
            ));
            for (table, key, value) in lookups {
                if !matches!(value, Value::Text(_)) {
                    continue;
                }
                let parents = match &agent {
                    None => self.content_rows(table, &format!("{key}=?"), &[value], None)?,
                    Some(agent) => self.content_rows(
                        table,
                        &format!("{key}=? AND agent_id=?"),
                        &[value, agent.clone()],
                        None,
                    )?,
                };
                for parent in parents {
                    result.set(parent);
                }
            }
        }
        Ok(result.into_rows())
    }

    pub fn covers(
        &mut self,
        target: &ClassificationTarget,
        item: &ContentRow,
        rows: &[ContentRow],
    ) -> Result<bool> {
        let r = &item.row;
        let keys = session_keys(&target.id);
        if item.table == "session_checkpoints" && !present(r, "agent_id") {
            if !self
                .checkpoint_owners(&cell(r, "session_key"))?
                .contains(&target.agent_id)
            {
                return Ok(false);
            }
            let session = display(&cell(r, "session_key"));
            return Ok(match target.kind {
                ClassificationTargetKind::Agent => true,
                ClassificationTargetKind::Session => keys.contains(&session),
                ClassificationTargetKind::Source => self.exists(
                    "SELECT 1 FROM session_transcripts WHERE agent_id=? AND session_key=? AND source_id=?",
                    &[
                        target.agent_id.as_str().into(),
                        cell(r, "session_key"),
                        target.id.as_str().into(),
                    ],
                )?,
                ClassificationTargetKind::Memory => false,
            });
        }
        let embedding = item.table == "embeddings" || item.table == "embeddings_staging";
        let source_id = text(r, "source_id");
        let owner = match item.agent() {
            Some(agent) => Some(agent),
            None if embedding
                && !present(r, "agent_id")
                && item.text("source_type") == Some("memory") =>
            {
                rows.iter()
                    .find(|p| p.table == "memories" && Some(p.key.as_str()) == source_id)
                    .and_then(ContentRow::agent)
            }
            None => None,
        };
        if owner != Some(target.agent_id.as_str()) {
            return Ok(false);
        }
        Ok(match target.kind {
            ClassificationTargetKind::Agent => true,
            ClassificationTargetKind::Memory => {
                (item.table == "memories" && item.key == target.id)
                    || (item.table == "memories_cold" && text(r, "memory_id") == Some(&target.id))
            }
            ClassificationTargetKind::Session => {
                either(r, "session_key", "session_id").is_some_and(|k| keys.contains(&k))
                    || (["memories", "memories_cold"].contains(&item.table.as_str())
                        && (r
                            .get("source_id")
                            .filter(|v| **v != Value::Null)
                            .is_some_and(|v| keys.contains(&display(v)))
                            || rows.iter().any(|p| {
                                p.agent() == Some(target.agent_id.as_str())
                                    && Some(p.key.as_str()) == source_id
                                    && p.kind.is_some_and(|k| {
                                        ["transcript", "artifact", "summary"].contains(&k)
                                    })
                                    && either(&p.row, "session_key", "session_id")
                                        .is_some_and(|k| keys.contains(&k))
                            })))
            }
            ClassificationTargetKind::Source => {
                source_id == Some(target.id.as_str())
                    || (embedding
                        && source_id.is_some_and(|s| s.starts_with(&format!("{}:", target.id))))
                    || (item.table == "memories"
                        && rows.iter().any(|p| {
                            p.agent() == Some(target.agent_id.as_str())
                                && Some(p.key.as_str()) == source_id
                                && p.text("source_id") == Some(target.id.as_str())
                        }))
            }
        })
    }

    pub fn pass_labels(&mut self, item: &ContentRow) -> Result<Vec<String>> {
        let mut pass = if item.table == "dreaming_passes" {
            Some(item.key.clone())
        } else {
            let value = if present(&item.row, "pass_id") {
                cell(&item.row, "pass_id")
            } else {
                cell(&item.row, "dreaming_pass_id")
            };
            value.as_str().map(str::to_owned)
        };
        let proposal = item.text("proposal_id").filter(|s| !s.is_empty());
        if pass.as_deref().is_none_or(str::is_empty)
            && let Some(proposal) = proposal
            && self.has_column("ontology_proposals", "dreaming_pass_id")?
        {
            pass = self
                .one(
                    "SELECT dreaming_pass_id FROM ontology_proposals WHERE id=? AND agent_id=?",
                    &[proposal.into(), cell(&item.row, "agent_id")],
                )?
                .and_then(|row| text(&row, "dreaming_pass_id").map(str::to_owned));
        }
        let Some(pass) = pass.filter(|s| !s.is_empty()) else {
            return Ok(Vec::new());
        };
        let agent = cell(&item.row, "agent_id");
        self.strings(
            "SELECT cm.classification_id FROM dreaming_passes p JOIN compartment_members cm ON cm.compartment_id=p.compartment_id WHERE p.id=? AND (p.agent_id=? OR instr(','||COALESCE(NULLIF(p.scope_key,''),p.agent_id)||',',','||?||',')>0)",
            &[pass.into(), agent.clone(), agent],
            "classification_id",
        )
    }

    pub fn effective(
        &mut self,
        item: &ContentRow,
        rows: &[ContentRow],
    ) -> Result<BTreeSet<String>> {
        let r = &item.row;
        let agents: Vec<String> = match item.agent() {
            Some(agent) => vec![agent.to_owned()],
            None if item.table == "session_checkpoints" => {
                self.checkpoint_owners(&cell(r, "session_key"))?
            }
            None => rows
                .iter()
                .filter(|p| p.table == "memories" && Some(p.key.as_str()) == text(r, "source_id"))
                .filter_map(|p| p.agent().map(str::to_owned))
                .collect(),
        };
        let mut keys: Vec<Value> = vec![
            item.key.as_str().into(),
            cell(r, "memory_id"),
            cell(r, "session_key"),
            cell(r, "session_id"),
            cell(r, "source_id"),
        ];
        if let Some(source) = text(r, "source_id") {
            for p in rows {
                if p.row.get("agent_id") == r.get("agent_id") && p.key == source {
                    keys.extend([
                        cell(&p.row, "source_id"),
                        cell(&p.row, "session_key"),
                        cell(&p.row, "session_id"),
                    ]);
                }
            }
        }
        if item.table == "session_checkpoints" {
            let agent = cell(r, "agent_id");
            for source in self.rows(
                "SELECT source_id FROM session_transcripts WHERE session_key=? AND (agent_id=? OR ? IS NULL)",
                &[cell(r, "session_key"), agent.clone(), agent],
            )? {
                keys.push(cell(&source, "source_id"));
            }
        }
        let mut seen = BTreeSet::new();
        let mut strings: Vec<Value> = Vec::new();
        for key in keys {
            let Value::Text(k) = key else { continue };
            if !seen.insert(k.clone()) {
                continue;
            }
            let other = match k.strip_prefix("session:") {
                Some(rest) => rest.to_owned(),
                None => format!("session:{k}"),
            };
            strings.push(k.into());
            strings.push(other.into());
        }
        let mut labels: BTreeSet<String> = self.pass_labels(item)?.into_iter().collect();
        let list = if strings.is_empty() {
            "NULL".to_owned()
        } else {
            vec!["?"; strings.len()].join(",")
        };
        for agent in agents {
            let mut args: Vec<Value> = vec![agent.as_str().into()];
            args.extend(strings.iter().cloned());
            args.push(cell(r, "source_id"));
            let assignments = self.rows(
                &format!("SELECT * FROM classification_assignments WHERE agent_id=? AND (target_kind='agent' OR target_id IN ({list}) OR (target_kind='source' AND substr(?,1,length(target_id)+1)=target_id||':'))"),
                &args,
            )?;
            for a in assignments {
                let (Some(label), Some(kind), Some(id)) = (
                    text(&a, "classification_id"),
                    text(&a, "target_kind").and_then(parse_target_kind),
                    text(&a, "target_id"),
                ) else {
                    continue;
                };
                let target = ClassificationTarget {
                    kind,
                    id: id.to_owned(),
                    agent_id: agent.clone(),
                };
                if self.covers(&target, item, rows)? {
                    labels.insert(label.to_owned());
                }
            }
        }
        Ok(labels)
    }

    pub fn referenced_rows(
        &mut self,
        kind: &Value,
        key: &Value,
        agent: &Value,
    ) -> Result<Vec<ContentRow>> {
        let (Some(kind), Some(key), Some(agent)) = (kind.as_str(), key.as_str(), agent.as_str())
        else {
            return Ok(Vec::new());
        };
        let tables: Vec<&str> = if kind == "telemetry" {
            vec!["memory_search_telemetry", "session_recall_events"]
        } else {
            DERIVED
                .iter()
                .find(|(k, _)| *k == kind)
                .map(|(_, t)| *t)
                .or(match kind {
                    "transcript" => Some("session_transcripts"),
                    "artifact" => Some("memory_artifacts"),
                    "summary" => Some("session_summaries"),
                    _ => None,
                })
                .into_iter()
                .collect()
        };
        let mut rows = Vec::new();
        for table in tables {
            let Some(info) = self.table(table)? else {
                continue;
            };
            rows.extend(self.content_rows(
                table,
                &format!("{}=? AND agent_id=?", info.key),
                &[key.into(), agent.into()],
                None,
            )?);
        }
        Ok(rows)
    }

    pub fn batch(
        &mut self,
        agent: Option<&str>,
        cursor: &Cursor,
        limit: usize,
    ) -> Result<(Vec<ContentRow>, Cursor, bool)> {
        let tables = self.content_tables().to_vec();
        let mut rows: Vec<ContentRow> = Vec::new();
        let mut table = usize::try_from(cursor.table).map_err(|e| invalid(&e.to_string()))?;
        let mut rowid = cursor.rowid;
        while table < tables.len() && rows.len() < limit {
            let name = tables[table].as_str();
            let Some(info) = self.table(name)? else {
                table += 1;
                rowid = 0;
                continue;
            };
            let (scope, args): (&str, Vec<Value>) = match agent {
                None => ("1", Vec::new()),
                Some(agent) if name == "session_checkpoints" => (
                    "(agent_id=? OR (agent_id IS NULL AND session_key IN (SELECT session_key FROM session_transcripts WHERE agent_id=? UNION SELECT session_key FROM session_claims WHERE agent_id=?)))",
                    vec![agent.into(), agent.into(), agent.into()],
                ),
                Some(agent) if name == "cross_agent_messages" => {
                    ("from_agent_id=?", vec![agent.into()])
                }
                Some(agent) if info.columns.contains("agent_id") => {
                    ("agent_id=?", vec![agent.into()])
                }
                Some(_) => ("0", Vec::new()),
            };
            let mut params: Vec<Value> = vec![rowid.into()];
            params.extend(args);
            let page = self.content_rows(
                name,
                &format!("rowid>? AND {scope}"),
                &params,
                Some(limit - rows.len()),
            )?;
            let empty = page.is_empty();
            if let Some(last) = page.last() {
                rowid = last.rowid;
            }
            rows.extend(page);
            if empty || rows.len() < limit {
                table += 1;
                rowid = 0;
            }
        }
        let done = table >= tables.len();
        Ok((
            rows,
            Cursor {
                table: u32::try_from(table).map_err(|e| invalid(&e.to_string()))?,
                rowid,
                updated: cursor.updated,
            },
            done,
        ))
    }

    pub fn scope_columns(&mut self, table: &str) -> Result<ScopeColumns<'static>> {
        let has = |columns: &Option<BTreeSet<String>>, c: &str| {
            columns.as_ref().is_some_and(|s| s.contains(c))
        };
        let columns = self.table(table)?.map(|info| info.columns);
        Ok(ScopeColumns {
            memory: Some(if table == "memories" {
                Some("id")
            } else if has(&columns, "memory_id") {
                Some("memory_id")
            } else if table.starts_with("embeddings") {
                Some("source_id")
            } else {
                None
            }),
            session: Some(if has(&columns, "session_key") {
                Some("session_key")
            } else if has(&columns, "session_id") {
                Some("session_id")
            } else if table == "memories" {
                Some("source_id")
            } else {
                None
            }),
            source: Some(has(&columns, "source_id").then_some("source_id")),
            visibility: Some(has(&columns, "visibility").then_some("visibility")),
            ..ScopeColumns::default()
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(super) struct Cursor {
    pub table: u32,
    pub rowid: i64,
    pub updated: u64,
}

impl Cursor {
    pub const START: Self = Self {
        table: 0,
        rowid: 0,
        updated: 0,
    };

    pub fn parse(value: &str, tables: usize) -> Option<Self> {
        let cursor: Self = serde_json::from_str(value).ok()?;
        (usize::try_from(cursor.table).ok()? <= tables && cursor.rowid >= 0).then_some(cursor)
    }
}

pub(super) fn target_relations(
    kind: ClassificationTargetKind,
) -> &'static [(&'static str, &'static str)] {
    match kind {
        ClassificationTargetKind::Memory => &[("memories", "id")],
        ClassificationTargetKind::Session => &[("session_transcripts", "session_key")],
        ClassificationTargetKind::Source => &[
            ("memory_artifacts", "source_id"),
            ("session_transcripts", "source_id"),
        ],
        ClassificationTargetKind::Agent => &[],
    }
}

pub(super) fn target_memories_sql(target: &ClassificationTarget) -> (&'static str, Vec<Value>) {
    let agent: Value = target.agent_id.as_str().into();
    let id: Value = target.id.as_str().into();
    match target.kind {
        ClassificationTargetKind::Agent => ("m.agent_id=?", vec![agent]),
        ClassificationTargetKind::Memory => ("m.agent_id=? AND m.id=?", vec![agent, id]),
        ClassificationTargetKind::Session => (
            "m.agent_id=? AND m.source_id IN (?,'session:'||?,CASE WHEN substr(?,1,8)='session:' THEN substr(?,9) END)",
            vec![agent, id.clone(), id.clone(), id.clone(), id],
        ),
        ClassificationTargetKind::Source => (
            "m.agent_id=? AND (m.source_id=? OR (m.source_id>=?||':' AND m.source_id<?||';'))",
            vec![agent, id.clone(), id.clone(), id],
        ),
    }
}
