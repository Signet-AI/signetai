use crate::domain_authority::{
    MixedParent, Permit, authorize_capture_repair_parent_in_tx, authorize_dispatch_in_tx,
    authorize_parent_in_tx, authorize_write_in_tx, settle_live_turn_in_tx, settled_live_turn_in_tx,
};
use crate::domain_contract::*;
use crate::domain_types::*;
use crate::executor::Tx;
use crate::isolation_contract::IsolationErrorCode;
use crate::{Error, Result};

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(tag = "op", content = "input", deny_unknown_fields)]
pub enum DomainParentOperation {
    #[serde(rename = "memory.applySemanticEffect")]
    ProposalEffect(ProposalMemoryEffect),
    #[serde(rename = "memory.answerReflection")]
    AnswerReflection(AnswerReflectionPayload),
    #[serde(rename = "memory.insert")]
    InsertMemory(MemoryInsert),
    #[serde(rename = "memory.forget")]
    ForgetMemory(ParentForgetMemory),
    #[serde(rename = "memory.supersede")]
    SupersedeMemory(ParentSupersedeMemory),
    #[serde(rename = "memory.recordAccess")]
    RecordMemoryAccess(RecordMemoryAccessPayload),
    #[serde(rename = "memory.setEmbeddingModel")]
    SetEmbeddingModel(SetMemoryEmbeddingModelPayload),
    #[serde(rename = "memory.historyAppend")]
    AppendMemoryHistory(MemoryHistory),
    #[serde(rename = "memory.workspaceRepairAudit")]
    WorkspaceRepairAudit(crate::memory_write::WorkspaceRepairAudit),
    #[serde(rename = "memory.repairEmbeddings")]
    RepairEmbeddings(crate::memory_write::RepairEmbeddings),
    #[serde(rename = "memory.stageEmbeddings")]
    StageEmbeddings(crate::memory_write::StageEmbeddings),
    #[serde(rename = "memory.commitCompaction")]
    CommitCompaction(CommitMemoryCompactionPayload),
    #[serde(rename = "lineage.link")]
    LinkPremises(EvidenceLink),
    #[serde(rename = "lineage.invalidateProposal")]
    InvalidateProposal(crate::memory_lineage::ProposalInvalidation),
    #[serde(rename = "lineage.invalidateImportedSource")]
    InvalidateImportedSource(crate::memory_lineage::ImportedSourceInvalidation),
    #[serde(rename = "lineage.sessionFeedback")]
    RecordSessionFeedback(RecordSessionFeedbackPayload),
    #[serde(rename = "lineage.temporal")]
    WriteTemporal(TemporalMemory),
    #[serde(rename = "lineage.deleteSource")]
    DeleteSourceLineage(SourceDeletion),
    #[serde(rename = "lineage.detachTranscript")]
    DetachTranscript(TranscriptDeletion),
    #[serde(rename = "memory.purge")]
    PurgeMemory(MemoryVersion),
    #[serde(rename = "memory.purgeAuthoredPage")]
    PurgeAuthoredPage(PurgeAuthoredMemoryPagePayload),
    #[serde(rename = "memory.purgeCold")]
    PurgeColdMemory(MemoryVersion),
    #[serde(rename = "lineage.purgeSummary")]
    PurgeSummary(SummaryDeletion),
    #[serde(rename = "head.finalizeDreaming")]
    FinalizeDreaming(DreamingHeadEffects),
    #[serde(rename = "head.upsertThread")]
    UpsertThread(ThreadHead),
    #[serde(rename = "head.unlinkThread")]
    UnlinkThread(ThreadNode),
    #[serde(rename = "job.enqueueHints")]
    EnqueueHints(EnqueueHintJobPayload),
    #[serde(rename = "job.applyDocumentChunk")]
    ApplyDocumentChunk(ApplyDocumentChunkPayload),
    #[serde(rename = "job.purgeDocument")]
    PurgeDocument(DocumentDeletion),
    #[serde(rename = "job.cancel")]
    CancelJobRepair(CancelDomainJobsPayload),
    #[serde(rename = "job.requeue")]
    RequeueJobRepair(RequeueDomainJobsPayload),
    #[serde(rename = "job.prune")]
    PruneJobRepair(PruneDomainJobsPayload),
    #[serde(rename = "job.cancelBoardProjection")]
    CancelBoardProjection(BoardProjectionDeletion),
    #[serde(rename = "capture.purgeSession")]
    PurgeCaptureSession(TranscriptDeletion),
    #[serde(rename = "capture.replayLiveTurn")]
    ReplayLiveTurn(ReplayLiveTurn),
    #[serde(rename = "capture.openLiveTurn")]
    OpenLiveTurn(LiveTurnTarget),
    #[serde(rename = "capture.commitLiveTurn")]
    CommitLiveTurn(LiveTurnCommit),
    #[serde(rename = "capture.holdLiveTurns")]
    HoldLiveTurns(HoldLiveTurns),
    #[serde(rename = "capture.finish")]
    FinishCapture(FinishCaptureJobPayload),
    #[serde(rename = "capture.requeueQuarantined")]
    RequeueQuarantinedCaptures(RequeueQuarantinedCapturesPayload),
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DomainParentCommand {
    pub header: DomainWriteHeader,
    pub operation: DomainParentOperation,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ParentMutationAudit {
    pub actor_type: Option<String>,
    pub author: Option<DomainWriteAuthor>,
    pub pass_id: Option<String>,
    pub session_id: Option<String>,
    pub request_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ParentForgetMemory {
    pub mutation: ForgetMemoryPayload,
    pub audit: ParentMutationAudit,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "typegen", derive(ts_rs::TS, schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ParentSupersedeMemory {
    pub mutation: SupersedeMemoryPayload,
    pub audit: ParentMutationAudit,
}

macro_rules! parent_kernels {
    ($($op:literal, $function:ident, $input:ty, $output:ty, $error:literal $(, $run:path)?;)*) => {
        pub(crate) const PARENT_KERNELS: &[(&str, bool)] = &[$(($op, parent_kernels!(@wired $($run)?))),*];
        $(pub fn $function(tx: &mut Tx<'_>, permit: &Permit, input: &$input) -> Result<$output> {
            parent_kernels!(@call $error, tx, permit, input $(, $run)?)
        })*
    };
    (@wired $run:path) => { true };
    (@wired) => { false };
    (@call $op:literal, $tx:ident, $permit:ident, $input:ident, $run:path) => { $run($tx, $permit, $input) };
    (@call $op:literal, $tx:ident, $permit:ident, $input:ident) => {{
        let _ = ($tx, $permit, $input);
        Err($crate::Error::Unsupported($op.into()))
    }};
}

pub(crate) use parent_kernels;

pub fn enabled_kernels() -> impl Iterator<Item = &'static str> {
    [
        crate::memory_write::PARENT_KERNELS,
        crate::memory_lineage::PARENT_KERNELS,
        crate::memory_heads::PARENT_KERNELS,
        crate::jobs::PARENT_KERNELS,
        crate::capture_jobs::PARENT_KERNELS,
    ]
    .into_iter()
    .flatten()
    .filter_map(|(name, wired)| wired.then_some(*name))
    .chain([
        "capture.replayLiveTurn",
        "memory.setEmbeddingModel",
        "memory.forget",
        "memory.supersede",
        "memory.recordAccess",
        "memory.workspaceRepairAudit",
        "memory.repairEmbeddings",
        "memory.stageEmbeddings",
    ])
}

fn require_workspace_maintenance(header: &DomainWriteHeader) -> Result<()> {
    if !matches!(
        (&header.actor, &header.target),
        (
            DomainActor::Principal {
                principal: crate::isolation_contract::IsolationPrincipal::Local {}
            },
            DomainTarget::Workspace,
        )
    ) {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    }
    Ok(())
}

fn capture_permit(tx: &mut Tx<'_>, header: &DomainWriteHeader) -> Result<Permit<'static>> {
    let permit = authorize_write_in_tx(tx, DomainOperation::FinishCaptureJob, header)?;
    permit.require_fresh()?;
    Ok(permit)
}

fn principal(
    tx: &mut Tx<'_>,
    header: &DomainWriteHeader,
    parent: MixedParent,
) -> Result<Permit<'static>> {
    let DomainActor::Principal { principal } = &header.actor else {
        return Err(Error::Isolation(IsolationErrorCode::Permission));
    };
    let DomainTarget::Agent { scope } = &header.target else {
        return Err(Error::Isolation(IsolationErrorCode::AgentRequired));
    };
    authorize_parent_in_tx(tx, parent, principal, scope, &header.now)
}

fn transcript_deletion_permit(
    tx: &mut Tx<'_>,
    header: &DomainWriteHeader,
    input: &TranscriptDeletion,
) -> Result<Permit<'static>> {
    if let Some(purge) = &input.purge {
        let DomainTarget::Agent { scope } = &header.target else {
            return Err(Error::AuthorityChanged);
        };
        match purge {
            TranscriptPurgeAuthority::AgentPurge { job_id, generation } => {
                crate::domain_authority::authorize_transcript_erasure_in_tx(
                    tx,
                    &header.actor,
                    scope,
                    job_id,
                    *generation,
                    &header.now,
                )
            }
            TranscriptPurgeAuthority::UserOffboard { job_id } => {
                let DomainActor::Principal { principal } = &header.actor else {
                    return Err(Error::AuthorityChanged);
                };
                crate::domain_authority::authorize_user_transcript_offboard_in_tx(
                    tx,
                    principal,
                    scope,
                    job_id,
                    input.generation,
                    input.admit_hard == Some(true),
                    &header.now,
                )
            }
        }
    } else if matches!(&header.actor, DomainActor::Scheduler {}) {
        crate::domain_authority::authorize_legacy_transcript_resume_in_tx(tx, header, input)
    } else {
        principal(tx, header, MixedParent::TranscriptDetach)
    }
}

fn proposal_lineage_permit(
    tx: &mut Tx<'_>,
    header: &DomainWriteHeader,
    proposal_id: &str,
    memory_id: &str,
    invalidating: bool,
) -> Result<Permit<'static>> {
    let DomainTarget::Agent { scope } = &header.target else {
        return Err(Error::AuthorityChanged);
    };
    let row = tx.query(
        "SELECT DISTINCT p.dreaming_pass_id FROM ontology_proposals p
         JOIN entity_attributes a ON a.agent_id=p.agent_id
         JOIN memories m ON m.id=a.memory_id AND m.agent_id=a.agent_id
         WHERE p.id=?1 AND p.agent_id=?2 AND m.id=?3 AND m.project IS ?4 AND m.compartment_id IS ?5
           AND p.compartment_id IS ?5 AND a.compartment_id IS ?5 AND p.status='pending'
           AND ((NOT ?6 AND a.proposal_id=p.id AND m.is_deleted=0) OR (?6
             AND p.operation IN ('archive_entity','archive_aspect','archive_claim_value','set_claim_value','supersede_claim_value','restore_claim_version')
             AND (m.is_deleted=1 OR m.superseded_by IS NOT NULL)))",
        crate::Params::Positional(&[
            proposal_id.into(), scope.agent_id.as_str().into(), memory_id.into(),
            scope.project.as_deref().into(), scope.compartment_id.into(), i64::from(invalidating).into(),
        ]),
    )?;
    if row.len() != 1 || scope.session_key.is_some() {
        return Err(Error::AuthorityChanged);
    }
    let pass = row.first("dreaming_pass_id").and_then(crate::Value::as_str);
    if let Some(pass_id) = pass {
        let partition = crate::isolation_classifications::bridge(
            tx,
            "classifications.dreaming_pass_partition",
            &serde_json::json!({"agentId": scope.agent_id, "passId": pass_id}),
        )?;
        if partition
            .get("compartmentId")
            .and_then(serde_json::Value::as_i64)
            != scope.compartment_id
        {
            return Err(Error::AuthorityChanged);
        }
    }
    match &header.actor {
        DomainActor::Principal { .. } => principal(tx, header, MixedParent::Proposal),
        DomainActor::Scheduler {}
            if pass.is_some()
                || crate::isolation_authorization::organization_agent_in_tx(tx)?.is_none() =>
        {
            authorize_parent_in_tx(
                tx,
                MixedParent::Proposal,
                &crate::isolation_contract::IsolationPrincipal::Local {},
                scope,
                &header.now,
            )
        }
        _ => Err(Error::AuthorityChanged),
    }
}

fn result<T: serde::Serialize>(value: Result<T>) -> Result<serde_json::Value> {
    serde_json::to_value(value?).map_err(|error| Error::Invalid(error.to_string()))
}

pub fn invoke(tx: &mut Tx<'_>, command: DomainParentCommand) -> Result<serde_json::Value> {
    use DomainParentOperation::*;
    let header = command.header;
    match command.operation {
        ProposalEffect(input) => {
            let permit = match &input {
                ProposalMemoryEffect::AttributeAuthor {
                    memory_id,
                    proposal_id,
                } => proposal_lineage_permit(tx, &header, proposal_id, memory_id, false)?,
                _ => principal(tx, &header, MixedParent::Proposal)?,
            };
            result(crate::memory_write::apply_proposal_effect_in_tx(
                tx, &permit, &input,
            ))
        }
        AnswerReflection(input) => {
            let permit = principal(tx, &header, MixedParent::Reflection)?;
            result(crate::memory_write::answer_reflection_in_tx(
                tx, &permit, &input,
            ))
        }
        InsertMemory(input) => {
            let permit = principal(tx, &header, MixedParent::Compaction)?;
            result(crate::memory_write::insert_memory_in_tx(
                tx, &permit, &input,
            ))
        }
        ForgetMemory(input) => {
            let operation = DomainWriteOperation::ForgetMemory(input.mutation.clone());
            let permit = authorize_dispatch_in_tx(tx, &operation, &header)?;
            result(crate::memory_write::forget_from_parent(tx, &permit, &input))
        }
        SupersedeMemory(input) => {
            let operation = DomainWriteOperation::SupersedeMemory(input.mutation.clone());
            let permit = authorize_dispatch_in_tx(tx, &operation, &header)?;
            result(crate::memory_write::supersede_from_parent(
                tx, &permit, &input,
            ))
        }
        RecordMemoryAccess(input) => {
            let permit = authorize_write_in_tx(tx, DomainOperation::RecordMemoryAccess, &header)?;
            crate::memory_write::authorize_record_access(tx, &permit, &input)?;
            result(crate::memory_write::record_access(tx, &permit, &input))
        }
        SetEmbeddingModel(input) => {
            let permit =
                authorize_write_in_tx(tx, DomainOperation::SetMemoryEmbeddingModel, &header)?;
            crate::memory_write::authorize_set_embedding_model(tx, &permit, &input)?;
            result(crate::memory_write::set_embedding_model_in_tx(
                tx,
                &permit,
                &input,
                header.deadline_ms,
            ))
        }
        AppendMemoryHistory(input) => {
            let permit = principal(tx, &header, MixedParent::Proposal)?;
            result(crate::memory_write::append_history_in_tx(
                tx, &permit, &input,
            ))
        }
        WorkspaceRepairAudit(input) => {
            require_workspace_maintenance(&header)?;
            result(crate::memory_write::workspace_repair_audit(
                tx,
                &header.now,
                &input,
            ))
        }
        RepairEmbeddings(input) => {
            require_workspace_maintenance(&header)?;
            result(crate::memory_write::repair_embeddings(tx, &header, &input))
        }
        StageEmbeddings(input) => {
            let permit =
                authorize_write_in_tx(tx, DomainOperation::StageMemoryEmbeddings, &header)?;
            crate::memory_write::authorize_stage_embeddings(tx, &permit, &input)?;
            result(crate::memory_write::stage_embeddings_in_tx(
                tx, &permit, &input,
            ))
        }
        CommitCompaction(input) => {
            let permit = principal(tx, &header, MixedParent::Compaction)?;
            result(crate::memory_lineage::commit_memory_compaction_in_tx(
                tx, &permit, &input,
            ))
        }
        LinkPremises(input) => {
            let permit = match input.proposal_id.as_deref() {
                Some(id) => proposal_lineage_permit(tx, &header, id, &input.memory_id, false)?,
                None => principal(tx, &header, MixedParent::Proposal)?,
            };
            result(crate::memory_lineage::link_premises_in_tx(
                tx, &permit, &input,
            ))
        }
        InvalidateProposal(input) => {
            let permit =
                proposal_lineage_permit(tx, &header, &input.proposal_id, &input.memory_id, true)?;
            result(crate::memory_lineage::invalidate_proposal_in_tx(
                tx, &permit, &input,
            ))
        }
        InvalidateImportedSource(input) => {
            let permit = principal(tx, &header, MixedParent::ImportedSourceInvalidation)?;
            result(crate::memory_lineage::invalidate_imported_source_in_tx(
                tx, &permit, &input,
            ))
        }
        RecordSessionFeedback(input) => {
            let permit =
                authorize_write_in_tx(tx, DomainOperation::RecordSessionFeedback, &header)?;
            result(
                crate::memory_lineage::session_telemetry::record_path_feedback(tx, &permit, &input),
            )
        }
        WriteTemporal(input) => {
            let permit = match input.proposal_id.as_deref() {
                Some(id) => proposal_lineage_permit(tx, &header, id, &input.memory_id, false)?,
                None if input.claim_edges.is_none() => {
                    principal(tx, &header, MixedParent::Proposal)?
                }
                None => return Err(Error::AuthorityChanged),
            };
            result(crate::memory_lineage::write_temporal_in_tx(
                tx, &permit, &input,
            ))
        }
        DeleteSourceLineage(input) => {
            let permit = principal(tx, &header, MixedParent::SourceDeletion)?;
            let scope = permit.scope()?;
            let authority = permit.principal().ok_or(Error::AuthorityChanged)?;
            if scope.project.is_some()
                || scope.compartment_id.is_some()
                || scope.session_key.is_some()
                || authority.allowed_projects().is_some()
            {
                return Err(Error::Isolation(IsolationErrorCode::Permission));
            }
            if input.generation.trim().is_empty() || input.generation.len() > 4096 {
                return Err(Error::Invalid(
                    "Invalid configured source generation".into(),
                ));
            }
            result(crate::memory_lineage::delete_source_lineage_in_tx(
                tx, &permit, &input,
            ))
        }
        DetachTranscript(input) => {
            let permit = transcript_deletion_permit(tx, &header, &input)?;
            result(crate::memory_lineage::detach_transcript_in_tx(
                tx, &permit, &input,
            ))
        }
        PurgeAuthoredPage(input) => {
            let permit =
                authorize_write_in_tx(tx, DomainOperation::PurgeAuthoredMemoryPage, &header)?;
            result(crate::memory_lineage::purge_authored_page_in_tx(
                tx, &permit, &input,
            ))
        }
        PurgeMemory(input) => {
            let permit = principal(tx, &header, MixedParent::SourceDeletion)?;
            result(crate::memory_lineage::purge_memory_in_tx(
                tx, &permit, &input,
            ))
        }
        PurgeColdMemory(input) => {
            let permit = principal(tx, &header, MixedParent::SourceDeletion)?;
            result(crate::memory_lineage::purge_cold_memory_in_tx(
                tx, &permit, &input,
            ))
        }
        PurgeSummary(input) => {
            let permit = principal(tx, &header, MixedParent::TranscriptDeletion)?;
            result(crate::memory_lineage::purge_summary_in_tx(
                tx, &permit, &input,
            ))
        }
        FinalizeDreaming(input) => {
            let permit = principal(tx, &header, MixedParent::Dreaming)?;
            result(crate::memory_heads::finalize_dreaming_heads_in_tx(
                tx, &permit, &input,
            ))
        }
        UpsertThread(input) => {
            let permit = principal(tx, &header, MixedParent::Dreaming)?;
            result(crate::memory_heads::upsert_thread_in_tx(
                tx, &permit, &input,
            ))
        }
        UnlinkThread(input) => {
            let permit = principal(tx, &header, MixedParent::TranscriptDeletion)?;
            result(crate::memory_heads::unlink_thread_in_tx(
                tx, &permit, &input,
            ))
        }
        EnqueueHints(input) => {
            let permit = authorize_write_in_tx(tx, DomainOperation::EnqueueHintJob, &header)?;
            crate::jobs::authorize_enqueue_hints(tx, &permit, &input)?;
            result(crate::jobs::enqueue_hints(tx, &permit, &input))
        }
        ApplyDocumentChunk(input) => {
            let permit = authorize_write_in_tx(tx, DomainOperation::ApplyDocumentChunk, &header)?;
            result(crate::jobs::apply_document_chunk_in_tx(tx, &permit, &input))
        }
        PurgeDocument(input) => {
            let permit = principal(tx, &header, MixedParent::SourceDeletion)?;
            result(crate::jobs::purge_document_in_tx(tx, &permit, &input))
        }
        CancelJobRepair(input) => {
            let permit = authorize_write_in_tx(tx, DomainOperation::CancelDomainJobs, &header)?;
            crate::jobs::authorize_cancel(tx, &permit, &input)?;
            result(crate::jobs::cancel(tx, &permit, &input))
        }
        RequeueJobRepair(input) => {
            let permit = authorize_write_in_tx(tx, DomainOperation::RequeueDomainJobs, &header)?;
            crate::jobs::authorize_requeue(tx, &permit, &input)?;
            result(crate::jobs::requeue(tx, &permit, &input))
        }
        PruneJobRepair(input) => {
            let permit = authorize_write_in_tx(tx, DomainOperation::PruneDomainJobs, &header)?;
            crate::jobs::authorize_prune(tx, &permit, &input)?;
            result(crate::jobs::prune(tx, &permit, &input))
        }
        CancelBoardProjection(input) => {
            let permit = principal(tx, &header, MixedParent::BoardDeletion)?;
            result(crate::jobs::cancel_board_projection_in_tx(
                tx, &permit, &input,
            ))
        }
        ReplayLiveTurn(input) => {
            result(settled_live_turn_in_tx(tx, &header, &input.content_digest))
        }
        OpenLiveTurn(input) => {
            let permit = capture_permit(tx, &header)?;
            let storage = crate::capture_jobs::open_live_turn_in_tx(tx, &permit, &input)?;
            if storage.dropped {
                let outcome = LiveTurnOutcome { dropped: true };
                settle_live_turn_in_tx(tx, &header, &permit, &input.content_digest, outcome)?;
            }
            result(Ok(storage))
        }
        CommitLiveTurn(input) => {
            let permit = capture_permit(tx, &header)?;
            let committed = crate::capture_jobs::commit_live_turn_in_tx(tx, &permit, &input)?;
            let outcome = LiveTurnOutcome { dropped: false };
            settle_live_turn_in_tx(tx, &header, &permit, &input.content_digest, outcome)?;
            result(Ok(committed))
        }
        HoldLiveTurns(input) => {
            let permit = capture_permit(tx, &header)?;
            result(crate::capture_jobs::hold_live_turns_in_tx(
                tx, &permit, &input,
            ))
        }
        FinishCapture(input) => {
            let permit = capture_permit(tx, &header)?;
            result(crate::capture_jobs::finish_capture_in_tx(
                tx, &permit, &input,
            ))
        }
        RequeueQuarantinedCaptures(input) => {
            let permit = authorize_capture_repair_parent_in_tx(tx, &header)?;
            result(crate::capture_jobs::requeue_quarantined_in_tx(
                tx, &permit, &input,
            ))
        }
        PurgeCaptureSession(input) => {
            let permit = transcript_deletion_permit(tx, &header, &input)?;
            result(crate::capture_jobs::purge_capture_session_in_tx(
                tx, &permit, &input,
            ))
        }
    }
}
