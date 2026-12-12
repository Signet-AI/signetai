use signet_core::{
    Error, Result,
    maintenance_contract::{StorageSnapshotRequest, StorageSnapshotResponse},
};

pub fn snapshot(
    _instance: &mut crate::instance::Instance,
    _request: &StorageSnapshotRequest,
) -> Result<StorageSnapshotResponse> {
    Err(Error::Unsupported("storage.snapshot".into()))
}
