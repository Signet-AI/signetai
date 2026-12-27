use crate::{Error, Params, Result, Rows, Value, executor::Tx};

const STATE_SEPARATOR: char = '\u{1f}';
const MAX_FINDINGS: usize = 16;
const MAX_STALLS: u32 = 16;
const OTHER_TABLES: &str = "(other tables)";
pub(crate) const MIN_INDEX_PAGE: u32 = 64;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct IntegrityFinding {
    pub(crate) table: String,
    #[serde(default)]
    pub(crate) rootpage: i64,
    #[serde(default)]
    pub(crate) schema_version: i64,
    pub(crate) messages: Vec<String>,
}

impl IntegrityFinding {
    pub(crate) fn overflow(messages: Vec<String>) -> Self {
        Self {
            table: OTHER_TABLES.into(),
            rootpage: 0,
            schema_version: 0,
            messages,
        }
    }

    pub(crate) fn is_overflow(&self) -> bool {
        self.rootpage == 0 && self.table == OTHER_TABLES
    }

    pub(crate) fn names(&self, table: &str) -> bool {
        self.rootpage != 0 && self.table == table
    }

    pub(crate) fn clearable_by(&self, table: &str, rootpage: i64, schema_version: i64) -> bool {
        self.names(table) && self.rootpage == rootpage && self.schema_version == schema_version
    }
}

#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct IndexRepair {
    pub(crate) messages: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) next: Option<String>,
    #[serde(default)]
    pub(crate) reindexed: Vec<String>,
    #[serde(default)]
    pub(crate) chunked: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) carried: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct Stall {
    size: u32,
    count: u32,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct ProbedRow {
    rowid: String,
    pub(crate) indexes: usize,
    missing: u64,
    findings: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct ChunkState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) chunk: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) stall: Option<Stall>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) repair: Option<IndexRepair>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) key: Option<Vec<serde_json::Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_key: Option<Vec<serde_json::Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    coverage: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) over_budget: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) probed: Option<ProbedRow>,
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
    pub(crate) fn repairing(repair: Option<IndexRepair>) -> Self {
        Self {
            repair,
            ..Self::default()
        }
    }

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

    pub(crate) fn reconcile_coverage(&mut self, plans: &[IndexPlan]) -> bool {
        let names = plans.iter().map(|plan| &plan.name);
        if self
            .coverage
            .as_ref()
            .is_some_and(|coverage| coverage.iter().eq(names.clone()))
        {
            return true;
        }
        *self = Self {
            coverage: Some(names.cloned().collect()),
            repair: self.repair.take(),
            ..Self::default()
        };
        false
    }

    pub(crate) fn finish_index_page(
        &mut self,
        plan: &IndexPlan,
        outcome: PageOutcome,
        next: Option<usize>,
    ) {
        if matches!(outcome, PageOutcome::More) {
            return;
        }
        if matches!(outcome, PageOutcome::Unverified) {
            self.over_budget
                .push(format!("{}.{}", plan.table, plan.name));
        }
        self.index = next;
        self.chunk = None;
        self.key = None;
        self.pending_key = None;
    }

    pub(crate) fn grow_chunk(&mut self, normal: u32) {
        self.chunk = self
            .chunk
            .map(|chunk| chunk.saturating_mul(2))
            .filter(|chunk| *chunk < normal);
    }

    pub(crate) fn stalled_out(&mut self, size: u32) -> bool {
        let count = self
            .stall
            .filter(|stall| stall.size == size)
            .map_or(0, |stall| stall.count)
            + 1;
        self.stall = (count < MAX_STALLS).then_some(Stall { size, count });
        self.stall.is_none()
    }

    pub(crate) fn resume_row(&mut self, rowid: &str) -> ProbedRow {
        self.probed
            .take()
            .filter(|probed| probed.rowid == rowid)
            .unwrap_or_else(|| ProbedRow {
                rowid: rowid.to_owned(),
                indexes: 0,
                missing: 0,
                findings: Vec::new(),
            })
    }

    pub(crate) fn settle_row(&mut self, probed: ProbedRow) {
        self.missing += probed.missing;
        for finding in probed.findings {
            self.note(finding);
        }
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
    column: Option<String>,
    domain: Vec<Value>,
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
    prefix_orders: Vec<(PageShape, usize)>,
}

impl IndexPlan {
    pub(crate) fn admitted_rows(&self, page: u32, max_work_units: u64) -> u32 {
        let affordable = (max_work_units / (self.terms.len() as u64 + 1)).max(1);
        page.min(u32::try_from(affordable).unwrap_or(u32::MAX))
    }
}

type PageShape = (usize, Option<After>, bool);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum After {
    Greater,
    Less,
    NotNull,
    IsNull,
    Segment,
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

fn literal(token: &str) -> Option<Value> {
    if let Some(text) = token
        .strip_prefix('\'')
        .and_then(|text| text.strip_suffix('\''))
    {
        return Some(Value::Text(text.replace("''", "'")));
    }
    token.parse::<i64>().ok().map(Value::Integer)
}

fn finite_domain(predicate: &str, column: &str) -> Vec<Value> {
    use std::sync::LazyLock;
    static TOKENS: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r#"'([^']|'')*'|"([^"]|"")*"|\w+|-\d+|[^\s]"#).expect("SQL token pattern")
    });
    fn ungroup<'a>(mut tokens: &'a [&'a str]) -> &'a [&'a str] {
        while let ["(", inner @ .., ")"] = tokens {
            let mut depth = 0;
            if inner.iter().any(|token| {
                depth += i32::from(*token == "(") - i32::from(*token == ")");
                depth < 0
            }) || depth != 0
            {
                break;
            }
            tokens = inner;
        }
        tokens
    }
    fn split<'a>(tokens: &'a [&'a str], operator: &str) -> Vec<&'a [&'a str]> {
        let mut depth = 0;
        let mut start = 0;
        let mut items = Vec::new();
        for (i, token) in tokens.iter().enumerate() {
            depth += i32::from(*token == "(") - i32::from(*token == ")");
            if depth == 0 && token.eq_ignore_ascii_case(operator) {
                items.push(&tokens[start..i]);
                start = i + 1;
            }
        }
        items.push(&tokens[start..]);
        items
    }
    fn domain(tokens: &[&str], column: &str) -> Option<Vec<Value>> {
        let tokens = ungroup(tokens);
        let alternatives = split(tokens, "OR");
        if alternatives.len() > 1 {
            return alternatives
                .into_iter()
                .map(|part| domain(part, column))
                .collect::<Option<Vec<_>>>()
                .map(|sets| sets.into_iter().flatten().collect());
        }
        let conjuncts = split(tokens, "AND");
        if conjuncts.len() > 1 {
            return conjuncts.into_iter().find_map(|part| domain(part, column));
        }
        let (name, tail) = tokens.split_first()?;
        let name = name
            .strip_prefix('"')
            .and_then(|name| name.strip_suffix('"'))
            .unwrap_or(name);
        if !name.eq_ignore_ascii_case(column) {
            return None;
        }
        match tail {
            ["=" | "==", value] => Some(vec![literal(value)?]),
            [op, "(", values @ .., ")"] if op.eq_ignore_ascii_case("IN") => split(values, ",")
                .into_iter()
                .map(|part| match part {
                    [value] => literal(value),
                    _ => None,
                })
                .collect(),
            _ => None,
        }
    }
    if predicate.contains("--") || predicate.contains("/*") {
        return Vec::new();
    }
    let tokens = TOKENS
        .find_iter(predicate)
        .map(|token| token.as_str())
        .collect::<Vec<_>>();
    if tokens.len() > 256
        || tokens.iter().any(|token| {
            ["CASE", "BETWEEN", "SELECT"]
                .iter()
                .any(|keyword| token.eq_ignore_ascii_case(keyword))
        })
    {
        return Vec::new();
    }
    domain(&tokens, column)
        .filter(|values| values.len() <= 32)
        .unwrap_or_default()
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
        if let Some(mut plan) = plan(tx, table, alias, &name, partial_flag, unique)?
            && verify_plans(tx, &mut plan)?
        {
            plans.push(plan);
        } else {
            unverified.push(format!("{table}.{name}"));
        }
    }
    Ok((plans, unverified))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ComparisonAffinity {
    Numeric,
    Text,
    Blob,
}

impl ComparisonAffinity {
    fn declared(upper: &str) -> Self {
        let has = |parts: &[&str]| parts.iter().any(|part| upper.contains(part));
        if has(&["INT"]) {
            Self::Numeric
        } else if has(&["CHAR", "CLOB", "TEXT"]) {
            Self::Text
        } else if upper.is_empty() || has(&["BLOB"]) {
            Self::Blob
        } else {
            Self::Numeric
        }
    }

    fn apply(self, tx: &mut Tx<'_>, domain: Vec<Value>) -> Result<Vec<Value>> {
        if domain.is_empty() || self == Self::Blob {
            return Ok(domain);
        }
        let columns = (1..=domain.len())
            .map(|i| match self {
                Self::Text => format!("CAST(?{i} AS TEXT)"),
                _ => format!("iif(CAST(?{i} AS NUMERIC) = ?{i}, CAST(?{i} AS NUMERIC), ?{i})"),
            })
            .collect::<Vec<_>>()
            .join(",");
        let rows = tx.query(&format!("SELECT {columns}"), Params::Positional(&domain))?;
        Ok(rows.rows.into_iter().flatten().collect())
    }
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
        "SELECT x.seqno AS seqno, x.cid AS cid, x.name AS name, x.desc AS desc, x.coll AS coll, CASE WHEN upper(c.type)='ANY' AND (SELECT strict FROM pragma_table_list(?2) WHERE schema='main') THEN '' ELSE upper(coalesce(c.type, '')) END AS type FROM pragma_index_xinfo(?1) AS x LEFT JOIN pragma_table_xinfo(?2) AS c ON c.cid = x.cid WHERE x.key=1 ORDER BY x.seqno",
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
        let affinity = ComparisonAffinity::declared(&declared);
        let column = text(&columns, row, "name");
        let domain = partial
            .as_ref()
            .zip(column.as_ref())
            .map(|(predicate, column)| finite_domain(predicate, column))
            .unwrap_or_default();
        let domain = affinity.apply(tx, domain)?;
        terms.push(Term {
            expr,
            column,
            domain,
            desc: integer(&columns, row, "desc").unwrap_or(0) != 0,
            collate: text(&columns, row, "coll").unwrap_or_else(|| "BINARY".into()),
            floor: if affinity == ComparisonAffinity::Text {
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
        prefix_orders: Vec::new(),
    }))
}

fn parameter(pos: usize, text: bool) -> String {
    if text {
        format!("+CAST(?{pos} AS TEXT)")
    } else {
        format!("?{pos}")
    }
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
        shape: PageShape,
        order_end: usize,
        cursor: Option<&[serde_json::Value]>,
    ) -> String {
        let (prefix, after, rowid) = shape;
        let table = quote(&self.table);
        let n = self.terms.len();
        let selected = self
            .terms
            .iter()
            .enumerate()
            .map(|(i, term)| format!("{} AS sig_k{i}, ", term.expr))
            .collect::<String>();
        let param = |i: usize| {
            let text = !(i == prefix && after == Some(After::Segment))
                && cursor
                    .and_then(|key| key.get(i))
                    .is_some_and(|value| value.get("x").is_some());
            parameter(i + 1, text)
        };
        let mut constraints = Vec::new();
        for (i, term) in self.terms.iter().enumerate().take(prefix) {
            constraints.push(format!("{} IS {}", term.compared(), param(i)));
        }
        if let Some(after) = after {
            let term = &self.terms[prefix];
            let operator = match after {
                After::Greater => ">",
                After::Less => "<",
                After::NotNull => ">=",
                After::IsNull | After::Segment => "IS",
            };
            constraints.push(format!("{} {operator} {}", term.compared(), param(prefix)));
        }
        if rowid {
            constraints.push(format!("{} > ?{}", self.alias, n + 1));
        }
        let constraints = if constraints.is_empty() {
            "1".to_owned()
        } else {
            constraints.join(" AND ")
        };
        let ordered_from =
            prefix + usize::from(matches!(after, Some(After::IsNull | After::Segment)));
        let mut order = self.terms[ordered_from..order_end]
            .iter()
            .map(|term| {
                format!(
                    "{}{}",
                    term.compared(),
                    if term.desc { " DESC" } else { "" }
                )
            })
            .collect::<Vec<_>>();
        if self.partial.is_none() || order.is_empty() {
            order.push(self.alias.clone());
        }
        let order = order.join(", ");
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
        let scan_partial = self
            .partial
            .as_ref()
            .map(|predicate| {
                let upper = predicate.to_ascii_uppercase();
                if [" BETWEEN ", " GLOB ", " LIKE "]
                    .iter()
                    .any(|pattern| upper.contains(pattern))
                {
                    format!(" AND likely({predicate})")
                } else {
                    partial.clone()
                }
            })
            .unwrap_or_default();
        let keys = (0..n).map(|i| format!("CASE WHEN typeof(sig_k{i})='text' THEN CAST(sig_k{i} AS BLOB) ELSE sig_k{i} END AS sig_v{i}, ")).collect::<String>();
        let text_flags = (0..n)
            .map(|i| format!(", typeof(sig_k{i})='text' AS sig_t{i}"))
            .collect::<String>();
        format!(
            "SELECT {keys}sig_r, EXISTS (SELECT 1 FROM {table} AS sig_x WHERE sig_x.{alias} = sig_p.sig_r{partial}{matched}) AS sig_ok{text_flags} FROM (SELECT {selected}{alias} AS sig_r FROM {table} AS sig_e INDEXED BY {index} WHERE {constraints}{scan_partial} ORDER BY {order} LIMIT ?{limit}) AS sig_p",
            alias = self.alias,
            index = quote(&self.name),
            limit = n + 2,
        )
    }

    fn shapes(&self) -> Vec<PageShape> {
        let n = self.terms.len();
        let mut shapes = vec![(0, None, false), (n, None, true)];
        if self.partial.is_some() {
            shapes.push((n, None, false));
        }
        for (j, term) in self.terms.iter().enumerate() {
            if !term.domain.is_empty() {
                shapes.push((j, Some(After::Segment), false));
            } else if term.desc {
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

fn page_uses_cursor(details: &[String], plan: &IndexPlan, shape: PageShape) -> bool {
    let (prefix, after, rowid) = shape;
    if prefix == 0 && after.is_none() && !rowid {
        return uses_index(details, "sig_e", &plan.name);
    }
    if plan.partial.is_none() {
        return uses_index_seek(details, "sig_e", &plan.name);
    }
    let (column, operator) = if rowid && !plan.unique {
        ("rowid", '>')
    } else {
        let index = if after.is_some() { prefix } else { prefix - 1 };
        let operator = match after {
            Some(After::Greater | After::NotNull) => '>',
            Some(After::Less) => '<',
            _ => '=',
        };
        (
            plan.terms[index].column.as_deref().unwrap_or("<expr>"),
            operator,
        )
    };
    let named = format!("INDEX {} (", plan.name);
    let quoted = format!("INDEX {} (", quote(&plan.name));
    details
        .iter()
        .filter(|detail| detail.starts_with("SEARCH sig_e USING "))
        .any(|detail| {
            detail
                .split_once(&named)
                .or_else(|| detail.split_once(&quoted))
                .is_some_and(|(_, constraints)| {
                    constraints.strip_suffix(')').is_some_and(|constraints| {
                        constraints.split(" AND ").any(|term| {
                            term.strip_suffix('?')
                                .and_then(|term| term.strip_suffix(operator))
                                .is_some_and(|term| term == column || (rowid && term == plan.alias))
                        })
                    })
                })
        })
}

fn verify_plans(tx: &mut Tx<'_>, plan: &mut IndexPlan) -> Result<bool> {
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
    let n = plan.terms.len();
    for j in 0..n {
        if plan.terms[j].domain.is_empty() {
            continue;
        }
        let range = if plan.terms[j].desc {
            After::Less
        } else {
            After::Greater
        };
        let sql = plan.page_sql((j, Some(range), false), n, None);
        let details = match plan_details(tx, &sql, n + 2) {
            Ok(details) => details,
            Err(Error::Sqlite { .. }) => return Ok(false),
            Err(error) => return Err(error),
        };
        if !page_uses_cursor(&details, plan, (j, Some(After::Segment), false)) {
            plan.terms[j].domain.clear();
        }
    }
    let mut shapes = plan.shapes();
    let mut at = 0;
    while let Some(&shape @ (prefix, after, _)) = shapes.get(at) {
        at += 1;
        let mut end = n;
        loop {
            let sql = plan.page_sql(shape, end, None);
            let details = match plan_details(tx, &sql, n + 2) {
                Ok(details) => details,
                Err(Error::Sqlite { .. }) => return Ok(false),
                Err(error) => return Err(error),
            };
            let scan_ok = page_uses_cursor(&details, plan, shape);
            let row_ok = details
                .iter()
                .any(|detail| detail.starts_with("SEARCH sig_x USING INTEGER PRIMARY KEY"));
            if !scan_ok || !row_ok {
                return Ok(false);
            }
            if bounded(&details) {
                break;
            }
            let first_ordered =
                prefix + usize::from(matches!(after, Some(After::IsNull | After::Segment)));
            if plan.partial.is_none() || plan.unique || end <= first_ordered + 1 {
                return Ok(false);
            }
            end -= 1;
        }
        if end < n {
            plan.prefix_orders.push((shape, end));
            let refined = (end, None, false);
            if !shapes.contains(&refined) {
                shapes.push(refined);
            }
        }
    }
    Ok(true)
}

pub(crate) fn probe_rows(
    tx: &mut Tx<'_>,
    plans: &[IndexPlan],
    after: Option<&str>,
    probed: &mut ProbedRow,
) -> Result<()> {
    let invalid = || Error::Invalid("Invalid rowid range".into());
    let low = match after {
        Some(after) => match after.parse::<i64>().map_err(|_| invalid())?.checked_add(1) {
            Some(next) => next,
            None => return Ok(()),
        },
        None => i64::MIN,
    };
    let high = probed.rowid.parse::<i64>().map_err(|_| invalid())?;
    for plan in plans.iter().skip(probed.indexes) {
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
            probed.missing += missing;
            probed.findings.push(format!(
                "index {} is missing {missing} entries for rows {}..={}",
                plan.name,
                after.unwrap_or("start"),
                probed.rowid
            ));
        }
        probed.indexes += 1;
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

fn from_json(value: &serde_json::Value) -> Option<Value> {
    if value.is_null() {
        return Some(Value::Null);
    }
    let object = value.as_object()?;
    if let Some(n) = object.get("i").and_then(serde_json::Value::as_str) {
        return n.parse().ok().map(Value::Integer);
    }
    if let Some(real) = object.get("r") {
        if let Some(bits) = real.as_str() {
            return bits
                .parse::<u64>()
                .ok()
                .map(f64::from_bits)
                .filter(|n| !n.is_nan())
                .map(Value::Real);
        }
        return real.as_f64().map(Value::Real);
    }
    if let Some(text) = object.get("t").and_then(serde_json::Value::as_str) {
        return Some(Value::Text(text.to_owned()));
    }
    let hex = object
        .get("b")
        .or_else(|| object.get("x"))
        .and_then(serde_json::Value::as_str)?;
    if hex.len() % 2 != 0 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).ok())
        .collect::<Option<Vec<u8>>>()
        .map(Value::Blob)
}

fn query_bounded(
    tx: &mut Tx<'_>,
    sql: &str,
    params: Params<'_>,
    steps: u64,
) -> Result<Option<Rows>> {
    use crate::storage::{
        INDEX_PAGE_WORK_EXCEEDED, MAINTENANCE_VM_STEPS_PER_UNIT, with_index_page_scope,
    };
    let budget = crate::maintenance_contract::MaintenanceBudget {
        max_work_units: steps.div_ceil(MAINTENANCE_VM_STEPS_PER_UNIT),
        max_bytes: crate::maintenance_contract::MAX_BUDGET_BYTES,
        ..Default::default()
    };
    match with_index_page_scope(|| tx.with_maintenance_budget(&budget, |tx| tx.query(sql, params)))
    {
        Ok(rows) => Ok(Some(rows)),
        Err(Error::LimitExceeded(reason)) if reason == INDEX_PAGE_WORK_EXCEEDED => Ok(None),
        Err(error) => Err(error),
    }
}

fn page_vm_steps(rows: u64, width: usize) -> u64 {
    512 + (128 + 16 * width as u64) * rows
}

fn text_key(row: &[Value], n: usize, i: usize) -> bool {
    row.get(n + 2 + i).and_then(Value::as_i64) == Some(1)
}

fn encode_key(row: &[Value], n: usize, width: usize) -> Vec<serde_json::Value> {
    row[..width]
        .iter()
        .enumerate()
        .map(|(i, value)| to_json(value, text_key(row, n, i)))
        .collect()
}

fn last_key_start(
    tx: &mut Tx<'_>,
    plan: &IndexPlan,
    rows: &[Vec<Value>],
    width: usize,
) -> Result<Option<usize>> {
    let mut hi = rows.len() - 1;
    let mut lo = 0;
    let n = plan.terms.len();
    let last = &rows[hi];
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let row = &rows[mid];
        let comparisons = plan.terms[..width]
            .iter()
            .enumerate()
            .map(|(i, term)| {
                let a = parameter(i + 1, text_key(row, n, i));
                let b = parameter(width + i + 1, text_key(last, n, i));
                format!("{a} COLLATE {} IS {b}", quote(&term.collate))
            })
            .collect::<Vec<_>>()
            .join(" AND ");
        let params = row[..width]
            .iter()
            .chain(&last[..width])
            .cloned()
            .collect::<Vec<_>>();
        let Some(result) = query_bounded(
            tx,
            &format!("SELECT {comparisons} AS matched"),
            Params::Positional(&params),
            512 + 32 * width as u64,
        )?
        else {
            return Ok(None);
        };
        if integer(&result, 0, "matched") == Some(1) {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    Ok(Some(lo))
}

fn later_segments(tx: &mut Tx<'_>, term: &Term, value: &Value, text: bool) -> Result<Vec<Value>> {
    if term.domain.len() < 2 {
        return Ok(Vec::new());
    }
    let values = (2..term.domain.len() + 2)
        .map(|i| format!("(?{i})"))
        .collect::<Vec<_>>()
        .join(",");
    let key = format!("column1 COLLATE {}", quote(&term.collate));
    let (op, order) = if term.desc {
        ("<", "DESC")
    } else {
        (">", "ASC")
    };
    let bound = parameter(1, text);
    let params = std::iter::once(value)
        .chain(term.domain.iter())
        .cloned()
        .collect::<Vec<_>>();
    let rows = tx.query(&format!("SELECT DISTINCT {key} FROM (VALUES {values}) WHERE {key}{op}{bound} ORDER BY {key} {order}"), Params::Positional(&params))?;
    Ok(rows.rows.into_iter().flatten().collect())
}

fn advances(
    tx: &mut Tx<'_>,
    plan: &IndexPlan,
    prior: &[Value],
    prior_encoded: &[serde_json::Value],
    next: &[serde_json::Value],
) -> Result<bool> {
    let len = prior.len().min(next.len());
    let mut params = prior[..len].to_vec();
    let Some(next_values) = next[..len]
        .iter()
        .map(from_json)
        .collect::<Option<Vec<_>>>()
    else {
        return Ok(false);
    };
    params.extend(next_values);
    let mut comparisons = Vec::with_capacity(len + 1);
    for i in 0..len {
        let collation = plan
            .terms
            .get(i)
            .map_or("BINARY", |term| term.collate.as_str());
        let p = parameter(i + 1, prior_encoded[i].get("x").is_some());
        let q = parameter(len + i + 1, next[i].get("x").is_some());
        let q = format!("{q} COLLATE {}", quote(collation));
        let greater = if plan.terms.get(i).is_some_and(|term| term.desc) {
            format!("{p} IS NOT NULL AND ({q} IS NULL OR {q} < {p})")
        } else {
            format!("{q} IS NOT NULL AND ({p} IS NULL OR {q} > {p})")
        };
        comparisons.push(format!(
            "CASE WHEN {q} IS {p} THEN NULL WHEN {greater} THEN 1 ELSE 0 END"
        ));
    }
    comparisons.push(usize::from(next.len() > prior.len()).to_string());
    let sql = format!("SELECT coalesce({}) AS advances", comparisons.join(", "));
    let result = query_bounded(tx, &sql, Params::Positional(&params), 512 + 64 * len as u64)?;
    Ok(result.is_some_and(|rows| integer(&rows, 0, "advances") == Some(1)))
}

pub(crate) enum PageOutcome {
    More,
    Complete,
    Unverified,
}

pub(crate) fn page_index(
    tx: &mut Tx<'_>,
    plan: &IndexPlan,
    page: u32,
    state: &mut ChunkState,
) -> Result<PageOutcome> {
    let n = plan.terms.len();
    let cursor = state
        .key
        .as_ref()
        .filter(|key| key.len() == n + 1)
        .and_then(|key| key.iter().map(from_json).collect::<Option<Vec<_>>>())
        .filter(|key| matches!(key[n], Value::Integer(_)));
    if cursor.is_none() {
        state.key = None;
    }
    let pending = state
        .pending_key
        .take()
        .filter(|key| !key.is_empty() && key.len() <= n);
    let pending_values = pending
        .as_ref()
        .and_then(|key| key.iter().map(from_json).collect::<Option<Vec<_>>>());
    let bound = pending_values.as_ref().or(cursor.as_ref());
    let encoded = if pending_values.is_some() {
        pending.as_deref()
    } else {
        state.key.as_deref()
    };
    let mut shapes: Vec<(PageShape, Option<Value>)> = Vec::new();
    match bound {
        None => shapes.push(((0, None, false), None)),
        Some(values) => {
            let width = values.len().min(n);
            shapes.push(((width, None, pending_values.is_none()), None));
            for j in (0..width).rev() {
                let term = &plan.terms[j];
                if !term.domain.is_empty() {
                    let text = encoded
                        .and_then(|key| key.get(j))
                        .is_some_and(|value| value.get("x").is_some());
                    shapes.extend(
                        later_segments(tx, term, &values[j], text)?
                            .into_iter()
                            .map(|value| ((j, Some(After::Segment), false), Some(value))),
                    );
                    continue;
                }
                let null = matches!(values[j], Value::Null);
                match (term.desc, null) {
                    (false, true) => shapes.push(((j, Some(After::NotNull), false), None)),
                    (false, false) => shapes.push(((j, Some(After::Greater), false), None)),
                    (true, true) => {}
                    (true, false) => {
                        shapes.push(((j, Some(After::Less), false), None));
                        shapes.push(((j, Some(After::IsNull), false), None));
                    }
                }
            }
        }
    }
    let mut collected: Vec<Vec<Value>> = Vec::new();
    for (shape @ (prefix, after, _), segment) in shapes {
        let taken = i64::try_from(collected.len())
            .map_err(|_| Error::Invalid("Index page overflow".into()))?;
        let remaining = i64::from(page) - taken;
        if remaining <= 0 {
            break;
        }
        let mut params: Vec<Value> = vec![Value::Null; n + 2];
        if let Some(values) = bound {
            params[..values.len()].clone_from_slice(values);
        }
        match after {
            Some(After::NotNull) => params[prefix] = plan.terms[prefix].floor.clone(),
            Some(After::IsNull) => params[prefix] = Value::Null,
            _ => {}
        }
        if let Some(segment) = segment {
            params[prefix] = segment;
        }
        params[n + 1] = Value::Integer(remaining);
        let order_end = plan
            .prefix_orders
            .iter()
            .find_map(|(candidate, end)| (*candidate == shape).then_some(*end))
            .unwrap_or(n);
        let sql = plan.page_sql(shape, order_end, encoded);
        let Some(rows) = query_bounded(
            tx,
            &sql,
            Params::Positional(&params),
            page_vm_steps(remaining as u64, n),
        )?
        else {
            return Ok(PageOutcome::Unverified);
        };
        let mut rows = rows.rows;
        if plan.partial.is_some() && prefix < n && rows.len() as i64 == remaining {
            let Some(start) = last_key_start(tx, plan, &rows, order_end)? else {
                return Ok(PageOutcome::Unverified);
            };
            state.pending_key = Some(encode_key(&rows[start], n, order_end));
            rows.truncate(start);
            collected.extend(rows);
            break;
        }
        collected.extend(rows);
    }
    let next_key = collected.last().map(|row| encode_key(row, n, n + 1));
    let outcome = if state.pending_key.is_none() && collected.len() < page as usize {
        PageOutcome::Complete
    } else {
        let next = state.pending_key.as_deref().or(next_key.as_deref());
        let advanced = match (next, bound.zip(encoded)) {
            (Some(next), Some((prior, encoded))) => advances(tx, plan, prior, encoded, next)?,
            (next, _) => next.is_some(),
        };
        if advanced {
            PageOutcome::More
        } else {
            PageOutcome::Unverified
        }
    };
    let mut prior_rowid = cursor.as_ref().and_then(|key| key[n].as_i64());
    let mut unique_pairs = Vec::new();
    let mut duplicates = 0;
    let ok_at = n + 1;
    let mut seen = std::collections::HashSet::new();
    for row in &collected {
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
        if !seen.insert(rowid) {
            duplicates += 1;
        } else if let Some(prior) = prior_rowid.filter(|prior| *prior != rowid)
            && plan.unique
        {
            unique_pairs.push([prior, rowid]);
        }
        prior_rowid = Some(rowid);
    }
    if !unique_pairs.is_empty() {
        let pairs =
            serde_json::to_string(&unique_pairs).map_err(|e| Error::Invalid(e.to_string()))?;
        let Some(rows) = query_bounded(
            tx,
            &plan.duplicate_sql(),
            Params::Positional(&[pairs.into()]),
            page_vm_steps(unique_pairs.len() as u64, n),
        )?
        else {
            return Ok(PageOutcome::Unverified);
        };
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
    if next_key.is_some() {
        state.key = next_key;
    }
    Ok(outcome)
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
