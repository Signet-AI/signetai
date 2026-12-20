use crate::compartments::{
    EmbeddingProjection, columns, compartment_for, query, run, sync_embedding_compartment,
};
use crate::{Connection, Result};
use crate::{Error, Value};
use std::collections::BTreeMap;
struct Parent {
    table: &'static str,
    key: &'static str,
    reference: &'static str,
    condition: Option<&'static str>,
    alternative: bool,
}
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &["legacy_child_scope_repairs"],
    indexes: &[],
    triggers: &[],
    columns: &[
        super::ColumnArtifact {
            table: "legacy_child_scope_repairs",
            column: "table_name",
            optional: false,
        },
        super::ColumnArtifact {
            table: "legacy_child_scope_repairs",
            column: "examined",
            optional: false,
        },
        super::ColumnArtifact {
            table: "legacy_child_scope_repairs",
            column: "repaired",
            optional: false,
        },
        super::ColumnArtifact {
            table: "legacy_child_scope_repairs",
            column: "unresolved",
            optional: false,
        },
    ],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(r###"CREATE TABLE IF NOT EXISTS legacy_child_scope_repairs (
		table_name TEXT PRIMARY KEY, examined INTEGER NOT NULL, repaired INTEGER NOT NULL, unresolved INTEGER NOT NULL
	)"###)?;
    let now = Value::Text(_ctx.now.clone());
    let mut totals: BTreeMap<&str, (i64, i64, i64)> = BTreeMap::new();
    let children: &[(&str, Option<&str>, &[Parent])] = &[
        (
            "embeddings",
            Some("child.source_type='memory'"),
            &[Parent {
                table: "memories",
                key: "id",
                reference: "source_id",
                condition: None,
                alternative: false,
            }],
        ),
        (
            "embeddings",
            Some("child.source_type='skill'"),
            &[Parent {
                table: "entities",
                key: "id",
                reference: "source_id",
                condition: None,
                alternative: false,
            }],
        ),
        (
            "embeddings_staging",
            Some("child.source_type='memory'"),
            &[Parent {
                table: "memories",
                key: "id",
                reference: "source_id",
                condition: None,
                alternative: false,
            }],
        ),
        (
            "embeddings_staging",
            Some("child.source_type='skill'"),
            &[Parent {
                table: "entities",
                key: "id",
                reference: "source_id",
                condition: None,
                alternative: false,
            }],
        ),
        (
            "session_checkpoints",
            None,
            &[
                Parent {
                    table: "session_transcripts",
                    key: "session_key",
                    reference: "session_key",
                    condition: None,
                    alternative: true,
                },
                Parent {
                    table: "session_claims",
                    key: "session_key",
                    reference: "session_key",
                    condition: None,
                    alternative: true,
                },
            ],
        ),
        (
            "memory_hints",
            None,
            &[Parent {
                table: "memories",
                key: "id",
                reference: "memory_id",
                condition: None,
                alternative: false,
            }],
        ),
        (
            "memory_history",
            None,
            &[Parent {
                table: "memories",
                key: "id",
                reference: "memory_id",
                condition: None,
                alternative: false,
            }],
        ),
        (
            "memory_entity_mentions",
            None,
            &[
                Parent {
                    table: "memories",
                    key: "id",
                    reference: "memory_id",
                    condition: None,
                    alternative: false,
                },
                Parent {
                    table: "entities",
                    key: "id",
                    reference: "entity_id",
                    condition: None,
                    alternative: false,
                },
            ],
        ),
        (
            "relations",
            None,
            &[
                Parent {
                    table: "entities",
                    key: "id",
                    reference: "source_entity_id",
                    condition: None,
                    alternative: false,
                },
                Parent {
                    table: "entities",
                    key: "id",
                    reference: "target_entity_id",
                    condition: None,
                    alternative: false,
                },
            ],
        ),
        (
            "derived_memory_sources",
            None,
            &[
                Parent {
                    table: "memories",
                    key: "id",
                    reference: "derived_memory_id",
                    condition: None,
                    alternative: false,
                },
                Parent {
                    table: "memories",
                    key: "id",
                    reference: "source_id",
                    condition: Some("source_kind='memory'"),
                    alternative: false,
                },
                Parent {
                    table: "entity_attributes",
                    key: "id",
                    reference: "source_id",
                    condition: Some("source_kind='ontology_claim'"),
                    alternative: false,
                },
            ],
        ),
        (
            "dreaming_tool_calls",
            Some("child.pass_id IS NOT NULL"),
            &[Parent {
                table: "dreaming_passes",
                key: "id",
                reference: "pass_id",
                condition: None,
                alternative: false,
            }],
        ),
        (
            "dreaming_history_nodes",
            Some("child.pass_id IS NOT NULL"),
            &[Parent {
                table: "dreaming_passes",
                key: "id",
                reference: "pass_id",
                condition: None,
                alternative: false,
            }],
        ),
    ];
    for (table, condition, parents) in children {
        let fields = columns(conn, table)?;
        if !fields.contains("agent_id") || !fields.contains("compartment_id") {
            continue;
        }
        if condition.is_some_and(|s| {
            s.contains("source_type") && !fields.contains("source_type")
                || s.contains("pass_id") && !fields.contains("pass_id")
        }) {
            continue;
        }
        let parent_columns = parents
            .iter()
            .map(|parent| columns(conn, parent.table))
            .collect::<Result<Vec<_>>>()?;
        let mut ready = true;
        for (p, parent_fields) in parents.iter().zip(&parent_columns) {
            if !fields.contains(p.reference) || (!p.alternative && !parent_fields.contains(p.key)) {
                ready = false;
                break;
            }
        }
        if !ready {
            continue;
        }
        let mut references = Vec::new();
        for p in *parents {
            if !references.contains(&p.reference) {
                references.push(p.reference);
            }
        }
        let refs = references
            .iter()
            .map(|r| format!("child.{r}"))
            .collect::<Vec<_>>()
            .join(",");
        let select = format!(
            "SELECT child.rowid AS cursor,child.agent_id,child.compartment_id,{refs} FROM {table} child NOT INDEXED WHERE child.rowid>? AND (child.agent_id IS NULL OR child.agent_id='' OR child.compartment_id IS NULL) AND ({}) ORDER BY child.rowid LIMIT 256",
            condition.unwrap_or("1")
        );
        let members = columns(conn, "compartment_members")?.contains("compartment_id");
        let mut cursor = 0;
        let (mut examined, mut repaired, mut unresolved) = (0, 0, 0);
        loop {
            let rows = query(conn, &select, &[cursor.into()])?;
            if rows.is_empty() {
                break;
            }
            for i in 0..rows.len() {
                cursor = rows
                    .value(i, "cursor")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| Error::Invalid("legacy_scope_cursor_invalid".into()))?;
                examined += 1;
                let mut inherited = Vec::new();
                for (p, parent_fields) in parents.iter().zip(&parent_columns) {
                    if p.alternative && !parent_fields.contains(p.key) {
                        continue;
                    }
                    if let Some(condition) = p.condition
                        && query(
                            conn,
                            &format!("SELECT 1 FROM {table} WHERE rowid=? AND {condition}"),
                            &[cursor.into()],
                        )?
                        .is_empty()
                    {
                        continue;
                    }
                    let owner = if parent_fields.contains("agent_id") {
                        "agent_id"
                    } else {
                        "NULL AS agent_id"
                    };
                    let label = if parent_fields.contains("compartment_id") {
                        "compartment_id"
                    } else {
                        "NULL AS compartment_id"
                    };
                    let matches = query(
                        conn,
                        &format!(
                            "SELECT {owner},{label} FROM {} WHERE {}=? LIMIT 2",
                            p.table, p.key
                        ),
                        &[rows.value(i, p.reference).cloned().unwrap_or(Value::Null)],
                    )?;
                    if matches.is_empty() && p.alternative {
                        continue;
                    }
                    if matches.len() == 1 {
                        inherited.push((
                            matches.first("agent_id").cloned().unwrap_or(Value::Null),
                            matches
                                .first("compartment_id")
                                .cloned()
                                .unwrap_or(Value::Null),
                        ));
                    } else {
                        inherited.push((Value::Null, Value::Null));
                    }
                }
                let agent = inherited.first().and_then(|(a, _)| a.as_str());
                let Some(agent) = agent.filter(|s| !s.is_empty()) else {
                    unresolved += 1;
                    continue;
                };
                if inherited.iter().any(|(a, _)| a.as_str() != Some(agent))
                    || rows
                        .value(i, "agent_id")
                        .and_then(Value::as_str)
                        .is_some_and(|a| !a.is_empty() && a != agent)
                {
                    unresolved += 1;
                    continue;
                }
                let mut labels = Vec::new();
                for c in inherited
                    .iter()
                    .map(|(_, c)| c)
                    .chain(rows.value(i, "compartment_id"))
                {
                    if c == &Value::Null {
                        continue;
                    }
                    if !members {
                        return Err(Error::Invalid("legacy_scope_members_missing".into()));
                    }
                    let found = query(
                        conn,
                        "SELECT classification_id FROM compartment_members WHERE compartment_id=?",
                        std::slice::from_ref(c),
                    )?;
                    labels.extend((0..found.len()).filter_map(|i| {
                        found
                            .value(i, "classification_id")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                    }));
                }
                let label = compartment_for(conn, &labels, now.as_str().unwrap_or(""))?;
                if rows.value(i, "agent_id").and_then(Value::as_str) == Some(agent)
                    && rows.value(i, "compartment_id") == Some(&label.into())
                {
                    continue;
                }
                run(
                    conn,
                    &format!("UPDATE {table} SET agent_id=?,compartment_id=? WHERE rowid=?"),
                    &[agent.into(), label.into(), cursor.into()],
                )?;
                if ["embeddings", "embeddings_staging"].contains(table)
                    && rows.value(i, "compartment_id") != Some(&label.into())
                {
                    let row = query(
                        conn,
                        &format!("SELECT id FROM {table} WHERE rowid=?"),
                        &[cursor.into()],
                    )?;
                    if let Some(id) = row.first("id").and_then(Value::as_str) {
                        sync_embedding_compartment(
                            conn,
                            &EmbeddingProjection {
                                store: table,
                                id,
                                projection: None,
                                vector: None,
                                skip_stale_dimensions: false,
                                now: now.as_str().unwrap_or(""),
                                principal_user_id: None,
                            },
                        )?;
                    }
                }
                repaired += 1;
            }
        }
        let counts = totals.entry(table).or_default();
        counts.0 += examined;
        counts.1 += repaired;
        counts.2 += unresolved;
    }
    for (table, (examined, repaired, unresolved)) in totals {
        run(
            conn,
            "INSERT INTO legacy_child_scope_repairs(table_name,examined,repaired,unresolved) VALUES(?,?,?,?) ON CONFLICT(table_name) DO UPDATE SET examined=excluded.examined,repaired=legacy_child_scope_repairs.repaired+excluded.repaired,unresolved=excluded.unresolved",
            &[
                table.into(),
                examined.into(),
                repaired.into(),
                unresolved.into(),
            ],
        )?;
    }

    Ok(())
}
