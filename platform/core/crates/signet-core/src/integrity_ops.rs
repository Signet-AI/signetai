use crate::{Error, Result, executor::Tx, maintenance_contract::*};

pub fn check(_tx: &mut Tx<'_>, _request: &IntegrityCheckRequest) -> Result<IntegrityCheckResponse> {
    Err(Error::Unsupported("integrity.check".into()))
}

pub fn step(_tx: &mut Tx<'_>, _request: &IntegrityStepRequest) -> Result<IntegrityStepResponse> {
    Err(Error::Unsupported("integrity.step".into()))
}

pub fn checkpoint_get(
    _tx: &mut Tx<'_>,
    _request: &IntegrityCheckpointGetRequest,
) -> Result<IntegrityCheckpointGetResponse> {
    Err(Error::Unsupported("integrity.checkpointGet".into()))
}

pub fn checkpoint_attempt(
    _tx: &mut Tx<'_>,
    _request: &IntegrityCheckpointAttemptRequest,
) -> Result<IntegrityCheckpointAttemptResponse> {
    Err(Error::Unsupported("integrity.checkpointAttempt".into()))
}

pub fn checkpoint_terminal(
    _tx: &mut Tx<'_>,
    _request: &IntegrityCheckpointTerminalRequest,
) -> Result<IntegrityCheckpointTerminalResponse> {
    Err(Error::Unsupported("integrity.checkpointTerminal".into()))
}

pub fn telemetry_repair(
    _tx: &mut Tx<'_>,
    _request: &IntegrityTelemetryRepairRequest,
) -> Result<IntegrityTelemetryRepairResponse> {
    Err(Error::Unsupported("integrity.telemetryRepair".into()))
}
