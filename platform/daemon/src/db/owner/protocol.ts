import type { ReadScope } from "@signet/core";
import type { CaptureEnqueueInput } from "../../transcripts/capture/owner";
import type { AgentRemovalInput } from "../../agents/identity/removal";
import type { WriteAuthor } from "../../auth/audit-owner";
import type { MemoryHeadCommitInput, MemoryHeadRequest } from "../../dreaming/head/head";
import type { ReflectionAnswerInput } from "../../workers/reflection-owner";
import type {
	TranscriptCaptureInput,
	TranscriptDeleteInput,
	TranscriptLifecycleInput,
} from "../../transcripts/store/lifecycle";
import type {
	CompactionSummaryOwnerInput,
	SessionTranscriptWriteInput,
} from "../../transcripts/store/session-transcripts";
import type { InventoryRecord, TranscriptCheckpoint } from "../../transcripts/import/scan";

export type DbOwnerLane = "read" | "write" | "maintenance" | "verify";
export type DbOwnerWorkloadClass = "foreground" | "maintenance";
export const DB_OWNER_MAX_QUEUE_DEPTH = 64;
export const DB_OWNER_MAX_WORK_UNITS = 10_000;
export const DB_OWNER_MAX_DEADLINE_MS = 60_000;
export const DB_OWNER_MAX_MAINTENANCE_DEADLINE_MS = 15 * 60_000;
export const DB_OWNER_MAX_RESULT_BYTES = 1_048_576;
export const DB_OWNER_MAX_TRANSACTION_STATEMENTS = 128;
export const VECTOR_REPAIR_MAX_ROWS_PER_BATCH = 50;
export const VECTOR_REPAIR_MAX_BYTES_PER_BATCH = 256 * 1024;
export const VECTOR_REPAIR_MAX_BATCH_DEADLINE_MS = 2_000;
export const VECTOR_REPAIR_MAX_WORK_UNITS_PER_BATCH = 100;
export type DbOwnerCancellation = "pending" | "requested" | "started";
export type DbOwnerOutcome = "completed" | "cancelled" | "timed_out" | "failed" | "owner_died";

export type DbOwnerParameter =
	| string
	| number
	| boolean
	| null
	| { readonly type: "bytes"; readonly base64: string }
	| {
			readonly type: "compartment";
			readonly scope: import("@signet/core").CompartmentWriteScope;
			readonly parentMemoryId?: string;
	  };

export interface DbOwnerVectorShardSwap {
	readonly active: "vec_embeddings" | "vec_embeddings_staging";
	readonly staging: "vec_embeddings" | "vec_embeddings_staging";
}

export interface DbOwnerStatement {
	readonly sql: string;
	readonly params?: readonly DbOwnerParameter[];
	readonly result: "all" | "get" | "run";
	readonly maxResultBytes?: number;
	readonly transactional?: boolean;
	readonly readonly?: boolean;
	readonly requireChanges?: boolean;
}

export interface DbOwnerTransaction {
	readonly statements: readonly DbOwnerStatement[];
}

export interface DbOwnerSourceSnapshotArtifact {
	readonly sourcePath: string;
	readonly sourceSha256: string;
	readonly sourceKind: string;
	readonly sessionId: string;
	readonly sessionKey: string | null;
	readonly sessionToken: string;
	readonly project: string | null;
	readonly harness: string | null;
	readonly capturedAt: string;
	readonly startedAt: string | null;
	readonly endedAt: string | null;
	readonly manifestPath: string | null;
	readonly sourceNodeId: string | null;
	readonly memorySentence: string | null;
	readonly memorySentenceQuality: string | null;
	readonly content: string;
	readonly updatedAt: string;
	readonly sourceMtimeMs: number | null;
	readonly sourceId: string;
	readonly sourceRoot: string | null;
	readonly sourceExternalId: string | null;
	readonly sourceParentPath: string | null;
	readonly sourceMetaJson: string | null;
}

export interface DbOwnerSourceSnapshotImport {
	readonly author?: WriteAuthor;
	readonly agentId: string;
	readonly sourceId: string;
	readonly sourceRoot: string;
	readonly includeLocalDiscord: boolean;
	readonly artifacts: readonly DbOwnerSourceSnapshotArtifact[];
}

export interface DbOwnerSourceGraphIndex {
	readonly agentId: string;
	readonly sourceId: string;
	readonly sourceName: string;
	readonly root: string;
	readonly filePath: string;
	readonly content: string;
}

export interface DbOwnerSourceGraphFilePurge {
	readonly agentId: string;
	readonly sourceId: string;
	readonly root: string;
	readonly filePath: string;
}

export interface DbOwnerSourceGraphPurge {
	readonly agentId?: string;
	readonly sourceId: string;
	readonly root: string;
}

export interface DbOwnerSourcePurge {
	readonly agentId?: string;
	readonly sourceId: string;
}

export interface DbOwnerSourceArtifactPurge {
	readonly agentId: string;
	readonly sourceId: string;
	readonly sourcePath: string;
}

export interface DbOwnerSourceArtifactIndex {
	readonly agentId: string;
	readonly sourceId: string;
	readonly sourceKind: string;
	readonly sourceRoot: string;
	readonly sourcePath: string;
	readonly sourceParentPath?: string;
	readonly displayName?: string;
	readonly content: string;
}
export interface DbOwnerNativeMemoryIndex {
	readonly author?: WriteAuthor;
	readonly agentId: string;
	readonly sourcePath: string;
	readonly sourceHash: string;
	readonly sourceKind: string;
	readonly harness: string;
	readonly content: string;
	readonly sourceMtimeMs: number;
	readonly sourceId: string | null;
	readonly sourceRoot: string | null;
	readonly sourceExternalId: string | null;
	readonly sourceParentPath: string | null;
	readonly sourceMetaJson: string | null;
	readonly displayName: string;
	readonly embedding?: {
		readonly config: {
			readonly provider: string;
			readonly model: string;
			readonly dimensions: number;
			readonly base_url: string;
			readonly api_key?: string;
			readonly profile?: string;
			readonly warmNative?: boolean;
			readonly indexGeneration?: string;
			readonly llamaCppMaxInputTokens?: number;
		};
		readonly chunks: readonly {
			readonly id: string;
			readonly chunkText: string;
		}[];
	};
	readonly checkpoint?: {
		readonly sourceKey: string;
		readonly scanned: number;
		readonly cursor: string | null;
		readonly frontier: readonly string[] | null;
		readonly complete: boolean;
	};
	readonly checkpointOnProviderFailure?: {
		readonly sourceKey: string;
		readonly scanned: number;
		readonly cursor: string | null;
		readonly frontier: readonly string[] | null;
		readonly complete: boolean;
	};
	readonly graph?: {
		readonly sourceId: string;
		readonly sourceName: string;
		readonly root: string;
	};
}

export interface DbOwnerSourceArtifactFields {
	readonly author?: WriteAuthor;
	readonly agentId: string;
	readonly sourcePath: string;
	readonly sourceSha256: string;
	readonly sourceKind: string;
	readonly sessionId: string;
	readonly sessionKey: string | null;
	readonly sessionToken: string;
	readonly project: string | null;
	readonly harness: string | null;
	readonly capturedAt: string;
	readonly startedAt: string | null;
	readonly endedAt: string | null;
	readonly manifestPath: string | null;
	readonly sourceNodeId: string | null;
	readonly memorySentence: string | null;
	readonly memorySentenceQuality: string | null;
	readonly content: string;
	readonly updatedAt: string;
	readonly sourceMtimeMs: number | null;
	readonly sourceId: string | null;
	readonly sourceRoot: string | null;
	readonly sourceExternalId: string | null;
	readonly sourceParentPath: string | null;
	readonly sourceMetaJson: string | null;
}

export interface DbOwnerSourceArtifactUpsert {
	readonly fields: DbOwnerSourceArtifactFields;
	readonly conflictGuardSourceId?: boolean;
}

export interface DbOwnerSourceEvidenceEligibility {
	readonly agentId: string;
	readonly sourceEntryId: string;
	readonly legacyObsidianRoot?: string;
	readonly scope?: import("../../recall/scope/read-scope").ReadScope;
}

import type { EpisodicSourceKind } from "../../dreaming/evidence/episodic-sources";
import type { CompletedTranscriptCommit } from "../../transcripts/import/commit";

export interface DbOwnerDreamingEvidenceCoverageCursor {
	readonly capturedAt: string;
	readonly kind: EpisodicSourceKind;
	readonly id: string;
}

export interface DbOwnerDreamingEvidenceCoverageEntryInput {
	readonly kind: EpisodicSourceKind;
	readonly id: string;
	readonly capturedAt: string;
	readonly entryId: string;
	readonly revision: string;
	readonly length: number;
	readonly deliveredRanges: ReadonlyArray<readonly [number, number]>;
}

export interface DbOwnerDreamingEvidenceCoverageDeliveryRow {
	readonly kind: EpisodicSourceKind;
	readonly id: string;
	readonly capturedAt: string;
	readonly sourceEntryId: string;
	readonly sourceRevision: string;
	readonly start: number;
	readonly end: number;
}

export interface DbOwnerDreamingEvidenceCoverageSourceTotals {
	eligible: number;
	fullyReviewed: number;
	partiallyReviewed: number;
	neverDelivered: number;
}

export interface DbOwnerDreamingEvidenceCoverageCharTotals {
	eligible: number;
	reviewed: number;
	unreviewed: number;
	consumedWithoutReview: number;
	delivered: number;
	redelivered: number;
	consumedByCursorBasis: Record<string, number>;
	stalledRows: number;
}

export interface DbOwnerDreamingEvidenceCoverageAccumulator {
	readonly sources: DbOwnerDreamingEvidenceCoverageSourceTotals;
	readonly chars: DbOwnerDreamingEvidenceCoverageCharTotals;
}

export type DbOwnerDreamingEvidenceCoverage =
	| {
			readonly step: "sources";
			readonly agentId: string;
			readonly cursor: DbOwnerDreamingEvidenceCoverageCursor | null;
			readonly limit: number;
	  }
	| {
			readonly step: "passes";
			readonly agentId: string;
			readonly afterCreatedAt: string;
			readonly afterPassId: string;
			readonly limit: number;
	  }
	| {
			readonly step: "classify";
			readonly agentId: string;
			readonly entries: readonly DbOwnerDreamingEvidenceCoverageEntryInput[];
	  }
	| {
			readonly step: "tails";
			readonly agentId: string;
			readonly afterAttentionId: string;
			readonly attentionLimit: number;
			readonly continuationsLimit: number;
	  }
	| {
			readonly step: "count";
			readonly agentId: string;
			readonly bound: number;
	  };

export type DbOwnerDreamingEvidenceCoverageResult =
	| {
			readonly step: "sources";
			readonly entries: ReadonlyArray<
				Pick<
					DbOwnerDreamingEvidenceCoverageEntryInput,
					"kind" | "id" | "capturedAt" | "entryId" | "revision" | "length"
				>
			>;
			readonly seen: number;
			readonly cursor: DbOwnerDreamingEvidenceCoverageCursor | null;
			readonly exhausted: boolean;
	  }
	| {
			readonly step: "passes";
			readonly deliveries: readonly DbOwnerDreamingEvidenceCoverageDeliveryRow[];
			readonly afterCreatedAt: string;
			readonly afterPassId: string;
			readonly seen: number;
			readonly exhausted: boolean;
	  }
	| {
			readonly step: "classify";
			readonly delta: DbOwnerDreamingEvidenceCoverageAccumulator;
			readonly byKind: Readonly<Record<string, DbOwnerDreamingEvidenceCoverageAccumulator>>;
	  }
	| {
			readonly step: "tails";
			readonly pendingContinuations: number;
			readonly continuationsTruncated: boolean;
			readonly openStalledAttention: number;
			readonly attentionTruncated: boolean;
			readonly exhausted: boolean;
			readonly afterAttentionId: string;
	  }
	| {
			readonly step: "count";
			readonly eligible: number | null;
	  };

export interface DbOwnerTranscriptBulkCommit {
	readonly author: WriteAuthor;
	readonly agentId: string;
	readonly jobId: string;
	readonly generation: number;
	readonly leaseToken: string;
	readonly sourceId: string;
	readonly harness: string;
	readonly commits: readonly CompletedTranscriptCommit[];
	readonly inventory?: {
		readonly fileId: string;
		readonly records: readonly InventoryRecord[];
		readonly previousByteOffset: number;
		readonly checkpoint: TranscriptCheckpoint;
		readonly complete: boolean;
	};
}
export interface AuthObservation {
	readonly kind: "api_key" | "session" | "device";
	readonly id: string;
	readonly at: string;
}

export type DbOwnerMaintenanceRequest =
	| {
			readonly kind: "offline";
			readonly command: Extract<
				import("@signet/core-binding").MaintenanceCommand,
				{
					readonly op:
						| "offline.inspect"
						| "offline.vectorInspect"
						| "offline.importOpen"
						| "offline.importChunk"
						| "offline.importCommit"
						| "offline.importAbort"
						| "offline.importLogChunk"
						| "offline.exportPage"
						| "offline.exportOpen"
						| "offline.exportClose"
						| "index.admissionRepairStep";
				}
			>;
	  }
	| {
			readonly kind: "integrity";
			readonly command: Extract<
				import("@signet/core-binding").MaintenanceCommand,
				{
					readonly op:
						| "integrity.check"
						| "integrity.step"
						| "integrity.checkpointGet"
						| "integrity.checkpointAttempt"
						| "integrity.checkpointTerminal"
						| "integrity.checkpointResolveParked"
						| "integrity.fullCheck"
						| "integrity.telemetryRepair";
				}
			>;
	  }
	| {
			readonly kind: "startup_recovery";
			readonly command: Extract<
				import("@signet/core-binding").MaintenanceCommand,
				{ readonly op: "recovery.startupStep" }
			>;
	  }
	| {
			readonly kind: "cli_telemetry";
			readonly command: Extract<
				import("@signet/core-binding").MaintenanceCommand,
				{ readonly op: "telemetry.cliEnqueue" | "telemetry.cliClaim" | "telemetry.cliFinish" }
			>;
	  }
	| {
			readonly kind: "storage_snapshot";
			readonly command: Extract<import("@signet/core-binding").MaintenanceCommand, { readonly op: "storage.snapshot" }>;
	  };

export interface DbOwnerDomainKinds {
	readonly memory_write:
		| "memory.remember"
		| "memory.modify"
		| "memory.forget"
		| "memory.recover"
		| "memory.supersede"
		| "memory.recordAccess"
		| "memory.applyEmbedding"
		| "memory.deduplicate"
		| "memory.forgetStaleBatch"
		| "memory.setEmbeddingModel"
		| "memory.retireLegacyExtraction";
	readonly reflection_answer: "memory.answerReflection";
	readonly memory_lineage:
		| "lineage.invalidate"
		| "lineage.recordSessionCandidates"
		| "lineage.trackFts"
		| "lineage.sessionFeedback"
		| "memory.saveAggregate";
	readonly session_compaction_summary: "memory.commitCompaction";
	readonly organization_memory_purge: "memory.purgeAuthoredPage";
	readonly memory_head: "head.commit" | "head.read" | "head.inspect" | "head.publicationPlan" | "head.ackPublication";
	readonly agent_remove: "agent.setArchived" | "agent.archiveAndRemove" | "memory.retentionPage";
	readonly operator_job:
		| "agent.purgeBegin"
		| "agent.purgeNext"
		| "agent.purgeFinish"
		| "agent.purgeFail"
		| "agent.purgeStatus"
		| "job.cancel"
		| "job.requeue"
		| "job.prune";
	readonly document_admission: "job.admitDocument";
	readonly domain_job:
		| "job.leaseDocument"
		| "job.advanceDocument"
		| "job.applyDocumentChunk"
		| "job.settleDocument"
		| "job.deleteDocument"
		| "job.enqueueHints"
		| "job.leaseHints"
		| "job.renewHints"
		| "job.settleHints"
		| "job.releaseHints"
		| "job.failHints"
		| "job.recoverHints"
		| "job.leaseBoardProjection"
		| "job.applyBoardRecipient"
		| "job.settleBoardProjection"
		| "job.recoverBoardProjections";
	readonly transcript_capture_transition:
		| "capture.lease"
		| "capture.recordLivePrompt"
		| "capture.promote"
		| "capture.scheduleLiveIndex"
		| "capture.dropConflictingTurn"
		| "capture.recover"
		| "capture.settleUpload"
		| "capture.requeueQuarantined"
		| "capture.retryDead"
		| "capture.commitLiveTurn"
		| "capture.finish"
		| "capture.fail"
		| "capture.release"
		| "capture.drop"
		| "capture.defer"
		| "capture.scrub";
	readonly transcript_capture_enqueue: "capture.enqueue" | "capture.enqueueHook";
}

export type DbOwnerDomainRequest = {
	[K in keyof DbOwnerDomainKinds]: {
		readonly kind: K;
		readonly command: Extract<import("@signet/core-binding").DomainCommand, { readonly op: DbOwnerDomainKinds[K] }>;
	};
}[keyof DbOwnerDomainKinds];

export interface DbOwnerIsolationKinds {
	readonly classification:
		| "scope.resolveWrite"
		| "classification.read"
		| "classification.mutate"
		| "classification.import"
		| "classification.reconcileSupersede";
	readonly content_read: "content.read" | "content.publicResponse";
	readonly fts_partition: "fts.partition";
	readonly embedding_projection: "index.project" | "index.vectorRepairNeeded";
	readonly vector_search: "search.vector";
	readonly recall: "search.keyword" | "search.hybrid";
}

export type DbOwnerIsolationRequest = {
	[K in keyof DbOwnerIsolationKinds]: {
		readonly kind: K;
		readonly command: Extract<
			import("@signet/core-binding").IsolationCommand,
			{ readonly op: DbOwnerIsolationKinds[K] }
		>;
	};
}[keyof DbOwnerIsolationKinds];

export type DbOwnerWiredIsolationOperation =
	| "scope.resolveWrite"
	| "index.project"
	| "index.vectorRepairNeeded"
	| "fts.partition"
	| "classification.read"
	| "classification.mutate"
	| "classification.import"
	| "classification.reconcileSupersede"
	| "content.read"
	| "content.publicResponse"
	| "content.redactPointers"
	| "search.keyword"
	| "search.vector"
	| "search.hybrid";

export type DbOwnerRequest =
	| DbOwnerMaintenanceRequest
	| {
			readonly kind: "content_read";
			readonly body: string;
			readonly redaction: import("../../recall/scope/pointers").PointerRedaction;
	  }
	| Extract<DbOwnerIsolationRequest, { readonly command: { readonly op: DbOwnerWiredIsolationOperation } }>
	| {
			readonly kind: "session_start_candidates";
			readonly scope: import("../../recall/scope/read-scope").ReadScope;
			readonly limit: number;
	  }
	| { readonly kind: "auth_observations"; readonly observations: readonly AuthObservation[] }
	| {
			readonly kind: "session_checkpoint_write";
			readonly input: import("../../sessions/checkpoints").WriteCheckpointParams;
			readonly maxPerSession: number;
	  }
	| { readonly kind: "session_finalizer_author"; readonly agentId: string; readonly sessionKey: string }
	| { readonly kind: "session_limits"; readonly sessionId: string; readonly now: string }
	| { readonly kind: "transcript_capture_enqueue"; readonly input: CaptureEnqueueInput }
	| {
			readonly kind: "transcript_capture_transition";
			readonly input: import("../../transcripts/capture/owner").CaptureTransitionInput;
	  }
	| { readonly kind: "operator_job"; readonly request: import("../../runtime/operator/job-contract").OperatorRequest }
	| { readonly kind: "memory_head"; readonly request: MemoryHeadRequest }
	| { readonly kind: "initialize"; readonly agentsDir?: string }
	| {
			readonly kind: "query";
			readonly statement: DbOwnerStatement;
			readonly redactPointers?: import("../../recall/scope/pointers").PointerRedaction;
	  }
	| { readonly kind: "transaction"; readonly transaction: DbOwnerTransaction }
	| {
			readonly kind: "batch";
			readonly statements: readonly DbOwnerStatement[];
			readonly requireChanges?: boolean;
			readonly embeddingProjection?: import("../../embeddings/vectors/projection").EmbeddingProjectionRequest;
			readonly vectorShardSwap?: DbOwnerVectorShardSwap;
	  }
	| {
			readonly kind: "recall";
			readonly payload: DbOwnerRecallPayload;
	  }
	| { readonly kind: "vector_repair"; readonly input: DbOwnerVectorRepairInput }
	| { readonly kind: "source_snapshot_import"; readonly input: DbOwnerSourceSnapshotImport }
	| {
			readonly kind: "document_admission";
			readonly input: import("../../sources/imports/document-admission").DocumentAdmissionInput;
	  }
	| { readonly kind: "source_graph_index"; readonly input: DbOwnerSourceGraphIndex }
	| { readonly kind: "source_graph_file_purge"; readonly input: DbOwnerSourceGraphFilePurge }
	| { readonly kind: "source_graph_purge"; readonly input: DbOwnerSourceGraphPurge }
	| { readonly kind: "source_purge"; readonly input: DbOwnerSourcePurge }
	| { readonly kind: "agent_remove"; readonly input: AgentRemovalInput }
	| {
			readonly kind: "reflection_list";
			readonly scope: import("../../recall/scope/read-scope").ReadScope;
			readonly input: import("../../workers/reflection-owner").ReflectionListInput;
	  }
	| {
			readonly kind: "reflection_get";
			readonly scope: import("../../recall/scope/read-scope").ReadScope;
			readonly id: string;
	  }
	| { readonly kind: "diagnostics_schema"; readonly scope?: import("../../recall/scope/read-scope").ReadScope }
	| {
			readonly kind: "diagnostics_sample";
			readonly table: string;
			readonly limit: number;
			readonly offset: number;
			readonly scope?: import("../../recall/scope/read-scope").ReadScope;
	  }
	| {
			readonly kind: "search_telemetry_export_page";
			readonly query: import("../../telemetry/search/memory-search").MemorySearchTelemetryQuery;
			readonly cursor?: import("../../telemetry/search/memory-search").MemorySearchTelemetryCursor;
	  }
	| {
			readonly kind: "search_telemetry_read";
			readonly query: import("../../telemetry/search/memory-search").MemorySearchTelemetryQuery;
	  }
	| { readonly kind: "connector_errors"; readonly input: import("../../auth/audit-owner").ConnectorErrorRequest }
	| { readonly kind: "queue_diagnostics_read"; readonly scope: import("../../recall/scope/read-scope").ReadScope }
	| { readonly kind: "reflection_answer"; readonly input: ReflectionAnswerInput }
	| {
			readonly kind: "reflection_generate";
			readonly input: import("../../workers/reflection-owner").CreateDailyReflectionsInput;
	  }
	| {
			readonly kind: "organization_purge_plan";
			readonly classificationId?: string;
			readonly userId: string;
			readonly scope: import("../../recall/scope/read-scope").ReadScope;
	  }
	| {
			readonly kind: "organization_memory_purge";
			readonly classificationId?: string;
			readonly scope: import("../../recall/scope/read-scope").ReadScope;
			readonly userId: string;
			readonly author: WriteAuthor;
	  }
	| { readonly kind: "source_artifact_index"; readonly input: DbOwnerSourceArtifactIndex }
	| { readonly kind: "source_native_memory_index"; readonly input: DbOwnerNativeMemoryIndex }
	| { readonly kind: "source_artifact_purge"; readonly input: DbOwnerSourceArtifactPurge }
	| { readonly kind: "source_artifact_upsert"; readonly input: DbOwnerSourceArtifactUpsert }
	| { readonly kind: "source_artifact_upsert_batch"; readonly input: readonly DbOwnerSourceArtifactUpsert[] }
	| { readonly kind: "source_evidence_eligibility"; readonly input: DbOwnerSourceEvidenceEligibility }
	| {
			readonly kind: "session_transcript_lifecycle";
			readonly input: TranscriptLifecycleInput;
	  }
	| {
			readonly kind: "session_transcript_capture";
			readonly input: TranscriptCaptureInput;
	  }
	| {
			readonly kind: "session_transcript_delete";
			readonly input: TranscriptDeleteInput;
	  }
	| { readonly kind: "dreaming_evidence_coverage"; readonly input: DbOwnerDreamingEvidenceCoverage }
	| { readonly kind: "transcript_bulk_commit"; readonly input: DbOwnerTranscriptBulkCommit }
	| {
			readonly kind: "session_transcript_write";
			readonly input: SessionTranscriptWriteInput;
	  }
	| {
			readonly kind: "session_compaction_summary";
			readonly input: CompactionSummaryOwnerInput;
	  }
	| { readonly kind: "dreaming_hygiene_attention"; readonly input: DbOwnerDreamingHygieneAttention }
	| { readonly kind: "dreaming_surprisal_attention"; readonly input: DbOwnerDreamingSurprisalAttention }
	| { readonly kind: "dreaming_episodic_backlog"; readonly input: DbOwnerDreamingEpisodicBacklog }
	| { readonly kind: "dreaming_episodic_backlog_probe"; readonly input: DbOwnerDreamingEpisodicBacklogProbe }
	| { readonly kind: "dreaming_episodic_backlog_exists"; readonly input: DbOwnerDreamingEpisodicBacklogExists }
	| { readonly kind: "dreaming_read_scope"; readonly input: { readonly agentId: string; readonly passId?: string } }
	| { readonly kind: "dreaming_graph_read"; readonly input: DbOwnerDreamingGraphRead }
	| { readonly kind: "dreaming_evidence_search"; readonly input: DbOwnerDreamingEvidenceSearch }
	| { readonly kind: "dreaming_evidence_prepare"; readonly input: DbOwnerDreamingEvidencePreparation }
	| { readonly kind: "dreaming_imported_source_attention"; readonly agentId: string; readonly sourceId: string }
	| { readonly kind: "dreaming_evidence_source"; readonly input: DbOwnerDreamingEvidenceSource }
	| { readonly kind: "dreaming_evidence_review"; readonly input: DbOwnerDreamingEvidenceReview }
	| { readonly kind: "dreaming_pass_finalize"; readonly input: DbOwnerDreamingPassFinalize }
	| { readonly kind: "dreaming_review_due"; readonly input: DbOwnerDreamingReviewDue }
	| { readonly kind: "dreaming_evidence_classify"; readonly input: DbOwnerDreamingEvidenceClassify }
	| {
			readonly kind: "dreaming_evidence_manual_requeue";
			readonly input: {
				readonly agentId: string;
				readonly sourceKind: "memory" | "artifact" | "transcript" | "summary";
				readonly sourceId: string;
				readonly readScope: import("../../recall/scope/read-scope").ReadScope;
				readonly reviewed: boolean;
			};
	  }
	| { readonly kind: "dreaming_evidence_requeue"; readonly input: DbOwnerDreamingEvidenceRequeue }
	| { readonly kind: "embedding_migration_progress"; readonly configuredBaseUrl?: string }
	| { readonly kind: "health_ready" }
	| { readonly kind: "database_probe" }
	| { readonly kind: "diagnostics"; readonly trackerStats: DbOwnerProviderTrackerStats }
	| {
			readonly kind: "vector_backfill";
			readonly expectedDimensions: number;
			readonly maxBatches?: number;
			readonly batchSize?: number;
			readonly afterId?: string;
			readonly budgetMs?: number;
	  }
	| { readonly kind: "vacuum_conversion" }
	| { readonly kind: "incremental_vacuum"; readonly pages: number }
	| { readonly kind: "sleep"; readonly durationMs: number };

export interface DbOwnerRecallPayload {
	readonly params: unknown;
	readonly config: unknown;
	readonly agentId?: string;
	readonly query?: string;
	readonly queryEmbedding?: readonly number[] | null;
	readonly redactPointers?: import("../../recall/scope/pointers").PointerRedaction;
}

export type DbOwnerVectorRepairOperation = "resync" | "clean-orphans";

export interface DbOwnerVectorRepairAudit {
	readonly action: string;
	readonly actor: string;
	readonly reason: string;
	readonly actorType: "operator" | "agent" | "daemon";
	readonly requestId?: string;
}

export interface DbOwnerVectorRepairInput {
	readonly operation: DbOwnerVectorRepairOperation;
	readonly agentId: string;
	readonly checkpointId: string;
	readonly batchSize?: number;
	readonly maxVectorBytes?: number;
	readonly audit: DbOwnerVectorRepairAudit;
}

export type DbOwnerVectorRepairPhase = "orphan-vectors" | "missing-vectors" | "orphan-embeddings" | "complete";

export interface DbOwnerVectorRepairResult {
	readonly operation: DbOwnerVectorRepairOperation;
	readonly agentId: string;
	readonly checkpointId: string;
	readonly phase: DbOwnerVectorRepairPhase;
	readonly status: "running" | "complete" | "failed";
	readonly cursor: string | null;
	readonly processed: number;
	readonly skipped: number;
	readonly failed: number;
	readonly affected: number;
	readonly remaining: number;
	readonly remainingStatus: "none" | "some";
	readonly batchRows: number;
	readonly batchBytes: number;
	readonly batchProcessed: number;
	readonly batchSkipped: number;
	readonly batchFailed: number;
	readonly batchAffected: number;
	readonly operationId: string;
	readonly error?: string;
}

export interface DbOwnerDreamingHygieneAttention {
	readonly agentId: string;
	readonly compartmentId?: number | null;
	readonly limit?: number;
	readonly caps?: {
		readonly maxAspectsPerEntity: number;
		readonly maxAttributesPerAspect: number;
	};
}

export interface DbOwnerDreamingSurprisalAttention {
	readonly agentId: string;
	readonly compartmentId?: number | null;
	readonly config: {
		readonly enabled: boolean;
		readonly sampleSize: number;
		readonly minObservations: number;
		readonly neighborCount: number;
		readonly treeLeafSize: number;
		readonly maxCandidates: number;
		readonly minScore: number;
	};
}
export interface DbOwnerDreamingEpisodicBacklog {
	readonly agentId: string;
	readonly compartmentId?: number | null;
}
export interface DbOwnerDreamingEpisodicBacklogProbe {
	readonly agentId: string;
	readonly compartmentId?: number | null;
	readonly tokenThreshold: number;
	readonly maxSources: number;
}
export interface DbOwnerDreamingEpisodicBacklogExists {
	readonly agentId: string;
	readonly compartmentId?: number | null;
}

export interface DbOwnerDreamingGraphRead {
	readonly readScope?: ReadScope;
	readonly tool: "search_entities" | "get_entity" | "list_aspect_claims" | "validate_proposal";
	readonly agentId: string;
	readonly passId?: string;
	readonly query?: string;
	readonly type?: string;
	readonly entityId?: string;
	readonly aspectId?: string;
	readonly include?: readonly string[];
	readonly direction?: "incoming" | "outgoing" | "both";
	readonly limit?: number;
	readonly offset?: number;
	readonly name?: string;
	readonly value?: string;
}

export interface DbOwnerDreamingEvidenceSearch {
	readonly readScope?: ReadScope;
	readonly agentId: string;
	readonly evidenceLeaseMs?: number;
	readonly query?: string;
	readonly since?: string;
	readonly before?: string;
	readonly kind?: "memory" | "artifact" | "transcript" | "summary";
	readonly limit?: number;
	readonly sourceRef?: string;
	readonly offset?: number;
	readonly chunkSize?: number;
	readonly passId?: string;
	readonly evidenceChars?: number;
}

export type DbOwnerDreamingEvidencePreparation = {
	readonly agentId: string;
	readonly passId: string;
	readonly sourceRefs: readonly string[];
} & ({ readonly action: "lease"; readonly ttlMs: number } | { readonly action: "speakers" });

export interface DbOwnerDreamingEvidenceSource {
	readonly agentId: string;
	readonly passId?: string;
	readonly sourceRef: string;
}

export interface DbOwnerDreamingEvidenceReview {
	readonly agentId: string;
	readonly passId: string;
	readonly items: ReadonlyArray<{
		readonly sourceRef: string;
		readonly contentOffset: number;
		readonly through?: string;
	}>;
}

export interface DbOwnerDreamingPassFinalize {
	readonly passId: string;
	readonly mode: string;
	readonly agentId: string;
	readonly scopes: readonly string[];
	readonly transcriptManifestEntries: readonly unknown[];
	readonly tokensConsumed: number | null;
	readonly inputTokens: number | null;
	readonly outputTokens: number | null;
	readonly cacheReadTokens: number | null;
	readonly cacheCreationTokens: number | null;
	readonly peakContextTokens: number | null;
	readonly totalCost: number | null;
	readonly applied: number;
	readonly failed: number;
	readonly summary: string;
	readonly rejectedEvidence: readonly unknown[];
	readonly memoryHeadCommitInput: MemoryHeadCommitInput | null;
	readonly hasBacklogByScope: readonly { readonly scope: string; readonly hasBacklog: boolean }[];
	readonly nextWatermarkByScope: readonly { readonly scope: string; readonly watermark: string | null }[];
}

export interface DbOwnerDreamingReviewDue {
	readonly agentId?: string;
	readonly readScope?: import("../../recall/scope/read-scope").ReadScope;
	readonly nowMs: number;
	readonly limit: number;
}

export interface DbOwnerDreamingEvidenceOperation {
	readonly evidence?: readonly unknown[];
}

export interface DbOwnerDreamingEvidenceClassify {
	readonly agentId: string;
	readonly passId?: string;
	readonly result: unknown;
	readonly operations: readonly DbOwnerDreamingEvidenceOperation[];
}

export interface DbOwnerDreamingEvidenceRequeue {
	readonly nowMs: number;
	readonly policy: {
		readonly cooldownMs: number;
		readonly hourlyBudget: number;
		readonly maxAttempts: number;
	};
}

export interface DbOwnerProviderTrackerStats {
	readonly total: number;
	readonly successes: number;
	readonly failures: number;
	readonly timeouts: number;
}

export interface DbOwnerJob {
	readonly writePrincipal?: import("@signet/core").WritePrincipal;
	readonly id: string;
	readonly operation: string;
	readonly lane: DbOwnerLane;
	readonly allowWriteBlocked?: boolean;
	readonly workloadClass: DbOwnerWorkloadClass;
	readonly enqueuedAt: number;
	readonly deadlineAt: number;
	readonly estimatedWorkUnits: number;
	readonly cancellation: DbOwnerCancellation;
	readonly request: DbOwnerRequest;
}

export interface DbOwnerJobMetrics {
	readonly startedAt: number;
	readonly finishedAt: number;
}

export type DbOwnerCommand =
	| { readonly type: "submit"; readonly job: DbOwnerJob }
	| { readonly type: "cancel"; readonly jobId: string }
	| { readonly type: "set_write_blocked"; readonly blocked: boolean }
	| { readonly type: "retire_writes" }
	| { readonly type: "shutdown" };

export type DbOwnerFailureCause = "provider_unavailable" | "internal_error";

export interface DbOwnerSerializedError {
	readonly name: string;
	readonly message: string;
	readonly code?: string | number;
	readonly sqliteCode?: string | number;
	readonly causeFamily?: DbOwnerFailureCause;
}

type DbOwnerEventPayload =
	| { readonly type: "ready"; readonly pid: number }
	| { readonly type: "started"; readonly jobId: string; readonly workloadClass: DbOwnerWorkloadClass }
	| {
			readonly type: "migration_progress";
			readonly jobId: string;
			readonly sequence: number;
			readonly progress: import("@signet/core").MigrationProgress;
	  }
	| { readonly type: "migrations_complete"; readonly jobId: string }
	| {
			readonly type: "result";
			readonly jobId: string;
			readonly outcome: DbOwnerOutcome;
			readonly result?: unknown;
			readonly metrics?: DbOwnerJobMetrics;
			readonly error?: DbOwnerSerializedError;
	  }
	| { readonly type: "fatal"; readonly error: DbOwnerSerializedError };

export interface DbOwnerRelabelState {
	readonly marker: string;
	readonly unsettled: boolean;
}

export type DbOwnerEvent = DbOwnerEventPayload & {
	readonly authorityVersion?: string;
	readonly coreEpoch?: number;
	readonly relabelState?: DbOwnerRelabelState;
};

function serializedCauseFamily(error: unknown): DbOwnerFailureCause | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const causeFamily = (error as Record<string, unknown>).causeFamily;
	if (causeFamily === "provider_unavailable" || causeFamily === "internal_error") return causeFamily;
	return undefined;
}

function serializedErrorField(error: unknown, key: "code" | "sqliteCode"): string | number | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const value = (error as Record<string, unknown>)[key];
	return typeof value === "string" || typeof value === "number" ? value : undefined;
}

export function serializeError(error: unknown): DbOwnerSerializedError {
	const causeFamily = serializedCauseFamily(error);
	const code = serializedErrorField(error, "code");
	const nativeSqliteCode =
		error instanceof Error && error.name === "SQLiteError" && "errno" in error && typeof error.errno === "number"
			? error.errno
			: undefined;
	const sqliteCode = nativeSqliteCode ?? serializedErrorField(error, "sqliteCode");
	return {
		name: error instanceof Error ? error.name : "Error",
		message: error instanceof Error ? error.message : String(error),
		...(code === undefined ? {} : { code }),
		...(sqliteCode === undefined ? {} : { sqliteCode }),
		...(causeFamily === undefined ? {} : { causeFamily }),
	};
}
