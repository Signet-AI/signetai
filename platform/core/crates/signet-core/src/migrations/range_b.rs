use super::{Artifacts, ColumnArtifact, Migration};
use crate::error::Result;
use crate::storage::{Connection, Params, Value};
use std::collections::HashSet;

fn columns(conn: &mut dyn Connection, table: &str) -> Result<HashSet<String>> {
    let rows = conn.query(&format!("PRAGMA table_info({table})"), Params::None)?;
    let Some(index) = rows.column("name") else {
        return Ok(HashSet::new());
    };
    Ok(rows
        .rows
        .iter()
        .filter_map(|row| row.get(index).and_then(Value::as_str).map(str::to_owned))
        .collect())
}
fn has_column(conn: &mut dyn Connection, table: &str, column: &str) -> Result<bool> {
    Ok(columns(conn, table)?.contains(column))
}
fn has_table(conn: &mut dyn Connection, table: &str) -> Result<bool> {
    Ok(!conn
        .query(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            Params::Positional(&[table.into()]),
        )?
        .is_empty())
}
fn add_column(
    conn: &mut dyn Connection,
    table: &str,
    column: &str,
    definition: &str,
) -> Result<()> {
    if !has_column(conn, table, column)? {
        conn.execute_batch(&format!(
            "ALTER TABLE {table} ADD COLUMN {column} {definition}"
        ))?;
    }
    Ok(())
}

#[path = "v096_retire_legacy_ingestion.rs"]
mod v096_retire_legacy_ingestion;

#[path = "v097_dreaming_failure_backoff.rs"]
mod v097_dreaming_failure_backoff;

#[path = "v098_dreaming_evidence_exclusions.rs"]
mod v098_dreaming_evidence_exclusions;

#[path = "v099_dreaming_tool_calls.rs"]
mod v099_dreaming_tool_calls;

#[path = "v100_dreaming_runbook.rs"]
mod v100_dreaming_runbook;

#[path = "v101_dreaming_attention.rs"]
mod v101_dreaming_attention;

#[path = "v102_attribute_semantic_memories.rs"]
mod v102_attribute_semantic_memories;

#[path = "v103_semantic_memory_kind.rs"]
mod v103_semantic_memory_kind;

#[path = "v104_derived_memory_provenance.rs"]
mod v104_derived_memory_provenance;

#[path = "v105_agent_scoped_entity_name.rs"]
mod v105_agent_scoped_entity_name;

#[path = "v106_memory_review_after.rs"]
mod v106_memory_review_after;

#[path = "v107_dreaming_pass_usage.rs"]
mod v107_dreaming_pass_usage;

#[path = "v108_embedding_usage.rs"]
mod v108_embedding_usage;

#[path = "v109_telemetry_install.rs"]
mod v109_telemetry_install;

#[path = "v110_memory_mention_join_index.rs"]
mod v110_memory_mention_join_index;

#[path = "v111_telemetry_first_use.rs"]
mod v111_telemetry_first_use;

#[path = "v112_telemetry_queue_ownership.rs"]
mod v112_telemetry_queue_ownership;

#[path = "v113_session_claims.rs"]
mod v113_session_claims;

#[path = "v114_memory_traversal_hydration_index.rs"]
mod v114_memory_traversal_hydration_index;

#[path = "v115_cross_agent_message_notifications.rs"]
mod v115_cross_agent_message_notifications;

#[path = "v116_acp_delivery_reconciliation.rs"]
mod v116_acp_delivery_reconciliation;

#[path = "v117_retire_summary_worker.rs"]
mod v117_retire_summary_worker;

#[path = "v118_queue_pressure_indices.rs"]
mod v118_queue_pressure_indices;

#[path = "v119_telemetry_version_observation.rs"]
mod v119_telemetry_version_observation;

#[path = "v120_source_lifecycle_telemetry.rs"]
mod v120_source_lifecycle_telemetry;

#[path = "v121_telemetry_delivery_health.rs"]
mod v121_telemetry_delivery_health;

#[path = "v122_dreaming_evidence_retry.rs"]
mod v122_dreaming_evidence_retry;

#[path = "v123_embedding_index_failures.rs"]
mod v123_embedding_index_failures;

#[path = "v124_import_derived_lifecycle.rs"]
mod v124_import_derived_lifecycle;

#[path = "v125_memory_content_safety.rs"]
mod v125_memory_content_safety;

#[path = "v126_dreaming_surprisal_attention.rs"]
mod v126_dreaming_surprisal_attention;

#[path = "v127_ontology_contradictions.rs"]
mod v127_ontology_contradictions;

#[path = "v128_bounded_queue_diagnostics.rs"]
mod v128_bounded_queue_diagnostics;

#[path = "v129_retire_structural_jobs.rs"]
mod v129_retire_structural_jobs;

#[path = "v130_embedding_repair_state.rs"]
mod v130_embedding_repair_state;

#[path = "v131_dreaming_evidence_consumption.rs"]
mod v131_dreaming_evidence_consumption;

#[path = "v132_observer_scoped_epistemic_assertions.rs"]
mod v132_observer_scoped_epistemic_assertions;

#[path = "v133_dreaming_memory_head.rs"]
mod v133_dreaming_memory_head;

#[path = "v134_scope_memory_head_entries.rs"]
mod v134_scope_memory_head_entries;

#[path = "v135_memory_head_publication.rs"]
mod v135_memory_head_publication;

#[path = "v136_memory_head_revisions.rs"]
mod v136_memory_head_revisions;

#[path = "v137_dreaming_head_manifest.rs"]
mod v137_dreaming_head_manifest;

#[path = "v138_bounded_status_projections.rs"]
mod v138_bounded_status_projections;

#[path = "v139_native_source_sync_state.rs"]
mod v139_native_source_sync_state;

#[path = "v140_transcript_recovery_frontier.rs"]
mod v140_transcript_recovery_frontier;

#[path = "v141_source_sync_checkpoints.rs"]
mod v141_source_sync_checkpoints;

#[path = "v142_source_sync_frontier.rs"]
mod v142_source_sync_frontier;

#[path = "v143_embedding_index_progress.rs"]
mod v143_embedding_index_progress;

#[path = "v144_memory_job_lease_token.rs"]
mod v144_memory_job_lease_token;

#[path = "v145_dreaming_evidence_reviews.rs"]
mod v145_dreaming_evidence_reviews;

#[path = "v146_source_transcript_import.rs"]
mod v146_source_transcript_import;

#[path = "v147_source_import_replay_file_slots.rs"]
mod v147_source_import_replay_file_slots;

#[path = "v148_source_import_attempt_provenance.rs"]
mod v148_source_import_attempt_provenance;

#[path = "v149_transcript_import_state_machine.rs"]
mod v149_transcript_import_state_machine;

#[path = "v150_memory_head_freshness.rs"]
mod v150_memory_head_freshness;

#[path = "v151_transcript_import_bytes.rs"]
mod v151_transcript_import_bytes;

#[path = "v152_memory_artifact_sha_index.rs"]
mod v152_memory_artifact_sha_index;

#[path = "v153_vector_repair_checkpoints.rs"]
mod v153_vector_repair_checkpoints;

#[path = "v154_transcript_capture_source_identity.rs"]
mod v154_transcript_capture_source_identity;

#[path = "v155_source_sync_failures.rs"]
mod v155_source_sync_failures;

#[path = "v156_embedding_repair_checkpoints.rs"]
mod v156_embedding_repair_checkpoints;

#[path = "v157_embedding_repair_progress.rs"]
mod v157_embedding_repair_progress;

#[path = "v158_dreaming_candidate_scan_index.rs"]
mod v158_dreaming_candidate_scan_index;

#[path = "v159_retire_obsolete_invocation_ledger.rs"]
mod v159_retire_obsolete_invocation_ledger;

#[path = "v160_import_admission_ledger.rs"]
mod v160_import_admission_ledger;

#[path = "v161_entity_prune_keyset_index.rs"]
mod v161_entity_prune_keyset_index;

#[path = "v162_generic_entity_prune_scan_generation.rs"]
mod v162_generic_entity_prune_scan_generation;

#[path = "v163_retire_memory_content_safety.rs"]
mod v163_retire_memory_content_safety;

#[path = "v164_claim_event_time.rs"]
mod v164_claim_event_time;

#[path = "v165_dreaming_history.rs"]
mod v165_dreaming_history;

#[path = "v166_dreaming_pass_peak_context.rs"]
mod v166_dreaming_pass_peak_context;

#[path = "v167_memories_fts_porter.rs"]
mod v167_memories_fts_porter;

#[path = "v168_retire_source_paragraph_claims.rs"]
mod v168_retire_source_paragraph_claims;

#[path = "v169_dreaming_evidence_review_cursor.rs"]
mod v169_dreaming_evidence_review_cursor;

#[path = "v170_dependency_history_compaction_state.rs"]
mod v170_dependency_history_compaction_state;

#[path = "v171_agent_wake_and_message_board.rs"]
mod v171_agent_wake_and_message_board;

#[path = "v172_dreaming_pass_policy.rs"]
mod v172_dreaming_pass_policy;

#[path = "v173_memory_artifact_native_path_index.rs"]
mod v173_memory_artifact_native_path_index;

#[path = "v174_session_transcript_deletions.rs"]
mod v174_session_transcript_deletions;

#[path = "v175_memory_artifact_manifest_path_repair.rs"]
mod v175_memory_artifact_manifest_path_repair;

#[path = "v176_organization_identity.rs"]
mod v176_organization_identity;

pub(super) static MIGRATIONS: &[Migration] = &[
    Migration {
        version: 96,
        name: "retire-legacy-ingestion",
        up: v096_retire_legacy_ingestion::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 97,
        name: "dreaming-failure-backoff",
        up: v097_dreaming_failure_backoff::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[ColumnArtifact {
                table: "dreaming_state",
                column: "last_failure_at",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 98,
        name: "dreaming-evidence-exclusions",
        up: v098_dreaming_evidence_exclusions::up,
        artifacts: Some(Artifacts {
            tables: &["dreaming_evidence_exclusions"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 99,
        name: "dreaming-tool-calls",
        up: v099_dreaming_tool_calls::up,
        artifacts: Some(Artifacts {
            tables: &["dreaming_tool_calls"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 100,
        name: "dreaming-runbook",
        up: v100_dreaming_runbook::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "dreaming_passes",
                    column: "evidence_window_json",
                    optional: false,
                },
                ColumnArtifact {
                    table: "dreaming_passes",
                    column: "runbook_json",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 101,
        name: "dreaming-attention",
        up: v101_dreaming_attention::up,
        artifacts: Some(Artifacts {
            tables: &["dreaming_attention"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 102,
        name: "attribute-semantic-memories",
        up: v102_attribute_semantic_memories::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 103,
        name: "semantic-memory-kind",
        up: v103_semantic_memory_kind::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 104,
        name: "derived-memory-provenance",
        up: v104_derived_memory_provenance::up,
        artifacts: Some(Artifacts {
            tables: &["derived_memory_sources"],
            indexes: &[],
            triggers: &[],
            columns: &[ColumnArtifact {
                table: "memories",
                column: "stale_at",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 105,
        name: "agent-scoped-entity-name",
        up: v105_agent_scoped_entity_name::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 106,
        name: "memory-review-after",
        up: v106_memory_review_after::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[ColumnArtifact {
                table: "memories",
                column: "review_after",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 107,
        name: "dreaming-pass-usage",
        up: v107_dreaming_pass_usage::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "dreaming_passes",
                    column: "tokens_input",
                    optional: false,
                },
                ColumnArtifact {
                    table: "dreaming_passes",
                    column: "tokens_output",
                    optional: false,
                },
                ColumnArtifact {
                    table: "dreaming_passes",
                    column: "tokens_cache_read",
                    optional: false,
                },
                ColumnArtifact {
                    table: "dreaming_passes",
                    column: "tokens_cache_write",
                    optional: false,
                },
                ColumnArtifact {
                    table: "dreaming_passes",
                    column: "tokens_cost",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 108,
        name: "embedding-usage",
        up: v108_embedding_usage::up,
        artifacts: Some(Artifacts {
            tables: &["embedding_usage"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 109,
        name: "telemetry-install",
        up: v109_telemetry_install::up,
        artifacts: Some(Artifacts {
            tables: &["telemetry_install"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 110,
        name: "memory-mention-join-index",
        up: v110_memory_mention_join_index::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 111,
        name: "telemetry-first-use",
        up: v111_telemetry_first_use::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "telemetry_install",
                    column: "first_remember_at",
                    optional: false,
                },
                ColumnArtifact {
                    table: "telemetry_install",
                    column: "first_recall_at",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 112,
        name: "telemetry-queue-ownership",
        up: v112_telemetry_queue_ownership::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "telemetry_events",
                    column: "source",
                    optional: false,
                },
                ColumnArtifact {
                    table: "telemetry_events",
                    column: "claim_token",
                    optional: false,
                },
                ColumnArtifact {
                    table: "telemetry_events",
                    column: "claimed_at",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 113,
        name: "session-claims",
        up: v113_session_claims::up,
        artifacts: Some(Artifacts {
            tables: &["session_claims"],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "session_claims",
                    column: "agent_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_claims",
                    column: "harness",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_claims",
                    column: "expires_at",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_claims",
                    column: "end_marker",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 114,
        name: "memory-traversal-hydration-index",
        up: v114_memory_traversal_hydration_index::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 115,
        name: "cross-agent-message-notifications",
        up: v115_cross_agent_message_notifications::up,
        artifacts: Some(Artifacts {
            tables: &["cross_agent_messages", "cross_agent_message_receipts"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 116,
        name: "acp-delivery-reconciliation",
        up: v116_acp_delivery_reconciliation::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "cross_agent_messages",
                    column: "delivery_state",
                    optional: false,
                },
                ColumnArtifact {
                    table: "cross_agent_messages",
                    column: "delivery_attempt_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "cross_agent_messages",
                    column: "delivery_lease_expires_at",
                    optional: false,
                },
                ColumnArtifact {
                    table: "cross_agent_messages",
                    column: "acp_base_url",
                    optional: false,
                },
                ColumnArtifact {
                    table: "cross_agent_messages",
                    column: "acp_target_agent_name",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 117,
        name: "retire-summary-worker",
        up: v117_retire_summary_worker::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "session_transcripts",
                    column: "completed_at",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_transcripts",
                    column: "content_hash",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 118,
        name: "queue-pressure-indices",
        up: v118_queue_pressure_indices::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 119,
        name: "telemetry-version-observation",
        up: v119_telemetry_version_observation::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[ColumnArtifact {
                table: "telemetry_install",
                column: "last_seen_version",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 120,
        name: "source-lifecycle-telemetry",
        up: v120_source_lifecycle_telemetry::up,
        artifacts: Some(Artifacts {
            tables: &["source_lifecycle_state"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 121,
        name: "telemetry-delivery-health",
        up: v121_telemetry_delivery_health::up,
        artifacts: Some(Artifacts {
            tables: &["telemetry_delivery_state"],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "telemetry_events",
                    column: "delivery_attempts",
                    optional: false,
                },
                ColumnArtifact {
                    table: "telemetry_events",
                    column: "last_attempt_at",
                    optional: false,
                },
                ColumnArtifact {
                    table: "telemetry_events",
                    column: "sent_at",
                    optional: false,
                },
                ColumnArtifact {
                    table: "telemetry_events",
                    column: "last_failure_code",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 122,
        name: "dreaming-evidence-retry",
        up: v122_dreaming_evidence_retry::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "dreaming_evidence_exclusions",
                    column: "failure_class",
                    optional: false,
                },
                ColumnArtifact {
                    table: "dreaming_evidence_exclusions",
                    column: "source_fingerprint",
                    optional: false,
                },
                ColumnArtifact {
                    table: "dreaming_evidence_exclusions",
                    column: "retry_count",
                    optional: false,
                },
                ColumnArtifact {
                    table: "dreaming_evidence_exclusions",
                    column: "last_requeued_at",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 123,
        name: "embedding-index-failures",
        up: v123_embedding_index_failures::up,
        artifacts: Some(Artifacts {
            tables: &["embedding_index_failures"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 124,
        name: "import-derived-lifecycle",
        up: v124_import_derived_lifecycle::up,
        artifacts: Some(Artifacts {
            tables: &["imported_source_lifecycle"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 125,
        name: "memory-content-safety",
        up: v125_memory_content_safety::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 126,
        name: "dreaming-surprisal-attention",
        up: v126_dreaming_surprisal_attention::up,
        artifacts: Some(Artifacts {
            tables: &["dreaming_attention"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 127,
        name: "ontology-contradictions",
        up: v127_ontology_contradictions::up,
        artifacts: Some(Artifacts {
            tables: &["ontology_contradictions"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 128,
        name: "bounded-queue-diagnostics",
        up: v128_bounded_queue_diagnostics::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 129,
        name: "retire-structural-jobs",
        up: v129_retire_structural_jobs::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 130,
        name: "embedding-repair-state",
        up: v130_embedding_repair_state::up,
        artifacts: Some(Artifacts {
            tables: &["embedding_repair_budget", "embedding_repair_backoff"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 131,
        name: "dreaming-evidence-consumption",
        up: v131_dreaming_evidence_consumption::up,
        artifacts: Some(Artifacts {
            tables: &["dreaming_evidence_consumption"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 132,
        name: "observer-scoped-epistemic-assertions",
        up: v132_observer_scoped_epistemic_assertions::up,
        artifacts: Some(Artifacts {
            tables: &["epistemic_assertions"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 133,
        name: "dreaming-memory-head",
        up: v133_dreaming_memory_head::up,
        artifacts: Some(Artifacts {
            tables: &[
                "memory_head_revisions",
                "memory_head_entries",
                "memory_head_revision_entries",
            ],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 134,
        name: "scope-memory-head-entries",
        up: v134_scope_memory_head_entries::up,
        artifacts: Some(Artifacts {
            tables: &["memory_head_entries"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 135,
        name: "memory-head-publication",
        up: v135_memory_head_publication::up,
        artifacts: Some(Artifacts {
            tables: &["memory_head_publications"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 136,
        name: "memory-head-revisions",
        up: v136_memory_head_revisions::up,
        artifacts: Some(Artifacts {
            tables: &["memory_head_revisions"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 137,
        name: "dreaming-head-manifest",
        up: v137_dreaming_head_manifest::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "dreaming_passes",
                    column: "head_revision",
                    optional: false,
                },
                ColumnArtifact {
                    table: "dreaming_passes",
                    column: "head_hash",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 138,
        name: "bounded-status-projections",
        up: v138_bounded_status_projections::up,
        artifacts: Some(Artifacts {
            tables: &[
                "transcript_capture_status",
                "memories_duplicate_hash_counts",
                "memories_diagnostics_state",
            ],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 139,
        name: "native-source-sync-state",
        up: v139_native_source_sync_state::up,
        artifacts: Some(Artifacts {
            tables: &["native_source_sync_state"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 140,
        name: "transcript-recovery-frontier",
        up: v140_transcript_recovery_frontier::up,
        artifacts: Some(Artifacts {
            tables: &["transcript_recovery_frontiers"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 141,
        name: "source-sync-checkpoints",
        up: v141_source_sync_checkpoints::up,
        artifacts: Some(Artifacts {
            tables: &["source_sync_checkpoints"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 142,
        name: "source-sync-frontier",
        up: v142_source_sync_frontier::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[ColumnArtifact {
                table: "source_sync_checkpoints",
                column: "frontier",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 143,
        name: "embedding-index-progress",
        up: v143_embedding_index_progress::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "embedding_index_state",
                    column: "migration_phase",
                    optional: false,
                },
                ColumnArtifact {
                    table: "embedding_index_state",
                    column: "progress_staged",
                    optional: false,
                },
                ColumnArtifact {
                    table: "embedding_index_state",
                    column: "progress_total",
                    optional: false,
                },
                ColumnArtifact {
                    table: "embedding_index_state",
                    column: "projection_cursor_last_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "embedding_index_state",
                    column: "projection_cursor_slot",
                    optional: false,
                },
                ColumnArtifact {
                    table: "embedding_index_state",
                    column: "no_progress_ticks",
                    optional: false,
                },
                ColumnArtifact {
                    table: "embedding_index_state",
                    column: "provider_endpoint",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 144,
        name: "memory-job-lease-token",
        up: v144_memory_job_lease_token::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[ColumnArtifact {
                table: "memory_jobs",
                column: "lease_token",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 145,
        name: "dreaming-evidence-reviews",
        up: v145_dreaming_evidence_reviews::up,
        artifacts: Some(Artifacts {
            tables: &["dreaming_evidence_reviews"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 146,
        name: "source-transcript-import",
        up: v146_source_transcript_import::up,
        artifacts: Some(Artifacts {
            tables: &[
                "source_import_jobs",
                "source_import_files",
                "source_import_records",
                "transcript_import_conversations",
                "source_import_record_attempts",
            ],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "session_transcripts",
                    column: "source_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_transcripts",
                    column: "source_record_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_transcripts",
                    column: "source_meta_json",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 147,
        name: "source-import-replay-file-slots",
        up: v147_source_import_replay_file_slots::up,
        artifacts: Some(Artifacts {
            tables: &["source_import_files"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 148,
        name: "source-import-attempt-provenance",
        up: v148_source_import_attempt_provenance::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[ColumnArtifact {
                table: "source_import_record_attempts",
                column: "source_id",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 149,
        name: "transcript-import-state-machine",
        up: v149_transcript_import_state_machine::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "source_import_jobs",
                    column: "duplicate_mode",
                    optional: false,
                },
                ColumnArtifact {
                    table: "source_import_jobs",
                    column: "next_attempt_at",
                    optional: false,
                },
                ColumnArtifact {
                    table: "source_import_files",
                    column: "error",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 150,
        name: "memory-head-freshness",
        up: v150_memory_head_freshness::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "memory_md_heads",
                    column: "is_current",
                    optional: false,
                },
                ColumnArtifact {
                    table: "dreaming_passes",
                    column: "head_base_revision",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 151,
        name: "transcript-import-bytes",
        up: v151_transcript_import_bytes::up,
        artifacts: Some(Artifacts {
            tables: &[
                "source_import_chunks",
                "source_import_capacity",
                "source_import_migrations",
                "source_import_migration_streams",
                "source_import_migration_counts",
            ],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "source_import_files",
                    column: "storage_state",
                    optional: false,
                },
                ColumnArtifact {
                    table: "source_import_files",
                    column: "upload_generation",
                    optional: false,
                },
                ColumnArtifact {
                    table: "source_import_files",
                    column: "upload_offset",
                    optional: false,
                },
                ColumnArtifact {
                    table: "source_import_files",
                    column: "upload_size",
                    optional: false,
                },
                ColumnArtifact {
                    table: "source_import_files",
                    column: "upload_digest",
                    optional: false,
                },
                ColumnArtifact {
                    table: "source_import_files",
                    column: "checkpoint_line_number",
                    optional: false,
                },
                ColumnArtifact {
                    table: "source_import_files",
                    column: "reserved_bytes",
                    optional: false,
                },
                ColumnArtifact {
                    table: "source_import_files",
                    column: "original_path",
                    optional: false,
                },
                ColumnArtifact {
                    table: "source_import_jobs",
                    column: "retry_count",
                    optional: false,
                },
                ColumnArtifact {
                    table: "source_import_jobs",
                    column: "cleanup_state",
                    optional: false,
                },
                ColumnArtifact {
                    table: "source_import_jobs",
                    column: "retry_cursor",
                    optional: false,
                },
                ColumnArtifact {
                    table: "source_import_jobs",
                    column: "retry_requested",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 152,
        name: "memory-artifact-sha-index",
        up: v152_memory_artifact_sha_index::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &["idx_memory_artifacts_agent_sha"],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 153,
        name: "vector-repair-checkpoints",
        up: v153_vector_repair_checkpoints::up,
        artifacts: Some(Artifacts {
            tables: &["vector_repair_checkpoints"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 154,
        name: "transcript-capture-source-identity",
        up: v154_transcript_capture_source_identity::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "transcript_capture_jobs",
                    column: "source_identity",
                    optional: false,
                },
                ColumnArtifact {
                    table: "transcript_capture_jobs",
                    column: "source_sha256",
                    optional: false,
                },
                ColumnArtifact {
                    table: "transcript_capture_jobs",
                    column: "source_size_bytes",
                    optional: false,
                },
                ColumnArtifact {
                    table: "transcript_capture_jobs",
                    column: "source_mtime_ms",
                    optional: false,
                },
                ColumnArtifact {
                    table: "transcript_capture_jobs",
                    column: "source_format",
                    optional: false,
                },
                ColumnArtifact {
                    table: "transcript_capture_jobs",
                    column: "audit_path",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 155,
        name: "source-sync-failures",
        up: v155_source_sync_failures::up,
        artifacts: Some(Artifacts {
            tables: &["source_sync_failures"],
            indexes: &["idx_source_sync_failures_active"],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 156,
        name: "embedding-repair-checkpoints",
        up: v156_embedding_repair_checkpoints::up,
        artifacts: Some(Artifacts {
            tables: &["embedding_repair_checkpoints"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 157,
        name: "embedding-repair-progress",
        up: v157_embedding_repair_progress::up,
        artifacts: Some(Artifacts {
            tables: &["embedding_repair_progress"],
            indexes: &[],
            triggers: &[],
            columns: &[ColumnArtifact {
                table: "embedding_repair_checkpoints",
                column: "profile_fingerprint",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 158,
        name: "dreaming-candidate-scan-index",
        up: v158_dreaming_candidate_scan_index::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &["idx_memories_agent_kind"],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 159,
        name: "retire-obsolete-invocation-ledger",
        up: v159_retire_obsolete_invocation_ledger::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 160,
        name: "import-admission-ledger",
        up: v160_import_admission_ledger::up,
        artifacts: Some(Artifacts {
            tables: &["import_admission_ledger", "import_admission_events"],
            indexes: &[
                "idx_import_admission_status",
                "idx_import_admission_events_key",
            ],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "import_admission_ledger",
                    column: "workspace_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "import_admission_ledger",
                    column: "request_fingerprint",
                    optional: false,
                },
                ColumnArtifact {
                    table: "import_admission_ledger",
                    column: "source_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "import_admission_ledger",
                    column: "lease_token",
                    optional: false,
                },
                ColumnArtifact {
                    table: "import_admission_ledger",
                    column: "lease_expires_at",
                    optional: false,
                },
                ColumnArtifact {
                    table: "import_admission_ledger",
                    column: "attempt_count",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 161,
        name: "entity-prune-keyset-index",
        up: v161_entity_prune_keyset_index::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &["idx_entities_agent_updated_id"],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 162,
        name: "generic-entity-prune-scan-generation",
        up: v162_generic_entity_prune_scan_generation::up,
        artifacts: Some(Artifacts {
            tables: &["generic_entity_prune_scan_state"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 163,
        name: "retire-memory-content-safety",
        up: v163_retire_memory_content_safety::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 164,
        name: "claim-event-time",
        up: v164_claim_event_time::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "entity_attributes",
                    column: "occurred_start",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entity_attributes",
                    column: "occurred_end",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entity_attributes",
                    column: "valid_from",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entity_attributes",
                    column: "valid_until",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entity_attributes",
                    column: "time_precision",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 165,
        name: "dreaming-history",
        up: v165_dreaming_history::up,
        artifacts: Some(Artifacts {
            tables: &["dreaming_history_nodes"],
            indexes: &["idx_dreaming_history_nodes_pass"],
            triggers: &[],
            columns: &[ColumnArtifact {
                table: "dreaming_passes",
                column: "scope_key",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 166,
        name: "dreaming-pass-peak-context",
        up: v166_dreaming_pass_peak_context::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[ColumnArtifact {
                table: "dreaming_passes",
                column: "tokens_peak_context",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 167,
        name: "memories-fts-porter",
        up: v167_memories_fts_porter::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 168,
        name: "retire-source-paragraph-claims",
        up: v168_retire_source_paragraph_claims::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 169,
        name: "dreaming-evidence-review-cursor",
        up: v169_dreaming_evidence_review_cursor::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "dreaming_evidence_consumption",
                    column: "cursor_basis",
                    optional: false,
                },
                ColumnArtifact {
                    table: "dreaming_evidence_consumption",
                    column: "stalled_passes",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 170,
        name: "dependency-history-compaction-state",
        up: v170_dependency_history_compaction_state::up,
        artifacts: Some(Artifacts {
            tables: &["dependency_history_compaction_state"],
            indexes: &[],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 171,
        name: "agent-wake-and-message-board",
        up: v171_agent_wake_and_message_board::up,
        artifacts: Some(Artifacts {
            tables: &[
                "cross_agent_message_wakes",
                "board_topics",
                "board_threads",
                "board_thread_tags",
                "board_posts",
                "board_reads",
                "board_notices",
            ],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "cross_agent_message_wakes",
                    column: "session_key",
                    optional: false,
                },
                ColumnArtifact {
                    table: "board_threads",
                    column: "last_post_at",
                    optional: false,
                },
                ColumnArtifact {
                    table: "board_posts",
                    column: "projected_at",
                    optional: false,
                },
                ColumnArtifact {
                    table: "board_posts",
                    column: "seq",
                    optional: false,
                },
                ColumnArtifact {
                    table: "board_reads",
                    column: "last_read_post_seq",
                    optional: false,
                },
                ColumnArtifact {
                    table: "board_notices",
                    column: "notified_post_seq",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 172,
        name: "dreaming-pass-policy",
        up: v172_dreaming_pass_policy::up,
        artifacts: Some(Artifacts {
            tables: &["dreaming_policies"],
            indexes: &[],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "dreaming_passes",
                    column: "policy_hash",
                    optional: false,
                },
                ColumnArtifact {
                    table: "dreaming_passes",
                    column: "policy_source",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 173,
        name: "memory-artifact-native-path-index",
        up: v173_memory_artifact_native_path_index::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &["idx_memory_artifacts_native_paths"],
            triggers: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 174,
        name: "session-transcript-deletions",
        up: v174_session_transcript_deletions::up,
        artifacts: Some(Artifacts {
            tables: &[
                "session_transcript_deletions",
                "session_transcript_deleted_prefixes",
                "session_transcript_deleted_positions",
                "session_transcript_deleted_sources",
                "session_transcript_delete_files",
            ],
            indexes: &[
                "idx_session_delete_files_pending",
                "idx_session_delete_source_lookup",
                "idx_memories_session_delete_source",
                "idx_capture_jobs_session_delete",
                "idx_import_records_session_delete",
            ],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "source_import_records",
                    column: "redacted_bytes",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_transcript_deletions",
                    column: "pending_start",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_transcript_deletions",
                    column: "lifecycle_intent_seq",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_transcript_deleted_prefixes",
                    column: "origin",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 175,
        name: "memory-artifact-manifest-path-repair",
        up: v175_memory_artifact_manifest_path_repair::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 176,
        name: "organization-identity",
        up: v176_organization_identity::up,
        artifacts: Some(Artifacts {
            tables: &[
                "organization",
                "users",
                "groups",
                "group_members",
                "devices",
                "auth_sessions",
                "device_authorizations",
                "user_invites",
                "audit_events",
                "org_jobs",
            ],
            indexes: &[
                "idx_memories_author_user_id",
                "idx_documents_author_user_id",
                "idx_memory_artifacts_author_user_id",
                "idx_session_summaries_author_user_id",
                "idx_session_transcripts_speaker_user_id",
                "idx_agents_kind_user",
                "idx_agents_kind_group",
                "idx_device_authorizations_status_expiry",
                "idx_entities_person_user",
                "idx_audit_at",
                "idx_audit_actor",
                "idx_audit_action",
                "idx_audit_target",
            ],
            triggers: &[],
            columns: &[
                ColumnArtifact {
                    table: "agents",
                    column: "kind",
                    optional: false,
                },
                ColumnArtifact {
                    table: "agents",
                    column: "owner_user_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "agents",
                    column: "owner_group_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "agents",
                    column: "archived_at",
                    optional: false,
                },
                ColumnArtifact {
                    table: "api_keys",
                    column: "user_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "api_keys",
                    column: "device_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "api_keys",
                    column: "session_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "api_keys",
                    column: "kind",
                    optional: false,
                },
                ColumnArtifact {
                    table: "api_keys",
                    column: "legacy",
                    optional: false,
                },
                ColumnArtifact {
                    table: "auth_sessions",
                    column: "refresh_retry_json",
                    optional: false,
                },
                ColumnArtifact {
                    table: "memories",
                    column: "author_user_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_transcripts",
                    column: "speaker_user_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "memory_artifacts",
                    column: "author_user_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "documents",
                    column: "author_user_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "source_import_jobs",
                    column: "author_user_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "source_import_jobs",
                    column: "author_credential",
                    optional: false,
                },
                ColumnArtifact {
                    table: "board_posts",
                    column: "author_user_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "board_posts",
                    column: "author_credential",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_summaries",
                    column: "author_user_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "ontology_proposals",
                    column: "author_user_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entities",
                    column: "person_user_id",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
];
