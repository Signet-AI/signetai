#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("sqlite: {message}")]
    Sqlite { code: i32, message: String },
    #[error(
        "Migration {version} ({name}) failed: {detail}\n\nYour data is safe — the failed migration was rolled back.\nPlease report this at https://github.com/Signet-AI/signetai/issues\nwith the error message above and your signetai version."
    )]
    Migration {
        version: u32,
        name: &'static str,
        detail: String,
    },
    #[error(
        "Database schema version {applied} is newer than this build supports ({supported}). Update Signet."
    )]
    SchemaTooNew { applied: i64, supported: u32 },
    #[error("stale owner epoch {expected}; current epoch is {actual:?}")]
    StaleEpoch { expected: u64, actual: Option<u64> },
    #[error("request id {request_id} already belongs to operation {stored_op}, not {op}")]
    RequestIdConflict {
        request_id: String,
        stored_op: String,
        op: String,
    },
    #[error("transaction rollback failed after {cause}: {rollback}")]
    Rollback {
        cause: Box<Error>,
        rollback: Box<Error>,
    },
    #[error("WORKSPACE_LOCK: {0}")]
    WorkspaceLock(String),
    #[error("classified destination")]
    ClassifiedDestination,
    #[error("AUTHORITY_CHANGED: operation authority changed")]
    AuthorityChanged,
    #[error("{}", .0.code())]
    Isolation(crate::isolation_contract::IsolationErrorCode),
    #[error("Transcript turns must be staged before they are stored")]
    TranscriptStageRequired,
    #[error("targetVersion is supported only by migrate")]
    TargetVersion,
    #[error("Export snapshot expired")]
    SnapshotExpired,
    #[error("RESTART_REQUIRED: export snapshot unavailable after owner restart")]
    RestartRequired,
    #[error("Core operation deadline exceeded")]
    Deadline,
    #[error("DB owner parent exited; commit refused")]
    OwnerOrphaned,
    #[error("DB owner is retiring; commit refused")]
    OwnerRetiring,
    #[error("{0}")]
    LimitExceeded(String),
    #[error("unsupported core operation: {0}")]
    Unsupported(String),
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    Invalid(String),
}

pub type Result<T> = std::result::Result<T, Error>;
