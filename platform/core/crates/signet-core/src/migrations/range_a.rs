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
];
