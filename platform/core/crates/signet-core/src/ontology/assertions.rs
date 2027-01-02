use super::{
    ArchiveAssertion, AssertionDraft, AssertionOutcome, AssertionRefusal, AssertionRefusalKind,
    CreateAssertion, LinkAssertion, SupersedeAssertion, json,
};
use crate::domain_authority::{Permit, require_audience_in_tx};
use crate::domain_types::DomainScope;
use crate::entity_quality::lowercase_words;
use crate::executor::Tx;
use crate::graph_read::named_entity;
use crate::graph_read::types::EpistemicAssertion;
use crate::graph_vocabulary::EpistemicAssertionPredicate;
use crate::isolation_classifications::{
    DreamingPartition, EvidenceKind, EvidenceRef, SemanticCitationKind, Store,
};
use crate::isolation_content::{decode, decode_one};
use crate::isolation_contract::ReadLimits;
use crate::isolation_scope::ReadScope;
use crate::memory_heads::evidence::{cited_source, trim};
use crate::memory_heads::transcript_json;
use crate::memory_lineage::ACTIVE_PREMISE;
use crate::read_scope::{ScopeColumns, ScopePredicate, read_scope_sql};
use crate::{Error, Params, Value};
use serde::Deserialize;

const ATTENTION: &str = "dreaming_attention";

enum Halt {
    Refused(AssertionRefusal),
    Failed(Error),
}

impl From<Error> for Halt {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

type Step<T> = std::result::Result<T, Halt>;

fn refuse<T>(kind: AssertionRefusalKind, message: impl Into<String>) -> Step<T> {
    Err(Halt::Refused(AssertionRefusal {
        kind,
        message: message.into(),
    }))
}

fn settled(step: Step<EpistemicAssertion>) -> crate::Result<AssertionOutcome> {
    match step {
        Ok(assertion) => Ok(AssertionOutcome::Saved(Box::new(assertion))),
        Err(Halt::Refused(refusal)) => Ok(AssertionOutcome::Refused(refusal)),
        Err(Halt::Failed(error)) => Err(error),
    }
}

fn given(text: Option<&str>) -> Option<&str> {
    text.map(trim).filter(|text| !text.is_empty())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Labeled {
    id: String,
    compartment_id: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Current {
    subject_entity_id: String,
    predicate: String,
    speaker: Option<String>,
    source_kind: Option<String>,
    source_id: Option<String>,
    source_path: Option<String>,
    source_root: Option<String>,
    compartment_id: Option<i64>,
    subject_compartment_id: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Citation {
    evidence_kind: EvidenceKind,
    evidence_id: String,
}

struct Assertions<'a, 'c> {
    store: Store<'a, 'c>,
    agent: &'a str,
    scope: ReadScope,
}

impl<'a, 'c> Assertions<'a, 'c> {
    fn open(tx: &'a mut Tx<'c>, permit: &'a Permit, limits: &ReadLimits) -> Step<Self> {
        let scope = permit.read_scope(tx, limits)?;
        Ok(Self {
            store: Store::new(tx, permit.request_id().unwrap_or_default(), permit.now())?,
            agent: &permit.scope()?.agent_id,
            scope,
        })
    }

    fn require_every_project(&self) -> Step<()> {
        match self.scope.projects() {
            Some(_) => refuse(AssertionRefusalKind::Forbidden, "project_scope_unsupported"),
            None => Ok(()),
        }
    }

    fn readable(&self, alias: &str) -> crate::Result<ScopePredicate> {
        let mut columns = ScopeColumns {
            visibility: Some(None),
            ..ScopeColumns::default()
        };
        if alias == ATTENTION {
            columns.memory = Some(None);
            columns.session = Some(None);
            columns.source = Some(None);
        }
        read_scope_sql(alias, &self.scope, &columns)
    }

    fn labeled(
        &mut self,
        select: &str,
        id: &str,
        aliases: &[&str],
    ) -> crate::Result<Option<Labeled>> {
        let mut sql = select.to_owned();
        let mut args = vec![id.into(), self.agent.into()];
        for alias in aliases {
            let readable = self.readable(alias)?;
            sql.push_str(&readable.sql);
            args.extend(readable.params);
        }
        decode_one(&self.store.tx.query(&sql, Params::Positional(&args))?, &[])
    }

    fn subject(&mut self, entity_id: Option<&str>, entity: Option<&str>) -> Step<Labeled> {
        const ENTITY: &str = "SELECT e.id,e.compartment_id FROM entities e WHERE e.id=? AND e.agent_id=? AND COALESCE(e.status,'active')='active'";
        if let Some(id) = given(entity_id) {
            self.require_every_project()?;
            return match self.labeled(ENTITY, id, &["e"])? {
                Some(subject) => Ok(subject),
                None => refuse(AssertionRefusalKind::NotFound, "entity_id was not found"),
            };
        }
        let Some(entity) = given(entity) else {
            return refuse(
                AssertionRefusalKind::Invalid,
                "entity or entity_id is required",
            );
        };
        self.require_every_project()?;
        let readable = self.readable("stored")?;
        let found = match named_entity(entity) {
            Some((matching, named)) => {
                let mut args = vec![self.agent.into()];
                args.extend(readable.params);
                args.extend(named);
                let sql = format!(
                    "WITH entities AS (SELECT stored.* FROM main.entities stored WHERE stored.agent_id=?{}), named AS ({matching},updated_at DESC,name ASC LIMIT 1)
                    SELECT e.id,e.compartment_id FROM named JOIN main.entities e ON e.id=named.id",
                    readable.sql
                );
                decode_one(&self.store.tx.query(&sql, Params::Positional(&args))?, &[])?
            }
            None => None,
        };
        match found {
            Some(subject) => Ok(subject),
            None => refuse(AssertionRefusalKind::NotFound, "entity was not found"),
        }
    }

    fn claim(&mut self, id: &str) -> crate::Result<Option<Labeled>> {
        self.labeled(
            "SELECT asp.entity_id AS id,attr.compartment_id FROM entity_attributes attr
            JOIN entity_aspects asp ON asp.id=attr.aspect_id AND asp.agent_id=attr.agent_id
            JOIN entities e ON e.id=asp.entity_id AND e.agent_id=asp.agent_id
            WHERE attr.id=? AND attr.agent_id=? AND attr.status='active'",
            id,
            &["attr", "e"],
        )
    }

    fn claim_about(&mut self, subject: &str, id: &str) -> Step<Labeled> {
        match self.claim(id)? {
            None => refuse(
                AssertionRefusalKind::NotFound,
                "claim attribute was not found",
            ),
            Some(claim) if claim.id != subject => refuse(
                AssertionRefusalKind::Conflict,
                "claim attribute belongs to a different entity",
            ),
            Some(claim) => Ok(claim),
        }
    }

    fn current(&mut self, id: &str) -> Step<Current> {
        self.require_every_project()?;
        let mut args = vec![id.into(), self.agent.into()];
        let mut sql = String::from(
            "SELECT a.*,e.compartment_id AS subject_compartment_id FROM epistemic_assertions a
            JOIN entities e ON e.id=a.subject_entity_id AND e.agent_id=a.agent_id WHERE a.id=? AND a.agent_id=?",
        );
        for alias in ["a", "e"] {
            let readable = self.readable(alias)?;
            sql.push_str(&readable.sql);
            args.extend(readable.params);
        }
        let rows = self.store.tx.query(&sql, Params::Positional(&args))?;
        match decode_one(&rows, &[])? {
            Some(current) => Ok(current),
            None => refuse(AssertionRefusalKind::NotFound, "assertion was not found"),
        }
    }

    fn require_subject_label(&mut self, current: &Current) -> Step<()> {
        let readable = self
            .store
            .dreaming_compartments(self.agent, current.compartment_id)?;
        match current.subject_compartment_id {
            Some(subject) if !readable.contains(&subject) => {
                refuse(AssertionRefusalKind::Conflict, "compartment_mismatch")
            }
            _ => Ok(()),
        }
    }

    fn stored(&mut self, id: &str) -> Step<EpistemicAssertion> {
        stored(self.store.tx, self.agent, id)?.ok_or(Halt::Failed(Error::AuthorityChanged))
    }

    fn is_attention(&mut self, item: transcript_json::Json<'_>) -> crate::Result<bool> {
        let text = |key| item.get(key).and_then(|value| value.text()).map(trim);
        let (Some("attention"), Some("dreaming_attention"), Some(id), Some(reference)) = (
            text("source_kind"),
            text("source_root"),
            text("source_id").filter(|id| !id.is_empty()),
            text("source_ref").and_then(|reference| reference.strip_prefix("attention:")),
        ) else {
            return Ok(false);
        };
        let placeholder = reference
            .strip_prefix('$')
            .is_some_and(|number| !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()));
        if reference != id && !placeholder {
            return Ok(false);
        }
        let attention = self.labeled(
            "SELECT dreaming_attention.id,dreaming_attention.compartment_id FROM dreaming_attention WHERE dreaming_attention.id=? AND dreaming_attention.agent_id=?",
            id,
            &[ATTENTION],
        )?;
        Ok(attention.is_some())
    }

    fn cite(&mut self, reference: Option<&str>, quote: Option<&str>) -> Step<EvidenceRef> {
        let parts = reference.map(trim).and_then(|text| text.split_once(':'));
        let Some((kind, name, id)) = parts.and_then(|(name, id)| {
            let kind = match name {
                "memory" => EvidenceKind::Memory,
                "artifact" => EvidenceKind::Artifact,
                "transcript" => EvidenceKind::Transcript,
                "summary" => EvidenceKind::Summary,
                _ => return None,
            };
            Some((kind, name, given(Some(id))?))
        }) else {
            return refuse(
                AssertionRefusalKind::Conflict,
                "Evidence source_ref must name a canonical episodic source",
            );
        };
        let reference = format!("{name}:{id}");
        match cited_source(self.store.tx, self.agent, &self.scope, &reference, quote)? {
            None => refuse(
                AssertionRefusalKind::Conflict,
                format!("Evidence source_ref was not found: {reference}"),
            ),
            Some((_, false)) => refuse(
                AssertionRefusalKind::Conflict,
                "Evidence quote no longer matches its source",
            ),
            Some((source, true)) => Ok(EvidenceRef {
                kind,
                id: source.id,
            }),
        }
    }

    fn cited(&mut self, item: transcript_json::Json<'_>) -> Step<Option<EvidenceRef>> {
        let text = |key| item.get(key).and_then(|value| value.text());
        let organization = self.scope.organization_mode();
        if !organization && self.is_attention(item)? {
            return Ok(None);
        }
        if item.get("source_ref").is_some() {
            return self.cite(text("source_ref"), text("quote")).map(Some);
        }
        if let (Some(kind), Some(id)) = (text("source_kind"), text("source_id"))
            && matches!(
                kind,
                "memory" | "manual" | "artifact" | "transcript" | "summary"
            )
        {
            let kind = if kind == "manual" { "memory" } else { kind };
            let reference = format!("{kind}:{id}");
            return self.cite(Some(&reference), text("quote")).map(Some);
        }
        if let Some(id) = text("memory_id") {
            return self.cite(Some(&format!("memory:{id}")), None).map(Some);
        }
        if organization {
            return refuse(
                AssertionRefusalKind::Conflict,
                "Evidence source was not found",
            );
        }
        Ok(None)
    }

    fn inherited(&mut self, kind: &str, id: &str) -> Step<Vec<EvidenceRef>> {
        let rows = self.store.tx.query(
            "SELECT evidence_kind,evidence_id FROM evidence_citations WHERE derived_kind=? AND derived_id=? AND agent_id=?",
            Params::Positional(&[kind.into(), id.into(), self.agent.into()]),
        )?;
        let mut inherited = Vec::new();
        for Citation {
            evidence_kind: kind,
            evidence_id: id,
        } in decode(&rows, &[])?
        {
            let citation = EvidenceRef { kind, id };
            if self.store.evidence_missing(self.agent, &citation)? {
                return refuse(AssertionRefusalKind::Conflict, "evidence_citation_missing");
            }
            inherited.push(citation);
        }
        Ok(inherited)
    }

    fn create(
        &mut self,
        draft: &AssertionDraft,
        superseded: Option<&str>,
    ) -> Step<EpistemicAssertion> {
        if given(draft.observer_id.as_deref()).is_some_and(|observer| observer != self.agent) {
            return refuse(
                AssertionRefusalKind::Forbidden,
                "observer_id must match the authorized agent scope; arbitrary peer observers are not enabled",
            );
        }
        let subject = self.subject(draft.entity_id.as_deref(), draft.entity.as_deref())?;
        let Some(content) = given(Some(&draft.content)) else {
            return refuse(AssertionRefusalKind::Invalid, "content is required");
        };
        let predicate = trim(&draft.predicate);
        if serde_json::from_value::<EpistemicAssertionPredicate>(predicate.into()).is_err() {
            return refuse(AssertionRefusalKind::Invalid, "predicate is invalid");
        }
        let source_kind = given(draft.source_kind.as_deref());
        let source_id = given(draft.source_id.as_deref());
        let source_path = given(draft.source_path.as_deref());
        let source_root = given(draft.source_root.as_deref());
        let document = transcript_json::parse(&draft.evidence)
            .ok_or_else(|| Error::Invalid("Assertion evidence must be a JSON array".into()))?;
        let items: Vec<_> = document
            .root()
            .array()
            .ok_or_else(|| Error::Invalid("Assertion evidence must be a JSON array".into()))?
            .collect();
        if items.is_empty()
            && [source_kind, source_id, source_path, source_root]
                .iter()
                .all(Option::is_none)
        {
            return refuse(
                AssertionRefusalKind::Invalid,
                "evidence or source provenance is required",
            );
        }
        let asserted_at = match given(draft.asserted_at.as_deref()) {
            None => self.store.now.clone(),
            Some(text) => match chrono::DateTime::parse_from_rfc3339(text) {
                Ok(time) => time
                    .with_timezone(&chrono::Utc)
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                Err(_) => return refuse(AssertionRefusalKind::Invalid, "asserted_at is invalid"),
            },
        };
        let mut parents: Vec<i64> = subject.compartment_id.into_iter().collect();
        let claim_id = given(draft.claim_attribute_id.as_deref());
        if let Some(id) = claim_id {
            parents.extend(self.claim_about(&subject.id, id)?.compartment_id);
        }
        let premise = match (source_kind, source_id) {
            (Some("ontology_claim"), None) => {
                return refuse(
                    AssertionRefusalKind::Invalid,
                    "ontology_claim source_id is required",
                );
            }
            (Some("ontology_claim"), Some(id)) => {
                if self.claim(id)?.is_none() {
                    return refuse(
                        AssertionRefusalKind::NotFound,
                        "Evidence source was not found",
                    );
                }
                let args = [id.into(), self.agent.into(), Value::Null, 1.into()];
                if self
                    .store
                    .tx
                    .query(ACTIVE_PREMISE, Params::Positional(&args))?
                    .is_empty()
                {
                    return refuse(
                        AssertionRefusalKind::Conflict,
                        format!(
                            "Derived memory provenance semantic premise is not in the authorized agent scope: {id}"
                        ),
                    );
                }
                Some(EvidenceRef {
                    kind: EvidenceKind::Attribute,
                    id: id.into(),
                })
            }
            _ => None,
        };
        if let Some(id) = superseded {
            let prior = self.labeled(
                "SELECT a.id,a.compartment_id FROM epistemic_assertions a WHERE a.id=? AND a.agent_id=?",
                id,
                &["a"],
            )?;
            let Some(prior) = prior else {
                return refuse(
                    AssertionRefusalKind::NotFound,
                    "superseded assertion was not found",
                );
            };
            parents.extend(prior.compartment_id);
        }
        let mut citations = Vec::new();
        for item in items {
            if ["source_ref", "source_kind", "source_id", "memory_id"]
                .iter()
                .any(|key| item.get(key).is_some())
            {
                citations.extend(self.cited(item)?);
            }
        }
        if let (Some(kind @ ("memory" | "artifact" | "transcript" | "summary")), Some(id)) =
            (source_kind, source_id)
        {
            citations.push(self.cite(Some(&format!("{kind}:{id}")), None)?);
        }
        citations.extend(premise);
        if self.scope.organization_mode() && citations.is_empty() {
            return refuse(
                AssertionRefusalKind::NotFound,
                "Evidence source was not found",
            );
        }
        let partition =
            self.store
                .write_partition(self.agent, &self.scope, &citations, &parents)?;
        let mut inherited = self.inherited("entity", &subject.id)?;
        if let Some(id) = claim_id {
            inherited.push(EvidenceRef {
                kind: EvidenceKind::Attribute,
                id: id.into(),
            });
            inherited.extend(self.inherited("attribute", id)?);
        }
        if let Some(id) = superseded {
            inherited.extend(self.inherited("assertion", id)?);
        }
        let evidence = with_inherited(&draft.evidence, &inherited)?;
        citations.extend(inherited);
        let id = self.store.uuid();
        let now = Value::from(self.store.now.as_str());
        self.store.run(
            "INSERT INTO epistemic_assertions(id,agent_id,subject_entity_id,claim_attribute_id,predicate,content,normalized_content,speaker,asserted_at,
                confidence,evidence,source_kind,source_id,source_path,source_root,status,supersedes_assertion_id,created_by,created_at,updated_at,compartment_id)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,'active',?16,?17,?18,?18,?19)",
            &[
                id.as_str().into(),
                self.agent.into(),
                subject.id.into(),
                claim_id.into(),
                predicate.into(),
                content.into(),
                lowercase_words(content).into(),
                given(draft.speaker.as_deref()).into(),
                asserted_at.into(),
                draft.confidence.unwrap_or(0.7).clamp(0.0, 1.0).into(),
                evidence.into(),
                source_kind.into(),
                source_id.into(),
                source_path.into(),
                source_root.into(),
                superseded.into(),
                draft.created_by.as_str().into(),
                now,
                partition.compartment_id.into(),
            ],
        )?;
        self.record(&id, &partition, &citations)?;
        self.stored(&id)
    }

    fn record(
        &mut self,
        id: &str,
        partition: &DreamingPartition,
        citations: &[EvidenceRef],
    ) -> crate::Result<()> {
        self.store.record_semantic_citations(
            SemanticCitationKind::Assertion,
            id,
            partition,
            citations,
        )
    }

    fn link(&mut self, input: &LinkAssertion) -> Step<EpistemicAssertion> {
        let current = self.current(&input.id)?;
        self.claim_about(&current.subject_entity_id, &input.attribute_id)?;
        let citations = [EvidenceRef {
            kind: EvidenceKind::Attribute,
            id: input.attribute_id.clone(),
        }];
        let parents: Vec<i64> = [current.compartment_id, current.subject_compartment_id]
            .into_iter()
            .flatten()
            .collect();
        let partition =
            self.store
                .write_partition(self.agent, &self.scope, &citations, &parents)?;
        self.record(&input.id, &partition, &citations)?;
        let now = Value::from(self.store.now.as_str());
        self.store.run(
            "UPDATE epistemic_assertions SET claim_attribute_id=?,updated_at=?,compartment_id=? WHERE id=? AND agent_id=?",
            &[
                input.attribute_id.as_str().into(),
                now,
                partition.compartment_id.into(),
                input.id.as_str().into(),
                self.agent.into(),
            ],
        )?;
        self.stored(&input.id)
    }

    fn archive(&mut self, input: &ArchiveAssertion) -> Step<EpistemicAssertion> {
        let current = self.current(&input.id)?;
        self.require_subject_label(&current)?;
        let now = Value::from(self.store.now.as_str());
        self.store.run(
            "UPDATE epistemic_assertions SET status='archived',archived_at=?1,archived_by=?2,archive_reason=?3,updated_at=?1 WHERE id=?4 AND agent_id=?5",
            &[
                now,
                input.archived_by.as_str().into(),
                given(input.reason.as_deref()).into(),
                input.id.as_str().into(),
                self.agent.into(),
            ],
        )?;
        self.stored(&input.id)
    }

    fn supersede(&mut self, input: &SupersedeAssertion) -> Step<EpistemicAssertion> {
        let current = self.current(&input.id)?;
        self.require_subject_label(&current)?;
        let mut draft = input.replacement.clone();
        if given(draft.entity_id.as_deref())
            .or(given(draft.entity.as_deref()))
            .is_some()
        {
            let subject = self.subject(draft.entity_id.as_deref(), draft.entity.as_deref())?;
            if subject.id != current.subject_entity_id {
                return refuse(
                    AssertionRefusalKind::Conflict,
                    "supersede cannot change assertion subject entity",
                );
            }
        }
        draft.entity_id = Some(current.subject_entity_id);
        if draft.predicate.is_empty() {
            draft.predicate = current.predicate;
        }
        draft.speaker = draft.speaker.or(current.speaker);
        draft.source_kind = draft.source_kind.or(current.source_kind);
        draft.source_id = draft.source_id.or(current.source_id);
        draft.source_path = draft.source_path.or(current.source_path);
        draft.source_root = draft.source_root.or(current.source_root);
        let next = self.create(&draft, Some(&input.id))?;
        let now = Value::from(self.store.now.as_str());
        self.store.run(
            "UPDATE epistemic_assertions SET status='superseded',updated_at=? WHERE id=? AND agent_id=?",
            &[now, input.id.as_str().into(), self.agent.into()],
        )?;
        Ok(next)
    }
}

fn stored(tx: &mut Tx<'_>, agent: &str, id: &str) -> crate::Result<Option<EpistemicAssertion>> {
    let rows = tx.query(
        "SELECT a.*,a.agent_id AS observer_id,e.name AS subject_entity_name FROM epistemic_assertions a
        JOIN entities e ON e.id=a.subject_entity_id AND e.agent_id=a.agent_id WHERE a.id=? AND a.agent_id=?",
        Params::Positional(&[id.into(), agent.into()]),
    )?;
    decode_one(&rows, &[])
}

pub(super) fn replay(
    tx: &mut Tx<'_>,
    permit: &Permit,
    id: &str,
) -> crate::Result<AssertionOutcome> {
    let scope = permit.scope()?;
    let rows = tx.query(
        "SELECT compartment_id FROM epistemic_assertions WHERE id=? AND agent_id=?",
        Params::Positional(&[id.into(), scope.agent_id.as_str().into()]),
    )?;
    let labeled = DomainScope {
        compartment_id: rows.first("compartment_id").and_then(Value::as_i64),
        ..scope.clone()
    };
    let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
    require_audience_in_tx(tx, authority, &labeled)?;
    settled(match stored(tx, &scope.agent_id, id)? {
        Some(assertion) => Ok(assertion),
        None => refuse(AssertionRefusalKind::NotFound, "assertion was not found"),
    })
}

fn with_inherited(evidence: &str, inherited: &[EvidenceRef]) -> crate::Result<String> {
    let stored = evidence.trim();
    let mut items = vec![stored[1..stored.len() - 1].to_owned()];
    items.retain(|items| !items.trim().is_empty());
    for citation in inherited {
        items.push(format!(
            "{{\"source_kind\":{},\"source_id\":{}}}",
            json(&citation.kind)?,
            json(&citation.id)?
        ));
    }
    Ok(format!("[{}]", items.join(",")))
}

pub(super) fn create(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &CreateAssertion,
) -> crate::Result<AssertionOutcome> {
    settled(
        Assertions::open(tx, permit, &input.limits)
            .and_then(|mut assertions| assertions.create(&input.assertion, None)),
    )
}

pub(super) fn link(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &LinkAssertion,
) -> crate::Result<AssertionOutcome> {
    settled(
        Assertions::open(tx, permit, &input.limits)
            .and_then(|mut assertions| assertions.link(input)),
    )
}

pub(super) fn archive(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &ArchiveAssertion,
) -> crate::Result<AssertionOutcome> {
    settled(
        Assertions::open(tx, permit, &input.limits)
            .and_then(|mut assertions| assertions.archive(input)),
    )
}

pub(super) fn supersede(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SupersedeAssertion,
) -> crate::Result<AssertionOutcome> {
    settled(
        Assertions::open(tx, permit, &input.limits)
            .and_then(|mut assertions| assertions.supersede(input)),
    )
}
