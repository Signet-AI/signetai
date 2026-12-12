use crate::{Error, Result, executor::Tx, maintenance_contract::*};

pub fn inspect(
    _tx: &mut Tx<'_>,
    _request: &OfflineInspectRequest,
) -> Result<OfflineInspectResponse> {
    Err(Error::Unsupported("offline.inspect".into()))
}
