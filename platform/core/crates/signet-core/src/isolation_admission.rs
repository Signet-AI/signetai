use std::collections::BTreeSet;

use crate::compartments::{columns, exists, query};
use crate::{Connection, Error, Result, Rows, Value};

#[derive(Debug, Default)]
pub struct CompartmentWriteScope<'a> {
    pub agent_id: &'a str,
    pub session_key: Option<&'a str>,
    pub source_id: Option<&'a str>,
    pub memory_id: Option<&'a str>,
    pub parent_compartment: Option<i64>,
    pub principal_user_id: Option<Option<&'a str>>,
}

pub(crate) fn add_labels(labels: &mut BTreeSet<String>, rows: &Rows) {
    labels.extend((0..rows.len()).filter_map(|i| {
        rows.value(i, "classification_id")
            .and_then(Value::as_str)
            .map(str::to_owned)
    }));
}

fn assignments(
    conn: &mut dyn Connection,
    input: &CompartmentWriteScope<'_>,
    session: Option<&str>,
    source: Option<&str>,
    memory: Option<&str>,
    labels: &mut BTreeSet<String>,
) -> Result<()> {
    let mut sessions = Vec::new();
    if let Some(s) = session {
        sessions.push(s.to_owned());
        sessions.push(format!("session:{s}"));
        if let Some(s) = s.strip_prefix("session:")
            && !sessions.iter().any(|v| v == s)
        {
            sessions.push(s.into());
        }
    }
    let mut sources = Vec::new();
    if let Some(s) = source {
        sources.push(s.to_owned());
        for (i, _) in s.match_indices(':') {
            sources.push(s[..i].into());
        }
    }
    let json = |values: &[String]| -> Result<Value> {
        serde_json::to_string(values)
            .map(Value::Text)
            .map_err(|e| Error::Invalid(e.to_string()))
    };
    add_labels(
        labels,
        &query(
            conn,
            "SELECT classification_id FROM classification_assignments WHERE target_kind='agent' AND agent_id=? UNION ALL SELECT classification_id FROM classification_assignments WHERE target_kind='session' AND target_id IN (SELECT value FROM json_each(?)) AND agent_id=? UNION ALL SELECT classification_id FROM classification_assignments WHERE target_kind='source' AND target_id IN (SELECT value FROM json_each(?)) AND agent_id=? UNION ALL SELECT classification_id FROM classification_assignments WHERE target_kind='memory' AND target_id=? AND agent_id=?",
            &[
                input.agent_id.into(),
                json(&sessions)?,
                input.agent_id.into(),
                json(&sources)?,
                input.agent_id.into(),
                memory.into(),
                input.agent_id.into(),
            ],
        )?,
    );
    if exists(conn, "org_jobs")? {
        let mut arms = Vec::new();
        let mut args = Vec::new();
        for (kind, ids) in [
            ("agent", vec![input.agent_id.to_owned()]),
            ("session", sessions),
            ("source", sources),
            ("memory", memory.into_iter().map(str::to_owned).collect()),
        ] {
            if ids.is_empty() {
                continue;
            }
            arms.push(format!("SELECT json_extract(params_json,'$.id') AS classification_id FROM org_jobs WHERE json_valid(params_json) AND kind='classify' AND status IN ('pending','running') AND json_extract(params_json,'$.target.agentId')=? AND json_extract(params_json,'$.target.kind')=? {}", if kind == "agent" { "" } else { " AND json_extract(params_json,'$.target.id') IN (SELECT value FROM json_each(?))" }));
            args.extend([input.agent_id.into(), kind.into()]);
            if kind != "agent" {
                args.push(json(&ids)?);
            }
        }
        add_labels(labels, &query(conn, &arms.join(" UNION ALL "), &args)?);
    }
    Ok(())
}

pub fn classifications_for_write(
    conn: &mut dyn Connection,
    input: &CompartmentWriteScope<'_>,
) -> Result<Vec<String>> {
    if input.agent_id.is_empty() {
        return Err(Error::Invalid("agent_required".into()));
    }
    let mut labels = BTreeSet::new();
    if let Some(c) = input.parent_compartment {
        add_labels(
            &mut labels,
            &query(
                conn,
                "SELECT classification_id FROM compartment_members WHERE compartment_id=?",
                &[c.into()],
            )?,
        );
    }
    assignments(
        conn,
        input,
        input.session_key,
        input.source_id,
        input.memory_id,
        &mut labels,
    )?;
    if let Some(id) = input.memory_id.filter(|s| !s.is_empty())
        && exists(conn, "memories")?
    {
        let source = if columns(conn, "memories")?.contains("source_id") {
            "source_id"
        } else {
            "NULL AS source_id"
        };
        let parent = query(
            conn,
            &format!("SELECT compartment_id,{source} FROM memories WHERE id=? AND agent_id=?"),
            &[id.into(), input.agent_id.into()],
        )?;
        if let Some(c) = parent.first("compartment_id").and_then(Value::as_i64) {
            add_labels(
                &mut labels,
                &query(
                    conn,
                    "SELECT classification_id FROM compartment_members WHERE compartment_id=?",
                    &[c.into()],
                )?,
            );
        }
        if !parent.is_empty() {
            let source = parent.first("source_id").and_then(Value::as_str);
            assignments(conn, input, source, source, Some(id), &mut labels)?;
        }
    }
    if let Some(id) = input.source_id.filter(|s| !s.is_empty()) {
        for (table, key) in [
            ("memory_artifacts", "source_path"),
            ("session_transcripts", "session_key"),
        ] {
            if !exists(conn, table)? {
                continue;
            }
            let parents = query(
                conn,
                &format!(
                    "SELECT compartment_id,source_id,session_key FROM {table} WHERE agent_id=? AND {key}=?"
                ),
                &[input.agent_id.into(), id.into()],
            )?;
            for i in 0..parents.len() {
                if let Some(c) = parents.value(i, "compartment_id").and_then(Value::as_i64) {
                    add_labels(
                        &mut labels,
                        &query(
                            conn,
                            "SELECT classification_id FROM compartment_members WHERE compartment_id=?",
                            &[c.into()],
                        )?,
                    );
                }
                assignments(
                    conn,
                    input,
                    parents.value(i, "session_key").and_then(Value::as_str),
                    parents.value(i, "source_id").and_then(Value::as_str),
                    None,
                    &mut labels,
                )?;
            }
        }
    }
    if let Some(user) = input.principal_user_id
        && !labels.is_empty() && !query(conn, "SELECT 1 FROM json_each(?) label WHERE NOT EXISTS(SELECT 1 FROM classification_audience a WHERE a.classification_id=label.value AND ((a.principal_kind='user' AND a.principal_id=?) OR (a.principal_kind='group' AND a.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?)))) LIMIT 1", &[serde_json::to_string(&labels).map_err(|e| Error::Invalid(e.to_string()))?.into(), user.into(), user.into()])?.is_empty() { return Err(Error::ClassifiedDestination); }
    let mut labels: Vec<String> = labels.into_iter().collect();
    labels.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
    Ok(labels)
}
