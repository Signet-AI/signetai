use super::{Artifacts, ColumnArtifact, Migration};

#[path = "v180_hook_transcript_uploads.rs"]
mod v180_hook_transcript_uploads;
#[path = "v181_key_session_binding.rs"]
mod v181_key_session_binding;
#[path = "v182_import_classification.rs"]
mod v182_import_classification;

pub(super) static MIGRATIONS: &[Migration] = &[
    Migration {
        version: 180,
        name: "hook-transcript-uploads",
        up: v180_hook_transcript_uploads::up,
        artifacts: Some(v180_hook_transcript_uploads::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 181,
        name: "key-session-binding",
        up: v181_key_session_binding::up,
        artifacts: Some(v181_key_session_binding::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 182,
        name: "import-classification",
        up: v182_import_classification::up,
        artifacts: Some(v182_import_classification::ARTIFACTS),
        foreign_keys_off: false,
    },
];
