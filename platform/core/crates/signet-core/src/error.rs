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
    #[error("{0}")]
    Invalid(String),
}

pub type Result<T> = std::result::Result<T, Error>;
