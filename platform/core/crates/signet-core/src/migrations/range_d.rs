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
    Migration {
        version: 199,
        name: "Integrity checkpoint adoption",
        up: super::v199_integrity_checkpoints::up,
        artifacts: Some(super::v199_integrity_checkpoints::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 200,
        name: "Capture job lifecycle",
        up: super::v200_capture_job_lifecycle::up,
        artifacts: Some(super::v200_capture_job_lifecycle::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 201,
        name: "Artifact head freshness",
        up: super::v201_artifact_head_freshness::up,
        artifacts: Some(super::v201_artifact_head_freshness::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 202,
        name: "Authority version",
        up: super::v202_authority_version::up,
        artifacts: Some(super::v202_authority_version::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 203,
        name: "Projection cursor generation",
        up: super::v203_projection_cursor_generation::up,
        artifacts: Some(super::v203_projection_cursor_generation::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 204,
        name: "Relabel admission triggers",
        up: super::v204_relabel_admission::up,
        artifacts: Some(super::v204_relabel_admission::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 205,
        name: "Dreaming pass inference targets",
        up: super::v205_dreaming_pass_inference_targets::up,
        artifacts: Some(super::v205_dreaming_pass_inference_targets::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 206,
        name: "Dreaming attention write identity",
        up: super::v206_dreaming_attention_write_id::up,
        artifacts: Some(super::v206_dreaming_attention_write_id::ARTIFACTS),
        foreign_keys_off: false,
    },
];
