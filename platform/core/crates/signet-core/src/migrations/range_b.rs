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
];
