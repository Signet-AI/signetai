use super::{TemporalCalendarDay, TemporalCalendarQuery};
use chrono::{Datelike, NaiveDate};
use regex::{Captures, Regex};
use std::sync::LazyLock;

const MONTH: &str = r"(?i-u:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DAY: &str = r"([0-9]{1,2})(?i-u:st|nd|rd|th)?";
const B: &str = r"(?-u:\b)";
const WS: &str =
    r"[\t-\r\x20\u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
const NUM: &str = r"([0-9]{4})[/-]([0-9]{1,2})[/-]([0-9]{1,2})";
const WEAK: &[&str] = &[
    "what", "were", "was", "we", "you", "i", "doing", "did", "do", "on", "in", "at", "the", "that",
    "day", "date", "tell", "me", "about", "working", "worked",
];

static NUM_RANGE: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&format!(
        r"{B}{NUM}{WS}*/{WS}*(?:([0-9]{{4}})[/-]([0-9]{{1,2}})[/-])?([0-9]{{1,2}}){B}"
    ))
});
static NAMED_RANGE: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&format!(
        r"{B}({MONTH}){WS}+{DAY}{WS}*/{WS}*(?:({MONTH}){WS}+)?{DAY},?{WS}+([0-9]{{4}}){B}"
    ))
});
static NUMERIC: LazyLock<Regex> = LazyLock::new(|| pattern(&format!("{B}{NUM}{B}")));
static NAMED: LazyLock<Regex> =
    LazyLock::new(|| pattern(&format!(r"{B}({MONTH}){WS}+{DAY},?{WS}+([0-9]{{4}}){B}")));
static FRESHNESS: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&format!(
        r"{B}(?i-u:current|currently|latest|recent|recently|today|this week|this month){B}"
    ))
});

fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("valid temporal pattern")
}

pub(super) use crate::memory_heads::ecmascript_space as space;

pub(super) fn freshness(query: &str) -> bool {
    FRESHNESS.is_match(query)
}

fn num<T: std::str::FromStr>(caps: &Captures<'_>, n: usize) -> Option<T> {
    caps.get(n)?.as_str().parse().ok()
}

fn month(name: &str) -> Option<u32> {
    let prefix = name.get(..3)?.to_ascii_lowercase();
    [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ]
    .iter()
    .position(|month| *month == prefix)
    .map(|n| n as u32 + 1)
}

fn explicit(query: &str) -> Option<(NaiveDate, Option<NaiveDate>, &str)> {
    let (start, end, matched) = if let Some(caps) = NUM_RANGE.captures(query) {
        let (y, m) = (num(&caps, 1)?, num(&caps, 2)?);
        (
            NaiveDate::from_ymd_opt(y, m, num(&caps, 3)?)?,
            Some(NaiveDate::from_ymd_opt(
                num(&caps, 4).unwrap_or(y),
                num(&caps, 5).unwrap_or(m),
                num(&caps, 6)?,
            )?),
            caps.get(0)?,
        )
    } else if let Some(caps) = NAMED_RANGE.captures(query) {
        let y = num(&caps, 5)?;
        let m = month(&caps[1])?;
        let other = caps.get(3).and_then(|m| month(m.as_str())).unwrap_or(m);
        (
            NaiveDate::from_ymd_opt(y, m, num(&caps, 2)?)?,
            Some(NaiveDate::from_ymd_opt(y, other, num(&caps, 4)?)?),
            caps.get(0)?,
        )
    } else if let Some(caps) = NUMERIC.captures(query) {
        let matched = caps.get(0)?;
        if query[matched.end()..]
            .trim_start_matches(space)
            .starts_with('/')
        {
            return None;
        }
        (
            NaiveDate::from_ymd_opt(num(&caps, 1)?, num(&caps, 2)?, num(&caps, 3)?)?,
            None,
            matched,
        )
    } else {
        let caps = NAMED.captures(query)?;
        (
            NaiveDate::from_ymd_opt(num(&caps, 3)?, month(&caps[1])?, num(&caps, 2)?)?,
            None,
            caps.get(0)?,
        )
    };
    Some((start, end, matched.as_str()))
}

fn calendar(date: NaiveDate) -> TemporalCalendarDay {
    TemporalCalendarDay {
        year: date.year(),
        month: date.month(),
        day: date.day(),
    }
}

pub(super) fn intent(query: &str) -> Option<TemporalCalendarQuery> {
    let (start, end, matched) = explicit(query)?;
    let lower = query.replacen(matched, " ", 1).to_lowercase();
    let content_query = lower
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|word| !word.is_empty() && !WEAK.contains(word))
        .collect::<Vec<_>>()
        .join(" ");
    Some(TemporalCalendarQuery {
        start: calendar(start),
        end: end.map(calendar),
        content_query,
    })
}
