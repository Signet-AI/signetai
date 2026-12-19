use crate::executor::Tx;
use crate::isolation_contract::{
    IsolationOperation, SearchHybridRequest, SearchHybridResponse, SearchKeywordRequest,
    SearchKeywordResponse, SearchVectorRequest, SearchVectorResponse,
};
use crate::{Error, Result};

fn unsupported<T>(operation: IsolationOperation) -> Result<T> {
    Err(Error::Unsupported(operation.name().into()))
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
