use crate::{Error, Params, Result, Value, executor::Tx, maintenance_contract::*};

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    phase: String,
    epoch: u64,
    now: String,
    cutoff: Option<String>,
    after: String,
    lease_job_type: Option<String>,
    lease_run: Option<LeaseRun>,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct LeaseRun {
    id: String,
    previous_request: String,
    audit_identity: String,
    pending: u64,
    dead: u64,
}

fn phase_name(phase: &RecoveryPhase) -> &'static str {
    match phase {
        RecoveryPhase::LeaseRepair => "lease_repair",
        RecoveryPhase::Jobs => "jobs",
        RecoveryPhase::Documents => "documents",
        RecoveryPhase::DeadJobs => "dead_jobs",
        RecoveryPhase::StagingDuplicates => "staging_duplicates",
        RecoveryPhase::DreamingPasses => "dreaming_passes",
        RecoveryPhase::AcpDeliveries => "acp_deliveries",
    }
}

fn table_exists(tx: &mut Tx<'_>, table: &str) -> Result<bool> {
    Ok(!tx
        .query(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
            Params::Positional(&[Value::from(table)]),
        )?
        .is_empty())
}

fn recover_lease(
    tx: &mut Tx<'_>,
    request: &RecoveryStartupStepRequest,
    id: &str,
    job_type: &str,
) -> Result<u64> {
    let rows = tx.query(
        "UPDATE memory_jobs SET
         status=CASE WHEN attempts>=max_attempts THEN 'dead' ELSE 'pending' END,
         leased_at=NULL, lease_token=NULL, lease_expires_at=NULL, settled_request_id=NULL,
         failed_at=CASE WHEN attempts>=max_attempts THEN ? ELSE failed_at END,
         error=CASE WHEN attempts>=max_attempts THEN COALESCE(error,'lease expired before completion') ELSE error END,
         updated_at=?
         WHERE id=? AND job_type=? AND status='leased'
         AND (attempts>=max_attempts OR attempts<max_attempts)
         AND (? IS NULL OR leased_at<?)
         RETURNING status,document_id",
        Params::Positional(&[
            Value::from(request.now.as_str()), Value::from(request.now.as_str()),
            Value::from(id), Value::from(job_type),
            Value::from(request.cutoff.as_deref()), Value::from(request.cutoff.as_deref()),
        ]),
    )?;
    if job_type == "document_ingest"
        && rows.first("status").and_then(Value::as_str) == Some("dead")
        && let Some(document) = rows.first("document_id").and_then(Value::as_str)
    {
        tx.execute(
            "UPDATE documents SET status='failed',
             error=COALESCE(error,'Document ingest lease expired before completion'),updated_at=?
             WHERE id=? AND status!='deleted'",
            Params::Positional(&[Value::from(request.now.as_str()), Value::from(document)]),
        )?;
    }
    Ok(rows.len() as u64)
}

fn apply_row(tx: &mut Tx<'_>, request: &RecoveryStartupStepRequest, id: &str) -> Result<u64> {
    let now = Value::from(request.now.as_str());
    let cutoff = Value::from(request.cutoff.as_deref());
    let identity = Value::from(id);
    let changes = match request.phase {
        RecoveryPhase::LeaseRepair => return Err(Error::Invalid("Lease repair has its own transition".into())),
        RecoveryPhase::Jobs => return recover_lease(tx, request, id, "prospective_index"),
        RecoveryPhase::Documents => return recover_lease(tx, request, id, "document_ingest"),
        RecoveryPhase::DeadJobs => tx.execute(
            "DELETE FROM memory_jobs WHERE id=? AND status='dead' AND created_at<?",
            Params::Positional(&[identity,cutoff]),
        )?,
        RecoveryPhase::StagingDuplicates => {
            let removed = tx.execute(
                "DELETE FROM embeddings_staging WHERE id=? AND EXISTS (
                 SELECT 1 FROM embeddings e WHERE e.content_hash=embeddings_staging.content_hash
                 AND e.source_type=embeddings_staging.source_type AND e.source_id=embeddings_staging.source_id
                 AND e.agent_id IS embeddings_staging.agent_id AND e.compartment_id IS embeddings_staging.compartment_id)",
                Params::Positional(&[identity]),
            )?;
            if removed.changes != 0 {
                let projection = crate::isolation_index_profile::active_index_in_tx(tx)?
                    .bound_projection(&MaintenanceVectorStore::EmbeddingsStaging);
                crate::isolation_shards::delete_projection_vectors_in_tx(
                    tx,
                    &[id.to_owned()],
                    &projection,
                )?;
            }
            removed
        }
        RecoveryPhase::DreamingPasses => tx.execute(
            "UPDATE dreaming_passes SET status='failed',completed_at=datetime(?),
             error='Orphaned by daemon restart (startup recovery)'
             WHERE id=? AND status='running' AND started_at IS NOT NULL
             AND julianday(started_at)<julianday(?)",
            Params::Positional(&[now,identity,cutoff]),
        )?,
        RecoveryPhase::AcpDeliveries => tx.execute(
            "UPDATE cross_agent_messages SET delivery_state='indeterminate',delivery_status='queued',
             delivery_error=CASE WHEN delivery_state='in_flight'
             THEN 'ACP relay interrupted; remote outcome is unknown' ELSE 'ACP relay was queued but never started' END,
             delivery_lease_token=NULL,delivery_lease_expires_at=NULL,delivery_updated_at=?
             WHERE id=? AND delivery_path='acp' AND (
             (delivery_state='in_flight' AND delivery_lease_expires_at<=?)
             OR (delivery_state='pending' AND delivery_updated_at<=?))",
            Params::Positional(&[now.clone(),identity,now,cutoff]),
        )?,
    };
    Ok(changes.changes)
}

pub fn startup_step(
    tx: &mut Tx<'_>,
    request: &RecoveryStartupStepRequest,
) -> Result<RecoveryStartupStepResponse> {
    request.principal.require_workspace()?;
    if request.limit == 0 || request.limit > MAX_PAGE_ROWS {
        return Err(Error::Invalid("Recovery page exceeds row cap".into()));
    }
    let now = chrono::DateTime::parse_from_rfc3339(&request.now)
        .map_err(|_| Error::Invalid("Recovery requires RFC3339 now".into()))?;
    if let Some(cutoff) = &request.cutoff {
        let cutoff = chrono::DateTime::parse_from_rfc3339(cutoff)
            .map_err(|_| Error::Invalid("Recovery requires RFC3339 cutoff".into()))?;
        if cutoff > now {
            return Err(Error::Invalid("Recovery cutoff is after now".into()));
        }
    } else if matches!(
        request.phase,
        RecoveryPhase::DeadJobs | RecoveryPhase::DreamingPasses | RecoveryPhase::AcpDeliveries
    ) {
        return Err(Error::Invalid("Recovery phase requires a cutoff".into()));
    }
    if matches!(request.phase, RecoveryPhase::LeaseRepair) {
        let audit = request
            .lease_audit
            .as_ref()
            .ok_or_else(|| Error::Invalid("Lease repair requires an audit".into()))?;
        if request.cutoff.is_none()
            || audit.actor.trim().is_empty()
            || audit.actor.len() > 200
            || audit.reason.trim().is_empty()
            || audit.reason.len() > 2000
            || !matches!(audit.actor_type.as_str(), "operator" | "agent" | "daemon")
        {
            return Err(Error::Invalid("Invalid lease repair audit".into()));
        }
    } else if request.lease_audit.is_some() || request.lease_job_type.is_some() {
        return Err(Error::Invalid(
            "Lease repair fields require lease_repair phase".into(),
        ));
    }
    let audit_identity = serde_json::to_string(&(&request.principal, &request.lease_audit))
        .map_err(|e| Error::Invalid(e.to_string()))?;
    let mut lease_run = None;
    let after = if let Some(cursor_text) = &request.cursor {
        let cursor = cursor_text;
        if cursor.len() > 8192 {
            return Err(Error::Invalid("Invalid recovery cursor".into()));
        }
        let cursor: Cursor = serde_json::from_str(cursor)
            .map_err(|_| Error::Invalid("Invalid recovery cursor".into()))?;
        if cursor.phase != phase_name(&request.phase)
            || cursor.epoch != request.recovery_epoch
            || cursor.now != request.now
            || cursor.cutoff != request.cutoff
            || cursor.lease_job_type != request.lease_job_type
        {
            return Err(Error::Invalid(
                "Recovery cursor does not match phase, epoch or cutoff".into(),
            ));
        }
        if matches!(request.phase, RecoveryPhase::LeaseRepair) {
            let run = cursor
                .lease_run
                .ok_or_else(|| Error::Invalid("Missing lease repair continuation".into()))?;
            if run.audit_identity != audit_identity {
                return Err(Error::Invalid("Lease repair audit identity changed".into()));
            }
            let receipt = tx.query(
                "SELECT result FROM core_request_results WHERE request_id=? AND op='recovery.startupStep' AND epoch=?",
                Params::Positional(&[run.previous_request.as_str().into(), Value::from(i64::try_from(request.recovery_epoch).map_err(|e| Error::Invalid(e.to_string()))?)]),
            )?;
            let Some(Value::Blob(encoded)) = receipt.first("result") else {
                return Err(Error::Invalid(
                    "Lease repair continuation expired; restart required".into(),
                ));
            };
            let previous: RecoveryStartupStepResponse =
                rmp_serde::from_slice(encoded).map_err(|e| Error::Invalid(e.to_string()))?;
            if previous.cursor.as_deref() != Some(cursor_text.as_str()) {
                return Err(Error::Invalid(
                    "Lease repair continuation does not match committed progress".into(),
                ));
            }
            lease_run = Some(run);
        }
        Some(cursor.after)
    } else {
        None
    };
    if matches!(request.phase, RecoveryPhase::LeaseRepair) && lease_run.is_none() {
        lease_run = Some(LeaseRun {
            id: request.request_id.clone(),
            previous_request: request.request_id.clone(),
            audit_identity,
            pending: 0,
            dead: 0,
        });
    }
    let table = match request.phase {
        RecoveryPhase::LeaseRepair
        | RecoveryPhase::Jobs
        | RecoveryPhase::Documents
        | RecoveryPhase::DeadJobs => "memory_jobs",
        RecoveryPhase::StagingDuplicates => "embeddings_staging",
        RecoveryPhase::DreamingPasses => "dreaming_passes",
        RecoveryPhase::AcpDeliveries => "cross_agent_messages",
    };
    let mut response = RecoveryStartupStepResponse {
        phase: request.phase.clone(),
        cursor: None,
        affected: 0,
        pending: None,
        dead: None,
        complete: true,
    };
    if matches!(
        request.phase,
        RecoveryPhase::StagingDuplicates | RecoveryPhase::DreamingPasses
    ) && !table_exists(tx, table)?
    {
        return Ok(response);
    }
    if matches!(request.phase, RecoveryPhase::StagingDuplicates)
        && table_exists(tx, "embedding_index_state")?
        && tx
            .query(
                "SELECT state FROM embedding_index_state WHERE id=1",
                Params::None,
            )?
            .first("state")
            .and_then(Value::as_str)
            == Some("building")
    {
        response.complete = false;
        return Ok(response);
    }
    let (predicate, mut params) = match request.phase {
        RecoveryPhase::Jobs | RecoveryPhase::Documents => (
            "status='leased' AND job_type=? AND (attempts>=max_attempts OR attempts<max_attempts) AND (? IS NULL OR leased_at<?)",
            vec![
                Value::from(if matches!(request.phase, RecoveryPhase::Jobs) {
                    "prospective_index"
                } else {
                    "document_ingest"
                }),
                Value::from(request.cutoff.as_deref()),
                Value::from(request.cutoff.as_deref()),
            ],
        ),
        RecoveryPhase::LeaseRepair => (
            "status='leased' AND (? IS NULL OR job_type=?) AND leased_at<?",
            vec![
                Value::from(request.lease_job_type.as_deref()),
                Value::from(request.lease_job_type.as_deref()),
                Value::from(request.cutoff.as_deref()),
            ],
        ),
        RecoveryPhase::DeadJobs => (
            "status='dead' AND created_at<?",
            vec![Value::from(request.cutoff.as_deref())],
        ),
        RecoveryPhase::StagingDuplicates => (
            "EXISTS (SELECT 1 FROM embeddings e WHERE e.content_hash=embeddings_staging.content_hash AND e.source_type=embeddings_staging.source_type AND e.source_id=embeddings_staging.source_id AND e.agent_id IS embeddings_staging.agent_id AND e.compartment_id IS embeddings_staging.compartment_id)",
            vec![],
        ),
        RecoveryPhase::DreamingPasses => (
            "status='running' AND started_at IS NOT NULL AND julianday(started_at)<julianday(?)",
            vec![Value::from(request.cutoff.as_deref())],
        ),
        RecoveryPhase::AcpDeliveries => (
            "delivery_path='acp' AND delivery_state IN ('in_flight','pending') AND NOT EXISTS (SELECT 1 FROM agent_write_fence f WHERE f.agent_id IN (cross_agent_messages.from_agent_id,cross_agent_messages.to_agent_id,cross_agent_messages.to_session_agent_id)) AND ((delivery_state='in_flight' AND delivery_lease_expires_at<=?) OR (delivery_state='pending' AND delivery_updated_at<=?))",
            vec![
                Value::from(request.now.as_str()),
                Value::from(request.cutoff.as_deref()),
            ],
        ),
    };
    params.push(Value::from(after.as_deref().unwrap_or("")));
    params.push(Value::from(i64::from(request.limit) + 1));
    let range_index = match request.phase {
        RecoveryPhase::Jobs | RecoveryPhase::Documents => " INDEXED BY idx_recovery_jobs_type_id",
        RecoveryPhase::LeaseRepair => " INDEXED BY idx_recovery_jobs_lease_id",
        RecoveryPhase::DeadJobs => " INDEXED BY idx_recovery_dead_id",
        RecoveryPhase::DreamingPasses => " INDEXED BY idx_recovery_dreaming_id",
        RecoveryPhase::AcpDeliveries => " INDEXED BY idx_recovery_acp_id",
        RecoveryPhase::StagingDuplicates => "",
    };
    let rows = tx.query(
        &format!(
            "SELECT id FROM {table}{range_index} WHERE {predicate} AND id>? ORDER BY id LIMIT ?"
        ),
        Params::Positional(&params),
    )?;
    let count = rows.len().min(request.limit as usize);
    for index in 0..count {
        let id = rows
            .value(index, "id")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Invalid("Recovery row requires a text identity".into()))?;
        if matches!(request.phase, RecoveryPhase::LeaseRepair) {
            let changed = tx.query("UPDATE memory_jobs SET status=CASE WHEN attempts>=max_attempts THEN 'dead' ELSE 'pending' END, leased_at=NULL,lease_token=NULL,lease_expires_at=NULL,settled_request_id=NULL,failed_at=CASE WHEN attempts>=max_attempts THEN ? ELSE failed_at END,error=CASE WHEN attempts>=max_attempts THEN COALESCE(error,'lease expired before completion') ELSE error END,updated_at=? WHERE id=? AND status='leased' AND (? IS NULL OR job_type=?) AND leased_at<? RETURNING status", Params::Positional(&[request.now.as_str().into(),request.now.as_str().into(),id.into(),Value::from(request.lease_job_type.as_deref()),Value::from(request.lease_job_type.as_deref()),Value::from(request.cutoff.as_deref())]))?;
            let dead = u64::from(changed.first("status").and_then(Value::as_str) == Some("dead"));
            response.dead = Some(response.dead.unwrap_or(0) + dead);
            response.pending = Some(response.pending.unwrap_or(0) + changed.len() as u64 - dead);
            response.affected += changed.len() as u64;
        } else {
            response.affected += apply_row(tx, request, id)?;
        }
    }
    response.complete = rows.len() <= request.limit as usize;
    if let Some(run) = &mut lease_run {
        run.pending += response.pending.unwrap_or(0);
        run.dead += response.dead.unwrap_or(0);
        run.previous_request = request.request_id.clone();
    }
    if let (Some(audit), Some(run)) = (&request.lease_audit, &lease_run) {
        response.pending = Some(response.pending.unwrap_or(0));
        response.dead = Some(response.dead.unwrap_or(0));
        if response.affected > 0 {
            let pending = response.pending.unwrap_or(0);
            let dead = response.dead.unwrap_or(0);
            let message = if dead > 0 {
                format!(
                    "released {pending} stale lease(s) back to pending and dead-lettered {dead} exhausted job(s)"
                )
            } else {
                format!("released {pending} stale lease(s) back to pending")
            };
            let metadata = serde_json::json!({"repairAction":"releaseStaleLeases", "affected":pending+dead, "message":message, "runId":run.id, "runningTotal":run.pending+run.dead});
            tx.execute("INSERT INTO memory_history(id,memory_id,event,old_content,new_content,changed_by,reason,metadata,created_at,actor_type,request_id,agent_id,compartment_id) VALUES(?,'system','none',NULL,NULL,?,?,?,?,?,?,NULL,NULL)",Params::Positional(&[format!("repair:{}:{}",run.id,request.request_id).into(),audit.actor.as_str().into(),audit.reason.as_str().into(),metadata.to_string().into(),request.now.as_str().into(),audit.actor_type.as_str().into(),Value::from(audit.repair_request_id.as_deref())]))?;
        }
    }
    if !response.complete {
        let after = rows
            .value(count - 1, "id")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Invalid("Recovery row requires a text identity".into()))?;
        response.cursor = Some(
            serde_json::to_string(&Cursor {
                phase: phase_name(&request.phase).into(),
                epoch: request.recovery_epoch,
                now: request.now.clone(),
                cutoff: request.cutoff.clone(),
                after: after.into(),
                lease_job_type: request.lease_job_type.clone(),
                lease_run,
            })
            .map_err(|e| Error::Invalid(e.to_string()))?,
        );
    }
    Ok(response)
}
