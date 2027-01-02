use super::{RecallItem, agent, json};
use crate::domain_authority::Permit;
use crate::executor::Tx;
use crate::isolation_admission::{CompartmentWriteScope, classifications_for_write_in_tx};
use crate::{Error, Params, Result, Value};
use std::collections::{BTreeMap, BTreeSet};

const MAX_SAFE_ROWID: i64 = 9_007_199_254_740_991;
const EVIDENCE: &str = "SELECT h.result_id,h.kind,h.evidence_id,h.agent_id,h.memory_id,
  (SELECT json_group_array(classification_id) FROM compartment_members WHERE compartment_id=h.compartment_id) AS labels
 FROM (
  SELECT m.id AS result_id,'memory' AS kind,m.id AS evidence_id,m.agent_id,m.compartment_id,m.id AS memory_id
    FROM memories m WHERE m.id IN (SELECT value FROM json_each(?2))
  UNION ALL SELECT 'ontology-claim:'||a.id,'attribute',a.id,a.agent_id,a.compartment_id,a.memory_id
    FROM entity_attributes a WHERE a.id IN (SELECT value FROM json_each(?3))
  UNION ALL SELECT 'transcript:'||t.session_key,'transcript',t.session_key,t.agent_id,t.compartment_id,NULL
    FROM session_transcripts t WHERE t.agent_id=?1 AND t.session_key IN (SELECT value FROM json_each(?4))
  UNION ALL SELECT 'transcript:'||r.session_id,'artifact',r.source_path,r.agent_id,r.compartment_id,NULL
    FROM memory_artifacts r WHERE ?4<>'[]' AND r.agent_id=?1 AND r.source_kind='transcript' AND r.session_id IN (SELECT value FROM json_each(?4))
  UNION ALL SELECT 'native-artifact:'||r.rowid,'artifact',r.source_path,r.agent_id,r.compartment_id,NULL
    FROM memory_artifacts r WHERE r.rowid IN (SELECT value FROM json_each(?5))
  UNION ALL SELECT 'source-chunk:'||e.id,NULL,e.source_id,e.agent_id,e.compartment_id,NULL
    FROM embeddings e WHERE e.id IN (SELECT value FROM json_each(?6))
  UNION ALL SELECT 'source-chunk:'||e.id,'artifact',r.source_path,r.agent_id,r.compartment_id,NULL
    FROM embeddings e JOIN memory_artifacts r ON r.agent_id=e.agent_id AND r.source_path=e.source_id
    WHERE e.id IN (SELECT value FROM json_each(?6))
  UNION ALL SELECT 'constructed:'||n.name,NULL,NULL,n.agent_id,n.compartment_id,NULL
    FROM entities n WHERE ?7<>'[]' AND n.agent_id=?1 AND n.name IN (SELECT value FROM json_each(?7))
  UNION ALL SELECT json_extract(i.value,'$.id'),NULL,NULL,NULL,c.value,NULL
    FROM json_each(?8) i CROSS JOIN json_each(i.value,'$.readProvenance.compartmentIds') c
  UNION ALL SELECT json_extract(i.value,'$.id'),'attribute',a.id,a.agent_id,a.compartment_id,a.memory_id
    FROM json_each(?8) i CROSS JOIN json_each(i.value,'$.readProvenance.attributeIds') refs JOIN entity_attributes a ON a.id=refs.value
  UNION ALL SELECT json_extract(i.value,'$.id'),'artifact',r.source_path,r.agent_id,r.compartment_id,NULL
    FROM json_each(?8) i CROSS JOIN json_each(i.value,'$.readProvenance.artifactKeys') k
    JOIN memory_artifacts r ON r.agent_id=json_extract(k.value,'$.agentId') AND r.source_path=json_extract(k.value,'$.sourcePath')
 ) h";

type Citation = (String, String);

#[derive(Default, Clone)]
struct Support {
    labels: BTreeSet<String>,
    citations: BTreeSet<Citation>,
}

impl Support {
    fn extend(&mut self, other: Support) {
        self.labels.extend(other.labels);
        self.citations.extend(other.citations);
    }
}

pub(super) struct Evidence {
    base: BTreeSet<String>,
    results: BTreeMap<String, Support>,
}

fn suffixes<'a>(ids: &BTreeSet<&'a str>, prefix: &str) -> Vec<&'a str> {
    ids.iter()
        .filter_map(|id| id.strip_prefix(prefix))
        .filter(|id| !id.is_empty())
        .collect()
}

fn source_ids(item: &RecallItem) -> &[String] {
    item.read_provenance
        .as_ref()
        .and_then(|read| read.result_ids.as_deref())
        .unwrap_or_default()
}

fn bound_transcript(item: &RecallItem) -> bool {
    item.id.starts_with("transcript:")
        && item.read_provenance.as_ref().is_some_and(|read| {
            read.result_ids.as_ref().is_some_and(|ids| !ids.is_empty())
                || read
                    .artifact_keys
                    .as_ref()
                    .is_some_and(|keys| !keys.is_empty())
        })
}

impl Evidence {
    pub(super) fn resolve(
        tx: &mut Tx<'_>,
        permit: &Permit<'_>,
        session_key: Option<&str>,
        items: &[RecallItem],
    ) -> Result<Self> {
        let agent_id = agent(permit)?;
        let writer = CompartmentWriteScope {
            agent_id,
            principal_user_id: permit
                .principal()
                .and_then(|authority| authority.audience_user()),
            ..CompartmentWriteScope::default()
        };
        let ids: BTreeSet<&str> = items
            .iter()
            .flat_map(|item| {
                std::iter::once(item.id.as_str()).chain(source_ids(item).iter().map(String::as_str))
            })
            .collect();
        let bound: BTreeSet<&str> = items
            .iter()
            .filter(|item| bound_transcript(item))
            .map(|item| item.id.as_str())
            .collect();
        let rowids: Vec<i64> = suffixes(&ids, "native-artifact:")
            .into_iter()
            .filter(|id| id.bytes().all(|byte| byte.is_ascii_digit()))
            .filter_map(|id| id.parse().ok())
            .filter(|id| *id <= MAX_SAFE_ROWID)
            .collect();
        let rows = tx.query(
            EVIDENCE,
            Params::Positional(&[
                agent_id.into(),
                json(&ids)?,
                json(&suffixes(&ids, "ontology-claim:"))?,
                json(&suffixes(
                    &ids.difference(&bound).copied().collect(),
                    "transcript:",
                ))?,
                json(&rowids)?,
                json(&suffixes(&ids, "source-chunk:"))?,
                json(&suffixes(&ids, "constructed:"))?,
                json(&items)?,
            ]),
        )?;
        let mut results = BTreeMap::<String, Support>::new();
        for row in 0..rows.len() {
            let text = |name| rows.value(row, name).and_then(Value::as_str);
            let Some(result_id) = text("result_id") else {
                continue;
            };
            let labels: Vec<String> = serde_json::from_str(text("labels").unwrap_or("[]"))
                .map_err(|error| Error::Invalid(error.to_string()))?;
            let support = results.entry(result_id.to_owned()).or_default();
            support.labels.extend(labels);
            let (kind, evidence_id) = (text("kind"), text("evidence_id"));
            let Some(owner) = text("agent_id") else {
                continue;
            };
            support.labels.extend(classifications_for_write_in_tx(
                tx,
                &CompartmentWriteScope {
                    agent_id: owner,
                    memory_id: text("memory_id"),
                    session_key: evidence_id.filter(|_| kind == Some("transcript")),
                    source_id: evidence_id.filter(|_| {
                        matches!(kind, Some("artifact" | "transcript"))
                            || result_id.starts_with("source-chunk:")
                    }),
                    ..writer
                },
            )?);
            if let (Some(kind), Some(id)) = (kind, evidence_id)
                && owner == agent_id
            {
                support.citations.insert((kind.into(), id.into()));
            }
        }
        for item in items {
            let mut support = results.get(&item.id).cloned().unwrap_or_default();
            for id in source_ids(item) {
                support.extend(results.get(id).cloned().unwrap_or_default());
            }
            results.insert(item.id.clone(), support);
        }
        let base = classifications_for_write_in_tx(
            tx,
            &CompartmentWriteScope {
                session_key: session_key.and_then(|key| key.split('\0').next()),
                ..writer
            },
        )?;
        Ok(Self {
            base: base.into_iter().collect(),
            results,
        })
    }

    pub(super) fn compartment(
        &self,
        tx: &mut Tx<'_>,
        ids: &[&str],
        now: &str,
    ) -> Result<Option<i64>> {
        let labels: BTreeSet<&String> = ids
            .iter()
            .filter_map(|id| self.results.get(*id))
            .flat_map(|support| &support.labels)
            .chain(&self.base)
            .collect();
        tx.compartment_for(&labels.into_iter().cloned().collect::<Vec<_>>(), now)
    }

    pub(super) fn cite(
        &self,
        tx: &mut Tx<'_>,
        agent_id: &str,
        derived_id: &str,
        ids: &[&str],
    ) -> Result<()> {
        let citations: BTreeSet<&Citation> = ids
            .iter()
            .filter_map(|id| self.results.get(*id))
            .flat_map(|support| &support.citations)
            .collect();
        for (kind, id) in citations {
            tx.execute(
                "INSERT OR IGNORE INTO evidence_citations(derived_kind,derived_id,agent_id,evidence_kind,evidence_id) VALUES('telemetry',?,?,?,?)",
                Params::Positional(&[
                    derived_id.into(),
                    agent_id.into(),
                    kind.as_str().into(),
                    id.as_str().into(),
                ]),
            )?;
        }
        Ok(())
    }
}
