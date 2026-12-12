use crate::{Error, Result, executor::Tx, maintenance_contract::*};

pub fn enqueue(
    _tx: &mut Tx<'_>,
    _request: &TelemetryCliEnqueueRequest,
) -> Result<TelemetryCliEnqueueResponse> {
    Err(Error::Unsupported("telemetry.cliEnqueue".into()))
}

pub fn claim(
    _tx: &mut Tx<'_>,
    _request: &TelemetryCliClaimRequest,
) -> Result<TelemetryCliClaimResponse> {
    Err(Error::Unsupported("telemetry.cliClaim".into()))
}

pub fn finish(
    _tx: &mut Tx<'_>,
    _request: &TelemetryCliFinishRequest,
) -> Result<TelemetryCliFinishResponse> {
    Err(Error::Unsupported("telemetry.cliFinish".into()))
}
