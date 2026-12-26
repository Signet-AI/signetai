use crate::executor::Tx;
use crate::isolation_contract::{ReaderInput, RequestedReach};
use crate::isolation_scope::{Compartments, ReadScope, resolve_reader_in_tx};
use crate::{Error, Result, Value};

pub const CLASSIFICATION_JOB_TARGET_INDEX: &str = "idx_org_jobs_classification_target";

pub fn identifier(value: &str) -> Result<&str> {
    let mut chars = value.chars();
    if !chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        || !chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return Err(Error::Invalid("Invalid SQL identifier".into()));
    }
    Ok(value)
}

fn job_value(alias: &str, key: &str) -> String {
    let params = if alias.is_empty() {
        "params_json".into()
    } else {
        format!("{alias}.params_json")
    };
    format!("json_extract(CASE WHEN json_valid({params}) THEN {params} ELSE '{{}}' END,'$.{key}')")
}

fn job_text(alias: &str, key: &str) -> String {
    format!("CAST({} AS TEXT)", job_value(alias, key))
}

pub fn classification_job_target_index_sql() -> String {
    format!(
        "CREATE INDEX IF NOT EXISTS {CLASSIFICATION_JOB_TARGET_INDEX} ON org_jobs(kind,{},{},{})",
        job_text("", "target.kind"),
        job_text("", "target.agentId"),
        job_text("", "target.id")
    )
}

#[derive(Debug, Default)]
pub struct ClassificationColumns<'a> {
    pub agent: Option<&'a str>,
    pub checkpoint: bool,
    pub memory: Option<Option<&'a str>>,
    pub session: Option<Option<&'a str>>,
    pub source: Option<Option<&'a str>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Jobs {
    Applying,
    ApplyingAndRemoving,
}

struct RowTargets {
    memory: String,
    session: String,
    source: String,
}

impl RowTargets {
    fn arms(&self, job: &str) -> Vec<(&'static str, String)> {
        let target = job_text(job, "target.id");
        let raw_target = job_value(job, "target.id");
        let Self {
            memory,
            session,
            source,
        } = self;
        [
            ("agent", String::new(), "*"),
            ("memory", format!(" AND {target}={memory}"), memory.as_str()),
            (
                "session",
                format!(
                    " AND {target} IN ({session},'session:'||{session},CASE WHEN substr({session},1,8)='session:' THEN substr({session},9) END)"
                ),
                session.as_str(),
            ),
            (
                "source",
                format!(
                    " AND ({raw_target}={source} OR substr({source},1,length({raw_target})+1)={raw_target}||':')"
                ),
                source.as_str(),
            ),
        ]
        .into_iter()
        .filter(|(_, _, column)| *column != "NULL")
        .map(|(kind, matching, _)| (kind, matching))
        .collect()
    }
}

fn removing_jobs_sql(job: &str) -> String {
    format!(
        "({job}.status='running' OR {job}.status='failed') AND ({job}.kind='unclassify' OR {job}.kind='classify-cancelling')"
    )
}

fn matching_classification_jobs_sql(
    alias: &str,
    cols: &ClassificationColumns<'_>,
    preparing: Option<&str>,
    cache_failed: bool,
    jobs: Jobs,
) -> Result<String> {
    if let Some(p) = preparing {
        let Some((a, b)) = p.split_once('.') else {
            return Err(Error::Invalid("Invalid preparation column".into()));
        };
        if identifier(a).is_err() || identifier(b).is_err() {
            return Err(Error::Invalid("Invalid preparation column".into()));
        }
    }
    let prefix = if alias.is_empty() {
        String::new()
    } else {
        format!("{}.", identifier(alias)?)
    };
    let col = |name: &str| -> Result<String> { Ok(format!("{prefix}{}", identifier(name)?)) };
    let agent = col(cols.agent.unwrap_or("agent_id"))?;
    let j = if alias == "_signet_classification_job" {
        "__signet_classification_job"
    } else {
        "_signet_classification_job"
    };
    let c = format!("{j}_target");
    let kind = job_text(&c, "target.kind");
    let job_agent = job_text(&c, "target.agentId");
    let own = |name: Option<&str>| -> Result<String> {
        match name {
            Some(s) => col(s),
            None => Ok("NULL".into()),
        }
    };
    let targets = RowTargets {
        memory: own(cols
            .memory
            .unwrap_or(if cols.checkpoint { None } else { Some("id") }))?,
        session: own(cols.session.unwrap_or(Some(if cols.checkpoint {
            "session_key"
        } else {
            "source_id"
        })))?,
        source: own(cols.source.unwrap_or(if cols.checkpoint {
            None
        } else {
            Some("source_id")
        }))?,
    };
    let matches_agent = if cols.checkpoint {
        format!(
            "{job_agent} IN (SELECT {agent} WHERE {agent} IS NOT NULL UNION SELECT agent_id FROM session_transcripts WHERE {agent} IS NULL AND session_key={} UNION SELECT agent_id FROM session_claims WHERE {agent} IS NULL AND session_key={})",
            col("session_key")?,
            col("session_key")?
        )
    } else {
        format!("{job_agent}={agent}")
    };
    let applicable = if cache_failed {
        applying_cache_sql(j)
    } else {
        applying_classification_sql(j)
    };
    let active = preparing.map_or_else(
        || applicable.clone(),
        |p| format!("({applicable} OR ({j}.id={p} AND {j}.kind='classify-preparing'))"),
    );
    let kinds = classification_kinds(preparing);
    let candidates = targets
        .arms(&c)
        .into_iter()
        .map(|(target_kind, matching)| format!("SELECT {c}.id FROM org_jobs {c} WHERE {c}.kind IN {kinds} AND {kind}='{target_kind}' AND {matches_agent}{matching}"))
        .collect::<Vec<_>>()
        .join(" UNION ALL ");
    let classification = job_value(j, "id");
    let applying = format!(
        "SELECT {j}.id job_id,{classification} classification_id FROM (SELECT id FROM ({candidates}) LIMIT -1) {c}_id CROSS JOIN org_jobs {j} ON {j}.id={c}_id.id WHERE {active}"
    );
    if jobs == Jobs::Applying {
        return Ok(format!("{applying} ORDER BY job_id"));
    }
    let removed = targets
        .arms(j)
        .into_iter()
        .map(|(target_kind, matching)| {
            format!("({}='{target_kind}'{matching})", job_text(j, "target.kind"))
        })
        .collect::<Vec<_>>()
        .join(" OR ");
    let removing = format!(
        "SELECT {j}.id job_id,{classification} classification_id FROM org_jobs {j} WHERE {} AND {} AND ({removed}) AND {}",
        removing_jobs_sql(j),
        matches_agent.replace(&job_agent, &job_text(j, "target.agentId")),
        removing_classification_sql(j)
    );
    Ok(format!(
        "SELECT job_id,classification_id FROM ({applying} UNION ALL {removing}) ORDER BY job_id"
    ))
}

fn removing_classification_sql(j: &str) -> String {
    format!(
        "(({j}.kind='unclassify' AND {}=1) OR ({j}.kind='classify-cancelling' AND {j}.started_at IS NOT NULL))",
        job_value(j, "previousAssignment")
    )
}

fn applying_cache_sql(j: &str) -> String {
    format!("{j}.kind='classify' AND {j}.status IN ('pending','running','failed')")
}

pub fn caching_classification_sql(j: &str) -> String {
    format!(
        "(({}) OR ({} AND {}))",
        applying_cache_sql(j),
        removing_jobs_sql(j),
        removing_classification_sql(j)
    )
}

fn applying_classification_sql(j: &str) -> String {
    format!(
        "{j}.kind='classify' AND {j}.status IN ('pending','running','failed') AND ({j}.status!='failed' OR EXISTS(SELECT 1 FROM classification_assignments a WHERE a.agent_id={} AND a.target_kind={} AND a.target_id={} AND a.classification_id={}))",
        job_value(j, "target.agentId"),
        job_value(j, "target.kind"),
        job_value(j, "target.id"),
        job_value(j, "id")
    )
}

fn unsettled_removal_sql(j: &str) -> String {
    let same = ["target.kind", "target.agentId", "target.id", "id"]
        .map(|key| format!("{}={}", job_value("_later_job", key), job_value(j, key)))
        .join(" AND ");
    format!(
        "({j}.status!='failed' OR NOT EXISTS(SELECT 1 FROM org_jobs _later_job WHERE _later_job.kind IN ('classify','unclassify') AND _later_job.status='complete' AND _later_job.rowid>{j}.rowid AND {same}))"
    )
}

fn active_classification_sql(j: &str) -> String {
    format!(
        "(({}) OR ({} AND {} AND {}))",
        applying_classification_sql(j),
        removing_jobs_sql(j),
        removing_classification_sql(j),
        unsettled_removal_sql(j)
    )
}

fn classification_kinds(preparing: Option<&str>) -> &'static str {
    if preparing.is_some_and(|s| !s.is_empty()) {
        "('classify','classify-preparing')"
    } else {
        "('classify')"
    }
}

fn any_job_sql(preparing: Option<&str>, jobs: Jobs) -> String {
    let applying = format!(
        "EXISTS(SELECT 1 FROM org_jobs WHERE kind IN {})",
        classification_kinds(preparing)
    );
    match jobs {
        Jobs::Applying => applying,
        Jobs::ApplyingAndRemoving => format!("{applying} OR EXISTS({})", removals_pending_sql()),
    }
}

pub fn removals_pending_sql() -> String {
    format!(
        "SELECT 1 FROM org_jobs _removing WHERE {} LIMIT 1",
        removing_jobs_sql("_removing")
    )
}

pub fn in_flight_classification_jobs_sql(
    alias: &str,
    cols: &ClassificationColumns<'_>,
    preparing: Option<&str>,
    removals: bool,
) -> Result<String> {
    let jobs = if removals {
        Jobs::ApplyingAndRemoving
    } else {
        Jobs::Applying
    };
    let matching = matching_classification_jobs_sql(alias, cols, preparing, true, jobs)?;
    let any = any_job_sql(preparing, jobs);
    Ok(format!(
        "(CASE WHEN {any} THEN (SELECT json_group_array(job_id) FROM ({matching})) ELSE '[]' END)"
    ))
}

fn matched_labels_sql(
    alias: &str,
    cols: &ClassificationColumns<'_>,
    preparing: Option<&str>,
    jobs: Jobs,
) -> Result<String> {
    let matching = matching_classification_jobs_sql(alias, cols, preparing, false, jobs)?;
    let any = any_job_sql(preparing, jobs);
    Ok(format!(
        "(CASE WHEN {any} THEN (SELECT json_group_array(classification_id) FROM (SELECT DISTINCT classification_id FROM ({matching}) ORDER BY classification_id)) ELSE '[]' END)"
    ))
}

pub fn in_flight_classification_labels_sql(
    alias: &str,
    cols: &ClassificationColumns<'_>,
    preparing: Option<&str>,
) -> Result<String> {
    matched_labels_sql(alias, cols, preparing, Jobs::ApplyingAndRemoving)
}

pub fn classification_labels_for_jobs_sql(alias: &str, field: &str) -> Result<String> {
    let jobs = format!("{}.{}", identifier(alias)?, identifier(field)?);
    let j = "_vector_classification_job";
    Ok(format!(
        "(CASE WHEN {jobs}='[]' THEN '[]' ELSE (SELECT json_group_array(classification_id) FROM (SELECT DISTINCT {} classification_id FROM org_jobs {j} WHERE {} AND {j}.id IN (SELECT value FROM json_each({jobs})) ORDER BY classification_id)) END)",
        job_value(j, "id"),
        active_classification_sql(j)
    ))
}
pub fn missing_classification_audience_sql(classification: &str) -> String {
    format!(
        "NOT EXISTS(SELECT 1 FROM classification_audience audience WHERE audience.classification_id={classification} AND ((audience.principal_kind='user' AND audience.principal_id=?) OR (audience.principal_kind='group' AND audience.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?))))"
    )
}

pub fn in_flight_classification_sql(alias: &str) -> Result<String> {
    let j = identifier(alias)?;
    Ok(format!(
        "{} AND {}",
        applying_classification_sql(j),
        missing_classification_audience_sql(&job_value(j, "id"))
    ))
}

pub fn in_flight_removal_sql(alias: &str) -> Result<String> {
    let j = identifier(alias)?;
    Ok(format!(
        "{} AND {} AND {} AND {}",
        removing_jobs_sql(j),
        removing_classification_sql(j),
        unsettled_removal_sql(j),
        missing_classification_audience_sql(&job_value(j, "id"))
    ))
}

pub fn read_admission_key_sql(alias: &str) -> Result<String> {
    let row = identifier(alias)?;
    Ok(format!(
        "json_array({row}.agent_id,{row}.visibility,{row}.project,{row}.compartment_id,{row}.embedding_compartment_id,json({}))",
        classification_labels_for_jobs_sql(row, "in_flight_jobs")?
    ))
}

#[derive(Debug, Default, Clone, Copy)]
pub struct ScopeColumns<'a> {
    pub agent: Option<&'a str>,
    pub compartment: Option<&'a str>,
    pub project: Option<&'a str>,
    pub visibility: Option<Option<&'a str>>,
    pub checkpoint: bool,
    pub current: bool,
    pub memory: Option<Option<&'a str>>,
    pub session: Option<Option<&'a str>>,
    pub source: Option<Option<&'a str>>,
    pub in_flight_jobs: Option<&'a str>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ScopeWidening {
    pub child: bool,
    pub unprojected: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScopeKind {
    Memory,
    Evidence,
    Derived,
    Dreaming,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ScopePredicate {
    pub sql: String,
    pub params: Vec<Value>,
}

fn read_labels_sql(alias: &str) -> Result<String> {
    let row = identifier(alias)?;
    Ok(format!(
        "SELECT classification_id AS label FROM compartment_members WHERE compartment_id={row}.compartment_id UNION SELECT value FROM json_each({})",
        matched_labels_sql(row, &ClassificationColumns::default(), None, Jobs::Applying)?
    ))
}

fn visibility_reach_sql(alias: &str) -> Result<String> {
    let visibility = format!("COALESCE({}.visibility,'global')", identifier(alias)?);
    Ok(format!(
        "(CASE WHEN {visibility}='archived' THEN 0 WHEN {visibility}='global' THEN 2 ELSE 1 END)"
    ))
}

pub fn read_audience_covers_sql(covered: &str, covering: &str) -> Result<String> {
    let a = identifier(covered)?;
    let h = identifier(covering)?;
    Ok(format!(
        "({}=0 OR ({a}.agent_id IS {h}.agent_id AND {}>={} AND ({a}.project IS NULL OR {a}.project={h}.project) AND NOT EXISTS(SELECT 1 FROM ({}) _covering_label WHERE _covering_label.label NOT IN ({}))))",
        visibility_reach_sql(a)?,
        visibility_reach_sql(h)?,
        visibility_reach_sql(a)?,
        read_labels_sql(h)?,
        read_labels_sql(a)?
    ))
}

fn placeholders(count: usize) -> String {
    vec!["?"; count].join(",")
}

pub fn read_scope_sql(
    alias: &str,
    scope: &ReadScope,
    cols: &ScopeColumns<'_>,
) -> Result<ScopePredicate> {
    let prefix = if alias.is_empty() {
        String::new()
    } else {
        format!("{}.", identifier(alias)?)
    };
    let col = |name: &str| -> Result<String> { Ok(format!("{prefix}{}", identifier(name)?)) };
    let agent = col(cols.agent.unwrap_or("agent_id"))?;
    let compartment = col(cols.compartment.unwrap_or("compartment_id"))?;
    let project = col(cols.project.unwrap_or("project"))?;
    let visibility = match cols.visibility {
        Some(None) => None,
        Some(Some(name)) => Some(col(name)?),
        None => Some(col("visibility")?),
    };
    let mut params: Vec<Value> = Vec::new();
    let mut clauses: Vec<String> = Vec::new();
    match (scope.reach(), &visibility) {
        (RequestedReach::All, _) => {
            let active = format!("{agent} IN (SELECT id FROM agents WHERE archived_at IS NULL)");
            clauses.push(if cols.checkpoint {
                let session = col("session_key")?;
                format!(
                    "({active} OR ({agent} IS NULL AND EXISTS(SELECT 1 FROM session_transcripts t WHERE t.session_key={session}) AND NOT EXISTS(SELECT 1 FROM (SELECT agent_id FROM session_transcripts WHERE session_key={session} UNION SELECT agent_id FROM session_claims WHERE session_key={session}) owners LEFT JOIN agents a ON a.id=owners.agent_id WHERE a.id IS NULL OR a.archived_at IS NOT NULL)))"
                )
            } else {
                active
            });
        }
        (
            RequestedReach::Own { agent_id }
            | RequestedReach::Shared { agent_id }
            | RequestedReach::Group { agent_id, .. },
            None,
        )
        | (RequestedReach::Own { agent_id }, Some(_)) => {
            clauses.push(format!("{agent} = ?"));
            params.push(agent_id.as_str().into());
        }
        (RequestedReach::Shared { agent_id }, Some(visibility)) => {
            clauses.push(format!("({visibility} = 'global' OR {agent} = ?)"));
            params.push(agent_id.as_str().into());
        }
        (RequestedReach::Group { agent_id, group }, Some(visibility)) => {
            clauses.push(format!(
                "(({visibility} = 'global' AND {agent} IN (SELECT id FROM agents WHERE policy_group = ?)) OR {agent} = ?)"
            ));
            params.extend([group.as_str().into(), agent_id.as_str().into()]);
        }
    }
    if let Some(visibility) = &visibility {
        clauses.push(format!("COALESCE({visibility},'global') != 'archived'"));
    }
    if let Compartments::Only(held) = scope.compartments() {
        if held.iter().any(|c| *c < 1) {
            return Err(Error::Invalid("Invalid compartment".into()));
        }
        clauses.push(if held.is_empty() {
            format!("{compartment} IS NULL")
        } else {
            format!(
                "({compartment} IS NULL OR {compartment} IN ({}))",
                placeholders(held.len())
            )
        });
        params.extend(held.iter().map(|c| Value::Integer(*c)));
    }
    if let Some(projects) = scope.projects() {
        clauses.push(if projects.is_empty() {
            "0".into()
        } else {
            format!("{project} IN ({})", placeholders(projects.len()))
        });
        params.extend(projects.iter().map(|p| Value::from(p.as_str())));
    }
    if let Some(user) = scope.in_flight_user_id() {
        let labels = match cols.in_flight_jobs {
            Some(jobs) => classification_labels_for_jobs_sql(alias, jobs)?,
            None => in_flight_classification_labels_sql(
                alias,
                &ClassificationColumns {
                    agent: cols.agent,
                    checkpoint: cols.checkpoint,
                    memory: cols.memory,
                    session: cols.session,
                    source: cols.source,
                },
                None,
            )?,
        };
        clauses.push(format!(
            "NOT EXISTS(SELECT 1 FROM json_each({labels}) _read_classification WHERE {})",
            missing_classification_audience_sql("_read_classification.value")
        ));
        params.extend([user.into(), user.into()]);
    }
    if cols.current {
        let target = read_scope_sql(
            "_readable_superseder",
            &scope.with_all_compartments(),
            &ScopeColumns::default(),
        )?;
        let held: &[i64] = match scope.compartments() {
            Compartments::All => &[],
            Compartments::Only(held) => held,
        };
        let closure = match scope.compartments() {
            Compartments::All => String::new(),
            Compartments::Only(_) => format!(
                " AND (_readable_superseder.compartment_id IS NULL OR NOT EXISTS(SELECT 1 FROM compartment_members _superseder_label WHERE _superseder_label.compartment_id=_readable_superseder.compartment_id AND _superseder_label.classification_id NOT IN (SELECT _held_label.classification_id FROM compartment_members _held_label WHERE _held_label.compartment_id IN ({}))))",
                if held.is_empty() {
                    "NULL".into()
                } else {
                    placeholders(held.len())
                }
            ),
        };
        clauses.push(format!(
            "({} IS NULL OR NOT EXISTS(SELECT 1 FROM memories _readable_superseder WHERE _readable_superseder.id={}{}{closure}))",
            col("superseded_by")?,
            col("superseded_by")?,
            target.sql
        ));
        params.extend(target.params);
        params.extend(held.iter().map(|c| Value::Integer(*c)));
    }
    Ok(ScopePredicate {
        sql: clauses.iter().map(|c| format!(" AND {c}")).collect(),
        params,
    })
}

fn without_visibility_reach(scope: &ReadScope) -> ReadScope {
    match scope.reach() {
        RequestedReach::Shared { agent_id } | RequestedReach::Group { agent_id, .. } => scope
            .with_reach(RequestedReach::Own {
                agent_id: agent_id.clone(),
            }),
        _ => scope.clone(),
    }
}

pub fn scope_kind_sql(
    alias: &str,
    scope: &ReadScope,
    kind: ScopeKind,
    cols: &ScopeColumns<'_>,
) -> Result<ScopePredicate> {
    let excluded = ScopePredicate {
        sql: " AND 0".into(),
        params: Vec::new(),
    };
    match kind {
        ScopeKind::Memory => read_scope_sql(alias, scope, cols),
        ScopeKind::Evidence => read_scope_sql(
            alias,
            &without_visibility_reach(scope),
            &ScopeColumns {
                visibility: Some(None),
                ..*cols
            },
        ),
        ScopeKind::Derived if scope.projects().is_some() => Ok(excluded),
        ScopeKind::Derived => scope_kind_sql(alias, scope, ScopeKind::Evidence, cols),
        ScopeKind::Dreaming if scope.projects().is_some() => Ok(excluded),
        ScopeKind::Dreaming => {
            let reach = match scope.reach() {
                RequestedReach::Shared { agent_id } => RequestedReach::Own {
                    agent_id: agent_id.clone(),
                },
                reach => reach.clone(),
            };
            read_scope_sql(
                alias,
                &scope.with_reach(reach),
                &ScopeColumns {
                    visibility: Some(None),
                    memory: Some(None),
                    session: Some(None),
                    source: Some(None),
                    ..ScopeColumns::default()
                },
            )
        }
    }
}

pub struct ScopeSlot<'a> {
    pub alias: &'a str,
    pub kind: ScopeKind,
    pub cols: ScopeColumns<'a>,
    pub widen: ScopeWidening,
}

pub fn scope_predicates(
    tx: &mut Tx<'_>,
    reader: &ReaderInput,
    slots: &[ScopeSlot<'_>],
) -> Result<Vec<ScopePredicate>> {
    let resolved = resolve_reader_in_tx(tx, reader)?;
    slots
        .iter()
        .map(|slot| {
            let mut scope = resolved.clone();
            if slot.widen.child {
                scope = scope.with_reach(RequestedReach::All);
            }
            if slot.widen.unprojected {
                scope = scope.without_projects();
            }
            scope_kind_sql(slot.alias, &scope, slot.kind, &slot.cols)
        })
        .collect()
}
