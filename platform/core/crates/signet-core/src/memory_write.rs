use crate::Result;
use crate::domain_authority::Permit;
use crate::domain_contract::*;
use crate::domain_parent::parent_kernels;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::{Error, Params, Value};

const MAX_MEMORY_BATCH: usize = 256;

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= 4096
}

fn validate_ids<'a>(ids: impl ExactSizeIterator<Item = &'a str>) -> Result<()> {
    if ids.len() > MAX_MEMORY_BATCH || !ids.into_iter().all(valid_id) {
        return Err(Error::Invalid("Invalid memory batch".into()));
    }
    Ok(())
}

fn json_param(value: &impl serde::Serialize) -> Result<Value> {
    serde_json::to_string(value)
        .map(Value::Text)
        .map_err(|err| Error::Invalid(err.to_string()))
}

fn authorize_record_access(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RecordMemoryAccessPayload,
) -> Result<()> {
    permit.scope()?;
    validate_ids(input.memory_ids.iter().map(String::as_str))
}

fn record_access(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RecordMemoryAccessPayload,
) -> Result<ChangedRows> {
    let scope = permit.scope()?;
    let rows = tx.execute(
        "UPDATE memories SET access_count=COALESCE(access_count,0)+1,last_accessed=datetime(?5)
         WHERE agent_id=?1 AND project IS ?2 AND compartment_id IS ?3
           AND (?4 IS NULL OR source_id IN (?4,'session:'||?4)) AND is_deleted=0
           AND id IN (SELECT value FROM json_each(?6))",
        Params::Positional(&[
            scope.agent_id.as_str().into(),
            scope.project.as_deref().map_or(Value::Null, Value::from),
            scope.compartment_id.map_or(Value::Null, Value::from),
            scope
                .session_key
                .as_deref()
                .map_or(Value::Null, Value::from),
            permit.now().into(),
            json_param(&input.memory_ids)?,
        ]),
    )?;
    Ok(ChangedRows {
        changed: rows.changes as u32,
    })
}

fn authorize_set_embedding_model(
    _tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SetMemoryEmbeddingModelPayload,
) -> Result<()> {
    permit.scope()?;
    validate_ids(input.memories.iter().map(|row| row.id.as_str()))?;
    if input.model.as_deref().is_some_and(|model| !valid_id(model))
        || input
            .memories
            .iter()
            .any(|row| row.version == 0 || i64::try_from(row.version).is_err())
    {
        return Err(Error::Invalid(
            "Invalid embedding model or memory version".into(),
        ));
    }
    Ok(())
}

fn set_embedding_model(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &SetMemoryEmbeddingModelPayload,
) -> Result<ChangedRows> {
    let scope = permit.scope()?;
    let rows = tx.execute(
        "UPDATE memories SET embedding_model=?5
         WHERE agent_id=?1 AND project IS ?2 AND compartment_id IS ?3
           AND (?4 IS NULL OR source_id IN (?4,'session:'||?4)) AND is_deleted=0
           AND (id,version) IN (SELECT json_extract(value,'$.id'),json_extract(value,'$.version') FROM json_each(?6))",
        Params::Positional(&[
            scope.agent_id.as_str().into(),
            scope.project.as_deref().map_or(Value::Null, Value::from),
            scope.compartment_id.map_or(Value::Null, Value::from),
            scope.session_key.as_deref().map_or(Value::Null, Value::from),
            input.model.as_deref().map_or(Value::Null, Value::from),
            json_param(&input.memories)?,
        ]),
    )?;
    Ok(ChangedRows {
        changed: rows.changes as u32,
    })
}

fn authorize_retire_legacy_extraction(
    _tx: &mut Tx<'_>,
    _permit: &Permit,
    input: &RetireLegacyExtractionPayload,
) -> Result<()> {
    if !(1..=MAX_MEMORY_BATCH as u32).contains(&input.page.limit)
        || input
            .page
            .cursor
            .as_deref()
            .is_some_and(|cursor| !valid_id(cursor))
    {
        return Err(Error::Invalid("Invalid legacy extraction page".into()));
    }
    Ok(())
}

fn retire_legacy_extraction(
    tx: &mut Tx<'_>,
    permit: &Permit,
    input: &RetireLegacyExtractionPayload,
) -> Result<DomainProgress> {
    let (agent, project, compartment, session) = match permit.target() {
        DomainTarget::Workspace => (Value::Null, Value::Null, Value::Null, Value::Null),
        DomainTarget::Agent { scope } => (
            scope.agent_id.as_str().into(),
            scope.project.as_deref().map_or(Value::Null, Value::from),
            scope.compartment_id.map_or(Value::Null, Value::from),
            scope
                .session_key
                .as_deref()
                .map_or(Value::Null, Value::from),
        ),
    };
    let selected = tx.query(
        "SELECT j.id FROM memory_jobs j LEFT JOIN memories m ON m.id=j.memory_id
         WHERE j.job_type='extract' AND j.status IN ('pending','leased') AND j.id>COALESCE(?1,'')
           AND (?2 IS NULL OR (m.agent_id=?2 AND m.project IS ?3 AND m.compartment_id IS ?4
                AND (?5 IS NULL OR m.source_id IN (?5,'session:'||?5))))
         ORDER BY j.id LIMIT ?6",
        Params::Positional(&[
            input
                .page
                .cursor
                .as_deref()
                .map_or(Value::Null, Value::from),
            agent,
            project,
            compartment,
            session,
            Value::Integer(i64::from(input.page.limit) + 1),
        ]),
    )?;
    let limit = input.page.limit as usize;
    let complete = selected.len() <= limit;
    let ids = selected
        .rows
        .iter()
        .take(limit)
        .map(|row| {
            row.first()
                .and_then(Value::as_str)
                .ok_or_else(|| Error::Invalid("Invalid legacy extraction job id".into()))
        })
        .collect::<Result<Vec<_>>>()?;
    let cursor = if complete {
        None
    } else {
        ids.last().map(|id| (*id).to_owned())
    };
    if ids.is_empty() {
        return Ok(DomainProgress {
            changed: 0,
            cursor,
            complete,
        });
    }
    let batch = json_param(&ids)?;
    tx.execute(
        "UPDATE memories SET extraction_status='retired'
         WHERE id IN (SELECT memory_id FROM memory_jobs WHERE id IN (SELECT value FROM json_each(?)))",
        Params::Positional(&[batch.clone()]),
    )?;
    let result = tx.execute(
        "UPDATE memory_jobs SET status='dead',error='Dreaming cutover: legacy extraction worker not started',
           failed_at=?1,updated_at=?1
         WHERE id IN (SELECT value FROM json_each(?2))",
        Params::Positional(&[permit.now().into(),batch]),
    )?;
    Ok(DomainProgress {
        changed: result.changes as u32,
        cursor,
        complete,
    })
}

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
    domain_registration!(
        Write,
        DomainWriteOperation,
        RecordMemoryAccess,
        ChangedRows,
        "memory_write",
        authorize_record_access,
        record_access
    ),
    domain_registration!(ApplyMemoryEmbedding, MemoryEmbeddingResult, "memory_write"),
    domain_registration!(DeduplicateMemory, Option<MemoryDedupResult>, "memory_write"),
    domain_registration!(ForgetStaleMemoryBatch, u32, "memory_write"),
    domain_registration!(
        Write,
        DomainWriteOperation,
        SetMemoryEmbeddingModel,
        ChangedRows,
        "memory_write",
        authorize_set_embedding_model,
        set_embedding_model
    ),
    domain_registration!(
        Write,
        DomainWriteOperation,
        RetireLegacyExtraction,
        DomainProgress,
        "memory_write",
        authorize_retire_legacy_extraction,
        retire_legacy_extraction
    ),
    domain_registration!(AnswerReflection, bool, "reflection_answer"),
];
