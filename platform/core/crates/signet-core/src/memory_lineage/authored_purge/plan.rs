use super::{
    Admission, Error, Params, Permit, PurgeAuthoredMemoryPagePayload, Result, Tx, Value, visibility,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub(super) const SELECT_LIMIT: usize = 1000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Kind {
    Cold,
    Memory,
    Document,
    Artifact,
    Summary,
    Transcript,
    Claim,
}

impl Kind {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Cold => "cold",
            Self::Memory => "memory",
            Self::Document => "document",
            Self::Artifact => "artifact",
            Self::Summary => "summary",
            Self::Transcript => "transcript",
            Self::Claim => "ontology_claim",
        }
    }
    fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "cold" => Self::Cold,
            "memory" => Self::Memory,
            "document" => Self::Document,
            "artifact" => Self::Artifact,
            "summary" => Self::Summary,
            "transcript" => Self::Transcript,
            "ontology_claim" | "claim" | "attribute" => Self::Claim,
            _ => return None,
        })
    }
    pub(super) fn table(self) -> (&'static str, &'static str) {
        match self {
            Self::Cold => ("memories_cold", "archive_id"),
            Self::Memory => ("memories", "id"),
            Self::Document => ("documents", "id"),
            Self::Artifact => ("memory_artifacts", "source_path"),
            Self::Summary => ("session_summaries", "id"),
            Self::Transcript => ("session_transcripts", "session_key"),
            Self::Claim => ("entity_attributes", "id"),
        }
    }
    fn author(self) -> &'static str {
        if self == Self::Transcript {
            "speaker_user_id"
        } else {
            "author_user_id"
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub(super) struct Key {
    pub kind: Kind,
    pub id: String,
    pub agent: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub(super) struct Entry {
    pub key: Key,
    pub project: Option<String>,
    pub compartment: Option<i64>,
    pub version: Option<u64>,
    pub unlink: Vec<Key>,
}

#[derive(Debug, Serialize, Deserialize)]
pub(super) struct Plan {
    pub project: Option<String>,
    pub entries: Vec<Entry>,
    pub hidden: bool,
    pub blocked: bool,
}

const TABLES: &[Kind] = &[
    Kind::Cold,
    Kind::Memory,
    Kind::Document,
    Kind::Artifact,
    Kind::Summary,
    Kind::Transcript,
];

const REACHABLE: &str = "
 roots(kind,id,agent) AS (
   SELECT 'cold',archive_id,agent_id FROM v_cold,ctx WHERE ctx.author IS NULL OR author_user_id=ctx.author
   UNION ALL SELECT 'memory',id,agent_id FROM v_memory,ctx WHERE ctx.author IS NULL OR author_user_id=ctx.author
   UNION ALL SELECT 'document',id,agent_id FROM v_document,ctx WHERE ctx.author IS NULL OR author_user_id=ctx.author
   UNION ALL SELECT 'artifact',source_path,agent_id FROM v_artifact,ctx WHERE ctx.author IS NULL OR author_user_id=ctx.author OR
     (source_kind IN ('transcript','summary','compaction','manifest') AND EXISTS(SELECT 1 FROM v_transcript t WHERE t.agent_id=v_artifact.agent_id AND t.speaker_user_id=ctx.author AND COALESCE(NULLIF(v_artifact.session_key,''),v_artifact.session_id) IN (t.session_key,'session:'||t.session_key)))
   UNION ALL SELECT 'summary',id,agent_id FROM v_summary,ctx WHERE ctx.author IS NULL OR author_user_id=ctx.author OR
     EXISTS(SELECT 1 FROM v_transcript t WHERE t.agent_id=v_summary.agent_id AND t.speaker_user_id=ctx.author AND v_summary.session_key IN (t.session_key,'session:'||t.session_key))
   UNION ALL SELECT 'transcript',session_key,agent_id FROM v_transcript,ctx WHERE ctx.author IS NULL OR speaker_user_id=ctx.author
   UNION ALL SELECT CASE target_kind WHEN 'session' THEN 'transcript' ELSE target_kind END,target_id,agent_id FROM audit_events,ctx
      WHERE action IN ('session.purged','summary.purged','memory.purged','artifact.purged') AND json_extract(detail_json,'$.jobId')=ctx.job
        AND json_extract(detail_json,'$.offboardUserId')=ctx.author
   LIMIT 1001
 ),
 affected(kind,id,agent) AS (
   SELECT kind,id,agent FROM roots
   UNION SELECT 'memory',c.memory_id,c.agent_id FROM v_cold c JOIN affected p ON p.kind='cold' AND p.id=c.archive_id AND p.agent=c.agent_id WHERE NOT EXISTS(SELECT 1 FROM memories m WHERE m.id=c.memory_id AND m.agent_id=c.agent_id)
   UNION SELECT 'transcript','session:'||p.id,p.agent FROM affected p WHERE p.kind='transcript' AND p.id NOT LIKE 'session:%'
   UNION SELECT 'transcript',substr(p.id,9),p.agent FROM affected p WHERE p.kind='transcript' AND p.id LIKE 'session:%'
   UNION SELECT 'memory',m.id,m.agent_id FROM affected p JOIN document_memories d ON p.kind='document' AND d.document_id=p.id JOIN v_memory m ON m.id=d.memory_id AND m.agent_id=p.agent
   UNION SELECT 'memory',m.id,m.agent_id FROM affected p JOIN derived_memory_sources d ON d.source_kind=p.kind AND d.source_id=p.id AND (p.kind IN ('memory','summary','ontology_claim') OR d.agent_id=p.agent) JOIN v_memory m ON m.id=d.derived_memory_id AND m.agent_id=d.agent_id
   UNION SELECT 'memory',m.id,m.agent_id FROM affected p JOIN aggregate_memory_sources d ON p.kind='memory' AND d.source_memory_id=p.id JOIN v_memory m ON m.id=d.aggregate_memory_id AND m.agent_id=d.agent_id
   UNION SELECT 'memory',m.id,m.agent_id FROM affected p JOIN aggregate_evidence_sources d ON d.source_kind=p.kind AND d.source_id=p.id AND (p.kind IN ('memory','summary','ontology_claim') OR d.agent_id=p.agent) JOIN v_memory m ON m.id=d.aggregate_memory_id AND m.agent_id=d.agent_id
   UNION SELECT 'memory',m.id,m.agent_id FROM affected p JOIN evidence_citations d ON d.evidence_kind=CASE p.kind WHEN 'ontology_claim' THEN 'attribute' ELSE p.kind END AND d.evidence_id=p.id AND (p.kind IN ('memory','summary','ontology_claim') OR d.agent_id=p.agent) JOIN v_memory m ON d.derived_kind='memory' AND m.id=d.derived_id AND m.agent_id=d.agent_id
   UNION SELECT 'memory',m.id,m.agent_id FROM affected p JOIN v_memory m ON p.kind='transcript' AND m.agent_id=p.agent AND m.source_id=p.id WHERE m.type='session_summary' OR m.source_type IN ('transcript','session','session_summary','checkpoint')
   UNION SELECT 'summary',s.id,s.agent_id FROM affected p JOIN session_summary_memories d ON p.kind='memory' AND d.memory_id=p.id JOIN v_summary s ON s.id=d.summary_id
   UNION SELECT 'summary',s.id,s.agent_id FROM affected p JOIN session_summary_children d ON p.kind='summary' AND d.child_id=p.id JOIN v_summary s ON s.id=d.parent_id
   UNION SELECT 'ontology_claim',a.id,a.agent_id FROM affected p JOIN entity_attributes a ON p.kind='memory' AND a.memory_id=p.id AND a.agent_id=p.agent
   LIMIT 1001
 ) SELECT x.kind,x.id,x.agent,
   CASE x.kind WHEN 'memory' THEN m.project WHEN 'summary' THEN s.project WHEN 'document' THEN d.project WHEN 'artifact' THEN a.project WHEN 'cold' THEN c.project END AS project,
   CASE x.kind WHEN 'memory' THEN m.compartment_id WHEN 'summary' THEN s.compartment_id WHEN 'document' THEN d.compartment_id WHEN 'artifact' THEN a.compartment_id WHEN 'cold' THEN c.compartment_id END AS compartment,
   m.version,m.pinned,m.source_type,m.source_id,
   (m.id IS NOT NULL OR s.id IS NOT NULL OR d.id IS NOT NULL OR a.source_path IS NOT NULL OR c.archive_id IS NOT NULL) AS present
 FROM affected x
 LEFT JOIN v_memory m ON x.kind='memory' AND x.id=m.id AND x.agent=m.agent_id
 LEFT JOIN v_summary s ON x.kind='summary' AND x.id=s.id AND x.agent=s.agent_id
 LEFT JOIN v_document d ON x.kind='document' AND x.id=d.id AND x.agent=d.agent_id
 LEFT JOIN v_artifact a ON x.kind='artifact' AND x.id=a.source_path AND x.agent=a.agent_id
 LEFT JOIN v_cold c ON x.kind='cold' AND x.id=c.archive_id AND x.agent=c.agent_id";

const PREMISES: &str = "WITH targets AS (SELECT value AS id FROM json_each(?))
 SELECT derived_memory_id AS id,agent_id,source_kind,source_id FROM derived_memory_sources WHERE derived_memory_id IN (SELECT id FROM targets)
 UNION SELECT aggregate_memory_id,agent_id,source_kind,source_id FROM aggregate_evidence_sources WHERE aggregate_memory_id IN (SELECT id FROM targets)
 UNION SELECT aggregate_memory_id,agent_id,'memory',source_memory_id FROM aggregate_memory_sources WHERE aggregate_memory_id IN (SELECT id FROM targets)
 UNION SELECT derived_id,agent_id,CASE evidence_kind WHEN 'attribute' THEN 'ontology_claim' ELSE evidence_kind END,evidence_id FROM evidence_citations WHERE derived_kind='memory' AND derived_id IN (SELECT id FROM targets)
 LIMIT 4001";

struct Candidate {
    entry: Entry,
    pinned: bool,
    provenance: Option<Key>,
    premises: Vec<Key>,
}

type Affected = BTreeSet<(Kind, String, String)>;
fn identity(key: &Key) -> (Kind, String, String) {
    (
        key.kind,
        key.id.clone(),
        if matches!(
            key.kind,
            Kind::Memory | Kind::Summary | Kind::Claim | Kind::Document
        ) {
            String::new()
        } else {
            key.agent.clone()
        },
    )
}

fn entry_order(candidate: &Entry) -> u8 {
    if !candidate.unlink.is_empty() {
        return 0;
    }
    match candidate.key.kind {
        Kind::Memory => 1,
        Kind::Cold => 2,
        Kind::Summary => 3,
        Kind::Artifact | Kind::Document => 4,
        _ => 5,
    }
}

fn hidden_material(
    tx: &mut Tx<'_>,
    input: &PurgeAuthoredMemoryPagePayload,
    admission: &Admission,
) -> Result<bool> {
    let Some(author) = input
        .author_user_id
        .as_deref()
        .filter(|_| admission.reader.is_some())
    else {
        return Ok(false);
    };
    for &kind in TABLES {
        let (table, _) = kind.table();
        let clause = visibility(
            "r",
            kind,
            admission.reader.as_ref(),
            input.classification_id.as_deref(),
        )?;
        let mut params = vec![author.into()];
        params.extend(clause.params);
        if !tx
            .query(
                &format!(
                    "SELECT 1 FROM {table} r WHERE r.{}=? AND NOT (1=1{}) LIMIT 1",
                    kind.author(),
                    clause.sql
                ),
                Params::Positional(&params),
            )?
            .is_empty()
        {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(super) fn build(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &PurgeAuthoredMemoryPagePayload,
    admission: &Admission,
) -> Result<Plan> {
    let scope = permit.scope()?;
    let mut params = vec![
        input.author_user_id.as_deref().into(),
        admission.job.as_deref().into(),
    ];
    let mut sql = String::from("WITH RECURSIVE ctx(author,job) AS (VALUES(?,?)),");
    for &kind in TABLES {
        let (table, _) = kind.table();
        let clause = visibility(
            "r",
            kind,
            admission.reader.as_ref(),
            input.classification_id.as_deref(),
        )?;
        sql += &format!(
            " v_{} AS NOT MATERIALIZED (SELECT r.* FROM {table} r WHERE 1=1",
            kind.name()
        );
        if admission.reader.is_none() {
            sql += " AND r.agent_id=?";
            params.push(scope.agent_id.as_str().into());
        }
        if let Some(project) = &scope.project {
            sql += " AND r.project IS ?";
            params.push(project.as_str().into());
        }
        if kind == Kind::Cold {
            sql += " AND r.provenance_resolved=1";
        }
        sql += &clause.sql;
        sql += "),";
        params.extend(clause.params);
    }
    sql += REACHABLE;
    let rows = tx.query(&sql, Params::Positional(&params))?;
    if rows.len() > SELECT_LIMIT {
        return Err(Error::LimitExceeded(
            "Authored purge graph exceeds plan limit".into(),
        ));
    }
    let mut candidates = Vec::new();
    let mut affected = Affected::new();
    for index in 0..rows.len() {
        let field = |column| rows.value(index, column).and_then(Value::as_str);
        let kind = field("kind")
            .and_then(Kind::parse)
            .ok_or(Error::AuthorityChanged)?;
        let key = Key {
            kind,
            id: field("id").ok_or(Error::AuthorityChanged)?.into(),
            agent: field("agent").ok_or(Error::AuthorityChanged)?.into(),
        };
        if key.id.len() > 4096 || key.agent.len() > 4096 {
            return Err(Error::LimitExceeded(
                "Authored purge target exceeds plan limit".into(),
            ));
        }
        affected.insert(identity(&key));
        if rows.value(index, "present").and_then(Value::as_i64) != Some(1) {
            continue;
        }
        let provenance = field("source_id")
            .zip(field("source_type"))
            .map(|(id, kind)| Key {
                kind: if matches!(kind, "session" | "session_summary" | "checkpoint") {
                    Kind::Transcript
                } else {
                    Kind::parse(kind).unwrap_or(Kind::Artifact)
                },
                id: id.into(),
                agent: key.agent.clone(),
            });
        candidates.push(Candidate {
            entry: Entry {
                key,
                project: field("project").map(str::to_owned),
                compartment: rows.value(index, "compartment").and_then(Value::as_i64),
                version: rows
                    .value(index, "version")
                    .and_then(Value::as_i64)
                    .and_then(|v| u64::try_from(v).ok()),
                unlink: Vec::new(),
            },
            pinned: rows.value(index, "pinned").and_then(Value::as_i64) == Some(1),
            provenance,
            premises: Vec::new(),
        });
    }
    let ids: Vec<_> = candidates
        .iter()
        .filter(|c| c.entry.key.kind == Kind::Memory)
        .map(|c| c.entry.key.id.as_str())
        .collect();
    let ids = serde_json::to_string(&ids).map_err(|_| Error::AuthorityChanged)?;
    let rows = tx.query(PREMISES, Params::Positional(&[ids.into()]))?;
    if rows.len() > 4000 {
        return Err(Error::LimitExceeded(
            "Too many authored purge premises".into(),
        ));
    }
    let mut premises: BTreeMap<(String, String), Vec<Key>> = BTreeMap::new();
    for index in 0..rows.len() {
        let field = |column| {
            rows.value(index, column)
                .and_then(Value::as_str)
                .ok_or(Error::AuthorityChanged)
        };
        let (id, agent) = (field("id")?, field("agent_id")?);
        let Some(kind) = Kind::parse(field("source_kind")?) else {
            continue;
        };
        premises
            .entry((id.into(), agent.into()))
            .or_default()
            .push(Key {
                kind,
                id: field("source_id")?.into(),
                agent: agent.into(),
            });
    }
    for candidate in &mut candidates {
        let key = &candidate.entry.key;
        if key.kind == Kind::Memory {
            candidate.premises = premises
                .remove(&(key.id.clone(), key.agent.clone()))
                .unwrap_or_default();
        }
    }
    loop {
        let mut changed = false;
        for candidate in &candidates {
            if candidate.premises.is_empty() || !affected.contains(&identity(&candidate.entry.key))
            {
                continue;
            }
            if candidate
                .premises
                .iter()
                .chain(candidate.provenance.as_ref())
                .any(|key| !affected.contains(&identity(key)))
            {
                changed |= affected.remove(&identity(&candidate.entry.key));
            }
        }
        if !changed {
            break;
        }
    }
    let mut blocked = false;
    let mut entries = Vec::new();
    for mut candidate in candidates {
        if affected.contains(&identity(&candidate.entry.key)) {
            blocked |= candidate.pinned;
            entries.push(candidate.entry);
        } else {
            candidate.entry.unlink = candidate
                .premises
                .into_iter()
                .filter(|key| affected.contains(&identity(key)))
                .collect();
            if !candidate.entry.unlink.is_empty() {
                entries.push(candidate.entry);
            }
        }
    }
    entries.sort_by(|a, b| {
        entry_order(a)
            .cmp(&entry_order(b))
            .then(a.key.agent.cmp(&b.key.agent))
            .then(a.key.id.cmp(&b.key.id))
    });
    Ok(Plan {
        project: scope.project.clone(),
        entries,
        hidden: hidden_material(tx, input, admission)?,
        blocked,
    })
}
