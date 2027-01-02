use super::RecallPromptBudget;
use crate::memory_heads::ecmascript_space;

const WRAPPER_UNITS: usize = "<signet-memory-context>\n\n</signet-memory-context>\n".len();
const ESCAPE_UNITS: usize = "&lt;".len() - "<".len();
const FENCES: [&str; 3] = ["signet-memory-context", "signet-memory", "memory-context"];

fn blank(byte: Option<&u8>) -> bool {
    matches!(byte, Some(b' ' | b'\t' | b'\r' | b'\n'))
}

fn skip_blanks(text: &[u8], mut at: usize) -> usize {
    while blank(text.get(at)) {
        at += 1;
    }
    at
}

fn fence_end(text: &[u8], start: usize) -> Option<usize> {
    let mut at = start + 1;
    if text.get(at) == Some(&b'\\') {
        at += 1;
    }
    at = skip_blanks(text, at);
    let closing = text.get(at) == Some(&b'/');
    if closing {
        at = skip_blanks(text, at + 1);
    }
    let name = FENCES.iter().find(|name| {
        text.get(at..at + name.len())
            .is_some_and(|found| found.eq_ignore_ascii_case(name.as_bytes()))
    })?;
    at += name.len();
    if closing {
        at = skip_blanks(text, at);
        return match text.get(at) {
            Some(b'>') => Some(at + 1),
            Some(_) => None,
            None => Some(text.len()),
        };
    }
    if !blank(text.get(at)) && !matches!(text.get(at), Some(b'/' | b'>')) {
        return None;
    }
    let mut quote = None;
    for (index, byte) in text.iter().enumerate().skip(at) {
        match (quote, byte) {
            (Some(open), _) if open == byte => quote = None,
            (None, b'"' | b'\'') => quote = Some(byte),
            (None, b'>') => return Some(index + 1),
            _ => {}
        }
    }
    Some(text.len())
}

fn fences(text: &[u8]) -> usize {
    let mut count = 0;
    let mut at = 0;
    while at < text.len() {
        at = match (text[at] == b'<').then(|| fence_end(text, at)).flatten() {
            Some(end) => {
                count += 1;
                end
            }
            None => at + 1,
        };
    }
    count
}

fn serialized_units(content: &str) -> usize {
    let normalized = content.replace("\r\n", "\n").replace('\r', "\n");
    let text = normalized.trim_end_matches(ecmascript_space);
    if text.is_empty() {
        return 0;
    }
    WRAPPER_UNITS + text.encode_utf16().count() + ESCAPE_UNITS * fences(text.as_bytes())
}

pub(super) fn select(budget: &RecallPromptBudget, fresh: &[usize]) -> Vec<usize> {
    let mut content = budget.header.clone();
    let mut selected = Vec::new();
    for &index in fresh {
        let kept = content.len();
        if !selected.is_empty() {
            content.push('\n');
        }
        content.push_str(&budget.lines[index]);
        if serialized_units(&content) as f64 <= budget.max_chars {
            selected.push(index);
        } else {
            content.truncate(kept);
        }
    }
    selected
}
