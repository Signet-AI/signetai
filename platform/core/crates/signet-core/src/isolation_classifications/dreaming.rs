use std::collections::BTreeSet;

use super::DreamingPartition;
use super::store::{Store, denied, integer, invalid, text};
use crate::isolation_admission::CompartmentWriteScope;
use crate::isolation_contract::{IsolationErrorCode, ReaderInput};
use crate::isolation_scope::{ReadScope, resolve_reader_in_tx};
use crate::read_scope::{ScopeColumns, ScopePredicate, read_scope_sql};
use crate::{Result, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum EvidenceKind {
    Memory,
    Artifact,
    Transcript,
    Summary,
    Attribute,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EvidenceRef {
    pub kind: EvidenceKind,
    pub id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SemanticCitationKind {
    Alias,
    Attribute,
    Memory,
    Dependency,
    Entity,
    Aspect,
    Assertion,
    Proposal,
    Contradiction,
    TemporalEdge,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DreamingMutationTable {
    EntityAliases,
    Entities,
    EntityAspects,
    EntityAttributes,
    EntityDependencies,
    Memories,
    EpistemicAssertions,
    OntologyContradictions,
    OntologyProposals,
    DreamingAttention,
    MemoryHeadEntries,
    TemporalEdges,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum ScopeSource {
    Dreaming(DreamingPartition),
    Reader(Box<ReaderInput>),
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EvidenceRecord {
    pub compartment_id: Option<i64>,
    pub author_user_id: Option<String>,
}

fn table_name(table: DreamingMutationTable) -> &'static str {
    use DreamingMutationTable as T;
    match table {
        T::EntityAliases => "entity_aliases",
        T::Entities => "entities",
        T::EntityAspects => "entity_aspects",
        T::EntityAttributes => "entity_attributes",
        T::EntityDependencies => "entity_dependencies",
        T::Memories => "memories",
        T::EpistemicAssertions => "epistemic_assertions",
        T::OntologyContradictions => "ontology_contradictions",
        T::OntologyProposals => "ontology_proposals",
        T::DreamingAttention => "dreaming_attention",
        T::MemoryHeadEntries => "memory_head_entries",
        T::TemporalEdges => "temporal_edges",
    }
}

fn evidence_source(kind: EvidenceKind) -> (&'static str, &'static str) {
    match kind {
        EvidenceKind::Memory => ("memories", "id"),
        EvidenceKind::Artifact => ("memory_artifacts", "source_path"),
        EvidenceKind::Transcript => ("session_transcripts", "session_key"),
        EvidenceKind::Summary => ("session_summaries", "id"),
        EvidenceKind::Attribute => ("entity_attributes", "id"),
    }
}

fn evidence_name(kind: EvidenceKind) -> &'static str {
    match kind {
        EvidenceKind::Memory => "memory",
        EvidenceKind::Artifact => "artifact",
        EvidenceKind::Transcript => "transcript",
        EvidenceKind::Summary => "summary",
        EvidenceKind::Attribute => "attribute",
    }
}

fn citation_name(kind: SemanticCitationKind) -> &'static str {
    use SemanticCitationKind as K;
    match kind {
        K::Alias => "alias",
        K::Attribute => "attribute",
        K::Memory => "memory",
        K::Dependency => "dependency",
        K::Entity => "entity",
        K::Aspect => "aspect",
        K::Assertion => "assertion",
        K::Proposal => "proposal",
        K::Contradiction => "contradiction",
        K::TemporalEdge => "temporal_edge",
    }
}

fn mismatch() -> crate::Error {
    denied(IsolationErrorCode::CompartmentMismatch)
}

fn with_scope(scope: &ScopePredicate, args: Vec<Value>) -> Vec<Value> {
    let mut args = args;
    args.extend(scope.params.iter().cloned());
    args
}

impl Store<'_, '_> {
    pub fn dreaming_compartments(
        &mut self,
        agent: &str,
        compartment: Option<i64>,
    ) -> Result<Vec<i64>> {
        if agent.trim().is_empty() {
            return Err(denied(IsolationErrorCode::AgentRequired));
        }
        let Some(compartment) = compartment else {
            return Ok(Vec::new());
        };
        if compartment < 1 {
            return Err(mismatch());
        }
        let compartments: Vec<i64> = self
            .rows(
                "SELECT c.id FROM compartments c WHERE EXISTS (SELECT 1 FROM compartment_members own WHERE own.compartment_id = c.id) AND NOT EXISTS (SELECT 1 FROM compartment_members member WHERE member.compartment_id = c.id AND NOT EXISTS (SELECT 1 FROM compartment_members allowed WHERE allowed.compartment_id = ? AND allowed.classification_id = member.classification_id)) ORDER BY c.id",
                &[compartment.into()],
            )?
            .iter()
            .filter_map(|r| integer(r, "id"))
            .collect();
        if !compartments.contains(&compartment) {
            return Err(mismatch());
        }
        Ok(compartments)
    }

    pub fn dreaming_scope(&mut self, partition: &DreamingPartition) -> Result<ReadScope> {
        let compartments =
            self.dreaming_compartments(&partition.agent_id, partition.compartment_id)?;
        Ok(ReadScope::system(&partition.agent_id, compartments))
    }

    fn scope_of(&mut self, source: &ScopeSource) -> Result<ReadScope> {
        match source {
            ScopeSource::Dreaming(partition) => self.dreaming_scope(partition),
            ScopeSource::Reader(input) => resolve_reader_in_tx(self.tx, input),
        }
    }

    pub fn assert_dreaming_agent(&mut self, agent: &str) -> Result<()> {
        if self.exists(
            "SELECT a.id FROM agents a WHERE a.id = ? AND (a.archived_at IS NOT NULL OR (a.kind = 'organization' AND EXISTS (SELECT 1 FROM organization o WHERE o.id = 1 AND o.claimed_at IS NOT NULL AND o.agent_model = 'personal'))) LIMIT 1",
            &[agent.into()],
        )? {
            return Err(denied(IsolationErrorCode::OrgPolicy));
        }
        Ok(())
    }

    pub fn dreaming_pass_partition(
        &mut self,
        pass: &str,
        agent: Option<&str>,
    ) -> Result<DreamingPartition> {
        let row = self
            .one(
                "SELECT agent_id, compartment_id, scope_key FROM dreaming_passes WHERE id = ? AND status = 'running'",
                &[pass.into()],
            )?
            .ok_or_else(|| invalid("Dreaming pass is not running"))?;
        let owner = text(&row, "agent_id")
            .ok_or_else(|| invalid("Dreaming pass is not running"))?
            .to_owned();
        let target = agent.map_or_else(|| owner.clone(), str::to_owned);
        let scopes = text(&row, "scope_key")
            .filter(|s| !s.is_empty())
            .unwrap_or(&owner)
            .to_owned();
        if !scopes.split(',').any(|s| s == target) {
            return Err(denied(IsolationErrorCode::AgentNotPermitted));
        }
        self.assert_dreaming_agent(&target)?;
        let valid = self
            .one(
                "SELECT valid FROM dreaming_pass_fences WHERE pass_id = ?",
                &[pass.into()],
            )?
            .and_then(|r| integer(&r, "valid"))
            .unwrap_or_default();
        if valid == 0 {
            return Err(mismatch());
        }
        Ok(DreamingPartition {
            agent_id: target,
            compartment_id: integer(&row, "compartment_id"),
        })
    }

    pub fn assert_dreaming_mutation_label(
        &mut self,
        table: DreamingMutationTable,
        id: &str,
        partition: &DreamingPartition,
    ) -> Result<()> {
        let name = table_name(table);
        let person = if table == DreamingMutationTable::Entities {
            "person_user_id"
        } else {
            "NULL AS person_user_id"
        };
        let row = self
            .one(
                &format!("SELECT id,{person} FROM {name} WHERE id = ? AND agent_id = ? AND compartment_id IS ?"),
                &[id.into(), partition.agent_id.as_str().into(), partition.compartment_id.into()],
            )?
            .ok_or_else(mismatch)?;
        if super::store::present(&row, "person_user_id") {
            return Err(denied(IsolationErrorCode::PersonIdentityImmutable));
        }
        Ok(())
    }

    pub fn graph_read_tables(
        &mut self,
        agent: &str,
        source: &ScopeSource,
    ) -> Result<ScopePredicate> {
        let scope = self.scope_of(source)?;
        if scope.projects().is_some() {
            return Err(denied(IsolationErrorCode::ProjectScopeUnsupported));
        }
        let columns = ScopeColumns {
            memory: Some(None),
            session: Some(None),
            source: Some(Some("source_id")),
            visibility: Some(None),
            ..ScopeColumns::default()
        };
        let mut params = Vec::new();
        let mut parts = Vec::new();
        for alias in ["e", "asp", "attr", "dep"] {
            let predicate = read_scope_sql(alias, &scope, &columns)?;
            params.push(Value::from(agent));
            params.extend(predicate.params);
            parts.push(predicate.sql);
        }
        Ok(ScopePredicate {
            sql: format!(
                "WITH visible_entities AS NOT MATERIALIZED (SELECT e.* FROM entities e WHERE e.agent_id=? {}), visible_aspects AS NOT MATERIALIZED (SELECT asp.* FROM entity_aspects asp JOIN visible_entities e ON e.id=asp.entity_id AND e.agent_id=asp.agent_id WHERE asp.agent_id=? {}), visible_attributes AS NOT MATERIALIZED (SELECT attr.* FROM entity_attributes attr JOIN visible_aspects asp ON asp.id=attr.aspect_id AND asp.agent_id=attr.agent_id WHERE attr.agent_id=? {}), visible_dependencies AS NOT MATERIALIZED (SELECT dep.* FROM entity_dependencies dep JOIN visible_entities src ON src.id=dep.source_entity_id AND src.agent_id=dep.agent_id JOIN visible_entities dst ON dst.id=dep.target_entity_id AND dst.agent_id=dep.agent_id WHERE dep.agent_id=? {})",
                parts[0], parts[1], parts[2], parts[3]
            ),
            params,
        })
    }

    pub fn ontology_target_labels(
        &mut self,
        agent: &str,
        source: &ScopeSource,
        payload: &serde_json::Map<String, serde_json::Value>,
    ) -> Result<Vec<i64>> {
        let scope = self.scope_of(source)?;
        if scope.projects().is_some() {
            return Err(denied(IsolationErrorCode::ProjectScopeUnsupported));
        }
        let predicate = read_scope_sql(
            "t",
            &scope,
            &ScopeColumns {
                visibility: Some(None),
                ..ScopeColumns::default()
            },
        )?;
        let definitions: [(&str, &[&str]); 3] = [
            (
                "entities",
                &[
                    "entity",
                    "entity_id",
                    "source_entity",
                    "source_entity_id",
                    "target_entity",
                    "target_entity_id",
                    "target_id",
                ],
            ),
            (
                "entity_attributes",
                &[
                    "attribute_id",
                    "claim_id",
                    "left_attribute_id",
                    "right_attribute_id",
                    "claim_attribute_id",
                ],
            ),
            (
                "entity_aspects",
                &["aspect_id", "source_aspect_id", "target_aspect_id"],
            ),
        ];
        let mut labels = Vec::new();
        for (table, keys) in definitions {
            for key in keys {
                let Some(value) = payload.get(*key).and_then(serde_json::Value::as_str) else {
                    continue;
                };
                let mut args: Vec<Value> = vec![agent.into(), value.into()];
                let names = if table == "entities" {
                    args.extend([value.into(), value.into()]);
                    " OR t.canonical_name=LOWER(?) OR LOWER(t.name)=LOWER(?)"
                } else {
                    ""
                };
                let rows = self.rows(
                    &format!("SELECT t.compartment_id FROM {table} t WHERE t.agent_id=? AND (t.id=?{names}) {}", predicate.sql),
                    &with_scope(&predicate, args),
                )?;
                labels.extend(rows.iter().filter_map(|r| integer(r, "compartment_id")));
            }
        }
        Ok(labels)
    }

    pub fn semantic_write_partition(
        &mut self,
        agent: &str,
        source: &ScopeSource,
        evidence: &[EvidenceRef],
        parents: &[i64],
    ) -> Result<DreamingPartition> {
        let scope = self.scope_of(source)?;
        self.write_partition(agent, &scope, evidence, parents)
    }

    pub fn write_partition(
        &mut self,
        agent: &str,
        scope: &ReadScope,
        evidence: &[EvidenceRef],
        parents: &[i64],
    ) -> Result<DreamingPartition> {
        let mut labels: BTreeSet<String> = self.write_labels(&CompartmentWriteScope {
            agent_id: agent,
            ..CompartmentWriteScope::default()
        })?;
        for parent in parents {
            labels.extend(self.write_labels(&CompartmentWriteScope {
                agent_id: agent,
                parent_compartment: Some(*parent),
                ..CompartmentWriteScope::default()
            })?);
        }
        for citation in evidence {
            let (table, key) = evidence_source(citation.kind);
            let predicate = read_scope_sql(
                "e",
                scope,
                &ScopeColumns {
                    visibility: Some(
                        (citation.kind == EvidenceKind::Memory).then_some("visibility"),
                    ),
                    ..ScopeColumns::default()
                },
            )?;
            let row = self
                .one(
                    &format!("SELECT e.compartment_id FROM {table} e WHERE e.{key}=? AND e.agent_id=? {}", predicate.sql),
                    &with_scope(&predicate, vec![citation.id.as_str().into(), agent.into()]),
                )?
                .ok_or_else(|| invalid("Evidence source was not found"))?;
            labels.extend(self.write_labels(&CompartmentWriteScope {
                agent_id: agent,
                parent_compartment: integer(&row, "compartment_id"),
                ..CompartmentWriteScope::default()
            })?);
        }
        Ok(DreamingPartition {
            agent_id: agent.to_owned(),
            compartment_id: self.compartment_for(&labels)?,
        })
    }

    pub fn dreaming_evidence_record(
        &mut self,
        agent: &str,
        evidence: &EvidenceRef,
    ) -> Result<Option<EvidenceRecord>> {
        let (table, key) = evidence_source(evidence.kind);
        let author = match evidence.kind {
            EvidenceKind::Transcript => "speaker_user_id",
            EvidenceKind::Attribute => {
                "(SELECT author_user_id FROM memories WHERE memories.id = entity_attributes.memory_id AND memories.agent_id = entity_attributes.agent_id AND memories.compartment_id IS entity_attributes.compartment_id)"
            }
            _ => "author_user_id",
        };
        Ok(self
            .one(
                &format!("SELECT compartment_id, {author} AS author_user_id FROM {table} WHERE {key} = ? AND agent_id = ?"),
                &[evidence.id.as_str().into(), agent.into()],
            )?
            .map(|row| EvidenceRecord {
                compartment_id: integer(&row, "compartment_id"),
                author_user_id: text(&row, "author_user_id").map(str::to_owned),
            }))
    }

    pub fn evidence_missing(&mut self, agent: &str, evidence: &EvidenceRef) -> Result<bool> {
        let (table, key) = evidence_source(evidence.kind);
        Ok(self.dreaming_evidence_record(agent, evidence)?.is_none()
            && !self.exists(
                &format!("SELECT 1 FROM {table} WHERE {key}=? LIMIT 1"),
                &[evidence.id.as_str().into()],
            )?)
    }

    fn readable_in_partition(
        &mut self,
        partition: &DreamingPartition,
        compartment: Option<i64>,
    ) -> Result<()> {
        let Some(compartment) = compartment else {
            return Ok(());
        };
        let readable = self.dreaming_compartments(&partition.agent_id, partition.compartment_id)?;
        if readable.contains(&compartment) {
            Ok(())
        } else {
            Err(mismatch())
        }
    }

    pub fn evidence_citation(
        &mut self,
        partition: &DreamingPartition,
        evidence: &EvidenceRef,
    ) -> Result<Option<String>> {
        let row = self
            .dreaming_evidence_record(&partition.agent_id, evidence)?
            .ok_or_else(|| {
                invalid(&format!(
                    "Derived memory provenance source is not in the authorized agent scope: {}",
                    evidence.id
                ))
            })?;
        self.readable_in_partition(partition, row.compartment_id)?;
        Ok(row.author_user_id)
    }

    pub fn record_semantic_citations(
        &mut self,
        kind: SemanticCitationKind,
        id: &str,
        partition: &DreamingPartition,
        evidence: &[EvidenceRef],
    ) -> Result<()> {
        for citation in evidence {
            self.evidence_citation(partition, citation)?;
        }
        for citation in evidence {
            self.run(
                "INSERT INTO evidence_citations (derived_kind, derived_id, agent_id, evidence_kind, evidence_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT (derived_kind, derived_id, evidence_kind, evidence_id) DO NOTHING",
                &[
                    citation_name(kind).into(),
                    id.into(),
                    partition.agent_id.as_str().into(),
                    evidence_name(citation.kind).into(),
                    citation.id.as_str().into(),
                ],
            )?;
        }
        Ok(())
    }

    pub fn assert_dreaming_attention_subject(
        &mut self,
        partition: &DreamingPartition,
        subject: Option<&str>,
    ) -> Result<()> {
        if let Some((kind, source)) = subject
            .and_then(|s| s.split_once(':'))
            .filter(|(k, _)| !k.is_empty())
        {
            let definition = match kind {
                "entity" => Some(("entities", "id")),
                "aspect" => Some(("entity_aspects", "id")),
                "attribute" | "claim" => Some(("entity_attributes", "id")),
                "link" => Some(("entity_dependencies", "id")),
                "memory" => Some(("memories", "id")),
                "artifact" => Some(("memory_artifacts", "source_path")),
                "transcript" => Some(("session_transcripts", "session_key")),
                "summary" => Some(("session_summaries", "id")),
                _ => None,
            };
            if let Some((table, key)) = definition {
                let compartment = self
                    .one(
                        &format!(
                            "SELECT compartment_id FROM {table} WHERE {key} = ? AND agent_id = ?"
                        ),
                        &[source.into(), partition.agent_id.as_str().into()],
                    )?
                    .and_then(|r| integer(&r, "compartment_id"));
                self.readable_in_partition(partition, compartment)?;
            }
        }
        let rows = self.strings(
            "SELECT id FROM dreaming_attention WHERE agent_id = ? AND kind = 'hygiene' AND subject_ref = ? AND compartment_id IS ?",
            &[partition.agent_id.as_str().into(), subject.into(), partition.compartment_id.into()],
            "id",
        )?;
        for id in rows {
            self.assert_dreaming_mutation_label(
                DreamingMutationTable::DreamingAttention,
                &id,
                partition,
            )?;
        }
        Ok(())
    }
}
