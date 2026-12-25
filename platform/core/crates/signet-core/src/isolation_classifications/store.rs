use std::collections::{BTreeMap, BTreeSet};

use sha2::{Digest, Sha256};

use crate::executor::Tx;
use crate::isolation_contract::IsolationErrorCode;
use crate::{Error, Params, Result, Value};

pub(super) type Row = BTreeMap<String, Value>;

pub(super) fn denied(code: IsolationErrorCode) -> Error {
    Error::Isolation(code)
}

pub(super) fn invalid(message: &str) -> Error {
    Error::Invalid(message.into())
}

pub(super) fn text<'r>(row: &'r Row, column: &str) -> Option<&'r str> {
    row.get(column).and_then(Value::as_str)
}

pub(super) fn integer(row: &Row, column: &str) -> Option<i64> {
    row.get(column).and_then(Value::as_i64)
}

pub(super) fn present(row: &Row, column: &str) -> bool {
    row.get(column).is_some_and(|v| *v != Value::Null)
}

pub(super) fn cell(row: &Row, column: &str) -> Value {
    row.get(column).cloned().unwrap_or(Value::Null)
}

pub(super) fn display(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Integer(v) => v.to_string(),
        Value::Real(v) => v.to_string(),
        Value::Text(v) => v.clone(),
        Value::Blob(_) => "[blob]".into(),
    }
}

pub(super) fn json<T: serde::Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|e| Error::Invalid(e.to_string()))
}

pub(super) fn timestamp(now: &str) -> Result<String> {
    Ok(chrono::DateTime::parse_from_rfc3339(now)
        .map_err(|e| Error::Invalid(e.to_string()))?
        .with_timezone(&chrono::Utc)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

#[derive(Debug, Clone)]
pub(super) struct TableInfo {
    pub columns: BTreeSet<String>,
    pub key: &'static str,
    pub select: String,
    pub kind: Option<&'static str>,
}

#[derive(Debug, Clone)]
pub(super) struct ContentRow {
    pub table: String,
    pub row: Row,
    pub key: String,
    pub kind: Option<&'static str>,
    pub rowid: i64,
}

impl ContentRow {
    pub fn id(&self) -> String {
        format!("{}:{}", self.table, self.rowid)
    }

    pub fn agent(&self) -> Option<&str> {
        text(&self.row, "agent_id")
    }

    pub fn text(&self, column: &str) -> Option<&str> {
        text(&self.row, column)
    }
}

pub(super) const DERIVED: [(&str, &str); 16] = [
    ("alias", "entity_aliases"),
    ("attribute", "entity_attributes"),
    ("memory", "memories"),
    ("dependency", "entity_dependencies"),
    ("entity", "entities"),
    ("aspect", "entity_aspects"),
    ("assertion", "epistemic_assertions"),
    ("head_entry", "memory_head_entries"),
    ("reflection", "daily_reflections"),
    ("temporal_edge", "temporal_edges"),
    ("attention", "dreaming_attention"),
    ("contradiction", "ontology_contradictions"),
    ("head_revision", "memory_head_revision_entries"),
    ("proposal", "ontology_proposals"),
    ("telemetry", "memory_search_telemetry"),
    ("community", "entity_communities"),
];

const SELECTED: [&str; 26] = [
    "id",
    "entry_id",
    "revision",
    "context_epoch",
    "item_kind",
    "item_id",
    "session_key",
    "session_id",
    "source_path",
    "source_id",
    "source_type",
    "agent_id",
    "author_user_id",
    "speaker_user_id",
    "compartment_id",
    "pass_id",
    "dreaming_pass_id",
    "proposal_id",
    "memory_id",
    "entity_id",
    "derived_memory_id",
    "source_kind",
    "source_entity_id",
    "target_entity_id",
    "project",
    "visibility",
];

pub(super) struct Store<'a, 'c> {
    pub tx: &'a mut Tx<'c>,
    pub now: String,
    seed: String,
    sequence: u64,
    tables: BTreeMap<String, Option<TableInfo>>,
    content_tables: Vec<String>,
}

impl<'a, 'c> Store<'a, 'c> {
    pub fn new(tx: &'a mut Tx<'c>, request_id: &str, now: &str) -> Result<Self> {
        Ok(Self {
            tx,
            now: timestamp(now)?,
            seed: request_id.to_owned(),
            sequence: 0,
            tables: BTreeMap::new(),
            content_tables: crate::migrations::schema_constants().compartment_tables,
        })
    }

    pub fn trial<R>(
        &mut self,
        f: impl FnOnce(&mut Store<'_, '_>) -> Result<R>,
    ) -> Result<Result<R>> {
        let (seed, now) = (self.seed.clone(), self.now.clone());
        let mut sequence = self.sequence;
        let outcome = self.tx.trial(|tx| {
            let mut inner = Store {
                tx,
                now,
                seed,
                sequence,
                tables: BTreeMap::new(),
                content_tables: crate::migrations::schema_constants().compartment_tables,
            };
            let result = f(&mut inner);
            sequence = inner.sequence;
            result
        })?;
        self.sequence = sequence;
        Ok(outcome)
    }

    pub fn reader(tx: &'a mut Tx<'c>) -> Self {
        Self {
            tx,
            now: String::new(),
            seed: String::new(),
            sequence: 0,
            tables: BTreeMap::new(),
            content_tables: crate::migrations::schema_constants().compartment_tables,
        }
    }

    pub fn content_tables(&self) -> &[String] {
        &self.content_tables
    }

    pub fn id(&mut self, prefix: &str) -> String {
        self.sequence += 1;
        let digest = Sha256::digest(format!(
            "classification\u{0}{}\u{0}{}",
            self.seed, self.sequence
        ));
        let hex: String = digest.iter().take(16).map(|b| format!("{b:02x}")).collect();
        format!("{prefix}_{hex}")
    }

    pub fn rows(&mut self, sql: &str, args: &[Value]) -> Result<Vec<Row>> {
        let rows = self.tx.query(sql, Params::Positional(args))?;
        Ok(rows
            .rows
            .into_iter()
            .map(|values| rows.columns.iter().cloned().zip(values).collect())
            .collect())
    }

    pub fn one(&mut self, sql: &str, args: &[Value]) -> Result<Option<Row>> {
        Ok(self.rows(sql, args)?.into_iter().next())
    }

    pub fn exists(&mut self, sql: &str, args: &[Value]) -> Result<bool> {
        Ok(self.one(sql, args)?.is_some())
    }

    pub fn run(&mut self, sql: &str, args: &[Value]) -> Result<u64> {
        Ok(self.tx.execute(sql, Params::Positional(args))?.changes)
    }

    pub fn strings(&mut self, sql: &str, args: &[Value], column: &str) -> Result<Vec<String>> {
        Ok(self
            .rows(sql, args)?
            .iter()
            .filter_map(|row| text(row, column).map(str::to_owned))
            .collect())
    }

    pub fn has_table(&mut self, name: &str) -> Result<bool> {
        self.exists(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
            &[name.into()],
        )
    }

    pub fn table(&mut self, name: &str) -> Result<Option<TableInfo>> {
        if let Some(info) = self.tables.get(name) {
            return Ok(info.clone());
        }
        if !self.content_tables.iter().any(|t| t == name) {
            return Err(invalid("invalid_content_table"));
        }
        let columns: BTreeSet<String> = self
            .strings(
                "SELECT name FROM pragma_table_info(?)",
                &[name.into()],
                "name",
            )?
            .into_iter()
            .collect();
        let info = (!columns.is_empty()).then(|| {
            let key = match name {
                "session_transcripts" => "session_key",
                "memory_artifacts" => "source_path",
                "memory_head_revision_entries" => "json_array(revision_id,entry_id)",
                "session_recall_events" => {
                    "json_array(session_key,context_epoch,item_kind,item_id)"
                }
                _ if columns.contains("id") => "id",
                _ if columns.contains("entry_id") => "entry_id",
                _ => "rowid",
            };
            let selected: Vec<&str> = SELECTED
                .iter()
                .copied()
                .filter(|c| columns.contains(*c))
                .collect();
            let kind = match name {
                "session_transcripts" => Some("transcript"),
                "memory_artifacts" => Some("artifact"),
                "session_summaries" => Some("summary"),
                "session_recall_events" => Some("telemetry"),
                _ => DERIVED.iter().find(|(_, t)| *t == name).map(|(k, _)| *k),
            };
            TableInfo {
                select: format!(
                    "rowid AS _classification_rowid,{key} AS _classification_key{}{}",
                    if name == "cross_agent_messages" {
                        ",from_agent_id AS agent_id,from_session_key AS session_key"
                    } else {
                        ""
                    },
                    if selected.is_empty() {
                        String::new()
                    } else {
                        format!(",{}", selected.join(","))
                    }
                ),
                columns,
                key,
                kind,
            }
        });
        self.tables.insert(name.to_owned(), info.clone());
        Ok(info)
    }

    pub fn has_column(&mut self, table: &str, column: &str) -> Result<bool> {
        Ok(self
            .table(table)?
            .is_some_and(|info| info.columns.contains(column)))
    }

    pub fn content_rows(
        &mut self,
        table: &str,
        condition: &str,
        args: &[Value],
        limit: Option<usize>,
    ) -> Result<Vec<ContentRow>> {
        let Some(info) = self.table(table)? else {
            return Ok(Vec::new());
        };
        let condition = if table == "cross_agent_messages" {
            let agent = regex::Regex::new(r"\bagent_id\b").map_err(|e| invalid(&e.to_string()))?;
            let session =
                regex::Regex::new(r"\bsession_key\b").map_err(|e| invalid(&e.to_string()))?;
            session
                .replace_all(
                    &agent.replace_all(condition, "from_agent_id"),
                    "from_session_key",
                )
                .into_owned()
        } else {
            condition.to_owned()
        };
        let mut params = args.to_vec();
        if let Some(limit) = limit {
            params.push(
                i64::try_from(limit)
                    .map_err(|e| invalid(&e.to_string()))?
                    .into(),
            );
        }
        let rows = self.rows(
            &format!(
                "SELECT {} FROM {table} WHERE ({condition}){}{}",
                info.select,
                if table == "entities" {
                    " AND person_user_id IS NULL"
                } else {
                    ""
                },
                if limit.is_some() {
                    " ORDER BY rowid LIMIT ?"
                } else {
                    ""
                }
            ),
            &params,
        )?;
        Ok(rows
            .into_iter()
            .map(|row| ContentRow {
                table: table.to_owned(),
                key: display(&cell(&row, "_classification_key")),
                rowid: integer(&row, "_classification_rowid").unwrap_or_default(),
                kind: info.kind,
                row,
            })
            .collect())
    }

    pub fn compartment_for(&mut self, labels: &BTreeSet<String>) -> Result<Option<i64>> {
        let labels: Vec<String> = labels.iter().cloned().collect();
        let now = self.now.clone();
        self.tx.compartment_for(&labels, &now)
    }

    pub fn members(&mut self, compartment: &Value) -> Result<Vec<String>> {
        match compartment {
            Value::Integer(c) => self.strings(
                "SELECT classification_id FROM compartment_members WHERE compartment_id=?",
                &[(*c).into()],
                "classification_id",
            ),
            _ => Ok(Vec::new()),
        }
    }

    pub fn organization_claimed(&mut self) -> Result<bool> {
        if !self.has_table("organization")? {
            return Ok(false);
        }
        self.exists(
            "SELECT 1 FROM organization WHERE id=1 AND claimed_at IS NOT NULL",
            &[],
        )
    }
}
