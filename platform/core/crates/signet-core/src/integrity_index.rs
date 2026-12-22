use crate::{Error, Params, Result, Rows, Value, executor::Tx};

const STATE_SEPARATOR: char = '\u{1f}';
const MAX_FINDINGS: usize = 16;

#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct ChunkState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) key: Option<Vec<serde_json::Value>>,
    #[serde(default)]
    pub(crate) missing: u64,
    #[serde(default)]
    pub(crate) orphans: u64,
    #[serde(default)]
    pub(crate) duplicates: u64,
    #[serde(default)]
    pub(crate) findings: Vec<String>,
}

impl ChunkState {
    pub(crate) fn decode(object_cursor: &str, cursor: &str) -> Option<Self> {
        if object_cursor == cursor {
            return Some(Self::default());
        }
        let state = object_cursor
            .strip_prefix(cursor)?
            .strip_prefix(STATE_SEPARATOR)?;
        serde_json::from_str(state).ok()
    }

    pub(crate) fn encode(&self, cursor: &str) -> Result<String> {
        if *self == Self::default() {
            return Ok(cursor.to_owned());
        }
        let state = serde_json::to_string(self).map_err(|e| Error::Invalid(e.to_string()))?;
        Ok(format!("{cursor}{STATE_SEPARATOR}{state}"))
    }

    pub(crate) fn problems(&self) -> u64 {
        self.missing + self.orphans + self.duplicates
    }

    fn note(&mut self, finding: String) {
        if self.findings.len() < MAX_FINDINGS {
            self.findings.push(finding);
        }
    }
}

#[derive(Debug, Clone)]
struct Term {
    expr: String,
    desc: bool,
    collate: String,
    floor: Value,
}

impl Term {
    fn compared(&self) -> String {
        format!("{} COLLATE {}", self.expr, quote(&self.collate))
    }
}

#[derive(Debug, Clone)]
pub(crate) struct IndexPlan {
    name: String,
    table: String,
    alias: String,
    terms: Vec<Term>,
    partial: Option<String>,
    unique: bool,
}

#[derive(Debug, Clone, Copy)]
enum After {
    Greater,
    Less,
    NotNull,
    IsNull,
}

fn quote(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

fn text(rows: &Rows, row: usize, name: &str) -> Option<String> {
    rows.value(row, name)
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn integer(rows: &Rows, row: usize, name: &str) -> Option<i64> {
    rows.value(row, name).and_then(Value::as_i64)
}

fn closing(open: char) -> Option<char> {
    match open {
        '\'' => Some('\''),
        '"' => Some('"'),
        '`' => Some('`'),
        '[' => Some(']'),
        _ => None,
    }
}

pub(crate) fn index_definition(sql: &str) -> Option<(Vec<String>, Option<String>)> {
    let chars: Vec<char> = sql.chars().collect();
    let mut i = 0;
    let mut depth = 0usize;
    let mut items = Vec::new();
    let mut current = String::new();
    let mut end = None;
    while i < chars.len() {
        let c = chars[i];
        if let Some(close) = closing(c) {
            let start = i;
            i += 1;
            while i < chars.len() {
                if chars[i] == close {
                    if close != ']' && chars.get(i + 1) == Some(&close) {
                        i += 2;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            if i >= chars.len() {
                return None;
            }
            if depth > 0 {
                current.extend(&chars[start..=i]);
            }
            i += 1;
            continue;
        }
        match c {
            '(' => {
                if depth > 0 {
                    current.push(c);
                }
                depth += 1;
            }
            ')' => {
                depth = depth.checked_sub(1)?;
                if depth == 0 {
                    items.push(current.trim().to_owned());
                    end = Some(i + 1);
                    break;
                }
                current.push(c);
            }
            ',' if depth == 1 => {
                items.push(current.trim().to_owned());
                current.clear();
            }
            _ if depth > 0 => current.push(c),
            _ => {}
        }
        i += 1;
    }
    let rest: String = chars[end?..].iter().collect();
    let rest = rest.trim();
    let partial = if rest.is_empty() {
        None
    } else {
        let upper = rest.to_ascii_uppercase();
        if !upper.starts_with("WHERE") || !rest[5..].starts_with(char::is_whitespace) {
            return None;
        }
        Some(rest[5..].trim().to_owned())
    };
    if items.iter().any(String::is_empty) {
        return None;
    }
    Some((
        items.into_iter().map(|item| strip_order(&item)).collect(),
        partial,
    ))
}

fn strip_order(item: &str) -> String {
    let mut item = item.trim().to_owned();
    loop {
        let upper = item.to_ascii_uppercase();
        if upper.ends_with(" DESC") {
            item.truncate(item.len() - 5);
        } else if upper.ends_with(" ASC") {
            item.truncate(item.len() - 4);
        } else if let Some(at) = upper.rfind(" COLLATE ") {
            let name = item[at + 9..].trim();
            if name.is_empty() || name.contains(char::is_whitespace) || name.contains(')') {
                break;
            }
            item.truncate(at);
        } else {
            break;
        }
        item = item.trim_end().to_owned();
    }
    item
}

pub(crate) fn plans(
    tx: &mut Tx<'_>,
    table: &str,
    alias: &str,
) -> Result<(Vec<IndexPlan>, Vec<String>)> {
    let list = tx.query(
        "SELECT name, partial, \"unique\" AS is_unique FROM pragma_index_list(?) ORDER BY name",
        Params::Positional(&[table.into()]),
    )?;
    let mut plans = Vec::new();
    let mut unverified = Vec::new();
    for row in 0..list.len() {
        let Some(name) = text(&list, row, "name") else {
            continue;
        };
        let partial_flag = integer(&list, row, "partial").unwrap_or(0) != 0;
        let unique = integer(&list, row, "is_unique").unwrap_or(0) != 0;
        match plan(tx, table, alias, &name, partial_flag, unique)? {
            Some(plan) if verify_plans(tx, &plan)? => plans.push(plan),
            _ => unverified.push(format!("{table}.{name}")),
        }
    }
    Ok((plans, unverified))
}

fn plan(
    tx: &mut Tx<'_>,
    table: &str,
    alias: &str,
    name: &str,
    partial_flag: bool,
    unique: bool,
) -> Result<Option<IndexPlan>> {
    let columns = tx.query(
        "SELECT x.seqno AS seqno, x.cid AS cid, x.name AS name, x.desc AS desc, x.coll AS coll, upper(coalesce(c.type, '')) AS type FROM pragma_index_xinfo(?1) AS x LEFT JOIN pragma_table_xinfo(?2) AS c ON c.cid = x.cid WHERE x.key=1 ORDER BY x.seqno",
        Params::Positional(&[name.into(), table.into()]),
    )?;
    let sql = tx
        .query(
            "SELECT sql FROM sqlite_schema WHERE type='index' AND name=?",
            Params::Positional(&[name.into()]),
        )?
        .first("sql")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let definition = match &sql {
        Some(sql) => match index_definition(sql) {
            Some(definition) => Some(definition),
            None => return Ok(None),
        },
        None => None,
    };
    let partial = definition.as_ref().and_then(|(_, partial)| partial.clone());
    if partial_flag != partial.is_some() || columns.is_empty() {
        return Ok(None);
    }
    let mut terms = Vec::new();
    for row in 0..columns.len() {
        let cid = integer(&columns, row, "cid").unwrap_or(-1);
        let expr = if cid >= 0 {
            match text(&columns, row, "name") {
                Some(column) => quote(&column),
                None => return Ok(None),
            }
        } else if cid == -2 {
            match definition
                .as_ref()
                .and_then(|(items, _)| items.get(row).cloned())
            {
                Some(expr) => format!("({expr})"),
                None => return Ok(None),
            }
        } else {
            return Ok(None);
        };
        let declared = text(&columns, row, "type").unwrap_or_default();
        let text_affinity = cid >= 0
            && !declared.contains("INT")
            && (declared.contains("CHAR")
                || declared.contains("CLOB")
                || declared.contains("TEXT"));
        terms.push(Term {
            expr,
            desc: integer(&columns, row, "desc").unwrap_or(0) != 0,
            collate: text(&columns, row, "coll").unwrap_or_else(|| "BINARY".into()),
            floor: if text_affinity {
                Value::Text(String::new())
            } else {
                Value::Real(f64::NEG_INFINITY)
            },
        });
    }
    Ok(Some(IndexPlan {
        name: name.to_owned(),
        table: table.to_owned(),
        alias: alias.to_owned(),
        terms,
        partial,
        unique,
    }))
}

impl IndexPlan {
    fn partial_and(&self) -> String {
        self.partial
            .as_ref()
            .map(|partial| format!("({partial}) AND "))
            .unwrap_or_default()
    }

    fn probe_sql(&self) -> String {
        let table = quote(&self.table);
        let selected = self
            .terms
            .iter()
            .enumerate()
            .map(|(i, term)| format!(", {} AS sig_k{i}", term.expr))
            .collect::<String>();
        let matched = self
            .terms
            .iter()
            .enumerate()
            .map(|(i, term)| format!("{} IS sig_a.sig_k{i} AND ", term.compared()))
            .collect::<String>();
        let partial = self
            .partial
            .as_ref()
            .map(|partial| format!(" AND ({partial})"))
            .unwrap_or_default();
        format!(
            "SELECT count(*) AS n FROM (SELECT {alias} AS sig_r{selected} FROM {table} WHERE {alias} >= ?1 AND {alias} <= ?2{partial}) AS sig_a WHERE NOT EXISTS (SELECT 1 FROM {table} AS sig_b INDEXED BY {index} WHERE {where_and}{matched}sig_b.{alias} = sig_a.sig_r)",
            alias = self.alias,
            index = quote(&self.name),
            where_and = self.partial_and(),
        )
    }

    fn duplicate_sql(&self) -> String {
        let table = quote(&self.table);
        let selected = self
            .terms
            .iter()
            .enumerate()
            .map(|(i, term)| format!(", {} AS sig_k{i}", term.expr))
            .collect::<String>();
        let matching = self
            .terms
            .iter()
            .enumerate()
            .map(|(i, term)| {
                format!(
                    " AND +sig_a.sig_k{i} = +sig_b.sig_k{i} COLLATE {}",
                    quote(&term.collate)
                )
            })
            .collect::<String>();
        let source = format!(
            "SELECT {alias} AS sig_r{selected} FROM {table} NOT INDEXED WHERE {partial}1",
            alias = self.alias,
            partial = self.partial_and()
        );
        format!(
            "SELECT count(*) AS n FROM json_each(?1) AS sig_pair CROSS JOIN ({source}) AS sig_a CROSS JOIN ({source}) AS sig_b WHERE sig_a.sig_r = json_extract(sig_pair.value,'$[0]') AND sig_b.sig_r = json_extract(sig_pair.value,'$[1]'){matching}"
        )
    }

    fn page_sql(
        &self,
        prefix: usize,
        after: Option<After>,
        rowid: bool,
        cursor: Option<&[serde_json::Value]>,
    ) -> String {
        let table = quote(&self.table);
        let n = self.terms.len();
        let selected = self
            .terms
            .iter()
            .enumerate()
            .map(|(i, term)| format!("{} AS sig_k{i}, ", term.expr))
            .collect::<String>();
        let parameter = |i: usize| {
            let pos = i + 1;
            if cursor
                .and_then(|key| key.get(i))
                .is_some_and(|value| value.get("x").is_some())
            {
                format!("+CAST(?{pos} AS TEXT)")
            } else {
                format!("?{pos}")
            }
        };
        let mut constraints = Vec::new();
        for (i, term) in self.terms.iter().enumerate().take(prefix) {
            constraints.push(format!("{} IS {}", term.compared(), parameter(i)));
        }
        if let Some(after) = after {
            let term = &self.terms[prefix];
            let operator = match after {
                After::Greater => ">",
                After::Less => "<",
                After::NotNull => ">=",
                After::IsNull => "IS",
            };
            constraints.push(format!(
                "{} {operator} {}",
                term.compared(),
                parameter(prefix)
            ));
        }
        if rowid {
            constraints.push(format!("{} > ?{}", self.alias, n + 1));
        }
        let constraints = if constraints.is_empty() {
            "1".to_owned()
        } else {
            constraints.join(" AND ")
        };
        let ordered_from = prefix + usize::from(matches!(after, Some(After::IsNull)));
        let order = self
            .terms
            .iter()
            .skip(ordered_from)
            .map(|term| {
                format!(
                    "{}{}, ",
                    term.compared(),
                    if term.desc { " DESC" } else { "" }
                )
            })
            .collect::<String>();
        let matched = self
            .terms
            .iter()
            .enumerate()
            .map(|(i, term)| format!(" AND {} IS sig_p.sig_k{i}", term.compared()))
            .collect::<String>();
        let partial = self
            .partial
            .as_ref()
            .map(|partial| format!(" AND ({partial})"))
            .unwrap_or_default();
        let keys = (0..n).map(|i| format!("CASE WHEN typeof(sig_k{i})='text' THEN CAST(sig_k{i} AS BLOB) ELSE sig_k{i} END AS sig_v{i}, ")).collect::<String>();
        let text_flags = (0..n)
            .map(|i| format!(", typeof(sig_k{i})='text' AS sig_t{i}"))
            .collect::<String>();
        format!(
            "SELECT {keys}sig_r, EXISTS (SELECT 1 FROM {table} AS sig_x WHERE sig_x.{alias} = sig_p.sig_r{partial}{matched}) AS sig_ok{text_flags} FROM (SELECT {selected}{alias} AS sig_r FROM {table} AS sig_e INDEXED BY {index} WHERE {where_and}{constraints} ORDER BY {order}{alias} LIMIT ?{limit}) AS sig_p",
            alias = self.alias,
            index = quote(&self.name),
            where_and = self.partial_and(),
            limit = n + 2,
        )
    }

    fn shapes(&self) -> Vec<(usize, Option<After>, bool)> {
        let n = self.terms.len();
        let mut shapes = vec![(0, None, false), (n, None, true)];
        for (j, term) in self.terms.iter().enumerate() {
            if term.desc {
                shapes.push((j, Some(After::Less), false));
                shapes.push((j, Some(After::IsNull), false));
            } else {
                shapes.push((j, Some(After::Greater), false));
                shapes.push((j, Some(After::NotNull), false));
            }
        }
        shapes
    }
}

fn plan_details(tx: &mut Tx<'_>, sql: &str, params: usize) -> Result<Vec<String>> {
    let nulls = vec![Value::Null; params];
    let rows = tx.query(
        &format!("EXPLAIN QUERY PLAN {sql}"),
        Params::Positional(&nulls),
    )?;
    Ok((0..rows.len())
        .filter_map(|row| text(&rows, row, "detail"))
        .collect())
}

fn uses_index_seek(details: &[String], alias: &str, index: &str) -> bool {
    let quoted = quote(index);
    details.iter().any(|detail| {
        detail.starts_with(&format!("SEARCH {alias} USING "))
            && (detail.contains(&format!("INDEX {index} ("))
                || detail.contains(&format!("INDEX {quoted} (")))
    })
}

fn uses_index(details: &[String], alias: &str, index: &str) -> bool {
    let quoted = quote(index);
    details.iter().any(|detail| {
        detail.contains(&format!(" {alias} USING "))
            && (detail.contains(&format!("INDEX {index}"))
                || detail.contains(&format!("INDEX {quoted}")))
    })
}

fn bounded(details: &[String]) -> bool {
    !details.iter().any(|detail| detail.contains("TEMP B-TREE"))
}

fn verify_plans(tx: &mut Tx<'_>, plan: &IndexPlan) -> Result<bool> {
    let probe = match plan_details(tx, &plan.probe_sql(), 2) {
        Ok(details) => details,
        Err(Error::Sqlite { .. }) => return Ok(false),
        Err(error) => return Err(error),
    };
    if !bounded(&probe)
        || !uses_index_seek(&probe, "sig_b", &plan.name)
        || !(plan.unique
            || probe.iter().any(|detail| {
                detail.contains("rowid=?") || detail.contains(&format!("{}=?", plan.alias))
            }))
    {
        return Ok(false);
    }
    for (prefix, after, rowid) in plan.shapes() {
        let details = match plan_details(
            tx,
            &plan.page_sql(prefix, after, rowid, None),
            plan.terms.len() + 2,
        ) {
            Ok(details) => details,
            Err(Error::Sqlite { .. }) => return Ok(false),
            Err(error) => return Err(error),
        };
        let scan_ok = if prefix == 0 && after.is_none() && !rowid {
            uses_index(&details, "sig_e", &plan.name)
        } else {
            uses_index_seek(&details, "sig_e", &plan.name)
        };
        let row_ok = details
            .iter()
            .any(|detail| detail.starts_with("SEARCH sig_x USING INTEGER PRIMARY KEY"));
        if !bounded(&details) || !scan_ok || !row_ok {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(crate) fn probe_rows(
    tx: &mut Tx<'_>,
    plans: &[IndexPlan],
    after: Option<&str>,
    last: &str,
    state: &mut ChunkState,
) -> Result<()> {
    let invalid = || Error::Invalid("Invalid rowid range".into());
    let low = match after {
        Some(after) => match after.parse::<i64>().map_err(|_| invalid())?.checked_add(1) {
            Some(next) => next,
            None => return Ok(()),
        },
        None => i64::MIN,
    };
    let high = last.parse::<i64>().map_err(|_| invalid())?;
    for plan in plans {
        let rows = tx.query(
            &plan.probe_sql(),
            Params::Positional(&[Value::Integer(low), Value::Integer(high)]),
        )?;
        let missing = rows
            .first("n")
            .and_then(Value::as_i64)
            .and_then(|n| u64::try_from(n).ok())
            .ok_or_else(|| Error::Invalid("Invalid index probe count".into()))?;
        if missing > 0 {
            state.missing += missing;
            state.note(format!(
                "index {} is missing {missing} entries for rows {}..={last}",
                plan.name,
                after.unwrap_or("start")
            ));
        }
    }
    Ok(())
}

fn to_json(value: &Value, text: bool) -> serde_json::Value {
    match value {
        Value::Null => serde_json::Value::Null,
        Value::Integer(n) => serde_json::json!({ "i": n.to_string() }),
        Value::Real(n) => serde_json::json!({ "r": n.to_bits().to_string() }),
        Value::Text(text) => serde_json::json!({ "t": text }),
        Value::Blob(bytes) => {
            let hex = bytes
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>();
            if text {
                serde_json::json!({ "x": hex })
            } else {
                serde_json::json!({ "b": hex })
            }
        }
    }
}

fn from_json(value: &serde_json::Value) -> Result<Value> {
    let invalid = || Error::Invalid("Invalid index cursor".into());
    if value.is_null() {
        return Ok(Value::Null);
    }
    let object = value.as_object().ok_or_else(invalid)?;
    if let Some(n) = object.get("i").and_then(serde_json::Value::as_str) {
        return n.parse().map(Value::Integer).map_err(|_| invalid());
    }
    if let Some(real) = object.get("r") {
        if let Some(bits) = real.as_str() {
            return bits
                .parse::<u64>()
                .map(f64::from_bits)
                .map(Value::Real)
                .map_err(|_| invalid());
        }
        return real.as_f64().map(Value::Real).ok_or_else(invalid);
    }
    if let Some(text) = object.get("t").and_then(serde_json::Value::as_str) {
        return Ok(Value::Text(text.to_owned()));
    }
    let hex = object
        .get("b")
        .or_else(|| object.get("x"))
        .and_then(serde_json::Value::as_str)
        .ok_or_else(invalid)?;
    if hex.len() % 2 != 0 {
        return Err(invalid());
    }
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).map_err(|_| invalid()))
        .collect::<Result<Vec<u8>>>()
        .map(Value::Blob)
}

pub(crate) fn page_index(
    tx: &mut Tx<'_>,
    plan: &IndexPlan,
    page: u32,
    max_work_units: u64,
    state: &mut ChunkState,
) -> Result<bool> {
    let n = plan.terms.len();
    let work_limited_rows = max_work_units / (n as u64 + 1);
    let page = page.min(u32::try_from(work_limited_rows.max(1)).unwrap_or(u32::MAX));
    let cursor = match &state.key {
        Some(key) if key.len() == n + 1 => {
            Some(key.iter().map(from_json).collect::<Result<Vec<_>>>()?)
        }
        Some(_) => return Err(Error::Invalid("Invalid index cursor width".into())),
        None => None,
    };
    let mut shapes: Vec<(usize, Option<After>, bool)> = Vec::new();
    match &cursor {
        None => shapes.push((0, None, false)),
        Some(values) => {
            shapes.push((n, None, true));
            for j in (0..n).rev() {
                let null = matches!(values[j], Value::Null);
                match (plan.terms[j].desc, null) {
                    (false, true) => shapes.push((j, Some(After::NotNull), false)),
                    (false, false) => shapes.push((j, Some(After::Greater), false)),
                    (true, true) => {}
                    (true, false) => {
                        shapes.push((j, Some(After::Less), false));
                        shapes.push((j, Some(After::IsNull), false));
                    }
                }
            }
        }
    }
    let mut collected: Vec<Vec<Value>> = Vec::new();
    for (prefix, after, rowid) in shapes {
        let taken = i64::try_from(collected.len())
            .map_err(|_| Error::Invalid("Index page overflow".into()))?;
        let remaining = i64::from(page) - taken;
        if remaining <= 0 {
            break;
        }
        let mut params: Vec<Value> = vec![Value::Null; n + 2];
        if let Some(values) = &cursor {
            for (i, value) in values.iter().enumerate().take(n) {
                params[i] = value.clone();
            }
            params[n] = values[n].clone();
        }
        match after {
            Some(After::NotNull) => params[prefix] = plan.terms[prefix].floor.clone(),
            Some(After::IsNull) => params[prefix] = Value::Null,
            _ => {}
        }
        params[n + 1] = Value::Integer(remaining);
        let rows = tx.query(
            &plan.page_sql(prefix, after, rowid, state.key.as_deref()),
            Params::Positional(&params),
        )?;
        for row in rows.rows {
            collected.push(row);
        }
    }
    let mut prior_rowid = cursor.as_ref().and_then(|key| key[n].as_i64());
    let mut unique_pairs = Vec::new();
    let mut duplicates = 0;
    let ok_at = n + 1;
    for (i, row) in collected.iter().enumerate() {
        let ok = row.get(ok_at).and_then(Value::as_i64).unwrap_or(0) != 0;
        if !ok {
            state.orphans += 1;
            if state.orphans == 1 {
                let rowid = row
                    .get(n)
                    .and_then(Value::as_i64)
                    .map(|rowid| rowid.to_string())
                    .unwrap_or_else(|| "unknown".into());
                state.note(format!(
                    "index {} has entries without a matching row (first at rowid {rowid})",
                    plan.name
                ));
            }
        }
        let rowid = row[n]
            .as_i64()
            .ok_or_else(|| Error::Invalid("Invalid index rowid".into()))?;
        if let Some(prior) = prior_rowid {
            if prior == rowid {
                duplicates += u64::from(i > 0);
            } else if plan.unique {
                unique_pairs.push([prior, rowid]);
            }
        }
        prior_rowid = Some(rowid);
    }
    if !unique_pairs.is_empty() {
        let pairs =
            serde_json::to_string(&unique_pairs).map_err(|e| Error::Invalid(e.to_string()))?;
        let rows = tx.query(&plan.duplicate_sql(), Params::Positional(&[pairs.into()]))?;
        duplicates += integer(&rows, 0, "n")
            .and_then(|count| u64::try_from(count).ok())
            .ok_or_else(|| Error::Invalid("Invalid duplicate index count".into()))?;
    }
    if duplicates != 0 {
        if state.duplicates == 0 {
            state.note(format!("index {} has duplicate entries", plan.name));
        }
        state.duplicates += duplicates;
    }
    let done = u64::try_from(collected.len()).unwrap_or(u64::MAX) < u64::from(page);
    state.key = if done {
        None
    } else {
        collected.last().map(|row| {
            row[..=n]
                .iter()
                .enumerate()
                .map(|(i, value)| {
                    let text = row.get(n + 2 + i).and_then(Value::as_i64) == Some(1);
                    to_json(value, text)
                })
                .collect()
        })
    };
    Ok(done)
}

pub(crate) fn finish_findings(plans: &[IndexPlan], state: &ChunkState) -> Vec<String> {
    if state.problems() == 0 {
        return Vec::new();
    }
    let mut messages = vec![format!(
        "index verification failed: {} rows missing index entries, {} index entries without a matching row, {} duplicate index entries across {} indexes",
        state.missing,
        state.orphans,
        state.duplicates,
        plans.len()
    )];
    messages.extend(state.findings.iter().cloned());
    messages
}
