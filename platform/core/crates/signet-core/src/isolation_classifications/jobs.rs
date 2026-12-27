use super::access::{Actor, Caller, compliance};
use super::closure::is_turn_full;
use super::graph::Cursor;
use super::store::{ContentRow, Row, Store, cell, denied, invalid, json, present, text};
use super::supersede::{CLASSIFICATION_CANCELLED, CLASSIFICATION_FAILED, Turn, restore_job_id};
use crate::executor::RepairTurn;
use crate::isolation_contract::{
    ClassificationJobFailure, ClassificationJobPhase, ClassificationJobProgress,
    ClassificationJobStatus, ClassificationRebuildPage, ClassificationRecoveryJob,
    ClassificationRecoveryPage, ClassificationTarget, ClassificationTargetKind, IsolationErrorCode,
    RebuildCursor,
};
use crate::isolation_shards::{
    FencePhase, JobFence, cancel_fence_in_tx, prepare_fence_in_tx, publish_fence_in_tx,
    sync_removal_writers_in_tx,
};
use crate::{Error, Result, Value};

pub(super) const TURN_ROWS: usize = 1024;
const TURN_INSPECTED: usize = 256;
const FENCE_ROWS: i64 = 100;
const CLASSIFICATION_TURN_MS: u64 = 20;
const REBUILD_PAGE: usize = 2000;
const RECOVERY_PAGE: i64 = 100;
const MAX_FAILURES: u64 = 5;
const PENDING_TIMEOUT: &str = "classification_pending_timeout";
const MAX_ERROR_CHARS: usize = 1000;
const JOB_KINDS: &str = "('classify','unclassify','classify-preparing','classify-cancelling','recompute','supersede-audience-repair','supersede-restore')";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Enqueued {
    pub op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_assignment: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancellation_of: Option<String>,
    pub id: String,
    pub remove: bool,
    pub target: ClassificationTarget,
    pub actor: Actor,
}

fn count_failure(job: &Row) -> Result<(serde_json::Map<String, serde_json::Value>, u64)> {
    let start = if text(job, "kind") == Some("recompute") {
        serde_json::to_value(Cursor::START).map_err(|e| invalid(&e.to_string()))?
    } else {
        serde_json::Value::Null
    };
    let mut progress = match text(job, "progress_json").and_then(|p| serde_json::from_str(p).ok()) {
        Some(serde_json::Value::Object(progress)) => progress,
        _ => start.as_object().cloned().unwrap_or_default(),
    };
    let failures = progress
        .get("failures")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or_default()
        + 1;
    progress.insert("failures".into(), failures.into());
    Ok((progress, failures))
}

impl Enqueued {
    pub fn parse(params: Option<&str>) -> Option<Self> {
        serde_json::from_str::<Self>(params?)
            .ok()
            .filter(|e| e.op == "enqueue")
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Cancelling {
    reversal: Option<String>,
    cancelling: bool,
}

fn progress(
    job_id: &str,
    status: ClassificationJobStatus,
    phase: Option<ClassificationJobPhase>,
    updated: Option<u64>,
) -> ClassificationJobProgress {
    ClassificationJobProgress {
        job_id: job_id.to_owned(),
        status,
        phase,
        updated,
    }
}

fn running(job_id: &str, phase: ClassificationJobPhase) -> ClassificationJobProgress {
    progress(job_id, ClassificationJobStatus::Running, Some(phase), None)
}

fn status(value: Option<&str>) -> Result<ClassificationJobStatus> {
    Ok(match value {
        Some("pending") => ClassificationJobStatus::Pending,
        Some("running") => ClassificationJobStatus::Running,
        Some("complete") => ClassificationJobStatus::Complete,
        Some("failed") => ClassificationJobStatus::Failed,
        Some("cancelled") => ClassificationJobStatus::Cancelled,
        _ => return Err(denied(IsolationErrorCode::InvalidJob)),
    })
}

fn turn(job_id: &str, turn: Turn) -> ClassificationJobProgress {
    match turn {
        Turn::Complete => progress(job_id, ClassificationJobStatus::Complete, None, None),
        Turn::Running => progress(job_id, ClassificationJobStatus::Running, None, None),
    }
}

impl Store<'_, '_> {
    pub fn current_actor(&mut self, stored: &Actor) -> Result<Option<Actor>> {
        if stored.local {
            return Ok(Some(stored.clone()));
        }
        let Some(user) = &stored.user_id else {
            return Ok(None);
        };
        let Some(row) = self.one(
            "SELECT compliance FROM users WHERE id=? AND status='active'",
            &[user.as_str().into()],
        )?
        else {
            return Ok(None);
        };
        let group_ids = self.strings(
            "SELECT group_id FROM group_members WHERE user_id=? ORDER BY group_id",
            &[user.as_str().into()],
            "group_id",
        )?;
        Ok(Some(Actor {
            compliance: stored.compliance
                && row.get("compliance").and_then(Value::as_i64) == Some(1),
            group_ids,
            ..stored.clone()
        }))
    }

    fn applying_actor(&mut self, stored: &Actor) -> Result<Actor> {
        let compliance = match &stored.user_id {
            Some(user) if stored.compliance && !stored.local => self.exists(
                "SELECT 1 FROM users WHERE id=? AND compliance=1",
                &[user.as_str().into()],
            )?,
            _ => stored.compliance,
        };
        Ok(Actor {
            compliance,
            ..stored.clone()
        })
    }

    pub fn admit_job(&mut self, request: &Enqueued) -> Result<()> {
        if !request.remove {
            let actor = self.applying_actor(&request.actor)?;
            return self.authorize(&request.target, &request.id, &actor, None, false, false);
        }
        let actor = self
            .current_actor(&request.actor)?
            .ok_or_else(|| denied(IsolationErrorCode::Permission))?;
        self.authorize(&request.target, &request.id, &actor, None, true, false)
    }

    pub fn enqueue(
        &mut self,
        caller: &Caller<'_>,
        id: &str,
        target: &ClassificationTarget,
        remove: bool,
    ) -> Result<ClassificationJobProgress> {
        self.authorize(target, id, &caller.actor, Some(caller), remove, false)?;
        let job_id = self.id("job");
        let staged = !remove
            && self.has_table("vector_shard_repairs")?
            && self.exists(
                "SELECT 1 FROM sqlite_master WHERE name IN ('vec_embeddings','vec_embeddings_staging') AND type='table' AND lower(sql) LIKE '%using vec0%' LIMIT 1",
                &[],
            )?;
        let params = Enqueued {
            op: "enqueue".into(),
            previous_assignment: None,
            cancellation_of: None,
            id: id.to_owned(),
            remove,
            target: target.clone(),
            actor: caller.actor.clone(),
        };
        let now = self.now.clone();
        self.run(
            "INSERT INTO org_jobs(id,kind,status,params_json,created_by,created_at) VALUES (?,?,'pending',?,?,?)",
            &[
                job_id.as_str().into(),
                if remove { "unclassify" } else if staged { "classify-preparing" } else { "classify" }.into(),
                json(&params)?.into(),
                caller.actor.user_id.clone().into(),
                now.into(),
            ],
        )?;
        Ok(progress(
            &job_id,
            ClassificationJobStatus::Pending,
            None,
            None,
        ))
    }

    fn change_assignment(&mut self, request: &Enqueued) -> Result<()> {
        let t = &request.target;
        let kind = super::graph::target_kind(t.kind);
        if request.remove {
            self.run(
                "DELETE FROM classification_assignments WHERE target_kind=? AND target_id=? AND agent_id=? AND classification_id=?",
                &[kind.into(), t.id.as_str().into(), t.agent_id.as_str().into(), request.id.as_str().into()],
            )?;
        } else {
            let now = self.now.clone();
            self.run(
                "INSERT OR IGNORE INTO classification_assignments VALUES(?,?,?,?,?,?)",
                &[
                    kind.into(),
                    t.id.as_str().into(),
                    t.agent_id.as_str().into(),
                    request.id.as_str().into(),
                    request.actor.user_id.clone().into(),
                    now.into(),
                ],
            )?;
        }
        if t.kind == ClassificationTargetKind::Source {
            let sources = self.strings(
                "SELECT source_id FROM import_content_registry WHERE agent_id=? AND (source_id=? OR substr(source_id,1,length(?)+1)=?||':')",
                &[t.agent_id.as_str().into(), t.id.as_str().into(), t.id.as_str().into(), t.id.as_str().into()],
                "source_id",
            )?;
            for source in sources {
                let labels = self.import_source_labels(&t.agent_id, &source)?;
                let compartment = self.compartment_for(&labels.into_iter().collect())?;
                self.run(
                    "UPDATE import_content_registry SET compartment_id=? WHERE agent_id=? AND source_id=?",
                    &[compartment.into(), t.agent_id.as_str().into(), source.into()],
                )?;
            }
        }
        Ok(())
    }

    fn cancelling(&mut self, job_id: &str) -> Result<bool> {
        self.exists(
            "SELECT 1 FROM org_jobs WHERE id=? AND (kind='classify-cancelling' OR (kind='classify' AND json_extract(progress_json,'$.cancelling')=1))",
            &[job_id.into()],
        )
    }

    fn job_status(&mut self, job_id: &str) -> Result<Option<String>> {
        Ok(self
            .one("SELECT status FROM org_jobs WHERE id=?", &[job_id.into()])?
            .and_then(|r| text(&r, "status").map(str::to_owned)))
    }

    fn execute_cancellation(&mut self, job_id: &str) -> Result<ClassificationJobProgress> {
        let job = self
            .one(
                "SELECT status,progress_json FROM org_jobs WHERE id=? AND (kind='classify-cancelling' OR (kind='classify' AND json_extract(progress_json,'$.cancelling')=1))",
                &[job_id.into()],
            )?
            .ok_or_else(|| denied(IsolationErrorCode::JobNotPending))?;
        if text(&job, "status") == Some("cancelled") {
            return Ok(progress(
                job_id,
                ClassificationJobStatus::Cancelled,
                None,
                None,
            ));
        }
        let reversal = text(&job, "progress_json")
            .and_then(|p| serde_json::from_str::<serde_json::Value>(p).ok())
            .and_then(|p| match p.get("reversal")? {
                serde_json::Value::Null => Some(None),
                serde_json::Value::String(s) => Some(Some(s.clone())),
                _ => None,
            })
            .ok_or_else(|| denied(IsolationErrorCode::InvalidJob))?;
        let fence = JobFence::open(self.tx, job_id)?;
        if !cancel_fence_in_tx(self.tx, &fence)? {
            return Ok(running(job_id, ClassificationJobPhase::CancellingShards));
        }
        if let Some(reversal) = reversal
            && self.job_status(&reversal)?.as_deref() != Some("complete")
        {
            self.execute_job(&reversal)?;
            if self.job_status(&reversal)?.as_deref() != Some("complete") {
                return Ok(running(job_id, ClassificationJobPhase::Reversing));
            }
        }
        if self.supersede_restore_status(job_id)?.as_deref() == Some("failed") {
            return Err(denied(IsolationErrorCode::SupersedeRestoreFailed));
        }
        if self.supersede_restore_pending(job_id)?
            && matches!(
                self.run_supersede_restore(&restore_job_id(job_id))?,
                Turn::Running
            )
        {
            return Ok(running(job_id, ClassificationJobPhase::RestoringLinks));
        }
        let now = self.now.clone();
        self.run(
            "UPDATE org_jobs SET status='cancelled',finished_at=?,error=NULL WHERE id=?",
            &[now.into(), job_id.into()],
        )?;
        sync_removal_writers_in_tx(self.tx)?;
        Ok(progress(
            job_id,
            ClassificationJobStatus::Cancelled,
            None,
            None,
        ))
    }

    fn agent_label_removal_is_uniform(
        &mut self,
        agent: &str,
        classification: &str,
    ) -> Result<bool> {
        if self.exists(
            "SELECT 1 FROM classification_assignments WHERE agent_id=? AND classification_id=? LIMIT 1",
            &[agent.into(), classification.into()],
        )? {
            return Ok(false);
        }
        if !self.has_column("dreaming_passes", "compartment_id")?
            || !self.has_column("dreaming_passes", "scope_key")?
        {
            return Ok(true);
        }
        Ok(!self.exists(
            "SELECT 1 FROM dreaming_passes p JOIN compartment_members cm ON cm.compartment_id=p.compartment_id WHERE cm.classification_id=? AND p.agent_id<>? AND instr(','||COALESCE(NULLIF(p.scope_key,''),p.agent_id)||',',','||?||',')>0 LIMIT 1",
            &[classification.into(), agent.into(), agent.into()],
        )?)
    }

    fn queued_behind_running(&mut self, job_id: &str, request: &Enqueued) -> Result<bool> {
        self.exists(
            "SELECT 1 FROM org_jobs WHERE kind IN ('classify','unclassify','classify-cancelling') AND status='running' AND json_extract(params_json,'$.target.agentId')=? AND id<>? AND id<>COALESCE(?,'')",
            &[request.target.agent_id.as_str().into(), job_id.into(), request.cancellation_of.clone().into()],
        )
    }

    fn waiting(&mut self, job_id: &str, job: &Row) -> Result<bool> {
        match Enqueued::parse(text(job, "params_json")) {
            Some(request) => self.queued_behind_running(job_id, &request),
            None => Ok(false),
        }
    }

    fn admit_pending(&mut self, job_id: &str, request: &Enqueued) -> Result<bool> {
        if self.queued_behind_running(job_id, request)? {
            return Ok(false);
        }
        self.admit_job(request)?;
        let t = &request.target;
        let previous = self.exists(
            "SELECT 1 FROM classification_assignments WHERE target_kind=? AND target_id=? AND agent_id=? AND classification_id=?",
            &[super::graph::target_kind(t.kind).into(), t.id.as_str().into(), t.agent_id.as_str().into(), request.id.as_str().into()],
        )?;
        if let Some(parent) = &request.cancellation_of
            && !self.exists(
                "SELECT 1 FROM org_jobs WHERE id=? AND kind='classify' AND status='running' AND json_extract(progress_json,'$.cancelling')=1 AND json_extract(progress_json,'$.reversal')=? AND json_extract(params_json,'$.id')=? AND json_extract(params_json,'$.target.agentId')=?",
                &[parent.as_str().into(), job_id.into(), request.id.as_str().into(), t.agent_id.as_str().into()],
            )?
        {
            return Err(denied(IsolationErrorCode::InvalidJob));
        }
        self.change_assignment(request)?;
        if let Some(parent) = &request.cancellation_of {
            self.run(
                "UPDATE org_jobs SET kind='classify-cancelling' WHERE id=?",
                &[parent.as_str().into()],
            )?;
            self.restore_after_classification(parent, CLASSIFICATION_CANCELLED)?;
        }
        let admitted = Enqueued {
            previous_assignment: Some(previous),
            ..request.clone()
        };
        let now = self.now.clone();
        self.run(
            "UPDATE org_jobs SET params_json=? WHERE id=?",
            &[json(&admitted)?.into(), job_id.into()],
        )?;
        self.run(
            "UPDATE org_jobs SET status='running',started_at=?,progress_json=? WHERE id=?",
            &[now.into(), json(&Cursor::START)?.into(), job_id.into()],
        )?;
        if request.remove {
            sync_removal_writers_in_tx(self.tx)?;
        }
        self.audit(
            &request.actor,
            if request.remove {
                "classification.remove"
            } else {
                "classification.apply"
            },
            Some(&request.target),
            &request.id,
            &serde_json::json!({ "jobId": job_id }),
            "ok",
        )?;
        Ok(true)
    }

    fn label_page(
        &mut self,
        request: &Enqueued,
        selected: Vec<ContentRow>,
        budget: usize,
    ) -> Result<usize> {
        let t = &request.target;
        if t.kind != ClassificationTargetKind::Agent {
            return self.recompute(selected, true, Some(budget));
        }
        if !request.remove {
            for item in &selected {
                let mut labels: std::collections::BTreeSet<String> = self
                    .members(&cell(&item.row, "compartment_id"))?
                    .into_iter()
                    .collect();
                labels.insert(request.id.clone());
                let compartment = self.compartment_for(&labels)?;
                self.publish_compartment(item, compartment)?;
            }
            return Ok(selected.len());
        }
        if !self.agent_label_removal_is_uniform(&t.agent_id, &request.id)? {
            return self.recompute(selected, true, Some(budget));
        }
        let (owned, shared): (Vec<ContentRow>, Vec<ContentRow>) = selected
            .into_iter()
            .partition(|item| item.agent() == Some(t.agent_id.as_str()));
        for item in &owned {
            let current = self.members(&cell(&item.row, "compartment_id"))?;
            if current.contains(&request.id) {
                let labels = current.into_iter().filter(|l| *l != request.id).collect();
                let compartment = self.compartment_for(&labels)?;
                self.publish_compartment(item, compartment)?;
            }
        }
        let shared = if shared.is_empty() {
            0
        } else {
            self.recompute(shared, true, Some(budget))?
        };
        Ok(owned.len() + shared)
    }

    pub fn execute_job(&mut self, job_id: &str) -> Result<ClassificationJobProgress> {
        let mut turn = RepairTurn::new(
            self.tx,
            FENCE_ROWS,
            std::time::Duration::from_millis(CLASSIFICATION_TURN_MS),
        )?;
        if self.cancelling(job_id)? {
            return self.execute_cancellation(job_id);
        }
        let job = self
            .one(
                "SELECT * FROM org_jobs WHERE id=? AND kind IN ('classify','unclassify','classify-preparing')",
                &[job_id.into()],
            )?
            .filter(|j| matches!(text(j, "status"), Some("pending" | "running")))
            .ok_or_else(|| denied(IsolationErrorCode::JobNotPending))?;
        let request = Enqueued::parse(text(&job, "params_json"))
            .ok_or_else(|| denied(IsolationErrorCode::InvalidJob))?;
        if text(&job, "kind") == Some("classify-preparing") {
            self.admit_job(&request)?;
            if text(&job, "status") == Some("pending")
                && self.queued_behind_running(job_id, &request)?
            {
                return Ok(progress(
                    job_id,
                    ClassificationJobStatus::Pending,
                    None,
                    None,
                ));
            }
            let fence = JobFence::open(self.tx, job_id)?;
            match prepare_fence_in_tx(self.tx, &fence, &mut turn)? {
                FencePhase::WaitingVectorProjection => {
                    return Ok(running(
                        job_id,
                        ClassificationJobPhase::WaitingVectorProjection,
                    ));
                }
                FencePhase::Prepared if turn.has_work() => publish_fence_in_tx(self.tx, &fence)?,
                FencePhase::Preparing | FencePhase::Prepared => {
                    return Ok(running(job_id, ClassificationJobPhase::PreparingShards));
                }
            }
        }
        if text(&job, "status") == Some("pending") && !self.admit_pending(job_id, &request)? {
            return Ok(progress(
                job_id,
                ClassificationJobStatus::Pending,
                None,
                None,
            ));
        }
        let current = self.one(
            "SELECT progress_json FROM org_jobs WHERE id=?",
            &[job_id.into()],
        )?;
        let tables = self.content_tables().len();
        let mut cursor = current
            .as_ref()
            .and_then(|r| text(r, "progress_json"))
            .and_then(|p| Cursor::parse(p, tables))
            .ok_or_else(|| denied(IsolationErrorCode::InvalidCursor))?;
        let initial = cursor.updated;
        let mut done = false;
        let mut inspected = 0;
        while inspected < TURN_INSPECTED
            && (inspected == 0 || !turn.expired())
            && usize::try_from(cursor.updated - initial).unwrap_or(usize::MAX) < TURN_ROWS
        {
            let (rows, next, finished) = if request.target.kind == ClassificationTargetKind::Memory
            {
                let rows = self.content_rows(
                    "memories",
                    "id=? AND agent_id=?",
                    &[
                        request.target.id.as_str().into(),
                        request.target.agent_id.as_str().into(),
                    ],
                    None,
                )?;
                let next = Cursor {
                    table: u32::try_from(tables).map_err(|e| invalid(&e.to_string()))?,
                    rowid: 0,
                    ..cursor
                };
                (rows, next, true)
            } else {
                self.batch(Some(&request.target.agent_id), &cursor, 1)?
            };
            let context = self.context_for(rows.clone())?;
            let mut selected = Vec::new();
            for row in &rows {
                if self.covers(&request.target, row, &context)? {
                    selected.push(row.clone());
                }
            }
            let budget = TURN_ROWS - usize::try_from(cursor.updated - initial).unwrap_or(TURN_ROWS);
            let changed = match self.label_page(&request, selected, budget) {
                Ok(changed) => changed,
                Err(error) if is_turn_full(&error) && inspected > 0 => break,
                Err(error) => return Err(error),
            };
            cursor = Cursor {
                updated: cursor.updated
                    + u64::try_from(changed).map_err(|e| invalid(&e.to_string()))?,
                ..next
            };
            inspected += rows.len();
            done = finished;
            if done {
                break;
            }
        }
        let now = self.now.clone();
        self.run(
            "UPDATE org_jobs SET status=?,progress_json=?,finished_at=?,error=NULL WHERE id=?",
            &[
                if done { "complete" } else { "running" }.into(),
                json(&cursor)?.into(),
                done.then_some(now.as_str()).into(),
                job_id.into(),
            ],
        )?;
        if done && request.remove {
            sync_removal_writers_in_tx(self.tx)?;
        }
        Ok(progress(
            job_id,
            if done {
                ClassificationJobStatus::Complete
            } else {
                ClassificationJobStatus::Running
            },
            None,
            Some(cursor.updated),
        ))
    }

    fn execute_recompute(&mut self, job_id: &str, job: &Row) -> Result<ClassificationJobProgress> {
        match text(job, "status") {
            Some("complete") => {
                return Ok(progress(
                    job_id,
                    ClassificationJobStatus::Complete,
                    None,
                    None,
                ));
            }
            Some("failed") => return Err(invalid("recompute_failed")),
            _ => {}
        }
        let agent = text(job, "params_json")
            .and_then(|p| serde_json::from_str::<serde_json::Value>(p).ok())
            .and_then(|p| p.get("agentId")?.as_str().map(str::to_owned))
            .filter(|a| !a.is_empty())
            .ok_or_else(|| denied(IsolationErrorCode::InvalidJob))?;
        let tables = self.content_tables().len();
        let cursor = match text(job, "progress_json") {
            Some(p) => {
                Cursor::parse(p, tables).ok_or_else(|| denied(IsolationErrorCode::InvalidCursor))?
            }
            None => Cursor::START,
        };
        let (rows, next, done) = self.batch(Some(&agent), &cursor, REBUILD_PAGE)?;
        let updated = cursor.updated
            + u64::try_from(self.recompute(rows, true, None)?)
                .map_err(|e| invalid(&e.to_string()))?;
        let now = self.now.clone();
        self.run(
            "UPDATE org_jobs SET status=?,progress_json=?,finished_at=? WHERE id=?",
            &[
                if done { "complete" } else { "running" }.into(),
                json(&Cursor { updated, ..next })?.into(),
                done.then_some(now.as_str()).into(),
                job_id.into(),
            ],
        )?;
        Ok(progress(
            job_id,
            if done {
                ClassificationJobStatus::Complete
            } else {
                ClassificationJobStatus::Running
            },
            None,
            Some(updated),
        ))
    }

    pub fn execute(&mut self, job_id: &str) -> Result<ClassificationJobProgress> {
        let job = self
            .one(
                &format!("SELECT * FROM org_jobs WHERE id=? AND kind IN {JOB_KINDS}"),
                &[job_id.into()],
            )?
            .ok_or_else(|| denied(IsolationErrorCode::JobNotPending))?;
        match text(&job, "kind") {
            Some("supersede-audience-repair") => {
                let t = self.repair_supersede_audience(job_id)?;
                Ok(turn(job_id, t))
            }
            Some("supersede-restore") => {
                let t = self.run_supersede_restore(job_id)?;
                Ok(turn(job_id, t))
            }
            Some("recompute") => self.execute_recompute(job_id, &job),
            _ => self.execute_job(job_id),
        }
    }

    fn fail_pending(&mut self, job_id: &str, reason: &str) -> Result<()> {
        let now = self.now.clone();
        self.run(
            "UPDATE org_jobs SET status='failed',error=?,finished_at=? WHERE id=? AND status='pending'",
            &[reason.into(), now.into(), job_id.into()],
        )?;
        if !self.exists(
            "SELECT 1 FROM org_jobs WHERE id=? AND kind IN ('classify','unclassify','classify-preparing')",
            &[job_id.into()],
        )? {
            return Ok(());
        }
        self.restore_after_classification(job_id, CLASSIFICATION_FAILED)
    }

    fn admission_trial(&mut self, job_id: &str, job: &Row) -> Result<Option<String>> {
        if !matches!(text(job, "kind"), Some("classify" | "unclassify"))
            || self.cancelling(job_id)?
        {
            return Ok(None);
        }
        let Some(request) = Enqueued::parse(text(job, "params_json")) else {
            return Ok(Some("invalid_job".into()));
        };
        Ok(self
            .trial(|store| store.admit_pending(job_id, &request))?
            .err()
            .map(|error| error.to_string()))
    }

    fn admission_denied(&mut self, job_id: &str, job: &Row) -> Result<Option<String>> {
        if !matches!(
            text(job, "kind"),
            Some("classify" | "unclassify" | "classify-preparing")
        ) || self.cancelling(job_id)?
        {
            return Ok(None);
        }
        let Some(request) = Enqueued::parse(text(job, "params_json")) else {
            return Ok(Some("invalid_job".into()));
        };
        match self.admit_job(&request) {
            Ok(()) => Ok(None),
            Err(error @ (Error::Isolation(_) | Error::Invalid(_))) => Ok(Some(error.to_string())),
            Err(error) => Err(error),
        }
    }

    pub fn record_error(&mut self, job_id: &str, error: &str) -> Result<ClassificationJobFailure> {
        let error: String = error.chars().take(MAX_ERROR_CHARS).collect();
        let job = self
            .one(
                &format!("SELECT kind,status,progress_json,params_json FROM org_jobs WHERE id=? AND kind IN {JOB_KINDS}"),
                &[job_id.into()],
            )?
            .ok_or_else(|| denied(IsolationErrorCode::NotFound))?;
        let now = self.now.clone();
        if text(&job, "status") != Some("running") {
            let mut current = status(text(&job, "status"))?;
            let mut failures = 0;
            if current == ClassificationJobStatus::Pending {
                let denial = match self.admission_denied(job_id, &job)? {
                    Some(denial) => Some(denial),
                    None => self.admission_trial(job_id, &job)?,
                };
                match denial {
                    Some(denial) => {
                        self.fail_pending(job_id, &denial)?;
                        current = ClassificationJobStatus::Failed;
                    }
                    None if error == PENDING_TIMEOUT && self.waiting(job_id, &job)? => {
                        self.run(
                            "UPDATE org_jobs SET error=? WHERE id=?",
                            &[error.into(), job_id.into()],
                        )?;
                    }
                    None => {
                        let (progress, counted) = count_failure(&job)?;
                        failures = counted;
                        self.run(
                            "UPDATE org_jobs SET error=?,progress_json=? WHERE id=?",
                            &[
                                error.as_str().into(),
                                json(&progress)?.into(),
                                job_id.into(),
                            ],
                        )?;
                        if failures >= MAX_FAILURES {
                            self.fail_pending(job_id, &error)?;
                            current = ClassificationJobStatus::Failed;
                        }
                    }
                }
            }
            let follow_up = self
                .supersede_restore_pending(job_id)?
                .then(|| restore_job_id(job_id));
            return Ok(ClassificationJobFailure {
                status: current,
                failures: u32::try_from(failures).unwrap_or(u32::MAX),
                follow_up,
            });
        }
        let (progress, failures) = count_failure(&job)?;
        let failed = failures >= MAX_FAILURES;
        self.run(
            "UPDATE org_jobs SET status=?,progress_json=?,error=?,finished_at=? WHERE id=?",
            &[
                if failed { "failed" } else { "running" }.into(),
                json(&progress)?.into(),
                error.as_str().into(),
                failed.then_some(now.as_str()).into(),
                job_id.into(),
            ],
        )?;
        let kind = text(&job, "kind").unwrap_or_default().to_owned();
        let follow_up = if failed && kind == "classify" {
            self.rearm_supersede_repair()?
        } else {
            None
        };
        if failed
            && !matches!(
                kind.as_str(),
                "recompute" | "supersede-audience-repair" | "supersede-restore"
            )
        {
            let params = Enqueued::parse(text(&job, "params_json"))
                .ok_or_else(|| denied(IsolationErrorCode::InvalidJob))?;
            self.audit(
                &params.actor,
                "classification.failed",
                Some(&params.target),
                &params.id,
                &serde_json::json!({ "jobId": job_id, "error": error, "failures": failures }),
                "failed",
            )?;
        }
        Ok(ClassificationJobFailure {
            status: if failed {
                ClassificationJobStatus::Failed
            } else {
                ClassificationJobStatus::Running
            },
            failures: u32::try_from(failures).map_err(|e| invalid(&e.to_string()))?,
            follow_up,
        })
    }

    pub fn authorize_cancel(&mut self, caller: &Caller<'_>, job_id: &str) -> Result<()> {
        let actor = &caller.actor;
        compliance(actor)?;
        if actor.allowed_projects.is_some() {
            return Err(denied(IsolationErrorCode::Permission));
        }
        let job = self
            .one(
                "SELECT kind,status,params_json FROM org_jobs WHERE id=? AND (kind IN('classify','classify-preparing','classify-cancelling') OR (kind IN ('unclassify','recompute','supersede-audience-repair','supersede-restore') AND status='failed')) AND (? IS NULL OR COALESCE(json_extract(params_json,'$.target.agentId'),json_extract(params_json,'$.agentId'))=?)",
                &[job_id.into(), actor.bound_agent_id.clone().into(), actor.bound_agent_id.clone().into()],
            )?
            .ok_or_else(|| denied(IsolationErrorCode::NotFound))?;
        if matches!(
            text(&job, "kind"),
            Some("recompute" | "supersede-audience-repair" | "supersede-restore")
        ) {
            return Ok(());
        }
        let request = Enqueued::parse(text(&job, "params_json"))
            .ok_or_else(|| denied(IsolationErrorCode::InvalidJob))?;
        if text(&job, "status") == Some("failed") && !self.target_exists(&request.target)? {
            self.definition(&request.id, actor)?;
            return Ok(());
        }
        self.authorize(
            &request.target,
            &request.id,
            actor,
            Some(caller),
            true,
            false,
        )
    }

    pub fn cancel_job(
        &mut self,
        caller: &Caller<'_>,
        job_id: &str,
    ) -> Result<ClassificationJobProgress> {
        let actor = &caller.actor;
        compliance(actor)?;
        if actor.allowed_projects.is_some() {
            return Err(denied(IsolationErrorCode::Permission));
        }
        if let Some(progress) = self.retry_repair(actor, job_id)? {
            return Ok(progress);
        }
        let job = self
            .one(
                "SELECT * FROM org_jobs WHERE id=? AND (kind IN('classify','classify-preparing','classify-cancelling') OR (kind='unclassify' AND status='failed')) AND (? IS NULL OR json_extract(params_json,'$.target.agentId')=?)",
                &[job_id.into(), actor.bound_agent_id.clone().into(), actor.bound_agent_id.clone().into()],
            )?
            .ok_or_else(|| denied(IsolationErrorCode::NotFound))?;
        let request = Enqueued::parse(text(&job, "params_json"))
            .ok_or_else(|| denied(IsolationErrorCode::InvalidJob))?;
        let kind = text(&job, "kind").unwrap_or_default().to_owned();
        let job_status = text(&job, "status").map(str::to_owned);
        let failed = job_status.as_deref() == Some("failed");
        if failed && !self.target_exists(&request.target)? {
            return self.abandon(actor, job_id, &request);
        }
        self.authorize(
            &request.target,
            &request.id,
            actor,
            Some(caller),
            true,
            false,
        )?;
        if failed && kind == "unclassify" {
            self.resume(job_id, &request)?;
            self.audit_cancel(actor, job_id, &request, true)?;
            return Ok(progress(
                job_id,
                ClassificationJobStatus::Running,
                None,
                None,
            ));
        }
        let cancelling = text(&job, "progress_json")
            .and_then(|p| serde_json::from_str::<Cancelling>(p).ok())
            .is_some_and(|p| p.cancelling);
        if kind == "classify-cancelling" || cancelling {
            if !failed {
                return Ok(progress(job_id, status(job_status.as_deref())?, None, None));
            }
            if self.supersede_restore_status(job_id)?.as_deref() == Some("failed") {
                self.run(
                    "UPDATE org_jobs SET status=CASE WHEN started_at IS NULL THEN 'pending' ELSE 'running' END,error=NULL,finished_at=NULL,progress_json=json_remove(progress_json,'$.failures') WHERE id=?",
                    &[restore_job_id(job_id).into()],
                )?;
            }
            if let Some(reversal) = text(&job, "progress_json")
                .and_then(|p| serde_json::from_str::<Cancelling>(p).ok())
                .and_then(|p| p.reversal)
                && self.job_status(&reversal)?.as_deref() == Some("failed")
            {
                self.run(
                    "UPDATE org_jobs SET status=CASE WHEN started_at IS NULL THEN 'pending' ELSE 'running' END,error=NULL,finished_at=NULL,progress_json=json_remove(progress_json,'$.failures') WHERE id=?",
                    &[reversal.into()],
                )?;
            }
            self.resume(job_id, &request)?;
            self.audit_cancel(actor, job_id, &request, true)?;
            return Ok(progress(
                job_id,
                ClassificationJobStatus::Running,
                None,
                None,
            ));
        }
        if !matches!(
            job_status.as_deref(),
            Some("pending" | "running" | "failed")
        ) {
            return Err(denied(IsolationErrorCode::JobNotPending));
        }
        if failed && self.queued_behind_running(job_id, &request)? {
            return Err(denied(IsolationErrorCode::JobNotPending));
        }
        let mut reversal = None;
        if kind == "classify" && present(&job, "started_at") {
            match request.previous_assignment {
                None => return Err(denied(IsolationErrorCode::ClassificationReversalRequired)),
                Some(false) => {
                    let id = self.id("job");
                    let params = Enqueued {
                        actor: actor.clone(),
                        remove: true,
                        cancellation_of: Some(job_id.to_owned()),
                        ..request.clone()
                    };
                    let now = self.now.clone();
                    self.run(
                        "INSERT INTO org_jobs(id,kind,status,params_json,created_by,created_at) VALUES(?,'unclassify','pending',?,?,?)",
                        &[id.as_str().into(), json(&params)?.into(), actor.user_id.clone().into(), now.into()],
                    )?;
                    reversal = Some(id);
                }
                Some(true) => {}
            }
        }
        self.run(
            "UPDATE org_jobs SET kind=?,status='running',progress_json=?,error=NULL,finished_at=NULL WHERE id=?",
            &[
                if reversal.is_some() {
                    "classify"
                } else {
                    "classify-cancelling"
                }
                .into(),
                json(&Cancelling {
                    reversal: reversal.clone(),
                    cancelling: true,
                })?
                .into(),
                job_id.into(),
            ],
        )?;
        if reversal.is_none() {
            self.restore_after_classification(job_id, CLASSIFICATION_CANCELLED)?;
        }
        self.audit(
            actor,
            "classification.cancel",
            Some(&request.target),
            &request.id,
            &serde_json::json!({ "jobId": job_id, "reversal": reversal }),
            "ok",
        )?;
        Ok(progress(
            job_id,
            ClassificationJobStatus::Running,
            None,
            None,
        ))
    }

    fn audit_cancel(
        &mut self,
        actor: &Actor,
        job_id: &str,
        request: &Enqueued,
        retry: bool,
    ) -> Result<()> {
        self.audit(
            actor,
            "classification.cancel",
            Some(&request.target),
            &request.id,
            &serde_json::json!({ "jobId": job_id, "retry": retry }),
            "ok",
        )
    }

    fn resume(&mut self, job_id: &str, request: &Enqueued) -> Result<()> {
        if self.queued_behind_running(job_id, request)? {
            return Err(denied(IsolationErrorCode::JobNotPending));
        }
        self.run(
            "UPDATE org_jobs SET status=CASE WHEN started_at IS NULL THEN 'pending' ELSE 'running' END,error=NULL,finished_at=NULL,progress_json=json_remove(progress_json,'$.failures') WHERE id=?",
            &[job_id.into()],
        )?;
        Ok(())
    }

    fn target_exists(&mut self, target: &ClassificationTarget) -> Result<bool> {
        if target.kind == ClassificationTargetKind::Agent {
            return self.exists(
                "SELECT 1 FROM agents WHERE id=?",
                &[target.agent_id.as_str().into()],
            );
        }
        for (table, key) in super::graph::target_relations(target.kind) {
            if self.exists(
                &format!("SELECT 1 FROM {table} WHERE agent_id=? AND {key}=? LIMIT 1"),
                &[target.agent_id.as_str().into(), target.id.as_str().into()],
            )? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn abandon(
        &mut self,
        actor: &Actor,
        job_id: &str,
        request: &Enqueued,
    ) -> Result<ClassificationJobProgress> {
        self.definition(&request.id, actor)?;
        if !request.remove {
            self.change_assignment(&Enqueued {
                remove: true,
                ..request.clone()
            })?;
        }
        let now = self.now.clone();
        self.run(
            "UPDATE org_jobs SET status='cancelled',finished_at=?,error=NULL WHERE id=?",
            &[now.into(), job_id.into()],
        )?;
        self.audit_cancel(actor, job_id, request, false)?;
        Ok(progress(
            job_id,
            ClassificationJobStatus::Cancelled,
            None,
            None,
        ))
    }

    fn retry_repair(
        &mut self,
        actor: &Actor,
        job_id: &str,
    ) -> Result<Option<ClassificationJobProgress>> {
        let Some(_) = self.one(
            "SELECT 1 FROM org_jobs WHERE id=? AND status='failed' AND kind IN ('recompute','supersede-audience-repair','supersede-restore') AND (? IS NULL OR json_extract(params_json,'$.agentId')=?)",
            &[
                job_id.into(),
                actor.bound_agent_id.clone().into(),
                actor.bound_agent_id.clone().into(),
            ],
        )?
        else {
            return Ok(None);
        };
        self.run(
            "UPDATE org_jobs SET status=CASE WHEN kind='recompute' OR started_at IS NOT NULL THEN 'running' ELSE 'pending' END,error=NULL,finished_at=NULL,progress_json=json_remove(progress_json,'$.failures') WHERE id=?",
            &[job_id.into()],
        )?;
        Ok(Some(progress(
            job_id,
            ClassificationJobStatus::Running,
            None,
            None,
        )))
    }

    pub fn rebuild(
        &mut self,
        agent: Option<&str>,
        cursor: Option<&RebuildCursor>,
    ) -> Result<ClassificationRebuildPage> {
        let tables = self.content_tables().len();
        let cursor = match cursor {
            None => Cursor::START,
            Some(c) => {
                if usize::try_from(c.table).map_err(|e| invalid(&e.to_string()))? > tables
                    || c.rowid < 0
                {
                    return Err(denied(IsolationErrorCode::InvalidCursor));
                }
                Cursor {
                    table: c.table,
                    rowid: c.rowid,
                    updated: c.updated,
                }
            }
        };
        if cursor.table == 0 && cursor.rowid == 0 {
            self.tx.backfill_evidence_citations()?;
        }
        let (rows, next, done) = self.batch(agent, &cursor, REBUILD_PAGE)?;
        let updated = cursor.updated
            + u64::try_from(self.recompute(rows, true, None)?)
                .map_err(|e| invalid(&e.to_string()))?;
        Ok(ClassificationRebuildPage {
            updated,
            cursor: (!done).then_some(RebuildCursor {
                table: next.table,
                rowid: next.rowid,
                updated,
            }),
        })
    }

    pub fn recover(&mut self, cursor: Option<&str>) -> Result<ClassificationRecoveryPage> {
        if cursor.is_none() {
            self.ensure_supersede_repair()?;
        }
        let jobs: Vec<ClassificationRecoveryJob> = self
            .rows(
                &format!("SELECT id,CASE WHEN json_valid(params_json) THEN COALESCE(json_extract(params_json,'$.target.agentId'),json_extract(params_json,'$.agentId')) END AS agent_id FROM org_jobs WHERE kind IN {JOB_KINDS} AND status IN ('pending','running') AND id>? ORDER BY id LIMIT ?"),
                &[cursor.unwrap_or_default().into(), RECOVERY_PAGE.into()],
            )?
            .iter()
            .filter_map(|row| {
                Some(ClassificationRecoveryJob {
                    job_id: text(row, "id")?.to_owned(),
                    agent_id: text(row, "agent_id").map(str::to_owned),
                })
            })
            .collect();
        let next_cursor = (i64::try_from(jobs.len()).unwrap_or_default() == RECOVERY_PAGE)
            .then(|| jobs.last().map(|job| job.job_id.clone()))
            .flatten();
        Ok(ClassificationRecoveryPage { jobs, next_cursor })
    }
}
