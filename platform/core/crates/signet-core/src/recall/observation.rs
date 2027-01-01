use super::evidence::Evidence;
use super::*;
use crate::Params;
use crate::executor::Tx;

pub(super) fn authorize(
    _tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &RecordSearchObservationPayload,
) -> Result<()> {
    agent(permit)?;
    validate(None, input.results.len())
}

pub(super) fn record(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &RecordSearchObservationPayload,
) -> Result<ChangedRows> {
    let agent_id = agent(permit)?;
    let id = permit.request_id().ok_or(Error::AuthorityChanged)?;
    let evidence = Evidence::resolve(tx, agent_id, input.session_key.as_deref(), &input.results)?;
    let ids: Vec<&str> = input.results.iter().map(|item| item.id.as_str()).collect();
    let compartment = evidence.compartment(tx, &ids, permit.now())?;
    let recorded = tx.execute(
        "INSERT INTO memory_search_telemetry(id,created_at,route,agent_id,session_key,project,query,keyword_query,filters_json,method,
          result_count,top_score,no_hits,duration_ms,timings_json,results_json,compartment_id)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        Params::Positional(&[
            id.into(),
            permit.now().into(),
            input.route.as_str().into(),
            agent_id.into(),
            input.session_key.as_deref().into(),
            input.project.as_deref().into(),
            input.query.as_str().into(),
            input.keyword_query.as_deref().into(),
            input.filters_json.as_str().into(),
            input.method.as_str().into(),
            (input.results.len() as i64).into(),
            input.top_score.into(),
            i64::from(input.no_hits).into(),
            input.duration_ms.into(),
            input.timings_json.as_str().into(),
            input.results_json.as_str().into(),
            compartment.into(),
        ]),
    )?;
    evidence.cite(tx, agent_id, id, &ids)?;
    let cutoff = [input.cutoff.as_str().into()];
    tx.execute(
        "DELETE FROM evidence_citations WHERE derived_kind='telemetry'
          AND derived_id IN (SELECT id FROM memory_search_telemetry WHERE created_at<?)",
        Params::Positional(&cutoff),
    )?;
    tx.execute(
        "DELETE FROM memory_search_telemetry WHERE created_at<?",
        Params::Positional(&cutoff),
    )?;
    Ok(ChangedRows {
        changed: recorded.changes as u32,
    })
}
