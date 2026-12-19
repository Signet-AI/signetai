use rmpv::Value;
use serde::Serialize;
use signet_core::{Connection, Error, Result, compartments as c, fts, read_scope as r};

fn invalid(message: impl Into<String>) -> Error {
    Error::Invalid(message.into())
}
fn field<'a>(p: &'a Value, key: &str) -> Option<&'a Value> {
    p.as_map()?
        .iter()
        .find_map(|(k, v)| (k.as_str() == Some(key)).then_some(v))
}
fn text<'a>(p: &'a Value, key: &str) -> Result<&'a str> {
    field(p, key)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(format!("Missing string: {key}")))
}
fn optional_text<'a>(p: &'a Value, key: &str) -> Result<Option<&'a str>> {
    match field(p, key) {
        None | Some(Value::Nil) => Ok(None),
        Some(v) => v
            .as_str()
            .map(Some)
            .ok_or_else(|| invalid(format!("Invalid string: {key}"))),
    }
}
fn column<'a>(p: &'a Value, key: &str) -> Result<Option<Option<&'a str>>> {
    field(p, key).map(|_| optional_text(p, key)).transpose()
}
fn integer(p: &Value, key: &str) -> Result<i64> {
    field(p, key)
        .and_then(|value| {
            value.as_i64().or_else(|| match value {
                Value::F64(number)
                    if number.is_finite()
                        && number.fract() == 0.0
                        && number.abs() <= 9_007_199_254_740_991.0 =>
                {
                    Some(*number as i64)
                }
                _ => None,
            })
        })
        .ok_or_else(|| invalid(format!("Missing integer: {key}")))
}
fn optional_integer(p: &Value, key: &str) -> Result<Option<i64>> {
    match field(p, key) {
        None | Some(Value::Nil) => Ok(None),
        Some(_) => integer(p, key).map(Some),
    }
}
fn boolean(p: &Value, key: &str, default: bool) -> Result<bool> {
    match field(p, key) {
        None => Ok(default),
        Some(v) => v
            .as_bool()
            .ok_or_else(|| invalid(format!("Invalid boolean: {key}"))),
    }
}
fn principal(p: &Value) -> Result<Option<Option<&str>>> {
    field(p, "principal")
        .map(|p| optional_text(p, "userId"))
        .transpose()
}
fn scope(p: &Value) -> Result<c::CompartmentWriteScope<'_>> {
    let s = field(p, "input").ok_or_else(|| invalid("Missing input"))?;
    Ok(c::CompartmentWriteScope {
        agent_id: text(s, "agentId")?,
        session_key: optional_text(s, "sessionKey")?,
        source_id: optional_text(s, "sourceId")?,
        memory_id: optional_text(s, "memoryId")?,
        parent_compartment: optional_integer(s, "parentCompartment")?,
        principal_user_id: principal(p)?,
    })
}
fn columns(p: &Value) -> Result<r::ClassificationColumns<'_>> {
    let cols = field(p, "cols").unwrap_or(&Value::Nil);
    Ok(r::ClassificationColumns {
        agent: optional_text(cols, "agent")?,
        checkpoint: boolean(cols, "checkpoint", false)?,
        memory: column(cols, "memory")?,
        session: column(cols, "session")?,
        source: column(cols, "source")?,
    })
}
pub(crate) fn value<T: Serialize>(v: T) -> Result<Value> {
    let bytes = rmp_serde::to_vec_named(&v).map_err(|e| invalid(e.to_string()))?;
    rmp_serde::from_slice(&bytes).map_err(|e| invalid(e.to_string()))
}
fn db(conn: Option<&mut dyn Connection>) -> Result<&mut dyn Connection> {
    conn.ok_or_else(|| invalid("Core connection required"))
}

pub fn mutates(op: &str) -> bool {
    matches!(
        op,
        "compartments.compartment_for"
            | "compartments.compartment_for_write"
            | "compartments.sync_embedding_compartment"
            | "compartments.inherit_embedding_compartment"
            | "compartments.install_compartment_fts"
            | "compartments.rebuild_base_compartment_fts"
            | "compartments.rebuild_compartment_fts_shards"
            | "compartments.ensure_compartment_shards"
            | "compartments.initialize_fts_partition_repairs"
            | "compartments.install_fts_admission_triggers"
            | "compartments.reset_vector_admission_projection"
            | "compartments.prepare_vector_admission_writer"
            | "migrations.configure_evidence_purge_connection"
            | "migrations.backfill_evidence_citations"
            | "fts.create_memories_fts"
            | "fts.recreate_memories_fts_schema"
            | "fts.recreate_memories_fts"
            | "fts.refresh_memories_fts_state"
    )
}

pub fn call(conn: Option<&mut dyn Connection>, op: &str, p: &Value) -> Result<Value> {
    match op {
        "core.mutates" => {
            let op = text(p, "op")?;
            value(
                crate::dispatch::OPERATIONS
                    .iter()
                    .find(|entry| entry.name == op)
                    .map(|entry| entry.mutating)
                    .or_else(|| {
                        signet_core::isolation_contract::IsolationOperation::from_name(op)
                            .map(signet_core::isolation_contract::IsolationOperation::mutating)
                    })
                    .or_else(|| {
                        op.strip_prefix("offline_store.")
                            .and_then(signet_core::offline_store::mutates)
                    })
                    .unwrap_or_else(|| {
                        signet_core::shard_ops::MUTATING.contains(&op) || mutates(op)
                    }),
            )
        }
        "maintenance.caps" => value(signet_core::maintenance_contract::caps()),
        "schema.constants" => value(signet_core::migrations::schema_constants()),
        "compartments.compartment_for" => {
            let ids = field(p, "ids")
                .and_then(Value::as_array)
                .ok_or_else(|| invalid("Missing ids"))?
                .iter()
                .map(|v| {
                    v.as_str()
                        .map(str::to_owned)
                        .ok_or_else(|| invalid("Invalid classification id"))
                })
                .collect::<Result<Vec<_>>>()?;
            value(c::compartment_for(db(conn)?, &ids, text(p, "now")?)?)
        }
        "compartments.classifications_for_write" => {
            value(c::classifications_for_write(db(conn)?, &scope(p)?)?)
        }
        "compartments.compartment_for_write" => value(c::compartment_for_write(
            db(conn)?,
            &scope(p)?,
            text(p, "now")?,
        )?),
        "compartments.sync_embedding_compartment" => {
            let bytes = match field(p, "vector") {
                None => None,
                Some(Value::Binary(v)) => Some(v.as_slice()),
                Some(_) => return Err(invalid("Invalid vector bytes")),
            };
            value(c::sync_embedding_compartment(
                db(conn)?,
                &c::EmbeddingProjection {
                    store: text(p, "store")?,
                    id: text(p, "id")?,
                    projection: optional_text(p, "projection")?,
                    vector: bytes,
                    skip_stale_dimensions: boolean(p, "skipStaleDimensions", false)?,
                    now: text(p, "now")?,
                    principal_user_id: principal(p)?,
                },
            )?)
        }
        "compartments.inherit_embedding_compartment" => value(c::inherit_embedding_compartment(
            db(conn)?,
            text(p, "store")?,
            text(p, "id")?,
            text(p, "now")?,
            principal(p)?,
        )?),
        "compartments.fts_sources" => {
            #[derive(Serialize)]
            struct Source {
                table: &'static str,
                columns: &'static [&'static str],
            }
            let sources = c::FTS_BASES
                .iter()
                .map(|base| {
                    let (table, columns) = c::fts_source(base)?;
                    Ok((*base, Source { table, columns }))
                })
                .collect::<Result<std::collections::BTreeMap<_, _>>>()?;
            value(sources)
        }
        "compartments.columns" => value(c::columns(db(conn)?, text(p, "table")?)?),
        "compartments.validate_compartment" => value(c::validate_compartment(integer(p, "c")?)?),
        "compartments.install_compartment_fts" => value(c::install_compartment_fts(
            db(conn)?,
            text(p, "base")?,
            optional_integer(p, "c")?,
        )?),
        "compartments.ensure_compartment_shards" => value(c::ensure_compartment_shards(
            db(conn)?,
            integer(p, "c")?,
            integer(p, "dims")?,
        )?),
        "compartments.rebuild_base_compartment_fts" => {
            value(c::rebuild_base_compartment_fts(db(conn)?)?)
        }
        "compartments.rebuild_compartment_fts_shards" => {
            value(c::rebuild_compartment_fts_shards(db(conn)?)?)
        }
        "compartments.initialize_fts_partition_repairs" => {
            value(c::initialize_fts_partition_repairs(db(conn)?)?)
        }
        "compartments.install_fts_admission_triggers" => {
            value(c::install_fts_admission_triggers(db(conn)?)?)
        }
        "compartments.reset_vector_admission_projection" => value(
            c::reset_vector_admission_projection(db(conn)?, text(p, "base")?)?,
        ),
        "compartments.prepare_vector_admission_writer" => {
            value(c::prepare_vector_admission_writer(
                db(conn)?,
                text(p, "base")?,
                text(p, "store")?,
                boolean(p, "initialize", true)?,
            )?)
        }
        "compartments.vector_admission_rows_sql" => value(c::vector_admission_rows_sql(
            text(p, "store")?,
            text(p, "wanted")?,
            optional_text(p, "preparingBase")?,
        )?),
        "compartments.admission_fingerprint" => {
            value(c::admission_fingerprint(r::identifier(text(p, "alias")?)?))
        }
        "compartments.vector_admission_move_sql" => {
            value(c::vector_admission_move_sql(&c::VectorAdmissionMove {
                base: text(p, "base")?,
                store: text(p, "store")?,
                table: text(p, "table")?,
                wanted: text(p, "wanted")?,
                generation: integer(p, "generation")?,
                preparing: boolean(p, "preparing", false)?,
                fallback_table: text(p, "fallbackTable")?,
                vector_bytes: optional_integer(p, "vectorBytes")?,
            })?)
        }
        "compartments.fts_admission_rows_sql" => value(c::fts_admission_rows_sql(
            db(conn)?,
            text(p, "base")?,
            text(p, "condition")?,
            text(p, "job")?,
            boolean(p, "jobsIdle", false)?,
        )?),
        "compartments.fts_pending_rows_sql" => value(c::fts_pending_rows_sql(
            db(conn)?,
            text(p, "base")?,
            text(p, "condition")?,
        )?),
        "read_scope.identifier" => value(r::identifier(text(p, "value")?)?),
        "read_scope.missing_classification_audience_sql" => value(
            r::missing_classification_audience_sql(text(p, "classification")?),
        ),
        "read_scope.classification_job_target_index_sql" => {
            value(r::classification_job_target_index_sql())
        }
        "read_scope.in_flight_classification_sql" => {
            value(r::in_flight_classification_sql(text(p, "alias")?)?)
        }
        "read_scope.in_flight_classification_jobs_sql" => {
            value(r::in_flight_classification_jobs_sql(
                text(p, "alias")?,
                &columns(p)?,
                optional_text(p, "preparingJob")?,
            )?)
        }
        "read_scope.in_flight_classification_labels_sql" => {
            value(r::in_flight_classification_labels_sql(
                text(p, "alias")?,
                &columns(p)?,
                optional_text(p, "preparingJob")?,
            )?)
        }
        "read_scope.classification_labels_for_jobs_sql" => value(
            r::classification_labels_for_jobs_sql(text(p, "alias")?, text(p, "field")?)?,
        ),
        "read_scope.read_admission_key_sql" => value(r::read_admission_key_sql(text(p, "alias")?)?),
        "migrations.configure_evidence_purge_connection" => {
            value(signet_core::migrations::configure_evidence_purge_connection(db(conn)?)?)
        }
        "migrations.backfill_evidence_citations" => value(
            signet_core::migrations::backfill_evidence_citations(db(conn)?)?,
        ),
        "fts.create_memories_fts" => value(fts::create_memories_fts(db(conn)?)?),
        "fts.recreate_memories_fts_schema" => value(fts::recreate_memories_fts_schema(db(conn)?)?),
        "fts.recreate_memories_fts" => value(fts::recreate_memories_fts(db(conn)?)?),
        "fts.refresh_memories_fts_state" => value(fts::refresh_memories_fts_state(db(conn)?)?),
        "fts.read_memories_fts_integrity" => value(fts::read_memories_fts_integrity(db(conn)?)?),
        "fts.read_memories_fts_state" => value(fts::read_memories_fts_state(db(conn)?)?),
        "fts.read_memories_fts_sql" => value(fts::read_memories_fts_sql(db(conn)?)?),
        "fts.read_memories_fts_index_row_count" => {
            value(fts::read_memories_fts_index_row_count(db(conn)?)?)
        }
        "fts.read_memories_fts_canonical_row_count" => {
            value(fts::read_memories_fts_canonical_row_count(db(conn)?)?)
        }
        "fts.memories_fts_integrity_is_complete" => {
            let i = rmpv::ext::from_value::<fts::MemoriesFtsIntegrity>(p.clone())
                .map_err(|e| invalid(e.to_string()))?;
            value(fts::memories_fts_integrity_is_complete(&i))
        }
        "fts.memories_fts_needs_tokenizer_repair" => value(
            fts::memories_fts_needs_tokenizer_repair(optional_text(p, "sql")?),
        ),
        _ => Err(invalid(format!("Unknown core operation: {op}"))),
    }
}
