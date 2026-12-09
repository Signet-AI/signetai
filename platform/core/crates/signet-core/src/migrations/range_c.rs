use super::{Artifacts, ColumnArtifact, Migration};

#[path = "v180_hook_transcript_uploads.rs"]
mod v180_hook_transcript_uploads;
#[path = "v181_key_session_binding.rs"]
mod v181_key_session_binding;
#[path = "v182_import_classification.rs"]
mod v182_import_classification;
#[path = "v184_credential_authority.rs"]
mod v184_credential_authority;
#[path = "v186_vector_admission_shards.rs"]
mod v186_vector_admission_shards;
#[path = "v188_fts_admission_shards.rs"]
mod v188_fts_admission_shards;
#[path = "v189_fts_partition_repair.rs"]
mod v189_fts_partition_repair;
#[path = "v190_fts_admission_writers.rs"]
mod v190_fts_admission_writers;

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
    Migration {
        version: 184,
        name: "credential-authority",
        up: v184_credential_authority::up,
        artifacts: Some(v184_credential_authority::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 186,
        name: "vector-admission-shards",
        up: v186_vector_admission_shards::up,
        artifacts: Some(v186_vector_admission_shards::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 188,
        name: "fts-admission-shards",
        up: v188_fts_admission_shards::up,
        artifacts: Some(v188_fts_admission_shards::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 189,
        name: "fts-partition-repair",
        up: v189_fts_partition_repair::up,
        artifacts: Some(v189_fts_partition_repair::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 190,
        name: "fts-admission-writers",
        up: v190_fts_admission_writers::up,
        artifacts: Some(v190_fts_admission_writers::ARTIFACTS),
        foreign_keys_off: false,
    },
];
