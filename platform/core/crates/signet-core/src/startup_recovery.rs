use crate::{Error, Result, executor::Tx, maintenance_contract::*};

pub fn startup_step(
    _tx: &mut Tx<'_>,
    _request: &RecoveryStartupStepRequest,
) -> Result<RecoveryStartupStepResponse> {
    Err(Error::Unsupported("recovery.startupStep".into()))
}
