use super::{ReviewSourceClaims, SourceChange, json};
use crate::isolation_classifications::Store;
use crate::isolation_content::decode;
use crate::memory_heads::evidence::{source_origin, trim};
use crate::memory_heads::quotes::includes;
use crate::memory_heads::{ecmascript_space, transcript_json};
use crate::{Error, Params, Result};
use serde::Deserialize;
use sha2::{Digest, Sha256};

const CITING: &str = "SELECT attr.id,attr.aspect_id,attr.claim_key,attr.proposal_evidence,asp.entity_id,attr.source_path,attr.compartment_id
    FROM entity_attributes attr LEFT JOIN entity_aspects asp ON asp.id=attr.aspect_id
    WHERE attr.agent_id=?1 AND attr.source_id=?2 AND attr.source_path IS NOT NULL
    AND attr.source_root='dreaming' AND COALESCE(attr.status,'active')='active'";
const MISSING: &str = " AND NOT EXISTS(SELECT 1 FROM memory_artifacts artifact WHERE artifact.agent_id=?1 AND artifact.source_id=?2
    AND COALESCE(artifact.is_deleted,0)=0 AND artifact.source_path=attr.source_path)";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CitingClaim {
    id: String,
    aspect_id: Option<String>,
    claim_key: Option<String>,
    proposal_evidence: Option<String>,
    entity_id: Option<String>,
    source_path: String,
    compartment_id: Option<i64>,
}

fn collapse(text: &str) -> String {
    text.split(ecmascript_space)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn still_states(
    store: &mut Store<'_, '_>,
    input: &ReviewSourceClaims,
    claim: &CitingClaim,
    content: &str,
    collapsed: &str,
) -> Result<bool> {
    let Some(document) = claim
        .proposal_evidence
        .as_deref()
        .and_then(transcript_json::parse)
    else {
        return Ok(false);
    };
    let Some(items) = document.root().array() else {
        return Ok(false);
    };
    let path = claim
        .source_path
        .replace(transcript_json::SURROGATE, transcript_json::ESCAPED);
    let path = path.as_str();
    let mut quoted = false;
    for item in items {
        let text = |key| item.get(key).and_then(|value| value.text());
        let Some(quote) = text("quote").map(trim).filter(|quote| !quote.is_empty()) else {
            continue;
        };
        let names =
            |key, prefix| text(key).and_then(|text| text.strip_prefix(prefix)) == Some(path);
        let cites = names("source_path", "")
            || names("source_ref", "artifact:")
            || match item.get("source_ref").and_then(|value| value.decoded()) {
                None => false,
                Some(reference) => source_origin(store.tx, &input.agent_id, &reference)?
                    .is_some_and(|origin| {
                        origin.path.as_deref() == Some(claim.source_path.as_str())
                            && origin.entry == input.source_id
                    }),
            };
        if !cites {
            continue;
        }
        if !includes(content, true, quote) && !includes(collapsed, true, &collapse(quote)) {
            return Ok(false);
        }
        quoted = true;
    }
    Ok(quoted)
}

fn flag(
    store: &mut Store<'_, '_>,
    agent: &str,
    claim: &CitingClaim,
    reason: &str,
    revision: Option<&str>,
) -> Result<()> {
    let source = format!("artifact:{}", claim.source_path);
    let details = [
        ("attributeId", Some(claim.id.as_str())),
        ("aspectId", claim.aspect_id.as_deref()),
        ("entityId", claim.entity_id.as_deref()),
        ("claimKey", claim.claim_key.as_deref()),
        ("sourceRef", Some(source.as_str())),
        ("reason", Some(reason)),
        ("sourceRevision", revision),
    ]
    .into_iter()
    .filter_map(|(key, value)| Some((key, value?)))
    .filter(|(_, value)| !value.is_empty() && value.encode_utf16().count() <= 1_000)
    .map(|(key, value)| Ok(format!("\"{key}\":{}", json(&value)?)))
    .collect::<Result<Vec<_>>>()?
    .join(",");
    let id = store.uuid();
    let attention = store.strings(
        "INSERT INTO dreaming_attention(id,agent_id,kind,subject_ref,details_json,priority,compartment_id) VALUES(?1,?2,'contested_claim',?3,?4,60,?5)
        ON CONFLICT(agent_id,kind,subject_ref,COALESCE(compartment_id,0)) DO UPDATE SET
            details_json=excluded.details_json,priority=MAX(dreaming_attention.priority,excluded.priority),
            generation=dreaming_attention.generation+(dreaming_attention.details_json<>excluded.details_json),
            resolved_at=CASE WHEN dreaming_attention.details_json=excluded.details_json THEN dreaming_attention.resolved_at END,
            resolved_by_pass_id=CASE WHEN dreaming_attention.details_json=excluded.details_json THEN dreaming_attention.resolved_by_pass_id END
        RETURNING id",
        &[
            id.into(),
            agent.into(),
            format!("attribute:{}", claim.id).into(),
            format!("{{{details}}}").into(),
            claim.compartment_id.into(),
        ],
        "id",
    )?;
    for id in attention {
        store.run(
            "INSERT INTO evidence_citations(derived_kind,derived_id,agent_id,evidence_kind,evidence_id) VALUES('attention',?,?,'attribute',?) ON CONFLICT DO NOTHING",
            &[id.into(), agent.into(), claim.id.as_str().into()],
        )?;
    }
    Ok(())
}

pub(super) fn review(store: &mut Store<'_, '_>, input: &ReviewSourceClaims) -> Result<u32> {
    let (matching, path) = match &input.change {
        SourceChange::Revised { path, .. } | SourceChange::Removed { path } => {
            (" AND attr.source_path=?3", Some(path))
        }
        SourceChange::Reimported {} => (MISSING, None),
    };
    let mut args = vec![
        input.agent_id.as_str().into(),
        input.source_id.as_str().into(),
    ];
    args.extend(path.map(|path| path.as_str().into()));
    let rows = store
        .tx
        .query(&format!("{CITING}{matching}"), Params::Positional(&args))?;
    let claims: Vec<CitingClaim> = decode(&rows, &[])?;
    let SourceChange::Revised { content_json, .. } = &input.change else {
        for claim in &claims {
            flag(store, &input.agent_id, claim, "source_removed", None)?;
        }
        return Ok(claims.len() as u32);
    };
    if claims.is_empty() {
        return Ok(0);
    }
    let document = transcript_json::parse(content_json);
    let source = document.as_ref().map(|document| document.root());
    let (Some(content), Some(plain)) = (
        source.and_then(|source| source.text()),
        source.and_then(|source| source.decoded()),
    ) else {
        return Err(Error::Invalid(
            "Source content must be a JSON string".into(),
        ));
    };
    let collapsed = collapse(content);
    let digest = format!("{:x}", Sha256::digest(plain.as_bytes()));
    let mut flagged = 0;
    for claim in &claims {
        if !still_states(store, input, claim, content, &collapsed)? {
            let revision = Some(&digest[..16]);
            flag(store, &input.agent_id, claim, "source_changed", revision)?;
            flagged += 1;
        }
    }
    Ok(flagged)
}
