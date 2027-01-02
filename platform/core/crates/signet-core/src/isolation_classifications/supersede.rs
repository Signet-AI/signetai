use std::collections::BTreeSet;

use super::graph::target_memories_sql;
use super::store::{Row, Store, cell, denied, invalid, json, text};
use crate::isolation_contract::{ClassificationTarget, IsolationErrorCode};
use crate::read_scope::read_audience_covers_sql;
use crate::{Result, Value};

pub(super) const SUPERSEDE_DETACHED: &str = "supersede_detached";
const SUPERSEDE_RESTORED: &str = "supersede_restored";
pub(super) const SUPERSEDE_REPAIR_JOB: &str = "job_supersede_audience_repair";
pub(super) const CLASSIFICATION_CANCELLED: &str = "classification_cancelled";
pub(super) const CLASSIFICATION_FAILED: &str = "classification_failed";
const REPAIR_WINDOW: i64 = 1024;
const REPAIR_WINDOWS_PER_TURN: usize = 16;
const RESTORE_BATCH: i64 = 128;
const RESTORE_BATCHES_PER_TURN: usize = 8;

struct Link {
    id: String,
    superseded_by: Option<String>,
    superseded_at: Option<String>,
    superseded_reason: Option<String>,
}

impl Link {
    fn parse(row: &Row) -> Option<Self> {
        let nullable = |column: &str| -> Option<Option<String>> {
            match row.get(column)? {
                Value::Null => Some(None),
                Value::Text(v) => Some(Some(v.clone())),
                _ => None,
            }
        };
        Some(Self {
            id: text(row, "id")?.to_owned(),
            superseded_by: nullable("superseded_by")?,
            superseded_at: nullable("superseded_at")?,
            superseded_reason: nullable("superseded_reason")?,
        })
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Detached {
    supersedes: String,
    superseded_at: Option<String>,
    superseded_reason: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Restored<'a> {
    supersedes: &'a str,
    detached_record_id: &'a str,
}

fn detached(metadata: &Value) -> Option<Detached> {
    let metadata = metadata.as_str()?;
    let value: serde_json::Value = serde_json::from_str(metadata).ok()?;
    let fields = value.as_object()?;
    Some(Detached {
        supersedes: fields.get("supersedes")?.as_str()?.to_owned(),
        superseded_at: nullable_string(fields.get("supersededAt")?)?,
        superseded_reason: nullable_string(fields.get("supersededReason")?)?,
    })
}

fn nullable_string(value: &serde_json::Value) -> Option<Option<String>> {
    match value {
        serde_json::Value::Null => Some(None),
        serde_json::Value::String(v) => Some(Some(v.clone())),
        _ => None,
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct RestoreWindow {
    since: String,
    until: String,
    cause: String,
    target: ClassificationTarget,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct RestoreProgress {
    cursor: Option<(i64, i64)>,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct RepairProgress {
    rowid: i64,
}

pub(super) fn restore_job_id(job_id: &str) -> String {
    format!("job_supersede_restore_{job_id}")
}

pub(crate) enum Turn {
    Complete,
    Running,
}

impl Store<'_, '_> {
    pub fn uuid(&mut self) -> String {
        let hex = self.id("x");
        let hex = &hex[2..];
        let variant = ["8", "9", "a", "b"][usize::from(hex.as_bytes()[16] % 4)];
        format!(
            "{}-{}-4{}-{}{}-{}",
            &hex[0..8],
            &hex[8..12],
            &hex[13..16],
            variant,
            &hex[17..20],
            &hex[20..32]
        )
    }

    pub fn supersede_audience_covers(
        &mut self,
        predecessor: &str,
        superseder: &str,
    ) -> Result<bool> {
        let row = self.one(
            &format!(
                "SELECT {} AS covers FROM memories p JOIN memories s ON s.id=? WHERE p.id=?",
                read_audience_covers_sql("p", "s")?
            ),
            &[superseder.into(), predecessor.into()],
        )?;
        Ok(row.and_then(|r| r.get("covers").and_then(Value::as_i64)) == Some(1))
    }

    fn insert_supersede_record(
        &mut self,
        superseder: &str,
        event: &str,
        cause: &str,
        metadata: String,
    ) -> Result<()> {
        let id = self.uuid();
        let now = self.now.clone();
        let inserted = self.one(
            "INSERT INTO memory_history (id, memory_id, event, old_content, new_content, changed_by, reason, metadata, created_at, actor_type, agent_id, compartment_id) SELECT ?, m.id, ?, NULL, NULL, 'signet:supersede-audience', ?, ?, ?, 'system', m.agent_id, m.compartment_id FROM memories m WHERE m.id=? RETURNING id",
            &[id.as_str().into(), event.into(), cause.into(), metadata.into(), now.into(), superseder.into()],
        )?;
        if inserted.as_ref().and_then(|r| text(r, "id")) != Some(id.as_str()) {
            return Err(invalid("supersede_record_scope_missing"));
        }
        Ok(())
    }

    fn detach_link(&mut self, link: &Link, cause: &str) -> Result<()> {
        let Some(superseder) = &link.superseded_by else {
            return Ok(());
        };
        self.run(
            "UPDATE memories SET superseded_by=NULL,superseded_at=NULL,superseded_reason=NULL WHERE id=? AND superseded_by=?",
            &[link.id.as_str().into(), superseder.as_str().into()],
        )?;
        let metadata = json(&Detached {
            supersedes: link.id.clone(),
            superseded_at: link.superseded_at.clone(),
            superseded_reason: link.superseded_reason.clone(),
        })?;
        self.insert_supersede_record(superseder, SUPERSEDE_DETACHED, cause, metadata)
    }

    fn restore_link(&mut self, predecessor: &str, cause: &str) -> Result<()> {
        let sql = crate::migrations::schema_constants().supersede_detached_predecessor_sql;
        let Some(record) = self.one(
            &format!("SELECT id,memory_id,metadata FROM memory_history WHERE event='supersede_detached' AND {sql}=? ORDER BY rowid DESC LIMIT 1"),
            &[predecessor.into()],
        )?
        else {
            return Ok(());
        };
        let (Some(record_id), Some(superseder)) = (text(&record, "id"), text(&record, "memory_id"))
        else {
            return Ok(());
        };
        let (record_id, superseder) = (record_id.to_owned(), superseder.to_owned());
        let Some(detached) =
            detached(&cell(&record, "metadata")).filter(|d| d.supersedes == predecessor)
        else {
            return Ok(());
        };
        if self.exists(
            "SELECT 1 FROM memory_history WHERE memory_id=? AND event=? AND CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.detachedRecordId') END=?",
            &[superseder.as_str().into(), SUPERSEDE_RESTORED.into(), record_id.as_str().into()],
        )? {
            return Ok(());
        }
        let live = self.exists(
            "SELECT 1 FROM memories p JOIN memories s ON s.id=? AND COALESCE(s.is_deleted,0)=0 WHERE p.id=? AND p.superseded_by IS NULL AND COALESCE(p.is_deleted,0)=0",
            &[superseder.as_str().into(), predecessor.into()],
        )?;
        if !live || !self.supersede_audience_covers(predecessor, &superseder)? {
            return Ok(());
        }
        self.run(
            "UPDATE memories SET superseded_by=?,superseded_at=?,superseded_reason=? WHERE id=? AND superseded_by IS NULL",
            &[
                superseder.as_str().into(),
                detached.superseded_at.into(),
                detached.superseded_reason.into(),
                predecessor.into(),
            ],
        )?;
        let metadata = json(&Restored {
            supersedes: predecessor,
            detached_record_id: &record_id,
        })?;
        self.insert_supersede_record(&superseder, SUPERSEDE_RESTORED, cause, metadata)
    }

    pub fn detach_narrowing_supersede_link(
        &mut self,
        memory_id: &str,
        cause: &str,
    ) -> Result<Option<String>> {
        let Some(link) = self
            .one(
                "SELECT id,superseded_by,superseded_at,superseded_reason FROM memories WHERE id=?",
                &[memory_id.into()],
            )?
            .as_ref()
            .and_then(Link::parse)
        else {
            return Ok(None);
        };
        let Some(superseder) = link.superseded_by.clone() else {
            return Ok(None);
        };
        if !self.organization_claimed()?
            || !self.exists(
                "SELECT 1 FROM memories WHERE id=?",
                &[superseder.as_str().into()],
            )?
            || self.supersede_audience_covers(&link.id, &superseder)?
        {
            return Ok(Some(superseder));
        }
        self.detach_link(&link, cause)?;
        Ok(None)
    }

    pub fn reconcile_supersede(&mut self, memory_id: &str, cause: &str) -> Result<()> {
        if !self.organization_claimed()? {
            return Ok(());
        }
        self.detach_narrowing_supersede_link(memory_id, cause)?;
        let narrowing = self.rows(
            &format!(
                "SELECT p.id,p.superseded_by,p.superseded_at,p.superseded_reason FROM memories p JOIN memories s ON s.id=p.superseded_by WHERE p.superseded_by=? AND NOT {}",
                read_audience_covers_sql("p", "s")?
            ),
            &[memory_id.into()],
        )?;
        for row in &narrowing {
            let link = Link::parse(row).ok_or_else(|| invalid("invalid_supersede_link"))?;
            self.detach_link(&link, cause)?;
        }
        self.restore_link(memory_id, cause)?;
        let mut predecessors = BTreeSet::new();
        let mut ordered = Vec::new();
        for row in self.rows(
            "SELECT metadata FROM memory_history WHERE memory_id=? AND event=? ORDER BY rowid",
            &[memory_id.into(), SUPERSEDE_DETACHED.into()],
        )? {
            if let Some(d) = detached(&cell(&row, "metadata"))
                && predecessors.insert(d.supersedes.clone())
            {
                ordered.push(d.supersedes);
            }
        }
        for predecessor in ordered {
            self.restore_link(&predecessor, cause)?;
        }
        Ok(())
    }

    fn restore_window_batch(
        &mut self,
        window: &RestoreWindow,
        cursor: Option<(i64, i64)>,
    ) -> Result<Option<(i64, i64)>> {
        let (scope, mut args) = target_memories_sql(&window.target);
        let (owner, position) = cursor.unwrap_or((0, 0));
        args.extend([
            owner.into(),
            owner.into(),
            position.into(),
            window.since.as_str().into(),
            window.until.as_str().into(),
            RESTORE_BATCH.into(),
        ]);
        let records = self.rows(
            &format!("SELECT m.rowid AS owner,h.rowid AS position,h.metadata FROM memories m JOIN memory_history h ON h.memory_id=m.id WHERE {scope} AND m.rowid>=? AND (m.rowid>? OR h.rowid>?) AND h.event='supersede_detached' AND h.created_at>=? AND h.created_at<=? ORDER BY m.rowid,h.rowid LIMIT ?"),
            &args,
        )?;
        let mut predecessors = BTreeSet::new();
        let mut ordered = Vec::new();
        for row in &records {
            if let Some(d) = detached(&cell(row, "metadata"))
                && predecessors.insert(d.supersedes.clone())
            {
                ordered.push(d.supersedes);
            }
        }
        for predecessor in ordered {
            self.restore_link(&predecessor, &window.cause)?;
        }
        let last = records.last();
        let next =
            last.and_then(|r| Some((r.get("owner")?.as_i64()?, r.get("position")?.as_i64()?)));
        if i64::try_from(records.len()).unwrap_or(i64::MAX) < RESTORE_BATCH {
            return Ok(None);
        }
        Ok(next)
    }

    pub fn restore_after_classification(&mut self, job_id: &str, cause: &str) -> Result<()> {
        if !self.organization_claimed()? {
            return Ok(());
        }
        let Some(job) = self.one(
            "SELECT created_at,created_by,params_json FROM org_jobs WHERE id=?",
            &[job_id.into()],
        )?
        else {
            return Ok(());
        };
        let Some(since) = text(&job, "created_at").map(str::to_owned) else {
            return Ok(());
        };
        let Some(target) = text(&job, "params_json")
            .and_then(|p| serde_json::from_str::<serde_json::Value>(p).ok())
            .and_then(|p| {
                serde_json::from_value::<ClassificationTarget>(p.get("target")?.clone()).ok()
            })
        else {
            return Ok(());
        };
        let window = RestoreWindow {
            since,
            until: self.now.clone(),
            cause: cause.to_owned(),
            target,
        };
        let Some(cursor) = self.restore_window_batch(&window, None)? else {
            return Ok(());
        };
        self.run(
            "INSERT INTO org_jobs(id,kind,status,params_json,progress_json,created_by,created_at) VALUES(?,'supersede-restore','pending',?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=CASE WHEN org_jobs.status IN ('running','failed') AND org_jobs.started_at IS NOT NULL THEN 'running' ELSE 'pending' END,params_json=excluded.params_json,progress_json=excluded.progress_json,error=NULL,finished_at=NULL",
            &[
                restore_job_id(job_id).into(),
                json(&window)?.into(),
                json(&RestoreProgress { cursor: Some(cursor) })?.into(),
                cell(&job, "created_by"),
                window.until.as_str().into(),
            ],
        )?;
        Ok(())
    }

    pub fn supersede_restore_status(&mut self, job_id: &str) -> Result<Option<String>> {
        Ok(self
            .one(
                "SELECT status FROM org_jobs WHERE id=? AND kind='supersede-restore'",
                &[restore_job_id(job_id).into()],
            )?
            .and_then(|r| text(&r, "status").map(str::to_owned)))
    }

    pub fn supersede_restore_pending(&mut self, job_id: &str) -> Result<bool> {
        Ok(matches!(
            self.supersede_restore_status(job_id)?.as_deref(),
            Some("pending" | "running")
        ))
    }

    fn finish_turn(&mut self, job_id: &str, done: bool, progress: String) -> Result<Turn> {
        let now = self.now.clone();
        self.run(
            "UPDATE org_jobs SET status=?,progress_json=?,started_at=COALESCE(started_at,?),finished_at=? WHERE id=?",
            &[
                if done { "complete" } else { "running" }.into(),
                progress.into(),
                now.as_str().into(),
                done.then_some(now.as_str()).into(),
                job_id.into(),
            ],
        )?;
        Ok(if done { Turn::Complete } else { Turn::Running })
    }

    pub fn run_supersede_restore(&mut self, job_id: &str) -> Result<Turn> {
        let job = self
            .one(
                "SELECT status,params_json,progress_json FROM org_jobs WHERE id=? AND kind='supersede-restore'",
                &[job_id.into()],
            )?
            .ok_or_else(|| denied(IsolationErrorCode::JobNotPending))?;
        match text(&job, "status") {
            Some("complete") => return Ok(Turn::Complete),
            Some("pending" | "running") => {}
            _ => return Err(denied(IsolationErrorCode::JobNotPending)),
        }
        let window: RestoreWindow = text(&job, "params_json")
            .and_then(|p| serde_json::from_str(p).ok())
            .ok_or_else(|| denied(IsolationErrorCode::InvalidJob))?;
        let mut cursor = text(&job, "progress_json")
            .and_then(|p| serde_json::from_str::<RestoreProgress>(p).ok())
            .ok_or_else(|| denied(IsolationErrorCode::InvalidJob))?
            .cursor;
        for _ in 0..RESTORE_BATCHES_PER_TURN {
            cursor = self.restore_window_batch(&window, cursor)?;
            if cursor.is_none() {
                break;
            }
        }
        let progress = json(&RestoreProgress { cursor })?;
        self.finish_turn(job_id, cursor.is_none(), progress)
    }

    pub fn ensure_supersede_repair(&mut self) -> Result<()> {
        if !self.organization_claimed()? {
            return Ok(());
        }
        let now = self.now.clone();
        self.run(
            "INSERT OR IGNORE INTO org_jobs(id,kind,status,params_json,progress_json,created_at) VALUES(?,'supersede-audience-repair','pending','{}',?,?)",
            &[SUPERSEDE_REPAIR_JOB.into(), json(&RepairProgress { rowid: 0 })?.into(), now.into()],
        )?;
        Ok(())
    }

    pub fn rearm_supersede_repair(&mut self) -> Result<Option<String>> {
        if !self.organization_claimed()? {
            return Ok(None);
        }
        let now = self.now.clone();
        self.run(
            "INSERT INTO org_jobs(id,kind,status,params_json,progress_json,created_at) VALUES(?,'supersede-audience-repair','pending','{}',?,?) ON CONFLICT(id) DO UPDATE SET status=CASE WHEN org_jobs.status IN ('running','failed') AND org_jobs.started_at IS NOT NULL THEN 'running' ELSE 'pending' END,progress_json=excluded.progress_json,error=NULL,finished_at=NULL",
            &[SUPERSEDE_REPAIR_JOB.into(), json(&RepairProgress { rowid: 0 })?.into(), now.into()],
        )?;
        Ok(Some(SUPERSEDE_REPAIR_JOB.to_owned()))
    }

    pub fn repair_supersede_audience(&mut self, job_id: &str) -> Result<Turn> {
        let job = self
            .one(
                "SELECT status,progress_json FROM org_jobs WHERE id=? AND kind='supersede-audience-repair'",
                &[job_id.into()],
            )?
            .ok_or_else(|| denied(IsolationErrorCode::JobNotPending))?;
        match text(&job, "status") {
            Some("complete") => return Ok(Turn::Complete),
            Some("pending" | "running") => {}
            _ => return Err(denied(IsolationErrorCode::JobNotPending)),
        }
        let mut progress: RepairProgress = text(&job, "progress_json")
            .and_then(|p| serde_json::from_str(p).ok())
            .filter(|p: &RepairProgress| p.rowid >= 0)
            .ok_or_else(|| denied(IsolationErrorCode::InvalidJob))?;
        let end = self
            .one("SELECT COALESCE(MAX(rowid),0) AS last FROM memories", &[])?
            .and_then(|r| r.get("last").and_then(Value::as_i64))
            .unwrap_or_default();
        let covers = read_audience_covers_sql("p", "s")?;
        for _ in 0..REPAIR_WINDOWS_PER_TURN {
            let links = self.rows(
                &format!("SELECT p.id,p.superseded_by,p.superseded_at,p.superseded_reason FROM memories p JOIN memories s ON s.id=p.superseded_by WHERE p.rowid>? AND p.rowid<=? AND NOT {covers} ORDER BY p.rowid"),
                &[progress.rowid.into(), (progress.rowid + REPAIR_WINDOW).into()],
            )?;
            for row in &links {
                let link = Link::parse(row).ok_or_else(|| invalid("invalid_supersede_link"))?;
                self.detach_link(&link, "repair")?;
            }
            progress.rowid += REPAIR_WINDOW;
            if progress.rowid >= end {
                break;
            }
        }
        let done = progress.rowid >= end;
        let progress = json(&progress)?;
        self.finish_turn(job_id, done, progress)
    }
}
