use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Result};

pub fn answer_reflection_in_tx(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    _input: &AnswerReflectionPayload,
) -> Result<bool> {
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

pub(crate) const REGISTRATIONS: &[DomainRegistration] = &[
    domain_registration!(RememberMemory, MemorySaved, "memory_write"),
    domain_registration!(ModifyMemory, MemoryMutationResult, "memory_write"),
    domain_registration!(ForgetMemory, MemoryMutationResult, "memory_write"),
    domain_registration!(RecoverMemory, MemoryMutationResult, "memory_write"),
    domain_registration!(SupersedeMemory, MemoryMutationResult, "memory_write"),
    domain_registration!(RecordMemoryAccess, ChangedRows, "memory_write"),
    domain_registration!(ApplyMemoryEmbedding, MemoryEmbeddingResult, "memory_write"),
    domain_registration!(DeduplicateMemory, Option<MemoryDedupResult>, "memory_write"),
    domain_registration!(ForgetStaleMemoryBatch, u32, "memory_write"),
    domain_registration!(SetMemoryEmbeddingModel, ChangedRows, "memory_write"),
    domain_registration!(RetireLegacyExtraction, DomainProgress, "memory_write"),
    domain_registration!(AnswerReflection, bool, "reflection_answer"),
];
