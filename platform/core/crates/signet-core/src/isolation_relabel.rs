use crate::executor::Tx;
use crate::isolation_authorization::Authority;
use crate::isolation_contract::{
    ClassificationRelabelGuard, ClassificationRelabelMarker, IsolationErrorCode, ReaderInput,
    RequestedReach,
};
use crate::isolation_scope::{ReadScope, resolve_reader_in_tx};
use crate::{Error, Params, Result, Value};

const KINDS: &str = "j.kind IN ('classify','unclassify','classify-cancelling','recompute','supersede-audience-repair','supersede-restore')";
const LABELING: &str = "j.kind IN ('classify','unclassify','classify-cancelling')";
const UNSETTLED: &str = "j.status IN ('running','failed')";

#[derive(Debug, Default, Clone, Copy)]
pub struct RelabelQuery<'a> {
    pub memory_id: Option<&'a str>,
    pub messages: bool,
    pub message_id: Option<&'a str>,
}

fn field(job: &str, path: &str) -> String {
    format!(
        "json_extract(CASE WHEN json_valid({job}.params_json) THEN {job}.params_json ELSE '{{}}' END,'$.{path}')"
    )
}

fn job_agent(job: &str) -> String {
    format!(
        "COALESCE({},{},{})",
        field(job, "target.agentId"),
        field(job, "agentId"),
        field(job, "window.target.agentId")
    )
}

struct Filter {
    sql: String,
    args: Vec<Value>,
}

fn audience(authority: &Authority) -> Option<Filter> {
    let user = match authority.audience_user() {
        None => {
            return Some(Filter {
                sql: "1".into(),
                args: Vec::new(),
            });
        }
        Some(user) => user?,
    };
    let member = "((audience.principal_kind='user' AND audience.principal_id=?) OR (audience.principal_kind='group' AND audience.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?)))";
    Some(Filter {
        sql: format!(
            "EXISTS(SELECT 1 FROM classification_audience audience WHERE (NOT {LABELING} OR audience.classification_id={}) AND {member})",
            field("j", "id")
        ),
        args: vec![user.into(), user.into()],
    })
}

fn reach_filter(reach: &RequestedReach, messages: bool) -> Filter {
    let agent = job_agent("j");
    let mut args = Vec::new();
    let clause = match reach {
        _ if messages => "1".to_owned(),
        RequestedReach::All => "1".to_owned(),
        RequestedReach::Own { agent_id } => {
            args.push(agent_id.as_str().into());
            format!("{agent}=?")
        }
        RequestedReach::Group { agent_id, group } => {
            args.extend([agent_id.as_str().into(), group.as_str().into()]);
            format!("({agent}=? OR {agent} IN (SELECT id FROM agents WHERE policy_group=?))")
        }
        RequestedReach::Shared { agent_id } => {
            args.push(agent_id.as_str().into());
            format!(
                "({agent}=? OR EXISTS(SELECT 1 FROM memories m WHERE m.agent_id={agent} AND COALESCE(m.visibility,'global')='global'))"
            )
        }
    };
    Filter {
        sql: format!("({agent} IS NULL OR {clause})"),
        args,
    }
}

fn target_rows(alias: &str) -> String {
    let kind = field("j", "target.kind");
    let id = field("j", "target.id");
    format!(
        "CASE {kind} WHEN 'memory' THEN {alias}.id={id} WHEN 'session' THEN {alias}.source_id IN ({id},'session:'||{id},CASE WHEN substr({id},1,8)='session:' THEN substr({id},9) END) WHEN 'source' THEN ({alias}.source_id={id} OR substr({alias}.source_id,1,length({id})+1)={id}||':') ELSE 1 END"
    )
}

fn visible_target(reader: &ReaderInput, query: RelabelQuery<'_>) -> Result<Filter> {
    let agent = job_agent("j");
    let mut args: Vec<Value> = Vec::new();
    let projects = reader
        .projects
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|error| Error::Invalid(error.to_string()))?;
    let project = |alias: &str, args: &mut Vec<Value>| match &projects {
        None => String::new(),
        Some(list) => {
            args.push(list.as_str().into());
            format!(" AND {alias}.project IN (SELECT value FROM json_each(?))")
        }
    };
    if let Some(memory_id) = query.memory_id {
        args.push(memory_id.into());
        let restricted = project("m", &mut args);
        return Ok(Filter {
            sql: format!(
                "EXISTS(SELECT 1 FROM memories m WHERE m.id=? AND ({agent} IS NULL OR m.agent_id={agent}){restricted} AND (NOT {LABELING} OR {}))",
                target_rows("m")
            ),
            args,
        });
    }
    let kind = field("j", "target.kind");
    let id = field("j", "target.id");
    if query.messages {
        let own = match &reader.requested_reach {
            RequestedReach::All => "1".to_owned(),
            RequestedReach::Own { agent_id }
            | RequestedReach::Shared { agent_id }
            | RequestedReach::Group { agent_id, .. } => {
                args.extend([agent_id.as_str().into(), agent_id.as_str().into()]);
                "(c.to_agent_id=? OR c.from_agent_id=? OR c.broadcast=1)".to_owned()
            }
        };
        let message = match query.message_id {
            None => "",
            Some(id) => {
                args.push(id.into());
                " AND c.id=?"
            }
        };
        return Ok(Filter {
            sql: format!(
                "EXISTS(SELECT 1 FROM cross_agent_messages c WHERE ({agent} IS NULL OR c.from_agent_id={agent}) AND (NOT {LABELING} OR {kind}='agent' OR ({kind}='session' AND c.from_session_key={id})) AND {own}{message})"
            ),
            args,
        });
    }
    let memory = project("m", &mut args);
    let transcript = project("t", &mut args);
    let artifact = project("a", &mut args);
    Ok(Filter {
        sql: format!(
            "(NOT {LABELING} OR EXISTS(SELECT 1 FROM memories m WHERE m.agent_id={agent}{memory} AND {}) OR ({kind} IN ('agent','session') AND EXISTS(SELECT 1 FROM session_transcripts t WHERE t.agent_id={agent}{transcript} AND ({kind}='agent' OR t.session_key={id}))) OR ({kind} IN ('agent','source') AND EXISTS(SELECT 1 FROM memory_artifacts a WHERE a.agent_id={agent}{artifact} AND ({kind}='agent' OR a.source_id={id}))))",
            target_rows("m")
        ),
        args,
    })
}

fn settled_later() -> String {
    let same = ["target.kind", "target.agentId", "target.id", "id"]
        .map(|path| format!("{}={}", field("done", path), field("j", path)))
        .join(" AND ");
    format!(
        "CASE WHEN {LABELING} THEN EXISTS(SELECT 1 FROM org_jobs done WHERE done.kind IN ('classify','unclassify') AND done.status='complete' AND done.rowid>j.rowid AND {same}) ELSE EXISTS(SELECT 1 FROM org_jobs done WHERE done.kind=j.kind AND done.status='complete' AND done.rowid>j.rowid AND done.params_json IS j.params_json) END"
    )
}

fn blocked(tx: &mut Tx<'_>, status: &str, filters: &[&Filter]) -> Result<bool> {
    let mut sql = format!(
        "SELECT 1 FROM org_jobs j WHERE {KINDS} AND {status} AND (j.started_at IS NOT NULL OR j.kind='recompute')"
    );
    let mut args = Vec::new();
    for filter in filters {
        sql.push_str(" AND ");
        sql.push_str(&filter.sql);
        args.extend(filter.args.iter().cloned());
    }
    sql.push_str(" LIMIT 1");
    Ok(!tx.query(&sql, Params::Positional(&args))?.is_empty())
}

fn unsettled(tx: &mut Tx<'_>) -> Result<bool> {
    Ok(!tx
        .query(
            &format!("SELECT 1 FROM org_jobs j WHERE {UNSETTLED} AND {KINDS} LIMIT 1"),
            Params::Positional(&[]),
        )?
        .is_empty())
}

pub fn require_relabel_settled(
    tx: &mut Tx<'_>,
    authority: &Authority,
    reader: &ReaderInput,
    query: RelabelQuery<'_>,
) -> Result<()> {
    if !unsettled(tx)? {
        return Ok(());
    }
    let Some(audience) = audience(authority) else {
        return Ok(());
    };
    let reach = reach_filter(&reader.requested_reach, query.messages);
    let target = visible_target(reader, query)?;
    let filters = [&audience, &reach, &target];
    if blocked(tx, "j.status='running'", &filters)? {
        return Err(Error::Isolation(IsolationErrorCode::ClassificationPending));
    }
    if blocked(
        tx,
        &format!("j.status='failed' AND NOT {}", settled_later()),
        &filters,
    )? {
        return Err(Error::Isolation(IsolationErrorCode::ClassificationFailed));
    }
    Ok(())
}

pub fn relabel_marker(
    tx: &mut Tx<'_>,
    authority: &Authority,
    reader: &ReaderInput,
    query: RelabelQuery<'_>,
    since: Option<&str>,
) -> Result<ClassificationRelabelMarker> {
    require_relabel_settled(tx, authority, reader, query)?;
    let marker = latest_event(tx)?;
    let changed = match since {
        Some(since) if since != marker => match events_after(authority, reader, query, since)? {
            Some(events) => !tx
                .query(
                    &format!("SELECT 1 WHERE EXISTS({})", events.sql),
                    Params::Positional(&events.args),
                )?
                .is_empty(),
            None => false,
        },
        _ => false,
    };
    let unchanged = match query.message_id {
        Some(_) => events_after(authority, reader, query, &marker)?,
        None => None,
    };
    Ok(ClassificationRelabelMarker {
        unchanged: unchanged.map(guard).transpose()?,
        marker,
        changed,
    })
}

fn guard(events: Filter) -> Result<ClassificationRelabelGuard> {
    let args = events
        .args
        .iter()
        .map(|arg| {
            arg.as_str()
                .map(str::to_owned)
                .ok_or_else(|| Error::Invalid("invalid_relabel_guard".into()))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(ClassificationRelabelGuard {
        sql: format!("NOT EXISTS({})", events.sql),
        args,
    })
}

fn events_after(
    authority: &Authority,
    reader: &ReaderInput,
    query: RelabelQuery<'_>,
    since: &str,
) -> Result<Option<Filter>> {
    if since.parse::<i64>().is_err() {
        return Err(Error::Invalid("invalid_relabel_marker".into()));
    }
    let Some(audience) = audience(authority) else {
        return Ok(None);
    };
    let reach = reach_filter(&reader.requested_reach, query.messages);
    let target = visible_target(reader, query)?;
    let mut args: Vec<Value> = vec![since.into()];
    for filter in [&audience, &reach, &target] {
        args.extend(filter.args.iter().cloned());
    }
    Ok(Some(Filter {
        sql: format!(
            "SELECT 1 FROM org_job_events e CROSS JOIN org_jobs j ON j.id=e.job_id WHERE e.seq>CAST(? AS INTEGER) AND {KINDS} AND {} AND {} AND {}",
            audience.sql, reach.sql, target.sql
        ),
        args,
    }))
}

pub fn relabel_state(tx: &mut Tx<'_>) -> Result<(String, bool)> {
    let state = tx.query(
        &format!(
            "SELECT CAST(COALESCE((SELECT MAX(seq) FROM org_job_events),0) AS TEXT) AS marker,
                   EXISTS(SELECT 1 FROM org_jobs j WHERE {UNSETTLED} AND {KINDS}) AS unsettled"
        ),
        Params::None,
    )?;
    match (
        state.first("marker").and_then(Value::as_str),
        state.first("unsettled").and_then(Value::as_i64),
    ) {
        (Some(marker), Some(unsettled @ (0 | 1))) => Ok((marker.into(), unsettled == 1)),
        _ => Err(Error::AuthorityChanged),
    }
}

fn latest_event(tx: &mut Tx<'_>) -> Result<String> {
    Ok(tx
        .query(
            "SELECT CAST(COALESCE(MAX(seq),0) AS TEXT) marker FROM org_job_events",
            Params::Positional(&[]),
        )?
        .first("marker")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned())
}

pub fn resolve_settled_reader_in_tx(tx: &mut Tx<'_>, reader: &ReaderInput) -> Result<ReadScope> {
    let scope = resolve_reader_in_tx(tx, reader)?;
    if unsettled(tx)? {
        let authority = crate::isolation_authorization::require_principal_in_tx(
            tx,
            &reader.principal,
            Some(&reader.now),
        )?;
        require_relabel_settled(tx, &authority, reader, RelabelQuery::default())?;
    }
    Ok(scope)
}
