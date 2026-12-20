use std::collections::BTreeSet;

use crate::executor::Tx;
use crate::isolation_authorization::{require_agent_in_tx, require_principal_in_tx};
use crate::isolation_contract::{
    CompartmentRef, IsolationPrincipal, LogSubject, MAX_WRITE_DESTINATIONS,
    ScopeResolveWriteRequest, UnresolvedCompartment,
};
use crate::{Connection, Error, Params, Result, Rows, Value};

#[derive(Debug, Default, Clone, Copy)]
pub struct CompartmentWriteScope<'a> {
    pub agent_id: &'a str,
    pub session_key: Option<&'a str>,
    pub source_id: Option<&'a str>,
    pub memory_id: Option<&'a str>,
    pub parent_compartment: Option<i64>,
    pub principal_user_id: Option<Option<&'a str>>,
}

trait Reader {
    fn rows(&mut self, sql: &str, args: &[Value]) -> Result<Rows>;

    fn exists(&mut self, table: &str) -> Result<bool> {
        Ok(!self
            .rows(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
                &[table.into()],
            )?
            .is_empty())
    }

    fn has_column(&mut self, table: &str, column: &str) -> Result<bool> {
        Ok(!self
            .rows(
                "SELECT 1 FROM pragma_table_info(?) WHERE name=?",
                &[table.into(), column.into()],
            )?
            .is_empty())
    }
}

impl Reader for dyn Connection + '_ {
    fn rows(&mut self, sql: &str, args: &[Value]) -> Result<Rows> {
        self.query(sql, Params::Positional(args))
    }
}

impl Reader for Tx<'_> {
    fn rows(&mut self, sql: &str, args: &[Value]) -> Result<Rows> {
        self.query(sql, Params::Positional(args))
    }
}

pub(crate) fn add_labels(labels: &mut BTreeSet<String>, rows: &Rows) {
    labels.extend((0..rows.len()).filter_map(|i| {
        rows.value(i, "classification_id")
            .and_then(Value::as_str)
            .map(str::to_owned)
    }));
}

fn assignments(
    conn: &mut (impl Reader + ?Sized),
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
        &conn.rows(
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
    if conn.exists("org_jobs")? {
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
        add_labels(labels, &conn.rows(&arms.join(" UNION ALL "), &args)?);
    }
    Ok(())
}

fn compartment_labels(
    conn: &mut (impl Reader + ?Sized),
    compartment: i64,
    labels: &mut BTreeSet<String>,
) -> Result<()> {
    add_labels(
        labels,
        &conn.rows(
            "SELECT classification_id FROM compartment_members WHERE compartment_id=?",
            &[compartment.into()],
        )?,
    );
    Ok(())
}

fn labels_for_write(
    conn: &mut (impl Reader + ?Sized),
    input: &CompartmentWriteScope<'_>,
) -> Result<BTreeSet<String>> {
    if input.agent_id.is_empty() {
        return Err(Error::Invalid("agent_required".into()));
    }
    let mut labels = BTreeSet::new();
    if let Some(c) = input.parent_compartment {
        compartment_labels(conn, c, &mut labels)?;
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
        && conn.exists("memories")?
    {
        let source = if conn.has_column("memories", "source_id")? {
            "source_id"
        } else {
            "NULL AS source_id"
        };
        let parent = conn.rows(
            &format!("SELECT compartment_id,{source} FROM memories WHERE id=? AND agent_id=?"),
            &[id.into(), input.agent_id.into()],
        )?;
        if let Some(c) = parent.first("compartment_id").and_then(Value::as_i64) {
            compartment_labels(conn, c, &mut labels)?;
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
            if !conn.exists(table)? {
                continue;
            }
            let parents = conn.rows(
                &format!(
                    "SELECT compartment_id,source_id,session_key FROM {table} WHERE agent_id=? AND {key}=?"
                ),
                &[input.agent_id.into(), id.into()],
            )?;
            for i in 0..parents.len() {
                if let Some(c) = parents.value(i, "compartment_id").and_then(Value::as_i64) {
                    compartment_labels(conn, c, &mut labels)?;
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
        && !labels.is_empty()
        && !conn.rows("SELECT 1 FROM json_each(?) label WHERE NOT EXISTS(SELECT 1 FROM classification_audience a WHERE a.classification_id=label.value AND ((a.principal_kind='user' AND a.principal_id=?) OR (a.principal_kind='group' AND a.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?)))) LIMIT 1", &[serde_json::to_string(&labels).map_err(|e| Error::Invalid(e.to_string()))?.into(), user.into(), user.into()])?.is_empty()
    {
        return Err(Error::ClassifiedDestination);
    }
    Ok(labels)
}

fn sorted(labels: BTreeSet<String>) -> Vec<String> {
    let mut labels: Vec<String> = labels.into_iter().collect();
    labels.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
    labels
}

pub fn classifications_for_write(
    conn: &mut dyn Connection,
    input: &CompartmentWriteScope<'_>,
) -> Result<Vec<String>> {
    labels_for_write(conn, input).map(sorted)
}

pub fn classifications_for_write_in_tx(
    tx: &mut Tx<'_>,
    input: &CompartmentWriteScope<'_>,
) -> Result<Vec<String>> {
    labels_for_write(tx, input).map(sorted)
}

pub fn admit_write_in_tx(
    tx: &mut Tx<'_>,
    principal: &IsolationPrincipal,
    destination: &CompartmentWriteScope<'_>,
    now: &str,
) -> Result<Vec<String>> {
    let authority = require_principal_in_tx(tx, principal, Some(now))?;
    require_agent_in_tx(tx, &authority, destination.agent_id)?;
    labels_for_write(
        tx,
        &CompartmentWriteScope {
            principal_user_id: authority.audience_user(),
            ..*destination
        },
    )
    .map(sorted)
}

pub fn scope_resolve_write(
    tx: &mut Tx<'_>,
    request: &ScopeResolveWriteRequest,
) -> Result<LogSubject> {
    if request.destinations.len() > MAX_WRITE_DESTINATIONS {
        return Err(Error::Invalid(format!(
            "At most {MAX_WRITE_DESTINATIONS} write destinations"
        )));
    }
    let authority = require_principal_in_tx(tx, &request.principal, Some(&request.now))?;
    require_agent_in_tx(tx, &authority, &request.agent_id)?;
    let base = CompartmentWriteScope {
        agent_id: &request.agent_id,
        principal_user_id: authority.audience_user(),
        ..CompartmentWriteScope::default()
    };
    let mut labels = labels_for_write(tx, &base)?;
    for destination in &request.destinations {
        let session_key = destination.session_key.as_deref().filter(|s| !s.is_empty());
        let source_id = destination.source_id.as_deref().filter(|s| !s.is_empty());
        if session_key.is_none() && source_id.is_none() {
            continue;
        }
        labels.extend(labels_for_write(
            tx,
            &CompartmentWriteScope {
                session_key,
                source_id,
                ..base
            },
        )?);
    }
    let compartment_id = if labels.is_empty() {
        None
    } else {
        let key = labels
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join(",");
        Some(
            match tx
                .query(
                    "SELECT id FROM compartments WHERE key=?",
                    Params::Positional(&[key.into()]),
                )?
                .first("id")
                .and_then(Value::as_i64)
            {
                Some(id) => CompartmentRef::Id(id),
                None => CompartmentRef::Unresolved(UnresolvedCompartment::Unresolved),
            },
        )
    };
    Ok(LogSubject {
        agent_id: request.agent_id.clone(),
        compartment_id,
        session_key: request
            .destinations
            .iter()
            .find_map(|d| d.session_key.clone().filter(|s| !s.is_empty())),
    })
}
