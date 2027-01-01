use super::evidence::Evidence;
use super::*;
use crate::Params;
use crate::executor::Tx;
use crate::isolation_contract::RequestedReach;
use crate::isolation_scope::{ReadScope, resolve_scope_in_tx};
use crate::read_scope::{ScopeColumns, ScopeKind, ScopePredicate, scope_kind_sql};
use std::collections::HashSet;

const MAX_PAGE: u32 = 1_000;

fn item_kind(id: &str) -> &'static str {
    match id.split(':').next() {
        Some("source-chunk") => "source_chunk",
        Some("native-artifact") => "native_artifact",
        Some("transcript") => "transcript",
        Some("summary") => "summary",
        Some("constructed") => "constructed",
        _ => "memory",
    }
}

fn event_scope(scope: &ReadScope, kind: ScopeKind) -> Result<ScopePredicate> {
    scope_kind_sql(
        "e",
        scope,
        kind,
        &ScopeColumns {
            memory: Some(Some("item_id")),
            session: Some(Some("session_key")),
            source: Some(None),
            ..ScopeColumns::default()
        },
    )
}

fn current_epoch(tx: &mut Tx<'_>, session_key: &str, agent_id: &str) -> Result<i64> {
    tx.query(
        "SELECT COALESCE(MAX(context_epoch),0) AS epoch FROM session_context_epochs WHERE session_key=? AND agent_id=?",
        Params::Positional(&[session_key.into(), agent_id.into()]),
    )?
    .first("epoch")
    .and_then(Value::as_i64)
    .ok_or_else(|| Error::Invalid("Invalid recall epoch".into()))
}

fn epoch_number(epoch: i64) -> Result<u64> {
    u64::try_from(epoch).map_err(|_| Error::Invalid("Invalid recall epoch".into()))
}

fn delivered(
    tx: &mut Tx<'_>,
    scope: &ReadScope,
    agent_id: &str,
    session_key: &str,
    epoch: i64,
    ids: &[&str],
) -> Result<HashSet<String>> {
    let own = scope.with_reach(RequestedReach::Own {
        agent_id: agent_id.into(),
    });
    let visible = event_scope(&own, ScopeKind::Derived)?;
    let wanted: Vec<_> = ids.iter().map(|id| (item_kind(id), id)).collect();
    let mut args = vec![
        session_key.into(),
        agent_id.into(),
        epoch.into(),
        json(&wanted)?,
    ];
    args.extend(visible.params);
    let rows = tx.query(
        &format!(
            "SELECT e.item_id FROM json_each(?4) w CROSS JOIN session_recall_events e
             ON e.session_key=?1 AND e.agent_id=?2 AND e.context_epoch=?3
              AND e.item_kind=json_extract(w.value,'$[0]') AND e.item_id=json_extract(w.value,'$[1]')
             WHERE 1{}",
            visible.sql
        ),
        Params::Positional(&args),
    )?;
    Ok(item_ids(&rows))
}

fn item_ids<T: FromIterator<String>>(rows: &crate::Rows) -> T {
    (0..rows.len())
        .filter_map(|row| rows.value(row, "item_id").and_then(Value::as_str))
        .map(str::to_owned)
        .collect()
}

struct Partition {
    fresh: Vec<usize>,
    repeated: Vec<usize>,
    duplicates: usize,
}

impl Partition {
    fn selection(self, epoch: i64, include_recalled: bool) -> Result<RecallSelection> {
        let context_epoch = epoch_number(epoch)?;
        if !include_recalled {
            return Ok(RecallSelection {
                context_epoch,
                accepted: indexes(&self.fresh),
                repeated: Vec::new(),
                suppressed: (self.duplicates + self.repeated.len()) as u32,
            });
        }
        let mut accepted = [self.fresh, self.repeated.clone()].concat();
        accepted.sort_unstable();
        Ok(RecallSelection {
            context_epoch,
            accepted: indexes(&accepted),
            repeated: indexes(&self.repeated),
            suppressed: 0,
        })
    }
}

fn partition(ids: &[&str], delivered: &HashSet<String>) -> Partition {
    let mut seen = HashSet::new();
    let mut split = Partition {
        fresh: Vec::new(),
        repeated: Vec::new(),
        duplicates: 0,
    };
    for (index, id) in ids.iter().enumerate() {
        if !seen.insert(*id) {
            split.duplicates += 1;
        } else if delivered.contains(*id) {
            split.repeated.push(index);
        } else {
            split.fresh.push(index);
        }
    }
    split
}

fn indexes(values: &[usize]) -> Vec<u32> {
    values.iter().map(|value| *value as u32).collect()
}

pub(super) fn authorize_claim(
    _tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &ClaimRecallPayload,
) -> Result<()> {
    agent(permit)?;
    validate(Some(&input.session_key), input.items.len())?;
    if input
        .prompt_budget
        .as_ref()
        .is_some_and(|budget| budget.lines.len() != input.items.len())
    {
        return Err(Error::Invalid(
            "A prompt budget needs one line per recall item".into(),
        ));
    }
    Ok(())
}

pub(super) fn claim(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &ClaimRecallPayload,
) -> Result<RecallSelection> {
    let agent_id = agent(permit)?;
    let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
    let scope = resolve_scope_in_tx(tx, authority, &input.reader)?;
    let ids: Vec<&str> = input.items.iter().map(|item| item.id.as_str()).collect();
    let epoch = current_epoch(tx, &input.session_key, agent_id)?;
    let known = delivered(tx, &scope, agent_id, &input.session_key, epoch, &ids)?;
    let mut split = partition(&ids, &known);
    if let Some(budget) = &input.prompt_budget {
        split.fresh = budget::select(budget, &split.fresh);
    }
    let claimed: Vec<RecallItem> = split
        .fresh
        .iter()
        .map(|&index| input.items[index].clone())
        .collect();
    record(tx, permit, input, epoch, &claimed)?;
    split.selection(epoch, input.include_recalled)
}

fn record(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &ClaimRecallPayload,
    epoch: i64,
    items: &[RecallItem],
) -> Result<()> {
    if items.is_empty() {
        return Ok(());
    }
    let agent_id = agent(permit)?;
    let evidence = Evidence::resolve(tx, agent_id, Some(&input.session_key), items)?;
    for item in items {
        let id = item.id.as_str();
        let compartment = evidence.compartment(tx, &[id], permit.now())?;
        let event = tx.query(
            "INSERT INTO session_recall_events(session_key,agent_id,context_epoch,item_kind,item_id,surface,mode,score,source,created_at,compartment_id)
             VALUES(?,?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(session_key,agent_id,context_epoch,item_kind,item_id) DO UPDATE SET
              surface=excluded.surface,mode=excluded.mode,score=excluded.score,source=excluded.source,
              created_at=excluded.created_at,compartment_id=excluded.compartment_id
             RETURNING json_array(session_key,context_epoch,item_kind,item_id) AS citation_key",
            Params::Positional(&[
                input.session_key.as_str().into(),
                agent_id.into(),
                epoch.into(),
                item_kind(id).into(),
                id.into(),
                input.surface.as_str().into(),
                input.mode.as_str().into(),
                item.score.into(),
                item.source.as_deref().into(),
                permit.now().into(),
                compartment.into(),
            ]),
        )?;
        let key = event
            .first("citation_key")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Invalid("Recall event citation key missing".into()))?;
        evidence.cite(tx, agent_id, key, &[id])?;
    }
    Ok(())
}

pub(super) fn authorize_check(
    _tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &CheckRecallPayload,
) -> Result<()> {
    agent(permit)?;
    validate(Some(&input.session_key), input.item_ids.len())
}

pub(super) fn check(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &CheckRecallPayload,
) -> Result<RecallSelection> {
    let agent_id = agent(permit)?;
    let scope = permit.reader().ok_or(Error::AuthorityChanged)?;
    let ids: Vec<&str> = input.item_ids.iter().map(String::as_str).collect();
    let epoch = current_epoch(tx, &input.session_key, agent_id)?;
    let known = delivered(tx, scope, agent_id, &input.session_key, epoch, &ids)?;
    partition(&ids, &known).selection(epoch, input.include_recalled)
}

pub(super) fn authorize_read(
    _tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &ReadRecallLedgerPayload,
) -> Result<()> {
    agent(permit)?;
    validate(Some(&input.session_key), 0)?;
    if !(1..=MAX_PAGE).contains(&input.limit) {
        return Err(Error::LimitExceeded("Invalid recall ledger page".into()));
    }
    Ok(())
}

pub(super) fn read(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &ReadRecallLedgerPayload,
) -> Result<RecallLedgerPage> {
    let agent_id = agent(permit)?;
    let scope = permit
        .reader()
        .ok_or(Error::AuthorityChanged)?
        .with_reach(RequestedReach::All)
        .without_projects();
    let visible = event_scope(&scope, ScopeKind::Evidence)?;
    let epoch = current_epoch(tx, &input.session_key, agent_id)?;
    let before = input
        .before
        .map_or(Ok(i64::MAX), i64::try_from)
        .map_err(|_| Error::Invalid("Invalid recall ledger cursor".into()))?;
    let mut args = vec![
        input.session_key.as_str().into(),
        agent_id.into(),
        epoch.into(),
        i64::from(input.limit).into(),
        before.into(),
    ];
    args.extend(visible.params);
    let rows = tx.query(
        &format!(
            "SELECT e.rowid AS cursor,e.item_id FROM session_recall_events e
             WHERE e.session_key=?1 AND e.agent_id=?2 AND e.context_epoch=?3 AND e.rowid<?5{}
             ORDER BY e.rowid DESC LIMIT ?4",
            visible.sql
        ),
        Params::Positional(&args),
    )?;
    let next_cursor = (rows.len() == input.limit as usize)
        .then(|| rows.value(rows.len() - 1, "cursor").and_then(Value::as_i64))
        .flatten()
        .and_then(|cursor| u64::try_from(cursor).ok());
    Ok(RecallLedgerPage {
        item_ids: item_ids(&rows),
        next_cursor,
    })
}

pub(super) fn authorize_epoch(
    _tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &AdvanceRecallEpochPayload,
) -> Result<()> {
    agent(permit)?;
    validate(Some(&input.session_key), 0)
}

pub(super) fn advance_epoch(
    tx: &mut Tx<'_>,
    permit: &Permit<'_>,
    input: &AdvanceRecallEpochPayload,
) -> Result<RecallEpoch> {
    let agent_id = agent(permit)?;
    let epoch = current_epoch(tx, &input.session_key, agent_id)? + 1;
    tx.execute(
        "INSERT INTO session_context_epochs(session_key,agent_id,context_epoch,reason,source_ref,created_at) VALUES(?,?,?,?,?,?)",
        Params::Positional(&[
            input.session_key.as_str().into(),
            agent_id.into(),
            epoch.into(),
            input.reason.as_str().into(),
            input.source_ref.as_deref().into(),
            permit.now().into(),
        ]),
    )?;
    Ok(RecallEpoch {
        context_epoch: epoch_number(epoch)?,
    })
}
