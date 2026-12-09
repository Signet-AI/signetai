use crate::{Connection, Params, Result, Value};

#[derive(serde::Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub from_version: u32,
    pub to_version: u32,
    pub applied: Vec<u32>,
}

pub fn run(
    conn: &mut dyn Connection,
    target: Option<u32>,
    mut progress: impl FnMut(u32),
    mut clock: impl FnMut() -> (String, u64),
) -> Result<Outcome> {
    let _ = clock();
    let rows = conn.query("PRAGMA user_version", Params::None)?;
    let version = rows
        .first("user_version")
        .and_then(Value::as_i64)
        .unwrap_or(0) as u32;
    if target.is_some_and(|target| target != version) || super::registry().next().is_some() {
        return Err(crate::Error::Invalid(
            "Migration runner awaits L2a integration".into(),
        ));
    }
    progress(version);
    Ok(Outcome {
        from_version: version,
        to_version: version,
        applied: Vec::new(),
    })
}
