#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("sqlite: {message}")]
    Sqlite { code: i32, message: String },
    #[error("migration {version} ({name}) failed: {detail}")]
    Migration {
        version: u32,
        name: &'static str,
        detail: String,
    },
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
    #[error("{0}")]
    Invalid(String),
}

pub type Result<T> = std::result::Result<T, Error>;
