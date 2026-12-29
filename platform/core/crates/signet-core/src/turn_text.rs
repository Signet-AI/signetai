use crate::executor::Tx;
use crate::{Error, Params, Result, Tokenizer, Value};

const CUT_PART_BYTES: usize = 32_768;
const CONTEXT_BYTES: usize = 256;
const FOLLOWING_PARTS: i64 = 4;

pub(crate) fn uncut_text_sql(part: &str) -> String {
    format!(
        "CASE WHEN {part}.part=0 AND octet_length({part}.content)<{CUT_PART_BYTES} THEN {part}.content END"
    )
}

fn part_after(tx: &mut Tx<'_>, id: i64, distance: i64) -> Result<Option<String>> {
    let rows = tx.query(
        "SELECT other.content FROM session_transcript_turns part JOIN session_transcript_turns other ON other.agent_id=part.agent_id AND other.session_key=part.session_key AND other.position=part.position AND other.part=part.part+? WHERE part.id=?",
        Params::Positional(&[distance.into(), id.into()]),
    )?;
    Ok(rows
        .first("content")
        .and_then(Value::as_str)
        .map(str::to_owned))
}

fn end_of(text: &str, bytes: usize) -> &str {
    let mut start = text.len().saturating_sub(bytes);
    while !text.is_char_boundary(start) {
        start -= 1;
    }
    &text[start..]
}

fn continues_word(tokenizer: &mut dyn Tokenizer, text: &str) -> Result<bool> {
    let word = format!("a{text}");
    let mut whole = false;
    tokenizer.tokenize(&word, &mut |_, range| {
        whole = range.end == word.len();
        false
    })?;
    Ok(whole)
}

struct Cut {
    end: usize,
    indexed: usize,
}

fn cut_word(tokenizer: &mut dyn Tokenizer, left: &str, right: &str) -> Result<Option<Cut>> {
    for context in [end_of(left, CONTEXT_BYTES), left] {
        let text = format!("{context}{right}");
        let mut cut = None;
        tokenizer.tokenize(&text, &mut |token, range| {
            if range.start < context.len() && range.end > context.len() {
                cut = Some(Cut {
                    end: range.end - context.len(),
                    indexed: token.len(),
                });
            }
            range.end < context.len()
        })?;
        if cut.is_some() || !continues_word(tokenizer, context)? {
            return Ok(cut);
        }
    }
    Ok(None)
}

pub(crate) fn whole_words(tx: &mut Tx<'_>, id: i64) -> Result<String> {
    let mut content =
        part_after(tx, id, 0)?.ok_or_else(|| Error::Invalid("invalid_fts_turn_part".into()))?;
    let mut tokenizer = tx.tokenizer()?;
    let first = match part_after(tx, id, -1)? {
        Some(before) => cut_word(tokenizer.as_mut(), &before, &content)?.map_or(0, |cut| cut.end),
        None => 0,
    };
    if first == content.len() {
        return Ok(String::new());
    }
    let mut following = String::new();
    let mut rest = 0;
    for distance in 1..=FOLLOWING_PARTS {
        let Some(next) = part_after(tx, id, distance)? else {
            break;
        };
        following.push_str(&next);
        let Some(cut) = cut_word(tokenizer.as_mut(), &content, &following)? else {
            break;
        };
        rest = cut.end;
        if rest < following.len() || cut.indexed >= CUT_PART_BYTES {
            break;
        }
    }
    content.push_str(&following[..rest]);
    content.drain(..first);
    Ok(content)
}
