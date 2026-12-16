use crate::{Error, Result};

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

fn matching_classification_jobs_sql(
    alias: &str,
    cols: &ClassificationColumns<'_>,
    preparing: Option<&str>,
    cache_failed: bool,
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
    let target = job_text(&c, "target.id");
    let raw_target = job_value(&c, "target.id");
    let own = |name: Option<&str>| -> Result<String> {
        match name {
            Some(s) => col(s),
            None => Ok("NULL".into()),
        }
    };
    let memory = own(cols
        .memory
        .unwrap_or(if cols.checkpoint { None } else { Some("id") }))?;
    let session = own(cols.session.unwrap_or(Some(if cols.checkpoint {
        "session_key"
    } else {
        "source_id"
    })))?;
    let source = own(cols.source.unwrap_or(if cols.checkpoint {
        None
    } else {
        Some("source_id")
    }))?;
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
        format!("{j}.kind='classify' AND {j}.status IN ('pending','running','failed')")
    } else {
        active_classification_sql(j)
    };
    let active = preparing.map_or_else(
        || applicable.clone(),
        |p| format!("({applicable} OR ({j}.id={p} AND {j}.kind='classify-preparing'))"),
    );
    let kinds = if preparing.is_some() {
        "('classify','classify-preparing')"
    } else {
        "('classify')"
    };
    let targets = [
        ("agent", String::new(), agent.as_str()),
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
    ];
    let candidates = targets.into_iter().filter(|(_, _, column)| *column != "NULL").map(|(target_kind, matching, _)| format!("SELECT {c}.id FROM org_jobs {c} WHERE {c}.kind IN {kinds} AND {kind}='{target_kind}' AND {matches_agent}{matching}")).collect::<Vec<_>>().join(" UNION ALL ");
    let matching = format!(
        "SELECT {j}.id job_id,{} classification_id FROM (SELECT id FROM ({candidates}) LIMIT -1) {c}_id CROSS JOIN org_jobs {j} ON {j}.id={c}_id.id WHERE {active} ORDER BY job_id",
        job_value(j, "id")
    );
    Ok(matching)
}

fn active_classification_sql(j: &str) -> String {
    format!(
        "{j}.kind='classify' AND {j}.status IN ('pending','running','failed') AND ({j}.status!='failed' OR EXISTS(SELECT 1 FROM classification_assignments a WHERE a.agent_id={} AND a.target_kind={} AND a.target_id={} AND a.classification_id={}))",
        job_value(j, "target.agentId"),
        job_value(j, "target.kind"),
        job_value(j, "target.id"),
        job_value(j, "id")
    )
}

fn classification_kinds(preparing: Option<&str>) -> &'static str {
    if preparing.is_some_and(|s| !s.is_empty()) {
        "('classify','classify-preparing')"
    } else {
        "('classify')"
    }
}

pub fn in_flight_classification_jobs_sql(
    alias: &str,
    cols: &ClassificationColumns<'_>,
    preparing: Option<&str>,
) -> Result<String> {
    let matching = matching_classification_jobs_sql(alias, cols, preparing, true)?;
    let kinds = classification_kinds(preparing);
    Ok(format!(
        "(CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN {kinds}) THEN (SELECT json_group_array(job_id) FROM ({matching})) ELSE '[]' END)"
    ))
}

pub fn in_flight_classification_labels_sql(
    alias: &str,
    cols: &ClassificationColumns<'_>,
    preparing: Option<&str>,
) -> Result<String> {
    let matching = matching_classification_jobs_sql(alias, cols, preparing, false)?;
    let kinds = classification_kinds(preparing);
    Ok(format!(
        "(CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN {kinds}) THEN (SELECT json_group_array(classification_id) FROM (SELECT DISTINCT classification_id FROM ({matching}) ORDER BY classification_id)) ELSE '[]' END)"
    ))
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
        active_classification_sql(j),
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
