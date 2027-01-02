use super::{
    ContradictionReason, ContradictionRisk, ReconcileContradictions, RecordContradictions, json,
};
use crate::executor::Tx;
use crate::isolation_admission::CompartmentWriteScope;
use crate::isolation_classifications::{
    DreamingMutationTable, DreamingPartition, EvidenceKind, EvidenceRef, SemanticCitationKind,
    Store,
};
use crate::isolation_content::decode;
use crate::isolation_contract::IsolationErrorCode;
use crate::memory_heads::evidence::trim;
use crate::memory_heads::transcript_json;
use crate::read_scope::{ScopeColumns, ScopePredicate, read_scope_sql};
use crate::{Error, Params, Result, Value};
use serde::{Deserialize, Deserializer};
use std::collections::{BTreeSet, HashSet};

const NEGATIONS: &[&str] = &[
    "not", "no", "never", "cannot", "cant", "doesnt", "dont", "isnt", "wasnt", "wont", "without",
];
const ANTONYMS: &[(&str, &str)] = &[
    ("enabled", "disabled"),
    ("allow", "deny"),
    ("accept", "reject"),
    ("always", "never"),
    ("on", "off"),
    ("true", "false"),
];
const CLAIM: &str = "SELECT attr.id,asp.entity_id,e.name AS entity_name,asp.id AS aspect_id,asp.name AS aspect_name,
        COALESCE(attr.group_key,'general') AS group_key,attr.claim_key,COALESCE(attr.kind,'attribute') AS kind,
        attr.content,attr.confidence,attr.memory_id,mem.scope,mem.visibility,
        attr.source_kind,attr.source_id,attr.source_path,attr.source_root,attr.proposal_evidence,attr.compartment_id
    FROM entity_attributes attr
    JOIN entity_aspects asp ON asp.id=attr.aspect_id AND asp.agent_id=attr.agent_id
    JOIN entities e ON e.id=asp.entity_id AND e.agent_id=asp.agent_id
    LEFT JOIN memories mem ON mem.id=attr.memory_id AND mem.agent_id=attr.agent_id";
const ACTIVE: &str = "attr.status='active' AND COALESCE(asp.status,'active')='active' AND COALESCE(e.status,'active')='active'";

fn tokens(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split(|character: char| !character.is_ascii_alphanumeric())
        .filter(|token| token.len() >= 2)
        .map(str::to_owned)
        .collect()
}

pub fn contradiction_risk(candidate: &str, existing: &str) -> ContradictionRisk {
    let (left, right) = (tokens(candidate), tokens(existing));
    let has = |side: &[String], word: &str| side.iter().any(|token| token == word);
    let negated = |side: &[String]| NEGATIONS.iter().any(|word| has(side, word));
    let words: HashSet<&String> = right.iter().collect();
    let overlap = left.iter().filter(|token| words.contains(token)).count();
    let opposed = |(a, b): &(&str, &str)| {
        let (left_a, left_b) = (has(&left, a), has(&left, b));
        left_a != left_b && has(&right, a) == left_b && has(&right, b) == left_a
    };
    let reason = if overlap < 2 {
        None
    } else if negated(&left) != negated(&right) {
        Some(ContradictionReason::NegationMismatch)
    } else {
        ANTONYMS
            .iter()
            .any(opposed)
            .then_some(ContradictionReason::AntonymConflict)
    };
    ContradictionRisk {
        detected: reason.is_some(),
        lexical_overlap: overlap as u32,
        reason,
    }
}

fn trimmed<'de, D: Deserializer<'de>>(row: D) -> std::result::Result<Option<String>, D::Error> {
    let stored = Option::<String>::deserialize(row)?;
    Ok(stored
        .map(|text| trim(&text).to_owned())
        .filter(|text| !text.is_empty()))
}

fn required<'de, D: Deserializer<'de>>(row: D) -> std::result::Result<String, D::Error> {
    Ok(trimmed(row)?.unwrap_or_default())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Claim {
    id: String,
    entity_id: String,
    #[serde(deserialize_with = "required")]
    entity_name: String,
    aspect_id: String,
    #[serde(deserialize_with = "required")]
    aspect_name: String,
    #[serde(deserialize_with = "required")]
    group_key: String,
    #[serde(deserialize_with = "required")]
    claim_key: String,
    #[serde(deserialize_with = "required")]
    content: String,
    kind: String,
    confidence: f64,
    #[serde(deserialize_with = "trimmed")]
    memory_id: Option<String>,
    #[serde(deserialize_with = "trimmed")]
    scope: Option<String>,
    #[serde(deserialize_with = "trimmed")]
    visibility: Option<String>,
    #[serde(deserialize_with = "trimmed")]
    source_kind: Option<String>,
    #[serde(deserialize_with = "trimmed")]
    source_id: Option<String>,
    #[serde(deserialize_with = "trimmed")]
    source_path: Option<String>,
    #[serde(deserialize_with = "trimmed")]
    source_root: Option<String>,
    proposal_evidence: Option<String>,
    compartment_id: Option<i64>,
}

impl Claim {
    fn complete(&self) -> bool {
        [
            &self.entity_name,
            &self.aspect_name,
            &self.claim_key,
            &self.content,
        ]
        .iter()
        .all(|text| !text.is_empty())
    }

    fn group(&self) -> &str {
        if self.group_key.is_empty() {
            "general"
        } else {
            &self.group_key
        }
    }

    fn slot(&self) -> [&str; 4] {
        [
            &self.entity_id,
            &self.aspect_id,
            self.group(),
            &self.claim_key,
        ]
    }

    fn evidence(&self) -> Result<String> {
        let stored = self.proposal_evidence.as_deref().unwrap_or("[]");
        let mut items = match transcript_json::parse(stored) {
            None => vec![format!(
                "{{\"raw\":{},\"parseError\":\"invalid_json_array\"}}",
                json(&stored)?
            )],
            Some(document) if document.root().array().is_some_and(|items| items.len() > 0) => {
                let stored = stored.trim();
                vec![stored[1..stored.len() - 1].to_owned()]
            }
            Some(_) => Vec::new(),
        };
        let source = [
            &self.source_kind,
            &self.source_id,
            &self.source_path,
            &self.source_root,
        ];
        if source.iter().any(|field| field.is_some()) {
            items.push(format!(
                "{{\"source_kind\":{},\"source_id\":{},\"source_path\":{},\"source_root\":{}}}",
                json(source[0])?,
                json(source[1])?,
                json(source[2])?,
                json(source[3])?
            ));
        }
        if let Some(memory) = &self.memory_id {
            items.push(format!("{{\"memory_id\":{}}}", json(memory)?));
        }
        Ok(format!("[{}]", items.join(",")))
    }
}

fn attribute(id: &str) -> EvidenceRef {
    EvidenceRef {
        kind: EvidenceKind::Attribute,
        id: id.into(),
    }
}

struct Claims<'s, 'a, 'c> {
    store: &'s mut Store<'a, 'c>,
    agent: &'s str,
    readable: ScopePredicate,
}

impl<'s, 'a, 'c> Claims<'s, 'a, 'c> {
    fn new(
        store: &'s mut Store<'a, 'c>,
        agent: &'s str,
        partition: Option<&DreamingPartition>,
    ) -> Result<Self> {
        let mut readable = ScopePredicate {
            sql: String::new(),
            params: Vec::new(),
        };
        if let Some(partition) = partition {
            if partition.agent_id != agent {
                return Err(Error::Isolation(IsolationErrorCode::CompartmentMismatch));
            }
            let scope = store.dreaming_scope(partition)?;
            for alias in ["attr", "asp", "e"] {
                let columns = ScopeColumns {
                    visibility: Some(None),
                    ..ScopeColumns::default()
                };
                let predicate = read_scope_sql(alias, &scope, &columns)?;
                readable.sql.push_str(&predicate.sql);
                readable.params.extend(predicate.params);
            }
        }
        Ok(Self {
            store,
            agent,
            readable,
        })
    }

    fn query(&mut self, matching: &str, args: &[Value]) -> Result<Vec<Claim>> {
        let args = [&[self.agent.into()], args, &self.readable.params].concat();
        let rows = self.store.tx.query(
            &format!(
                "{CLAIM} WHERE attr.agent_id=? AND {matching}{}",
                self.readable.sql
            ),
            Params::Positional(&args),
        )?;
        let claims: Vec<Claim> = decode(&rows, &[])?;
        Ok(claims.into_iter().filter(Claim::complete).collect())
    }

    fn active(&mut self, id: Option<&str>) -> Result<Option<Claim>> {
        let Some(id) = id else { return Ok(None) };
        let claims = self.query(&format!("attr.id=? AND {ACTIVE}"), &[id.into()])?;
        Ok(claims.into_iter().next())
    }

    fn inherited_partition(&mut self, pair: [&Claim; 2]) -> Result<DreamingPartition> {
        let agent_id = self.agent;
        let mut labels = BTreeSet::new();
        for claim in pair {
            labels.extend(self.store.write_labels(&CompartmentWriteScope {
                agent_id,
                source_id: claim.source_id.as_deref(),
                parent_compartment: claim.compartment_id,
                ..CompartmentWriteScope::default()
            })?);
        }
        Ok(DreamingPartition {
            agent_id: agent_id.into(),
            compartment_id: self.store.compartment_for(&labels)?,
        })
    }

    fn save(
        &mut self,
        partition: Option<&DreamingPartition>,
        (claim, other): (&Claim, &Claim),
        reason: ContradictionReason,
    ) -> Result<String> {
        let [left, right] = if claim.id < other.id {
            [claim, other]
        } else {
            [other, claim]
        };
        let stored = self.store.strings(
            "SELECT id FROM ontology_contradictions WHERE agent_id=? AND left_attribute_id=? AND right_attribute_id=?",
            &[self.agent.into(), left.id.as_str().into(), right.id.as_str().into()],
            "id",
        )?;
        let id = match stored.into_iter().next() {
            Some(id) => {
                if let Some(partition) = partition {
                    self.store.assert_dreaming_mutation_label(
                        DreamingMutationTable::OntologyContradictions,
                        &id,
                        partition,
                    )?;
                }
                id
            }
            None => self.store.uuid(),
        };
        let partition = match partition {
            Some(partition) => partition.clone(),
            None => self.inherited_partition([left, right])?,
        };
        let text = |value: &Option<String>| Value::from(value.as_deref());
        let mut args: Vec<Value> = vec![
            id.as_str().into(),
            self.agent.into(),
            left.id.as_str().into(),
            right.id.as_str().into(),
            claim.entity_name.as_str().into(),
            claim.aspect_name.as_str().into(),
            reason.name().into(),
            self.store.now.as_str().into(),
            partition.compartment_id.into(),
        ];
        args.extend(claim.slot().map(Value::from));
        for side in [left, right] {
            args.extend([
                side.content.as_str().into(),
                side.confidence.clamp(0.0, 1.0).into(),
                text(&side.scope),
                text(&side.visibility),
                text(&side.source_kind),
                text(&side.source_id),
                text(&side.source_path),
                text(&side.source_root),
                side.evidence()?.into(),
            ]);
        }
        self.store.run(
            "INSERT INTO ontology_contradictions(id,agent_id,left_attribute_id,right_attribute_id,entity_name,aspect_name,reason,
                detected_at,created_at,updated_at,compartment_id,entity_id,aspect_id,group_key,claim_key,
                left_content,left_confidence,left_scope,left_visibility,left_source_kind,left_source_id,left_source_path,left_source_root,left_evidence,
                right_content,right_confidence,right_scope,right_visibility,right_source_kind,right_source_id,right_source_path,right_source_root,right_evidence,
                detector,confidence,status)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,?26,?27,?28,?29,?30,?31,'lexical',1.0,'active')
            ON CONFLICT(id) DO UPDATE SET entity_name=excluded.entity_name,aspect_name=excluded.aspect_name,reason=excluded.reason,
                detected_at=excluded.detected_at,updated_at=excluded.updated_at,compartment_id=excluded.compartment_id,
                entity_id=excluded.entity_id,aspect_id=excluded.aspect_id,group_key=excluded.group_key,claim_key=excluded.claim_key,
                left_content=excluded.left_content,left_confidence=excluded.left_confidence,left_scope=excluded.left_scope,left_visibility=excluded.left_visibility,
                left_source_kind=excluded.left_source_kind,left_source_id=excluded.left_source_id,left_source_path=excluded.left_source_path,left_source_root=excluded.left_source_root,left_evidence=excluded.left_evidence,
                right_content=excluded.right_content,right_confidence=excluded.right_confidence,right_scope=excluded.right_scope,right_visibility=excluded.right_visibility,
                right_source_kind=excluded.right_source_kind,right_source_id=excluded.right_source_id,right_source_path=excluded.right_source_path,right_source_root=excluded.right_source_root,right_evidence=excluded.right_evidence,
                detector=excluded.detector,confidence=excluded.confidence,status='active',resolved_at=NULL,resolution_reason=NULL",
            &args,
        )?;
        self.store.record_semantic_citations(
            SemanticCitationKind::Contradiction,
            &id,
            &partition,
            &[attribute(&left.id), attribute(&right.id)],
        )?;
        Ok(id)
    }
}

pub(super) fn record(
    store: &mut Store<'_, '_>,
    input: &RecordContradictions,
) -> Result<Vec<String>> {
    let partition = input.partition.as_ref();
    let mut claims = Claims::new(store, &input.agent_id, partition)?;
    if let Some(partition) = partition {
        claims
            .store
            .evidence_citation(partition, &attribute(&input.attribute_id))?;
    }
    let candidates = claims.query("attr.id=?", &[input.attribute_id.as_str().into()])?;
    let Some(candidate) = candidates
        .first()
        .filter(|claim| claim.kind != "constraint")
    else {
        return Ok(Vec::new());
    };
    let competing = claims.query(
        &format!("attr.aspect_id=? AND attr.id!=? AND {ACTIVE} AND COALESCE(attr.group_key,'general')=? AND attr.claim_key=? AND COALESCE(attr.kind,'attribute')!='constraint'"),
        &[
            candidate.aspect_id.as_str().into(),
            candidate.id.as_str().into(),
            candidate.group().into(),
            candidate.claim_key.as_str().into(),
        ],
    )?;
    let mut recorded = Vec::new();
    for other in &competing {
        if let Some(reason) = contradiction_risk(&candidate.content, &other.content).reason {
            recorded.push(claims.save(partition, (candidate, other), reason)?);
        }
    }
    Ok(recorded)
}

fn still_contradictory(left: &Claim, right: &Claim) -> bool {
    left.slot() == right.slot()
        && left.kind != "constraint"
        && right.kind != "constraint"
        && contradiction_risk(&left.content, &right.content).detected
}

fn owned(tx: &mut Tx<'_>, agent: &str, id: &str) -> Result<bool> {
    Ok(!tx
        .query(
            "SELECT 1 FROM entity_attributes WHERE id=? AND agent_id=?",
            Params::Positional(&[id.into(), agent.into()]),
        )?
        .is_empty())
}

pub(super) fn reconcile(store: &mut Store<'_, '_>, input: &ReconcileContradictions) -> Result<u32> {
    let agent = input.agent_id.as_str();
    let partition = input.partition.clone().unwrap_or(DreamingPartition {
        agent_id: agent.into(),
        compartment_id: None,
    });
    let mut claims = Claims::new(store, agent, Some(&partition))?;
    let (matching, id) = input.affected.matching();
    let mut args = vec![agent.into(), partition.compartment_id.into()];
    args.extend(id.map(Value::from));
    let rows = claims.store.tx.query(
        &format!("SELECT id,left_attribute_id,right_attribute_id FROM ontology_contradictions WHERE agent_id=?1 AND status='active' AND compartment_id IS ?2{matching}"),
        Params::Positional(&args),
    )?;
    let mut resolved = 0;
    for row in 0..rows.len() {
        let text = |column| rows.value(row, column).and_then(Value::as_str);
        let id = text("id").ok_or(Error::AuthorityChanged)?;
        let sides = [text("left_attribute_id"), text("right_attribute_id")];
        let mut evidence = Vec::new();
        for side in sides.into_iter().flatten() {
            if owned(claims.store.tx, agent, side)? {
                evidence.push(attribute(side));
            }
        }
        claims.store.record_semantic_citations(
            SemanticCitationKind::Contradiction,
            id,
            &partition,
            &evidence,
        )?;
        let reason = match (claims.active(sides[0])?, claims.active(sides[1])?) {
            (Some(left), Some(right)) if still_contradictory(&left, &right) => continue,
            (Some(_), Some(_)) => "claims no longer conflict",
            _ => "one competing claim is no longer active",
        };
        let now = Value::from(claims.store.now.as_str());
        claims.store.run(
            "UPDATE ontology_contradictions SET status='resolved',resolved_at=?1,resolution_reason=?2,updated_at=?1 WHERE id=?3 AND agent_id=?4 AND status='active'",
            &[now, reason.into(), id.into(), agent.into()],
        )?;
        resolved += 1;
    }
    Ok(resolved)
}
