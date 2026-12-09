use std::collections::BTreeSet;

use crate::{Connection, Error, Params, Result, Rows, Value};

pub const FTS_BASES: [&str; 5] = [
    "memories_fts",
    "memory_hints_fts",
    "session_transcripts_fts",
    "memory_artifacts_fts",
    "entities_fts",
];

pub(crate) fn source(base: &str) -> Result<(&'static str, &'static [&'static str])> {
    match base {
        "memories_fts" => Ok(("memories", &["content"])),
        "memory_hints_fts" => Ok(("memory_hints", &["hint"])),
        "session_transcripts_fts" => Ok(("session_transcripts", &["content"])),
        "memory_artifacts_fts" => Ok(("memory_artifacts", &["content", "source_path"])),
        "entities_fts" => Ok(("entities", &["name", "canonical_name"])),
        _ => Err(Error::Invalid("Invalid FTS base".into())),
    }
}

pub(crate) fn query(conn: &mut dyn Connection, sql: &str, args: &[Value]) -> Result<Rows> {
    conn.query(sql, Params::Positional(args))
}

pub(crate) fn run(conn: &mut dyn Connection, sql: &str, args: &[Value]) -> Result<()> {
    conn.execute(sql, Params::Positional(args))?;
    Ok(())
}

pub(crate) fn exists(conn: &mut dyn Connection, name: &str) -> Result<bool> {
    Ok(!query(
        conn,
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
        &[name.into()],
    )?
    .is_empty())
}

pub(crate) fn columns(conn: &mut dyn Connection, name: &str) -> Result<BTreeSet<String>> {
    if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') || name.is_empty() {
        return Err(Error::Invalid("invalid_table".into()));
    }
    let rows = query(conn, &format!("PRAGMA table_info({name})"), &[])?;
    Ok((0..rows.len())
        .filter_map(|i| {
            rows.value(i, "name")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .collect())
}

pub(crate) fn definition(conn: &mut dyn Connection, name: &str) -> Result<Option<String>> {
    Ok(query(
        conn,
        "SELECT sql FROM sqlite_master WHERE name=? AND type='table'",
        &[name.into()],
    )?
    .first("sql")
    .and_then(Value::as_str)
    .map(str::to_owned))
}

pub(crate) fn replace(pattern: &str, text: &str, replacement: &str) -> Result<String> {
    let regex = regex::Regex::new(pattern).map_err(|e| Error::Invalid(e.to_string()))?;
    Ok(regex
        .replace(text, regex::NoExpand(replacement))
        .into_owned())
}

pub(crate) fn rename_virtual(sql: &str, prefix: &str, name: &str) -> Result<String> {
    replace(
        r#"(?i)CREATE VIRTUAL TABLE\s+(?:IF NOT EXISTS\s+)?["`\[]?\w+["`\]]?"#,
        sql,
        &format!("CREATE VIRTUAL TABLE {prefix}{name}"),
    )
}

fn compartment(c: i64) -> Result<i64> {
    if !(1..=9_007_199_254_740_991).contains(&c) {
        return Err(Error::Invalid("Invalid compartment".into()));
    }
    Ok(c)
}

pub fn install_compartment_fts(
    conn: &mut dyn Connection,
    base: &str,
    c: Option<i64>,
) -> Result<()> {
    let Some(schema) = definition(conn, base)? else {
        return Ok(());
    };
    let (table, cols) = source(base)?;
    let name = match c {
        Some(c) => format!("{base}__c{}", compartment(c)?),
        None => base.into(),
    };
    if c.is_some() {
        conn.execute_batch(&rename_virtual(&schema, "IF NOT EXISTS ", &name)?)?;
    }
    let condition = |row: &str| {
        format!(
            "{row}.compartment_id IS {}",
            c.map_or_else(|| "NULL".into(), |c| c.to_string())
        )
    };
    let names = cols.join(", ");
    let values = |row: &str| {
        cols.iter()
            .map(|col| format!("{row}.{col}"))
            .collect::<Vec<_>>()
            .join(", ")
    };
    for suffix in ["ai", "ad", "au"] {
        conn.execute_batch(&format!("DROP TRIGGER IF EXISTS {name}_{suffix}"))?;
    }
    conn.execute_batch(&format!(
        "
 CREATE TRIGGER {name}_ai AFTER INSERT ON {table} WHEN {} BEGIN
 INSERT INTO {name}(rowid, {names}) VALUES(new.rowid, {}); END;
 CREATE TRIGGER {name}_ad AFTER DELETE ON {table} WHEN {} BEGIN
 INSERT INTO {name}({name}, rowid, {names}) VALUES('delete', old.rowid, {}); END;
 CREATE TRIGGER {name}_au AFTER UPDATE OF {names},compartment_id ON {table} BEGIN
 INSERT INTO {name}({name}, rowid, {names}) SELECT 'delete', old.rowid, {} WHERE {};
 INSERT INTO {name}(rowid, {names}) SELECT new.rowid, {} WHERE {}; END;
 ",
        condition("new"),
        values("new"),
        condition("old"),
        values("old"),
        values("old"),
        condition("old"),
        values("new"),
        condition("new")
    ))
}

pub fn rebuild_base_compartment_fts(conn: &mut dyn Connection) -> Result<()> {
    for base in FTS_BASES {
        let (table, cols) = source(base)?;
        if !exists(conn, base)? {
            continue;
        }
        let triggers = query(
            conn,
            "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name=?",
            &[table.into()],
        )?;
        let pattern = regex::Regex::new(&format!(r"INSERT INTO {base}\s*\("))
            .map_err(|e| Error::Invalid(e.to_string()))?;
        for i in 0..triggers.len() {
            if let (Some(name), Some(sql)) = (
                triggers.value(i, "name").and_then(Value::as_str),
                triggers.value(i, "sql").and_then(Value::as_str),
            ) && pattern.is_match(sql)
            {
                if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                    return Err(Error::Invalid("Invalid trigger name".into()));
                }
                conn.execute_batch(&format!("DROP TRIGGER {name}"))?;
            }
        }
        install_compartment_fts(conn, base, None)?;
        let names = cols.join(",");
        conn.execute_batch(&format!("INSERT INTO {base}({base}) VALUES('delete-all'); INSERT INTO {base}(rowid,{names}) SELECT rowid,{names} FROM {table} WHERE compartment_id IS NULL"))?;
    }
    if exists(conn, "memories_fts_state")? {
        conn.execute_batch("UPDATE memories_fts_state SET memory_count=(SELECT COUNT(*) FROM memories WHERE compartment_id IS NULL), indexed_count=(SELECT COUNT(*) FROM memories_fts_docsize)")?;
    }
    Ok(())
}

pub fn rebuild_compartment_fts_shards(conn: &mut dyn Connection) -> Result<()> {
    for base in FTS_BASES {
        let (table, cols) = source(base)?;
        if !exists(conn, base)? || !columns(conn, table)?.contains("compartment_id") {
            continue;
        }
        let rows = query(
            conn,
            &format!(
                "SELECT DISTINCT compartment_id id FROM {table} WHERE compartment_id IS NOT NULL"
            ),
            &[],
        )?;
        let mut ids: Vec<i64> = (0..rows.len())
            .filter_map(|i| rows.value(i, "id").and_then(Value::as_i64))
            .collect();
        let names = query(
            conn,
            "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB ?",
            &[format!("{base}__c[0-9]*").into()],
        )?;
        for i in 0..names.len() {
            if let Some(c) = names
                .value(i, "name")
                .and_then(Value::as_str)
                .and_then(|n| n.strip_prefix(&format!("{base}__c")))
                .filter(|s| !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|s| s.parse::<i64>().ok())
                && !ids.contains(&c)
            {
                ids.push(c);
            }
        }
        for c in ids {
            install_compartment_fts(conn, base, Some(c))?;
            let shard = format!("{base}__c{c}");
            let names = cols.join(",");
            conn.execute_batch(&format!("INSERT INTO {shard}({shard}) VALUES('delete-all');INSERT INTO {shard}(rowid,{names}) SELECT rowid,{names} FROM {table} WHERE compartment_id={}", compartment(c)?))?;
        }
    }
    Ok(())
}

pub fn ensure_compartment_shards(conn: &mut dyn Connection, c: i64, dims: i64) -> Result<()> {
    compartment(c)?;
    for base in FTS_BASES {
        install_compartment_fts(conn, base, Some(c))?;
    }
    if dims == 0 {
        let vec =
            regex::Regex::new(r"(?i)USING\s+vec0").map_err(|e| Error::Invalid(e.to_string()))?;
        let text =
            regex::Regex::new(r"(?i)id\s+TEXT").map_err(|e| Error::Invalid(e.to_string()))?;
        for base in ["vec_embeddings", "vec_embeddings_staging"] {
            if let Some(sql) = definition(conn, base)?
                && vec.is_match(&sql)
                && text.is_match(&sql)
            {
                conn.execute_batch(&rename_virtual(
                    &sql,
                    "IF NOT EXISTS ",
                    &format!("{base}__c{c}"),
                )?)?;
            }
        }
        return Ok(());
    }
    if !(1..=65536).contains(&dims) {
        return Err(Error::Invalid("Invalid vector dimensions".into()));
    }
    conn.execute_batch(&format!("CREATE VIRTUAL TABLE IF NOT EXISTS vec_embeddings__c{c} USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[{dims}] distance_metric=cosine)"))
}

pub fn compartment_for(
    conn: &mut dyn Connection,
    ids: &[String],
    now: &str,
) -> Result<Option<i64>> {
    let ids: BTreeSet<&str> = ids.iter().map(String::as_str).collect();
    if ids.is_empty() {
        return Ok(None);
    }
    if ids.iter().any(|id| {
        !id.strip_prefix("cls_").is_some_and(|s| {
            !s.is_empty()
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        })
    }) {
        return Err(Error::Invalid("Invalid classification id".into()));
    }
    let key = ids.iter().copied().collect::<Vec<_>>().join(",");
    if let Some(id) = query(
        conn,
        "SELECT id FROM compartments WHERE key=?",
        &[key.clone().into()],
    )?
    .first("id")
    .and_then(Value::as_i64)
    {
        return Ok(Some(id));
    }
    run(
        conn,
        "INSERT OR IGNORE INTO compartments(key,created_at) VALUES (?,?)",
        &[key.clone().into(), now.into()],
    )?;
    let id = query(
        conn,
        "SELECT id FROM compartments WHERE key=?",
        &[key.into()],
    )?
    .first("id")
    .and_then(Value::as_i64)
    .ok_or_else(|| Error::Invalid("Compartment not created".into()))?;
    for label in ids {
        run(
            conn,
            "INSERT OR IGNORE INTO compartment_members(compartment_id,classification_id) VALUES (?,?)",
            &[id.into(), label.into()],
        )?;
    }
    ensure_compartment_shards(conn, id, 0)?;
    Ok(Some(id))
}

#[derive(Debug, Default)]
pub struct CompartmentWriteScope<'a> {
    pub agent_id: &'a str,
    pub session_key: Option<&'a str>,
    pub source_id: Option<&'a str>,
    pub memory_id: Option<&'a str>,
    pub parent_compartment: Option<i64>,
    pub principal_user_id: Option<&'a str>,
}

fn add_labels(labels: &mut BTreeSet<String>, rows: &Rows) {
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
    let json = |values: &[String]| Value::Text(serde_json::to_string(values).unwrap_or_default());
    add_labels(
        labels,
        &query(
            conn,
            "SELECT classification_id FROM classification_assignments WHERE target_kind='agent' AND agent_id=? UNION ALL SELECT classification_id FROM classification_assignments WHERE target_kind='session' AND target_id IN (SELECT value FROM json_each(?)) AND agent_id=? UNION ALL SELECT classification_id FROM classification_assignments WHERE target_kind='source' AND target_id IN (SELECT value FROM json_each(?)) AND agent_id=? UNION ALL SELECT classification_id FROM classification_assignments WHERE target_kind='memory' AND target_id=? AND agent_id=?",
            &[
                input.agent_id.into(),
                json(&sessions),
                input.agent_id.into(),
                json(&sources),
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
                args.push(json(&ids));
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
        && !labels.is_empty() && !query(conn, "SELECT 1 FROM json_each(?) label WHERE NOT EXISTS(SELECT 1 FROM classification_audience a WHERE a.classification_id=label.value AND ((a.principal_kind='user' AND a.principal_id=?) OR (a.principal_kind='group' AND a.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?)))) LIMIT 1", &[serde_json::to_string(&labels).map_err(|e| Error::Invalid(e.to_string()))?.into(), user.into(), user.into()])?.is_empty() { return Err(Error::Invalid("classified_destination".into())); }
    Ok(labels.into_iter().collect())
}

pub fn compartment_for_write(
    conn: &mut dyn Connection,
    input: &CompartmentWriteScope<'_>,
    now: &str,
) -> Result<Option<i64>> {
    let labels = classifications_for_write(conn, input)?;
    compartment_for(conn, &labels, now)
}
fn fts_source_ready(conn: &mut dyn Connection, base: &str) -> Result<bool> {
    let (table, cols) = source(base)?;
    let fields = columns(conn, table)?;
    if !cols
        .iter()
        .chain(["agent_id", "compartment_id"].iter())
        .all(|c| fields.contains(*c))
    {
        return Ok(false);
    }
    if base == "memory_hints_fts" {
        return Ok(fields.contains("memory_id")
            && ["id", "agent_id", "compartment_id"]
                .iter()
                .all(|c| columns(conn, "memories").is_ok_and(|fields| fields.contains(*c))));
    }
    Ok(true)
}

fn fts_admission_rows_sql(
    conn: &mut dyn Connection,
    base: &str,
    condition: &str,
) -> Result<String> {
    use crate::read_scope::{ClassificationColumns, in_flight_classification_jobs_sql};
    let (table, cols) = source(base)?;
    let fields = columns(conn, table)?;
    let hints = base == "memory_hints_fts";
    let parent = if hints { "m" } else { "r" };
    let parent_fields = if hints {
        columns(conn, "memories")?
    } else {
        fields.clone()
    };
    let own = in_flight_classification_jobs_sql(
        "r",
        &ClassificationColumns {
            memory: Some(if base == "memories_fts" {
                Some("id")
            } else if hints {
                Some("memory_id")
            } else {
                None
            }),
            session: Some(if fields.contains("session_key") {
                Some("session_key")
            } else if base == "memories_fts" {
                Some("source_id")
            } else {
                None
            }),
            source: Some(if fields.contains("source_id") {
                Some("source_id")
            } else {
                None
            }),
            ..Default::default()
        },
        None,
    )?;
    let jobs = if !columns(conn, "org_jobs")?.contains("params_json")
        || !columns(conn, "classification_assignments")?.contains("agent_id")
    {
        "'[]'".into()
    } else if hints {
        format!(
            "(SELECT json_group_array(value) FROM (SELECT value FROM json_each({own}) UNION SELECT value FROM json_each({}) ORDER BY value))",
            in_flight_classification_jobs_sql("m", &ClassificationColumns::default(), None)?
        )
    } else {
        own
    };
    let visibility = if parent_fields.contains("visibility") {
        format!(
            "CASE WHEN {parent}.visibility='global' THEN 'global' WHEN {parent}.visibility='archived' THEN 'archived' ELSE 'private' END"
        )
    } else {
        "'global'".into()
    };
    let project = if parent_fields.contains("project") {
        format!("{parent}.project")
    } else {
        "NULL".into()
    };
    let names = cols
        .iter()
        .map(|c| format!("r.{c}"))
        .collect::<Vec<_>>()
        .join(",");
    let join = if hints {
        " JOIN memories m ON m.id=r.memory_id AND m.agent_id=r.agent_id"
    } else {
        ""
    };
    Ok(format!(
        "SELECT r.rowid,{names},r.agent_id,{visibility} visibility,{project} project,{parent}.compartment_id,r.compartment_id embedding_compartment_id,{jobs} in_flight_jobs,0 recall_kind FROM {table} r{join} WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND ({condition})"
    ))
}

fn admission_fingerprint(alias: &str) -> String {
    format!(
        "json_array({alias}.agent_id,{alias}.visibility,{alias}.project,{alias}.compartment_id,{alias}.embedding_compartment_id,json({alias}.in_flight_jobs),{alias}.recall_kind)"
    )
}

fn fts_pending_rows_sql(conn: &mut dyn Connection, base: &str, condition: &str) -> Result<String> {
    let fields = "fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs";
    let selected = fields
        .split(',')
        .map(|c| format!("k.{c}"))
        .collect::<Vec<_>>()
        .join(",");
    Ok(format!(
        "INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,{fields}) SELECT '{base}',r.rowid,{},r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM ({}) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,{fields}) SELECT m.base,m.rowid,{selected} FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='{base}' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='{base}' AND ({condition})) ON CONFLICT(base,rowid,fingerprint) DO NOTHING;",
        admission_fingerprint("r"),
        fts_admission_rows_sql(conn, base, condition)?
    ))
}

pub fn initialize_fts_partition_repairs(conn: &mut dyn Connection) -> Result<()> {
    if !exists(conn, "fts_shard_pending")? || !exists(conn, "fts_shard_repairs")? {
        return Ok(());
    }
    for base in FTS_BASES {
        let (table, _) = source(base)?;
        let root = query(
            conn,
            "SELECT rootpage FROM sqlite_master WHERE name=? AND type='table'",
            &[table.into()],
        )?
        .first("rootpage")
        .and_then(Value::as_i64);
        let state = query(
            conn,
            "SELECT active_generation,source_root FROM fts_shard_repairs WHERE base=?",
            &[base.into()],
        )?;
        if state.is_empty()
            || root.is_none()
            || !exists(conn, base)?
            || !fts_source_ready(conn, base)?
        {
            continue;
        }
        if state.first("active_generation") != Some(&Value::Integer(0))
            && state.first("source_root").and_then(Value::as_i64) == root
        {
            continue;
        }
        conn.execute_batch(&format!("INSERT OR IGNORE INTO fts_shard_dirty SELECT '{base}',rowid FROM {table};INSERT OR IGNORE INTO fts_shard_dirty SELECT base,rowid FROM fts_shard_members WHERE base='{base}';"))?;
        let sql = fts_pending_rows_sql(conn, base, "1")?;
        conn.execute_batch(&sql)?;
        run(
            conn,
            "UPDATE fts_shard_keys SET retired_generation=0 WHERE base=?",
            &[base.into()],
        )?;
        run(
            conn,
            "UPDATE fts_shard_repairs SET source_root=?,phase='ready',last_generation=last_generation+1,active_generation=last_generation+1,building_generation=NULL,job_id=NULL,cursor=0,partition_cursor=0 WHERE base=?",
            &[root.into(), base.into()],
        )?;
    }
    Ok(())
}

pub fn install_fts_admission_triggers(conn: &mut dyn Connection) -> Result<()> {
    if !exists(conn, "fts_shard_repairs")?
        || !exists(conn, "fts_shard_pending")?
        || !exists(conn, "fts_shard_dirty")?
    {
        return Ok(());
    }
    let mut expected = Vec::new();
    let dirty = |rows: String| {
        format!(
            "INSERT INTO fts_shard_dirty(base,rowid) {rows} ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;"
        )
    };
    for base in FTS_BASES {
        let (table, cols) = source(base)?;
        if !exists(conn, table)? || !exists(conn, base)? || !fts_source_ready(conn, base)? {
            continue;
        }
        let fields = columns(conn, table)?;
        let mut updates = Vec::new();
        for col in cols.iter().copied().chain([
            "id",
            "agent_id",
            "visibility",
            "project",
            "compartment_id",
            "memory_id",
            "source_id",
            "session_key",
        ]) {
            if fields.contains(col) && !updates.contains(&col) {
                updates.push(col);
            }
        }
        for (suffix, event, rows) in [
            ("ai", "INSERT".into(), vec!["new"]),
            (
                "au",
                format!("UPDATE OF rowid,{}", updates.join(",")),
                vec!["old", "new"],
            ),
            ("ad", "DELETE".into(), vec!["old"]),
        ] {
            let name = format!("fts_admission_{base}_{suffix}");
            let changed = rows
                .iter()
                .map(|r| format!("{r}.rowid"))
                .collect::<Vec<_>>()
                .join(",");
            let writes = rows
                .iter()
                .map(|r| dirty(format!("VALUES('{base}',{r}.rowid)")))
                .collect::<String>();
            let pending = fts_pending_rows_sql(conn, base, &format!("r.rowid IN ({changed})"))?;
            expected.push((
                name.clone(),
                format!(
                    "CREATE TRIGGER {name} AFTER {event} ON {table} BEGIN {writes}{pending} END"
                ),
            ));
        }
        if base != "memory_hints_fts" {
            continue;
        }
        for (suffix, event, parent) in [
            (
                "parent_ai",
                "INSERT",
                "memory_id=new.id AND agent_id=new.agent_id",
            ),
            (
                "parent_au",
                "UPDATE OF id,agent_id,visibility,project,compartment_id,source_id",
                "(memory_id=new.id AND agent_id=new.agent_id) OR (memory_id=old.id AND agent_id=old.agent_id)",
            ),
            (
                "parent_ad",
                "DELETE",
                "memory_id=old.id AND agent_id=old.agent_id",
            ),
        ] {
            let name = format!("fts_admission_{base}_{suffix}");
            let children = format!("SELECT rowid FROM memory_hints WHERE {parent}");
            let writes = dirty(format!(
                "SELECT '{base}',rowid FROM memory_hints WHERE {parent}"
            ));
            let pending = fts_pending_rows_sql(conn, base, &format!("r.rowid IN ({children})"))?;
            expected.push((
                name.clone(),
                format!(
                    "CREATE TRIGGER {name} AFTER {event} ON memories BEGIN {writes}{pending} END"
                ),
            ));
        }
    }
    let installed = query(
        conn,
        "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'fts\\_admission\\_%' ESCAPE '\\'",
        &[],
    )?;
    for i in 0..installed.len() {
        if let Some(name) = installed.value(i, "name").and_then(Value::as_str)
            && !expected.iter().any(|(n, _)| n == name)
        {
            if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                return Err(Error::Invalid("Invalid trigger name".into()));
            }
            conn.execute_batch(&format!("DROP TRIGGER {name}"))?;
        }
    }
    for (name, sql) in expected {
        if (0..installed.len()).any(|i| {
            installed.value(i, "name").and_then(Value::as_str) == Some(&name)
                && installed.value(i, "sql").and_then(Value::as_str) == Some(&sql)
        }) {
            continue;
        }
        conn.execute_batch(&format!("DROP TRIGGER IF EXISTS {name}"))?;
        conn.execute_batch(&sql)?;
    }
    Ok(())
}
pub fn inherit_embedding_compartment(
    conn: &mut dyn Connection,
    store: &str,
    id: &str,
    now: &str,
    principal_user_id: Option<&str>,
) -> Result<()> {
    if !["embeddings", "embeddings_staging"].contains(&store) {
        return Err(Error::Invalid("Invalid embedding store".into()));
    }
    let fields = columns(conn, store)?;
    if !fields.contains("source_id") || !fields.contains("compartment_id") {
        return Ok(());
    }
    let row = query(
        conn,
        &format!("SELECT agent_id,source_type,source_id,compartment_id FROM {store} WHERE id=?"),
        &[id.into()],
    )?;
    if row.is_empty() {
        return Ok(());
    }
    let mut agent = row
        .first("agent_id")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut parent = None;
    let sources: &[(&str, &str)] = match row.first("source_type").and_then(Value::as_str) {
        Some("memory") => &[("memories", "id")],
        Some("skill") => &[("entities", "id")],
        _ => &[
            ("memory_artifacts", "source_path"),
            ("session_transcripts", "session_key"),
        ],
    };
    for (table, key) in sources {
        if !exists(conn, table)? {
            continue;
        }
        let mut args = vec![row.first("source_id").cloned().unwrap_or(Value::Null)];
        let condition = if let Some(agent) = &agent {
            args.push(agent.clone().into());
            " AND agent_id=?"
        } else {
            ""
        };
        let source = query(
            conn,
            &format!("SELECT agent_id,compartment_id FROM {table} WHERE {key}=?{condition}"),
            &args,
        )?;
        if let Some(a) = source.first("agent_id").and_then(Value::as_str) {
            agent = Some(a.into());
        }
        if let Some(c) = source.first("compartment_id").and_then(Value::as_i64) {
            let members = query(
                conn,
                "SELECT classification_id FROM compartment_members WHERE compartment_id IN (?,?)",
                &[parent.into(), c.into()],
            )?;
            let mut labels = BTreeSet::new();
            add_labels(&mut labels, &members);
            parent = compartment_for(conn, &labels.into_iter().collect::<Vec<_>>(), now)?;
        }
    }
    let Some(agent) = agent else {
        return Ok(());
    };
    let source = row.first("source_id").and_then(Value::as_str);
    let c = compartment_for_write(
        conn,
        &CompartmentWriteScope {
            agent_id: &agent,
            source_id: source,
            memory_id: if row.first("source_type").and_then(Value::as_str) == Some("memory") {
                source
            } else {
                None
            },
            parent_compartment: parent,
            principal_user_id,
            ..Default::default()
        },
        now,
    )?;
    if row.first("compartment_id") != Some(&c.into())
        || row.first("agent_id").and_then(Value::as_str) != Some(&agent)
    {
        run(
            conn,
            &format!("UPDATE {store} SET compartment_id=?,agent_id=? WHERE id=?"),
            &[c.into(), agent.into(), id.into()],
        )?;
    }
    Ok(())
}

pub struct EmbeddingProjection<'a> {
    pub store: &'a str,
    pub id: &'a str,
    pub projection: Option<&'a str>,
    pub vector: Option<&'a [u8]>,
    pub skip_stale_dimensions: bool,
    pub now: &'a str,
    pub principal_user_id: Option<&'a str>,
}

pub fn sync_embedding_compartment(
    conn: &mut dyn Connection,
    input: &EmbeddingProjection<'_>,
) -> Result<u64> {
    let store = input.store;
    let id = input.id;
    inherit_embedding_compartment(conn, store, id, input.now, input.principal_user_id)?;
    let fields = columns(conn, store)?;
    let row = query(
        conn,
        &format!(
            "SELECT id,vector,dimensions,{}{} FROM {store} WHERE id=?",
            if fields.contains("compartment_id") {
                "compartment_id"
            } else {
                "NULL AS compartment_id"
            },
            if fields.contains("projection_compartment_id") {
                ",projection_compartment_id"
            } else {
                ""
            }
        ),
        &[id.into()],
    )?;
    let mut base = input.projection.unwrap_or(if store == "embeddings" {
        "vec_embeddings"
    } else {
        "vec_embeddings_staging"
    });
    if !["vec_embeddings", "vec_embeddings_staging"].contains(&base) {
        return Err(Error::Invalid("Invalid vector base".into()));
    }
    if input.projection.is_none() && exists(conn, "embedding_index_state")? {
        let profile = if store == "embeddings" {
            "active_profile_json"
        } else {
            "staging_profile_json"
        };
        let fallback = if store == "embeddings_staging" {
            "CASE WHEN json_valid(active_profile_json) AND json_extract(active_profile_json,'$.projectionSlot')='staging' THEN 'active' ELSE 'staging' END"
        } else {
            "'active'"
        };
        let state = query(
            conn,
            &format!(
                "SELECT COALESCE(CASE WHEN json_valid({profile}) THEN json_extract({profile},'$.projectionSlot') END,{fallback}) slot,CASE WHEN json_valid({profile}) THEN json_extract({profile},'$.dimensions') END dimensions FROM embedding_index_state WHERE id=1"
            ),
            &[],
        )?;
        if store == "embeddings_staging"
            && state.first("dimensions").and_then(Value::as_i64).is_some()
            && !row.is_empty()
            && state.first("dimensions") != row.first("dimensions")
        {
            return Ok(0);
        }
        match state.first("slot").and_then(Value::as_str) {
            Some("staging") => base = "vec_embeddings_staging",
            Some("active") => base = "vec_embeddings",
            _ => {}
        }
    }
    let Some(def) = definition(conn, base)? else {
        return Ok(0);
    };
    if row.is_empty() {
        return Ok(0);
    }
    let c = row
        .first("compartment_id")
        .and_then(Value::as_i64)
        .map(compartment)
        .transpose()?;
    let previous = row
        .first(if fields.contains("projection_compartment_id") {
            "projection_compartment_id"
        } else {
            "compartment_id"
        })
        .and_then(Value::as_i64)
        .map(compartment)
        .transpose()?;
    let old = previous.map_or_else(|| base.to_owned(), |c| format!("{base}__c{c}"));
    if exists(conn, &old)? {
        run(conn, &format!("DELETE FROM {old} WHERE id=?"), &[id.into()])?;
    }
    let payload = input
        .vector
        .map(|v| Value::Blob(v.to_vec()))
        .or_else(|| row.first("vector").cloned())
        .unwrap_or(Value::Null);
    if payload == Value::Null {
        return Ok(0);
    }
    let dims = regex::Regex::new(r"(?i)embedding\s+FLOAT\[(\d+)\]")
        .map_err(|e| Error::Invalid(e.to_string()))?;
    if input.skip_stale_dimensions
        && let Some(dims) = dims
            .captures(&def)
            .and_then(|m| m.get(1))
            .and_then(|m| m.as_str().parse::<usize>().ok())
        && let Value::Blob(bytes) = &payload
        && bytes.len() != dims * 4
    {
        return Ok(0);
    }
    let target = c.map_or_else(|| base.to_owned(), |c| format!("{base}__c{c}"));
    if !exists(conn, &target)? {
        let schema = if def.to_lowercase().contains("using vec0") {
            rename_virtual(&def, "", &target)?
        } else {
            format!("CREATE TABLE {target}(id TEXT PRIMARY KEY,embedding BLOB)")
        };
        conn.execute_batch(&schema)?;
        if !exists(conn, &target)? {
            return Err(Error::Invalid("vector_shard_missing".into()));
        }
    }
    let result = conn.execute(
        &format!("INSERT INTO {target}(id,embedding) VALUES (?,?)"),
        Params::Positional(&[id.into(), payload]),
    )?;
    if fields.contains("projection_compartment_id") {
        run(
            conn,
            &format!("UPDATE {store} SET projection_compartment_id=? WHERE id=?"),
            &[c.into(), id.into()],
        )?;
    }
    Ok(result.changes)
}
