use super::{
    RecallTemporalMeta, TemporalFacet, TemporalIntentMode, TemporalMode, TemporalSource,
    TemporalTimeOptions,
};
use crate::{Error, Result};
use chrono::{
    DateTime, Datelike, LocalResult, NaiveDate, NaiveDateTime, Offset, SecondsFormat, TimeDelta,
    TimeZone, Utc,
};
use chrono_tz::{GapInfo, Tz};
use regex::{Captures, Regex};
use std::sync::LazyLock;

const MONTH: &str = r"jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const DAY: &str = r"([0-9]{1,2})(?:st|nd|rd|th)?";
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
        r"(?i){B}({MONTH}){WS}+{DAY}{WS}*/{WS}*(?:({MONTH}){WS}+)?{DAY},?{WS}+([0-9]{{4}}){B}"
    ))
});
static NUMERIC: LazyLock<Regex> = LazyLock::new(|| pattern(&format!("{B}{NUM}{B}")));
static NAMED: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&format!(
        r"(?i){B}({MONTH}){WS}+{DAY},?{WS}+([0-9]{{4}}){B}"
    ))
});
static FRESHNESS: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&format!(
        r"(?i){B}(current|currently|latest|recent|recently|today|this week|this month){B}"
    ))
});

fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("valid temporal pattern")
}

pub(super) use crate::memory_heads::ecmascript_space as space;

pub(super) fn freshness(query: &str) -> bool {
    FRESHNESS.is_match(query)
}

pub(super) fn iso(date: DateTime<Utc>) -> String {
    date.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn local(zone: Tz, wall: NaiveDateTime) -> Option<DateTime<Utc>> {
    match zone.from_local_datetime(&wall) {
        LocalResult::Single(at) | LocalResult::Ambiguous(at, _) => Some(at.to_utc()),
        LocalResult::None => {
            let (_, before) = GapInfo::new(&wall, &zone)?.begin?;
            before
                .fix()
                .from_local_datetime(&wall)
                .single()
                .map(|at| at.to_utc())
        }
    }
}

fn midnight(zone: Tz, date: NaiveDate) -> Option<DateTime<Utc>> {
    local(zone, date.and_hms_opt(0, 0, 0)?)
}

fn day(zone: Tz, date: NaiveDate) -> Option<(DateTime<Utc>, DateTime<Utc>)> {
    if date.year() < 100 {
        return None;
    }
    let start = midnight(zone, date)?;
    if start.with_timezone(&zone).date_naive() != date {
        return None;
    }
    let end = midnight(zone, date.succ_opt()?)?;
    Some((start, end))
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

fn explicit(zone: Tz, query: &str) -> Option<(DateTime<Utc>, DateTime<Utc>, &str)> {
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
    let (start, mut end_at) = day(zone, start)?;
    if let Some(end) = end {
        let (end_start, end) = day(zone, end)?;
        if end_start <= start {
            return None;
        }
        end_at = end;
    }
    Some((start, end_at, matched.as_str()))
}

pub(super) fn bound(zone: Tz, value: &str) -> Option<DateTime<Utc>> {
    let value = value.trim_matches(space);
    DateTime::parse_from_rfc3339(value)
        .ok()
        .filter(|at| at.timestamp_subsec_nanos() < 1_000_000_000)
        .map(|at| at.to_utc())
        .or_else(|| {
            NaiveDate::parse_from_str(value, "%Y-%m-%d")
                .ok()?
                .and_hms_opt(0, 0, 0)
                .map(|at| at.and_utc())
        })
        .or_else(|| {
            local(
                zone,
                NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f").ok()?,
            )
        })
}

pub(super) fn intent(
    query: &str,
    timezone: &str,
    time: Option<&TemporalTimeOptions>,
) -> Result<Option<RecallTemporalMeta>> {
    let zone: Tz = timezone
        .parse()
        .map_err(|_| Error::Invalid("Invalid time zone".into()))?;
    let request = time.and_then(|options| options.start.as_deref().map(|start| (options, start)));
    let (start, end, source, content_query) = if let Some((time, start)) = request {
        let start = bound(zone, start)
            .ok_or_else(|| Error::Invalid("time.start must be a valid ISO timestamp".into()))?;
        let end = match time.end.as_deref() {
            Some(value) => bound(zone, value)
                .ok_or_else(|| Error::Invalid("time.end must be a valid ISO timestamp".into()))?,
            None => start
                .checked_add_signed(TimeDelta::days(1))
                .ok_or_else(|| Error::Invalid("time.start must be a valid ISO timestamp".into()))?,
        };
        if end.timestamp_millis() <= start.timestamp_millis() {
            return Err(Error::Invalid("time.end must be after time.start".into()));
        }
        (
            start,
            end,
            TemporalSource::Request,
            query.trim_matches(space).to_owned(),
        )
    } else if let Some((start, end, matched)) = explicit(zone, query) {
        let lower = query.replacen(matched, " ", 1).to_lowercase();
        let content_query = lower
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .filter(|word| !word.is_empty() && !WEAK.contains(word))
            .collect::<Vec<_>>()
            .join(" ");
        (start, end, TemporalSource::Query, content_query)
    } else {
        return Ok(None);
    };
    let mode = match time.and_then(|time| time.mode) {
        Some(TemporalMode::Timeline) => TemporalIntentMode::Timeline,
        Some(TemporalMode::Filter) => TemporalIntentMode::Filter,
        _ if content_query.is_empty() => TemporalIntentMode::Timeline,
        _ => TemporalIntentMode::Filter,
    };
    let mut facets = Vec::new();
    for facet in time
        .and_then(|options| options.facets.as_deref())
        .unwrap_or_default()
    {
        if !facets.contains(facet) {
            facets.push(*facet);
        }
    }
    if facets.is_empty() {
        facets.extend([
            TemporalFacet::Session,
            TemporalFacet::Source,
            TemporalFacet::Occurred,
            TemporalFacet::Observed,
            TemporalFacet::Valid,
            TemporalFacet::Captured,
        ]);
    }
    Ok(Some(RecallTemporalMeta {
        mode,
        source,
        original_query: query.to_owned(),
        content_query,
        start: iso(start),
        end: iso(end),
        facets,
        window: None,
    }))
}
