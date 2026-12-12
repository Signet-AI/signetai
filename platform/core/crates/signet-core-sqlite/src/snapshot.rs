use signet_core::{
    Error, Result,
    maintenance_contract::{StorageSnapshotRequest, StorageSnapshotResponse},
};

pub fn snapshot(
    _storage: &mut crate::Sqlite,
    _request: &StorageSnapshotRequest,
) -> Result<StorageSnapshotResponse> {
    Err(Error::Unsupported("storage.snapshot".into()))
}
