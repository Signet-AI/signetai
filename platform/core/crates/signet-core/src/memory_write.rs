use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Result};

pub(crate) fn authorize_remember_memory(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RememberMemoryPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn remember_memory(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RememberMemoryPayload,
) -> Result<MemorySaved> {
    Err(Error::Unsupported("memory.remember".into()))
}

pub(crate) fn authorize_modify_memory(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ModifyMemoryPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn modify_memory(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ModifyMemoryPayload,
) -> Result<MemoryRevision> {
    Err(Error::Unsupported("memory.modify".into()))
}

pub(crate) fn authorize_forget_memory(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ForgetMemoryPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn forget_memory(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ForgetMemoryPayload,
) -> Result<MemoryRevision> {
    Err(Error::Unsupported("memory.forget".into()))
}

pub(crate) fn authorize_recover_memory(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecoverMemoryPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn recover_memory(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecoverMemoryPayload,
) -> Result<MemoryRevision> {
    Err(Error::Unsupported("memory.recover".into()))
}

pub(crate) fn authorize_supersede_memory(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SupersedeMemoryPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn supersede_memory(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SupersedeMemoryPayload,
) -> Result<MemoryRevision> {
    Err(Error::Unsupported("memory.supersede".into()))
}

pub(crate) fn authorize_record_memory_access(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecordMemoryAccessPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn record_memory_access(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RecordMemoryAccessPayload,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("memory.recordAccess".into()))
}

pub(crate) fn authorize_apply_memory_embedding(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ApplyMemoryEmbeddingPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn apply_memory_embedding(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ApplyMemoryEmbeddingPayload,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("memory.applyEmbedding".into()))
}

pub(crate) fn authorize_deduplicate_memory(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &DeduplicateMemoryPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn deduplicate_memory(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &DeduplicateMemoryPayload,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("memory.deduplicate".into()))
}

pub(crate) fn authorize_forget_stale_memory_batch(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ForgetStaleMemoryBatchPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn forget_stale_memory_batch(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ForgetStaleMemoryBatchPayload,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("memory.forgetStaleBatch".into()))
}

pub(crate) fn authorize_set_memory_embedding_model(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SetMemoryEmbeddingModelPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn set_memory_embedding_model(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &SetMemoryEmbeddingModelPayload,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("memory.setEmbeddingModel".into()))
}

pub(crate) fn authorize_retire_legacy_extraction(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RetireLegacyExtractionPayload,
) -> Result<()> {
    Ok(())
}

pub(crate) fn retire_legacy_extraction(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &RetireLegacyExtractionPayload,
) -> Result<DomainProgress> {
    Err(Error::Unsupported("memory.retireLegacyExtraction".into()))
}

pub(crate) fn authorize_answer_reflection(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &AnswerReflectionPayload,
) -> Result<()> {
    Ok(())
}

pub fn answer_reflection_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &AnswerReflectionPayload,
) -> Result<MemoryRevision> {
    Err(Error::Unsupported("memory.answerReflection".into()))
}

pub fn insert_memory_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &MemoryInput,
) -> Result<MemoryRevision> {
    Err(Error::Unsupported("insert_memory".into()))
}

pub fn append_history_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &MemoryHistory,
) -> Result<ChangedRows> {
    Err(Error::Unsupported("append_history".into()))
}

pub fn apply_proposal_effect_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &ProposalMemoryEffect,
) -> Result<MemoryRevision> {
    Err(Error::Unsupported("apply_proposal_effect".into()))
}
