use crate::{Error, Result, executor::Tx, maintenance_contract::*};

pub fn inspect(
    _tx: &mut Tx<'_>,
    _request: &OfflineVectorInspectRequest,
) -> Result<OfflineVectorInspectResponse> {
    Err(Error::Unsupported("offline.vectorInspect".into()))
}

pub fn admission_repair_step(
    _tx: &mut Tx<'_>,
    _request: &IndexAdmissionRepairStepRequest,
) -> Result<IndexAdmissionRepairStepResponse> {
    Err(Error::Unsupported("index.admissionRepairStep".into()))
}
