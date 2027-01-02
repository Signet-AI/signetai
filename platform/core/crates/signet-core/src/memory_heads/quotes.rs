use std::fmt::Write;

use crate::domain_types::{HeadQuote, HeadSupport};
use crate::{Error, Result};

use super::{ecmascript_space, transcript_json};

pub(super) fn quote_units(quote: &HeadQuote) -> Option<Vec<u16>> {
    let mut units: Vec<u16> = match quote {
        HeadQuote::Text(text) => text.encode_utf16().collect(),
        HeadQuote::Escaped { escaped } => {
            let value = transcript_json::parse(escaped)?;
            transcript_json::units(value.root().text()?, true).collect()
        }
    };
    let space = |unit: &u16| char::from_u32(u32::from(*unit)).is_some_and(ecmascript_space);
    let end = units
        .iter()
        .rposition(|unit| !space(unit))
        .map_or(0, |i| i + 1);
    units.truncate(end);
    let start = units.iter().position(|unit| !space(unit))?;
    units.drain(..start);
    Some(units)
}

pub(crate) fn includes(text: &str, encoded: bool, quote: &str) -> bool {
    let marked = |text: &str| text.contains(transcript_json::SURROGATE);
    if !marked(quote) && !(encoded && marked(text)) {
        return text.contains(quote);
    }
    let quote: Vec<u16> = transcript_json::units(quote, true).collect();
    quote.is_empty() || contains_units(transcript_json::units(text, encoded), &quote)
}

pub(super) fn contains_units(text: impl Iterator<Item = u16>, quote: &[u16]) -> bool {
    let mut prefix = vec![0; quote.len()];
    let mut matched = 0;
    for i in 1..quote.len() {
        matched = advance(quote, &prefix, matched, quote[i]);
        prefix[i] = matched;
    }
    matched = 0;
    for unit in text {
        matched = advance(quote, &prefix, matched, unit);
        if matched == quote.len() {
            return true;
        }
    }
    false
}

fn advance(quote: &[u16], prefix: &[usize], mut matched: usize, unit: u16) -> usize {
    while matched > 0 && quote[matched] != unit {
        matched = prefix[matched - 1];
    }
    matched + usize::from(quote[matched] == unit)
}

fn encode<T: serde::Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|error| Error::Invalid(error.to_string()))
}

fn encode_units(units: Vec<u16>) -> Option<String> {
    let mut output = String::from("\"");
    let mut text = String::new();
    for scalar in char::decode_utf16(units) {
        match scalar {
            Ok(scalar) => text.push(scalar),
            Err(error) => {
                if !text.is_empty() {
                    let chunk = encode(&text).ok()?;
                    output.push_str(chunk.strip_prefix('"')?.strip_suffix('"')?);
                    text.clear();
                }
                write!(output, "\\u{:04x}", error.unpaired_surrogate()).ok()?;
            }
        }
    }
    let tail = encode(&text).ok()?;
    output.push_str(tail.strip_prefix('"')?);
    Some(output)
}

pub(super) fn stored_support(raw: &str) -> Option<Vec<HeadSupport>> {
    let doc = transcript_json::parse(raw)?;
    doc.root()
        .array()?
        .map(|value| {
            if !value.is_object() {
                return None;
            }
            let text = |key| {
                value
                    .get(key)
                    .and_then(transcript_json::Json::text)
                    .unwrap_or_default()
            };
            let source = value
                .get("source_ref")
                .and_then(transcript_json::Json::text)
                .unwrap_or_else(|| text("sourceRef"));
            let source_ref =
                String::from_utf16(&transcript_json::units(source, true).collect::<Vec<_>>())
                    .ok()?;
            let units = transcript_json::units(text("quote"), true).collect::<Vec<_>>();
            let quote = match String::from_utf16(&units) {
                Ok(text) => HeadQuote::Text(text),
                Err(_) => HeadQuote::Escaped {
                    escaped: encode_units(units)?,
                },
            };
            Some(HeadSupport { source_ref, quote })
        })
        .collect()
}

pub(super) fn encode_support(support: &[HeadSupport]) -> Result<String> {
    let mut output = Vec::with_capacity(support.len());
    for item in support {
        let source = encode(&item.source_ref)?;
        let quote = match &item.quote {
            HeadQuote::Text(text) => encode(text)?,
            HeadQuote::Escaped { escaped } => escaped.clone(),
        };
        output.push(format!("{{\"source_ref\":{source},\"quote\":{quote}}}"));
    }
    Ok(format!("[{}]", output.join(",")))
}
