import { attempt } from "../attempt";
import { rebuildBaseCompartmentFts, rebuildCompartmentFtsShards } from "../compartment-shards";
import { createMemoriesFts } from "../fts-schema";
import { up as baseline } from "./001-baseline";
import { up as pipelineV2 } from "./002-pipeline-v2";
import { up as uniqueContentHash } from "./003-unique-content-hash";
import { up as historyActorAndRetention } from "./004-history-actor-and-retention";
import { up as graphExtended } from "./005-graph-extended";
import { up as idempotencyKey } from "./006-idempotency-key";
import { up as documentsAndConnectors } from "./007-documents-and-connectors";
import { up as embeddingsUniqueHash } from "./008-embeddings-unique-hash";
import { up as summaryJobs } from "./009-summary-jobs";
import { up as umapCache } from "./010-umap-cache";
import { up as sessionScores } from "./011-session-scores";
import { up as scheduledTasks } from "./012-scheduled-tasks";
import { up as ingestionTracking } from "./013-ingestion-tracking";
import { up as telemetry } from "./014-telemetry";
import { up as sessionMemories } from "./015-session-memories";
import { up as sessionCheckpoints } from "./016-session-checkpoints";
import { up as taskSkills } from "./017-task-skills";
import { up as skillMeta } from "./018-skill-meta";
import { up as knowledgeStructure } from "./019-knowledge-structure";
import { up as sessionStructuralColumns } from "./020-predictor-comparisons";
import { up as checkpointStructural } from "./021-checkpoint-structural";
import { up as entityPinning } from "./022-entity-pinning";
import { up as retiredScorerGap23 } from "./023-predictor-columns";
import { up as retiredScorerGap24 } from "./024-predictor-comparison-columns";
import { up as agentFeedback } from "./025-agent-feedback";
import { up as retiredScorerGap26 } from "./026-predictor-training-pairs";
import { up as backfillCanonicalNames } from "./027-backfill-canonical-names";
import { up as losslessRetention } from "./028-lossless-retention";
import { up as sessionSummaryDag } from "./029-session-summary-dag";
import { up as nullableMemoryJobMemoryId } from "./030-nullable-memory-job-memory-id";
import { up as dependencyReason } from "./031-dependency-reason";
import { up as embeddingsVectorColumn } from "./032-embeddings-vector-column";
import { up as scope } from "./033-scope";
import { up as scopeAwareDedup } from "./034-scope-aware-dedup";
import { up as entityFts } from "./035-entity-fts";
import { up as dependencyConfidence } from "./036-dependency-confidence";
import { up as entityCommunities } from "./037-entity-communities";
import { up as memoryHints } from "./038-memory-hints";
import { up as dedupEntityDependencies } from "./039-dedup-entity-dependencies";
import { up as sessionTranscripts } from "./040-session-transcripts";
import { up as pathFeedback } from "./041-path-feedback";
import { up as sessionMemoriesAgentId } from "./042-session-memories-agent-id";
import { up as agentsTable } from "./043-agents-table";
import { up as memoryMdTemporalHead } from "./044-memory-md-temporal-head";
import { up as losslessWorkingMemoryHardening } from "./045-lossless-working-memory-hardening";
import { up as sessionSummaryUniqueness } from "./046-session-summary-uniqueness";
import { up as agentScopedTemporalUniqueness } from "./047-agent-scoped-temporal-uniqueness";
import { up as threadHeads } from "./048-thread-heads";
import { up as sessionExtractCursors } from "./049-session-extract-cursors";
import { up as relatedToAudit } from "./050-related-to-audit";
import { up as memoryMdRollingWindowLineage } from "./051-memory-md-rolling-window-lineage";
import { up as mcpInvocations } from "./052-mcp-invocations";
import { up as skillInvocations } from "./053-skill-invocations";
import { up as taskAgentScope } from "./054-task-agent-scope";
import { up as dreamingState } from "./055-dreaming-state";
import { up as agentScopedContentHash } from "./056-agent-scoped-content-hash";
import { up as memoriesFtsTokenizerRepair } from "./057-memories-fts-tokenizer-repair";
import { up as knowledgeGraphIndices } from "./058-knowledge-graph-indices";
import { up as entityAttributeClaimKey } from "./059-entity-attribute-claim-key";
import { up as entityAttributeGroupKey } from "./060-entity-attribute-group-key";
import { up as memoryArtifactSourceMtime } from "./061-memory-artifact-source-mtime";
import { up as memoryArtifactSoftDelete } from "./062-memory-artifact-soft-delete";
import { up as contentOnlyMemoriesFtsUpdate } from "./063-content-only-memories-fts-update";
import { up as sourceGraphProvenance } from "./064-source-graph-provenance";
import { up as sourceEmbeddingAgentScope } from "./065-source-embedding-agent-scope";
import { up as memorySearchTelemetry } from "./066-memory-search-telemetry";
import { up as ontologyProposals } from "./067-ontology-proposals";
import { up as dailyReflections } from "./068-daily-reflections";
import { up as dailyReflectionsMultipleInsights } from "./069-daily-reflections-multiple-insights";
import { up as ontologyControlPlaneState } from "./070-ontology-control-plane-state";
import { up as epistemicAssertions } from "./071-epistemic-assertions";
import { up as agentScopedIdempotencyKey } from "./072-agent-scoped-idempotency-key";
import { up as recallContextDedupe } from "./073-recall-context-dedupe";
import { up as aggregateMemoryLinks } from "./074-aggregate-memory-links";
import { up as memoryArtifactSourceProvenance } from "./075-memory-artifact-source-provenance";
import { up as temporalEdges } from "./076-temporal-edges";
import { up as entityAliases } from "./077-entity-aliases";
import { up as apiKeys } from "./078-api-keys";
import { up as transcriptCaptureJobs } from "./079-transcript-capture-jobs";
import { up as documentScopeColumns } from "./080-document-scope-columns";
import { up as aggregateEvidenceSources } from "./081-aggregate-evidence-sources";
import { up as skillInvocationsHarness } from "./082-skill-invocations-harness";
import { up as memoryLifecycleRepair } from "./083-memory-lifecycle-repair";
import { up as legacyMarkdownImportState } from "./084-legacy-markdown-import-state";
import { up as backfillRelationsToDependencies } from "./085-backfill-relations-to-dependencies";
import { up as summaryJobsContentHash } from "./086-summary-jobs-content-hash";
import { up as summaryJobsBoundaryReason } from "./087-summary-jobs-boundary-reason";
import { up as transcriptRecoveryFiles } from "./088-transcript-recovery-files";
import { up as jobCancellations } from "./089-job-cancellations";
import { up as jobArchive } from "./090-job-archive";
import { up as embeddingIndexGenerations } from "./091-embedding-index-generations";
import { up as embeddingStagingStore } from "./092-embedding-staging-store";
import { up as dreamingEvidenceCursor } from "./093-dreaming-evidence-cursor";
import { up as memoryKind } from "./094-memory-kind";
import { up as compactionRecallProjections } from "./095-compaction-recall-projections";
import { up as retireLegacyIngestion } from "./096-retire-legacy-ingestion";
import { up as dreamingFailureBackoff } from "./097-dreaming-failure-backoff";
import { up as dreamingEvidenceExclusions } from "./098-dreaming-evidence-exclusions";
import { up as dreamingToolCalls } from "./099-dreaming-tool-calls";
import { up as dreamingRunbook } from "./100-dreaming-runbook";
import { up as dreamingAttention } from "./101-dreaming-attention";
import { up as attributeSemanticMemories } from "./102-attribute-semantic-memories";
import { up as semanticMemoryKind } from "./103-semantic-memory-kind";
import { up as derivedMemoryProvenance } from "./104-derived-memory-provenance";
import { up as agentScopedEntityName } from "./105-agent-scoped-entity-name";
import { up as memoryReviewAfter } from "./106-memory-review-after";
import { up as dreamingPassUsage } from "./107-dreaming-pass-usage";
import { up as embeddingUsage } from "./108-embedding-usage";
import { up as telemetryInstall } from "./109-telemetry-install";
import { up as memoryMentionJoinIndex } from "./110-memory-mention-join-index";
import { up as telemetryFirstUse } from "./111-telemetry-first-use";
import { up as telemetryQueueOwnership } from "./112-telemetry-queue-ownership";
import { up as sessionClaims } from "./113-session-claims";
import { up as memoryTraversalHydrationIndex } from "./114-memory-traversal-hydration-index";
import { up as crossAgentMessageNotifications } from "./115-cross-agent-message-notifications";
import { up as acpDeliveryReconciliation } from "./116-acp-delivery-reconciliation";
import { up as retireSummaryWorker } from "./117-retire-summary-worker";
import { up as queuePressureIndices } from "./118-queue-pressure-indices";
import { up as telemetryVersionObservation } from "./119-telemetry-version-observation";
import { up as sourceLifecycleTelemetry } from "./120-source-lifecycle-telemetry";
import { up as telemetryDeliveryHealth } from "./121-telemetry-delivery-health";
import { up as dreamingEvidenceRetry } from "./122-dreaming-evidence-retry";
import { up as embeddingIndexFailures } from "./123-embedding-index-failures";
import { up as importedDerivedLifecycle } from "./124-import-derived-lifecycle";
import { up as memoryContentSafety } from "./125-memory-content-safety";
import { up as dreamingSurprisalAttention } from "./126-dreaming-surprisal-attention";
import { up as ontologyContradictions } from "./127-ontology-contradictions";
import { up as boundedQueueDiagnostics } from "./128-bounded-queue-diagnostics";
import { up as retireStructuralJobs } from "./129-retire-structural-jobs";
import { up as embeddingRepairState } from "./130-embedding-repair-state";
import { up as dreamingEvidenceConsumption } from "./131-dreaming-evidence-consumption";
import { up as observerScopedEpistemicAssertions } from "./132-observer-scoped-epistemic-assertions";
import { up as dreamingMemoryHead } from "./133-dreaming-memory-head";
import { up as scopeMemoryHeadEntries } from "./134-scope-memory-head-entries";
import { up as memoryHeadPublication } from "./135-memory-head-publication";
import { up as memoryHeadRevisions } from "./136-memory-head-revisions";
import { up as dreamingHeadManifest } from "./137-dreaming-head-manifest";
import { up as boundedStatusProjections } from "./138-bounded-status-projections";
import { up as nativeSourceSyncState } from "./139-native-source-sync-state";
import { up as transcriptRecoveryFrontier } from "./140-transcript-recovery-frontier";
import { up as sourceSyncCheckpoints } from "./141-source-sync-checkpoints";
import { up as sourceSyncFrontier } from "./142-source-sync-frontier";
import { up as embeddingIndexProgress } from "./143-embedding-index-progress";
import { up as memoryJobLeaseToken } from "./144-memory-job-lease-token";
import { up as dreamingEvidenceReviews } from "./145-dreaming-evidence-reviews";
import { up as sourceTranscriptImport } from "./146-source-transcript-import";
import { up as sourceImportReplayFileSlots } from "./147-source-import-replay-file-slots";
import { up as sourceImportAttemptProvenance } from "./148-source-import-attempt-provenance";
import { up as transcriptImportStateMachine } from "./149-transcript-import-state-machine";
import { up as memoryHeadFreshness } from "./150-memory-head-freshness";
import { up as transcriptImportBytes } from "./151-transcript-import-bytes";
import { up as memoryArtifactShaIndex } from "./152-memory-artifact-sha-index";
import { up as vectorRepairCheckpoints } from "./153-vector-repair-checkpoints";
import { up as transcriptCaptureSourceIdentity } from "./154-transcript-capture-source-identity";
import { up as sourceSyncFailures } from "./155-source-sync-failures";
import { up as embeddingRepairCheckpoints } from "./156-embedding-repair-checkpoints";
import { up as embeddingRepairProgress } from "./157-embedding-repair-progress";
import { up as dreamingCandidateScanIndex } from "./158-dreaming-candidate-scan-index";
import { up as retireObsoleteInvocationLedger } from "./159-retire-obsolete-invocation-ledger";
import { up as importAdmissionLedger } from "./160-import-admission-ledger";
import { up as entityPruneKeysetIndex } from "./161-entity-prune-keyset-index";
import { up as genericEntityPruneScanGeneration } from "./162-generic-entity-prune-scan-generation";
import { up as retireMemoryContentSafety } from "./163-retire-memory-content-safety";
import { up as claimEventTime } from "./164-claim-event-time";
import { up as dreamingHistory } from "./165-dreaming-history";
import { up as dreamingPassPeakContext } from "./166-dreaming-pass-peak-context";
import { up as memoriesFtsPorter } from "./167-memories-fts-porter";
import { up as retireSourceParagraphClaims } from "./168-retire-source-paragraph-claims";
import { up as dreamingEvidenceReviewCursor } from "./169-dreaming-evidence-review-cursor";
import { up as dependencyHistoryCompactionState } from "./170-dependency-history-compaction-state";
import { up as agentWakeAndMessageBoard } from "./171-agent-wake-and-message-board";
import { up as dreamingPassPolicy } from "./172-dreaming-pass-policy";
import { up as memoryArtifactNativePathIndex } from "./173-memory-artifact-native-path-index";
import { up as sessionTranscriptDeletions } from "./174-session-transcript-deletions";
import { up as memoryArtifactManifestPathRepair } from "./175-memory-artifact-manifest-path-repair";
import { up as organizationIdentity, artifacts as organizationIdentityArtifacts } from "./176-organization-identity";
import { up as classifications } from "./177-classifications";
import { up as writeInheritance, artifacts as writeInheritanceArtifacts } from "./178-write-inheritance";
import { up as dreamingEvidenceLeases } from "./179-dreaming-evidence-leases";
import { up as keySessionBinding, artifacts as keySessionBindingArtifacts } from "./181-key-session-binding";
import { up as hookTranscriptUploads, artifacts as hookTranscriptUploadArtifacts } from "./180-hook-transcript-uploads";
import { up as importClassification, artifacts as importClassificationArtifacts } from "./182-import-classification";
import { up as legacyChildScope, artifacts as legacyChildScopeArtifacts } from "./183-legacy-child-scope";
import { up as credentialAuthority, artifacts as credentialAuthorityArtifacts } from "./184-credential-authority";
import {
	up as importContentRegistry,
	artifacts as importContentRegistryArtifacts,
} from "./185-import-content-registry";
import {
	up as vectorAdmissionShards,
	artifacts as vectorAdmissionShardsArtifacts,
} from "./186-vector-admission-shards";
import { up as writeProvenance, artifacts as writeProvenanceArtifacts } from "./187-write-provenance";
import { up as ftsAdmissionShards, artifacts as ftsAdmissionShardsArtifacts } from "./188-fts-admission-shards";
import { up as ftsPartitionRepair, artifacts as ftsPartitionRepairArtifacts } from "./189-fts-partition-repair";
import { up as ftsAdmissionWriters, artifacts as ftsAdmissionWritersArtifacts } from "./190-fts-admission-writers";
import { up as hookFinalization, artifacts as hookFinalizationArtifacts } from "./191-hook-finalization";
import {
	up as supersedeAudienceRecords,
	artifacts as supersedeAudienceRecordsArtifacts,
} from "./192-supersede-audience-records";
import { up as organizationAgent, artifacts as organizationAgentArtifacts } from "./193-organization-agent";
import { up as everyoneTeam, artifacts as everyoneTeamArtifacts } from "./194-everyone-team";
import { up as organizationEmail, artifacts as organizationEmailArtifacts } from "./195-organization-email";
import { up as inviteMailToken, artifacts as inviteMailTokenArtifacts } from "./196-invite-mail-token";
import type { Migration, MigrationArtifacts, MigrationDb } from "./contract";

export type { Migration, MigrationArtifacts, MigrationDb } from "./contract";
export const MIGRATIONS: readonly Migration[] = [
	{
		version: 1,
		name: "baseline",
		up: baseline,
		artifacts: { tables: ["memories", "conversations", "embeddings"] },
	},
	{
		version: 2,
		name: "pipeline-v2",
		up: pipelineV2,
		artifacts: {
			tables: ["memory_history", "memory_jobs", "entities", "relations", "memory_entity_mentions"],
		},
	},
	{
		version: 3,
		name: "unique-content-hash",
		up: uniqueContentHash,
	},
	{
		version: 4,
		name: "history-actor-and-retention",
		up: historyActorAndRetention,
		artifacts: {
			columns: [{ table: "memory_history", column: "actor_type" }],
		},
	},
	{
		version: 5,
		name: "graph-extended",
		up: graphExtended,
		artifacts: {
			columns: [{ table: "entities", column: "canonical_name" }],
		},
	},
	{
		version: 6,
		name: "idempotency-key",
		up: idempotencyKey,
		artifacts: {
			columns: [{ table: "memories", column: "idempotency_key" }],
		},
	},
	{
		version: 7,
		name: "documents-and-connectors",
		up: documentsAndConnectors,
		artifacts: { tables: ["documents", "document_memories", "connectors"] },
	},
	{
		version: 8,
		name: "embeddings-unique-hash",
		up: embeddingsUniqueHash,
	},
	{
		version: 9,
		name: "summary-jobs",
		up: summaryJobs,
		artifacts: { tables: ["summary_jobs"] },
	},
	{
		version: 10,
		name: "umap-cache",
		up: umapCache,
		artifacts: { tables: ["umap_cache"] },
	},
	{
		version: 11,
		name: "session-scores",
		up: sessionScores,
		artifacts: { tables: ["session_scores"] },
	},
	{
		version: 12,
		name: "scheduled-tasks",
		up: scheduledTasks,
		artifacts: { tables: ["scheduled_tasks", "task_runs"] },
	},
	{
		version: 13,
		name: "ingestion-tracking",
		up: ingestionTracking,
		artifacts: {
			columns: [
				{ table: "memories", column: "source_path" },
				{ table: "memories", column: "source_section" },
			],
		},
	},
	{
		version: 14,
		name: "telemetry",
		up: telemetry,
		artifacts: { tables: ["telemetry_events"] },
	},
	{
		version: 15,
		name: "session-memories",
		up: sessionMemories,
		artifacts: {
			tables: ["session_memories"],
			columns: [
				{ table: "session_scores", column: "confidence" },
				{ table: "session_scores", column: "continuity_reasoning" },
			],
		},
	},
	{
		version: 16,
		name: "session-checkpoints",
		up: sessionCheckpoints,
		artifacts: { tables: ["session_checkpoints"] },
	},
	{
		version: 17,
		name: "task-skills",
		up: taskSkills,
		artifacts: {
			columns: [{ table: "scheduled_tasks", column: "skill_name" }],
		},
	},
	{
		version: 18,
		name: "skill-meta",
		up: skillMeta,
		artifacts: { tables: ["skill_meta"] },
	},
	{
		version: 19,
		name: "knowledge-structure",
		up: knowledgeStructure,
		artifacts: {
			tables: ["entity_aspects", "entity_attributes", "entity_dependencies", "task_meta"],
			columns: [{ table: "entities", column: "agent_id" }],
		},
	},
	{
		version: 20,
		name: "session-structural-columns",
		up: sessionStructuralColumns,
		artifacts: {
			columns: [
				{ table: "session_memories", column: "entity_slot" },
				{ table: "session_memories", column: "aspect_slot" },
				{ table: "session_memories", column: "is_constraint" },
				{ table: "session_memories", column: "structural_density" },
			],
		},
	},
	{
		version: 21,
		name: "checkpoint-structural",
		up: checkpointStructural,
		artifacts: {
			columns: [{ table: "session_checkpoints", column: "focal_entity_ids" }],
		},
	},
	{
		version: 22,
		name: "entity-pinning",
		up: entityPinning,
		artifacts: {
			columns: [
				{ table: "entities", column: "pinned" },
				{ table: "entities", column: "pinned_at" },
			],
		},
	},
	{
		version: 23,
		name: "retired-scorer-gap",
		up: retiredScorerGap23,
	},
	{
		version: 24,
		name: "retired-scorer-gap",
		up: retiredScorerGap24,
	},
	{
		version: 25,
		name: "agent-feedback",
		up: agentFeedback,
		artifacts: {
			columns: [{ table: "session_memories", column: "agent_relevance_score" }],
		},
	},
	{
		version: 26,
		name: "retired-scorer-gap",
		up: retiredScorerGap26,
	},
	{
		version: 27,
		name: "backfill-canonical-names",
		up: backfillCanonicalNames,
	},
	{
		version: 28,
		name: "lossless-retention",
		up: losslessRetention,
	},
	{
		version: 29,
		name: "session-summary-dag",
		up: sessionSummaryDag,
	},
	{
		version: 30,
		name: "nullable-memory-job-memory-id",
		up: nullableMemoryJobMemoryId,
	},
	{
		version: 31,
		name: "dependency-reason",
		up: dependencyReason,
		artifacts: {
			columns: [
				{ table: "entity_dependencies", column: "reason" },
				{ table: "entities", column: "last_synthesized_at" },
			],
		},
	},
	{
		version: 32,
		name: "embeddings-vector-column",
		up: embeddingsVectorColumn,
		artifacts: {
			columns: [{ table: "embeddings", column: "vector", optional: true }],
		},
	},
	{
		version: 33,
		name: "scope",
		up: scope,
		artifacts: {
			columns: [{ table: "memories", column: "scope" }],
		},
	},
	{
		version: 34,
		name: "scope-aware-dedup",
		up: scopeAwareDedup,
	},
	{
		version: 35,
		name: "entity-fts",
		up: entityFts,
	},
	{
		version: 36,
		name: "dependency-confidence",
		up: dependencyConfidence,
		artifacts: {
			columns: [{ table: "entity_dependencies", column: "confidence" }],
		},
	},
	{
		version: 37,
		name: "entity-communities",
		up: entityCommunities,
		artifacts: {
			tables: ["entity_communities"],
			columns: [{ table: "entities", column: "community_id" }],
		},
	},
	{
		version: 38,
		name: "memory-hints",
		up: memoryHints,
		artifacts: { tables: ["memory_hints"] },
	},
	{
		version: 39,
		name: "dedup-entity-dependencies",
		up: dedupEntityDependencies,
	},
	{
		version: 40,
		name: "session-transcripts",
		up: sessionTranscripts,
		artifacts: { tables: ["session_transcripts"] },
	},
	{
		version: 41,
		name: "path-feedback",
		up: pathFeedback,
		artifacts: {
			tables: [
				"path_feedback_events",
				"path_feedback_stats",
				"entity_retrieval_stats",
				"entity_cooccurrence",
				"path_feedback_sessions",
			],
			columns: [{ table: "session_memories", column: "path_json" }],
		},
	},
	{
		version: 42,
		name: "session-memories-agent-id",
		up: sessionMemoriesAgentId,
		artifacts: {
			columns: [{ table: "session_memories", column: "agent_id" }],
		},
	},
	{
		version: 43,
		name: "agents-table",
		up: agentsTable,
		artifacts: {
			tables: ["agents"],
			columns: [
				{ table: "memories", column: "agent_id" },
				{ table: "memories", column: "visibility" },
			],
		},
	},
	{
		version: 44,
		name: "memory-md-temporal-head",
		up: memoryMdTemporalHead,
		artifacts: {
			columns: [
				{ table: "session_summaries", column: "source_type" },
				{ table: "session_summaries", column: "source_ref" },
				{ table: "session_summaries", column: "meta_json" },
			],
		},
	},
	{
		version: 45,
		name: "lossless-working-memory-hardening",
		up: losslessWorkingMemoryHardening,
		artifacts: {
			tables: ["session_transcripts_fts", "memory_md_heads"],
			columns: [
				{ table: "session_transcripts", column: "updated_at" },
				{ table: "summary_jobs", column: "agent_id" },
				{ table: "session_scores", column: "agent_id" },
			],
		},
	},
	{
		version: 46,
		name: "session-summary-uniqueness",
		up: sessionSummaryUniqueness,
	},
	{
		version: 47,
		name: "agent-scoped-temporal-uniqueness",
		up: agentScopedTemporalUniqueness,
	},
	{
		version: 48,
		name: "thread-heads",
		up: threadHeads,
		artifacts: {
			tables: ["memory_thread_heads"],
		},
	},
	{
		version: 49,
		name: "session-extract-cursors",
		up: sessionExtractCursors,
		artifacts: {
			tables: ["session_extract_cursors"],
		},
	},
	{
		version: 50,
		name: "related-to-audit",
		up: relatedToAudit,
		artifacts: {
			tables: ["entity_dependency_history"],
		},
	},
	{
		version: 51,
		name: "memory-md-rolling-window-lineage",
		up: memoryMdRollingWindowLineage,
		artifacts: {
			tables: ["memory_artifacts", "memory_artifact_tombstones", "memory_artifacts_fts"],
			columns: [
				{ table: "summary_jobs", column: "session_id" },
				{ table: "summary_jobs", column: "trigger" },
				{ table: "summary_jobs", column: "captured_at" },
				{ table: "summary_jobs", column: "started_at" },
				{ table: "summary_jobs", column: "ended_at" },
			],
		},
	},
	{
		version: 52,
		name: "mcp-invocations",
		up: mcpInvocations,
	},
	{
		version: 53,
		name: "skill-invocations",
		up: skillInvocations,
		artifacts: {
			tables: ["skill_invocations"],
		},
	},
	{
		version: 54,
		name: "task-agent-scope",
		up: taskAgentScope,
		artifacts: {
			tables: ["task_scope_hints"],
		},
	},
	{
		version: 55,
		name: "dreaming-state",
		up: dreamingState,
		artifacts: {
			tables: ["dreaming_state", "dreaming_passes"],
		},
	},
	{
		version: 56,
		name: "agent-scoped-content-hash",
		up: agentScopedContentHash,
	},
	{
		version: 57,
		name: "memories-fts-tokenizer-repair",
		up: memoriesFtsTokenizerRepair,
	},
	{
		version: 58,
		name: "knowledge-graph-indices",
		up: knowledgeGraphIndices,
	},
	{
		version: 59,
		name: "entity-attribute-claim-key",
		up: entityAttributeClaimKey,
		artifacts: {
			columns: [{ table: "entity_attributes", column: "claim_key" }],
		},
	},
	{
		version: 60,
		name: "entity-attribute-group-key",
		up: entityAttributeGroupKey,
		artifacts: {
			columns: [{ table: "entity_attributes", column: "group_key" }],
		},
	},
	{
		version: 61,
		name: "memory-artifact-source-mtime",
		up: memoryArtifactSourceMtime,
		artifacts: {
			columns: [{ table: "memory_artifacts", column: "source_mtime_ms" }],
		},
	},
	{
		version: 62,
		name: "memory-artifact-soft-delete",
		up: memoryArtifactSoftDelete,
		artifacts: {
			columns: [
				{ table: "memory_artifacts", column: "is_deleted" },
				{ table: "memory_artifacts", column: "deleted_at" },
			],
		},
	},
	{
		version: 63,
		name: "content-only-memories-fts-update",
		up: contentOnlyMemoriesFtsUpdate,
	},
	{
		version: 64,
		name: "source-graph-provenance",
		up: sourceGraphProvenance,
		artifacts: {
			columns: [
				{ table: "entities", column: "source_path" },
				{ table: "entity_communities", column: "source_path" },
				{ table: "entity_attributes", column: "source_path" },
				{ table: "entity_dependencies", column: "source_path" },
			],
		},
	},
	{
		version: 65,
		name: "source-embedding-agent-scope",
		up: sourceEmbeddingAgentScope,
		artifacts: {
			columns: [{ table: "embeddings", column: "agent_id", optional: true }],
		},
	},
	{
		version: 66,
		name: "memory-search-telemetry",
		up: memorySearchTelemetry,
		artifacts: {
			tables: ["memory_search_telemetry"],
		},
	},
	{
		version: 67,
		name: "ontology-proposals",
		up: ontologyProposals,
		artifacts: {
			tables: ["ontology_proposals"],
			columns: [
				{ table: "entity_attributes", column: "proposal_id" },
				{ table: "entity_attributes", column: "proposal_evidence" },
				{ table: "entity_dependencies", column: "proposal_id" },
				{ table: "entity_dependencies", column: "proposal_evidence" },
			],
		},
	},
	{
		version: 68,
		name: "daily-reflections",
		up: dailyReflections,
		artifacts: {
			tables: ["daily_reflections"],
		},
	},
	{
		version: 69,
		name: "daily-reflections-multiple-insights",
		up: dailyReflectionsMultipleInsights,
		artifacts: {
			tables: ["daily_reflections"],
		},
	},
	{
		version: 70,
		name: "ontology-control-plane-state",
		up: ontologyControlPlaneState,
		artifacts: {
			columns: [
				{ table: "entities", column: "status" },
				{ table: "entity_aspects", column: "status" },
				{ table: "entity_attributes", column: "version" },
				{ table: "entity_attributes", column: "version_root_id" },
				{ table: "entity_attributes", column: "previous_attribute_id" },
				{ table: "entity_dependencies", column: "status" },
			],
		},
	},
	{
		version: 71,
		name: "epistemic-assertions",
		up: epistemicAssertions,
		artifacts: {
			tables: ["epistemic_assertions"],
		},
	},
	{
		version: 72,
		name: "agent-scoped-idempotency-key",
		up: agentScopedIdempotencyKey,
		artifacts: {
			columns: [
				{ table: "memories", column: "idempotency_key" },
				{ table: "memories", column: "runtime_path" },
			],
		},
	},
	{
		version: 73,
		name: "recall-context-dedupe",
		up: recallContextDedupe,
		artifacts: {
			tables: ["session_context_epochs", "session_recall_events"],
		},
	},
	{
		version: 74,
		name: "aggregate-memory-links",
		up: aggregateMemoryLinks,
		artifacts: {
			tables: ["aggregate_memory_sources"],
		},
	},
	{
		version: 75,
		name: "memory-artifact-source-provenance",
		up: memoryArtifactSourceProvenance,
		artifacts: {
			columns: [
				{ table: "memory_artifacts", column: "source_id" },
				{ table: "memory_artifacts", column: "source_root" },
				{ table: "memory_artifacts", column: "source_external_id" },
				{ table: "memory_artifacts", column: "source_parent_path" },
				{ table: "memory_artifacts", column: "source_meta_json" },
			],
		},
	},
	{
		version: 76,
		name: "temporal-edges",
		up: temporalEdges,
		artifacts: {
			tables: ["temporal_edges"],
		},
	},
	{
		version: 77,
		name: "entity-aliases",
		up: entityAliases,
		artifacts: {
			tables: ["entity_aliases"],
		},
	},
	{
		version: 78,
		name: "api-keys",
		up: apiKeys,
		artifacts: {
			tables: ["api_keys"],
		},
	},
	{
		version: 79,
		name: "transcript-capture-jobs",
		up: transcriptCaptureJobs,
		artifacts: {
			tables: ["transcript_capture_jobs"],
		},
	},
	{
		version: 80,
		name: "document-scope-columns",
		up: documentScopeColumns,
		artifacts: {
			columns: [
				{ table: "documents", column: "agent_id" },
				{ table: "documents", column: "project" },
			],
		},
	},
	{
		version: 81,
		name: "aggregate-evidence-sources",
		up: aggregateEvidenceSources,
		artifacts: {
			tables: ["aggregate_evidence_sources"],
		},
	},
	{
		version: 82,
		name: "skill-invocations-harness",
		up: skillInvocationsHarness,
		artifacts: {
			columns: [
				{ table: "skill_invocations", column: "harness" },
				{ table: "skill_invocations", column: "tool_use_id" },
			],
		},
	},
	{
		version: 83,
		name: "memory-lifecycle-repair",
		up: memoryLifecycleRepair,
		artifacts: {
			tables: ["transcript_capture_jobs", "aggregate_evidence_sources", "entity_dependencies"],
			columns: [
				{ table: "documents", column: "agent_id" },
				{ table: "documents", column: "project" },
				{ table: "memories", column: "superseded_by" },
				{ table: "memories", column: "superseded_at" },
				{ table: "memories", column: "superseded_reason" },
			],
		},
	},
	{
		version: 84,
		name: "legacy-markdown-import-state",
		up: legacyMarkdownImportState,
		artifacts: {
			tables: ["legacy_markdown_imports", "legacy_markdown_chunks"],
		},
	},
	{
		version: 85,
		name: "backfill-relations-to-dependencies",
		up: backfillRelationsToDependencies,
		artifacts: {
			tables: ["entity_dependencies"],
		},
	},
	{
		version: 86,
		name: "summary-jobs-content-hash",
		up: summaryJobsContentHash,
		artifacts: {
			columns: [{ table: "summary_jobs", column: "content_hash" }],
		},
	},
	{
		version: 87,
		name: "summary-jobs-boundary-reason",
		up: summaryJobsBoundaryReason,
		artifacts: {
			columns: [{ table: "summary_jobs", column: "boundary_reason" }],
		},
	},
	{
		version: 88,
		name: "transcript-recovery-files",
		up: transcriptRecoveryFiles,
		artifacts: {
			tables: ["transcript_recovery_files"],
		},
	},
	{
		version: 89,
		name: "job-cancellations",
		up: jobCancellations,
		artifacts: {
			tables: ["job_cancellations"],
		},
	},
	{
		version: 90,
		name: "job-archive",
		up: jobArchive,
		artifacts: {
			tables: ["job_archive"],
		},
	},
	{
		version: 91,
		name: "embedding-index-generations",
		up: embeddingIndexGenerations,
		artifacts: { tables: ["embedding_index_state"] },
	},
	{
		version: 92,
		name: "embedding-staging-store",
		up: embeddingStagingStore,
		artifacts: { tables: ["embeddings_staging"] },
	},
	{
		version: 93,
		name: "dreaming-evidence-cursor",
		up: dreamingEvidenceCursor,
		artifacts: { columns: [{ table: "dreaming_state", column: "evidence_cursor" }] },
	},
	{
		version: 94,
		name: "memory-kind",
		up: memoryKind,
		artifacts: {
			columns: [
				{ table: "memories", column: "memory_kind" },
				{ table: "memories", column: "evidence_meta" },
			],
		},
	},
	{
		version: 95,
		name: "compaction-recall-projections",
		up: compactionRecallProjections,
	},
	{
		version: 96,
		name: "retire-legacy-ingestion",
		up: retireLegacyIngestion,
	},
	{
		version: 97,
		name: "dreaming-failure-backoff",
		up: dreamingFailureBackoff,
		artifacts: { columns: [{ table: "dreaming_state", column: "last_failure_at" }] },
	},
	{
		version: 98,
		name: "dreaming-evidence-exclusions",
		up: dreamingEvidenceExclusions,
		artifacts: { tables: ["dreaming_evidence_exclusions"] },
	},
	{
		version: 99,
		name: "dreaming-tool-calls",
		up: dreamingToolCalls,
		artifacts: { tables: ["dreaming_tool_calls"] },
	},
	{
		version: 100,
		name: "dreaming-runbook",
		up: dreamingRunbook,
		artifacts: {
			columns: [
				{ table: "dreaming_passes", column: "evidence_window_json" },
				{ table: "dreaming_passes", column: "runbook_json" },
			],
		},
	},
	{
		version: 101,
		name: "dreaming-attention",
		up: dreamingAttention,
		artifacts: { tables: ["dreaming_attention"] },
	},
	{
		version: 102,
		name: "attribute-semantic-memories",
		up: attributeSemanticMemories,
	},
	{
		version: 103,
		name: "semantic-memory-kind",
		up: semanticMemoryKind,
	},
	{
		version: 104,
		name: "derived-memory-provenance",
		up: derivedMemoryProvenance,
		artifacts: {
			tables: ["derived_memory_sources"],
			columns: [{ table: "memories", column: "stale_at" }],
		},
	},
	{
		version: 105,
		name: "agent-scoped-entity-name",
		up: agentScopedEntityName,
	},
	{
		version: 106,
		name: "memory-review-after",
		up: memoryReviewAfter,
		artifacts: {
			columns: [{ table: "memories", column: "review_after" }],
		},
	},
	{
		version: 107,
		name: "dreaming-pass-usage",
		up: dreamingPassUsage,
		artifacts: {
			columns: [
				{ table: "dreaming_passes", column: "tokens_input" },
				{ table: "dreaming_passes", column: "tokens_output" },
				{ table: "dreaming_passes", column: "tokens_cache_read" },
				{ table: "dreaming_passes", column: "tokens_cache_write" },
				{ table: "dreaming_passes", column: "tokens_cost" },
			],
		},
	},
	{
		version: 108,
		name: "embedding-usage",
		up: embeddingUsage,
		artifacts: {
			tables: ["embedding_usage"],
		},
	},
	{
		version: 109,
		name: "telemetry-install",
		up: telemetryInstall,
		artifacts: {
			tables: ["telemetry_install"],
		},
	},
	{
		version: 110,
		name: "memory-mention-join-index",
		up: memoryMentionJoinIndex,
	},
	{
		version: 111,
		name: "telemetry-first-use",
		up: telemetryFirstUse,
		artifacts: {
			columns: [
				{ table: "telemetry_install", column: "first_remember_at" },
				{ table: "telemetry_install", column: "first_recall_at" },
			],
		},
	},
	{
		version: 112,
		name: "telemetry-queue-ownership",
		up: telemetryQueueOwnership,
		artifacts: {
			columns: [
				{ table: "telemetry_events", column: "source" },
				{ table: "telemetry_events", column: "claim_token" },
				{ table: "telemetry_events", column: "claimed_at" },
			],
		},
	},
	{
		version: 113,
		name: "session-claims",
		up: sessionClaims,
		artifacts: {
			tables: ["session_claims"],
			columns: [
				{ table: "session_claims", column: "agent_id" },
				{ table: "session_claims", column: "harness" },
				{ table: "session_claims", column: "expires_at" },
				{ table: "session_claims", column: "end_marker" },
			],
		},
	},
	{
		version: 114,
		name: "memory-traversal-hydration-index",
		up: memoryTraversalHydrationIndex,
	},
	{
		version: 115,
		name: "cross-agent-message-notifications",
		up: crossAgentMessageNotifications,
		artifacts: {
			tables: ["cross_agent_messages", "cross_agent_message_receipts"],
		},
	},
	{
		version: 116,
		name: "acp-delivery-reconciliation",
		up: acpDeliveryReconciliation,
		artifacts: {
			columns: [
				{ table: "cross_agent_messages", column: "delivery_state" },
				{ table: "cross_agent_messages", column: "delivery_attempt_id" },
				{ table: "cross_agent_messages", column: "delivery_lease_expires_at" },
				{ table: "cross_agent_messages", column: "acp_base_url" },
				{ table: "cross_agent_messages", column: "acp_target_agent_name" },
			],
		},
	},
	{
		version: 117,
		name: "retire-summary-worker",
		up: retireSummaryWorker,
		artifacts: {
			columns: [
				{ table: "session_transcripts", column: "completed_at" },
				{ table: "session_transcripts", column: "content_hash" },
			],
		},
	},
	{
		version: 118,
		name: "queue-pressure-indices",
		up: queuePressureIndices,
	},
	{
		version: 119,
		name: "telemetry-version-observation",
		up: telemetryVersionObservation,
		artifacts: { columns: [{ table: "telemetry_install", column: "last_seen_version" }] },
	},
	{
		version: 120,
		name: "source-lifecycle-telemetry",
		up: sourceLifecycleTelemetry,
		artifacts: { tables: ["source_lifecycle_state"] },
	},
	{
		version: 121,
		name: "telemetry-delivery-health",
		up: telemetryDeliveryHealth,
		artifacts: {
			tables: ["telemetry_delivery_state"],
			columns: [
				{ table: "telemetry_events", column: "delivery_attempts" },
				{ table: "telemetry_events", column: "last_attempt_at" },
				{ table: "telemetry_events", column: "sent_at" },
				{ table: "telemetry_events", column: "last_failure_code" },
			],
		},
	},
	{
		version: 122,
		name: "dreaming-evidence-retry",
		up: dreamingEvidenceRetry,
		artifacts: {
			columns: [
				{ table: "dreaming_evidence_exclusions", column: "failure_class" },
				{ table: "dreaming_evidence_exclusions", column: "source_fingerprint" },
				{ table: "dreaming_evidence_exclusions", column: "retry_count" },
				{ table: "dreaming_evidence_exclusions", column: "last_requeued_at" },
			],
		},
	},
	{
		version: 123,
		name: "embedding-index-failures",
		up: embeddingIndexFailures,
		artifacts: { tables: ["embedding_index_failures"] },
	},
	{
		version: 124,
		name: "import-derived-lifecycle",
		up: importedDerivedLifecycle,
		artifacts: {
			tables: ["imported_source_lifecycle"],
		},
	},
	{
		version: 125,
		name: "memory-content-safety",
		up: memoryContentSafety,
	},
	{
		version: 126,
		name: "dreaming-surprisal-attention",
		up: dreamingSurprisalAttention,
		artifacts: { tables: ["dreaming_attention"] },
	},
	{
		version: 127,
		name: "ontology-contradictions",
		up: ontologyContradictions,
		artifacts: { tables: ["ontology_contradictions"] },
	},
	{
		version: 128,
		name: "bounded-queue-diagnostics",
		up: boundedQueueDiagnostics,
	},
	{
		version: 129,
		name: "retire-structural-jobs",
		up: retireStructuralJobs,
	},
	{
		version: 130,
		name: "embedding-repair-state",
		up: embeddingRepairState,
		artifacts: { tables: ["embedding_repair_budget", "embedding_repair_backoff"] },
	},
	{
		version: 131,
		name: "dreaming-evidence-consumption",
		up: dreamingEvidenceConsumption,
		artifacts: { tables: ["dreaming_evidence_consumption"] },
	},
	{
		version: 132,
		name: "observer-scoped-epistemic-assertions",
		up: observerScopedEpistemicAssertions,
		artifacts: { tables: ["epistemic_assertions"] },
	},
	{
		version: 133,
		name: "dreaming-memory-head",
		up: dreamingMemoryHead,
		artifacts: { tables: ["memory_head_revisions", "memory_head_entries", "memory_head_revision_entries"] },
	},
	{
		version: 134,
		name: "scope-memory-head-entries",
		up: scopeMemoryHeadEntries,
		artifacts: { tables: ["memory_head_entries"] },
	},
	{
		version: 135,
		name: "memory-head-publication",
		up: memoryHeadPublication,
		artifacts: { tables: ["memory_head_publications"] },
	},
	{
		version: 136,
		name: "memory-head-revisions",
		up: memoryHeadRevisions,
		artifacts: { tables: ["memory_head_revisions"] },
	},
	{
		version: 137,
		name: "dreaming-head-manifest",
		up: dreamingHeadManifest,
		artifacts: {
			columns: [
				{ table: "dreaming_passes", column: "head_revision" },
				{ table: "dreaming_passes", column: "head_hash" },
			],
		},
	},
	{
		version: 138,
		name: "bounded-status-projections",
		up: boundedStatusProjections,
		artifacts: {
			tables: ["transcript_capture_status", "memories_duplicate_hash_counts", "memories_diagnostics_state"],
		},
	},
	{
		version: 139,
		name: "native-source-sync-state",
		up: nativeSourceSyncState,
		artifacts: { tables: ["native_source_sync_state"] },
	},
	{
		version: 140,
		name: "transcript-recovery-frontier",
		up: transcriptRecoveryFrontier,
		artifacts: { tables: ["transcript_recovery_frontiers"] },
	},
	{
		version: 141,
		name: "source-sync-checkpoints",
		up: sourceSyncCheckpoints,
		artifacts: { tables: ["source_sync_checkpoints"] },
	},
	{
		version: 142,
		name: "source-sync-frontier",
		up: sourceSyncFrontier,
		artifacts: { columns: [{ table: "source_sync_checkpoints", column: "frontier" }] },
	},
	{
		version: 143,
		name: "embedding-index-progress",
		up: embeddingIndexProgress,
		artifacts: {
			columns: [
				{ table: "embedding_index_state", column: "migration_phase" },
				{ table: "embedding_index_state", column: "progress_staged" },
				{ table: "embedding_index_state", column: "progress_total" },
				{ table: "embedding_index_state", column: "projection_cursor_last_id" },
				{ table: "embedding_index_state", column: "projection_cursor_slot" },
				{ table: "embedding_index_state", column: "no_progress_ticks" },
				{ table: "embedding_index_state", column: "provider_endpoint" },
			],
		},
	},
	{
		version: 144,
		name: "memory-job-lease-token",
		up: memoryJobLeaseToken,
		artifacts: { columns: [{ table: "memory_jobs", column: "lease_token" }] },
	},
	{
		version: 145,
		name: "dreaming-evidence-reviews",
		up: dreamingEvidenceReviews,
		artifacts: { tables: ["dreaming_evidence_reviews"] },
	},
	{
		version: 146,
		name: "source-transcript-import",
		up: sourceTranscriptImport,
		artifacts: {
			tables: [
				"source_import_jobs",
				"source_import_files",
				"source_import_records",
				"transcript_import_conversations",
				"source_import_record_attempts",
			],
			columns: [
				{ table: "session_transcripts", column: "source_id" },
				{ table: "session_transcripts", column: "source_record_id" },
				{ table: "session_transcripts", column: "source_meta_json" },
			],
		},
	},
	{
		version: 147,
		name: "source-import-replay-file-slots",
		up: sourceImportReplayFileSlots,
		artifacts: { tables: ["source_import_files"] },
	},
	{
		version: 148,
		name: "source-import-attempt-provenance",
		up: sourceImportAttemptProvenance,
		artifacts: { columns: [{ table: "source_import_record_attempts", column: "source_id" }] },
	},
	{
		version: 149,
		name: "transcript-import-state-machine",
		up: transcriptImportStateMachine,
		artifacts: {
			columns: [
				{ table: "source_import_jobs", column: "duplicate_mode" },
				{ table: "source_import_jobs", column: "next_attempt_at" },
				{ table: "source_import_files", column: "error" },
			],
		},
	},
	{
		version: 150,
		name: "memory-head-freshness",
		up: memoryHeadFreshness,
		artifacts: {
			columns: [
				{ table: "memory_md_heads", column: "is_current" },
				{ table: "dreaming_passes", column: "head_base_revision" },
			],
		},
	},
	{
		version: 151,
		name: "transcript-import-bytes",
		up: transcriptImportBytes,
		artifacts: {
			tables: [
				"source_import_chunks",
				"source_import_capacity",
				"source_import_migrations",
				"source_import_migration_streams",
				"source_import_migration_counts",
			],
			columns: [
				{ table: "source_import_files", column: "storage_state" },
				{ table: "source_import_files", column: "upload_generation" },
				{ table: "source_import_files", column: "upload_offset" },
				{ table: "source_import_files", column: "upload_size" },
				{ table: "source_import_files", column: "upload_digest" },
				...["checkpoint_line_number", "reserved_bytes", "original_path"].map((column) => ({
					table: "source_import_files",
					column,
				})),
				...["retry_count", "cleanup_state", "retry_cursor", "retry_requested"].map((column) => ({
					table: "source_import_jobs",
					column,
				})),
			],
		},
	},
	{
		version: 152,
		name: "memory-artifact-sha-index",
		up: memoryArtifactShaIndex,
		artifacts: { indexes: ["idx_memory_artifacts_agent_sha"] },
	},
	{
		version: 153,
		name: "vector-repair-checkpoints",
		up: vectorRepairCheckpoints,
		artifacts: { tables: ["vector_repair_checkpoints"] },
	},
	{
		version: 154,
		name: "transcript-capture-source-identity",
		up: transcriptCaptureSourceIdentity,
		artifacts: {
			columns: [
				{ table: "transcript_capture_jobs", column: "source_identity" },
				{ table: "transcript_capture_jobs", column: "source_sha256" },
				{ table: "transcript_capture_jobs", column: "source_size_bytes" },
				{ table: "transcript_capture_jobs", column: "source_mtime_ms" },
				{ table: "transcript_capture_jobs", column: "source_format" },
				{ table: "transcript_capture_jobs", column: "audit_path" },
			],
		},
	},
	{
		version: 155,
		name: "source-sync-failures",
		up: sourceSyncFailures,
		artifacts: { tables: ["source_sync_failures"], indexes: ["idx_source_sync_failures_active"] },
	},
	{
		version: 156,
		name: "embedding-repair-checkpoints",
		up: embeddingRepairCheckpoints,
		artifacts: { tables: ["embedding_repair_checkpoints"] },
	},
	{
		version: 157,
		name: "embedding-repair-progress",
		up: embeddingRepairProgress,
		artifacts: {
			tables: ["embedding_repair_progress"],
			columns: [{ table: "embedding_repair_checkpoints", column: "profile_fingerprint" }],
		},
	},
	{
		version: 158,
		name: "dreaming-candidate-scan-index",
		up: dreamingCandidateScanIndex,
		artifacts: { indexes: ["idx_memories_agent_kind"] },
	},
	{
		version: 159,
		name: "retire-obsolete-invocation-ledger",
		up: retireObsoleteInvocationLedger,
	},
	{
		version: 160,
		name: "import-admission-ledger",
		up: importAdmissionLedger,
		artifacts: {
			tables: ["import_admission_ledger", "import_admission_events"],
			indexes: ["idx_import_admission_status", "idx_import_admission_events_key"],
			columns: [
				...["workspace_id", "request_fingerprint", "source_id", "lease_token", "lease_expires_at", "attempt_count"].map(
					(column) => ({ table: "import_admission_ledger", column }),
				),
			],
		},
	},
	{
		version: 161,
		name: "entity-prune-keyset-index",
		up: entityPruneKeysetIndex,
		artifacts: { indexes: ["idx_entities_agent_updated_id"] },
	},
	{
		version: 162,
		name: "generic-entity-prune-scan-generation",
		up: genericEntityPruneScanGeneration,
		artifacts: { tables: ["generic_entity_prune_scan_state"] },
	},
	{
		version: 163,
		name: "retire-memory-content-safety",
		up: retireMemoryContentSafety,
	},
	{
		version: 164,
		name: "claim-event-time",
		up: claimEventTime,
		artifacts: {
			columns: ["occurred_start", "occurred_end", "valid_from", "valid_until", "time_precision"].map((column) => ({
				table: "entity_attributes",
				column,
			})),
		},
	},
	{
		version: 165,
		name: "dreaming-history",
		up: dreamingHistory,
		artifacts: {
			tables: ["dreaming_history_nodes"],
			indexes: ["idx_dreaming_history_nodes_pass"],
			columns: [{ table: "dreaming_passes", column: "scope_key" }],
		},
	},
	{
		version: 166,
		name: "dreaming-pass-peak-context",
		up: dreamingPassPeakContext,
		artifacts: { columns: [{ table: "dreaming_passes", column: "tokens_peak_context" }] },
	},
	{
		version: 167,
		name: "memories-fts-porter",
		up: memoriesFtsPorter,
	},
	{
		version: 168,
		name: "retire-source-paragraph-claims",
		up: retireSourceParagraphClaims,
	},
	{
		version: 169,
		name: "dreaming-evidence-review-cursor",
		up: dreamingEvidenceReviewCursor,
		artifacts: {
			columns: [
				{ table: "dreaming_evidence_consumption", column: "cursor_basis" },
				{ table: "dreaming_evidence_consumption", column: "stalled_passes" },
			],
		},
	},
	{
		version: 170,
		name: "dependency-history-compaction-state",
		up: dependencyHistoryCompactionState,
		artifacts: {
			tables: ["dependency_history_compaction_state"],
		},
	},
	{
		version: 171,
		name: "agent-wake-and-message-board",
		up: agentWakeAndMessageBoard,
		artifacts: {
			columns: [
				{ table: "cross_agent_message_wakes", column: "session_key" },
				{ table: "board_threads", column: "last_post_at" },
				{ table: "board_posts", column: "projected_at" },
				{ table: "board_posts", column: "seq" },
				{ table: "board_reads", column: "last_read_post_seq" },
				{ table: "board_notices", column: "notified_post_seq" },
			],
			tables: [
				"cross_agent_message_wakes",
				"board_topics",
				"board_threads",
				"board_thread_tags",
				"board_posts",
				"board_reads",
				"board_notices",
			],
		},
	},
	{
		version: 172,
		name: "dreaming-pass-policy",
		up: dreamingPassPolicy,
		artifacts: {
			tables: ["dreaming_policies"],
			columns: [
				{ table: "dreaming_passes", column: "policy_hash" },
				{ table: "dreaming_passes", column: "policy_source" },
			],
		},
	},
	{
		version: 173,
		name: "memory-artifact-native-path-index",
		up: memoryArtifactNativePathIndex,
		artifacts: { indexes: ["idx_memory_artifacts_native_paths"] },
	},
	{
		version: 174,
		name: "session-transcript-deletions",
		up: sessionTranscriptDeletions,
		artifacts: {
			tables: [
				"session_transcript_deletions",
				"session_transcript_deleted_prefixes",
				"session_transcript_deleted_positions",
				"session_transcript_deleted_sources",
				"session_transcript_delete_files",
			],
			indexes: [
				"idx_session_delete_files_pending",
				"idx_session_delete_source_lookup",
				"idx_memories_session_delete_source",
				"idx_capture_jobs_session_delete",
				"idx_import_records_session_delete",
			],
			columns: [
				{ table: "source_import_records", column: "redacted_bytes" },
				{ table: "session_transcript_deletions", column: "pending_start" },
				{ table: "session_transcript_deletions", column: "lifecycle_intent_seq" },
				{ table: "session_transcript_deleted_prefixes", column: "origin" },
			],
		},
	},
	{
		version: 175,
		name: "memory-artifact-manifest-path-repair",
		up: memoryArtifactManifestPathRepair,
	},
	{ version: 176, name: "organization-identity", up: organizationIdentity, artifacts: organizationIdentityArtifacts },
	{
		version: 177,
		name: "classifications",
		up: classifications,
		artifacts: {
			tables: [
				"classifications",
				"classification_audience",
				"classification_appliers",
				"compartments",
				"compartment_members",
				"classification_assignments",
				"evidence_citations",
				"classification_access_version",
			],
			columns: [{ table: "memories", column: "compartment_id" }],
		},
	},
	{ version: 178, name: "write-inheritance", up: writeInheritance, artifacts: writeInheritanceArtifacts },
	{
		version: 179,
		name: "dreaming-evidence-leases",
		foreignKeysOff: true,
		up: dreamingEvidenceLeases,
		artifacts: {
			tables: ["dreaming_evidence_leases", "dreaming_classification_epoch", "dreaming_pass_classification_epochs"],
			indexes: [
				"idx_dreaming_evidence_lease_partition",
				"idx_dreaming_evidence_consumption_partition",
				"idx_dreaming_evidence_consumption_label",
				"idx_dreaming_evidence_reviews_partition",
				"idx_dreaming_evidence_reviews_label",
				"idx_dreaming_evidence_exclusions_partition",
				"idx_dreaming_evidence_exclusions_label",

				"idx_entities_partition_name",
				"idx_entity_aspects_partition_name",
				"idx_memory_head_entries_partition",
				"idx_dreaming_attention_partition",
				"idx_head_revision_identity_citation",
				"idx_dreaming_evidence_leases_pass",
				"idx_dreaming_history_nodes_partition",
				"idx_dreaming_history_nodes_pass",
				"idx_dreaming_state_partition",
				"idx_memory_artifacts_dreaming_partition_path",
				"idx_memory_artifacts_dreaming_partition_sha",
				"idx_memory_entity_mentions_compartment",
				"idx_derived_memory_sources_compartment",
				"idx_memory_history_compartment",
				"idx_relations_compartment",
				"idx_dreaming_citation_purge_lookup",
				"idx_entity_aliases_compartment",
				"idx_memory_head_revisions_partition",
				"idx_memory_head_revision_entries_partition",
				"idx_memory_head_publications_partition",
			],
			columns: [
				{ table: "memory_entity_mentions", column: "agent_id" },
				{ table: "memory_entity_mentions", column: "compartment_id" },
				{ table: "memory_entity_mentions", column: "dreaming_pass_id" },
				{ table: "derived_memory_sources", column: "agent_id" },
				{ table: "derived_memory_sources", column: "compartment_id" },
				{ table: "derived_memory_sources", column: "dreaming_pass_id" },
				{ table: "memory_history", column: "agent_id" },
				{ table: "memory_history", column: "compartment_id" },
				{ table: "memory_history", column: "dreaming_pass_id" },
				{ table: "relations", column: "agent_id" },
				{ table: "relations", column: "compartment_id" },
				{ table: "relations", column: "dreaming_pass_id" },
				{ table: "entity_aliases", column: "compartment_id" },
				{ table: "entity_aliases", column: "dreaming_pass_id" },
				{ table: "ontology_proposals", column: "dreaming_pass_id" },
				{ table: "dreaming_evidence_consumption", column: "compartment_id" },
				{ table: "dreaming_evidence_reviews", column: "compartment_id" },
				{ table: "dreaming_evidence_exclusions", column: "compartment_id" },

				{ table: "entities", column: "dreaming_pass_id" },
				{ table: "dreaming_attention", column: "dreaming_pass_id" },
				{ table: "dreaming_state", column: "compartment_id" },
				{ table: "memory_head_revisions", column: "is_current" },
				{ table: "memory_head_entries", column: "pass_id" },
				{ table: "memory_head_entries", column: "id" },
				{ table: "memory_head_revision_entries", column: "pass_id" },
				{ table: "memory_head_revision_entries", column: "revision_id" },
				{ table: "memory_head_revisions", column: "compartment_id" },
				{ table: "memory_head_publications", column: "compartment_id" },
			],
		},
	},
	{
		version: 180,
		name: "hook-transcript-uploads",
		up: hookTranscriptUploads,
		artifacts: hookTranscriptUploadArtifacts,
	},
	{
		version: 181,
		name: "key-session-binding",
		up: keySessionBinding,
		artifacts: keySessionBindingArtifacts,
	},
	{
		version: 182,
		name: "import-classification",
		up: importClassification,
		artifacts: importClassificationArtifacts,
	},
	{
		version: 183,
		name: "legacy-child-scope",
		up: legacyChildScope,
		artifacts: legacyChildScopeArtifacts,
	},
	{ version: 184, name: "credential-authority", up: credentialAuthority, artifacts: credentialAuthorityArtifacts },
	{
		version: 185,
		name: "import-content-registry",
		up: importContentRegistry,
		artifacts: importContentRegistryArtifacts,
	},
	{
		version: 186,
		name: "vector-admission-shards",
		up: vectorAdmissionShards,
		artifacts: vectorAdmissionShardsArtifacts,
	},
	{ version: 187, name: "write-provenance", up: writeProvenance, artifacts: writeProvenanceArtifacts },
	{ version: 188, name: "fts-admission-shards", up: ftsAdmissionShards, artifacts: ftsAdmissionShardsArtifacts },
	{ version: 189, name: "fts-partition-repair", up: ftsPartitionRepair, artifacts: ftsPartitionRepairArtifacts },
	{ version: 190, name: "fts-admission-writers", up: ftsAdmissionWriters, artifacts: ftsAdmissionWritersArtifacts },
	{ version: 191, name: "hook-finalization", up: hookFinalization, artifacts: hookFinalizationArtifacts },
	{
		version: 192,
		name: "supersede-audience-records",
		up: supersedeAudienceRecords,
		artifacts: supersedeAudienceRecordsArtifacts,
	},
	{ version: 193, name: "organization-agent", up: organizationAgent, artifacts: organizationAgentArtifacts },
	{ version: 194, name: "everyone-team", up: everyoneTeam, artifacts: everyoneTeamArtifacts },
	{ version: 195, name: "organization-email", up: organizationEmail, artifacts: organizationEmailArtifacts },
	{ version: 196, name: "invite-mail-token", up: inviteMailToken, artifacts: inviteMailTokenArtifacts },
];
function checksum(m: Migration): string {
	let h = 0;
	const s = `${m.version}:${m.name}`;
	for (let i = 0; i < s.length; i++) {
		h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
	}
	return h.toString(16);
}
function ensureMetaTables(db: MigrationDb): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version INTEGER PRIMARY KEY,
			applied_at TEXT NOT NULL,
			checksum TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS schema_migrations_audit (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			version INTEGER NOT NULL,
			applied_at TEXT NOT NULL,
			duration_ms INTEGER,
			checksum TEXT
		);
	`);
}
function currentVersion(db: MigrationDb): number {
	const row = db.prepare("SELECT MAX(version) as version FROM schema_migrations").get();
	if (!row) return 0;
	const v = row.version;
	return typeof v === "number" ? v : 0;
}
function hasBogusVersion(db: MigrationDb): boolean {
	const current = currentVersion(db);
	if (current < 2) return false;
	const cols = db.prepare("PRAGMA table_info(memories)").all();
	return !cols.filter(hasStringName).some((r) => r.name === "content_hash");
}
function repairBogusVersion(db: MigrationDb): void {
	if (!hasBogusVersion(db)) return;
	db.exec("DELETE FROM schema_migrations WHERE version > 0");
}
function hasStringName(row: Record<string, unknown>): row is { name: string } {
	return typeof row.name === "string";
}
function hasNumericVersion(row: Record<string, unknown>): row is { version: number } {
	return typeof row.version === "number";
}
function existingTables(db: MigrationDb): Set<string> {
	const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
	return new Set(rows.filter(hasStringName).map((r) => r.name));
}
function existingIndexes(db: MigrationDb): Set<string> {
	const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all();
	return new Set(rows.filter(hasStringName).map((r) => r.name));
}
function tableColumns(db: MigrationDb, table: string, cache: Map<string, Set<string>>): Set<string> {
	let cols = cache.get(table);
	if (cols) return cols;
	const rows = db.prepare(`PRAGMA table_info("${table}")`).all();
	cols = new Set(rows.filter(hasStringName).map((r) => r.name));
	cache.set(table, cols);
	return cols;
}

function missingArtifact(
	db: MigrationDb,
	artifacts: MigrationArtifacts,
	tables: Set<string>,
	indexes: Set<string>,
	colCache: Map<string, Set<string>>,
): string | undefined {
	for (const table of artifacts.tables ?? []) {
		if (!tables.has(table)) return `table "${table}"`;
	}
	for (const column of artifacts.columns ?? []) {
		if (!tables.has(column.table)) {
			if (column.optional) continue;
			return `column "${column.table}.${column.column}" (table missing)`;
		}
		if (!tableColumns(db, column.table, colCache).has(column.column)) {
			if (column.optional) continue;
			return `column "${column.table}.${column.column}"`;
		}
	}
	for (const index of artifacts.indexes ?? []) {
		if (!indexes.has(index)) return `index "${index}"`;
	}
	return undefined;
}
function findPhantomVersions(db: MigrationDb, precomputedApplied?: Set<number>): Set<number> {
	const tables = existingTables(db);
	const indexes = existingIndexes(db);
	const colCache = new Map<string, Set<string>>();
	const phantoms = new Set<number>();
	const applied = precomputedApplied ?? appliedVersions(db);

	for (const migration of MIGRATIONS) {
		const artifacts = migration.artifacts;
		if (
			artifacts &&
			migration.version !== 1 &&
			applied.has(migration.version) &&
			missingArtifact(db, artifacts, tables, indexes, colCache)
		)
			phantoms.add(migration.version);
	}

	return phantoms;
}
function repairPhantomMigrations(db: MigrationDb): Set<number> {
	const applied = appliedVersions(db);
	const phantoms = findPhantomVersions(db, applied);

	for (const version of phantoms) {
		const migration = MIGRATIONS.find((m) => m.version === version);
		if (migration) {
			console.error(
				`[signet] phantom migration v${migration.version} (${migration.name}): artifact missing — will re-run`,
			);
		}
		db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(version);
		applied.delete(version);
	}

	return applied;
}
function appliedVersions(db: MigrationDb): Set<number> {
	const rows = db.prepare("SELECT version FROM schema_migrations").all();
	return new Set(rows.filter(hasNumericVersion).map((r) => r.version));
}
function verifyArtifacts(db: MigrationDb, migration: Migration): void {
	const artifacts = migration.artifacts;
	if (!artifacts) return;
	const missing = missingArtifact(db, artifacts, existingTables(db), existingIndexes(db), new Map());
	if (missing)
		throw new Error(
			`Post-DDL verification failed: migration ${migration.version} (${migration.name}) declares ${missing} but it was not created`,
		);
}
export function hasPendingMigrations(db: MigrationDb): boolean {
	ensureMetaTables(db);
	const applied = appliedVersions(db);
	const isBogus =
		applied.has(2) &&
		!db
			.prepare("PRAGMA table_info(memories)")
			.all()
			.filter(hasStringName)
			.some((r) => r.name === "content_hash");
	const hasNew = MIGRATIONS.some((m) => !applied.has(m.version));
	const phantoms = findPhantomVersions(db, applied);
	return isBogus || hasNew || phantoms.size > 0;
}
export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;
const RESERVED_PARALLEL_MIGRATIONS = new Set([178, 179]);
function assertMigrationsSequence(): void {
	for (let i = 1; i < MIGRATIONS.length; i++) {
		const prev = MIGRATIONS[i - 1];
		const curr = MIGRATIONS[i];
		if (prev === undefined || curr === undefined) continue;
		let expected = prev.version + 1;
		while (expected < curr.version && RESERVED_PARALLEL_MIGRATIONS.has(expected)) expected++;
		if (curr.version !== expected) {
			throw new Error(
				`MIGRATIONS invariant violated: version ${curr.version} (${curr.name}) ` +
					`must be exactly ${expected} (prev: ${prev.name})`,
			);
		}
	}
}
export interface MigrationProgress {
	readonly version: number;
	readonly name: string;
	readonly completedOperations: number;
	readonly phase: "running" | "complete";
}

export function runMigrations(db: MigrationDb, onProgress?: (progress: MigrationProgress) => void): void {
	assertMigrationsSequence();

	ensureMetaTables(db);
	repairBogusVersion(db);
	const applied = repairPhantomMigrations(db);
	const batch = createInitialMigrationBatch(db, applied.size === 0);

	try {
		for (const migration of MIGRATIONS) {
			if (applied.has(migration.version)) continue;
			if (migration.foreignKeysOff) batch.pause();
			else batch.resume();
			applyMigration(db, migration, applied, onProgress);
		}
	} finally {
		batch.finish();
	}
}

function createInitialMigrationBatch(db: MigrationDb, brandNew: boolean) {
	let open = false;
	const resume = (): void => {
		if (!brandNew || open) return;
		open =
			attempt(() => {
				db.exec("BEGIN IMMEDIATE");
				return true;
			}) === true;
	};
	const pause = (): void => {
		if (!open) return;
		open = false;
		db.exec("COMMIT");
	};
	return { resume, pause, finish: pause };
}

function applyMigration(
	db: MigrationDb,
	migration: Migration,
	applied: ReadonlySet<number>,
	onProgress: ((progress: MigrationProgress) => void) | undefined,
): void {
	let completedOperations = 0;
	const report = (phase: MigrationProgress["phase"] = "running"): void => {
		onProgress?.({ version: migration.version, name: migration.name, completedOperations, phase });
	};
	const completed = (): void => {
		completedOperations++;
		report();
	};
	const observed: MigrationDb =
		onProgress === undefined
			? db
			: {
					exec: (sql) => {
						db.exec(sql);
						completed();
					},
					prepare: (sql) => {
						const statement = db.prepare(sql);
						return {
							run: (...args) => {
								statement.run(...args);
								completed();
							},
							get: (...args) => {
								const row = statement.get(...args);
								completed();
								return row;
							},
							all: (...args) => {
								const rows = statement.all(...args);
								completed();
								return rows;
							},
							finalize: () => statement.finalize?.(),
						};
					},
				};
	report();
	const start = Date.now();
	const cs = checksum(migration);
	const foreignKeys = db.prepare("PRAGMA foreign_keys").get()?.foreign_keys;
	if (migration.foreignKeysOff) {
		db.exec("PRAGMA foreign_keys=OFF");
		if (db.prepare("PRAGMA foreign_keys").get()?.foreign_keys === 1)
			throw new Error(`Migration ${migration.version} requires an outermost migration transaction`);
	}
	db.exec(`SAVEPOINT migration_${migration.version}`);
	try {
		migration.up(observed);
		if (applied.has(177) && migration.version < 177) {
			rebuildBaseCompartmentFts(db);
			rebuildCompartmentFtsShards(db);
			createMemoriesFts(db);
		}

		verifyArtifacts(db, migration);

		db.prepare(
			`INSERT OR REPLACE INTO schema_migrations
				 (version, applied_at, checksum)
				 VALUES (?, ?, ?)`,
		).run(migration.version, new Date().toISOString(), cs);

		db.prepare(
			`INSERT INTO schema_migrations_audit
				 (version, applied_at, duration_ms, checksum)
				 VALUES (?, ?, ?, ?)`,
		).run(migration.version, new Date().toISOString(), Date.now() - start, cs);

		db.exec(`RELEASE migration_${migration.version}`);
	} catch (err) {
		db.exec(`ROLLBACK TO SAVEPOINT migration_${migration.version}`);
		db.exec(`RELEASE migration_${migration.version}`);
		const detail = err instanceof Error ? err.message : String(err);
		throw new Error(
			`Migration ${migration.version} (${migration.name}) failed: ${detail}\n\nYour data is safe — the failed migration was rolled back.\nPlease report this at https://github.com/Signet-AI/signetai/issues\nwith the error message above and your signetai version.`,
		);
	} finally {
		if (migration.foreignKeysOff && foreignKeys === 1) db.exec("PRAGMA foreign_keys=ON");
	}
	report("complete");
}
