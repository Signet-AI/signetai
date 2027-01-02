use super::{check_lease, invalid, text};
use crate::domain_authority::{Permit, require_writable_agent_in_tx};
use crate::domain_contract::*;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::isolation_admission::{CompartmentWriteScope, classifications_for_write_in_tx};
use crate::{Error, Params, Result, Value};
use sha2::{Digest, Sha256};

const SCRUBBED_THREAD: &str = "t.title='[removed]' AND t.status='archived' AND t.author_session_key IS NULL
    AND t.author_harness IS NULL AND t.source_message_id IS NULL
    AND EXISTS(SELECT 1 FROM agent_purge_progress ap WHERE ap.agent_id=t.author_agent_id AND ap.phase='complete')";

fn recipients_query() -> String {
    format!("WITH participants(agent_id) AS (
        SELECT t.author_agent_id FROM board_posts p JOIN board_threads t ON t.id=p.thread_id WHERE p.id=?1
        UNION SELECT a.author_agent_id FROM board_posts p JOIN board_posts a ON a.thread_id=p.thread_id AND a.seq<=p.seq WHERE p.id=?1
    ) SELECT r.agent_id FROM participants r JOIN board_posts p ON p.id=?1 JOIN board_threads t ON t.id=p.thread_id
    LEFT JOIN agents a ON a.id=r.agent_id LEFT JOIN agents ta ON ta.id=t.author_agent_id
    LEFT JOIN agents pa ON pa.id=p.author_agent_id
    WHERE trim(r.agent_id)<>''
    AND NOT EXISTS(SELECT 1 FROM agent_write_fence f WHERE f.agent_id IN (r.agent_id,p.author_agent_id))
    AND (a.id IS NULL OR a.read_policy='shared' OR r.agent_id=p.author_agent_id OR (a.read_policy='group' AND a.policy_group=pa.policy_group))
    AND ((NOT EXISTS(SELECT 1 FROM agent_write_fence f WHERE f.agent_id=t.author_agent_id)
          AND (a.id IS NULL OR a.read_policy='shared' OR r.agent_id=t.author_agent_id OR (a.read_policy='group' AND a.policy_group=ta.policy_group)))
         OR (({SCRUBBED_THREAD}) AND EXISTS(SELECT 1 FROM board_projection_recipients br WHERE br.post_id=p.id AND br.recipient_agent_id=r.agent_id)))")
}

fn witness<'a>(permit: &'a Permit<'_>) -> Result<&'a LeaseWitness> {
    match permit.continuation() {
        Some(DomainContinuation::Board { lease }) => Ok(lease),
        _ => Err(Error::AuthorityChanged),
    }
}

fn recipients(tx: &mut Tx<'_>, post: &str, query: &str, extra: &[Value]) -> Result<Vec<String>> {
    let mut params = vec![post.into()];
    params.extend_from_slice(extra);
    let rows = tx.query(
        &format!("{} {query}", recipients_query()),
        Params::Positional(&params),
    )?;
    Ok((0..rows.len())
        .filter_map(|i| {
            rows.value(i, "agent_id")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .collect())
}

fn load(tx: &mut Tx<'_>, id: &str) -> Result<BoardLease> {
    let row = tx.query(
        "SELECT p.thread_id,p.author_agent_id,p.author_session_key,p.author_harness,p.author_user_id,p.author_credential,
         p.body,p.reply_to_post_id,p.created_at,p.lease_token,p.lease_generation,t.topic_slug,t.title,t.source_message_id
         FROM board_posts p JOIN board_threads t ON t.id=p.thread_id WHERE p.id=? AND p.projected_at IS NULL",
        Params::Positional(&[id.into()]),
    )?;
    let required = |name| text(&row, name).ok_or(Error::AuthorityChanged);
    let thread_id = required("thread_id")?;
    let agent_id = required("author_agent_id")?;
    let session_key = text(&row, "author_session_key");
    let harness = text(&row, "author_harness");
    let created = required("created_at")?;
    let topic = required("topic_slug")?;
    let title = required("title")?;
    let reply_to_post_id = text(&row, "reply_to_post_id");
    let source_message_id = text(&row, "source_message_id");
    let generation = row
        .first("lease_generation")
        .and_then(Value::as_i64)
        .and_then(|n| u64::try_from(n).ok())
        .ok_or(Error::AuthorityChanged)?;
    let author_line = match &session_key {
        Some(session) => format!("{agent_id} (session {session})"),
        None => agent_id.clone(),
    };
    let via = harness
        .as_ref()
        .map(|name| format!(" via {name}"))
        .unwrap_or_default();
    let mut content = format!(
        "# Message board post in {topic}: {title}\n\n- Thread: {thread_id}\n- Post: {id}\n- Author: {author_line}{via}\n- Posted: {created}"
    );
    let tags = tx.query(
        "SELECT tag FROM board_thread_tags WHERE thread_id=? ORDER BY tag LIMIT 32",
        Params::Positional(&[thread_id.as_str().into()]),
    )?;
    if !tags.is_empty() {
        let tags = (0..tags.len())
            .filter_map(|i| tags.value(i, "tag").and_then(Value::as_str))
            .collect::<Vec<_>>();
        content.push_str(&format!("\n- Tags: {}", tags.join(", ")));
    }
    if let Some(reply) = &reply_to_post_id {
        content.push_str(&format!("\n- In reply to post: {reply}"));
    }
    if let Some(source) = &source_message_id {
        content.push_str(&format!("\n- Promoted from direct message: {source}"));
    }
    content.push_str("\n\n");
    content.push_str(&required("body")?);
    let parent = format!("signet-board://thread/{thread_id}");
    let source_path = format!("{parent}/post/{id}");
    let pending = recipients(
        tx,
        id,
        "AND NOT EXISTS(SELECT 1 FROM board_projection_recipients br JOIN memory_artifacts ma ON ma.source_path=br.artifact_id AND ma.agent_id=br.recipient_agent_id AND ma.source_kind='board_post' AND ma.is_deleted=0 WHERE br.post_id=?1 AND br.recipient_agent_id=r.agent_id) ORDER BY r.agent_id LIMIT 32",
        &[],
    )?;
    Ok(BoardLease {
        lease: LeaseWitness {
            job_id: id.into(),
            lease_token: required("lease_token")?,
            generation,
            target_id: thread_id.clone(),
        },
        scope: DomainScope {
            agent_id: agent_id.clone(),
            project: None,
            compartment_id: None,
            session_key: session_key.clone(),
        },
        artifact: BoardArtifact {
            author: DomainWriteAuthor {
                user_id: text(&row, "author_user_id"),
                credential: text(&row, "author_credential").unwrap_or_else(|| "system".into()),
            },
            source_path,
            source_parent_path: parent,
            source_external_id: id.into(),
            source_mtime_ms: chrono::DateTime::parse_from_rfc3339(&created)
                .map_err(|_| invalid("Invalid board post timestamp"))?
                .timestamp_millis() as f64,
            captured_at: created,
            content,
            source_meta: BoardArtifactMeta {
                thread_id,
                post_id: id.into(),
                topic,
                author_agent_id: agent_id,
                author_session_key: session_key,
                author_harness: harness,
                reply_to_post_id,
                source_message_id,
            },
        },
        recipients: pending,
    })
}

pub(super) fn cancel(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &BoardProjectionDeletion,
) -> Result<ChangedRows> {
    let scope = permit.scope()?;
    let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
    if !authority.has(crate::isolation_contract::IsolationPermission::Admin)
        || authority.bound_agent_id().is_some()
        || authority.allowed_projects().is_some()
        || scope.project.is_some()
        || scope.compartment_id.is_some()
        || scope.session_key.is_some()
    {
        return Err(Error::AuthorityChanged);
    }
    if input.post_ids.len() > 5000
        || input
            .post_ids
            .iter()
            .any(|id| id.is_empty() || id.len() > 4096)
    {
        return Err(invalid("Invalid board cancellation batch"));
    }
    let ids = serde_json::to_string(&input.post_ids)
        .map_err(|_| invalid("Invalid board cancellation batch"))?;
    let thread = input.thread_id.as_str();
    let allowed=tx.query(
        "SELECT 1 FROM board_threads t WHERE t.id=?1 AND t.author_agent_id=?2 AND NOT EXISTS(
         SELECT 1 FROM json_each(?3) j WHERE NOT EXISTS(SELECT 1 FROM board_posts p WHERE p.id=j.value AND p.thread_id=t.id))",
        Params::Positional(&[thread.into(),scope.agent_id.as_str().into(),ids.as_str().into()]),
    )?;
    if allowed.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    let parent = format!("signet-board://thread/{thread}");
    let rows=tx.query(
        "UPDATE board_posts SET lease_token=NULL,lease_expires_at=NULL,settled_request_id=NULL,lease_generation=lease_generation+1,projected_at=?1
         WHERE thread_id=?2 AND id IN (SELECT value FROM json_each(?3)) RETURNING id",
        Params::Positional(&[permit.now().into(),thread.into(),ids.as_str().into()]),
    )?;
    tx.execute(
        "DELETE FROM board_projection_recipients WHERE post_id IN (SELECT value FROM json_each(?))",
        Params::Positional(&[ids.as_str().into()]),
    )?;
    tx.execute("DELETE FROM memory_artifacts WHERE source_kind='board_post' AND source_parent_path=? AND source_external_id IN (SELECT value FROM json_each(?))",Params::Positional(&[parent.into(),ids.into()]))?;
    Ok(ChangedRows {
        changed: u32::try_from(rows.len()).map_err(|_| invalid("Invalid cancellation count"))?,
    })
}

pub(super) fn authorize_lease(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &LeaseBoardProjectionPayload,
) -> Result<()> {
    check_lease(&payload.lease, permit.now())
}

pub(super) fn lease(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &LeaseBoardProjectionPayload,
) -> Result<Option<BoardLease>> {
    let scope = permit.scope_or_workspace()?;
    let row=tx.query(
        &format!("UPDATE board_posts SET lease_token=?1,lease_expires_at=?2,lease_generation=lease_generation+1,settled_request_id=NULL,projection_attempts=projection_attempts+1
         WHERE id=(SELECT p.id FROM board_posts p JOIN board_threads t ON t.id=p.thread_id WHERE p.projected_at IS NULL AND p.lease_token IS NULL
         AND (p.projection_next_attempt_at IS NULL OR p.projection_next_attempt_at<=?3)
         AND (?4 IS NULL OR (p.author_agent_id=?4 AND p.author_session_key IS ?5 AND ?6 IS NULL AND ?7 IS NULL))
         AND length(trim(p.author_agent_id))>0
         AND NOT EXISTS(SELECT 1 FROM agent_write_fence f WHERE f.agent_id=p.author_agent_id)
         AND (NOT EXISTS(SELECT 1 FROM agent_write_fence f WHERE f.agent_id=t.author_agent_id) OR ({SCRUBBED_THREAD}))
         ORDER BY p.projection_next_attempt_at,p.created_at,p.id LIMIT 1) RETURNING id"),
        Params::Positional(&[payload.lease.token.as_str().into(),payload.lease.expires_at.as_str().into(),permit.now().into(),scope.map(|v|v.agent_id.as_str()).into(),scope.and_then(|v|v.session_key.as_deref()).into(),scope.and_then(|v|v.project.as_deref()).into(),scope.and_then(|v|v.compartment_id).into()]),
    )?;
    text(&row, "id").map(|id| load(tx, &id)).transpose()
}

pub(super) fn rehydrate(tx: &mut Tx<'_>, permit: &Permit) -> Result<Option<BoardLease>> {
    load(tx, &witness(permit)?.job_id).map(Some)
}

pub(super) fn authorize_recipient(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &ApplyBoardRecipientPayload,
) -> Result<()> {
    let witness = witness(permit)?;
    let canonical = load(tx, &witness.job_id)?;
    let actual =
        serde_json::to_value(&payload.artifact).map_err(|_| invalid("Invalid board artifact"))?;
    let expected = serde_json::to_value(&canonical.artifact)
        .map_err(|_| invalid("Invalid canonical board artifact"))?;
    if expected != actual
        || recipients(
            tx,
            &witness.job_id,
            "AND r.agent_id=?2",
            &[payload.recipient_agent_id.as_str().into()],
        )?
        .is_empty()
    {
        return Err(Error::AuthorityChanged);
    }
    require_writable_agent_in_tx(
        tx,
        &DomainScope {
            agent_id: payload.recipient_agent_id.clone(),
            project: None,
            compartment_id: None,
            session_key: None,
        },
    )
}

fn session_token(agent: &str, session: &str) -> String {
    const ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
    let digest = Sha256::digest(format!("{agent}:{session}"));
    let mut result = String::with_capacity(16);
    let mut buffer = 0u16;
    let mut bits = 0;
    for byte in digest.iter().take(10) {
        buffer = (buffer << 8) | u16::from(*byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            result.push(char::from(ALPHABET[usize::from((buffer >> bits) & 31)]));
        }
    }
    result
}

pub(super) fn apply(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &ApplyBoardRecipientPayload,
) -> Result<ChangedRows> {
    let id = &witness(permit)?.job_id;
    let artifact = &payload.artifact;
    let agent = payload.recipient_agent_id.as_str();
    let session = format!("native:signet-board:{}", artifact.source_path);
    let labels = classifications_for_write_in_tx(
        tx,
        &CompartmentWriteScope {
            agent_id: agent,
            session_key: Some("native:signet-board"),
            ..CompartmentWriteScope::default()
        },
    )?;
    let compartment = tx.compartment_for(&labels, permit.now())?;
    let hash = format!(
        "{:x}",
        Sha256::digest(artifact.content.trim().replace("\r\n", "\n"))
    );
    let meta = serde_json::to_string(&artifact.source_meta)
        .map_err(|_| invalid("Invalid board metadata"))?;
    let now = permit.now();
    let rows=tx.query(
        "INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_key,session_token,harness,captured_at,started_at,ended_at,source_node_id,memory_sentence,memory_sentence_quality,content,updated_at,source_mtime_ms,source_external_id,source_parent_path,source_meta_json,author_user_id,compartment_id)
         VALUES(?1,?2,?3,'board_post',?4,'native:signet-board',?5,'signet-board',?6,?6,?6,'native-memory-bridge',?7,'fallback',?8,?9,?10,?11,?12,?13,?14,?15)
         ON CONFLICT(agent_id,source_path) DO UPDATE SET source_sha256=excluded.source_sha256,content=excluded.content,updated_at=excluded.updated_at,is_deleted=0,deleted_at=NULL,compartment_id=excluded.compartment_id
         WHERE memory_artifacts.source_kind='board_post' AND memory_artifacts.source_external_id=excluded.source_external_id
         RETURNING source_path",
        Params::Positional(&[agent.into(),artifact.source_path.as_str().into(),hash.into(),session.as_str().into(),session_token(agent,&session).into(),artifact.captured_at.as_str().into(),format!("Indexed signet-board native memory from {id}.").into(),artifact.content.as_str().into(),now.into(),Value::Real(artifact.source_mtime_ms),id.as_str().into(),artifact.source_parent_path.as_str().into(),meta.into(),artifact.author.user_id.as_deref().into(),compartment.into()]),
    )?;
    if rows.is_empty() {
        return Err(Error::AuthorityChanged);
    }
    let receipt = [
        id.as_str().into(),
        agent.into(),
        artifact.source_path.as_str().into(),
        i64::try_from(witness(permit)?.generation)
            .map_err(|_| Error::AuthorityChanged)?
            .into(),
        now.into(),
    ];
    if tx.execute(
        "UPDATE board_projection_recipients SET artifact_id=?3,generation=?4,completed_at=?5 WHERE post_id=?1 AND recipient_agent_id=?2",
        Params::Positional(&receipt),
    )?.changes == 0 {
        tx.execute(
            "INSERT INTO board_projection_recipients(post_id,recipient_agent_id,artifact_id,generation,completed_at) VALUES(?1,?2,?3,?4,?5)",
            Params::Positional(&receipt),
        )?;
    }
    Ok(ChangedRows { changed: 1 })
}

pub(super) fn authorize_settle(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &SettleBoardProjectionPayload,
) -> Result<()> {
    witness(permit)?;
    if let BoardOutcome::Failed { reason, retry_at } = &payload.outcome {
        if reason.trim().is_empty() || reason.len() > 4096 {
            return Err(invalid("Invalid projection failure reason"));
        }
        chrono::DateTime::parse_from_rfc3339(retry_at)
            .map_err(|_| invalid("Invalid projection retry time"))?;
    }
    Ok(())
}

pub(super) fn settle(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &SettleBoardProjectionPayload,
) -> Result<JobSettlement> {
    let job_id = witness(permit)?.job_id.clone();
    let now = permit.now();
    let (projected_at, next_attempt_at, reason) = match &payload.outcome {
        BoardOutcome::Completed {} => {
            let pending = recipients(
                tx,
                &job_id,
                "AND NOT EXISTS(SELECT 1 FROM board_projection_recipients br JOIN memory_artifacts ma ON ma.source_path=br.artifact_id AND ma.agent_id=br.recipient_agent_id AND ma.source_kind='board_post' AND ma.is_deleted=0 WHERE br.post_id=?1 AND br.recipient_agent_id=r.agent_id) LIMIT 1",
                &[],
            )?;
            (pending.is_empty().then_some(now), None, None)
        }
        BoardOutcome::Failed { reason, .. } => {
            let row = tx.query(
                "SELECT projection_attempts FROM board_posts WHERE id=?",
                Params::Positional(&[job_id.as_str().into()]),
            )?;
            let attempts = super::count(&row, "projection_attempts")?;
            let time = chrono::DateTime::parse_from_rfc3339(now)
                .map_err(|_| invalid("Invalid projection clock"))?;
            let delay = chrono::Duration::seconds(1_i64 << attempts.saturating_sub(1).min(8));
            (
                None,
                Some(
                    (time + delay)
                        .to_utc()
                        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                ),
                Some(reason.clone()),
            )
        }
    };
    tx.execute("UPDATE board_posts SET projected_at=?,projection_next_attempt_at=?,projection_error=?,lease_token=NULL,lease_expires_at=NULL WHERE id=?",
        Params::Positional(&[projected_at.into(),next_attempt_at.as_deref().into(),reason.as_deref().into(),job_id.as_str().into()]))?;
    Ok(JobSettlement {
        job_id,
        status: if projected_at.is_some() {
            DomainJobStatus::Completed
        } else {
            DomainJobStatus::Pending
        },
        next_attempt_at,
        reason,
    })
}

pub(super) fn authorize_recover(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    payload: &RecoverBoardProjectionsPayload,
) -> Result<()> {
    if !(1..=100).contains(&payload.page.limit)
        || payload
            .page
            .cursor
            .as_ref()
            .is_some_and(|cursor| cursor.len() > 4096)
    {
        return Err(invalid("Invalid board recovery page"));
    }
    Ok(())
}

pub(super) fn recover(
    tx: &mut Tx<'_>,
    permit: &Permit,
    payload: &RecoverBoardProjectionsPayload,
) -> Result<DomainProgress> {
    let scope = permit.scope_or_workspace()?;
    let rows=tx.query(
        "UPDATE board_posts SET lease_token=NULL,lease_expires_at=NULL,settled_request_id=NULL,projection_error='Projection lease expired' WHERE id IN (
         SELECT id FROM board_posts WHERE projected_at IS NULL AND lease_token IS NOT NULL AND julianday(lease_expires_at)<=julianday(?1)
         AND (?2 IS NULL OR (author_agent_id=?2 AND author_session_key IS ?3 AND ?4 IS NULL AND ?5 IS NULL))
         AND (?6 IS NULL OR id>?6) ORDER BY id LIMIT ?7) RETURNING id",
        Params::Positional(&[permit.now().into(),scope.map(|v|v.agent_id.as_str()).into(),scope.and_then(|v|v.session_key.as_deref()).into(),scope.and_then(|v|v.project.as_deref()).into(),scope.and_then(|v|v.compartment_id).into(),payload.page.cursor.as_deref().into(),i64::from(payload.page.limit).into()]),
    )?;
    let changed = u32::try_from(rows.len()).map_err(|_| invalid("Invalid recovery count"))?;
    let complete = changed < payload.page.limit;
    let cursor = (!complete)
        .then(|| {
            (0..rows.len())
                .filter_map(|i| rows.value(i, "id").and_then(Value::as_str))
                .max()
                .map(str::to_owned)
        })
        .flatten();
    Ok(DomainProgress {
        changed,
        cursor,
        complete,
    })
}
