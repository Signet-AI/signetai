use std::collections::{BTreeSet, HashMap, HashSet};

use super::{count, query, transcript};
use crate::compartments::{TURNS_FTS, visible_turn_sql};
use crate::executor::Tx;
use crate::isolation_contract::FtsBase;
use crate::isolation_scope::ReadScope;
use crate::isolation_search::fts_tables;
use crate::read_scope::ScopePredicate;
use crate::turn_text::{uncut_text_sql, whole_words};
use crate::{Error, Params, Result, Tokenizer, Value};

const TERM_SATURATION: f64 = 1.2;
const LENGTH_WEIGHT: f64 = 0.75;
const MINIMUM_IDF: f64 = 1e-6;
const TABLES_PER_QUERY: usize = 256;
const MAX_UNINDEXED_BYTES: u64 = 16 * 1024 * 1024;
const COPY_PART: i64 = 0;

pub(super) struct Found {
    pub head: i64,
    pub part: Option<i64>,
    pub rank: f64,
    pub words: Vec<usize>,
}

struct Search<'a> {
    filter: &'a ScopePredicate,
    average_bytes: f64,
}

#[derive(Default)]
struct Session {
    score: f64,
    words: Vec<usize>,
    parts: HashMap<i64, f64>,
}

struct Mentions {
    damping: f64,
    parts: HashMap<i64, f64>,
}

type Turns = HashMap<i64, Mentions>;

fn saturated(times: f64, damping: f64) -> f64 {
    times / (times + damping)
}

struct Phrase {
    tokens: Vec<Vec<u8>>,
    begun: Vec<usize>,
    times: u32,
}

pub(super) fn tokens(tokenizer: &mut dyn Tokenizer, text: &str) -> Result<Vec<Vec<u8>>> {
    let mut tokens = Vec::new();
    tokenizer.tokenize(text, &mut |token, _| {
        tokens.push(token.to_vec());
        true
    })?;
    Ok(tokens)
}

impl Phrase {
    fn new(tokenizer: &mut dyn Tokenizer, word: &str) -> Result<Self> {
        Ok(Self {
            tokens: tokens(tokenizer, word)?,
            begun: Vec::new(),
            times: 0,
        })
    }

    fn advance(&mut self, token: &[u8]) {
        let Self {
            tokens,
            begun,
            times,
        } = self;
        if !tokens.is_empty() {
            begun.push(0);
        }
        begun.retain_mut(|at| {
            if tokens[*at] != token {
                return false;
            }
            *at += 1;
            let complete = *at == tokens.len();
            *times += u32::from(complete);
            !complete
        });
    }
}

fn count_phrases(tokenizer: &mut dyn Tokenizer, text: &str, phrases: &mut [Phrase]) -> Result<()> {
    tokenizer.tokenize(text, &mut |token, _| {
        for phrase in &mut *phrases {
            phrase.advance(token);
        }
        true
    })?;
    for phrase in phrases {
        phrase.begun.clear();
    }
    Ok(())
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
            [rows, words @ ..] if *rows > 0.0 => Ok(words.iter().sum::<f64>() / rows),
            _ => Err(invalid()),
        },
        _ => Err(invalid()),
    }
}

fn arguments(filter: &ScopePredicate, tables: usize, phrase: &str) -> Vec<Value> {
    (0..tables)
        .flat_map(|_| std::iter::once(phrase.into()).chain(filter.params.iter().cloned()))
        .collect()
}

fn with_averages(tx: &mut Tx<'_>, tables: Vec<String>) -> Result<Vec<(String, f64)>> {
    tables
        .into_iter()
        .map(|table| average_words(tx, &table).map(|average| (table, average)))
        .collect()
}

struct Copies<'a> {
    filter: &'a ScopePredicate,
    tables: Vec<(String, f64)>,
    sessions: HashMap<i64, i64>,
    unstored_bytes: HashMap<i64, i64>,
}

impl<'a> Copies<'a> {
    fn load(
        tx: &mut Tx<'_>,
        scope: &ReadScope,
        stored: &ScopePredicate,
        filter: &'a ScopePredicate,
    ) -> Result<Self> {
        let mut copies = Self {
            filter,
            tables: Vec::new(),
            sessions: HashMap::new(),
            unstored_bytes: HashMap::new(),
        };
        let key = super::evidence::COPIED_KEY;
        tx.query_each(
            &format!(
                "SELECT -ma.rowid,COALESCE((SELECT t.rowid FROM session_transcripts t WHERE t.agent_id=ma.agent_id AND t.session_key={key} AND {}{}),MIN(-ma.rowid) OVER (PARTITION BY ma.agent_id,{key})),octet_length(ma.content) FROM memory_artifacts ma WHERE 1=1{}",
                transcript::readable("t"),
                stored.sql,
                filter.sql
            ),
            Params::Positional(&[stored.params.clone(), filter.params.clone()].concat()),
            &mut |_, row| {
                let session = integer(row, 1)?;
                copies.sessions.insert(integer(row, 0)?, session);
                if session < 0 {
                    let bytes = integer(row, 2)?;
                    let longest = copies.unstored_bytes.entry(session).or_insert(bytes);
                    *longest = bytes.max(*longest);
                }
                Ok(true)
            },
        )?;
        if !copies.sessions.is_empty() {
            let tables = fts_tables(tx, FtsBase::MemoryArtifactsFts, scope)?;
            copies.tables = with_averages(tx, tables)?;
        }
        Ok(copies)
    }

    fn join_words(&self, found: &mut HashMap<i64, Session>) {
        let mut sources: HashMap<i64, Vec<i64>> = HashMap::new();
        for (copy, session) in &self.sessions {
            if found.contains_key(copy) {
                sources.entry(*session).or_default().push(*copy);
            }
        }
        for (session, mut heads) in sources {
            heads.push(session);
            let held = |head: &i64| found.get(head).map_or(&[][..], |found| &found.words);
            let words: BTreeSet<usize> = heads.iter().flat_map(held).copied().collect();
            if heads.iter().any(|head| held(head).len() == words.len()) {
                continue;
            }
            let first = heads
                .into_iter()
                .filter(|head| found.contains_key(head))
                .max();
            if let Some(found) = first.and_then(|head| found.get_mut(&head)) {
                found.words = words.into_iter().collect();
            }
        }
    }
}

impl Search<'_> {
    fn mention(&self, turns: &mut Turns, row: &[Value], times: f64) -> Result<()> {
        let bytes = integer(row, 2)? as f64;
        turns
            .entry(integer(row, 0)?)
            .or_insert_with(|| Mentions {
                damping: damping(bytes, self.average_bytes),
                parts: HashMap::new(),
            })
            .parts
            .insert(integer(row, 1)?, times);
        Ok(())
    }

    fn whole_texts(
        &self,
        tx: &mut Tx<'_>,
        tables: &[String],
        phrase: &str,
    ) -> Result<HashMap<i64, f64>> {
        let mut shares = HashMap::new();
        for tables in tables.chunks(TABLES_PER_QUERY) {
            let branches: Vec<String> = tables
                .iter()
                .map(|table| {
                    format!(
                        "SELECT t.rowid,bm25({table})/bm25({table},1e100) FROM {table} CROSS JOIN session_transcripts t ON t.rowid={table}.rowid WHERE {table} MATCH ? AND t.turn_storage=0{}",
                        self.filter.sql
                    )
                })
                .collect();
            tx.query_each(
                &branches.join(" UNION ALL "),
                Params::Positional(&arguments(self.filter, tables.len(), phrase)),
                &mut |_, row| {
                    let Some(Value::Real(share)) = row.get(1) else {
                        return Err(invalid());
                    };
                    shares.insert(integer(row, 0)?, *share);
                    Ok(true)
                },
            )?;
        }
        Ok(shares)
    }

    fn turn_parts(
        &self,
        tx: &mut Tx<'_>,
        tables: &[(String, f64)],
        phrase: &str,
        turns: &mut Turns,
    ) -> Result<()> {
        let source = |table: &str| {
            format!(
                "SELECT t.rowid,p.id,t.content_bytes,bm25({table})/bm25({table},1e100),(SELECT sz FROM {table}_docsize WHERE id=p.id) FROM {table} CROSS JOIN session_transcript_turns p ON p.id={table}.rowid CROSS JOIN session_transcripts t ON t.agent_id=p.agent_id AND t.session_key=p.session_key WHERE {table} MATCH ? AND t.turn_storage=1 AND {}{}",
                visible_turn_sql("p", "t"),
                self.filter.sql
            )
        };
        self.counted(tx, tables, self.filter, phrase, &source, turns)
    }

    fn copied_texts(
        &self,
        tx: &mut Tx<'_>,
        copies: &Copies<'_>,
        phrase: &str,
        turns: &mut Turns,
    ) -> Result<()> {
        let source = |table: &str| {
            format!(
                "SELECT -ma.rowid,{COPY_PART},octet_length(ma.content),bm25({table},1,0)/bm25({table},1e100,0),(SELECT sz FROM {table}_docsize WHERE id=ma.rowid) FROM {table} CROSS JOIN memory_artifacts ma ON ma.rowid={table}.rowid WHERE {table} MATCH ?{}",
                copies.filter.sql
            )
        };
        let phrase = format!("content : {phrase}");
        self.counted(tx, &copies.tables, copies.filter, &phrase, &source, turns)
    }

    fn counted(
        &self,
        tx: &mut Tx<'_>,
        tables: &[(String, f64)],
        filter: &ScopePredicate,
        phrase: &str,
        source: &dyn Fn(&str) -> String,
        turns: &mut Turns,
    ) -> Result<()> {
        for tables in tables.chunks(TABLES_PER_QUERY) {
            let branches: Vec<String> = tables
                .iter()
                .enumerate()
                .map(|(at, (table, _))| format!("SELECT *,{at} FROM ({})", source(table)))
                .collect();
            tx.query_each(
                &branches.join(" UNION ALL "),
                Params::Positional(&arguments(filter, tables.len(), phrase)),
                &mut |_, row| {
                    let average = usize::try_from(integer(row, 5)?)
                        .ok()
                        .and_then(|at| tables.get(at))
                        .map(|(_, average)| *average)
                        .ok_or_else(invalid)?;
                    let (Some(Value::Real(share)), Some(Value::Blob(size))) =
                        (row.get(3), row.get(4))
                    else {
                        return Err(invalid());
                    };
                    let words: f64 = varints(size).iter().sum();
                    let times = share * damping(words, average) / (1.0 - share);
                    self.mention(turns, row, times.round().max(1.0))?;
                    Ok(true)
                },
            )?;
        }
        Ok(())
    }

    fn unindexed(&self, tx: &mut Tx<'_>, words: &[(&str, f64)]) -> Result<Vec<Turns>> {
        let mut found: Vec<Turns> = words.iter().map(|_| Turns::new()).collect();
        let source = format!(
            "FROM fts_shard_dirty d CROSS JOIN session_transcripts t ON t.rowid=-d.rowid CROSS JOIN session_transcript_turns p ON p.agent_id=t.agent_id AND p.session_key=t.session_key WHERE d.base='{TURNS_FTS}' AND d.rowid<0 AND t.turn_storage=1 AND (p.revision>t.turn_indexed_revision OR (p.revision=t.turn_indexed_revision AND p.id>t.turn_indexed_part)) AND {}{}",
            visible_turn_sql("p", "t"),
            self.filter.sql
        );
        let size = query(
            tx,
            &format!("SELECT sum(octet_length(p.content)) bytes {source}"),
            &self.filter.params,
        )?;
        let bytes = count(&size, "bytes");
        if bytes > MAX_UNINDEXED_BYTES {
            return Err(Error::Conflict("fts_shard_repair_pending".into()));
        }
        if bytes == 0 {
            return Ok(found);
        }
        let mut tokenizer = tx.tokenizer()?;
        let mut phrases = words
            .iter()
            .map(|(word, _)| Phrase::new(tokenizer.as_mut(), word))
            .collect::<Result<Vec<_>>>()?;
        let mut mention = |row: &[Value], text: &str| -> Result<()> {
            count_phrases(tokenizer.as_mut(), text, &mut phrases)?;
            for (phrase, turns) in phrases.iter_mut().zip(&mut found) {
                let times = std::mem::take(&mut phrase.times);
                if times > 0 {
                    self.mention(turns, row, f64::from(times))?;
                }
            }
            Ok(())
        };
        let mut cut_parts: Vec<Vec<Value>> = Vec::new();
        tx.query_each(
            &format!(
                "SELECT t.rowid,p.id,t.content_bytes,{} {source}",
                uncut_text_sql("p")
            ),
            Params::Positional(&self.filter.params),
            &mut |_, row| {
                match row.get(3) {
                    Some(Value::Null) => cut_parts.push(row.to_vec()),
                    text => mention(row, text.and_then(Value::as_str).ok_or_else(invalid)?)?,
                }
                Ok(true)
            },
        )?;
        for row in cut_parts {
            let text = whole_words(tx, integer(&row, 1)?)?;
            mention(&row, &text)?;
        }
        Ok(found)
    }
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
    let turns = fts_tables(tx, FtsBase::SessionTranscriptTurnsFts, scope)?;
    let turns = with_averages(tx, turns)?;
    let copies = copies
        .map(|copies| Copies::load(tx, scope, filter, copies))
        .transpose()?;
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
    let mut sessions = count(&readable, "sessions") as f64;
    let mut bytes = count(&readable, "bytes") as f64;
    if let Some(copies) = &copies {
        sessions += copies.unstored_bytes.len() as f64;
        bytes += copies.unstored_bytes.values().sum::<i64>() as f64;
    }
    let search = Search {
        filter,
        average_bytes: (bytes / sessions.max(1.0)).max(1.0),
    };
    let mut matches = search.unindexed(tx, &terms)?;
    let mut found: HashMap<i64, Session> = HashMap::new();
    for (term, ((word, times), mentions)) in terms.iter().zip(&mut matches).enumerate() {
        let phrase = format!("\"{}\"", word.replace('"', "\"\""));
        let shares = search.whole_texts(tx, &texts, &phrase)?;
        search.turn_parts(tx, &turns, &phrase, mentions)?;
        if let Some(copies) = &copies {
            search.copied_texts(tx, copies, &phrase, mentions)?;
        }
        let session = |head: &i64| {
            let copied = copies.as_ref().and_then(|copies| copies.sessions.get(head));
            *copied.unwrap_or(head)
        };
        let holding: HashSet<i64> = shares.keys().chain(mentions.keys()).map(session).collect();
        let holding = holding.len() as f64;
        let idf = ((sessions - holding + 0.5) / (holding + 0.5))
            .ln()
            .max(MINIMUM_IDF);
        let weight = times * idf * (TERM_SATURATION + 1.0);
        for (head, share) in shares {
            let session = found.entry(head).or_default();
            session.score += weight * share;
            session.words.push(term);
        }
        for (head, Mentions { damping, parts }) in mentions.drain() {
            let session = found.entry(head).or_default();
            session.score += weight * saturated(parts.values().sum(), damping);
            session.words.push(term);
            for (part, times) in parts {
                *session.parts.entry(part).or_default() += weight * saturated(times, damping);
            }
        }
    }
    if let Some(copies) = &copies {
        copies.join_words(&mut found);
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
                .filter(|_| head > 0),
        })
        .collect())
}
