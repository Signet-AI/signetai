use super::{Migration, v197_workspace_ordering, v198_telemetry_export_keysets};

pub(super) const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 197,
        name: "Workspace ordering",
        up: v197_workspace_ordering::up,
        artifacts: Some(v197_workspace_ordering::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 198,
        name: "Telemetry export keysets",
        up: v198_telemetry_export_keysets::up,
        artifacts: Some(v198_telemetry_export_keysets::ARTIFACTS),
        foreign_keys_off: false,
    },
];
