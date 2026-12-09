use super::{Artifacts, ColumnArtifact, Migration};

pub(super) const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "baseline",
        up: super::v001_baseline::up,
        artifacts: Some(Artifacts {
            tables: &["memories", "conversations", "embeddings"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 2,
        name: "pipeline-v2",
        up: super::v002_pipeline_v2::up,
        artifacts: Some(Artifacts {
            tables: &[
                "memory_history",
                "memory_jobs",
                "entities",
                "relations",
                "memory_entity_mentions",
            ],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 3,
        name: "unique-content-hash",
        up: super::v003_unique_content_hash::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 4,
        name: "history-actor-and-retention",
        up: super::v004_history_actor_and_retention::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "memory_history",
                column: "actor_type",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 5,
        name: "graph-extended",
        up: super::v005_graph_extended::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "entities",
                column: "canonical_name",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 6,
        name: "idempotency-key",
        up: super::v006_idempotency_key::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "memories",
                column: "idempotency_key",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 7,
        name: "documents-and-connectors",
        up: super::v007_documents_and_connectors::up,
        artifacts: Some(Artifacts {
            tables: &["documents", "document_memories", "connectors"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 8,
        name: "embeddings-unique-hash",
        up: super::v008_embeddings_unique_hash::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 9,
        name: "summary-jobs",
        up: super::v009_summary_jobs::up,
        artifacts: Some(Artifacts {
            tables: &["summary_jobs"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 10,
        name: "umap-cache",
        up: super::v010_umap_cache::up,
        artifacts: Some(Artifacts {
            tables: &["umap_cache"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 11,
        name: "session-scores",
        up: super::v011_session_scores::up,
        artifacts: Some(Artifacts {
            tables: &["session_scores"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 12,
        name: "scheduled-tasks",
        up: super::v012_scheduled_tasks::up,
        artifacts: Some(Artifacts {
            tables: &["scheduled_tasks", "task_runs"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 13,
        name: "ingestion-tracking",
        up: super::v013_ingestion_tracking::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "memories",
                    column: "source_path",
                    optional: false,
                },
                ColumnArtifact {
                    table: "memories",
                    column: "source_section",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 14,
        name: "telemetry",
        up: super::v014_telemetry::up,
        artifacts: Some(Artifacts {
            tables: &["telemetry_events"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 15,
        name: "session-memories",
        up: super::v015_session_memories::up,
        artifacts: Some(Artifacts {
            tables: &["session_memories"],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "session_scores",
                    column: "confidence",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_scores",
                    column: "continuity_reasoning",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 16,
        name: "session-checkpoints",
        up: super::v016_session_checkpoints::up,
        artifacts: Some(Artifacts {
            tables: &["session_checkpoints"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 17,
        name: "task-skills",
        up: super::v017_task_skills::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "scheduled_tasks",
                column: "skill_name",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 18,
        name: "skill-meta",
        up: super::v018_skill_meta::up,
        artifacts: Some(Artifacts {
            tables: &["skill_meta"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 19,
        name: "knowledge-structure",
        up: super::v019_knowledge_structure::up,
        artifacts: Some(Artifacts {
            tables: &[
                "entity_aspects",
                "entity_attributes",
                "entity_dependencies",
                "task_meta",
            ],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "entities",
                column: "agent_id",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 20,
        name: "session-structural-columns",
        up: super::v020_predictor_comparisons::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "session_memories",
                    column: "entity_slot",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_memories",
                    column: "aspect_slot",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_memories",
                    column: "is_constraint",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_memories",
                    column: "structural_density",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 21,
        name: "checkpoint-structural",
        up: super::v021_checkpoint_structural::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "session_checkpoints",
                column: "focal_entity_ids",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 22,
        name: "entity-pinning",
        up: super::v022_entity_pinning::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "entities",
                    column: "pinned",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entities",
                    column: "pinned_at",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 23,
        name: "retired-scorer-gap",
        up: super::v023_predictor_columns::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 24,
        name: "retired-scorer-gap",
        up: super::v024_predictor_comparison_columns::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 25,
        name: "agent-feedback",
        up: super::v025_agent_feedback::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "session_memories",
                column: "agent_relevance_score",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 26,
        name: "retired-scorer-gap",
        up: super::v026_predictor_training_pairs::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 27,
        name: "backfill-canonical-names",
        up: super::v027_backfill_canonical_names::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 28,
        name: "lossless-retention",
        up: super::v028_lossless_retention::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 29,
        name: "session-summary-dag",
        up: super::v029_session_summary_dag::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 30,
        name: "nullable-memory-job-memory-id",
        up: super::v030_nullable_memory_job_memory_id::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 31,
        name: "dependency-reason",
        up: super::v031_dependency_reason::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "entity_dependencies",
                    column: "reason",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entities",
                    column: "last_synthesized_at",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 32,
        name: "embeddings-vector-column",
        up: super::v032_embeddings_vector_column::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "embeddings",
                column: "vector",
                optional: true,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 33,
        name: "scope",
        up: super::v033_scope::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "memories",
                column: "scope",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 34,
        name: "scope-aware-dedup",
        up: super::v034_scope_aware_dedup::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 35,
        name: "entity-fts",
        up: super::v035_entity_fts::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 36,
        name: "dependency-confidence",
        up: super::v036_dependency_confidence::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "entity_dependencies",
                column: "confidence",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 37,
        name: "entity-communities",
        up: super::v037_entity_communities::up,
        artifacts: Some(Artifacts {
            tables: &["entity_communities"],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "entities",
                column: "community_id",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 38,
        name: "memory-hints",
        up: super::v038_memory_hints::up,
        artifacts: Some(Artifacts {
            tables: &["memory_hints"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 39,
        name: "dedup-entity-dependencies",
        up: super::v039_dedup_entity_dependencies::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 40,
        name: "session-transcripts",
        up: super::v040_session_transcripts::up,
        artifacts: Some(Artifacts {
            tables: &["session_transcripts"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 41,
        name: "path-feedback",
        up: super::v041_path_feedback::up,
        artifacts: Some(Artifacts {
            tables: &[
                "path_feedback_events",
                "path_feedback_stats",
                "entity_retrieval_stats",
                "entity_cooccurrence",
                "path_feedback_sessions",
            ],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "session_memories",
                column: "path_json",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 42,
        name: "session-memories-agent-id",
        up: super::v042_session_memories_agent_id::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "session_memories",
                column: "agent_id",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 43,
        name: "agents-table",
        up: super::v043_agents_table::up,
        artifacts: Some(Artifacts {
            tables: &["agents"],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "memories",
                    column: "agent_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "memories",
                    column: "visibility",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 44,
        name: "memory-md-temporal-head",
        up: super::v044_memory_md_temporal_head::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "session_summaries",
                    column: "source_type",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_summaries",
                    column: "source_ref",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_summaries",
                    column: "meta_json",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 45,
        name: "lossless-working-memory-hardening",
        up: super::v045_lossless_working_memory_hardening::up,
        artifacts: Some(Artifacts {
            tables: &["session_transcripts_fts", "memory_md_heads"],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "session_transcripts",
                    column: "updated_at",
                    optional: false,
                },
                ColumnArtifact {
                    table: "summary_jobs",
                    column: "agent_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "session_scores",
                    column: "agent_id",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 46,
        name: "session-summary-uniqueness",
        up: super::v046_session_summary_uniqueness::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 47,
        name: "agent-scoped-temporal-uniqueness",
        up: super::v047_agent_scoped_temporal_uniqueness::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 48,
        name: "thread-heads",
        up: super::v048_thread_heads::up,
        artifacts: Some(Artifacts {
            tables: &["memory_thread_heads"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 49,
        name: "session-extract-cursors",
        up: super::v049_session_extract_cursors::up,
        artifacts: Some(Artifacts {
            tables: &["session_extract_cursors"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 50,
        name: "related-to-audit",
        up: super::v050_related_to_audit::up,
        artifacts: Some(Artifacts {
            tables: &["entity_dependency_history"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 51,
        name: "memory-md-rolling-window-lineage",
        up: super::v051_memory_md_rolling_window_lineage::up,
        artifacts: Some(Artifacts {
            tables: &[
                "memory_artifacts",
                "memory_artifact_tombstones",
                "memory_artifacts_fts",
            ],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "summary_jobs",
                    column: "session_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "summary_jobs",
                    column: "trigger",
                    optional: false,
                },
                ColumnArtifact {
                    table: "summary_jobs",
                    column: "captured_at",
                    optional: false,
                },
                ColumnArtifact {
                    table: "summary_jobs",
                    column: "started_at",
                    optional: false,
                },
                ColumnArtifact {
                    table: "summary_jobs",
                    column: "ended_at",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 52,
        name: "mcp-invocations",
        up: super::v052_mcp_invocations::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 53,
        name: "skill-invocations",
        up: super::v053_skill_invocations::up,
        artifacts: Some(Artifacts {
            tables: &["skill_invocations"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 54,
        name: "task-agent-scope",
        up: super::v054_task_agent_scope::up,
        artifacts: Some(Artifacts {
            tables: &["task_scope_hints"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 55,
        name: "dreaming-state",
        up: super::v055_dreaming_state::up,
        artifacts: Some(Artifacts {
            tables: &["dreaming_state", "dreaming_passes"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 56,
        name: "agent-scoped-content-hash",
        up: super::v056_agent_scoped_content_hash::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 57,
        name: "memories-fts-tokenizer-repair",
        up: super::v057_memories_fts_tokenizer_repair::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 58,
        name: "knowledge-graph-indices",
        up: super::v058_knowledge_graph_indices::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 59,
        name: "entity-attribute-claim-key",
        up: super::v059_entity_attribute_claim_key::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "entity_attributes",
                column: "claim_key",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 60,
        name: "entity-attribute-group-key",
        up: super::v060_entity_attribute_group_key::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "entity_attributes",
                column: "group_key",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 61,
        name: "memory-artifact-source-mtime",
        up: super::v061_memory_artifact_source_mtime::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "memory_artifacts",
                column: "source_mtime_ms",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 62,
        name: "memory-artifact-soft-delete",
        up: super::v062_memory_artifact_soft_delete::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "memory_artifacts",
                    column: "is_deleted",
                    optional: false,
                },
                ColumnArtifact {
                    table: "memory_artifacts",
                    column: "deleted_at",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 63,
        name: "content-only-memories-fts-update",
        up: super::v063_content_only_memories_fts_update::up,
        artifacts: None,
        foreign_keys_off: false,
    },
    Migration {
        version: 64,
        name: "source-graph-provenance",
        up: super::v064_source_graph_provenance::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "entities",
                    column: "source_path",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entity_communities",
                    column: "source_path",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entity_attributes",
                    column: "source_path",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entity_dependencies",
                    column: "source_path",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 65,
        name: "source-embedding-agent-scope",
        up: super::v065_source_embedding_agent_scope::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "embeddings",
                column: "agent_id",
                optional: true,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 66,
        name: "memory-search-telemetry",
        up: super::v066_memory_search_telemetry::up,
        artifacts: Some(Artifacts {
            tables: &["memory_search_telemetry"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 67,
        name: "ontology-proposals",
        up: super::v067_ontology_proposals::up,
        artifacts: Some(Artifacts {
            tables: &["ontology_proposals"],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "entity_attributes",
                    column: "proposal_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entity_attributes",
                    column: "proposal_evidence",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entity_dependencies",
                    column: "proposal_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entity_dependencies",
                    column: "proposal_evidence",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 68,
        name: "daily-reflections",
        up: super::v068_daily_reflections::up,
        artifacts: Some(Artifacts {
            tables: &["daily_reflections"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 69,
        name: "daily-reflections-multiple-insights",
        up: super::v069_daily_reflections_multiple_insights::up,
        artifacts: Some(Artifacts {
            tables: &["daily_reflections"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 70,
        name: "ontology-control-plane-state",
        up: super::v070_ontology_control_plane_state::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "entities",
                    column: "status",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entity_aspects",
                    column: "status",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entity_attributes",
                    column: "version",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entity_attributes",
                    column: "version_root_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entity_attributes",
                    column: "previous_attribute_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "entity_dependencies",
                    column: "status",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 71,
        name: "epistemic-assertions",
        up: super::v071_epistemic_assertions::up,
        artifacts: Some(Artifacts {
            tables: &["epistemic_assertions"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 72,
        name: "agent-scoped-idempotency-key",
        up: super::v072_agent_scoped_idempotency_key::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "memories",
                    column: "idempotency_key",
                    optional: false,
                },
                ColumnArtifact {
                    table: "memories",
                    column: "runtime_path",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 73,
        name: "recall-context-dedupe",
        up: super::v073_recall_context_dedupe::up,
        artifacts: Some(Artifacts {
            tables: &["session_context_epochs", "session_recall_events"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 74,
        name: "aggregate-memory-links",
        up: super::v074_aggregate_memory_links::up,
        artifacts: Some(Artifacts {
            tables: &["aggregate_memory_sources"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 75,
        name: "memory-artifact-source-provenance",
        up: super::v075_memory_artifact_source_provenance::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "memory_artifacts",
                    column: "source_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "memory_artifacts",
                    column: "source_root",
                    optional: false,
                },
                ColumnArtifact {
                    table: "memory_artifacts",
                    column: "source_external_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "memory_artifacts",
                    column: "source_parent_path",
                    optional: false,
                },
                ColumnArtifact {
                    table: "memory_artifacts",
                    column: "source_meta_json",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 76,
        name: "temporal-edges",
        up: super::v076_temporal_edges::up,
        artifacts: Some(Artifacts {
            tables: &["temporal_edges"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 77,
        name: "entity-aliases",
        up: super::v077_entity_aliases::up,
        artifacts: Some(Artifacts {
            tables: &["entity_aliases"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 78,
        name: "api-keys",
        up: super::v078_api_keys::up,
        artifacts: Some(Artifacts {
            tables: &["api_keys"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 79,
        name: "transcript-capture-jobs",
        up: super::v079_transcript_capture_jobs::up,
        artifacts: Some(Artifacts {
            tables: &["transcript_capture_jobs"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 80,
        name: "document-scope-columns",
        up: super::v080_document_scope_columns::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "documents",
                    column: "agent_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "documents",
                    column: "project",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 81,
        name: "aggregate-evidence-sources",
        up: super::v081_aggregate_evidence_sources::up,
        artifacts: Some(Artifacts {
            tables: &["aggregate_evidence_sources"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 82,
        name: "skill-invocations-harness",
        up: super::v082_skill_invocations_harness::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "skill_invocations",
                    column: "harness",
                    optional: false,
                },
                ColumnArtifact {
                    table: "skill_invocations",
                    column: "tool_use_id",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 83,
        name: "memory-lifecycle-repair",
        up: super::v083_memory_lifecycle_repair::up,
        artifacts: Some(Artifacts {
            tables: &[
                "transcript_capture_jobs",
                "aggregate_evidence_sources",
                "entity_dependencies",
            ],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "documents",
                    column: "agent_id",
                    optional: false,
                },
                ColumnArtifact {
                    table: "documents",
                    column: "project",
                    optional: false,
                },
                ColumnArtifact {
                    table: "memories",
                    column: "superseded_by",
                    optional: false,
                },
                ColumnArtifact {
                    table: "memories",
                    column: "superseded_at",
                    optional: false,
                },
                ColumnArtifact {
                    table: "memories",
                    column: "superseded_reason",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 84,
        name: "legacy-markdown-import-state",
        up: super::v084_legacy_markdown_import_state::up,
        artifacts: Some(Artifacts {
            tables: &["legacy_markdown_imports", "legacy_markdown_chunks"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 85,
        name: "backfill-relations-to-dependencies",
        up: super::v085_backfill_relations_to_dependencies::up,
        artifacts: Some(Artifacts {
            tables: &["entity_dependencies"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 86,
        name: "summary-jobs-content-hash",
        up: super::v086_summary_jobs_content_hash::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "summary_jobs",
                column: "content_hash",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 87,
        name: "summary-jobs-boundary-reason",
        up: super::v087_summary_jobs_boundary_reason::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "summary_jobs",
                column: "boundary_reason",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 88,
        name: "transcript-recovery-files",
        up: super::v088_transcript_recovery_files::up,
        artifacts: Some(Artifacts {
            tables: &["transcript_recovery_files"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 89,
        name: "job-cancellations",
        up: super::v089_job_cancellations::up,
        artifacts: Some(Artifacts {
            tables: &["job_cancellations"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 90,
        name: "job-archive",
        up: super::v090_job_archive::up,
        artifacts: Some(Artifacts {
            tables: &["job_archive"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 91,
        name: "embedding-index-generations",
        up: super::v091_embedding_index_generations::up,
        artifacts: Some(Artifacts {
            tables: &["embedding_index_state"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 92,
        name: "embedding-staging-store",
        up: super::v092_embedding_staging_store::up,
        artifacts: Some(Artifacts {
            tables: &["embeddings_staging"],
            indexes: &[],
            columns: &[],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 93,
        name: "dreaming-evidence-cursor",
        up: super::v093_dreaming_evidence_cursor::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[ColumnArtifact {
                table: "dreaming_state",
                column: "evidence_cursor",
                optional: false,
            }],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 94,
        name: "memory-kind",
        up: super::v094_memory_kind::up,
        artifacts: Some(Artifacts {
            tables: &[],
            indexes: &[],
            columns: &[
                ColumnArtifact {
                    table: "memories",
                    column: "memory_kind",
                    optional: false,
                },
                ColumnArtifact {
                    table: "memories",
                    column: "evidence_meta",
                    optional: false,
                },
            ],
        }),
        foreign_keys_off: false,
    },
    Migration {
        version: 95,
        name: "compaction-recall-projections",
        up: super::v095_compaction_recall_projections::up,
        artifacts: None,
        foreign_keys_off: false,
    },
];
