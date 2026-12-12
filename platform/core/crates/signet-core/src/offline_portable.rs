use crate::{Error, Result, executor::Tx, maintenance_contract::*};

pub fn import_bundle(
    _tx: &mut Tx<'_>,
    _request: &OfflineImportBundleRequest,
) -> Result<OfflineImportBundleResponse> {
    Err(Error::Unsupported("offline.importBundle".into()))
}

pub fn import_log_chunk(
    _tx: &mut Tx<'_>,
    _request: &OfflineImportLogChunkRequest,
) -> Result<OfflineImportLogChunkResponse> {
    Err(Error::Unsupported("offline.importLogChunk".into()))
}

pub fn export_page(
    _tx: &mut Tx<'_>,
    _request: &OfflineExportPageRequest,
) -> Result<OfflineExportPageResponse> {
    Err(Error::Unsupported("offline.exportPage".into()))
}
