use super::Migration;
use super::v197_workspace_ordering;

pub(super) const MIGRATIONS: &[Migration] = &[Migration {
    version: 197,
    name: "Workspace ordering",
    up: v197_workspace_ordering::up,
    artifacts: Some(v197_workspace_ordering::ARTIFACTS),
    foreign_keys_off: false,
}];
