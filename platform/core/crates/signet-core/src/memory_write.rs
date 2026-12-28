use crate::Result;
use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_parent::parent_kernels;
use crate::domain_types::*;
use crate::executor::Tx;

parent_kernels! {
    "memory.answerReflection", answer_reflection_in_tx, AnswerReflectionPayload, bool, "memory.answerReflection";
    "memory.insert", insert_memory_in_tx, MemoryInput, MemoryRevision, "insert_memory";
    "memory.historyAppend", append_history_in_tx, MemoryHistory, ChangedRows, "append_history";
    "memory.applySemanticEffect", apply_proposal_effect_in_tx, ProposalMemoryEffect, MemoryRevision, "apply_proposal_effect";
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
