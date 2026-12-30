use serde::{Serialize, de::DeserializeOwned};

use crate::storage::RowVisitor;
use crate::{Changes, Connection, Error, Params, Result, Rows, Value};

#[path = "fts_writer.rs"]
mod fts_writer;

pub(crate) struct RepairTurn {
    limit: i64,
    used: i64,
    expired: Option<Box<dyn Fn() -> bool>>,
}

impl RepairTurn {
    pub(crate) fn rows(limit: i64) -> Self {
        Self {
            limit,
            used: 0,
            expired: None,
        }
    }

    pub(crate) fn new(tx: &Tx<'_>, limit: i64, budget: std::time::Duration) -> Result<Self> {
        Ok(Self {
            expired: Some(tx.conn.deadline(budget)?),
            ..Self::rows(limit)
        })
    }

    pub(crate) fn expired(&self) -> bool {
        self.expired.as_ref().is_some_and(|expired| expired())
    }

    pub(crate) fn remaining(&self) -> i64 {
        self.limit - self.used
    }

    pub(crate) fn has_work(&self) -> bool {
        self.remaining() > 0 && (self.used == 0 || !self.expired())
    }

    pub(crate) fn spend(&mut self, rows: i64) {
        self.used += rows;
    }

    pub(crate) fn take(&mut self) -> bool {
        if !self.has_work() {
            return false;
        }
        self.used += 1;
        true
    }
}

pub struct Tx<'c> {
    conn: &'c mut dyn Connection,
    validity: Option<crate::scope_cache::Validity>,
}

impl Tx<'_> {
    pub(crate) fn database_key(&self) -> Option<String> {
        self.conn.database_key().map(str::to_owned)
    }

    pub(crate) fn track_validity(
        &mut self,
        validity: Option<crate::scope_cache::Validity>,
    ) -> Option<crate::scope_cache::Validity> {
        std::mem::replace(&mut self.validity, validity)
    }

    pub(crate) fn observe_expiry(
        &mut self,
        at: chrono::DateTime<chrono::FixedOffset>,
        expired: bool,
    ) {
        if let Some(validity) = &mut self.validity {
            validity.observe(at, expired);
        }
    }

    pub fn integrity_check(
        &mut self,
        mode: &crate::maintenance_contract::IntegrityCheckMode,
        table: Option<&str>,
        budget: &crate::maintenance_contract::MaintenanceBudget,
    ) -> Result<crate::maintenance_contract::IntegrityCheckResponse> {
        budget.validate_check(mode)?;
        self.conn.integrity_check(mode, table, budget)
    }

    pub fn with_maintenance_budget<R>(
        &mut self,
        budget: &crate::maintenance_contract::MaintenanceBudget,
        f: impl FnOnce(&mut Self) -> Result<R>,
    ) -> Result<R> {
        self.conn.begin_maintenance_budget(budget)?;
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(self)));
        let cleanup = self.conn.end_maintenance_budget();
        match result {
            Ok(result) => {
                cleanup?;
                result
            }
            Err(panic) => std::panic::resume_unwind(panic),
        }
    }

    pub(crate) fn has_maintenance_headroom(&self) -> bool {
        self.conn.has_maintenance_headroom()
    }

    pub fn database_metrics(&mut self) -> Result<(u64, u64)> {
        let mut metric = |name: &str| -> Result<u64> {
            self.conn
                .query(&format!("PRAGMA {name}"), Params::None)?
                .first(name)
                .and_then(Value::as_i64)
                .and_then(|v| u64::try_from(v).ok())
                .ok_or_else(|| Error::Invalid("Invalid database metric".into()))
        };
        let pages = metric("page_count")?;
        let bytes = pages
            .checked_mul(metric("page_size")?)
            .ok_or_else(|| Error::Invalid("Database metric overflow".into()))?;
        Ok((pages, bytes))
    }

    pub fn schema_version(&mut self) -> Result<i64> {
        self.conn
            .query("PRAGMA schema_version", Params::None)?
            .first("schema_version")
            .and_then(Value::as_i64)
            .ok_or_else(|| Error::Invalid("Missing schema version".into()))
    }

    pub fn user_version(&mut self) -> Result<i64> {
        self.conn
            .query("PRAGMA user_version", Params::None)?
            .first("user_version")
            .and_then(Value::as_i64)
            .ok_or_else(|| Error::Invalid("Missing user version".into()))
    }

    pub fn table_columns(&mut self, table: &str) -> Result<Rows> {
        let rows = self.conn.query(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name=?",
            Params::Positional(&[Value::from(table)]),
        )?;
        let name = rows
            .first("name")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Invalid("Table is not in the core catalog".into()))?;
        self.conn.query(
            &format!("PRAGMA table_xinfo(\"{}\")", name.replace('"', "\"\"")),
            Params::None,
        )
    }

    pub fn offline_store(
        &mut self,
        op: &str,
        request: &crate::offline_store::OfflineStoreRequest,
    ) -> Result<serde_json::Value> {
        crate::offline_store::apply(self, op, request)
    }

    pub(crate) fn offline_compartment(
        &mut self,
        agent: &str,
        memory: &str,
        source: Option<&str>,
        now: &str,
    ) -> Result<Option<i64>> {
        crate::compartments::compartment_for_write(
            self.conn,
            &crate::compartments::CompartmentWriteScope {
                agent_id: agent,
                memory_id: Some(memory),
                source_id: source,
                session_key: None,
                parent_compartment: None,
                principal_user_id: None,
            },
            now,
        )
    }
    pub fn shard(
        &mut self,
        op: &str,
        request: &crate::shard_ops::Request,
    ) -> Result<serde_json::Value> {
        crate::shard_ops::apply(self, op, request)
    }
    pub fn vector_state(&mut self, projection: &str) -> Result<serde_json::Value> {
        crate::shard_ops::vector_state(self, projection)
    }

    pub(crate) fn portable_compartment(
        &mut self,
        scope: &crate::compartments::CompartmentWriteScope<'_>,
        now: &str,
    ) -> Result<Option<i64>> {
        crate::compartments::compartment_for_write(self.conn, scope, now)
    }

    pub(crate) fn sync_portable_embedding(
        &mut self,
        input: &crate::compartments::EmbeddingProjection<'_>,
    ) -> Result<u64> {
        crate::compartments::sync_embedding_compartment(self.conn, input)
    }

    pub(crate) fn compartment_for(&mut self, labels: &[String], now: &str) -> Result<Option<i64>> {
        crate::compartments::compartment_for(self.conn, labels, now)
    }

    pub(crate) fn backfill_evidence_citations(&mut self) -> Result<()> {
        crate::migrations::backfill_evidence_citations(self.conn)
    }

    pub(crate) fn removals_pending(&mut self) -> Result<bool> {
        Ok(!self
            .conn
            .query(&crate::read_scope::removals_pending_sql(), Params::None)?
            .rows
            .is_empty())
    }

    pub(crate) fn prepare_vector_writer(&mut self, base: &str, store: &str) -> Result<bool> {
        crate::compartments::prepare_vector_admission_writer(self.conn, base, store, true)
    }

    pub(crate) fn prepare_fts_writer(&mut self) -> Result<()> {
        fts_writer::prepare(self)
    }

    pub(crate) fn repair_fts_writer(&mut self, base: &str) -> Result<crate::shard_ops::Step> {
        fts_writer::repair(self, base)
    }

    pub(crate) fn trial<R>(
        &mut self,
        f: impl FnOnce(&mut Tx<'_>) -> Result<R>,
    ) -> Result<Result<R>> {
        self.conn.execute_batch("SAVEPOINT core_trial")?;
        let outcome = f(self);
        self.conn
            .execute_batch("ROLLBACK TO core_trial; RELEASE core_trial")?;
        Ok(outcome)
    }

    pub fn execute(&mut self, sql: &str, params: Params<'_>) -> Result<Changes> {
        operation_sql(sql)?;
        self.conn.execute(sql, params)
    }

    pub fn query(&mut self, sql: &str, params: Params<'_>) -> Result<Rows> {
        operation_sql(sql)?;
        self.conn.query(sql, params)
    }

    pub(crate) fn tokenizer(&mut self) -> Result<Box<dyn crate::Tokenizer>> {
        self.conn.tokenizer()
    }

    pub fn query_each(
        &mut self,
        sql: &str,
        params: Params<'_>,
        visit: &mut RowVisitor<'_>,
    ) -> Result<()> {
        operation_sql(sql)?;
        self.conn.query_each(sql, params, visit)
    }
}

fn operation_sql(sql: &str) -> Result<()> {
    let verb = sql
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    match verb.as_str() {
        "SELECT" | "WITH" | "INSERT" | "UPDATE" | "DELETE" | "REPLACE" | "CREATE" | "DROP"
        | "ALTER" | "ANALYZE" | "REINDEX" | "EXPLAIN" => Ok(()),
        _ => Err(Error::Invalid(
            "transaction and connection control belong to the executor".into(),
        )),
    }
}

struct Transaction<'c> {
    conn: &'c mut dyn Connection,
    finished: bool,
}

impl Drop for Transaction<'_> {
    fn drop(&mut self) {
        if !self.finished && !self.conn.is_autocommit() {
            let _ = self.conn.execute_batch("ROLLBACK");
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum TransactionMode {
    Read,
    Write,
    ImportOpen,
    ImportChunk,
    ImportCommit,
}

pub(crate) fn transaction<R>(
    conn: &mut dyn Connection,
    mode: TransactionMode,
    f: impl FnOnce(&mut dyn Connection) -> Result<R>,
) -> Result<R> {
    let continuation = matches!(
        mode,
        TransactionMode::ImportChunk | TransactionMode::ImportCommit
    );
    if conn.is_autocommit() == continuation {
        return Err(Error::Invalid("invalid core transaction state".into()));
    }
    if !continuation {
        conn.transition(if mode == TransactionMode::Read {
            "BEGIN"
        } else {
            "BEGIN IMMEDIATE"
        })?;
    }
    let mut tx = Transaction {
        conn,
        finished: false,
    };
    let result = f(tx.conn).and_then(|value| {
        match mode {
            TransactionMode::ImportOpen | TransactionMode::ImportChunk => {}
            _ => tx.conn.transition("COMMIT")?,
        }
        Ok(value)
    });
    match result {
        Ok(value) => {
            tx.finished = true;
            Ok(value)
        }
        Err(cause) => {
            if tx.conn.is_autocommit() {
                tx.finished = true;
                return Err(cause);
            }
            match tx.conn.execute_batch("ROLLBACK") {
                Ok(()) => {
                    tx.finished = true;
                    Err(cause)
                }
                Err(rollback) => Err(Error::Rollback {
                    cause: Box::new(cause),
                    rollback: Box::new(rollback),
                }),
            }
        }
    }
}

pub fn run_write<R: Serialize + DeserializeOwned>(
    conn: &mut dyn Connection,
    epoch: u64,
    request_id: Option<&str>,
    op: &str,
    fingerprint: &str,
    now: &str,
    f: impl FnOnce(&mut Tx<'_>) -> Result<R>,
) -> Result<R> {
    run_authorized_write(conn, epoch, request_id, op, fingerprint, now, |_| Ok(()), f)
}

#[allow(clippy::too_many_arguments)]
pub fn run_authorized_write<R: Serialize + DeserializeOwned>(
    conn: &mut dyn Connection,
    epoch: u64,
    request_id: Option<&str>,
    op: &str,
    fingerprint: &str,
    now: &str,
    authorize: impl FnOnce(&mut Tx<'_>) -> Result<()>,
    f: impl FnOnce(&mut Tx<'_>) -> Result<R>,
) -> Result<R> {
    run_permitted_write(
        conn,
        epoch,
        request_id,
        op,
        fingerprint,
        now,
        authorize,
        |_, (), result| Ok(result),
        |tx, ()| f(tx).map(WriteResult::Reply),
    )
}

pub enum WriteResult<R> {
    Reply(R),
    Separate { reply: R, receipt: R },
    Unrecorded(R),
}

#[allow(clippy::too_many_arguments)]
pub fn run_permitted_write<A, R: Serialize + DeserializeOwned>(
    conn: &mut dyn Connection,
    epoch: u64,
    request_id: Option<&str>,
    op: &str,
    fingerprint: &str,
    now: &str,
    authorize: impl FnOnce(&mut Tx<'_>) -> Result<A>,
    replay: impl FnOnce(&mut Tx<'_>, A, R) -> Result<R>,
    f: impl FnOnce(&mut Tx<'_>, A) -> Result<WriteResult<R>>,
) -> Result<R> {
    if op.is_empty() || request_id.is_some_and(str::is_empty) {
        return Err(Error::Invalid(
            "operation and request id must not be empty".into(),
        ));
    }
    let (now, cutoff) = receipt_window(now)?;
    let mode = match op {
        "offline.importOpen" => TransactionMode::ImportOpen,
        "offline.importChunk" if !conn.is_autocommit() => TransactionMode::ImportChunk,
        "offline.importCommit" if !conn.is_autocommit() => TransactionMode::ImportCommit,
        _ => TransactionMode::Write,
    };
    transaction(conn, mode, |conn| {
        crate::ordering::check_epoch(conn, epoch)?;
        let permit = authorize(&mut Tx {
            conn,
            validity: None,
        })?;
        conn.execute(
            "DELETE FROM core_request_results WHERE request_id IN (SELECT request_id FROM core_request_results WHERE committed_at <= ? ORDER BY committed_at LIMIT 256)",
            Params::Positional(&[Value::from(cutoff.as_str())]),
        )?;
        if let Some(id) = request_id {
            conn.execute(
                "DELETE FROM core_request_results WHERE request_id = ? AND committed_at <= ?",
                Params::Positional(&[Value::from(id), Value::from(cutoff.as_str())]),
            )?;
        }
        if let Some(id) = request_id
            && let Some(result) = recorded(
                &mut Tx {
                    conn,
                    validity: None,
                },
                id,
                op,
                fingerprint,
                &cutoff,
            )?
        {
            return replay(
                &mut Tx {
                    conn,
                    validity: None,
                },
                permit,
                result,
            );
        }
        let result = f(
            &mut Tx {
                conn,
                validity: None,
            },
            permit,
        )?;
        let (reply, receipt) = match result {
            WriteResult::Reply(reply) => (reply, None),
            WriteResult::Separate { reply, receipt } => (reply, Some(receipt)),
            WriteResult::Unrecorded(reply) => return Ok(reply),
        };
        if let Some(id) = request_id {
            let epoch = i64::try_from(epoch).map_err(|e| Error::Invalid(e.to_string()))?;
            store_reply(
                &mut Tx {
                    conn,
                    validity: None,
                },
                id,
                op,
                fingerprint,
                epoch,
                &now,
                receipt.as_ref().unwrap_or(&reply),
            )?;
        }
        Ok(reply)
    })
}

impl Tx<'_> {
    pub(crate) fn kept_reply<R: DeserializeOwned>(
        &mut self,
        id: &str,
        op: &str,
        fingerprint: &str,
        now: &str,
    ) -> Result<Option<R>> {
        let (_, cutoff) = receipt_window(now)?;
        recorded(self, id, op, fingerprint, &cutoff)
    }

    pub(crate) fn keep_reply<R: Serialize>(
        &mut self,
        id: &str,
        op: &str,
        fingerprint: &str,
        now: &str,
        reply: &R,
    ) -> Result<()> {
        let (now, _) = receipt_window(now)?;
        let epoch = self
            .query("SELECT epoch FROM core_owner WHERE id=1", Params::None)?
            .first("epoch")
            .and_then(Value::as_i64)
            .ok_or(Error::AuthorityChanged)?;
        store_reply(self, id, op, fingerprint, epoch, &now, reply)
    }
}

fn store_reply<R: Serialize>(
    tx: &mut Tx<'_>,
    id: &str,
    op: &str,
    fingerprint: &str,
    epoch: i64,
    now: &str,
    reply: &R,
) -> Result<()> {
    let encoded = rmp_serde::to_vec_named(reply).map_err(|e| Error::Invalid(e.to_string()))?;
    tx.execute(
        "INSERT INTO core_request_results(request_id, op, fingerprint, result, epoch, committed_at) VALUES(?, ?, ?, ?, ?, ?)",
        Params::Positional(&[id.into(), op.into(), fingerprint.into(), Value::Blob(encoded), epoch.into(), now.into()]),
    )?;
    Ok(())
}

fn receipt_window(now: &str) -> Result<(String, String)> {
    let timestamp = chrono::DateTime::parse_from_rfc3339(now)
        .map_err(|e| Error::Invalid(e.to_string()))?
        .with_timezone(&chrono::Utc);
    let text =
        |at: chrono::DateTime<chrono::Utc>| at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    Ok((
        text(timestamp),
        text(timestamp - chrono::Duration::hours(1)),
    ))
}

fn recorded<R: DeserializeOwned>(
    tx: &mut Tx<'_>,
    id: &str,
    op: &str,
    fingerprint: &str,
    cutoff: &str,
) -> Result<Option<R>> {
    let rows = tx.query(
        "SELECT op, fingerprint, result FROM core_request_results WHERE request_id = ? AND committed_at > ?",
        Params::Positional(&[Value::from(id), Value::from(cutoff)]),
    )?;
    if rows.is_empty() {
        return Ok(None);
    }
    let stored_op = rows
        .first("op")
        .and_then(Value::as_str)
        .ok_or_else(|| Error::Invalid("invalid replay operation".into()))?;
    if stored_op != op || rows.first("fingerprint").and_then(Value::as_str) != Some(fingerprint) {
        return Err(Error::RequestIdConflict {
            request_id: id.into(),
            stored_op: stored_op.into(),
            op: op.into(),
        });
    }
    let Some(Value::Blob(encoded)) = rows.first("result") else {
        return Err(Error::Invalid("invalid replay result".into()));
    };
    rmp_serde::from_slice(encoded)
        .map(Some)
        .map_err(|e| Error::Invalid(e.to_string()))
}

pub fn replay<R: DeserializeOwned>(
    tx: &mut Tx<'_>,
    epoch: u64,
    request_id: &str,
    op: &str,
    fingerprint: &str,
    now: &str,
) -> Result<Option<R>> {
    let (_, cutoff) = receipt_window(now)?;
    crate::ordering::check_epoch(tx.conn, epoch)?;
    recorded(tx, request_id, op, fingerprint, &cutoff)
}

pub fn on_connection<R>(
    conn: &mut dyn Connection,
    write: bool,
    f: impl FnOnce(&mut Tx<'_>) -> Result<R>,
) -> Result<R> {
    match (conn.is_autocommit(), write) {
        (false, _) => f(&mut Tx {
            conn,
            validity: None,
        }),
        (true, false) => run_read(conn, f),
        (true, true) => transaction(conn, TransactionMode::Write, |conn| {
            f(&mut Tx {
                conn,
                validity: None,
            })
        }),
    }
}

struct ReadPolicy<'c> {
    conn: &'c mut dyn Connection,
    restore: bool,
}

impl Drop for ReadPolicy<'_> {
    fn drop(&mut self) {
        if self.restore {
            let _ = self.conn.execute_batch("PRAGMA query_only = OFF");
        }
    }
}

pub fn run_read<R>(
    conn: &mut dyn Connection,
    f: impl FnOnce(&mut Tx<'_>) -> Result<R>,
) -> Result<R> {
    if !conn.is_autocommit() {
        if conn.read_guard() != Some(true)
            && conn
                .query("PRAGMA query_only", Params::None)?
                .first("query_only")
                .and_then(Value::as_i64)
                != Some(1)
        {
            return Err(Error::Invalid("nested core transaction".into()));
        }
        return f(&mut Tx {
            conn,
            validity: None,
        });
    }
    let policy = conn.query("PRAGMA query_only", Params::None)?;
    let restore = match policy.first("query_only").and_then(Value::as_i64) {
        Some(0) => true,
        Some(1) => false,
        _ => return Err(Error::Invalid("invalid query_only policy".into())),
    };
    if restore && conn.read_guard() == Some(false) && conn.holds_write_transaction() == Some(false)
    {
        conn.set_read_guard(true);
        let guard = ReadGuard { conn };
        return transaction(guard.conn, TransactionMode::Read, |conn| {
            let value = f(&mut Tx {
                conn,
                validity: None,
            })?;
            if conn.holds_write_transaction() != Some(false) {
                return Err(Error::Invalid("read operation attempted a write".into()));
            }
            Ok(value)
        });
    }
    if restore {
        conn.execute_batch("PRAGMA query_only = ON")?;
    }
    let mut policy = ReadPolicy { conn, restore };
    let result = transaction(policy.conn, TransactionMode::Read, |conn| {
        f(&mut Tx {
            conn,
            validity: None,
        })
    });
    if policy.restore {
        policy.conn.execute_batch("PRAGMA query_only = OFF")?;
        policy.restore = false;
    }
    result
}

struct ReadGuard<'c> {
    conn: &'c mut dyn Connection,
}

impl Drop for ReadGuard<'_> {
    fn drop(&mut self) {
        self.conn.set_read_guard(false);
    }
}
