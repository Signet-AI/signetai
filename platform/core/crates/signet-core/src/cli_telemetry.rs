use crate::{Error, Params, Result, Value, executor::Tx, maintenance_contract::*};

const COMMAND_EVENT: &str = "command.invoked";
const MAX_EVENT_BYTES: usize = 64 * 1024;

fn identifier(value: &str) -> Result<()> {
    if value.trim().is_empty() || value.len() > 256 {
        return Err(Error::Invalid("Invalid CLI telemetry identifier".into()));
    }
    Ok(())
}

fn utc_time(value: &str) -> Result<String> {
    chrono::DateTime::parse_from_rfc3339(value)
        .map(|time| {
            time.to_utc()
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        })
        .map_err(|_| Error::Invalid("Invalid CLI telemetry timestamp".into()))
}

fn event_valid(event: &CliTelemetryEvent) -> Result<()> {
    identifier(&event.id)?;
    if event.event != COMMAND_EVENT
        || chrono::DateTime::parse_from_rfc3339(&event.timestamp).is_err()
        || event
            .properties
            .values()
            .any(|value| matches!(value, CliTelemetryValue::Number(number) if !number.is_finite()))
        || serde_json::to_vec(event)
            .map_err(|error| Error::Invalid(error.to_string()))?
            .len()
            > MAX_EVENT_BYTES
    {
        return Err(Error::Invalid("Invalid CLI telemetry event".into()));
    }
    Ok(())
}

fn install_id(tx: &mut Tx<'_>, candidate: &str, now: &str) -> Result<String> {
    identifier(candidate)?;
    tx.execute("INSERT INTO telemetry_install(id,created_at) SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM telemetry_install)", Params::Positional(&[candidate.into(), utc_time(now)?.into()]))?;
    tx.query(
        "SELECT id FROM telemetry_install ORDER BY created_at ASC LIMIT 1",
        Params::None,
    )?
    .first("id")
    .and_then(Value::as_str)
    .filter(|id| !id.is_empty())
    .map(str::to_owned)
    .ok_or_else(|| Error::Invalid("CLI telemetry requires an established install id".into()))
}

pub fn enqueue(
    tx: &mut Tx<'_>,
    request: &TelemetryCliEnqueueRequest,
) -> Result<TelemetryCliEnqueueResponse> {
    request.principal.require_workspace()?;
    identifier(&request.install_candidate_id)?;
    let mut event = request.event.clone();
    event.timestamp = utc_time(&event.timestamp)?;
    event_valid(&event)?;

    if request.max_pending == 0 || request.max_pending > MAX_TELEMETRY_PENDING {
        return Err(Error::Invalid("CLI telemetry pending cap exceeded".into()));
    }
    let install_id = install_id(tx, &request.install_candidate_id, &request.now)?;
    let properties = serde_json::to_string(&event.properties)
        .map_err(|error| Error::Invalid(error.to_string()))?;
    let queued = tx
        .execute(
            "INSERT OR IGNORE INTO telemetry_events
         (id, event, timestamp, properties, sent_to_posthog, created_at, source)
         VALUES (?, ?, ?, ?, 0, ?, 'cli')",
            Params::Positional(&[
                Value::from(event.id),
                Value::from(event.event),
                Value::from(event.timestamp),
                Value::from(properties),
                Value::from(utc_time(&request.now)?),
            ]),
        )?
        .changes
        > 0;
    let pruned = tx
        .execute(
            "DELETE FROM telemetry_events
         WHERE (source = 'cli-invalid' AND sent_to_posthog = 0 AND claim_token IS NULL)
            OR (source = 'cli' AND sent_to_posthog = 0 AND claim_token IS NULL
           AND rowid NOT IN (
               SELECT rowid FROM telemetry_events
               WHERE source = 'cli' AND sent_to_posthog = 0 AND claim_token IS NULL
               ORDER BY timestamp DESC, id DESC LIMIT ?
           ))",
            Params::Positional(&[Value::from(i64::from(request.max_pending))]),
        )?
        .changes;
    Ok(TelemetryCliEnqueueResponse {
        install_id,
        queued,
        pruned,
    })
}

pub fn claim(
    tx: &mut Tx<'_>,
    request: &TelemetryCliClaimRequest,
) -> Result<TelemetryCliClaimResponse> {
    request.principal.require_workspace()?;
    identifier(&request.token)?;
    let stale = chrono::DateTime::parse_from_rfc3339(&request.stale_before)
        .map_err(|_| Error::Invalid("Invalid CLI telemetry claim cutoff".into()))?;
    let now = chrono::DateTime::parse_from_rfc3339(&request.now)
        .map_err(|_| Error::Invalid("Invalid CLI telemetry claim time".into()))?;
    if request.limit == 0 || request.limit > MAX_TELEMETRY_CLAIM || stale > now {
        return Err(Error::Invalid("Invalid CLI telemetry claim bounds".into()));
    }
    let install_id = install_id(tx, &request.install_candidate_id, &request.now)?;
    if !tx
        .query(
            "SELECT id FROM telemetry_events
             WHERE source = 'cli' AND sent_to_posthog = 0 AND event = 'command.invoked'
               AND claim_token = ? LIMIT 1",
            Params::Positional(&[Value::from(request.token.clone())]),
        )?
        .is_empty()
    {
        return Err(Error::Invalid(
            "CLI telemetry claim token is already active".into(),
        ));
    }
    tx.execute(
        "UPDATE telemetry_events SET claim_token = ?, claimed_at = ?
         WHERE id IN (
             SELECT id FROM telemetry_events
             WHERE event = ? AND source = 'cli' AND sent_to_posthog = 0
               AND (claim_token IS NULL OR claimed_at < ?)
             ORDER BY timestamp ASC, id ASC LIMIT ?
         )",
        Params::Positional(&[
            Value::from(request.token.clone()),
            Value::from(utc_time(&request.now)?),
            Value::from(COMMAND_EVENT),
            Value::from(utc_time(&request.stale_before)?),
            Value::from(i64::from(request.limit)),
        ]),
    )?;
    let rows = tx.query(
        "SELECT rowid, id, event, timestamp, properties FROM telemetry_events
         WHERE claim_token = ? AND source = 'cli' AND event = ? AND sent_to_posthog = 0
         ORDER BY timestamp ASC, id ASC",
        Params::Positional(&[
            Value::from(request.token.clone()),
            Value::from(COMMAND_EVENT),
        ]),
    )?;
    let mut events = Vec::with_capacity(rows.len());
    for index in 0..rows.len() {
        let text = |name| {
            rows.value(index, name)
                .and_then(Value::as_str)
                .ok_or_else(|| Error::Invalid("Invalid stored CLI telemetry event".into()))
        };
        let parsed = (|| -> Result<CliTelemetryEvent> {
            let event = CliTelemetryEvent {
                id: text("id")?.to_owned(),
                event: text("event")?.to_owned(),
                timestamp: text("timestamp")?.to_owned(),
                properties: serde_json::from_str(text("properties")?)
                    .map_err(|error| Error::Invalid(error.to_string()))?,
            };
            event_valid(&event)?;
            Ok(event)
        })();
        match parsed {
            Ok(event) => events.push(event),
            Err(_) => {
                let rowid = rows
                    .value(index, "rowid")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| Error::Invalid("Invalid telemetry rowid".into()))?;
                tx.execute("UPDATE telemetry_events SET source='cli-invalid',claim_token=NULL,claimed_at=NULL WHERE rowid=? AND claim_token=?", Params::Positional(&[rowid.into(), request.token.as_str().into()]))?;
            }
        }
    }
    Ok(TelemetryCliClaimResponse {
        install_id,
        token: request.token.clone(),
        events,
    })
}

pub fn finish(
    tx: &mut Tx<'_>,
    request: &TelemetryCliFinishRequest,
) -> Result<TelemetryCliFinishResponse> {
    request.principal.require_workspace()?;
    identifier(&request.token)?;
    let sql = match request.outcome {
        CliTelemetryOutcome::Sent => {
            "UPDATE telemetry_events
            SET sent_to_posthog = 1, claim_token = NULL, claimed_at = NULL
            WHERE claim_token = ? AND source = 'cli' AND event = ? AND sent_to_posthog = 0"
        }
        CliTelemetryOutcome::Release => {
            "UPDATE telemetry_events
            SET claim_token = NULL, claimed_at = NULL
            WHERE claim_token = ? AND source = 'cli' AND event = ? AND sent_to_posthog = 0"
        }
    };
    let affected = tx
        .execute(
            sql,
            Params::Positional(&[
                Value::from(request.token.clone()),
                Value::from(COMMAND_EVENT),
            ]),
        )?
        .changes;
    Ok(TelemetryCliFinishResponse { affected })
}
