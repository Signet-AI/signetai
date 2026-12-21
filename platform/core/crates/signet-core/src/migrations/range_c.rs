use super::{Artifacts, ColumnArtifact, Migration};

#[path = "v177_classifications.rs"]
mod v177_classifications;
#[path = "v178_write_inheritance.rs"]
mod v178_write_inheritance;
#[path = "v179_dreaming_evidence_leases.rs"]
pub(super) mod v179_dreaming_evidence_leases;
#[path = "v180_hook_transcript_uploads.rs"]
mod v180_hook_transcript_uploads;
#[path = "v181_key_session_binding.rs"]
mod v181_key_session_binding;
#[path = "v182_import_classification.rs"]
mod v182_import_classification;
#[path = "v183_legacy_child_scope.rs"]
mod v183_legacy_child_scope;
#[path = "v184_credential_authority.rs"]
mod v184_credential_authority;
#[path = "v185_import_content_registry.rs"]
mod v185_import_content_registry;
#[path = "v186_vector_admission_shards.rs"]
mod v186_vector_admission_shards;
#[path = "v187_write_provenance.rs"]
mod v187_write_provenance;
#[path = "v188_fts_admission_shards.rs"]
mod v188_fts_admission_shards;
#[path = "v189_fts_partition_repair.rs"]
mod v189_fts_partition_repair;
#[path = "v190_fts_admission_writers.rs"]
mod v190_fts_admission_writers;
#[path = "v191_hook_finalization.rs"]
mod v191_hook_finalization;
#[path = "v192_supersede_audience_records.rs"]
mod v192_supersede_audience_records;
#[path = "v193_organization_agent.rs"]
mod v193_organization_agent;
#[path = "v194_everyone_team.rs"]
mod v194_everyone_team;
#[path = "v195_organization_email.rs"]
mod v195_organization_email;
#[path = "v196_invite_mail_token.rs"]
mod v196_invite_mail_token;

pub(super) static MIGRATIONS: &[Migration] = &[
    Migration {
        version: 177,
        name: "classifications",
        up: v177_classifications::up,
        artifacts: Some(v177_classifications::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 178,
        name: "write-inheritance",
        up: v178_write_inheritance::up,
        artifacts: Some(v178_write_inheritance::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 179,
        name: "dreaming-evidence-leases",
        up: v179_dreaming_evidence_leases::up,
        artifacts: Some(v179_dreaming_evidence_leases::ARTIFACTS),
        foreign_keys_off: true,
    },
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
        version: 183,
        name: "legacy-child-scope",
        up: v183_legacy_child_scope::up,
        artifacts: Some(v183_legacy_child_scope::ARTIFACTS),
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
        version: 185,
        name: "import-content-registry",
        up: v185_import_content_registry::up,
        artifacts: Some(v185_import_content_registry::ARTIFACTS),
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
        version: 187,
        name: "write-provenance",
        up: v187_write_provenance::up,
        artifacts: Some(v187_write_provenance::ARTIFACTS),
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
    Migration {
        version: 191,
        name: "hook-finalization",
        up: v191_hook_finalization::up,
        artifacts: Some(v191_hook_finalization::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 192,
        name: "supersede-audience-records",
        up: v192_supersede_audience_records::up,
        artifacts: Some(v192_supersede_audience_records::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 193,
        name: "organization-agent",
        up: v193_organization_agent::up,
        artifacts: Some(v193_organization_agent::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 194,
        name: "everyone-team",
        up: v194_everyone_team::up,
        artifacts: Some(v194_everyone_team::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 195,
        name: "organization-email",
        up: v195_organization_email::up,
        artifacts: Some(v195_organization_email::ARTIFACTS),
        foreign_keys_off: false,
    },
    Migration {
        version: 196,
        name: "invite-mail-token",
        up: v196_invite_mail_token::up,
        artifacts: Some(v196_invite_mail_token::ARTIFACTS),
        foreign_keys_off: false,
    },
];
pub use v177_classifications::{
    backfill_evidence_citations, configure_evidence_purge_connection,
    install_evidence_purge_lifecycle, install_write_guards,
};
