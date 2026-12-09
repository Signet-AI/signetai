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
    #[error("{0}")]
    Invalid(String),
}

pub type Result<T> = std::result::Result<T, Error>;
