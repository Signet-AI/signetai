use std::collections::VecDeque;

use serde::{Deserialize, Serialize};

use crate::{Error, Result};

pub const MAX_CLASS_JOBS: usize = 64;
pub const MAX_WORK_UNITS: f64 = 10_000.0;
pub const MAX_DEADLINE_MS: u64 = 60_000;
pub const MAX_MAINTENANCE_DEADLINE_MS: u64 = 900_000;
pub const HARD_DEADLINE_GRACE_MS: u64 = 1_000;
const MAX_FOREGROUND_BURST: u8 = 32;
const MAX_METADATA_BURST: u8 = 8;
const FOREGROUND_GRACE_MS: u64 = 15;
const MAINTENANCE_STARVATION_MS: u64 = 250;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum Lane {
    Read,
    Write,
    Maintenance,
    Verify,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum WorkloadClass {
    Foreground,
    Maintenance,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum Cancellation {
    Pending,
    Requested,
    Started,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Completed,
    Cancelled,
    TimedOut,
    Failed,
    OwnerDied,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum AdmissionState {
    Open,
    Draining,
    Closed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Job {
    pub id: String,
    pub lane: Lane,
    pub workload_class: WorkloadClass,
    pub enqueued_at: u64,
    pub deadline_at: u64,
    pub estimated_work_units: f64,
    pub metadata_read: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum Rejection {
    QueueFull,
    WorkBudget,
    WritesBlocked,
    MigrationInProgress,
    DuplicateId,
    InvalidJob,
    OwnerDied,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Admission {
    Admitted,
    Rejected { reason: Rejection },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Effect {
    Started {
        job_id: String,
    },
    CallerCancelled {
        job_id: String,
    },
    CallerTimedOut {
        job_id: String,
    },
    Finished {
        job_id: String,
        outcome: Outcome,
        committed: Option<bool>,
    },
    RetireOwner {
        job_id: String,
    },
}

#[derive(Debug, Clone)]
struct Entry {
    job: Job,
    cancellation: Cancellation,
    caller_settled: bool,
    deadlines: DeadlineUpdate,
}

#[derive(Debug, Clone)]
pub struct Queue {
    generation: String,
    admission: AdmissionState,
    alive: bool,
    writes_blocked: bool,
    queued: VecDeque<Entry>,
    active: Option<Entry>,
    foreground_streak: u8,
    metadata_streak: u8,
    last_foreground_at: u64,
    last_maintenance_at: u64,
}

impl Queue {
    pub fn new(generation: String, now: u64) -> Result<Self> {
        if generation.is_empty() {
            return Err(Error::Invalid("generation is required".into()));
        }
        Ok(Self {
            generation,
            admission: AdmissionState::Open,
            alive: true,
            writes_blocked: false,
            queued: VecDeque::new(),
            active: None,
            foreground_streak: 0,
            metadata_streak: 0,
            last_foreground_at: 0,
            last_maintenance_at: now,
        })
    }

    pub fn admit(&mut self, job: Job, generation: &str, now: u64) -> Admission {
        let reason = self.rejection(&job, generation, now);
        if let Some(reason) = reason {
            return Admission::Rejected { reason };
        }
        self.queued.push_back(Entry {
            deadlines: DeadlineUpdate {
                soft_deadline_at: Some(job.deadline_at),
                hard_deadline_at: None,
            },
            job,
            cancellation: Cancellation::Pending,
            caller_settled: false,
        });
        Admission::Admitted
    }

    fn rejection(&self, job: &Job, generation: &str, now: u64) -> Option<Rejection> {
        if !self.alive {
            return Some(Rejection::OwnerDied);
        }
        if self.writes_blocked && matches!(job.lane, Lane::Write | Lane::Maintenance) {
            return Some(Rejection::WritesBlocked);
        }
        if job.id.is_empty()
            || job.enqueued_at > now
            || job.deadline_at <= job.enqueued_at
            || !job.estimated_work_units.is_finite()
            || job.estimated_work_units < 0.0
            || (job.metadata_read && job.lane != Lane::Read)
        {
            return Some(Rejection::InvalidJob);
        }
        let max_deadline = match job.lane {
            Lane::Maintenance | Lane::Verify => MAX_MAINTENANCE_DEADLINE_MS,
            _ => MAX_DEADLINE_MS,
        };
        if job.deadline_at - job.enqueued_at > max_deadline
            || job.estimated_work_units > MAX_WORK_UNITS
        {
            return Some(Rejection::WorkBudget);
        }
        let entries = || self.queued.iter().chain(self.active.iter());
        if entries().any(|entry| entry.job.id == job.id) {
            return Some(Rejection::DuplicateId);
        }
        if entries()
            .filter(|entry| entry.job.workload_class == job.workload_class)
            .count()
            >= MAX_CLASS_JOBS
        {
            return Some(Rejection::QueueFull);
        }
        if self.admission != AdmissionState::Open || generation != self.generation {
            return Some(Rejection::MigrationInProgress);
        }
        None
    }

    pub fn next_runnable(&self, now: u64) -> Option<&Job> {
        self.next_index(now)
            .and_then(|index| self.queued.get(index))
            .map(|entry| &entry.job)
    }

    fn next_index(&self, now: u64) -> Option<usize> {
        if !self.alive || self.active.is_some() {
            return None;
        }
        let foreground = |entry: &&Entry| entry.job.workload_class == WorkloadClass::Foreground;
        let has_foreground = self
            .queued
            .iter()
            .any(|entry| entry.job.workload_class == WorkloadClass::Foreground);
        let maintenance = self
            .queued
            .iter()
            .position(|entry| entry.job.workload_class == WorkloadClass::Maintenance);
        if !has_foreground
            && maintenance.is_some()
            && now.saturating_sub(self.last_maintenance_at) < MAINTENANCE_STARVATION_MS
            && now.saturating_sub(self.last_foreground_at) < FOREGROUND_GRACE_MS
        {
            return None;
        }
        if has_foreground
            && (maintenance.is_none() || self.foreground_streak < MAX_FOREGROUND_BURST)
        {
            let metadata = self
                .queued
                .iter()
                .enumerate()
                .find(|(_, entry)| foreground(entry) && entry.job.metadata_read)
                .map(|(i, _)| i);
            let corpus = self
                .queued
                .iter()
                .enumerate()
                .find(|(_, entry)| foreground(entry) && !entry.job.metadata_read)
                .map(|(i, _)| i);
            if metadata.is_some() && (self.metadata_streak < MAX_METADATA_BURST || corpus.is_none())
            {
                metadata
            } else {
                corpus
            }
        } else {
            maintenance
        }
    }

    pub fn start(&mut self, job_id: &str, now: u64) -> Result<Vec<Effect>> {
        let index = self
            .next_index(now)
            .ok_or_else(|| Error::Invalid("no runnable job".into()))?;
        if self
            .queued
            .get(index)
            .is_none_or(|entry| entry.job.id != job_id)
        {
            return Err(Error::Invalid("job is not next runnable".into()));
        }
        let mut entry = self
            .queued
            .remove(index)
            .ok_or_else(|| Error::Invalid("queued job missing".into()))?;
        if entry.job.workload_class == WorkloadClass::Maintenance {
            self.foreground_streak = 0;
            self.last_maintenance_at = now;
        } else {
            self.foreground_streak = self
                .foreground_streak
                .saturating_add(1)
                .min(MAX_FOREGROUND_BURST);
            self.metadata_streak = if entry.job.metadata_read {
                self.metadata_streak
                    .saturating_add(1)
                    .min(MAX_METADATA_BURST)
            } else {
                0
            };
        }
        let mut effects = vec![Effect::Started {
            job_id: job_id.into(),
        }];
        let outcome = if entry.cancellation == Cancellation::Requested {
            entry.cancellation = Cancellation::Started;
            Some(Outcome::Cancelled)
        } else if now >= entry.job.deadline_at {
            Some(Outcome::TimedOut)
        } else {
            None
        };
        if let Some(outcome) = outcome {
            self.finish_time(&entry.job, now);
            effects.push(Effect::Finished {
                job_id: job_id.into(),
                outcome,
                committed: Some(false),
            });
            self.close_if_drained();
        } else {
            entry.deadlines.hard_deadline_at =
                Some(entry.job.deadline_at.saturating_add(HARD_DEADLINE_GRACE_MS));
            self.active = Some(entry);
        }
        Ok(effects)
    }

    pub fn request_cancel(&mut self, job_id: &str, _now: u64) -> Vec<Effect> {
        if let Some(active) = self.active.as_mut().filter(|entry| entry.job.id == job_id) {
            active.cancellation = Cancellation::Requested;
            return Vec::new();
        }
        let Some(entry) = self.queued.iter_mut().find(|entry| entry.job.id == job_id) else {
            return Vec::new();
        };
        entry.cancellation = Cancellation::Requested;
        if entry.caller_settled {
            return Vec::new();
        }
        entry.caller_settled = true;
        vec![Effect::CallerCancelled {
            job_id: job_id.into(),
        }]
    }

    pub fn complete(
        &mut self,
        job_id: &str,
        completion: Completion,
        now: u64,
    ) -> Result<Vec<Effect>> {
        let entry = self
            .active
            .as_ref()
            .filter(|entry| entry.job.id == job_id)
            .ok_or_else(|| Error::Invalid("job is not active".into()))?;
        if completion.committed && completion.cancelled {
            return Err(Error::Invalid("committed job cannot be cancelled".into()));
        }
        let outcome = if completion.failed {
            Outcome::Failed
        } else if completion.committed {
            Outcome::Completed
        } else if completion.cancelled {
            Outcome::Cancelled
        } else if entry.job.lane == Lane::Read && now >= entry.job.deadline_at {
            Outcome::TimedOut
        } else if entry.cancellation == Cancellation::Requested {
            Outcome::Cancelled
        } else {
            Outcome::Completed
        };
        let caller_timed_out = outcome == Outcome::Completed
            && entry.job.lane == Lane::Read
            && now >= entry.job.deadline_at
            && !entry.caller_settled;
        let entry = self
            .active
            .take()
            .ok_or_else(|| Error::Invalid("job is not active".into()))?;
        self.finish_time(&entry.job, now);
        self.close_if_drained();
        let mut effects = Vec::new();
        if caller_timed_out {
            effects.push(Effect::CallerTimedOut {
                job_id: job_id.into(),
            });
        }
        effects.push(Effect::Finished {
            job_id: job_id.into(),
            outcome,
            committed: Some(completion.committed),
        });
        Ok(effects)
    }

    pub fn expire(&mut self, now: u64) -> Vec<Effect> {
        let mut effects = Vec::new();
        for entry in self.queued.iter_mut().chain(self.active.iter_mut()) {
            if entry
                .deadlines
                .soft_deadline_at
                .is_some_and(|deadline| now >= deadline)
                && !entry.caller_settled
            {
                entry.caller_settled = true;
                entry.cancellation = Cancellation::Requested;
                effects.push(Effect::CallerTimedOut {
                    job_id: entry.job.id.clone(),
                });
            }
        }
        if let Some(entry) = self.active.as_ref().filter(|entry| {
            entry
                .deadlines
                .hard_deadline_at
                .is_some_and(|deadline| now >= deadline)
        }) {
            effects.push(Effect::RetireOwner {
                job_id: entry.job.id.clone(),
            });
            effects.extend(self.owner_died(now));
        }
        effects
    }

    pub fn set_deadlines(
        &mut self,
        job_id: &str,
        deadlines: DeadlineUpdate,
        now: u64,
    ) -> Result<()> {
        if let (Some(soft), Some(hard)) = (deadlines.soft_deadline_at, deadlines.hard_deadline_at)
            && hard < soft
        {
            return Err(Error::Invalid(
                "hard deadline precedes soft deadline".into(),
            ));
        }
        let entry = self
            .queued
            .iter_mut()
            .chain(self.active.iter_mut())
            .find(|entry| entry.job.id == job_id && !entry.caller_settled)
            .ok_or_else(|| Error::Invalid("job is not pending".into()))?;
        let limit = match entry.job.lane {
            Lane::Maintenance | Lane::Verify => MAX_MAINTENANCE_DEADLINE_MS,
            _ => MAX_DEADLINE_MS,
        }
        .saturating_add(HARD_DEADLINE_GRACE_MS);
        if [deadlines.soft_deadline_at, deadlines.hard_deadline_at]
            .into_iter()
            .flatten()
            .any(|deadline| deadline.saturating_sub(now) > limit)
        {
            return Err(Error::Invalid("deadline rearm exceeds lane budget".into()));
        }
        entry.deadlines = deadlines;
        Ok(())
    }

    pub fn owner_died(&mut self, now: u64) -> Vec<Effect> {
        self.alive = false;
        let active_id = self.active.as_ref().map(|entry| entry.job.id.clone());
        let entries: Vec<_> = self
            .active
            .take()
            .into_iter()
            .chain(self.queued.drain(..))
            .collect();
        let effects = entries
            .into_iter()
            .map(|entry| {
                self.finish_time(&entry.job, now);
                let committed = if active_id.as_deref() == Some(entry.job.id.as_str()) {
                    None
                } else {
                    Some(false)
                };
                Effect::Finished {
                    job_id: entry.job.id,
                    outcome: Outcome::OwnerDied,
                    committed,
                }
            })
            .collect();
        self.close_if_drained();
        effects
    }

    pub fn set_write_blocked(&mut self, blocked: bool, now: u64) -> Vec<Effect> {
        self.writes_blocked = blocked;
        if !blocked {
            return Vec::new();
        }
        let jobs: Vec<_> = self
            .queued
            .iter()
            .chain(self.active.iter())
            .filter(|entry| matches!(entry.job.lane, Lane::Write | Lane::Maintenance))
            .map(|entry| entry.job.id.clone())
            .collect();
        jobs.iter()
            .flat_map(|id| self.request_cancel(id, now))
            .collect()
    }

    pub fn begin_drain(&mut self, _now: u64) {
        if self.admission == AdmissionState::Open {
            self.admission = AdmissionState::Draining;
        }
        self.close_if_drained();
    }

    fn close_if_drained(&mut self) {
        if self.admission == AdmissionState::Draining
            && self.active.is_none()
            && self.queued.is_empty()
        {
            self.admission = AdmissionState::Closed;
        }
    }

    fn finish_time(&mut self, job: &Job, now: u64) {
        if job.workload_class == WorkloadClass::Foreground {
            self.last_foreground_at = now;
        }
    }

    pub fn apply(&mut self, request: QueueRequest) -> Result<QueueResponse> {
        if request.request_id().is_some_and(str::is_empty) {
            return Err(Error::Invalid("request id must not be empty".into()));
        }
        match request {
            QueueRequest::Admit {
                job,
                generation,
                now,
                ..
            } => Ok(QueueResponse::Admission(self.admit(job, &generation, now))),
            QueueRequest::NextRunnable { now } => {
                Ok(QueueResponse::Runnable(self.next_runnable(now).cloned()))
            }
            QueueRequest::Start { job_id, now, .. } => {
                self.start(&job_id, now).map(QueueResponse::Effects)
            }
            QueueRequest::Cancel { job_id, now, .. } => {
                Ok(QueueResponse::Effects(self.request_cancel(&job_id, now)))
            }
            QueueRequest::Complete {
                job_id,
                completion,
                now,
                ..
            } => self
                .complete(&job_id, completion, now)
                .map(QueueResponse::Effects),
            QueueRequest::Expire { now, .. } => Ok(QueueResponse::Effects(self.expire(now))),
            QueueRequest::OwnerDied { now, .. } => Ok(QueueResponse::Effects(self.owner_died(now))),
            QueueRequest::SetWriteBlocked { blocked, now, .. } => {
                Ok(QueueResponse::Effects(self.set_write_blocked(blocked, now)))
            }
            QueueRequest::SetDeadlines {
                job_id,
                deadlines,
                now,
                ..
            } => {
                self.set_deadlines(&job_id, deadlines, now)?;
                Ok(QueueResponse::Effects(Vec::new()))
            }
            QueueRequest::BeginDrain { now, .. } => {
                self.begin_drain(now);
                Ok(QueueResponse::Effects(Vec::new()))
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeadlineUpdate {
    pub soft_deadline_at: Option<u64>,
    pub hard_deadline_at: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct Completion {
    pub committed: bool,
    pub failed: bool,
    pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum QueueRequest {
    #[serde(rename = "queue.admit")]
    Admit {
        request_id: String,
        now: u64,
        generation: String,
        job: Job,
    },
    #[serde(rename = "queue.next_runnable")]
    NextRunnable { now: u64 },
    #[serde(rename = "queue.start")]
    Start {
        request_id: String,
        now: u64,
        job_id: String,
    },
    #[serde(rename = "queue.cancel")]
    Cancel {
        request_id: String,
        now: u64,
        job_id: String,
    },
    #[serde(rename = "queue.complete")]
    Complete {
        request_id: String,
        now: u64,
        job_id: String,
        completion: Completion,
    },
    #[serde(rename = "queue.expire")]
    Expire { request_id: String, now: u64 },
    #[serde(rename = "queue.owner_died")]
    OwnerDied { request_id: String, now: u64 },
    #[serde(rename = "queue.set_write_blocked")]
    SetWriteBlocked {
        request_id: String,
        now: u64,
        blocked: bool,
    },
    #[serde(rename = "queue.set_deadlines")]
    SetDeadlines {
        request_id: String,
        now: u64,
        job_id: String,
        deadlines: DeadlineUpdate,
    },
    #[serde(rename = "queue.begin_drain")]
    BeginDrain { request_id: String, now: u64 },
}

impl QueueRequest {
    pub fn request_id(&self) -> Option<&str> {
        match self {
            Self::NextRunnable { .. } => None,
            Self::Admit { request_id, .. }
            | Self::Start { request_id, .. }
            | Self::Cancel { request_id, .. }
            | Self::Complete { request_id, .. }
            | Self::Expire { request_id, .. }
            | Self::OwnerDied { request_id, .. }
            | Self::SetWriteBlocked { request_id, .. }
            | Self::SetDeadlines { request_id, .. }
            | Self::BeginDrain { request_id, .. } => Some(request_id),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum QueueResponse {
    Admission(Admission),
    Runnable(Option<Job>),
    Effects(Vec<Effect>),
}
