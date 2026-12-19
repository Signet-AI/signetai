use crate::executor::Tx;
use crate::maintenance_contract::{MaintenanceProjection, MaintenanceVectorStore};
use crate::{Error, Params, Result, Value};

#[derive(Debug, Clone)]
pub struct ActiveIndex {
    pub projection: MaintenanceProjection,
    pub store: MaintenanceVectorStore,
}

impl ActiveIndex {
    const DEFAULT: Self = Self {
        projection: MaintenanceProjection::Embeddings,
        store: MaintenanceVectorStore::Embeddings,
    };

    pub fn projection_table(&self) -> &'static str {
        match self.projection {
            MaintenanceProjection::Embeddings => "vec_embeddings",
            MaintenanceProjection::EmbeddingsStaging => "vec_embeddings_staging",
        }
    }

    pub fn store_table(&self) -> &'static str {
        match self.store {
            MaintenanceVectorStore::Embeddings => "embeddings",
            MaintenanceVectorStore::EmbeddingsStaging => "embeddings_staging",
        }
    }
}

#[derive(Debug, Default, Clone, Copy)]
pub struct StoredIndexState<'a> {
    pub active_profile_json: Option<&'a str>,
    pub state: Option<&'a str>,
    pub staging_profile_json: Option<&'a str>,
}

fn profile(encoded: Option<&str>) -> Result<serde_json::Value> {
    let invalid = || Error::Invalid("Invalid embedding index profile".into());
    let value: serde_json::Value =
        serde_json::from_str(encoded.ok_or_else(invalid)?).map_err(|_| invalid())?;
    if value.is_object() {
        Ok(value)
    } else {
        Err(invalid())
    }
}

pub fn parse_active_index(row: Option<&StoredIndexState<'_>>) -> Result<ActiveIndex> {
    let Some(row) = row else {
        return Ok(ActiveIndex::DEFAULT);
    };
    let active = profile(row.active_profile_json)?;
    let projection = match active.get("projectionSlot") {
        None => MaintenanceProjection::Embeddings,
        Some(serde_json::Value::String(slot)) if slot == "active" => {
            MaintenanceProjection::Embeddings
        }
        Some(serde_json::Value::String(slot)) if slot == "staging" => {
            MaintenanceProjection::EmbeddingsStaging
        }
        _ => return Err(Error::Invalid("Invalid vector projection slot".into())),
    };
    if row.state != Some("building") {
        return Ok(ActiveIndex {
            projection,
            store: MaintenanceVectorStore::Embeddings,
        });
    }
    let store = match profile(row.staging_profile_json)?.get("projectionRebuild") {
        None | Some(serde_json::Value::Bool(false)) => MaintenanceVectorStore::Embeddings,
        Some(serde_json::Value::Bool(true)) => MaintenanceVectorStore::EmbeddingsStaging,
        _ => return Err(Error::Invalid("Invalid embedding index profile".into())),
    };
    Ok(ActiveIndex { projection, store })
}

pub fn active_index_in_tx(tx: &mut Tx<'_>) -> Result<ActiveIndex> {
    let present = tx.query(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='embedding_index_state'",
        Params::Positional(&[]),
    )?;
    if present.is_empty() {
        return Ok(ActiveIndex::DEFAULT);
    }
    let rows = tx.query(
        "SELECT active_profile_json,state,staging_profile_json FROM embedding_index_state WHERE id=1",
        Params::Positional(&[]),
    )?;
    if rows.is_empty() {
        return Ok(ActiveIndex::DEFAULT);
    }
    let text = |column: &str| rows.first(column).and_then(Value::as_str);
    parse_active_index(Some(&StoredIndexState {
        active_profile_json: text("active_profile_json"),
        state: text("state"),
        staging_profile_json: text("staging_profile_json"),
    }))
}
