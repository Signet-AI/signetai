use std::collections::{BTreeSet, HashMap, HashSet};

use super::{count, json_text, query, transcript};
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
const LOOKUP_SHARE: usize = 64;

type CountedRow<'f> = dyn FnMut(&[Value], Vec<f64>) -> Result<()> + 'f;

pub(super) struct Found {
    pub head: i64,
    pub part: Option<i64>,
    pub rank: f64,
    pub words: Vec<usize>,
}

struct Match {
    part: i64,
    times: Vec<f64>,
}

struct Source {
    head: i64,
    damping: f64,
    times: Vec<f64>,
}

struct Holder {
    part: i64,
    head: i64,
    bytes: i64,
}

#[derive(Default)]
struct Session {
    score: f64,
    words: Vec<usize>,
}

struct Words<'a> {
    terms: Vec<(&'a str, f64)>,
    phrases: Vec<Phrase>,
    searchable: Vec<usize>,
}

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

fn arguments(params: &[Value], tables: usize, phrase: &str) -> Vec<Value> {
    (0..tables)
        .flat_map(|_| std::iter::once(phrase.into()).chain(params.iter().cloned()))
        .collect()
}

fn quoted(word: &str) -> String {
    format!("\"{}\"", word.replace('"', "\"\""))
}

impl<'a> Words<'a> {
    fn new(tx: &mut Tx<'_>, words: &[&'a str]) -> Result<Self> {
        let mut terms: Vec<(&str, f64)> = Vec::new();
        for word in words {
            match terms.iter_mut().find(|(known, _)| known == word) {
                Some((_, times)) => *times += 1.0,
                None => terms.push((word, 1.0)),
            }
        }
        let mut tokenizer = tx.tokenizer()?;
        let phrases = terms
            .iter()
            .map(|(word, _)| Phrase::new(tokenizer.as_mut(), word))
            .collect::<Result<Vec<_>>>()?;
        let searchable = |term: &usize| !phrases[*term].tokens.is_empty();
        let searchable = (0..terms.len()).filter(searchable).collect();
        Ok(Self {
            terms,
            phrases,
            searchable,
        })
    }

    fn any(&self) -> String {
        let words = self.searchable.iter();
        let words: Vec<String> = words.map(|term| quoted(self.terms[*term].0)).collect();
        words.join(" OR ")
    }

    fn times(&self, counts: Option<&Value>) -> Result<Vec<f64>> {
        let Some(Value::Blob(counts)) = counts else {
            return Err(invalid());
        };
        if counts.len() != 4 * self.searchable.len() {
            return Err(invalid());
        }
        let mut times = vec![0.0; self.terms.len()];
        for (term, count) in self.searchable.iter().zip(counts.as_chunks().0) {
            times[*term] = f64::from(u32::from_le_bytes(*count));
        }
        Ok(times)
    }

    fn matches(
        &self,
        tx: &mut Tx<'_>,
        tables: &[String],
        params: &[Value],
        phrase: &str,
        source: &dyn Fn(&str) -> String,
        visit: &mut CountedRow<'_>,
    ) -> Result<()> {
        if self.searchable.is_empty() {
            return Ok(());
        }
        for tables in tables.chunks(TABLES_PER_QUERY) {
            let branches: Vec<String> = tables.iter().map(|table| source(table)).collect();
            tx.query_each(
                &branches.join(" UNION ALL "),
                Params::Positional(&arguments(params, tables.len(), phrase)),
                &mut |_, row| {
                    visit(row, self.times(row.last())?)?;
                    Ok(true)
                },
            )?;
        }
        Ok(())
    }
}

struct Copies<'a> {
    filter: &'a ScopePredicate,
    tables: Vec<String>,
    sessions: HashMap<i64, i64>,
    unstored: i64,
    unstored_bytes: i64,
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
            unstored: 0,
            unstored_bytes: 0,
        };
        let key = super::evidence::COPIED_KEY;
        let mut unstored: HashMap<(String, String), Vec<(i64, i64)>> = HashMap::new();
        tx.query_each(
            &format!(
                "SELECT -ma.rowid,octet_length(ma.content),(SELECT t.rowid FROM session_transcripts t WHERE t.agent_id=ma.agent_id AND t.session_key={key} AND {}{}),ma.agent_id,{key} FROM memory_artifacts ma INDEXED BY idx_memory_artifacts_transcript_text WHERE 1=1{}",
                transcript::readable("t"),
                stored.sql,
                filter.sql
            ),
            Params::Positional(&[stored.params.clone(), filter.params.clone()].concat()),
            &mut |_, row| {
                let copy = integer(row, 0)?;
                match row.get(2) {
                    Some(Value::Integer(session)) => {
                        copies.sessions.insert(copy, *session);
                    }
                    _ => {
                        let key = |at: usize| row.get(at).and_then(Value::as_str);
                        let (Some(agent), Some(key)) = (key(3), key(4)) else {
                            return Err(invalid());
                        };
                        unstored
                            .entry((agent.into(), key.into()))
                            .or_default()
                            .push((copy, integer(row, 1)?));
                    }
                }
                Ok(true)
            },
        )?;
        for group in unstored.into_values() {
            let session = group
                .iter()
                .map(|(copy, _)| *copy)
                .min()
                .unwrap_or_default();
            let bytes = group
                .iter()
                .map(|(_, bytes)| *bytes)
                .max()
                .unwrap_or_default();
            copies.unstored_bytes += bytes;
            copies.unstored += 1;
            for (copy, _) in group {
                copies.sessions.insert(copy, session);
            }
        }
        if !copies.sessions.is_empty() {
            copies.tables = fts_tables(tx, FtsBase::MemoryArtifactsFts, scope)?;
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

fn whole_texts(
    tx: &mut Tx<'_>,
    tables: &[String],
    filter: &ScopePredicate,
    phrase: &str,
) -> Result<HashMap<i64, f64>> {
    let mut shares = HashMap::new();
    for tables in tables.chunks(TABLES_PER_QUERY) {
        let branches: Vec<String> = tables
            .iter()
            .map(|table| {
                format!(
                    "SELECT t.rowid,bm25({table})/bm25({table},1e100) FROM {table} CROSS JOIN session_transcripts t ON t.rowid={table}.rowid WHERE {table} MATCH ? AND t.turn_storage=0{}",
                    filter.sql
                )
            })
            .collect();
        tx.query_each(
            &branches.join(" UNION ALL "),
            Params::Positional(&arguments(&filter.params, tables.len(), phrase)),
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

fn turn_parts(tx: &mut Tx<'_>, tables: &[String], words: &Words<'_>) -> Result<Vec<Match>> {
    let mut found = Vec::new();
    let source = |table: &str| {
        format!("SELECT rowid,phrase_counts({table}) FROM {table} WHERE {table} MATCH ?")
    };
    words.matches(tx, tables, &[], &words.any(), &source, &mut |row, times| {
        let part = integer(row, 0)?;
        found.push(Match { part, times });
        Ok(())
    })?;
    Ok(found)
}

fn copied_texts(
    tx: &mut Tx<'_>,
    copies: &Copies<'_>,
    words: &Words<'_>,
    average_bytes: f64,
) -> Result<Vec<Source>> {
    let mut found = Vec::new();
    let source = |table: &str| {
        format!(
            "SELECT -ma.rowid,octet_length(ma.content),phrase_counts({table}) FROM {table} CROSS JOIN memory_artifacts ma ON ma.rowid={table}.rowid WHERE {table} MATCH ?{}",
            copies.filter.sql
        )
    };
    words.matches(
        tx,
        &copies.tables,
        &copies.filter.params,
        &format!("content : ({})", words.any()),
        &source,
        &mut |row, times| {
            found.push(Source {
                head: integer(row, 0)?,
                damping: damping(integer(row, 1)? as f64, average_bytes),
                times,
            });
            Ok(())
        },
    )?;
    Ok(found)
}

fn unindexed(
    tx: &mut Tx<'_>,
    filter: &ScopePredicate,
    words: &mut Words<'_>,
) -> Result<Vec<Match>> {
    let mut found = Vec::new();
    let source = format!(
        "FROM fts_shard_dirty d CROSS JOIN session_transcripts t ON t.rowid=-d.rowid CROSS JOIN session_transcript_turns p ON p.agent_id=t.agent_id AND p.session_key=t.session_key WHERE d.base='{TURNS_FTS}' AND d.rowid<0 AND t.turn_storage=1 AND (p.revision>t.turn_indexed_revision OR (p.revision=t.turn_indexed_revision AND p.id>t.turn_indexed_part)) AND {}{}",
        visible_turn_sql("p", "t"),
        filter.sql
    );
    let size = query(
        tx,
        &format!("SELECT sum(octet_length(p.content)) bytes {source}"),
        &filter.params,
    )?;
    let bytes = count(&size, "bytes");
    if bytes > MAX_UNINDEXED_BYTES {
        return Err(Error::Conflict("fts_shard_repair_pending".into()));
    }
    if bytes == 0 {
        return Ok(found);
    }
    let mut tokenizer = tx.tokenizer()?;
    let mut mention = |part: i64, text: &str| -> Result<()> {
        count_phrases(tokenizer.as_mut(), text, &mut words.phrases)?;
        let phrases = words.phrases.iter_mut();
        let times: Vec<f64> = phrases
            .map(|phrase| f64::from(std::mem::take(&mut phrase.times)))
            .collect();
        if times.iter().any(|times| *times > 0.0) {
            found.push(Match { part, times });
        }
        Ok(())
    };
    let mut cut_parts = Vec::new();
    tx.query_each(
        &format!("SELECT p.id,{} {source}", uncut_text_sql("p")),
        Params::Positional(&filter.params),
        &mut |_, row| {
            let part = integer(row, 0)?;
            match row.get(1) {
                Some(Value::Null) => cut_parts.push(part),
                text => mention(part, text.and_then(Value::as_str).ok_or_else(invalid)?)?,
            }
            Ok(true)
        },
    )?;
    for part in cut_parts {
        let text = whole_words(tx, part)?;
        mention(part, &text)?;
    }
    Ok(found)
}

fn visible_parts(
    tx: &mut Tx<'_>,
    filter: &ScopePredicate,
    matches: &[Match],
    turns: u64,
) -> Result<Vec<Holder>> {
    let mut visible = Vec::new();
    if matches.is_empty() {
        return Ok(visible);
    }
    let few = u64::try_from(matches.len() * LOOKUP_SHARE).is_ok_and(|parts| parts <= turns);
    let mut arguments = Vec::new();
    let source = if few {
        let parts: Vec<i64> = matches.iter().map(|found| found.part).collect();
        arguments.push(json_text(&parts)?);
        "json_each(?) wanted CROSS JOIN session_transcript_turns p ON p.id=wanted.value CROSS JOIN session_transcripts t"
    } else {
        "session_transcripts t CROSS JOIN session_transcript_turns p INDEXED BY idx_session_transcript_turns_revision"
    };
    arguments.extend(filter.params.iter().cloned());
    tx.query_each(
        &format!(
            "SELECT p.id,t.rowid,t.content_bytes FROM {source} ON p.agent_id=t.agent_id AND p.session_key=t.session_key WHERE t.turn_storage=1 AND {}{}",
            visible_turn_sql("p", "t"),
            filter.sql
        ),
        Params::Positional(&arguments),
        &mut |_, row| {
            visible.push(Holder {
                part: integer(row, 0)?,
                head: integer(row, 1)?,
                bytes: integer(row, 2)?,
            });
            Ok(true)
        },
    )?;
    visible.sort_unstable_by_key(|holder| holder.part);
    Ok(visible)
}

fn best_parts(
    matches: &[Match],
    holders: &[Option<usize>],
    sources: &[Source],
    weights: &[f64],
) -> HashMap<i64, i64> {
    let mut best: HashMap<i64, (f64, i64)> = HashMap::new();
    for (found, source) in matches.iter().zip(holders) {
        let Some(source) = source.map(|at| &sources[at]) else {
            continue;
        };
        let mut score = 0.0;
        for (times, weight) in found.times.iter().zip(weights) {
            if *times > 0.0 {
                score += weight * saturated(*times, source.damping);
            }
        }
        let known = best.entry(source.head).or_insert((score, found.part));
        if score > known.0 || (score == known.0 && found.part < known.1) {
            *known = (score, found.part);
        }
    }
    best.into_iter()
        .map(|(head, (_, part))| (head, part))
        .collect()
}

pub(super) fn rank(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    filter: &ScopePredicate,
    asked: &ScopePredicate,
    copies: Option<&ScopePredicate>,
    words: &[&str],
) -> Result<Vec<Found>> {
    let mut words = Words::new(tx, words)?;
    let turns = fts_tables(tx, FtsBase::SessionTranscriptTurnsFts, scope)?;
    let copies = copies
        .map(|copies| Copies::load(tx, scope, filter, copies))
        .transpose()?;
    let readable = query(
        tx,
        &format!(
            "SELECT count(*) sessions,sum({}) bytes,sum(t.turn_count) turns,sum(t.turn_storage=0) texts FROM session_transcripts t WHERE {}{}",
            transcript::bytes("t"),
            transcript::readable("t"),
            filter.sql
        ),
        &filter.params,
    )?;
    let texts = if count(&readable, "texts") > 0 {
        fts_tables(tx, FtsBase::SessionTranscriptsFts, scope)?
    } else {
        Vec::new()
    };
    let mut sessions = count(&readable, "sessions") as f64;
    let mut bytes = count(&readable, "bytes") as f64;
    if let Some(copies) = &copies {
        sessions += copies.unstored as f64;
        bytes += copies.unstored_bytes as f64;
    }
    let average_bytes = (bytes / sessions.max(1.0)).max(1.0);
    let mut matches = unindexed(tx, asked, &mut words)?;
    matches.append(&mut turn_parts(tx, &turns, &words)?);
    matches.sort_by_key(|found| found.part);
    matches.dedup_by_key(|found| found.part);
    let visible = visible_parts(tx, filter, &matches, count(&readable, "turns"))?;
    let mut sources: Vec<Source> = Vec::new();
    let mut places: HashMap<i64, usize> = HashMap::new();
    let mut holders = Vec::with_capacity(matches.len());
    let mut visible = visible.iter().peekable();
    for found in &matches {
        while visible.next_if(|holder| holder.part < found.part).is_some() {}
        let holder = visible.next_if(|holder| holder.part == found.part);
        holders.push(holder.map(|holder| {
            let place = *places.entry(holder.head).or_insert(sources.len());
            if place == sources.len() {
                sources.push(Source {
                    head: holder.head,
                    damping: damping(holder.bytes as f64, average_bytes),
                    times: vec![0.0; words.terms.len()],
                });
            }
            for (sum, times) in sources[place].times.iter_mut().zip(&found.times) {
                *sum += times;
            }
            place
        }));
    }
    if let Some(copies) = &copies {
        sources.append(&mut copied_texts(tx, copies, &words, average_bytes)?);
    }
    let mut found: HashMap<i64, Session> = HashMap::new();
    let mut weights = Vec::with_capacity(words.terms.len());
    for (term, (word, times)) in words.terms.iter().enumerate() {
        let shares = whole_texts(tx, &texts, filter, &quoted(word))?;
        let session = |head: i64| {
            let copied = copies
                .as_ref()
                .and_then(|copies| copies.sessions.get(&head));
            copied.copied().unwrap_or(head)
        };
        let holding = sources.iter().filter(|source| source.times[term] > 0.0);
        let holding: HashSet<i64> = holding
            .map(|source| source.head)
            .chain(shares.keys().copied())
            .map(session)
            .collect();
        let holding = holding.len() as f64;
        let idf = ((sessions - holding + 0.5) / (holding + 0.5))
            .ln()
            .max(MINIMUM_IDF);
        let weight = times * idf * (TERM_SATURATION + 1.0);
        weights.push(weight);
        let counted = sources
            .iter()
            .filter(|source| source.times[term] > 0.0)
            .map(|source| (source.head, saturated(source.times[term], source.damping)));
        for (head, share) in shares.into_iter().chain(counted) {
            let session = found.entry(head).or_default();
            session.score += weight * share;
            session.words.push(term);
        }
    }
    if let Some(copies) = &copies {
        copies.join_words(&mut found);
    }
    let parts = best_parts(&matches, &holders, &sources, &weights);
    Ok(found
        .into_iter()
        .map(|(head, session)| Found {
            head,
            rank: -session.score,
            words: session.words,
            part: parts.get(&head).copied(),
        })
        .collect())
}
