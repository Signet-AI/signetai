use std::collections::BTreeSet;

use super::access::{APPLIERS, AUDIENCE, Actor, Caller};
use super::store::{Store, cell, denied, invalid, json, present, text};
use crate::isolation_admission::{CompartmentWriteScope, admit_write_in_tx};
use crate::isolation_authorization::AuthorityKind;
use crate::isolation_contract::{
    ImportBinding, ImportDuplicateMode, ImportFileRef, ImportIdentityResult, ImportJobLabels,
    IsolationErrorCode, IsolationPrincipal, LegacyImportSource, RequestedReach,
};
use crate::read_scope::{ScopeColumns, read_scope_sql};
use crate::{Error, Result, Value};

const MAX_LABELS: usize = 1000;
const MAX_FILES: usize = 25;
const MAX_LEGACY_SOURCES: usize = 1000;

pub(super) struct Author {
    pub user_id: Option<String>,
    pub credential: String,
}

impl Author {
    pub fn of(caller: &Caller<'_>) -> Self {
        Self {
            user_id: caller.actor.user_id.clone(),
            credential: caller.actor.credential.clone(),
        }
    }
}

fn duplicate_mode(mode: ImportDuplicateMode) -> &'static str {
    match mode {
        ImportDuplicateMode::Skip => "skip",
        ImportDuplicateMode::Replace => "replace",
        ImportDuplicateMode::Reimport => "reimport",
    }
}

pub(super) struct ImportCreate<'a> {
    pub job_id: &'a str,
    pub agent_id: &'a str,
    pub schema_id: Option<&'a str>,
    pub duplicate_mode: ImportDuplicateMode,
    pub files: &'a [ImportFileRef],
    pub classification_id: Option<&'a str>,
}

pub(super) struct ImportIdentity<'a> {
    pub agent_id: &'a str,
    pub classification_id: Option<&'a str>,
    pub job_id: Option<&'a str>,
    pub content_hash: &'a str,
    pub new_generation: bool,
    pub legacy_sources: &'a [LegacyImportSource],
}

pub(super) struct ImportBind<'a> {
    pub agent_id: &'a str,
    pub job_id: &'a str,
    pub file_id: &'a str,
    pub generation: i64,
    pub source_id: &'a str,
    pub duplicate_source_id: Option<&'a str>,
}

impl Store<'_, '_> {
    pub fn write_labels(&mut self, scope: &CompartmentWriteScope<'_>) -> Result<BTreeSet<String>> {
        let now = self.now.clone();
        Ok(
            admit_write_in_tx(self.tx, &IsolationPrincipal::Local, scope, &now)?
                .into_iter()
                .collect(),
        )
    }

    pub fn import_source_labels(&mut self, agent: &str, source: &str) -> Result<Vec<String>> {
        self.strings(
            "SELECT DISTINCT classification_id FROM classification_assignments WHERE agent_id=? AND (target_kind='agent' OR (target_kind='source' AND (target_id=? OR substr(?,1,length(target_id)+1)=target_id||':'))) ORDER BY classification_id",
            &[agent.into(), source.into(), source.into()],
            "classification_id",
        )
    }

    pub fn import_labels(
        &mut self,
        caller: &Caller<'_>,
        agent: &str,
        selected: Option<&str>,
    ) -> Result<BTreeSet<String>> {
        let actor = &caller.actor;
        let kind = caller.authority.kind();
        let agent_labels = self.write_labels(&CompartmentWriteScope {
            agent_id: agent,
            ..CompartmentWriteScope::default()
        })?;
        if kind == AuthorityKind::Legacy {
            if actor.bound_agent_id.as_deref() != Some(agent) {
                return Err(denied(IsolationErrorCode::AgentBindingConflict));
            }
            if actor.allowed_projects.is_some() {
                return Err(denied(IsolationErrorCode::ProjectNotPermitted));
            }
            if selected.is_some() || !agent_labels.is_empty() {
                return Err(Error::ClassifiedDestination);
            }
            return Ok(BTreeSet::new());
        }
        if !actor.local {
            let Some(user) = actor.user_id.as_deref() else {
                return Err(denied(IsolationErrorCode::Permission));
            };
            if !self.exists(
                "SELECT 1 FROM users WHERE id=? AND status='active'",
                &[user.into()],
            )? {
                return Err(denied(IsolationErrorCode::Permission));
            }
            if actor
                .bound_agent_id
                .as_deref()
                .is_some_and(|bound| bound != agent)
            {
                return Err(denied(IsolationErrorCode::AgentBindingConflict));
            }
            if actor.allowed_projects.is_some() {
                return Err(denied(IsolationErrorCode::ProjectNotPermitted));
            }
            let row = self.one(
                "SELECT * FROM agents WHERE id=? AND archived_at IS NULL",
                &[agent.into()],
            )?;
            let plain = Actor {
                compliance: false,
                ..actor.clone()
            };
            let allowed = match &row {
                Some(row) => self.can_act_as(row, &plain)?,
                None => false,
            };
            if !allowed {
                return Err(denied(IsolationErrorCode::Permission));
            }
        }
        if let Some(selected) = selected {
            if !self.matches(AUDIENCE, selected, actor)? {
                return Err(denied(IsolationErrorCode::Permission));
            }
            let classification = self
                .one(
                    "SELECT archived_at FROM classifications WHERE id=?",
                    &[selected.into()],
                )?
                .ok_or_else(|| denied(IsolationErrorCode::Permission))?;
            if present(&classification, "archived_at") {
                return Err(denied(IsolationErrorCode::ArchivedClassification));
            }
            let compliant = match actor.user_id.as_deref() {
                Some(user) if actor.compliance => self
                    .one(
                        "SELECT compliance FROM users WHERE id=? AND status='active'",
                        &[user.into()],
                    )?
                    .is_some_and(|r| r.get("compliance").and_then(Value::as_i64) == Some(1)),
                _ => false,
            };
            if !actor.local
                && !compliant
                && self.exists(
                    "SELECT 1 FROM classification_appliers WHERE classification_id=? LIMIT 1",
                    &[selected.into()],
                )?
                && !self.matches(APPLIERS, selected, actor)?
            {
                return Err(denied(IsolationErrorCode::Permission));
            }
        }
        let mut labels = agent_labels;
        labels.extend(selected.map(str::to_owned));
        self.assert_import_audience(&labels, actor.user_id.as_deref())?;
        Ok(labels)
    }

    pub fn assert_import_audience(
        &mut self,
        labels: &BTreeSet<String>,
        user: Option<&str>,
    ) -> Result<()> {
        if labels.len() > MAX_LABELS {
            return Err(denied(IsolationErrorCode::ImportClassificationConflict));
        }
        let Some(user) = user else {
            return Ok(());
        };
        if !self.exists(
            "SELECT 1 FROM users WHERE id=? AND status='active'",
            &[user.into()],
        )? {
            return Err(denied(IsolationErrorCode::Permission));
        }
        let audience = Actor {
            user_id: Some(user.to_owned()),
            group_ids: Vec::new(),
            local: false,
            compliance: false,
            bound_agent_id: None,
            allowed_projects: None,
            credential: String::new(),
        };
        for label in labels {
            if !self.matches(AUDIENCE, label, &audience)? {
                return Err(Error::ClassifiedDestination);
            }
        }
        Ok(())
    }

    fn write_import_labels(
        &mut self,
        agent: &str,
        source: &str,
        labels: &BTreeSet<String>,
        user: Option<&str>,
    ) -> Result<()> {
        let now = self.now.clone();
        for label in labels {
            self.run(
                "INSERT OR IGNORE INTO classification_assignments(classification_id,target_kind,target_id,agent_id,applied_by,applied_at) VALUES (?,'source',?,?,?,?)",
                &[label.as_str().into(), source.into(), agent.into(), user.into(), now.as_str().into()],
            )?;
        }
        Ok(())
    }

    pub fn admit_import_source(
        &mut self,
        agent: &str,
        source: &str,
        encoded: Option<&str>,
        user: Option<&str>,
    ) -> Result<BTreeSet<String>> {
        let actual = self.write_labels(&CompartmentWriteScope {
            agent_id: agent,
            source_id: Some(source),
            ..CompartmentWriteScope::default()
        })?;
        let expected = match encoded {
            None => actual.clone(),
            Some(encoded) => {
                let listed: Vec<String> =
                    serde_json::from_str(encoded).map_err(|_| invalid("invalid_import_labels"))?;
                if listed.len() > MAX_LABELS {
                    return Err(invalid("invalid_import_labels"));
                }
                let mut expected: BTreeSet<String> = listed.into_iter().collect();
                expected.extend(self.write_labels(&CompartmentWriteScope {
                    agent_id: agent,
                    ..CompartmentWriteScope::default()
                })?);
                expected
            }
        };
        let union: BTreeSet<String> = actual.union(&expected).cloned().collect();
        self.assert_import_audience(&union, user)?;
        let exists = self.exists(
            "SELECT 1 FROM source_import_files WHERE source_id=? AND agent_id=? UNION ALL SELECT 1 FROM memory_artifacts WHERE source_id=? AND agent_id=? UNION ALL SELECT 1 FROM session_transcripts WHERE source_id=? AND agent_id=? UNION ALL SELECT 1 FROM document_import_jobs WHERE source_id=? AND agent_id=? UNION ALL SELECT 1 FROM classification_assignments WHERE target_kind='source' AND target_id=? AND agent_id=? LIMIT 1",
            &[
                source.into(), agent.into(), source.into(), agent.into(), source.into(), agent.into(),
                source.into(), agent.into(), source.into(), agent.into(),
            ],
        )?;
        if exists && actual != expected {
            return Err(denied(IsolationErrorCode::ImportClassificationConflict));
        }
        Ok(expected)
    }

    pub fn import_identity(
        &mut self,
        caller: &Caller<'_>,
        input: &ImportIdentity<'_>,
    ) -> Result<ImportIdentityResult> {
        let ImportIdentity {
            agent_id: agent,
            classification_id: classification,
            job_id: job,
            content_hash,
            new_generation,
            legacy_sources,
        } = *input;
        if content_hash.len() != 64
            || !content_hash
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(invalid("invalid_import"));
        }
        if legacy_sources.len() > MAX_LEGACY_SOURCES {
            return Err(invalid("invalid_import"));
        }
        let author = Author::of(caller);
        let labels = match job {
            Some(job) => {
                let row = self
                    .one("SELECT labels_json,author_user_id FROM source_import_jobs WHERE id=? AND agent_id=?", &[job.into(), agent.into()])?
                    .filter(|r| text(r, "author_user_id") == author.user_id.as_deref())
                    .ok_or_else(|| denied(IsolationErrorCode::Permission))?;
                let listed: Vec<String> = text(&row, "labels_json")
                    .and_then(|l| serde_json::from_str(l).ok())
                    .ok_or_else(|| invalid("invalid_import_labels"))?;
                listed.into_iter().collect()
            }
            None => self.import_labels(caller, agent, classification)?,
        };
        self.assert_import_audience(&labels, author.user_id.as_deref())?;
        for legacy in legacy_sources {
            if self.exists(
                "SELECT 1 FROM import_content_registry WHERE agent_id=? AND source_id=?",
                &[agent.into(), legacy.id.as_str().into()],
            )? {
                continue;
            }
            let labels: BTreeSet<String> = self
                .import_source_labels(agent, &legacy.id)?
                .into_iter()
                .collect();
            let compartment = self.compartment_for(&labels)?;
            self.run(
                "INSERT OR IGNORE INTO import_content_registry(agent_id,source_id,content_hash,compartment_id,author_user_id,author_credential,created_at) VALUES(?,?,?,?,?,?,?)",
                &[
                    agent.into(),
                    legacy.id.as_str().into(),
                    content_hash.into(),
                    compartment.into(),
                    legacy.author_user_id.clone().into(),
                    legacy.author_credential.as_str().into(),
                    legacy.created_at.as_str().into(),
                ],
            )?;
        }
        let compartment = self.compartment_for(&labels)?;
        let mut reader = super::access::reader(
            caller.principal.clone(),
            RequestedReach::Own {
                agent_id: agent.to_owned(),
            },
            None,
        );
        if caller.authority.kind() == AuthorityKind::Legacy {
            reader = super::access::restricted(reader, Vec::new());
        }
        let scope =
            crate::isolation_scope::resolve_scope_in_tx(self.tx, caller.authority, &reader)?;
        let clause = read_scope_sql(
            "r",
            &scope,
            &ScopeColumns {
                visibility: Some(None),
                memory: Some(None),
                session: Some(None),
                source: Some(Some("source_id")),
                ..ScopeColumns::default()
            },
        )?;
        if let Some(user) = author.user_id.as_deref() {
            let mut args: Vec<Value> = vec![
                agent.into(),
                content_hash.into(),
                user.into(),
                compartment.into(),
            ];
            args.extend(clause.params.iter().cloned());
            if self.exists(
                &format!("SELECT 1 FROM import_content_registry r WHERE r.agent_id=? AND r.content_hash=? AND r.author_user_id=? AND r.compartment_id IS NOT ? {} LIMIT 1", clause.sql),
                &args,
            )? {
                return Err(denied(IsolationErrorCode::ImportClassificationConflict));
            }
        }
        let mut args: Vec<Value> = vec![agent.into(), content_hash.into(), compartment.into()];
        args.extend(clause.params);
        let duplicate = self
            .one(
                &format!("SELECT r.source_id FROM import_content_registry r WHERE r.agent_id=? AND r.content_hash=? AND r.compartment_id IS ? {} ORDER BY r.created_at,r.rowid LIMIT 1", clause.sql),
                &args,
            )?
            .and_then(|r| text(&r, "source_id").map(str::to_owned));
        let source_id = match (&duplicate, new_generation) {
            (Some(duplicate), false) => duplicate.clone(),
            _ => {
                let id = self.id("imp");
                let now = self.now.clone();
                self.run(
                    "INSERT INTO import_content_registry(agent_id,source_id,content_hash,compartment_id,author_user_id,author_credential,created_at) VALUES(?,?,?,?,?,?,?)",
                    &[
                        agent.into(),
                        id.as_str().into(),
                        content_hash.into(),
                        compartment.into(),
                        author.user_id.clone().into(),
                        author.credential.as_str().into(),
                        now.into(),
                    ],
                )?;
                id
            }
        };
        Ok(ImportIdentityResult {
            classification_key: json(&labels.iter().collect::<Vec<_>>())?,
            source_id,
            duplicate_source_id: duplicate,
        })
    }

    pub fn import_create(
        &mut self,
        caller: &Caller<'_>,
        input: &ImportCreate<'_>,
    ) -> Result<ImportJobLabels> {
        if input.agent_id.is_empty() || input.files.len() > MAX_FILES {
            return Err(invalid("invalid_import"));
        }
        let author = Author::of(caller);
        let labels = self.import_labels(caller, input.agent_id, input.classification_id)?;
        let encoded = json(&labels.iter().collect::<Vec<_>>())?;
        self.run(
            "INSERT INTO source_import_jobs(id,kind,agent_id,schema_id,adapter_version,state,generation,duplicate_mode,author_user_id,author_credential,labels_json) VALUES (?,'import',?,?,1,'staging',0,?,?,?,?)",
            &[
                input.job_id.into(),
                input.agent_id.into(),
                input.schema_id.unwrap_or("signet-export").into(),
                duplicate_mode(input.duplicate_mode).into(),
                author.user_id.clone().into(),
                author.credential.as_str().into(),
                encoded.into(),
            ],
        )?;
        for (ordinal, file) in input.files.iter().enumerate() {
            let source = format!("reserved:{}:{}", input.job_id, file.id);
            self.run(
                "INSERT INTO source_import_files(id,job_id,source_id,agent_id,ordinal,name,managed_path,state,storage_state) VALUES (?,?,?,?,?,?,?,'staging','uploading')",
                &[
                    file.id.as_str().into(),
                    input.job_id.into(),
                    source.as_str().into(),
                    input.agent_id.into(),
                    i64::try_from(ordinal).map_err(|e| invalid(&e.to_string()))?.into(),
                    file.name.as_str().into(),
                    "".into(),
                ],
            )?;
            self.write_import_labels(input.agent_id, &source, &labels, author.user_id.as_deref())?;
        }
        let classifications: Vec<String> = labels.into_iter().collect();
        self.audit(
            &caller.actor,
            "import.created",
            Some(&crate::isolation_contract::ClassificationTarget {
                kind: crate::isolation_contract::ClassificationTargetKind::Agent,
                id: input.agent_id.to_owned(),
                agent_id: input.agent_id.to_owned(),
            }),
            input.classification_id.unwrap_or_default(),
            &serde_json::json!({ "jobId": input.job_id, "classifications": classifications }),
            "ok",
        )?;
        Ok(ImportJobLabels {
            job_id: input.job_id.to_owned(),
            classifications,
        })
    }

    pub fn import_bind(
        &mut self,
        caller: &Caller<'_>,
        input: &ImportBind<'_>,
    ) -> Result<ImportBinding> {
        let job = self
            .one(
                "SELECT j.labels_json,j.author_user_id,j.author_credential FROM source_import_jobs j JOIN source_import_files f ON f.job_id=j.id AND f.agent_id=j.agent_id WHERE j.id=? AND j.agent_id=? AND f.upload_generation=? AND j.state IN ('staging','cancelled') AND f.id=? AND f.storage_state='sealed' AND f.state IN ('staging','ready')",
                &[input.job_id.into(), input.agent_id.into(), input.generation.into(), input.file_id.into()],
            )?
            .ok_or_else(|| denied(IsolationErrorCode::StaleImportBinding))?;
        let author_user = text(&job, "author_user_id").map(str::to_owned);
        let author_credential = text(&job, "author_credential")
            .ok_or_else(|| invalid("invalid_import"))?
            .to_owned();
        let same_author = match caller.authority.kind() {
            AuthorityKind::Local => true,
            AuthorityKind::User => author_user == caller.actor.user_id,
            _ => author_user.is_none() && author_credential == caller.actor.credential,
        };
        if !same_author {
            return Err(denied(IsolationErrorCode::NotOwner));
        }
        let encoded = text(&job, "labels_json").map(str::to_owned);
        let labels = self.admit_import_source(
            input.agent_id,
            input.source_id,
            encoded.as_deref(),
            author_user.as_deref(),
        )?;
        if let Some(duplicate) = input.duplicate_source_id {
            self.admit_import_source(
                input.agent_id,
                duplicate,
                encoded.as_deref(),
                author_user.as_deref(),
            )?;
        }
        self.write_import_labels(
            input.agent_id,
            input.source_id,
            &labels,
            author_user.as_deref(),
        )?;
        let changed = self.run(
            "UPDATE source_import_files SET source_id=?,state='ready' WHERE id=? AND job_id=? AND agent_id=? AND storage_state='sealed'",
            &[input.source_id.into(), input.file_id.into(), input.job_id.into(), input.agent_id.into()],
        )?;
        Ok(ImportBinding {
            source_id: input.source_id.to_owned(),
            bound: changed > 0,
        })
    }

    pub fn import_document(
        &mut self,
        caller: &Caller<'_>,
        job_id: &str,
        agent: &str,
        source: &str,
        duplicate: Option<&str>,
        classification: Option<&str>,
    ) -> Result<ImportJobLabels> {
        let author = Author::of(caller);
        let labels = self.import_labels(caller, agent, classification)?;
        let encoded = json(&labels.iter().collect::<Vec<_>>())?;
        if let Some(duplicate) = duplicate {
            self.admit_import_source(agent, duplicate, Some(&encoded), author.user_id.as_deref())?;
        }
        self.admit_import_source(agent, source, Some(&encoded), author.user_id.as_deref())?;
        self.write_import_labels(agent, source, &labels, author.user_id.as_deref())?;
        let now = self.now.clone();
        self.run(
            "INSERT OR IGNORE INTO document_import_jobs(id,agent_id,source_id,author_user_id,author_credential,labels_json,created_at) VALUES (?,?,?,?,?,?,?)",
            &[
                job_id.into(),
                agent.into(),
                source.into(),
                author.user_id.clone().into(),
                author.credential.as_str().into(),
                encoded.into(),
                now.into(),
            ],
        )?;
        let admitted = self
            .one(
                "SELECT id FROM document_import_jobs WHERE source_id=? AND agent_id=?",
                &[source.into(), agent.into()],
            )?
            .map(|r| cell(&r, "id"))
            .and_then(|v| v.as_str().map(str::to_owned))
            .ok_or_else(|| invalid("invalid_import"))?;
        let classifications: Vec<String> = labels.into_iter().collect();
        self.audit(
            &caller.actor,
            "import.created",
            Some(&crate::isolation_contract::ClassificationTarget {
                kind: crate::isolation_contract::ClassificationTargetKind::Source,
                id: source.to_owned(),
                agent_id: agent.to_owned(),
            }),
            classification.unwrap_or_default(),
            &serde_json::json!({ "jobId": admitted, "classifications": classifications }),
            "ok",
        )?;
        Ok(ImportJobLabels {
            job_id: admitted,
            classifications,
        })
    }
}
