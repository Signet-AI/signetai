use crate::{
    Error, Params, Result, Rows, Value,
    executor::Tx,
    integrity_index::{self, ChunkState, IndexRepair, IntegrityFinding},
    maintenance_contract::*,
};

const TABLE: &str = "db_integrity_checkpoints";
const ENVELOPE_PREFIX: char = '\0';
const ENVELOPE_VERSION: u32 = 2;
const MAX_FINDING_MESSAGES: usize = 16;
const MAX_CARRIED_FINDINGS: usize = 64;
const TELEMETRY_CURSOR: &str = "\u{ffff}:telemetry_integrity";
const CATALOG: &str = "SELECT name, type, sql, rootpage, name || ':' || type AS cursor FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name <> 'db_integrity_checkpoints' AND NOT (type = 'table' AND name = 'telemetry_events') AND type IN ('table','index','view','trigger')";

#[derive(serde::Serialize, serde::Deserialize)]
struct SweepEnvelope {
    version: u32,
    cursor: String,
    unverified: Vec<String>,
    findings: Vec<IntegrityFinding>,
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum StoredEnvelope {
    Coverage(String, Vec<String>),
    Sweep(SweepEnvelope),
}

fn stage(error: Error, name: &str) -> Error {
    match error {
        Error::Sqlite { code, message } => Error::Sqlite {
            code,
            message: format!("Integrity {name}: {message}"),
        },
        error => error,
    }
}

fn key(value: &str) -> Result<()> {
    if value.is_empty()
        || value.len() > 200
        || !value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c))
    {
        return Err(Error::Invalid("invalid integrity checkpoint key".into()));
    }
    Ok(())
}

fn identifier(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

fn number(rows: &Rows, name: &str) -> Result<u64> {
    rows.first(name)
        .and_then(Value::as_i64)
        .and_then(|n| n.try_into().ok())
        .ok_or_else(|| Error::Invalid(format!("Invalid checkpoint {name}")))
}

fn text(rows: &Rows, name: &str) -> Result<String> {
    rows.first(name)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| Error::Invalid(format!("Invalid checkpoint {name}")))
}

fn status_text(status: &IntegrityCheckpointStatus) -> Result<String> {
    serde_json::to_value(status)
        .map_err(|e| Error::Invalid(e.to_string()))?
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| Error::Invalid("Invalid checkpoint status".into()))
}

fn read(tx: &mut Tx<'_>, checkpoint_key: &str) -> Result<Option<IntegrityCheckpoint>> {
    key(checkpoint_key)?;
    if tx
        .query(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name=?",
            Params::Positional(&[TABLE.into()]),
        )?
        .is_empty()
    {
        return Ok(None);
    }
    let rows = tx.query("SELECT cursor, checked_tables, failed_tables, skipped_objects, scanned_objects, object_cursor, CAST(object_rowid AS TEXT) AS object_rowid, pages_checked, bytes_checked, attempt_count, schema_version, status, updated_at FROM db_integrity_checkpoints WHERE checkpoint_key=?", Params::Positional(&[checkpoint_key.into()]))?;
    if rows.is_empty() {
        return Ok(None);
    }
    let status = serde_json::from_value(serde_json::Value::String(text(&rows, "status")?))
        .map_err(|e| Error::Invalid(e.to_string()))?;
    let stored_cursor = text(&rows, "object_cursor")?;
    let (object_cursor, unverified_indexes, needs_integrity_check) = match stored_cursor
        .strip_prefix(ENVELOPE_PREFIX)
    {
        None => (stored_cursor, Vec::new(), Vec::new()),
        Some(encoded) => match serde_json::from_str(encoded) {
            Ok(StoredEnvelope::Coverage(cursor, unverified)) => (cursor, unverified, Vec::new()),
            Ok(StoredEnvelope::Sweep(sweep)) if sweep.version == ENVELOPE_VERSION => {
                (sweep.cursor, sweep.unverified, sweep.findings)
            }
            _ => return Err(Error::Invalid("Invalid integrity sweep checkpoint".into())),
        },
    };
    Ok(Some(IntegrityCheckpoint {
        checkpoint_key: checkpoint_key.into(),
        cursor: text(&rows, "cursor")?,
        checked_tables: number(&rows, "checked_tables")?,
        failed_tables: number(&rows, "failed_tables")?,
        skipped_tables: number(&rows, "skipped_objects")?,
        scanned_tables: number(&rows, "scanned_objects")?,
        object_cursor,
        unverified_indexes,
        needs_integrity_check,
        object_rowid: rows
            .first("object_rowid")
            .and_then(Value::as_str)
            .map(str::to_owned),
        pages_checked: number(&rows, "pages_checked")?,
        bytes_checked: number(&rows, "bytes_checked")?,
        attempt_count: number(&rows, "attempt_count")?
            .try_into()
            .map_err(|_| Error::Invalid("Checkpoint attempts overflow".into()))?,
        schema_version: rows
            .first("schema_version")
            .and_then(Value::as_i64)
            .ok_or_else(|| Error::Invalid("Invalid checkpoint schema".into()))?,
        status,
        updated_at: text(&rows, "updated_at")?,
    }))
}

fn ensure(tx: &mut Tx<'_>, checkpoint_key: &str, now: &str) -> Result<IntegrityCheckpoint> {
    key(checkpoint_key)?;
    tx.execute(
        "INSERT OR IGNORE INTO db_integrity_checkpoints(checkpoint_key,updated_at) VALUES(?,?)",
        Params::Positional(&[checkpoint_key.into(), now.into()]),
    )?;
    read(tx, checkpoint_key)?.ok_or_else(|| Error::Invalid("Checkpoint is missing".into()))
}

fn persist(tx: &mut Tx<'_>, cp: &mut IntegrityCheckpoint, now: &str) -> Result<()> {
    let n = |value: u64| {
        i64::try_from(value)
            .map(Value::from)
            .map_err(|_| Error::Invalid("Checkpoint counter overflow".into()))
    };
    let object_cursor = if cp.needs_integrity_check.is_empty() && cp.unverified_indexes.is_empty() {
        std::borrow::Cow::Borrowed(cp.object_cursor.as_str())
    } else {
        let encoded = serde_json::to_string(&SweepEnvelope {
            version: ENVELOPE_VERSION,
            cursor: cp.object_cursor.clone(),
            unverified: cp.unverified_indexes.clone(),
            findings: cp.needs_integrity_check.clone(),
        })
        .map_err(|error| Error::Invalid(error.to_string()))?;
        std::borrow::Cow::Owned(format!("{ENVELOPE_PREFIX}{encoded}"))
    };
    tx.execute("UPDATE db_integrity_checkpoints SET cursor=?, checked_tables=?, failed_tables=?, skipped_objects=?, scanned_objects=?, object_cursor=?, object_rowid=CAST(? AS INTEGER), pages_checked=?, bytes_checked=?, attempt_count=?, schema_version=?, status=?, updated_at=? WHERE checkpoint_key=?", Params::Positional(&[
        cp.cursor.as_str().into(), n(cp.checked_tables)?, n(cp.failed_tables)?, n(cp.skipped_tables)?, n(cp.scanned_tables)?, object_cursor.as_ref().into(), Value::from(cp.object_rowid.as_deref()), n(cp.pages_checked)?, n(cp.bytes_checked)?, i64::from(cp.attempt_count).into(), cp.schema_version.into(), status_text(&cp.status)?.into(), now.into(), cp.checkpoint_key.as_str().into()
    ]))?;
    now.clone_into(&mut cp.updated_at);
    Ok(())
}

pub fn check(tx: &mut Tx<'_>, request: &IntegrityCheckRequest) -> Result<IntegrityCheckResponse> {
    request.principal.require_workspace()?;
    request.budget.validate_check(&request.mode)?;
    tx.integrity_check(&request.mode, request.table.as_deref(), &request.budget)
}

pub fn checkpoint_get(
    tx: &mut Tx<'_>,
    request: &IntegrityCheckpointGetRequest,
) -> Result<IntegrityCheckpointGetResponse> {
    request.principal.require_workspace()?;
    Ok(IntegrityCheckpointGetResponse {
        checkpoint: read(tx, &request.checkpoint_key)?,
    })
}

pub fn checkpoint_attempt(
    tx: &mut Tx<'_>,
    request: &IntegrityCheckpointAttemptRequest,
) -> Result<IntegrityCheckpointAttemptResponse> {
    request.principal.require_workspace()?;
    let mut cp = ensure(tx, &request.checkpoint_key, &request.now)?;
    if status_text(&cp.status)? != status_text(&request.expected_status)?
        || !matches!(cp.status, IntegrityCheckpointStatus::Running)
    {
        return Err(Error::Invalid("Checkpoint status conflict".into()));
    }
    cp.attempt_count = cp
        .attempt_count
        .checked_add(1)
        .ok_or_else(|| Error::Invalid("Checkpoint attempts overflow".into()))?;
    let verifier = if let Some(owner_epoch) = request.verifier_epoch {
        if !request
            .checkpoint_key
            .starts_with(MIGRATION_VERIFY_CHECKPOINT_PREFIX)
        {
            return Err(Error::Invalid(
                "Verifier requires a migration checkpoint".into(),
            ));
        }
        let mode = tx.query("SELECT journal_mode FROM pragma_journal_mode", Params::None)?;
        let epoch = tx.query("SELECT epoch FROM core_owner WHERE id=1", Params::None)?;
        if number(&epoch, "epoch")? != owner_epoch {
            return Err(Error::Conflict("Migration verifier owner changed".into()));
        }
        cp.cursor.clear();
        if text(&mode, "journal_mode")? == "wal" {
            let schema_version = u32::try_from(tx.schema_version()?)
                .map_err(|_| Error::Invalid("Invalid schema version".into()))?;
            cp.cursor = verifier_cursor(owner_epoch, &request.request_id);
            cp.schema_version = schema_version.into();
            Some(MigrationVerifier {
                checkpoint_key: request.checkpoint_key.clone(),
                check_id: request.request_id.clone(),
                schema_version,
                owner_epoch,
            })
        } else {
            None
        }
    } else {
        None
    };
    persist(tx, &mut cp, &request.now)?;
    Ok(IntegrityCheckpointAttemptResponse {
        checkpoint: cp,
        verifier,
    })
}

fn verifier_cursor(owner_epoch: u64, check_id: &str) -> String {
    format!("verifier:{owner_epoch}:{check_id}")
}

fn require_live_verifier(
    tx: &mut Tx<'_>,
    verifier: &MigrationVerifier,
    cp: &IntegrityCheckpoint,
) -> Result<()> {
    let epoch = tx.query("SELECT epoch FROM core_owner WHERE id=1", Params::None)?;
    if cp.checkpoint_key != verifier.checkpoint_key
        || !matches!(cp.status, IntegrityCheckpointStatus::Running)
        || cp.cursor != verifier_cursor(verifier.owner_epoch, &verifier.check_id)
        || cp.schema_version != i64::from(verifier.schema_version)
        || tx.schema_version()? != cp.schema_version
        || number(&epoch, "epoch")? != verifier.owner_epoch
    {
        return Err(Error::Conflict(
            "Migration verifier is no longer live for this database".into(),
        ));
    }
    Ok(())
}

pub fn migration_verify_scan(
    tx: &mut Tx<'_>,
    verifier: &MigrationVerifier,
    budget: &MaintenanceBudget,
) -> Result<IntegrityCheckResponse> {
    budget.validate_check(&IntegrityCheckMode::Full)?;
    let mode = tx.query("SELECT journal_mode FROM pragma_journal_mode", Params::None)?;
    if text(&mode, "journal_mode")? != "wal" {
        return Err(Error::Conflict(
            "Migration verifier requires WAL mode".into(),
        ));
    }
    let cp = read(tx, &verifier.checkpoint_key)?
        .ok_or_else(|| Error::Conflict("Migration verifier checkpoint is missing".into()))?;
    require_live_verifier(tx, verifier, &cp)?;
    full_check_scan(tx, budget)
}

pub fn checkpoint_terminal(
    tx: &mut Tx<'_>,
    request: &IntegrityCheckpointTerminalRequest,
) -> Result<IntegrityCheckpointTerminalResponse> {
    request.principal.require_workspace()?;
    let mut cp = ensure(tx, &request.checkpoint_key, &request.now)?;
    let current = status_text(&cp.status)?;
    let target = status_text(&request.status)?;
    if let Some(verification) = &request.verification {
        require_live_verifier(tx, &verification.verifier, &cp)?;
        let verdict = match &verification.check {
            Some(check)
                if matches!(check.phase, IntegrityPhase::Complete)
                    && check.schema_version == verification.verifier.schema_version =>
            {
                if check.ok {
                    IntegrityCheckpointStatus::Complete
                } else {
                    IntegrityCheckpointStatus::FailedIntegrityUnverified
                }
            }
            None => IntegrityCheckpointStatus::Running,
            _ => {
                return Err(Error::Conflict(
                    "Incomplete or foreign migration verdict".into(),
                ));
            }
        };
        if status_text(&verdict)? != target || current != status_text(&request.expected_status)? {
            return Err(Error::Conflict("Migration verifier status conflict".into()));
        }
        if let Some(check) = &verification.check {
            let audit_id = format!("integrity:{}", verification.verifier.check_id);
            let detail = serde_json::json!({ "to": target, "schemaVersion": check.schema_version, "checked": check.checked, "findings": if check.ok { 0 } else { check.messages.len() } });
            tx.execute("INSERT INTO audit_events(id,at,actor_user_id,action,target_kind,target_id,outcome,detail_json) VALUES(?,?,'daemon.integrity','database.migration_verify','database',?,'ok',?)", Params::Positional(&[audit_id.as_str().into(),request.now.as_str().into(),request.checkpoint_key.as_str().into(),detail.to_string().into()]))?;
        }
        cp.cursor.clear();
    } else if current != status_text(&request.expected_status)?
        || target == "running"
        || (current != "running" && current != target)
        || (cp.cursor.starts_with("verifier:")
            && matches!(request.status, IntegrityCheckpointStatus::Complete))
    {
        return Err(Error::Invalid("Checkpoint terminal status conflict".into()));
    }
    cp.status = request.status.clone();
    persist(tx, &mut cp, &request.now)?;
    Ok(IntegrityCheckpointTerminalResponse { checkpoint: cp })
}

pub fn attributed(actor: &str, reason: &str) -> Result<()> {
    if actor.trim().is_empty()
        || actor.len() > 200
        || reason.trim().is_empty()
        || reason.len() > 2000
    {
        return Err(Error::Invalid(
            "Integrity verification requires a bounded actor and reason".into(),
        ));
    }
    Ok(())
}

pub const MIGRATION_VERIFY_CHECKPOINT_PREFIX: &str = "database.migration-verify:";

pub fn checkpoint_resolve_parked(
    tx: &mut Tx<'_>,
    request: &IntegrityCheckpointResolveParkedRequest,
    window: &JobWindow,
) -> Result<IntegrityCheckpointResolveParkedResponse> {
    request.principal.require_workspace()?;
    key(&request.checkpoint_key)?;
    if !request
        .checkpoint_key
        .starts_with(MIGRATION_VERIFY_CHECKPOINT_PREFIX)
    {
        return Err(Error::Invalid(
            "Only migration verification checkpoints can leave the parked state".into(),
        ));
    }
    attributed(&request.actor, &request.reason)?;
    let mut cp = read(tx, &request.checkpoint_key)?
        .ok_or_else(|| Error::Conflict("Migration verification checkpoint is missing".into()))?;
    let from = status_text(&cp.status)?;
    if !matches!(
        cp.status,
        IntegrityCheckpointStatus::DegradedIntegrityUnverified
    ) {
        return Err(Error::Conflict(format!(
            "Migration verification checkpoint is {from}, not parked"
        )));
    }
    let schema_version = tx.schema_version()?;
    let (ok, checked, messages) = match tx.integrity_check(
        &IntegrityCheckMode::Full,
        None,
        &window.scan(&request.budget)?,
    ) {
        Ok(result) if matches!(result.phase, IntegrityPhase::Complete) => {
            (result.ok, result.checked, result.messages)
        }
        Ok(result) => {
            return Ok(IntegrityCheckpointResolveParkedResponse {
                checkpoint: cp,
                audit_id: None,
                messages: result.messages,
                checked: result.checked,
                cleared_findings: Vec::new(),
                sweep_restarted: false,
            });
        }
        Err(error @ (Error::Deadline | Error::LimitExceeded(_))) => {
            return Ok(IntegrityCheckpointResolveParkedResponse {
                checkpoint: cp,
                audit_id: None,
                messages: vec![error.to_string()],
                checked: 0,
                cleared_findings: Vec::new(),
                sweep_restarted: false,
            });
        }
        Err(Error::Sqlite { code, message }) if matches!(code & 0xff, 11 | 26) => {
            (false, 1, vec![message])
        }
        Err(error) => return Err(error),
    };
    cp.status = if ok {
        IntegrityCheckpointStatus::Complete
    } else {
        IntegrityCheckpointStatus::FailedIntegrityUnverified
    };
    persist(tx, &mut cp, &request.now)?;
    let restart = if ok {
        restart_unhealthy_sweeps(tx)?
    } else {
        SweepRestart::default()
    };
    let to = status_text(&cp.status)?;
    let audit_id = format!("integrity:{}", request.request_id);
    let detail = serde_json::json!({ "from": from, "to": to, "reason": request.reason, "schemaVersion": schema_version, "checked": checked, "findings": if ok { 0 } else { messages.len() }, "clearedFindings": restart.cleared_findings });
    tx.execute("INSERT INTO audit_events(id,at,actor_user_id,action,target_kind,target_id,outcome,detail_json) VALUES(?,?,?,'database.migration_verify.resolve_parked','database',?,'ok',?)", Params::Positional(&[audit_id.as_str().into(),request.now.as_str().into(),request.actor.as_str().into(),request.checkpoint_key.as_str().into(),detail.to_string().into()]))?;
    Ok(IntegrityCheckpointResolveParkedResponse {
        checkpoint: cp.clone(),
        audit_id: Some(audit_id),
        messages: messages.clone(),
        checked,
        cleared_findings: restart.cleared_findings,
        sweep_restarted: restart.restarted,
    })
}

#[derive(Default)]
struct SweepRestart {
    cleared_findings: Vec<String>,
    restarted: bool,
}

fn restart_unhealthy_sweeps(tx: &mut Tx<'_>) -> Result<SweepRestart> {
    let mut restart = SweepRestart::default();
    if !table_exists(tx, TABLE)? {
        return Ok(restart);
    }
    let rows = tx.query(
        "SELECT checkpoint_key FROM db_integrity_checkpoints WHERE failed_tables>0 OR status='degraded:integrity-unverified' OR substr(CAST(object_cursor AS BLOB),1,1)=x'00' ORDER BY checkpoint_key",
        Params::None,
    )?;
    for i in 0..rows.len() {
        let key = rows
            .value(i, "checkpoint_key")
            .and_then(Value::as_str)
            .filter(|key| !key.starts_with(MIGRATION_VERIFY_CHECKPOINT_PREFIX));
        let Some(key) = key else { continue };
        if let Some(cp) = read(tx, key)? {
            restart.cleared_findings.extend(
                cp.needs_integrity_check
                    .into_iter()
                    .map(|finding| finding.table),
            );
        }
        tx.execute(
            "DELETE FROM db_integrity_checkpoints WHERE checkpoint_key=?",
            Params::Positional(&[key.into()]),
        )?;
        restart.restarted = true;
    }
    restart.cleared_findings.sort();
    restart.cleared_findings.dedup();
    Ok(restart)
}

pub fn damaged(error: &Error) -> bool {
    matches!(error, Error::Sqlite { code, .. } if matches!(code & 0xff, 11 | 26))
}

pub fn full_check_scan(
    tx: &mut Tx<'_>,
    budget: &MaintenanceBudget,
) -> Result<IntegrityCheckResponse> {
    let schema_version = u32::try_from(tx.schema_version()?)
        .map_err(|_| Error::Invalid("Invalid schema version".into()))?;
    match tx.integrity_check(&IntegrityCheckMode::Full, None, budget) {
        Err(Error::Sqlite { code, message }) if matches!(code & 0xff, 11 | 26) => {
            Ok(IntegrityCheckResponse {
                ok: false,
                messages: vec![message],
                phase: IntegrityPhase::Complete,
                checked: 1,
                schema_version,
            })
        }
        check => check,
    }
}

pub fn full_check_commit(
    tx: &mut Tx<'_>,
    request: &IntegrityFullCheckRequest,
    check: &IntegrityCheckResponse,
) -> Result<IntegrityFullCheckResponse> {
    let restart = restart_unhealthy_sweeps(tx)?;
    if !restart.cleared_findings.is_empty() {
        let audit_id = format!("integrity:{}", request.request_id);
        let detail = serde_json::json!({ "tables": restart.cleared_findings, "reason": request.reason, "schemaVersion": check.schema_version });
        tx.execute("INSERT INTO audit_events(id,at,actor_user_id,action,target_kind,target_id,outcome,detail_json) VALUES(?,?,?,'database.integrity_findings.clear','database','integrity_findings','ok',?)", Params::Positional(&[audit_id.as_str().into(), request.now.as_str().into(), request.actor.as_str().into(), detail.to_string().into()]))?;
    }
    Ok(IntegrityFullCheckResponse {
        check: check.clone(),
        cleared_findings: restart.cleared_findings,
        sweep_restarted: restart.restarted,
    })
}

fn remaining_objects(tx: &mut Tx<'_>, cursor: &str) -> Result<u64> {
    let rows = tx.query(
        &format!("SELECT count(*) AS n FROM ({CATALOG}) WHERE cursor > ?"),
        Params::Positional(&[cursor.into()]),
    )?;
    let telemetry = cursor < TELEMETRY_CURSOR
        && !tx
            .query(
                "SELECT name FROM sqlite_schema WHERE type='table' AND name='telemetry_events'",
                Params::None,
            )?
            .is_empty();
    Ok(number(&rows, "n")? + u64::from(telemetry))
}

fn share(limits: &MaintenanceBudget, parts: u64) -> MaintenanceBudget {
    MaintenanceBudget {
        deadline_ms: (limits.deadline_ms / parts).max(1),
        max_work_units: (limits.max_work_units / parts).max(1),
        ..limits.clone()
    }
}

fn table_exists(tx: &mut Tx<'_>, name: &str) -> Result<bool> {
    Ok(!tx
        .query(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name=?",
            Params::Positional(&[name.into()]),
        )?
        .is_empty())
}

fn record_finding(cp: &mut IntegrityCheckpoint, finding: IntegrityFinding) {
    let findings = &mut cp.needs_integrity_check;
    if let Some(known) = findings
        .iter_mut()
        .find(|known| known.names(&finding.table))
    {
        known.messages = finding.messages;
    } else if findings.len() + 1 < MAX_CARRIED_FINDINGS {
        findings.push(finding);
    } else if !findings.iter().any(IntegrityFinding::is_overflow) {
        findings.push(IntegrityFinding::overflow(finding.messages));
    }
}

fn most(limits: &MaintenanceBudget) -> MaintenanceBudget {
    MaintenanceBudget {
        deadline_ms: (limits.deadline_ms * 3 / 4).max(1),
        max_work_units: (limits.max_work_units * 3 / 4).max(1),
        ..limits.clone()
    }
}

pub fn paused(error: &Error) -> bool {
    match error {
        Error::Deadline => true,
        Error::LimitExceeded(reason) => reason == crate::storage::MAINTENANCE_WORK_EXCEEDED,
        _ => false,
    }
}

fn check_budget() -> MaintenanceBudget {
    MaintenanceBudget {
        max_rows: MAX_BUDGET_ROWS,
        max_bytes: MAX_BUDGET_BYTES,
        max_work_units: MAX_WORK_UNITS,
        deadline_ms: MAX_DEADLINE_MS,
    }
}

pub fn telemetry_repair(
    tx: &mut Tx<'_>,
    request: &IntegrityTelemetryRepairRequest,
) -> Result<IntegrityTelemetryRepairResponse> {
    let quick = tx.integrity_check(&IntegrityCheckMode::Quick, None, &check_budget())?;
    if !quick.ok || !matches!(quick.phase, IntegrityPhase::Complete) {
        return Err(Error::Invalid(
            "Telemetry repair requires a passing quick check".into(),
        ));
    }
    repair_telemetry_indexes(tx, request)
}

fn telemetry_indexes(tx: &mut Tx<'_>) -> Result<Option<Vec<String>>> {
    let rows = tx.query("SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='telemetry_events' AND sql IS NOT NULL ORDER BY name LIMIT 65", Params::None)?;
    if rows.is_empty() || rows.len() > 64 {
        return Ok(None);
    }
    (0..rows.len())
        .map(|i| {
            rows.value(i, "name")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or_else(|| Error::Invalid("Invalid telemetry index".into()))
        })
        .collect::<Result<Vec<_>>>()
        .map(Some)
}

struct Reindex<'a> {
    request_id: &'a str,
    now: &'a str,
    actor: &'a str,
    reason: &'a str,
    indexes: &'a [String],
    messages: &'a [String],
    schema_version: u32,
}

fn reindex(tx: &mut Tx<'_>, repair: &Reindex<'_>) -> Result<String> {
    for name in repair.indexes {
        tx.execute(&format!("REINDEX {}", identifier(name)), Params::None)?;
    }
    let audit_id = format!("integrity:{}", repair.request_id);
    let detail = serde_json::json!({ "indexes": repair.indexes, "detectionMessages": repair.messages, "reason": repair.reason, "schemaVersion": repair.schema_version });
    tx.execute("INSERT INTO audit_events(id,at,actor_user_id,action,target_kind,target_id,outcome,detail_json) VALUES(?,?,?,'database.telemetry_indexes.repair','database','telemetry_events','ok',?)", Params::Positional(&[audit_id.as_str().into(), repair.now.into(), repair.actor.into(), detail.to_string().into()]))?;
    Ok(audit_id)
}

fn repair_telemetry_indexes(
    tx: &mut Tx<'_>,
    request: &IntegrityTelemetryRepairRequest,
) -> Result<IntegrityTelemetryRepairResponse> {
    request.principal.require_workspace()?;
    if request.actor.trim().is_empty()
        || request.actor.len() > 200
        || request.reason.trim().is_empty()
        || request.reason.len() > 2000
    {
        return Err(Error::Invalid(
            "Repair requires a bounded actor and reason".into(),
        ));
    }
    if tx.schema_version()? != i64::from(request.expected_schema_version) {
        return Err(Error::Invalid("Repair schema conflict".into()));
    }
    if request.expected_check.ok
        || !matches!(request.expected_check.phase, IntegrityPhase::Complete)
        || request.expected_check.messages.is_empty()
    {
        return Err(Error::Invalid(
            "Repair requires a completed failed telemetry check".into(),
        ));
    }
    let budget = check_budget();
    let current = tx.integrity_check(
        &IntegrityCheckMode::Table,
        Some("telemetry_events"),
        &budget,
    )?;
    if current.ok && matches!(current.phase, IntegrityPhase::Complete) {
        return Ok(IntegrityTelemetryRepairResponse {
            reindexed: Vec::new(),
            audit_id: String::new(),
            repair_committed: false,
        });
    }
    if !matches!(current.phase, IntegrityPhase::Complete)
        || current.messages != request.expected_check.messages
    {
        return Err(Error::Invalid("Telemetry repair detection conflict".into()));
    }
    let reindexed = telemetry_indexes(tx)?
        .ok_or_else(|| Error::Invalid("Telemetry repair index admission failed".into()))?;
    let audit_id = reindex(
        tx,
        &Reindex {
            request_id: &request.request_id,
            now: &request.now,
            actor: &request.actor,
            reason: &request.reason,
            indexes: &reindexed,
            messages: &current.messages,
            schema_version: request.expected_schema_version,
        },
    )?;
    Ok(IntegrityTelemetryRepairResponse {
        reindexed,
        audit_id,
        repair_committed: true,
    })
}

struct StepRepair {
    index: String,
    messages: Vec<String>,
    deferred_cursor: String,
    skipped_cursor: String,
}

pub struct StepScan {
    expected: Rows,
    response: IntegrityStepResponse,
    repair: Option<StepRepair>,
    read_error: Option<(i32, String)>,
}

impl StepScan {
    pub fn repairs(&self) -> bool {
        self.repair.is_some()
    }

    pub fn without_repair(&self, error: &Error) -> Option<Self> {
        let repair = self.repair.as_ref()?;
        let (cursor, phase) = match error {
            error if paused(error) => (&repair.deferred_cursor, IntegrityPhase::TimedOut),
            Error::Sqlite { code, .. }
                if matches!(code & 255, 11 | 26) || matches!(code, 1555 | 2067) =>
            {
                (&repair.skipped_cursor, IntegrityPhase::Running)
            }
            _ => return None,
        };
        let mut response = self.response.clone();
        response.checkpoint.object_cursor.clone_from(cursor);
        response.phase = phase;
        Some(Self {
            expected: self.expected.clone(),
            response,
            repair: None,
            read_error: None,
        })
    }

    pub fn read_result(&self) -> Result<()> {
        match &self.read_error {
            Some((code, message)) => Err(Error::Sqlite {
                code: *code,
                message: message.clone(),
            }),
            None => Ok(()),
        }
    }

    pub fn witnessed_error(&self, error: &Error) -> bool {
        matches!((&self.read_error, error), (Some((expected_code, expected_message)), Error::Sqlite { code, message }) if expected_code == code && expected_message == message)
    }
}

fn checkpoint_row(tx: &mut Tx<'_>, checkpoint_key: &str) -> Result<Rows> {
    tx.query(
        "SELECT * FROM db_integrity_checkpoints WHERE checkpoint_key=?",
        Params::Positional(&[checkpoint_key.into()]),
    )
}

const MAX_COMMIT_RESERVE_MS: u64 = 5_000;

pub struct JobWindow {
    started: std::time::Instant,
    total_ms: u64,
}

impl JobWindow {
    pub fn open(budget: &MaintenanceBudget, admission: Option<&OwnerAdmission>) -> Result<Self> {
        Ok(Self {
            started: std::time::Instant::now(),
            total_ms: admission
                .map_or(Ok(budget.deadline_ms), OwnerAdmission::remaining_ms)?
                .min(MAX_FULL_CHECK_DEADLINE_MS),
        })
    }

    fn left_ms(&self, reserve_ms: u64) -> Result<u64> {
        let elapsed = u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX);
        self.total_ms
            .checked_sub(elapsed.saturating_add(reserve_ms))
            .filter(|left| *left > 0)
            .ok_or(Error::Deadline)
    }

    pub fn scan(&self, budget: &MaintenanceBudget) -> Result<MaintenanceBudget> {
        let reserve_ms = (self.total_ms / 8).clamp(1, MAX_COMMIT_RESERVE_MS);
        Ok(MaintenanceBudget {
            deadline_ms: budget.deadline_ms.min(self.left_ms(reserve_ms)?),
            ..budget.clone()
        })
    }

    pub fn job(&self) -> Result<MaintenanceBudget> {
        Ok(MaintenanceBudget {
            deadline_ms: self.left_ms(0)?,
            max_work_units: MAX_FULL_CHECK_WORK_UNITS,
            ..MaintenanceBudget::default()
        })
    }
}

pub struct IntegritySlice {
    pub limits: MaintenanceBudget,
    full: bool,
}

impl IntegritySlice {
    pub fn admit(limits: &MaintenanceBudget, admission: Option<&OwnerAdmission>) -> Result<Self> {
        limits.validate()?;
        let admitted = limits.admitted(admission)?;
        let granted = admission.map_or(limits.deadline_ms, |admission| {
            limits.deadline_ms.min(admission.granted_ms.into())
        });
        Ok(Self {
            full: (granted - admitted.deadline_ms) * 10 <= granted,
            limits: admitted,
        })
    }
}

pub fn step_scan(
    tx: &mut Tx<'_>,
    request: &IntegrityStepRequest,
    slice: &IntegritySlice,
) -> Result<Option<StepScan>> {
    request.principal.require_workspace()?;
    request.scope.validate()?;
    match (&request.scope, &request.principal) {
        (
            MaintenanceScope::WorkspaceBackup {
                principal:
                    MaintenancePrincipal::WorkspaceMaintenance {
                        operator_id: scoped,
                        local: true,
                    },
                ..
            },
            MaintenancePrincipal::WorkspaceMaintenance {
                operator_id,
                local: true,
            },
        ) if scoped == operator_id => {}
        _ => {
            return Err(Error::Invalid(
                "Integrity sweep requires the same workspace-maintenance scope".into(),
            ));
        }
    }
    let limits = slice.limits.clone();
    let large_table_rows = request.large_table_rows.unwrap_or(100_000);
    let scan_chunk_rows = request.scan_chunk_rows.unwrap_or(20_000);
    if large_table_rows == 0
        || large_table_rows > 1_000_000
        || scan_chunk_rows == 0
        || scan_chunk_rows > 100_000
    {
        return Err(Error::Invalid("Invalid integrity row controls".into()));
    }
    let timestamp = chrono::DateTime::parse_from_rfc3339(&request.now)
        .map_err(|e| Error::Invalid(e.to_string()))?
        .with_timezone(&chrono::Utc);
    let cutoff = (timestamp - chrono::Duration::hours(1))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    if !tx
        .query(
            "SELECT request_id FROM core_request_results WHERE request_id=? AND committed_at>?",
            Params::Positional(&[request.request_id.as_str().into(), cutoff.as_str().into()]),
        )?
        .is_empty()
    {
        return Ok(None);
    }
    let schema_version: u32 = tx
        .schema_version()?
        .try_into()
        .map_err(|_| Error::Invalid("Invalid schema version".into()))?;
    if request
        .expected_schema_version
        .is_some_and(|v| v != schema_version)
    {
        return Err(Error::Invalid("Integrity schema conflict".into()));
    }
    key(&request.checkpoint_key)?;
    let expected = checkpoint_row(tx, &request.checkpoint_key)?;
    let initial = || IntegrityCheckpoint {
        checkpoint_key: request.checkpoint_key.clone(),
        cursor: String::new(),
        checked_tables: 0,
        failed_tables: 0,
        skipped_tables: 0,
        scanned_tables: 0,
        object_cursor: String::new(),
        unverified_indexes: Vec::new(),
        needs_integrity_check: Vec::new(),
        object_rowid: None,
        pages_checked: 0,
        bytes_checked: 0,
        attempt_count: 0,
        schema_version: i64::from(schema_version),
        status: IntegrityCheckpointStatus::Running,
        updated_at: request.now.clone(),
    };
    let mut cp = read(tx, &request.checkpoint_key)?.unwrap_or_else(initial);
    let background = !request
        .checkpoint_key
        .starts_with(MIGRATION_VERIFY_CHECKPOINT_PREFIX);
    let sweep_degraded = background
        && matches!(
            cp.status,
            IntegrityCheckpointStatus::DegradedIntegrityUnverified
        );
    let mut remaining =
        remaining_objects(tx, &cp.cursor).map_err(|error| stage(error, "remaining frontier"))?;
    if cp.schema_version != i64::from(schema_version)
        || matches!(cp.status, IntegrityCheckpointStatus::Complete)
        || (sweep_degraded && remaining == 0)
    {
        let findings = std::mem::take(&mut cp.needs_integrity_check);
        cp = initial();
        remaining = remaining_objects(tx, &cp.cursor)
            .map_err(|error| stage(error, "remaining frontier"))?;
        cp.needs_integrity_check = findings;
        if background && !cp.needs_integrity_check.is_empty() {
            cp.unverified_indexes = cp
                .needs_integrity_check
                .iter()
                .map(|finding| finding.table.clone())
                .collect();
            cp.status = IntegrityCheckpointStatus::DegradedIntegrityUnverified;
        }
    }
    if !matches!(cp.status, IntegrityCheckpointStatus::Running)
        && !(background
            && matches!(
                cp.status,
                IntegrityCheckpointStatus::DegradedIntegrityUnverified
            ))
    {
        return Err(Error::Invalid(
            "Terminal checkpoint cannot run an integrity sweep".into(),
        ));
    }
    let mut rows = tx.query(
        &format!("{CATALOG} AND (name || ':' || type)>? ORDER BY name||':'||type LIMIT 1"),
        Params::Positional(&[cp.cursor.as_str().into()]),
    )?;
    if rows.is_empty() && cp.cursor.as_str() < TELEMETRY_CURSOR {
        rows = tx.query("SELECT name, type, sql, rootpage, ? AS cursor FROM sqlite_schema WHERE type='table' AND name='telemetry_events'", Params::Positional(&[TELEMETRY_CURSOR.into()]))?;
    }
    let mut repair = None;
    let mut read_error = None;
    let mut phase = IntegrityPhase::Running;
    let mut messages = Vec::new();
    let mut scanned_rows = 0;
    let mut scanned_bytes = 0;
    let mut unverified_indexes: Vec<String> = Vec::new();
    let mut reindexed = None;
    let mut full_check = false;
    let full_slice = slice.full;
    if !rows.is_empty() {
        let name = text(&rows, "name")?;
        let kind = text(&rows, "type")?;
        let rootpage = rows
            .first("rootpage")
            .and_then(Value::as_i64)
            .ok_or_else(|| Error::Invalid("Invalid table root page".into()))?;
        let finding = |messages: &[String]| IntegrityFinding {
            table: name.clone(),
            rootpage,
            schema_version: i64::from(schema_version),
            messages: messages
                .iter()
                .take(MAX_FINDING_MESSAGES)
                .cloned()
                .collect(),
        };
        let sql = text(&rows, "sql")?
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_ascii_uppercase();
        let cursor = text(&rows, "cursor")?;
        let mut finished = true;
        let mut skipped = false;
        let mut scanned = false;
        let mut failed = false;
        let chunkable = kind == "table"
            && !sql.contains("CREATE VIRTUAL TABLE")
            && name != "core_request_results";
        let resumed = ChunkState::decode(&cp.object_cursor, &cursor).or_else(|| {
            cp.needs_integrity_check
                .iter()
                .find(|finding| chunkable && finding.names(&name))
                .map(|finding| {
                    ChunkState::repairing(Some(IndexRepair {
                        messages: finding.messages.clone(),
                        carried: true,
                        ..IndexRepair::default()
                    }))
                })
        });
        let prior_repair = resumed.as_ref().and_then(|state| state.repair.clone());
        let checked = (|| -> Result<()> {
            if let Some(state) = &resumed
                && let Some(plan) = &state.repair
                && let Some(index) = &plan.next
            {
                let following = telemetry_indexes(tx)?
                    .unwrap_or_default()
                    .into_iter()
                    .find(|name| name > index);
                let advance = |reindexed| {
                    ChunkState::repairing(Some(IndexRepair {
                        next: following.clone(),
                        reindexed,
                        ..plan.clone()
                    }))
                    .encode(&cursor)
                };
                let skipped_cursor = advance(plan.reindexed.clone())?;
                let mut retry = state.clone();
                let deferred_cursor = if full_slice && retry.stalled_out(1) {
                    skipped_cursor.clone()
                } else {
                    retry.encode(&cursor)?
                };
                let mut done = plan.reindexed.clone();
                done.push(index.clone());
                cp.object_cursor = advance(done)?;
                repair = Some(StepRepair {
                    index: index.clone(),
                    messages: plan.messages.clone(),
                    deferred_cursor,
                    skipped_cursor,
                });
                finished = false;
                return Ok(());
            }
            let verifying = resumed
                .clone()
                .filter(|state| state.repair.as_ref().is_some_and(|repair| !repair.chunked));
            let resumed = resumed.filter(|_| verifying.is_none());
            let chunked_cursor = || {
                ChunkState::repairing(prior_repair.clone().map(|repair| IndexRepair {
                    chunked: true,
                    ..repair
                }))
                .encode(&cursor)
            };
            let mut full = false;
            if kind == "table" && sql.contains("USING FTS5") {
                skipped = true;
            } else if chunkable {
                let read_parts = if resumed.is_some() { 2 } else { 6 };
                let large = if resumed.is_some() {
                    true
                } else if verifying.is_some() {
                    false
                } else {
                    let count = tx.with_maintenance_budget(&share(&limits, 4), |tx| {
                        tx.query(
                            &format!(
                                "SELECT count(*) AS n FROM (SELECT 1 FROM {} LIMIT ?)",
                                identifier(&name)
                            ),
                            Params::Positional(&[i64::from(large_table_rows + 1).into()]),
                        )
                    });
                    let count = match count {
                        Ok(count) => count,
                        Err(Error::Deadline | Error::LimitExceeded(_)) => {
                            cp.object_cursor = chunked_cursor()?;
                            cp.object_rowid = None;
                            phase = IntegrityPhase::TimedOut;
                            finished = false;
                            return Ok(());
                        }
                        Err(error) => return Err(error),
                    };
                    number(&count, "n")? > u64::from(large_table_rows)
                };
                if large {
                    let columns = tx.table_columns(&name)?;
                    let declared: Vec<String> = (0..columns.len())
                        .filter_map(|i| {
                            columns
                                .value(i, "name")
                                .and_then(Value::as_str)
                                .map(str::to_ascii_lowercase)
                        })
                        .collect();
                    let alias = ["rowid", "_rowid_", "oid"]
                        .into_iter()
                        .find(|a| !declared.iter().any(|c| c == a));
                    if sql.contains("WITHOUT ROWID") || alias.is_none() {
                        skipped = true;
                    } else if let Some(alias) = alias {
                        let mut state = resumed.unwrap_or_default();
                        let (plans, unverified) = integrity_index::plans(tx, &name, alias)?;
                        let resume_rows = state.reconcile_coverage(&plans);
                        if let Some(index) = state.index {
                            let plan = plans.get(index).ok_or_else(|| {
                                Error::Invalid("Integrity index cursor is out of range".into())
                            })?;
                            let normal_page = plan.admitted_rows(
                                scan_chunk_rows.min(limits.max_rows),
                                limits.max_work_units,
                            );
                            let page = normal_page.min(state.chunk.unwrap_or(u32::MAX));
                            let smallest_page = page <= integrity_index::MIN_INDEX_PAGE;
                            let mut retry = state.clone();
                            let paged = tx.with_maintenance_budget(&most(&limits), |tx| {
                                let outcome =
                                    integrity_index::page_index(tx, plan, page, &mut state)?;
                                Ok((outcome, tx.has_maintenance_headroom()))
                            });
                            let outcome = match paged {
                                Ok((outcome, roomy)) => {
                                    state.stall = None;
                                    if roomy && tx.has_maintenance_headroom() {
                                        state.grow_chunk(normal_page);
                                    }
                                    outcome
                                }
                                Err(Error::Deadline | Error::LimitExceeded(_))
                                    if smallest_page && full_slice && retry.stalled_out(page) =>
                                {
                                    state = retry;
                                    integrity_index::PageOutcome::Unverified
                                }
                                Err(Error::Deadline | Error::LimitExceeded(_)) => {
                                    if !smallest_page {
                                        retry.chunk =
                                            Some((page / 2).max(integrity_index::MIN_INDEX_PAGE));
                                    }
                                    cp.object_cursor = retry.encode(&cursor)?;
                                    phase = IntegrityPhase::TimedOut;
                                    finished = false;
                                    return Ok(());
                                }
                                Err(error) => return Err(error),
                            };
                            scanned = true;
                            state.finish_index_page(
                                plan,
                                outcome,
                                (index + 1 < plans.len()).then_some(index + 1),
                            );
                            if state.index.is_some() {
                                finished = false;
                                cp.object_cursor = state.encode(&cursor)?;
                                cp.object_rowid = None;
                            } else {
                                failed = state.problems() > 0;
                                messages.extend(integrity_index::finish_findings(&plans, &state));
                                unverified_indexes.extend(unverified);
                                unverified_indexes.extend(state.over_budget);
                            }
                            return Ok(());
                        }
                        let normal_chunk = (scan_chunk_rows.min(limits.max_rows)
                            / u32::try_from(plans.len() + 1).unwrap_or(u32::MAX))
                        .max(1);
                        let chunk_limit = normal_chunk.min(state.chunk.unwrap_or(u32::MAX));
                        let width = declared
                            .iter()
                            .map(|c| format!("coalesce(length(CAST({} AS BLOB)),0)", identifier(c)))
                            .collect::<Vec<_>>()
                            .join("+");
                        let after = cp.object_rowid.as_deref().filter(|_| resume_rows);
                        let where_clause = if after.is_some() {
                            format!("WHERE {alias}>CAST(? AS INTEGER)")
                        } else {
                            String::new()
                        };
                        let mut values = Vec::new();
                        if let Some(value) = after {
                            values.push(value.into());
                        }
                        values.push(i64::from(chunk_limit).into());
                        let mut last = after.map(str::to_owned);
                        let mut stopped = false;
                        let read = tx.with_maintenance_budget(&share(&limits, read_parts), |tx| {
                            tx.query_each(
                                &format!("SELECT CAST({alias} AS TEXT) AS r, {width} AS w FROM {} {where_clause} ORDER BY {alias} LIMIT ?", identifier(&name)),
                                Params::Positional(&values),
                                &mut |_, row| {
                                    let bytes = row
                                        .get(1)
                                        .and_then(Value::as_i64)
                                        .and_then(|v| u64::try_from(v).ok())
                                        .ok_or_else(|| {
                                            Error::Invalid("Invalid scan width".into())
                                        })?;
                                    if scanned_bytes + bytes > limits.max_bytes {
                                        if scanned_rows == 0 {
                                            return Err(Error::Invalid(
                                                "Integrity row exceeds byte budget".into(),
                                            ));
                                        }
                                        stopped = true;
                                        return Ok(false);
                                    }
                                    scanned_rows += 1;
                                    scanned_bytes += bytes;
                                    last = row.first().and_then(Value::as_str).map(str::to_owned);
                                    Ok(true)
                                },
                            )
                        });
                        let read = match read {
                            Err(error) if paused(&error) && scanned_rows > 0 => {
                                stopped = true;
                                Ok(())
                            }
                            Err(error) if paused(&error) => {
                                let next = tx.with_maintenance_budget(&share(&limits, 8), |tx| {
                                    tx.query(&format!("SELECT CAST({alias} AS TEXT) AS r FROM {} {where_clause} ORDER BY {alias} LIMIT 1", identifier(&name)), Params::Positional(&values[..values.len() - 1]))
                                });
                                match next {
                                    Ok(row) if row.is_empty() => Ok(()),
                                    Err(error) if !paused(&error) => Err(error),
                                    next => {
                                        if let Ok(row) = next
                                            && full_slice
                                            && state.stalled_out(1)
                                        {
                                            let rowid = text(&row, "r")?;
                                            let probed = state.resume_row(&rowid);
                                            state.settle_row(probed);
                                            state.over_budget.push(format!("{name} row {rowid}"));
                                            last = Some(rowid);
                                        }
                                        cp.object_cursor = state.encode(&cursor)?;
                                        cp.object_rowid = last;
                                        phase = IntegrityPhase::TimedOut;
                                        finished = false;
                                        return Ok(());
                                    }
                                }
                            }
                            read => read,
                        };
                        match read {
                            Ok(()) => {
                                if let Some(last) = last.as_deref()
                                    && scanned_rows > 0
                                {
                                    let mut row = state.resume_row(last);
                                    let before = row.indexes;
                                    let probed =
                                        tx.with_maintenance_budget(&share(&limits, 4), |tx| {
                                            integrity_index::probe_rows(
                                                tx, &plans, after, &mut row,
                                            )?;
                                            Ok(tx.has_maintenance_headroom())
                                        });
                                    match probed {
                                        Err(error) if paused(&error) => {
                                            cp.object_rowid = after.map(str::to_owned);
                                            if scanned_rows == 1 {
                                                if row.indexes > before {
                                                    state.stall = None;
                                                    state.probed = Some(row);
                                                } else if full_slice && state.stalled_out(1) {
                                                    state.settle_row(row);
                                                    state
                                                        .over_budget
                                                        .push(format!("{name} row {last}"));
                                                    cp.object_rowid = Some(last.to_owned());
                                                } else {
                                                    state.probed = Some(row);
                                                }
                                            }
                                            state.chunk = Some(
                                                u32::try_from(scanned_rows / 2)
                                                    .unwrap_or(u32::MAX)
                                                    .max(1),
                                            );
                                            cp.object_cursor = state.encode(&cursor)?;
                                            scanned_rows = 0;
                                            scanned_bytes = 0;
                                            phase = IntegrityPhase::TimedOut;
                                            finished = false;
                                            return Ok(());
                                        }
                                        Err(error) => return Err(error),
                                        Ok(roomy) => {
                                            state.settle_row(row);
                                            if roomy && !stopped && tx.has_maintenance_headroom() {
                                                state.grow_chunk(normal_chunk);
                                            }
                                        }
                                    }
                                }
                                scanned = true;
                                state.stall = None;
                                let rows_done = !stopped && scanned_rows < u64::from(chunk_limit);
                                if rows_done && !plans.is_empty() {
                                    state.index = Some(0);
                                    state.chunk = None;
                                    state.key = None;
                                }
                                finished = rows_done && plans.is_empty();
                                if finished {
                                    failed = state.problems() > 0;
                                    messages
                                        .extend(integrity_index::finish_findings(&plans, &state));
                                    unverified_indexes.extend(unverified);
                                    unverified_indexes.append(&mut state.over_budget);
                                } else {
                                    cp.object_cursor = state.encode(&cursor)?;
                                    cp.object_rowid = if rows_done { None } else { last };
                                }
                            }
                            Err(Error::Sqlite { code, message }) => {
                                if !matches!(code & 255, 11 | 26) {
                                    return Err(Error::Sqlite { code, message });
                                }
                                read_error = Some((code, message.clone()));
                                messages.push(message);
                                failed = true;
                            }
                            Err(error) => return Err(error),
                        }
                    }
                } else {
                    full = true;
                }
            } else if kind == "table" {
                full = true;
            }
            if full {
                let budget = if !chunkable {
                    limits.clone()
                } else if verifying.is_some() {
                    most(&limits)
                } else {
                    share(&limits, 2)
                };
                full_check = true;
                let result =
                    match tx.integrity_check(&IntegrityCheckMode::Table, Some(&name), &budget) {
                        Ok(result) => result,
                        Err(Error::Deadline | Error::LimitExceeded(_)) if chunkable => {
                            let retry = verifying.and_then(|mut state| {
                                (!(full_slice && state.stalled_out(1))).then_some(state)
                            });
                            cp.object_cursor = match retry {
                                Some(state) => state.encode(&cursor)?,
                                None => chunked_cursor()?,
                            };
                            cp.object_rowid = None;
                            phase = IntegrityPhase::TimedOut;
                            finished = false;
                            return Ok(());
                        }
                        Err(error) => return Err(error),
                    };
                failed = !result.ok;
                messages.extend(
                    result
                        .messages
                        .iter()
                        .filter(|message| message.as_str() != "ok")
                        .cloned(),
                );
                if failed
                    && name == "telemetry_events"
                    && prior_repair.as_ref().is_none_or(|repair| repair.carried)
                    && let Some(indexes) = telemetry_indexes(tx)?
                {
                    messages.truncate(MAX_FINDING_MESSAGES);
                    record_finding(&mut cp, finding(&messages));
                    cp.object_cursor = ChunkState::repairing(Some(IndexRepair {
                        messages: std::mem::take(&mut messages),
                        next: indexes.into_iter().next(),
                        ..IndexRepair::default()
                    }))
                    .encode(&cursor)?;
                    failed = false;
                    finished = false;
                }
            }
            Ok(())
        })();
        if let Err(error) = checked {
            match error {
                Error::Sqlite { code, message } if matches!(code & 255, 11 | 26) => {
                    read_error = Some((code, message.clone()));
                    messages.push(message);
                    failed = true;
                    finished = true;
                }
                _ => return Err(error),
            }
        }
        if finished {
            let listed = cp.unverified_indexes.len();
            if chunkable {
                cp.unverified_indexes.retain(|entry| *entry != name);
                cp.unverified_indexes.extend(
                    cp.needs_integrity_check
                        .iter()
                        .filter(|finding| finding.is_overflow() && finding.table == name)
                        .map(|finding| finding.table.clone()),
                );
            }
            if chunkable && !full_check && (failed || prior_repair.is_some()) {
                let known = prior_repair.iter().flat_map(|repair| &repair.messages);
                let mut kept: Vec<String> = Vec::new();
                for message in known.chain(messages.iter().filter(|_| failed)) {
                    if !kept.contains(message) {
                        kept.push(message.clone());
                    }
                }
                record_finding(&mut cp, finding(&kept));
            }
            if full_check && chunkable {
                if failed {
                    record_finding(&mut cp, finding(&messages));
                } else {
                    cp.needs_integrity_check.retain(|finding| {
                        !finding.clearable_by(&name, rootpage, i64::from(schema_version))
                    });
                }
            }
            if let Some(repair) = prior_repair {
                if !full_check {
                    messages.extend(repair.messages);
                }
                if !failed && !repair.carried {
                    reindexed = Some(repair.reindexed);
                }
            }
            if chunkable
                && !failed
                && cp
                    .needs_integrity_check
                    .iter()
                    .any(|finding| finding.names(&name))
            {
                unverified_indexes.push(name.clone());
            }
            if cp.unverified_indexes.is_empty() && listed > 0 {
                cp.status = IntegrityCheckpointStatus::Running;
            }
            remaining -= 1;
            cp.cursor = cursor;
            cp.object_cursor.clear();
            cp.object_rowid = None;
            cp.checked_tables += u64::from(!skipped);
            cp.skipped_tables += u64::from(skipped);
            cp.failed_tables += u64::from(failed);
            cp.scanned_tables += u64::from(scanned && !failed);
            if !unverified_indexes.is_empty() {
                cp.unverified_indexes
                    .extend(unverified_indexes.iter().cloned());
                cp.status = IntegrityCheckpointStatus::DegradedIntegrityUnverified;
            }
        }
    }
    if remaining == 0 && matches!(cp.status, IntegrityCheckpointStatus::Running) {
        cp.status = IntegrityCheckpointStatus::Complete;
    }
    let (pages, bytes) = tx
        .database_metrics()
        .map_err(|error| stage(error, "page metrics"))?;
    cp.pages_checked = pages;
    cp.bytes_checked = bytes;
    let response = IntegrityStepResponse {
        checkpoint: cp.clone(),
        reindexed,
        messages,
        phase: if remaining == 0 {
            IntegrityPhase::Complete
        } else {
            phase
        },
        status: cp.status,
        cursor: cp.cursor,
        checked_tables: cp.checked_tables,
        failed_tables: cp.failed_tables,
        scanned_rows,
        scanned_bytes,
        remaining,
        has_more: remaining > 0,
        schema_version,
        unverified_indexes,
    };
    Ok(Some(StepScan {
        expected,
        response,
        repair,
        read_error,
    }))
}

pub fn step_commit(
    tx: &mut Tx<'_>,
    request: &IntegrityStepRequest,
    scan: Option<&StepScan>,
) -> Result<IntegrityStepResponse> {
    let conflict = || Error::Conflict("Integrity checkpoint conflict".into());
    let scan = scan.ok_or_else(conflict)?;
    if checkpoint_row(tx, &request.checkpoint_key)? != scan.expected
        || tx.schema_version()? != i64::from(scan.response.schema_version)
    {
        return Err(conflict());
    }
    if let Some(repair) = &scan.repair {
        reindex(
            tx,
            &Reindex {
                request_id: &request.request_id,
                now: &request.now,
                actor: "integrity.sweep",
                reason: "Targeted telemetry integrity check failed",
                indexes: std::slice::from_ref(&repair.index),
                messages: &repair.messages,
                schema_version: scan.response.schema_version,
            },
        )?;
    }
    let mut response = scan.response.clone();
    ensure(tx, &request.checkpoint_key, &request.now)?;
    persist(tx, &mut response.checkpoint, &request.now)
        .map_err(|error| stage(error, "checkpoint commit"))?;
    Ok(response)
}
