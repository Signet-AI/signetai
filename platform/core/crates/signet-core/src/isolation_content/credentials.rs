use std::sync::OnceLock;

use regex::Regex;

use crate::{Error, Result};

const REDACTED: &str = "[redacted credential]";
const SECRET_NAMES: &str = "(?:access[_-]?token|api[_-]?key|apikey|auth[_-]?token|client[_-]?secret|passw(?:or)?d|refresh[_-]?token|private[_-]?key|secret(?:[_-]?key)?|token)";
const SECRET_VALUE: &str = "[^\\s\"',;&<>()\\[\\]{}$]{8,}";

struct Pattern {
    regex: Regex,
    group: usize,
    digit: bool,
}

fn compile() -> std::result::Result<Vec<Pattern>, regex::Error> {
    let sources: [(String, usize, bool); 6] = [
        (
            r"-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )*PRIVATE KEY-----"
                .into(),
            0,
            false,
        ),
        (
            r"(?-u:\b)(?:(?:AKIA|ASIA)[0-9A-Z]{16}|github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36})(?-u:\b)".into(),
            0,
            false,
        ),
        (
            r"(?-u:\b)eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}".into(),
            0,
            false,
        ),
        (
            r"(?-u:\b)Bearer\s+([A-Za-z0-9._~+/-]{16,}=*)".into(),
            1,
            false,
        ),
        (
            format!("(?i)(?-u:\\b){SECRET_NAMES}[\"']?\\s*[:=]\\s*[\"']?({SECRET_VALUE})"),
            1,
            true,
        ),
        (
            format!(
                "(?-u:\\b)[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)\\s*=\\s*[\"']?({SECRET_VALUE})"
            ),
            1,
            true,
        ),
    ];
    sources
        .into_iter()
        .map(|(source, group, digit)| {
            Regex::new(&source).map(|regex| Pattern {
                regex,
                group,
                digit,
            })
        })
        .collect()
}

fn patterns() -> Result<&'static [Pattern]> {
    static PATTERNS: OnceLock<std::result::Result<Vec<Pattern>, String>> = OnceLock::new();
    PATTERNS
        .get_or_init(|| compile().map_err(|error| error.to_string()))
        .as_deref()
        .map_err(|error| Error::Invalid(error.clone()))
}

pub fn redact_credentials(text: &str) -> Result<String> {
    let mut found: Vec<(usize, usize)> = Vec::new();
    for pattern in patterns()? {
        for captures in pattern.regex.captures_iter(text) {
            let Some(value) = captures.get(pattern.group) else {
                continue;
            };
            if value.is_empty()
                || (pattern.digit && !value.as_str().bytes().any(|b| b.is_ascii_digit()))
            {
                continue;
            }
            found.push((value.start(), value.end()));
        }
    }
    found.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.cmp(&a.1)));
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for span in found {
        match merged.last_mut() {
            Some(last) if span.0 < last.1 => last.1 = last.1.max(span.1),
            _ => merged.push(span),
        }
    }
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    for (start, end) in merged {
        out.push_str(&text[cursor..start]);
        out.push_str(REDACTED);
        cursor = end;
    }
    out.push_str(&text[cursor..]);
    Ok(out)
}
