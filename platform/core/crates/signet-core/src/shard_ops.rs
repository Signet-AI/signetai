use crate::compartments;
use crate::{Connection, Error, Params, Result, Value};

pub const MUTATING: &[&str] = &[
    "compartments.ensure_compartment_shards",
    "compartments.prepare_vector_admission_writer",
    "compartments.prepare_fts_admission_writer",
    "compartments.repair_fts_admission_step_in_tx",
];

#[derive(serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub request_id: String,
    pub now: String,
    pub compartment: Option<i64>,
    pub dimensions: Option<i64>,
    pub projection: Option<String>,
    pub store: Option<String>,
    pub base: Option<String>,
}

pub(crate) fn apply(
    conn: &mut dyn Connection,
    op: &str,
    request: &Request,
) -> Result<serde_json::Value> {
    let required = |value: &Option<String>| {
        value
            .clone()
            .ok_or_else(|| Error::Invalid("Shard argument required".into()))
    };
    match op {
        "compartments.ensure_compartment_shards" => {
            compartments::ensure_compartment_shards(
                conn,
                request
                    .compartment
                    .ok_or_else(|| Error::Invalid("Compartment required".into()))?,
                request
                    .dimensions
                    .ok_or_else(|| Error::Invalid("Dimensions required".into()))?,
            )?;
            Ok(serde_json::Value::Null)
        }
        "compartments.prepare_vector_admission_writer" => Ok(serde_json::Value::Bool(
            compartments::prepare_vector_admission_writer(
                conn,
                &required(&request.projection)?,
                &required(&request.store)?,
                true,
            )?,
        )),
        "compartments.prepare_fts_admission_writer" => {
            crate::fts_writer::prepare(conn)?;
            Ok(serde_json::Value::Null)
        }
        "compartments.repair_fts_admission_step_in_tx" => {
            serde_json::to_value(crate::fts_writer::repair(conn, &required(&request.base)?)?)
                .map_err(|e| Error::Invalid(e.to_string()))
        }
        _ => Err(Error::Invalid(format!("Unknown shard operation: {op}"))),
    }
}

pub fn vector_state(conn: &mut dyn Connection, projection: &str) -> Result<serde_json::Value> {
    if !["vec_embeddings", "vec_embeddings_staging"].contains(&projection) {
        return Err(Error::Invalid("Invalid vector projection".into()));
    }
    let rows = conn.query(
        "SELECT phase FROM vector_shard_repairs WHERE projection=?",
        Params::Positional(&[Value::from(projection)]),
    )?;
    Ok(
        serde_json::json!({"phase": rows.first("phase").and_then(Value::as_str).unwrap_or("unavailable")}),
    )
}
