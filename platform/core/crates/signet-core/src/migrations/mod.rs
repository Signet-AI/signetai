use crate::error::Result;
use crate::storage::Connection;

pub mod runner;

mod range_a;
mod range_b;
mod range_c;

pub type Up = fn(&mut dyn Connection) -> Result<()>;

#[derive(Debug, Clone, Copy)]
pub struct ColumnArtifact {
    pub table: &'static str,
    pub column: &'static str,
    pub optional: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Artifacts {
    pub tables: &'static [&'static str],
    pub indexes: &'static [&'static str],
    pub columns: &'static [ColumnArtifact],
}

#[derive(Debug, Clone, Copy)]
pub struct Migration {
    pub version: u32,
    pub name: &'static str,
    pub up: Up,
    pub artifacts: Option<Artifacts>,
    pub foreign_keys_off: bool,
}

pub fn registry() -> impl Iterator<Item = &'static Migration> {
    range_a::MIGRATIONS
        .iter()
        .chain(range_b::MIGRATIONS)
        .chain(range_c::MIGRATIONS)
}
