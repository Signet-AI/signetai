use crate::executor::Tx;
use crate::isolation_contract::{
    ClassificationImportRequest, ClassificationImportResponse, ClassificationMutateRequest,
    ClassificationMutateResponse, ClassificationReadRequest, ClassificationReadResponse,
    ClassificationReconcileSupersedeRequest, ClassificationReconcileSupersedeResponse,
    ContentPublicResponseRequest, ContentReadRequest, ContentReadResponse,
    ContentRedactPointersRequest, FtsPartitionRequest, FtsPartitionResponse, IndexProjectRequest,
    IndexProjectResponse, IsolationOperation, LogSubject, ProjectedValue, ScopeResolveWriteRequest,
    SearchHybridRequest, SearchHybridResponse, SearchKeywordRequest, SearchKeywordResponse,
    SearchVectorRequest, SearchVectorResponse,
};
use crate::{Error, Result};

fn unsupported<T>(operation: IsolationOperation) -> Result<T> {
    Err(Error::Unsupported(operation.name().into()))
}

pub(crate) fn scope_resolve_write(
    _: &mut Tx<'_>,
    _: &ScopeResolveWriteRequest,
) -> Result<LogSubject> {
    unsupported(IsolationOperation::ScopeResolveWrite)
}

pub(crate) fn content_read(_: &mut Tx<'_>, _: &ContentReadRequest) -> Result<ContentReadResponse> {
    unsupported(IsolationOperation::ContentRead)
}

pub(crate) fn content_public_response(
    _: &mut Tx<'_>,
    _: &ContentPublicResponseRequest,
) -> Result<ProjectedValue> {
    unsupported(IsolationOperation::ContentPublicResponse)
}

pub(crate) fn content_redact_pointers(
    _: &mut Tx<'_>,
    _: &ContentRedactPointersRequest,
) -> Result<ProjectedValue> {
    unsupported(IsolationOperation::ContentRedactPointers)
}

pub(crate) fn classification_read(
    _: &mut Tx<'_>,
    _: &ClassificationReadRequest,
) -> Result<ClassificationReadResponse> {
    unsupported(IsolationOperation::ClassificationRead)
}

pub(crate) fn classification_mutate(
    _: &mut Tx<'_>,
    _: &ClassificationMutateRequest,
) -> Result<ClassificationMutateResponse> {
    unsupported(IsolationOperation::ClassificationMutate)
}

pub(crate) fn classification_import(
    _: &mut Tx<'_>,
    _: &ClassificationImportRequest,
) -> Result<ClassificationImportResponse> {
    unsupported(IsolationOperation::ClassificationImport)
}

pub(crate) fn classification_reconcile_supersede(
    _: &mut Tx<'_>,
    _: &ClassificationReconcileSupersedeRequest,
) -> Result<ClassificationReconcileSupersedeResponse> {
    unsupported(IsolationOperation::ClassificationReconcileSupersede)
}

pub(crate) fn index_project(
    _: &mut Tx<'_>,
    _: &IndexProjectRequest,
) -> Result<IndexProjectResponse> {
    unsupported(IsolationOperation::IndexProject)
}

pub(crate) fn fts_partition(
    _: &mut Tx<'_>,
    _: &FtsPartitionRequest,
) -> Result<FtsPartitionResponse> {
    unsupported(IsolationOperation::FtsPartition)
}

pub(crate) fn search_keyword(
    _: &mut Tx<'_>,
    _: &SearchKeywordRequest,
) -> Result<SearchKeywordResponse> {
    unsupported(IsolationOperation::SearchKeyword)
}

pub(crate) fn search_vector(
    _: &mut Tx<'_>,
    _: &SearchVectorRequest,
) -> Result<SearchVectorResponse> {
    unsupported(IsolationOperation::SearchVector)
}

pub(crate) fn search_hybrid(
    _: &mut Tx<'_>,
    _: &SearchHybridRequest,
) -> Result<SearchHybridResponse> {
    unsupported(IsolationOperation::SearchHybrid)
}
