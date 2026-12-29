use std::collections::{BTreeMap, BTreeSet};

use super::graph::{EVIDENCE_KINDS, Ordered, child_parent_refs};
use super::store::{ContentRow, Row, Store, cell, invalid, text};
use crate::{Error, Result, Value};

pub(super) const TURN_FULL: &str = "classification_fanout_budget_exceeded";

const COPY_KINDS: [&str; 7] = [
    "contradiction",
    "head_revision",
    "proposal",
    "telemetry",
    "community",
    "temporal_edge",
    "attention",
];

pub(super) fn turn_full() -> Error {
    invalid(TURN_FULL)
}

pub(super) fn is_turn_full(error: &Error) -> bool {
    matches!(error, Error::Invalid(message) if message == TURN_FULL)
}

fn copy_kind(kind: Option<&str>) -> bool {
    kind.is_some_and(|k| COPY_KINDS.contains(&k))
}

fn identity(agent: &Value, key: &str) -> String {
    format!("{agent:?}\u{0}{key}")
}

#[derive(Default)]
struct Changed {
    order: Vec<String>,
    members: BTreeSet<String>,
}

impl Changed {
    fn insert(&mut self, id: String) {
        if self.members.insert(id.clone()) {
            self.order.push(id);
        }
    }

    fn contains(&self, id: &str) -> bool {
        self.members.contains(id)
    }

    fn len(&self) -> usize {
        self.order.len()
    }
}

struct Closure {
    all: Ordered,
    changed: Changed,
    budget: Option<usize>,
}

impl Closure {
    fn add(&mut self, items: Vec<ContentRow>, change: bool) -> Result<()> {
        for item in items {
            let id = item.id();
            self.all.insert_missing(item);
            if change {
                self.changed.insert(id);
            }
            if let Some(budget) = self.budget
                && (self.changed.len() > budget || self.all.len() > budget * 4)
            {
                return Err(turn_full());
            }
        }
        Ok(())
    }
}

struct Index {
    rows: Vec<ContentRow>,
    references: BTreeMap<String, Vec<usize>>,
    materialized: BTreeMap<String, Vec<usize>>,
    citations: BTreeMap<String, Vec<Row>>,
    labels: BTreeMap<String, BTreeSet<String>>,
    changed: Changed,
}

impl Store<'_, '_> {
    fn citation_rows(
        &mut self,
        sql: &str,
        args: &[Value],
        budget: Option<usize>,
    ) -> Result<Vec<Row>> {
        match budget {
            None => self.rows(sql, args),
            Some(budget) => {
                let mut params = args.to_vec();
                params.push(
                    i64::try_from(budget + 1)
                        .map_err(|e| invalid(&e.to_string()))?
                        .into(),
                );
                let rows = self.rows(&format!("{sql} LIMIT ?"), &params)?;
                if rows.len() > budget {
                    return Err(turn_full());
                }
                Ok(rows)
            }
        }
    }

    fn bounded_rows(
        &mut self,
        table: &str,
        condition: &str,
        args: &[Value],
        budget: Option<usize>,
    ) -> Result<Vec<ContentRow>> {
        self.content_rows(table, condition, args, budget.map(|b| b + 1))
    }

    pub fn recompute(
        &mut self,
        selected: Vec<ContentRow>,
        fanout: bool,
        budget: Option<usize>,
    ) -> Result<usize> {
        let initial = self.context_for(selected.clone())?;
        let mut changed = Changed::default();
        for item in &selected {
            changed.insert(item.id());
        }
        let mut closure = Closure {
            all: Ordered::from(initial),
            changed,
            budget,
        };
        if fanout {
            for item in &selected {
                if !item.kind.is_some_and(|k| EVIDENCE_KINDS.contains(&k)) {
                    continue;
                }
                let links = self.citation_rows(
                    "SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=? AND evidence_kind=? AND evidence_id=?",
                    &[cell(&item.row, "agent_id"), item.kind.into(), item.key.as_str().into()],
                    budget,
                )?;
                for link in links {
                    let rows = self.referenced_rows(
                        &cell(&link, "derived_kind"),
                        &cell(&link, "derived_id"),
                        &cell(&item.row, "agent_id"),
                    )?;
                    closure.add(rows, true)?;
                }
            }
        }
        let mut expanded = BTreeSet::new();
        loop {
            let next: Vec<String> = closure
                .changed
                .order
                .iter()
                .filter(|k| !expanded.contains(*k))
                .cloned()
                .collect();
            if next.is_empty() {
                break;
            }
            for key in next {
                expanded.insert(key.clone());
                let Some(item) = closure.all.get(&key).cloned() else {
                    continue;
                };
                let agent = cell(&item.row, "agent_id");
                let id: Value = item.key.as_str().into();
                if item.table == "entity_attributes"
                    && let Some(memory) = item.text("memory_id")
                {
                    let rows = self.referenced_rows(&"memory".into(), &memory.into(), &agent)?;
                    closure.add(rows, true)?;
                }
                if item.kind.is_some() {
                    let links = self.citation_rows(
                        "SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=? AND evidence_kind IN ('memory','transcript','artifact','summary','attribute') AND evidence_id=? AND derived_kind IN ('contradiction','head_revision','proposal','telemetry','temporal_edge','attention')",
                        &[agent.clone(), id.clone()],
                        budget,
                    )?;
                    for link in links {
                        let rows = self.referenced_rows(
                            &cell(&link, "derived_kind"),
                            &cell(&link, "derived_id"),
                            &agent,
                        )?;
                        closure.add(rows, true)?;
                    }
                }
                if item.table == "memories" {
                    for table in ["memory_entity_mentions", "memory_history", "memories_cold"] {
                        let rows = self.bounded_rows(
                            table,
                            "agent_id=? AND memory_id=?",
                            &[agent.clone(), id.clone()],
                            budget,
                        )?;
                        closure.add(rows, true)?;
                    }
                    let rows = self.bounded_rows(
                        "derived_memory_sources",
                        "agent_id=? AND derived_memory_id=?",
                        &[agent.clone(), id.clone()],
                        budget,
                    )?;
                    closure.add(rows, true)?;
                }
                if item.table == "entities" {
                    let rows = self.bounded_rows(
                        "memory_entity_mentions",
                        "agent_id=? AND entity_id=?",
                        &[agent.clone(), id.clone()],
                        budget,
                    )?;
                    closure.add(rows, true)?;
                    let rows = self.bounded_rows(
                        "relations",
                        "agent_id=? AND (source_entity_id=? OR target_entity_id=?)",
                        &[agent.clone(), id.clone(), id.clone()],
                        budget,
                    )?;
                    closure.add(rows, true)?;
                }
                if let Some(kind) = item
                    .kind
                    .filter(|k| EVIDENCE_KINDS.contains(k) || *k == "attribute")
                {
                    let source_kind = if kind == "attribute" {
                        "ontology_claim"
                    } else {
                        kind
                    };
                    let rows = self.bounded_rows(
                        "derived_memory_sources",
                        "agent_id=? AND source_kind=? AND source_id=?",
                        &[agent.clone(), source_kind.into(), id.clone()],
                        budget,
                    )?;
                    closure.add(rows, true)?;
                }
                if item.kind == Some("memory") {
                    let rows = self.bounded_rows(
                        "memory_hints",
                        "agent_id=? AND memory_id=?",
                        &[agent.clone(), id.clone()],
                        budget,
                    )?;
                    closure.add(rows, true)?;
                    for store in ["embeddings", "embeddings_staging"] {
                        let rows = self.bounded_rows(
                            store,
                            "(agent_id=? OR agent_id IS NULL) AND source_type='memory' AND source_id=?",
                            &[agent.clone(), id.clone()],
                            budget,
                        )?;
                        closure.add(rows, true)?;
                    }
                } else if matches!(item.kind, Some("artifact" | "transcript")) {
                    for store in ["embeddings", "embeddings_staging"] {
                        let rows = self.bounded_rows(
                            store,
                            "agent_id=? AND source_id=?",
                            &[agent.clone(), id.clone()],
                            budget,
                        )?;
                        closure.add(rows, true)?;
                    }
                }
            }
        }
        let snapshot: Vec<ContentRow> = closure.all.rows().to_vec();
        for item in &snapshot {
            if !closure.changed.contains(&item.id()) || item.kind.is_none() {
                continue;
            }
            let links = self.citation_rows(
                "SELECT evidence_kind,evidence_id FROM evidence_citations WHERE derived_kind=? AND derived_id=? AND agent_id=?",
                &[item.kind.into(), item.key.as_str().into(), cell(&item.row, "agent_id")],
                budget,
            )?;
            for link in links {
                let rows = self.referenced_rows(
                    &cell(&link, "evidence_kind"),
                    &cell(&link, "evidence_id"),
                    &cell(&item.row, "agent_id"),
                )?;
                closure.add(rows, false)?;
            }
        }
        let context = self.context_for(closure.all.rows().to_vec())?;
        closure.add(context, false)?;
        let mut rows = closure.all.into_rows();
        let owners: Vec<(usize, Option<String>)> = rows
            .iter()
            .enumerate()
            .filter(|(_, item)| {
                item.table.starts_with("embeddings")
                    && !super::store::present(&item.row, "agent_id")
            })
            .map(|(i, item)| {
                let owners: BTreeSet<&str> = rows
                    .iter()
                    .filter(|p| {
                        p.kind == Some("memory") && Some(p.key.as_str()) == item.text("source_id")
                    })
                    .filter_map(ContentRow::agent)
                    .collect();
                (
                    i,
                    (owners.len() == 1)
                        .then(|| owners.into_iter().next().map(str::to_owned))
                        .flatten(),
                )
            })
            .collect();
        for (i, owner) in owners {
            let owner = owner.ok_or_else(|| invalid("classification_ownership_unresolved"))?;
            rows[i].row.insert("agent_id".into(), owner.into());
        }
        let mut index = Index {
            references: BTreeMap::new(),
            materialized: BTreeMap::new(),
            citations: BTreeMap::new(),
            labels: BTreeMap::new(),
            changed: closure.changed,
            rows,
        };
        for (i, row) in index.rows.iter().enumerate() {
            let agent = cell(&row.row, "agent_id");
            index
                .references
                .entry(identity(&agent, &row.key))
                .or_default()
                .push(i);
            if row.table == "entity_attributes"
                && let Some(memory) = row.text("memory_id")
            {
                index
                    .materialized
                    .entry(identity(&agent, memory))
                    .or_default()
                    .push(i);
            }
        }
        let mut ordered: Vec<usize> = (0..index.rows.len())
            .filter(|i| index.changed.contains(&index.rows[*i].id()))
            .collect();
        ordered.sort_by_key(|i| {
            let t = &index.rows[*i].table;
            t == "memory_hints" || t.starts_with("embeddings")
        });
        for i in &ordered {
            self.compile(&mut index, *i, &BTreeSet::new(), budget)?;
        }
        let mut dependents: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for i in &ordered {
            let item = index.rows[*i].clone();
            if !copy_kind(item.kind) {
                continue;
            }
            for link in self.citations(&mut index, &item, budget)? {
                for p in sources(&index, &item, &link) {
                    dependents
                        .entry(index.rows[p].id())
                        .or_default()
                        .push(item.id());
                }
            }
        }
        let mut queue: Vec<String> = index.changed.order.clone();
        let mut i = 0;
        while i < queue.len() {
            let source = queue[i].clone();
            i += 1;
            let source_labels = index.labels.get(&source).cloned().unwrap_or_default();
            for target in dependents.get(&source).cloned().unwrap_or_default() {
                let Some(child) = index.labels.get_mut(&target) else {
                    continue;
                };
                let before = child.len();
                child.extend(source_labels.iter().cloned());
                if child.len() != before {
                    queue.push(target);
                }
            }
        }
        for i in &ordered {
            let item = index.rows[*i].clone();
            let labels = index.labels.get(&item.id()).cloned().unwrap_or_default();
            let compartment = self.compartment_for(&labels)?;
            self.publish_compartment(&item, compartment)?;
        }
        Ok(ordered.len())
    }

    fn citations(
        &mut self,
        index: &mut Index,
        item: &ContentRow,
        budget: Option<usize>,
    ) -> Result<Vec<Row>> {
        if item.kind.is_none() {
            return Ok(Vec::new());
        }
        let id = item.id();
        if let Some(cached) = index.citations.get(&id) {
            return Ok(cached.clone());
        }
        let rows = self.citation_rows(
            "SELECT evidence_kind,evidence_id FROM evidence_citations WHERE derived_kind=? AND derived_id=? AND agent_id=?",
            &[item.kind.into(), item.key.as_str().into(), cell(&item.row, "agent_id")],
            budget,
        )?;
        index.citations.insert(id, rows.clone());
        Ok(rows)
    }

    fn parent_labels(
        &mut self,
        index: &mut Index,
        p: usize,
        stack: &BTreeSet<String>,
        budget: Option<usize>,
    ) -> Result<BTreeSet<String>> {
        if index.changed.contains(&index.rows[p].id()) {
            self.compile(index, p, stack, budget)
        } else {
            let compartment = cell(&index.rows[p].row, "compartment_id");
            Ok(self.members(&compartment)?.into_iter().collect())
        }
    }

    fn compile(
        &mut self,
        index: &mut Index,
        i: usize,
        stack: &BTreeSet<String>,
        budget: Option<usize>,
    ) -> Result<BTreeSet<String>> {
        let item = index.rows[i].clone();
        let key = item.id();
        if let Some(cached) = index.labels.get(&key) {
            return Ok(cached.clone());
        }
        if stack.contains(&key) {
            return self.effective(&item, &index.rows);
        }
        let mut next = stack.clone();
        next.insert(key.clone());
        let mut result = self.effective(&item, &index.rows)?;
        if item.kind.is_some() {
            for link in self.citations(index, &item, budget)? {
                for p in sources(index, &item, &link) {
                    let parent = &index.rows[p];
                    if copy_kind(item.kind)
                        && copy_kind(parent.kind)
                        && index.changed.contains(&parent.id())
                    {
                        continue;
                    }
                    result.extend(self.parent_labels(index, p, &next, budget)?);
                }
            }
        }
        let agent = cell(&item.row, "agent_id");
        let inherited: Vec<usize> = if item.table == "memories" {
            index
                .materialized
                .get(&identity(&agent, &item.key))
                .cloned()
                .unwrap_or_default()
        } else if item.table == "memory_hints" || item.table.starts_with("embeddings") {
            let reference = if super::store::present(&item.row, "memory_id") {
                cell(&item.row, "memory_id")
            } else {
                cell(&item.row, "source_id")
            };
            match reference {
                Value::Text(reference) => index
                    .references
                    .get(&identity(&agent, &reference))
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|p| {
                        matches!(
                            index.rows[*p].kind,
                            Some("memory" | "artifact" | "transcript")
                        )
                    })
                    .collect(),
                _ => Vec::new(),
            }
        } else {
            Vec::new()
        };
        for p in inherited {
            result.extend(self.parent_labels(index, p, &next, budget)?);
        }
        for (table, column, value) in child_parent_refs(&item) {
            let parents: Vec<usize> = (0..index.rows.len())
                .filter(|p| {
                    let row = &index.rows[*p];
                    row.table == table
                        && row.row.get("agent_id") == item.row.get("agent_id")
                        && row.row.get(column) == Some(&value)
                })
                .collect();
            for p in parents {
                result.extend(self.parent_labels(index, p, &next, budget)?);
            }
        }
        index.labels.insert(key, result.clone());
        Ok(result)
    }

    pub fn publish_compartment(
        &mut self,
        item: &ContentRow,
        compartment: Option<i64>,
    ) -> Result<()> {
        if item.table == "transcript_capture_jobs" {
            return crate::capture_jobs::relabel_job(self.tx, item.rowid, compartment);
        }
        let embedding = item.table == "embeddings" || item.table == "embeddings_staging";
        if embedding {
            self.run(
                &format!(
                    "UPDATE {} SET compartment_id=?,agent_id=? WHERE rowid=?",
                    item.table
                ),
                &[
                    compartment.into(),
                    cell(&item.row, "agent_id"),
                    item.rowid.into(),
                ],
            )?;
            let now = self.now.clone();
            self.tx
                .sync_portable_embedding(&crate::compartments::EmbeddingProjection {
                    store: &item.table,
                    id: &item.key,
                    projection: None,
                    vector: None,
                    skip_stale_dimensions: true,
                    now: &now,
                    principal_user_id: None,
                })?;
        } else {
            self.run(
                &format!("UPDATE {} SET compartment_id=? WHERE rowid=?", item.table),
                &[compartment.into(), item.rowid.into()],
            )?;
        }
        if item.table == "memories"
            && let Some(memory) = text(&item.row, "id")
            && cell(&item.row, "compartment_id") != Value::from(compartment)
        {
            let memory = memory.to_owned();
            self.reconcile_supersede(&memory, "classification")?;
        }
        Ok(())
    }
}

fn sources(index: &Index, item: &ContentRow, link: &Row) -> Vec<usize> {
    let evidence = cell(link, "evidence_id");
    let Value::Text(evidence) = evidence else {
        return Vec::new();
    };
    let kind = text(link, "evidence_kind");
    index
        .references
        .get(&identity(&cell(&item.row, "agent_id"), &evidence))
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|p| index.rows[*p].kind == kind || copy_kind(item.kind))
        .collect()
}
