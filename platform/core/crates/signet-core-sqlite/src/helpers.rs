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
        "domain.parent"
            | "head.contentPassRevision"
            | "compartments.compartment_for"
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
    ) || signet_core::isolation_shards::BRIDGE_MUTATING.contains(&op)
        || signet_core::isolation_classifications::BRIDGE_MUTATING.contains(&op)
}

fn decode<T: serde::de::DeserializeOwned>(p: &Value, key: &str) -> Result<T> {
    rmpv::ext::from_value(field(p, key).cloned().unwrap_or(Value::Nil))
        .map_err(|e| invalid(e.to_string()))
}

fn scope_kind(p: &Value) -> Result<r::ScopeKind> {
    match text(p, "kind")? {
        "memory" => Ok(r::ScopeKind::Memory),
        "evidence" => Ok(r::ScopeKind::Evidence),
        "derived" => Ok(r::ScopeKind::Derived),
        "dreaming" => Ok(r::ScopeKind::Dreaming),
        _ => Err(invalid("Invalid scope kind")),
    }
}

fn scope_columns(p: &Value) -> Result<r::ScopeColumns<'_>> {
    let cols = field(p, "cols").unwrap_or(&Value::Nil);
    Ok(r::ScopeColumns {
        agent: optional_text(cols, "agent")?,
        compartment: optional_text(cols, "compartment")?,
        project: optional_text(cols, "project")?,
        visibility: column(cols, "visibility")?,
        checkpoint: boolean(cols, "checkpoint", false)?,
        current: boolean(cols, "current", false)?,
        memory: column(cols, "memory")?,
        session: column(cols, "session")?,
        source: column(cols, "source")?,
        in_flight_jobs: optional_text(cols, "inFlightJobs")?,
    })
}

fn policy(request: signet_core::isolation_contract::PolicyQuery) -> Result<Value> {
    use signet_core::isolation_authorization as a;
    use signet_core::isolation_contract::{
        AgentPolicyResult, PolicyAuthMode, PolicyClaims, PolicyDecisionResult,
        PolicyEffectiveScope, PolicyQuery, PolicyReadPolicy, PolicyScope,
    };
    fn mode(mode: PolicyAuthMode) -> a::AuthMode {
        match mode {
            PolicyAuthMode::Local => a::AuthMode::Local,
            PolicyAuthMode::Hybrid => a::AuthMode::Hybrid,
            PolicyAuthMode::Team => a::AuthMode::Team,
        }
    }
    fn scope(scope: &PolicyScope) -> a::TokenScope<'_> {
        a::TokenScope {
            project: scope.project.as_deref(),
            agent: scope.agent.as_deref(),
            user: scope.user.as_deref(),
        }
    }
    fn claims(claims: &PolicyClaims) -> a::TokenClaims<'_> {
        a::TokenClaims {
            role: claims.role,
            permissions: claims.permissions.as_deref(),
            scope: scope(&claims.scope),
        }
    }
    fn decision(decision: a::PolicyDecision) -> Result<Value> {
        value(match decision {
            a::PolicyDecision::Allowed => PolicyDecisionResult {
                allowed: true,
                empty_scope: None,
                reason: None,
            },
            a::PolicyDecision::EmptyScope => PolicyDecisionResult {
                allowed: true,
                empty_scope: Some(true),
                reason: None,
            },
            a::PolicyDecision::Denied(reason) => PolicyDecisionResult {
                allowed: false,
                empty_scope: None,
                reason: Some(reason),
            },
        })
    }
    match request {
        PolicyQuery::CheckPermission {
            claims: held,
            permission,
            mode: m,
        } => decision(a::check_permission(
            held.as_ref().map(claims).as_ref(),
            permission,
            mode(m),
        )),
        PolicyQuery::CheckScope {
            claims: held,
            target,
            mode: m,
        } => decision(a::check_scope(
            held.as_ref().map(claims).as_ref(),
            &scope(&target),
            mode(m),
        )),
        PolicyQuery::AdmitCredential {
            mode: m,
            organization_claimed,
            legacy_key_deadline,
            loopback,
            now,
            claims: held,
            key,
        } => decision(a::admit_credential(
            &a::CredentialContext {
                mode: mode(m),
                organization_claimed,
                legacy_key_deadline: legacy_key_deadline.as_deref(),
                loopback,
                now: &now,
            },
            held.as_ref().map(claims).as_ref(),
            key.map(|key| a::ApiKeyFacts {
                legacy: key.legacy,
                user_bound: key.user_bound,
            }),
        )?),
        PolicyQuery::RolePermissions { role, compliance } => {
            value(a::role_permissions(role, compliance))
        }
        PolicyQuery::AgentPolicy {
            read_policy,
            policy_group,
            normalize,
        } => {
            use signet_core::isolation_scope as s;
            let json = |v: Option<signet_core::isolation_contract::JsonValue>| {
                serde_json::to_value(v).map_err(|e| invalid(e.to_string()))
            };
            let (read_policy, policy_group) = (json(read_policy)?, json(policy_group)?);
            let resolved = if normalize {
                s::normalize_read_policy(&read_policy, &policy_group)
            } else {
                s::resolve_agent_memory_policy(&read_policy, &policy_group)?
            };
            let (read_policy, effective_scope) = match resolved.read_policy {
                s::AgentReadPolicy::Isolated => {
                    (PolicyReadPolicy::Isolated, PolicyEffectiveScope::Agent)
                }
                s::AgentReadPolicy::Shared => {
                    (PolicyReadPolicy::Shared, PolicyEffectiveScope::Global)
                }
                s::AgentReadPolicy::Group => (PolicyReadPolicy::Group, PolicyEffectiveScope::Group),
            };
            value(AgentPolicyResult {
                read_policy,
                effective_scope,
                policy_group: resolved.policy_group,
            })
        }
    }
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
                        signet_core::domain_contract::DomainOperation::from_name(op)
                            .map(signet_core::domain_contract::DomainOperation::mutating)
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
        "recall.temporalIntent" => {
            let query = text(p, "query")?;
            let timezone = text(p, "timezone")?;
            let time = field(p, "time")
                .filter(|v| !v.is_nil())
                .map(|v| rmpv::ext::from_value(v.clone()).map_err(|e| invalid(e.to_string())))
                .transpose()?;
            value((
                signet_core::recall::temporal::parse_intent(query, timezone, time.as_ref())?,
                signet_core::recall::temporal::freshness_intent(query),
            ))
        }
        "recall.validateTime" => {
            let time: serde_json::Value =
                rmpv::ext::from_value(p.clone()).map_err(|e| invalid(e.to_string()))?;
            value(signet_core::recall::temporal::validate_time(&time))
        }
        "graph.normalizeEntityName" => value(signet_core::entity_quality::normalize_entity_name(
            text(p, "name")?,
        )),
        "graph.classifyEntityQuality" => {
            value(signet_core::entity_quality::classify_entity_quality(
                text(p, "name")?,
                optional_text(p, "type")?,
            ))
        }
        "isolation.policy" => {
            policy(rmpv::ext::from_value(p.clone()).map_err(|e| invalid(e.to_string()))?)
        }
        "content.redactUnreferencedJson" => {
            let Ok(json) = serde_json::from_str(text(p, "body")?) else {
                return value(Option::<signet_core::isolation_contract::RedactedValue>::None);
            };
            value(signet_core::isolation_content::content_redact_unreferenced(
                &json,
                boolean(p, "organizationMode", false)?,
            )?)
        }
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
            true,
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
                removals: true,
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
        "index_profile.active" => {
            let row = match field(p, "row") {
                None | Some(Value::Nil) => None,
                Some(row) => Some(signet_core::isolation_index_profile::StoredIndexState {
                    active_profile_json: optional_text(row, "activeProfileJson")?,
                    state: optional_text(row, "state")?,
                    staging_profile_json: optional_text(row, "stagingProfileJson")?,
                }),
            };
            let index = signet_core::isolation_index_profile::parse_active_index(row.as_ref())?;
            value(serde_json::json!({
                "projection": index.projection_table(),
                "embeddings": index.store_table(),
            }))
        }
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
                true,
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
        "read_scope.scope_predicates" => {
            let reader = decode(p, "reader")?;
            let slots = field(p, "slots")
                .and_then(Value::as_array)
                .ok_or_else(|| invalid("Missing array: slots"))?
                .iter()
                .map(|slot| {
                    Ok(r::ScopeSlot {
                        alias: text(slot, "alias")?,
                        kind: scope_kind(slot)?,
                        cols: scope_columns(slot)?,
                        widen: r::ScopeWidening {
                            child: boolean(slot, "child", false)?,
                            unprojected: boolean(slot, "unprojected", false)?,
                        },
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            let predicates = signet_core::executor::on_connection(db(conn)?, false, |tx| {
                r::scope_predicates(tx, &reader, &slots)
            })?;
            value(
                predicates
                    .iter()
                    .map(|predicate| {
                        serde_json::json!({
                            "sql": predicate.sql,
                            "params": predicate.params.iter().map(|v| match v {
                                signet_core::Value::Integer(i) => serde_json::json!(i),
                                signet_core::Value::Text(s) => serde_json::json!(s),
                                _ => serde_json::Value::Null,
                            }).collect::<Vec<_>>(),
                        })
                    })
                    .collect::<Vec<_>>(),
            )
        }
        "isolation.session_binding" => {
            value(signet_core::isolation_authorization::session_binding(
                rmpv::ext::from_value(p.clone()).map_err(|e| invalid(e.to_string()))?,
            )?)
        }
        "isolation.relabel_state" => {
            let (marker, unsettled) = signet_core::executor::on_connection(
                db(conn)?,
                false,
                signet_core::isolation_relabel::relabel_state,
            )?;
            value(serde_json::json!({ "marker": marker, "unsettled": unsettled }))
        }
        "isolation.session_limits" => {
            let (session_id, now) = (text(p, "sessionId")?, text(p, "now")?);
            let outcome = signet_core::executor::on_connection(db(conn)?, false, |tx| {
                signet_core::isolation_authorization::session_limits_in_tx(tx, session_id, now)
            })?;
            value(match outcome {
                Ok(limits) => serde_json::json!({ "limits": limits }),
                Err(denial) => serde_json::json!({ "denied": denial }),
            })
        }
        "isolation.admit_write" => {
            let principal = decode(p, "principal")?;
            let (destination, now) = (scope(p)?, text(p, "now")?);
            value(signet_core::executor::on_connection(
                db(conn)?,
                false,
                |tx| {
                    signet_core::isolation_admission::admit_write_in_tx(
                        tx,
                        &principal,
                        &destination,
                        now,
                    )
                },
            )?)
        }
        "domain.parentKernels" => {
            value(signet_core::domain_parent::enabled_kernels().collect::<Vec<_>>())
        }
        "domain.parent" => {
            let conn = db(conn)?;
            let payload: serde_json::Value =
                rmpv::ext::from_value(p.clone()).map_err(|e| invalid(e.to_string()))?;
            let command = serde_json::from_value(payload).map_err(|e| invalid(e.to_string()))?;
            value(signet_core::executor::on_connection(conn, true, |tx| {
                signet_core::domain_parent::invoke(tx, command)
            })?)
        }
        "head.inputProblem" => {
            let payload = rmpv::ext::from_value(p.clone()).map_err(|e| invalid(e.to_string()))?;
            value(signet_core::memory_heads::head_input_problem(payload)?)
        }
        "head.contentPassRevision" => {
            let payload = rmpv::ext::from_value(p.clone()).map_err(|e| invalid(e.to_string()))?;
            let write = optional_integer(p, "before")?.is_some();
            value(signet_core::executor::on_connection(
                db(conn)?,
                write,
                |tx| signet_core::memory_heads::content_pass_revision(tx, payload),
            )?)
        }
        "head.inspectOwnerProjection" => {
            let payload = rmpv::ext::from_value(p.clone()).map_err(|e| invalid(e.to_string()))?;
            value(signet_core::executor::on_connection(
                db(conn)?,
                false,
                |tx| signet_core::memory_heads::inspect_owner_projection(tx, payload),
            )?)
        }
        "head.isOwnerProjection" => {
            let payload = rmpv::ext::from_value(p.clone()).map_err(|e| invalid(e.to_string()))?;
            value(signet_core::executor::on_connection(
                db(conn)?,
                false,
                |tx| signet_core::memory_heads::is_owner_projection(tx, payload),
            )?)
        }
        "head.admitRetirement" => {
            let payload = rmpv::ext::from_value(p.clone()).map_err(|e| invalid(e.to_string()))?;
            let conn = db(conn)?;
            if !conn.is_autocommit() {
                return Err(invalid(
                    "Head retirement requires a committed artifact plan",
                ));
            }
            value(signet_core::executor::run_read(conn, |tx| {
                signet_core::memory_heads::admit_head_retirement_owner(tx, payload)
            })?)
        }
        op if op.starts_with("classifications.") => {
            let payload: serde_json::Value =
                rmpv::ext::from_value(p.clone()).map_err(|e| invalid(e.to_string()))?;
            value(signet_core::executor::on_connection(
                db(conn)?,
                mutates(op),
                |tx| signet_core::isolation_classifications::bridge(tx, op, &payload),
            )?)
        }
        op if op.starts_with("shards.") => {
            let payload: serde_json::Value =
                rmpv::ext::from_value(p.clone()).map_err(|e| invalid(e.to_string()))?;
            value(signet_core::executor::on_connection(
                db(conn)?,
                mutates(op),
                |tx| signet_core::isolation_shards::bridge(tx, op, &payload),
            )?)
        }
        _ => Err(invalid(format!("Unknown core operation: {op}"))),
    }
}
