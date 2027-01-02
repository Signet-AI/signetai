use super::{id_list, purge_declared_memory_dependents, purge_memory_children};
use crate::domain_authority::Permit;
use crate::executor::Tx;
use crate::{Error, Params, Result, Value};

pub(crate) fn erase_agent_memories_in_tx(
    tx: &mut Tx<'_>,
    permit: &Permit,
    ids: &[&str],
) -> Result<()> {
    if !permit.agent_erasure() {
        return Err(Error::AuthorityChanged);
    }
    let agent = permit.scope()?.agent_id.as_str();
    let ids = id_list(ids);
    let args = [agent.into(), ids.as_str().into()];
    let cold = tx.execute(
        "DELETE FROM memories_cold WHERE +agent_id=?1 AND memory_id IN (SELECT value FROM json_each(?2))",
        Params::Positional(&args),
    )?;
    let unambiguous = tx.query(
        "SELECT json_group_array(value) AS ids FROM json_each(?2)
         WHERE NOT EXISTS(SELECT 1 FROM memories m WHERE m.id=value AND m.agent_id IS NOT ?1)
           AND NOT EXISTS(SELECT 1 FROM memories_cold c WHERE c.memory_id=value AND c.agent_id IS NOT ?1)",
        Params::Positional(&args),
    )?;
    let unambiguous = unambiguous
        .first("ids")
        .and_then(Value::as_str)
        .ok_or(Error::AuthorityChanged)?;
    purge_memory_children(tx, permit, &ids, unambiguous)?;
    purge_declared_memory_dependents(tx, permit, &ids)?;
    let hot = tx.execute(
        "DELETE FROM memories WHERE +agent_id=?1 AND id IN (SELECT value FROM json_each(?2))",
        Params::Positional(&args),
    )?;
    if cold.changes + hot.changes == 0 {
        return Err(Error::AuthorityChanged);
    }
    for key in ["evidence", "derived"] {
        tx.execute(
            &format!("DELETE FROM evidence_citations WHERE agent_id=?1 AND {key}_kind='memory' AND {key}_id IN (SELECT value FROM json_each(?2))"),
            Params::Positional(&args),
        )?;
    }
    tx.fts_forget_agent_writes(agent)
}
