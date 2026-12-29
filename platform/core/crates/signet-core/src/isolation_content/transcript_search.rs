use std::collections::HashMap;

use super::{count, query, transcript};
use crate::compartments::{TURNS_FTS, searchable_turn_sql, visible_turn_sql};
use crate::executor::Tx;
use crate::isolation_contract::FtsBase;
use crate::isolation_scope::ReadScope;
use crate::isolation_search::fts_tables;
use crate::read_scope::ScopePredicate;
use crate::{Error, Params, Result, Value};

const TERM_SATURATION: f64 = 1.2;
const LENGTH_WEIGHT: f64 = 0.75;
const MINIMUM_IDF: f64 = 1e-6;
const TABLES_PER_QUERY: usize = 256;
const MAX_UNINDEXED_BYTES: u64 = 16 * 1024 * 1024;
const MAX_UNINDEXED_PARTS: u64 = 65_536;
const WHOLE_TEXT: i64 = 0;
const DIACRITICS: [(char, &str); 19] = [
    ('a', "àáâãäåāăą"),
    ('c', "çćĉċč"),
    ('d', "ď"),
    ('e', "èéêëēĕėęě"),
    ('g', "ĝğġģ"),
    ('h', "ĥ"),
    ('i', "ìíîïĩīĭį"),
    ('j', "ĵ"),
    ('k', "ķ"),
    ('l', "ĺļľ"),
    ('n', "ñńņň"),
    ('o', "òóôõöōŏőơ"),
    ('r', "ŕŗř"),
    ('s', "śŝşš"),
    ('t', "ţť"),
    ('u', "ùúûüũūŭůűųư"),
    ('w', "ŵ"),
    ('y', "ýÿŷ"),
    ('z', "źżž"),
];

type Shares = HashMap<(i64, i64), f64>;

pub(super) struct Found {
    pub head: i64,
    pub part: Option<i64>,
    pub rank: f64,
    pub words: Vec<usize>,
}

struct Search<'a> {
    filter: &'a ScopePredicate,
    copies: Option<&'a ScopePredicate>,
    average_bytes: f64,
}

#[derive(Default)]
struct Session {
    score: f64,
    words: Vec<usize>,
    parts: HashMap<i64, f64>,
}

fn record(shares: &mut Shares, head: i64, part: i64, share: f64) {
    let best = shares.entry((head, part)).or_insert(share);
    *best = best.max(share);
}

fn invalid() -> Error {
    Error::Invalid("invalid_transcript_match".into())
}

fn integer(row: &[Value], index: usize) -> Result<i64> {
    row.get(index).and_then(Value::as_i64).ok_or_else(invalid)
}

fn damping(length: f64, average: f64) -> f64 {
    TERM_SATURATION * (1.0 - LENGTH_WEIGHT + LENGTH_WEIGHT * length / average)
}

fn varints(bytes: &[u8]) -> Vec<f64> {
    let mut numbers = Vec::new();
    let mut number = 0.0;
    for byte in bytes {
        number = number * 128.0 + f64::from(byte & 0x7f);
        if byte & 0x80 == 0 {
            numbers.push(number);
            number = 0.0;
        }
    }
    numbers
}

fn average_words(tx: &mut Tx<'_>, table: &str) -> Result<f64> {
    let rows = query(
        tx,
        &format!("SELECT block FROM {table}_data WHERE id=1"),
        &[],
    )?;
    match rows.first("block") {
        Some(Value::Blob(block)) => match varints(block).as_slice() {
            [rows, words, ..] if *rows > 0.0 => Ok(words / rows),
            _ => Err(invalid()),
        },
        _ => Err(invalid()),
    }
}

impl Search<'_> {
    fn part_share(&self, times: f64, session_bytes: i64) -> f64 {
        times / (times + damping(session_bytes as f64, self.average_bytes))
    }

    fn arguments(filter: &ScopePredicate, tables: usize, phrase: &str) -> Vec<Value> {
        (0..tables)
            .flat_map(|_| std::iter::once(phrase.into()).chain(filter.params.iter().cloned()))
            .collect()
    }

    fn whole_texts(
        &self,
        tx: &mut Tx<'_>,
        tables: &[String],
        phrase: &str,
        shares: &mut Shares,
    ) -> Result<()> {
        let source = |table: &str| {
            format!(
                "SELECT t.rowid,bm25({table})/bm25({table},1e100) FROM {table} CROSS JOIN session_transcripts t ON t.rowid={table}.rowid WHERE {table} MATCH ? AND t.turn_storage=0{}",
                self.filter.sql
            )
        };
        Self::texts(tx, tables, self.filter, phrase, &source, shares)
    }

    fn copied_texts(
        &self,
        tx: &mut Tx<'_>,
        tables: &[String],
        phrase: &str,
        shares: &mut Shares,
    ) -> Result<()> {
        let Some(filter) = self.copies else {
            return Ok(());
        };
        let source = |table: &str| {
            format!(
                "SELECT -ma.rowid,bm25({table},1,0)/bm25({table},1e100,0) FROM {table} CROSS JOIN memory_artifacts ma ON ma.rowid={table}.rowid WHERE {table} MATCH ?{}",
                filter.sql
            )
        };
        let phrase = format!("content : {phrase}");
        Self::texts(tx, tables, filter, &phrase, &source, shares)
    }

    fn texts(
        tx: &mut Tx<'_>,
        tables: &[String],
        filter: &ScopePredicate,
        phrase: &str,
        source: &dyn Fn(&str) -> String,
        shares: &mut Shares,
    ) -> Result<()> {
        for tables in tables.chunks(TABLES_PER_QUERY) {
            let branches: Vec<String> = tables.iter().map(|table| source(table)).collect();
            tx.query_each(
                &branches.join(" UNION ALL "),
                Params::Positional(&Self::arguments(filter, tables.len(), phrase)),
                &mut |_, row| {
                    let Some(Value::Real(share)) = row.get(1) else {
                        return Err(invalid());
                    };
                    record(shares, integer(row, 0)?, WHOLE_TEXT, *share);
                    Ok(true)
                },
            )?;
        }
        Ok(())
    }

    fn turn_parts(
        &self,
        tx: &mut Tx<'_>,
        tables: &[(String, f64)],
        phrase: &str,
        shares: &mut Shares,
    ) -> Result<()> {
        for tables in tables.chunks(TABLES_PER_QUERY) {
            let branches: Vec<String> = tables
                .iter()
                .enumerate()
                .map(|(at, (table, _))| {
                    format!(
                        "SELECT t.rowid,p.id,t.content_bytes,{at},bm25({table})/bm25({table},1e100),(SELECT sz FROM {table}_docsize WHERE id=p.id) FROM {table} CROSS JOIN session_transcript_turns p ON p.id={table}.rowid CROSS JOIN session_transcripts t ON t.agent_id=p.agent_id AND t.session_key=p.session_key WHERE {table} MATCH ? AND t.turn_storage=1 AND {}{}",
                        visible_turn_sql("p", "t"),
                        self.filter.sql
                    )
                })
                .collect();
            tx.query_each(
                &branches.join(" UNION ALL "),
                Params::Positional(&Self::arguments(self.filter, tables.len(), phrase)),
                &mut |_, row| {
                    let average = usize::try_from(integer(row, 3)?)
                        .ok()
                        .and_then(|at| tables.get(at))
                        .map(|(_, average)| *average)
                        .ok_or_else(invalid)?;
                    let (Some(Value::Real(share)), Some(Value::Blob(size))) =
                        (row.get(4), row.get(5))
                    else {
                        return Err(invalid());
                    };
                    let words = varints(size).first().copied().ok_or_else(invalid)?;
                    let times = share * damping(words, average) / (1.0 - share);
                    record(
                        shares,
                        integer(row, 0)?,
                        integer(row, 1)?,
                        self.part_share(times.round().max(1.0), integer(row, 2)?),
                    );
                    Ok(true)
                },
            )?;
        }
        Ok(())
    }

    fn unindexed(&self, tx: &mut Tx<'_>, words: &[(&str, f64)]) -> Result<Vec<Shares>> {
        let mut found: Vec<Shares> = words.iter().map(|_| Shares::new()).collect();
        let source = format!(
            "FROM fts_shard_dirty d CROSS JOIN session_transcripts t ON t.rowid=-d.rowid CROSS JOIN session_transcript_turns p ON p.agent_id=t.agent_id AND p.session_key=t.session_key WHERE d.base='{TURNS_FTS}' AND d.rowid<0 AND t.turn_storage=1 AND (p.revision>t.turn_indexed_revision OR (p.revision=t.turn_indexed_revision AND p.id>t.turn_indexed_part)) AND {}{}",
            visible_turn_sql("p", "t"),
            self.filter.sql
        );
        let size = query(
            tx,
            &format!("SELECT count(*) parts,sum(octet_length(p.content)) bytes {source}"),
            &self.filter.params,
        )?;
        let parts = count(&size, "parts");
        if parts > MAX_UNINDEXED_PARTS || count(&size, "bytes") > MAX_UNINDEXED_BYTES {
            return Err(Error::Conflict("fts_shard_repair_pending".into()));
        }
        if parts == 0 {
            return Ok(found);
        }
        let phrases = words
            .iter()
            .map(|(word, _)| tokens(word))
            .collect::<Result<Vec<_>>>()?;
        tx.query_each(
            &format!(
                "SELECT t.rowid,p.id,t.content_bytes,{} {source}",
                searchable_turn_sql("p")
            ),
            Params::Positional(&self.filter.params),
            &mut |_, row| {
                let text = tokens(row.get(3).and_then(Value::as_str).unwrap_or_default())?;
                for (phrase, shares) in phrases.iter().zip(&mut found) {
                    if phrase.is_empty() {
                        continue;
                    }
                    let times = text
                        .windows(phrase.len())
                        .filter(|window| window == phrase)
                        .count();
                    if times > 0 {
                        let share = self.part_share(times as f64, integer(row, 2)?);
                        record(shares, integer(row, 0)?, integer(row, 1)?, share);
                    }
                }
                Ok(true)
            },
        )?;
        Ok(found)
    }
}

fn plain(letter: char) -> char {
    if letter.is_ascii() {
        return letter;
    }
    DIACRITICS
        .iter()
        .find(|(_, marked)| marked.contains(letter))
        .map_or(letter, |(plain, _)| *plain)
}

pub(super) fn tokens(text: &str) -> Result<Vec<String>> {
    Ok(super::evidence::words()?
        .find_iter(text)
        .map(|word| {
            word.as_str()
                .chars()
                .flat_map(char::to_lowercase)
                .map(plain)
                .collect()
        })
        .collect())
}

pub(super) fn rank(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    filter: &ScopePredicate,
    copies: Option<&ScopePredicate>,
    words: &[&str],
) -> Result<Vec<Found>> {
    let mut terms: Vec<(&str, f64)> = Vec::new();
    for word in words {
        match terms.iter_mut().find(|(known, _)| known == word) {
            Some((_, times)) => *times += 1.0,
            None => terms.push((word, 1.0)),
        }
    }
    let texts = fts_tables(tx, FtsBase::SessionTranscriptsFts, scope)?;
    let turns = fts_tables(tx, FtsBase::SessionTranscriptTurnsFts, scope)?
        .into_iter()
        .map(|table| average_words(tx, &table).map(|average| (table, average)))
        .collect::<Result<Vec<_>>>()?;
    let readable = query(
        tx,
        &format!(
            "SELECT count(*) sessions,sum({}) bytes FROM session_transcripts t WHERE {}{}",
            transcript::bytes("t"),
            transcript::readable("t"),
            filter.sql
        ),
        &filter.params,
    )?;
    let stored = count(&readable, "sessions") as f64;
    let (copied, texts_copied) = match copies {
        Some(copies) => (
            fts_tables(tx, FtsBase::MemoryArtifactsFts, scope)?,
            count(
                &query(
                    tx,
                    &format!(
                        "SELECT count(*) texts FROM memory_artifacts ma WHERE 1=1{}",
                        copies.sql
                    ),
                    &copies.params,
                )?,
                "texts",
            ) as f64,
        ),
        None => (Vec::new(), 0.0),
    };
    let sessions = stored + texts_copied;
    let search = Search {
        filter,
        copies,
        average_bytes: (count(&readable, "bytes") as f64 / stored.max(1.0)).max(1.0),
    };
    let mut matches = search.unindexed(tx, &terms)?;
    let mut found: HashMap<i64, Session> = HashMap::new();
    for (term, ((word, times), shares)) in terms.iter().zip(&mut matches).enumerate() {
        let phrase = format!("\"{}\"", word.replace('"', "\"\""));
        search.whole_texts(tx, &texts, &phrase, shares)?;
        search.turn_parts(tx, &turns, &phrase, shares)?;
        search.copied_texts(tx, &copied, &phrase, shares)?;
        let mut best: HashMap<i64, f64> = HashMap::new();
        for ((head, _), share) in shares.iter() {
            let known = best.entry(*head).or_insert(*share);
            *known = known.max(*share);
        }
        let holding = best.len() as f64;
        let idf = ((sessions - holding + 0.5) / (holding + 0.5))
            .ln()
            .max(MINIMUM_IDF);
        let weight = times * idf * (TERM_SATURATION + 1.0);
        for (head, share) in best {
            let session = found.entry(head).or_default();
            session.score += weight * share;
            session.words.push(term);
        }
        for ((head, part), share) in shares.drain() {
            let parts = &mut found.entry(head).or_default().parts;
            *parts.entry(part).or_default() += weight * share;
        }
    }
    Ok(found
        .into_iter()
        .map(|(head, session)| Found {
            head,
            rank: -session.score,
            words: session.words,
            part: session
                .parts
                .into_iter()
                .max_by(|(a, x), (b, y)| x.total_cmp(y).then_with(|| b.cmp(a)))
                .map(|(part, _)| part)
                .filter(|part| *part != WHOLE_TEXT),
        })
        .collect())
}

pub(super) fn part_text(tx: &mut Tx<'_>, part: i64) -> Result<String> {
    let rows = query(
        tx,
        &format!(
            "SELECT {} body FROM session_transcript_turns p WHERE p.id=?",
            searchable_turn_sql("p")
        ),
        &[part.into()],
    )?;
    rows.first("body")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(invalid)
}
