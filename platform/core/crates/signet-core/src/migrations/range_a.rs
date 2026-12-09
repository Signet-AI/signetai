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
];
