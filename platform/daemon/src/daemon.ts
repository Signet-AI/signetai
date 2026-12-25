#!/usr/bin/env node
import { workspaceLayoutStartup } from "./workspace/layout-startup";
import { type ListenPlan, localAllReadScope } from "@signet/core";
import { stopProjectionWorkers } from "./embeddings/vectors/projection-worker-client";
import { stopContentCompute } from "./transcripts/content/client";
import { abortHookUploadWork, purgeExpiredHookUploads } from "./transcripts/capture/hook-uploads";
import type { Server } from "node:net";
import { stopAuthObservations } from "./auth/observations";
import { LOCAL_AUTHOR } from "./auth/audit-owner";
import { startClassificationRecovery } from "./memory/classifications/classifications";
import { requestMemoryHead } from "./dreaming/head/head";
import { stopPiAgentWorkers } from "./inference/providers/pi-agent-client";

import "./http/server/bun-socket-polyfill";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { opendir, readFile as readFileAsync, stat as statAsync, unlink as unlinkAsync } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import {
	type AgentDefinition,
	buildArchitectureDoc,
	configuredRoutingTargetRefs,
	DAEMON_RUNTIME_ENV,
	formatWorkspacePreflightError,
	identityModeManagesFiles,
	loadConfiguredHarnesses,
	loadIdentityMode,
	loadSourcesConfig,
	normalizeAgentRosterEntry,
	parseRoutingConfig,
	parseRoutingTargetRef,
	parseSimpleYaml,
	preflightWorkspace,
	redactCredentials,
	resolveDefaultBasePath,
	resolveWorkspaceLayout,
	routingTargetLocality,
	spawnHidden as spawn,
	stripSignetBlock,
} from "@signet/core";
import { watch } from "chokidar";
import { Hono } from "hono";
import { resolveDaemonAgentId } from "./agents/identity/agent-id";
import { yieldEvery } from "./runtime/concurrency/async-yield";
import { createAuthMiddleware, createToken, requirePermission } from "./auth";
import {
	pauseOrganizationRuntime,
	startOrganizationRuntime,
	stopOrganizationRuntime,
} from "./auth/organization-runtime";
import { bindWithRetry } from "./http/server/bind-with-retry";
import { internalSelfHost, planDaemonListen, recordDaemonListen } from "./http/server/listen-plan";
import { refuseOutsideLocalAuthority } from "./http/server/local-authority";
import {
	migrateConfig,
	migrateEmbeddingBaseUrl,
	migrateInferenceProviders,
	migrateLegacyRoutingToRegistry,
	migrateRetiredExtractionWriterConfig,
	migrateRetiredMemoryPipelineRoutingV9,
	migrateSessionSynthesisRoute,
} from "./config/migration";
import { clearAllPresence, reconcileAcpDeliveries } from "./agents/cross-agent/messages";
import { readRetainedMigrationVerifyStatus } from "./db/integrity/migration-startup";
import { initializeOperatorRestart, reconcileSupervisedRestart } from "./runtime/operator/restart";
import { resolveDaemonRestartMode } from "./runtime/shutdown/restart";
import {
	closeDbOwnerDuringShutdown,
	createShutdownRequestGate,
	forceExitDuringShutdownFlush,
	runShutdownCleanup,
} from "./runtime/shutdown/shutdown";
import {
	getDatabaseIntegrityStatus,
	publishDatabaseIntegrityStatus,
	resetGlobalIntegrityLatch,
} from "./db/integrity/integrity";
import {
	closeDbAccessor,
	DatabaseIntegrityCorruptError,
	getDbAccessor,
	getVectorRuntimeStatus,
	initDbAccessorLite,
	initDbAccessorReadOnly,
	pendingMigrationBackupPath,
	pruneMigrationBackupsAfterIntegrity,
	setDatabaseIntegrityWritesBlocked,
	VEC_EMBEDDING_POST_READY_BUDGET_MS,
} from "./db/owner/accessor";
import {
	createDbOwnerClient,
	DB_OWNER_SURVIVABLE_CODES,
	type DbOwnerClient,
	type DbOwnerClientOptions,
	DbOwnerError,
} from "./db/owner/client";
import {
	closeRegisteredDbOwnerMaintenance,
	createDbOwnerMaintenance,
	type DbOwnerMaintenance,
	ownerQueryAll,
	ownerQueryOne,
	ownerRunStatement,
	ownerTransaction,
	registerDbOwnerMaintenance,
	ownerHasPendingVecBackfill,
} from "./db/maintenance/maintenance";
import {
	closeDbOwner,
	dbOwnerBatch,
	dbOwnerQuery,
	getDbOwnerForAccessor,
	registerDbOwnerClient,
	ownerStatement,
} from "./db/owner/runtime";
import { ownerReadOne } from "./db/owner/sql";
import { startVacuumConversionWorker, type VacuumConversionHandle } from "./db/maintenance/vacuum-worker";
import {
	createDeferredRuntimeGate,
	createDeferredRuntimeScheduler,
	releaseDeferredRuntimeGateIfSafe,
} from "./runtime/startup/deferred-runtime-gate";
import type { QueuePressureSnapshot } from "./telemetry/diagnostics/queue";
import { importDocument } from "./sources/imports/document-import-service";
import { startDeferredRuntimeAfterDreaming } from "./dreaming/passes/startup";
import { fetchEmbedding } from "./inference/embeddings/fetch";
import { type EmbeddingIndexMigrationHandle, startEmbeddingIndexMigration } from "./embeddings/index/migration";
import {
	type VectorProjectionMaintenanceHandle,
	startVectorProjectionMaintenance,
} from "./embeddings/vectors/projection-maintenance";
import {
	type EmbeddingIndexStateRow,
	parseEmbeddingIndexStateRow,
	resolveActiveEmbeddingConfigFromState,
} from "./embeddings/index/state";
import { type EmbeddingTrackerHandle, startEmbeddingTracker } from "./embeddings/index/tracker";
import { initFeatureFlags } from "./config/feature-flags";
import { writeFileIfChangedAsync } from "./sources/providers/filesystem/file-sync";
import { completeFtsStartupRecovery } from "./db/integrity/fts-startup-recovery";
import { stopHarnessHealth } from "./harness/health/health";
import {
	getSynthesisWorker as getSynthesisRenderWorker,
	setSynthesisWorker as setSynthesisRenderWorker,
	sweepStaleSessions,
} from "./http/hooks/hooks";
import { closeSignetHttpServer, createSignetHttpServer } from "./http/server/server";
import { workspaceSocketPath } from "@signet/core/local-endpoint";
import {
	blockOrganizationWithoutTeamMode,
	refuseAuthMode,
	setOrganizationRequiresTeam,
} from "./auth/organization-mode-guard";
import { organizationRequiresTeamMode } from "./auth/organization-store";
import { resumeConversionAfterBoot } from "./workspace/conversion";
import { bindLocalEndpoint, unavailableLocalEndpoint } from "./http/server/local-endpoint";
import { loadRemoteHostFeatures } from "./runtime/operator/settings";
import {
	admitUnderAuthority,
	registerOrganizationModeApplier,
	reloadAuthority,
} from "./auth/organization-mode-transition";
import { cancelRemoteAccess, teardownRemoteExposure } from "./http/server/remote-access";
import { syncAgentWorkspaces } from "./harness/identity/sync";
import { DbOwnedImportAdmissionLedger } from "./sources/imports/admission-ledger";
import { admitImport } from "./sources/imports/inbox";
import {
	MIGRATION_VERIFY_FAILED_STATUS,
	MIGRATION_VERIFY_PARKED_STATUS,
	nextIncrementalIntegrityRetryDelay,
	readMigrationVerifyCheckpoint,
	runIncrementalDatabaseIntegrityCheck,
} from "./db/integrity/incremental";
import {
	getOrCreateInferenceRouter,
	type InferenceStatusSummary,
	isInferenceRouterConfigPath,
} from "./inference/router/router.js";
import { fetchInternal } from "./http/server/internal-fetch";
import {
	classifyPreviousDaemonExit,
	type DaemonLifecycle,
	previousExitTelemetryProperties,
	readDaemonLifecycle,
	terminalLifecycleFields,
	writeDaemonLifecycle,
} from "./runtime/service/lifecycle";
import { closeInferenceProviderResolver, initInferenceProviderResolver } from "./inference/router/llm";
import { logger } from "./runtime/logging/logger";
import {
	type ManualInboxAdmission,
	type ManualInboxWorkerHandle,
	startManualInboxWorker,
} from "./sources/imports/manual-inbox-worker";
import { mountMcpRoute } from "./http/mcp";
import {
	graphWriteCaps,
	loadMemoryConfig,
	type ResolvedMemoryConfig,
	readRuntimeConfig,
	retiredDreamingIdentityFiles,
} from "./config/memory-config";
import { registerGlobalMiddleware } from "./http/server/middleware";
import {
	cancelParkedMigrationReverify,
	createMigrationVerifySetupRetry,
	MIGRATION_VERIFY_OPERATOR_GUIDANCE,
	migrationVerifyCheckpointKey,
	registerParkedMigrationReverify,
	runMigrationIntegrityVerifyGate,
} from "./db/integrity/migration-verify";
import {
	configuredNativeMemorySources,
	type NativeMemoryBridgeHandle,
	resolveEmbeddingBridgeOptions,
	startNativeMemoryBridge,
} from "./sources/providers/native-memory/provider";
import { materializeEmbeddedWasmAssets, resolveEmbeddedWorkerPath } from "./runtime/update/native-runtime-assets";
import {
	DEFAULT_RETENTION,
	ensureRetentionWorker,
	getPipelineWorkerStatus,
	setDreamingWorker,
	startPipeline,
	stopPipeline,
} from "./workers";
import { recordDreamingPassTelemetry } from "./dreaming/passes/dreaming";
import { type DreamingWorkerHandle, startDreamingWorker } from "./dreaming/passes/worker";
import { retireLegacyExtractionJobsAsync } from "./ontology/extraction/fallback";
import { invalidateTraversalCache } from "./recall/graph/traversal";
import { stopModelRegistry } from "./inference/router/model-registry";
import { configureLlmConcurrency } from "./inference/router/provider";
import { type ReflectionWorkerHandle, startReflectionWorker } from "./workers/reflection";
import { startReconciler } from "./workers/skills/reconciler";
import { mountProtectionRoutes } from "./workspace/protection.js";
import { ensureRuntimeDirectory } from "./workspace/runtime-dir";
import {
	getResourceSnapshot,
	logFdSnapshot,
	startEventLoopMonitor,
	startFdPollMonitor,
	stopResourceMonitors,
} from "./telemetry/pressure/resource-monitor";
import { buildResourceUtilizationTelemetry } from "./telemetry/pressure/resource-telemetry";
import { registerAuthRoutes } from "./http/routes/auth-routes.js";
import { registerBoardRoutes } from "./http/routes/board-routes.js";
import { mountChangelogRoutes } from "./http/routes/changelog.js";
import { registerConnectorRoutes } from "./http/routes/connectors-routes.js";
import { setupDashboardRoutes } from "./http/routes/dashboard.js";
import { registerCoreMaintenanceRoutes } from "./http/routes/core-maintenance.js";
import { registerDatabaseDiagnosticsRoutes } from "./http/routes/database-diagnostics.js";
import {
	ensureWorkspaceGitignore,
	getGitStatus,
	gitConfig,
	gitPull,
	gitPush,
	gitSync,
	scheduleAutoCommit,
	setGitMigrationControl,
	startGitSyncTimer,
	stopGitSyncTimer,
} from "./http/routes/git-sync.js";
import { registerGraphiqRoutes } from "./http/routes/graphiq-routes.js";
import { registerHarnessInstallRoutes, stopHarnessInstall } from "./http/routes/harness-install";
import { mountHealthRoutes } from "./http/routes/health.js";
import { registerHooksRoutes } from "./http/routes/hooks-routes.js";
import { registerImportRoutes } from "./http/routes/import-routes.js";
import { mountInferenceRoutes } from "./http/routes/inference.js";
import { registerKnowledgeRoutes } from "./http/routes/knowledge-routes.js";
import { mountMarketplaceReviewsRoutes } from "./http/routes/marketplace-reviews.js";
import { registerMemoryRoutes } from "./http/routes/memory-routes.js";
import { registerMiscRoutes } from "./http/routes/misc-routes.js";
import { registerOntologyRoutes } from "./http/routes/ontology-routes.js";
import { registerPipelineRoutes } from "./http/routes/pipeline-routes.js";
import { registerPluginRoutes } from "./http/routes/plugins-routes.js";
import { registerQueueDiagnosticsRoutes } from "./http/routes/queue-diagnostics.js";
import { registerReflectionRoutes } from "./http/routes/reflection-routes.js";
import { registerRepairRoutes } from "./http/routes/repair-routes.js";
import { registerSecretRoutes } from "./http/routes/secrets-routes.js";
import { registerSessionRoutes } from "./http/routes/session-routes.js";
import { mountSkillAnalyticsRoutes } from "./http/routes/skill-analytics.js";
import { mountSkillsRoutes, setFetchEmbedding } from "./http/routes/skills.js";
import {
	cleanupSourceDeletionTombstones,
	finalizeCancelledSourceIndexJob,
	registerSourcesRoutes,
	stopSourceIndexJobs,
} from "./http/routes/sources-routes.js";
import {
	AGENTS_DIR,
	analyticsCollector,
	authConfig,
	authSecret,
	BIND_HOST,
	BIND_OVERRIDE,
	bindAbort,
	CONFIGURED_NETWORK_MODE,
	CURRENT_VERSION,
	DAEMON_DIR,
	DAEMON_RUNTIME,
	HOST,
	invalidateDiagnosticsCache,
	LOG_DIR,
	MEMORY_DB,
	PID_FILE,
	PORT,
	providerRuntimeResolution,
	providerTracker,
	type RuntimeProviderName,
	type RuntimeSynthesisProviderName,
	reloadAuthState,
	readAuthState,
	commitAuthState,
	setCheckpointPruneTimer,
	setEmbeddingTrackerHandle,
	setHeartbeatTimer,
	setRestartPipelineRuntime,
	setShuttingDown,
	setTelemetryRef,
	embeddingTrackerHandle as sharedEmbeddingTrackerHandle,
	shuttingDown,
	workspaceRoots,
} from "./http/routes/state.js";
import { registerTelemetryRoutes } from "./http/routes/telemetry-routes.js";
import { registerTranscriptImportRoutes } from "./http/routes/transcript-import-routes.js";
import { checkEmbeddingProvider } from "./http/routes/utils.js";
import {
	buildRuntimePressureEnvelope,
	countActiveWorkers,
	type PressureRecoveryOutcome,
	setRuntimePressureEnvelope,
} from "./telemetry/pressure/runtime-pressure";
import { flushPendingCheckpoints, initCheckpointFlush, pruneCheckpointsAsync } from "./sessions/checkpoints";
import { createSessionClaimStore } from "./sessions/claims";
import {
	releaseAllSessions,
	restorePersistedSessionsAsync,
	setSessionClaimStore,
	setSessionEvictionHandler,
	startSessionCleanup,
	stopSessionCleanup,
} from "./sessions/tracker";
import { restoreTranscriptBypasses } from "./transcripts/store/lifecycle";
import { createTtlEvictionHandler } from "./sessions/ttl-finalizer";
import { createSingleFlightRunner } from "./runtime/concurrency/single-flight-runner";
import { acquireSingleInstanceLock, releaseSingleInstanceLock } from "./runtime/service/single-instance-lock";
import {
	beginSourceIndexJob,
	clearSourceIndexInFlight,
	completeSourceIndexJobFromProgress,
	failSourceIndexJob,
	getSourceIndexJob,
	markSourceIndexInFlight,
	markSourceIndexJobRunning,
	pauseSourceIndexJob,
	trackSourceIndexRun,
	updateSourceIndexJobProgress,
	waitForSourceIndexRuns,
} from "./sources/lifecycle/index-progress";
import {
	flushPendingSourceLifecycleTelemetry,
	recordSourceConnected,
	recordSourceIndexOperation,
	sourceFailureClass,
	trackSourceLifecycleWrite,
} from "./telemetry/search/source-lifecycle";
import { observeStartupRecoveryCompletion, runStartupRecovery } from "./db/integrity/startup-recovery";
import { isReadyResponse } from "./workers/synthesis/protocol";
import {
	getPressureRecoveryOutcome,
	getSystemPressure,
	reportStartupGrace,
} from "./telemetry/pressure/system-pressure";
import {
	createTelemetryCollector,
	defaultTelemetryLogPath,
	discardUnsentTelemetry,
	sanitizeCrashError,
	setActiveTelemetry,
	stopActiveTelemetry,
	type TelemetryCollector,
	type TelemetryConfigSnapshot,
	telemetryDisabledByEnv,
} from "./telemetry/usage/telemetry";
import { startTranscriptCaptureWorker, type TranscriptCaptureWorkerHandle } from "./transcripts/capture/worker";
import { stageTranscriptImport } from "./transcripts/import/admission";
import { nextTranscriptImportAgent } from "./transcripts/import/commit";
import { registerClassificationRoutes } from "./http/routes/classification-routes";
import { createOwnerTranscriptImportStore } from "./transcripts/import/store";
import { startTranscriptImportWorker, type TranscriptImportWorkerHandle } from "./transcripts/import/worker";
import {
	startTranscriptRecoveryWorker,
	type TranscriptRecoveryWorkerHandle,
} from "./transcripts/recovery/transcript-recovery-worker";
import { initUpdateSystem, startUpdateTimer, stopUpdateTimer } from "./runtime/update/system";
import { createAgentsWatcherIgnoreMatcher } from "./sources/providers/filesystem/watcher-ignore";
import { MigrationControlBoundary } from "./db/maintenance/workspace-writer-barrier";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const httpServers: Server[] = [];
const listenerAddresses = new Map<Server, string>();
let localEndpoint: Awaited<ReturnType<typeof bindLocalEndpoint>> | null = null;
let dbOwnerClient: DbOwnerClient | null = null;
let dbOwnerMaintenanceHandle: DbOwnerMaintenance | null = null;
let globalVerifyInFlight = false;
let migrationIntegrityWritesBlocked = false;
let migrationWritesDeferred = false;
let recallDbOwner: DbOwnerClient | null = null;
let dreamingWorkerHandle: DreamingWorkerHandle | null = null;
let reflectionWorkerHandle: ReflectionWorkerHandle | null = null;
let embeddingTrackerHandle: EmbeddingTrackerHandle | null = null;
let embeddingIndexMigrationHandle: EmbeddingIndexMigrationHandle | null = null;
let vectorProjectionMaintenanceHandle: VectorProjectionMaintenanceHandle | null = null;
let vacuumConversionHandle: VacuumConversionHandle | null = null;
let embeddingPromotionRestart: Promise<void> | null = null;
let skillReconcilerHandle: ReturnType<typeof startReconciler> | null = null;
let transcriptCaptureWorkerHandle: TranscriptCaptureWorkerHandle | null = null;
let transcriptRecoveryWorkerHandle: TranscriptRecoveryWorkerHandle | null = null;
let transcriptImportWorkerHandle: TranscriptImportWorkerHandle | null = null;
let manualInboxWorkerHandle: ManualInboxWorkerHandle | null = null;
let telemetryRef: TelemetryCollector | undefined;
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
let restartedHeartbeatPending = false;
let telemetryTransition = Promise.resolve();
let checkpointPruneTimer: ReturnType<typeof setInterval> | undefined;

function armMigrationIntegrityWriteBlock(): void {
	migrationIntegrityWritesBlocked = true;
	migrationWritesDeferred = false;
	process.env.SIGNET_DB_WRITES_BLOCKED = "1";
	setDatabaseIntegrityWritesBlocked(true);
	dbOwnerClient?.setWriteBlocked(true);
	recallDbOwner?.setWriteBlocked(true);
	void transcriptRecoveryWorkerHandle?.stop().catch((error: unknown) => {
		logger.error("startup-recovery", "Failed to stop transcript recovery after integrity failure", undefined, {
			error: error instanceof Error ? error.message : String(error),
		});
	});
}

function releaseMigrationIntegrityWriteBlock(): void {
	migrationIntegrityWritesBlocked = false;
	migrationWritesDeferred = false;
	delete process.env.SIGNET_DB_WRITES_BLOCKED;
	setDatabaseIntegrityWritesBlocked(false);
	dbOwnerClient?.setWriteBlocked(false);
	recallDbOwner?.setWriteBlocked(false);
}

function deferMigrationWriters(): void {
	migrationIntegrityWritesBlocked = true;
	migrationWritesDeferred = true;
	process.env.SIGNET_DB_WRITES_BLOCKED = "1";
	setDatabaseIntegrityWritesBlocked(true);
	dbOwnerClient?.setWriteBlocked(true);
	recallDbOwner?.setWriteBlocked(true);
}

async function ownerQueuePressure(
	owner: DbOwnerClient,
	source: "memory" | "summary",
): Promise<{ readonly depth: number; readonly oldestAt: string | null } | undefined> {
	const table = source === "memory" ? "memory_jobs" : "summary_jobs";
	const statusIndex = source === "memory" ? "idx_memory_jobs_pressure_status" : "idx_summary_jobs_pressure_status";
	const createdIndex =
		source === "memory" ? "idx_memory_jobs_pressure_created_at" : "idx_summary_jobs_pressure_created_at";
	const predicate = source === "memory" ? " AND job_type <> 'extract'" : "";
	try {
		const exists = await ownerQueryOne<{ readonly present: number }>(
			owner,
			`heartbeat.queue-pressure.${source}.schema`,
			"SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
			[table],
			{ deadlineMs: 5_000 },
		);
		if (exists === undefined) return undefined;
		const rows = await ownerQueryAll<{ readonly present: number }>(
			owner,
			`heartbeat.queue-pressure.${source}.depth`,
			`SELECT 1 AS present
			 FROM ${table} INDEXED BY ${statusIndex}
			 WHERE status IN ('pending', 'leased')${predicate}
			 LIMIT 1001`,
			[],
			{ deadlineMs: 5_000 },
		);
		const oldest = await ownerQueryOne<{ readonly oldestAt?: string | null }>(
			owner,
			`heartbeat.queue-pressure.${source}.oldest`,
			`SELECT created_at AS oldestAt
			 FROM ${table} INDEXED BY ${createdIndex}
			 WHERE status IN ('pending', 'leased')${predicate}
			 ORDER BY created_at ASC
			 LIMIT 1`,
			[],
			{ deadlineMs: 5_000 },
		);
		return { depth: rows.length, oldestAt: oldest?.oldestAt ?? null };
	} catch {
		return undefined;
	}
}

function queuePressureAgeSec(value: string | null): number {
	if (!value) return 0;
	const timestamp = new Date(value).getTime();
	if (!Number.isFinite(timestamp)) return 0;
	return Math.max(0, (Date.now() - timestamp) / 1000);
}

async function ownerQueuePressureSnapshot(owner: DbOwnerClient): Promise<QueuePressureSnapshot> {
	const [memory, summary] = await Promise.all([
		ownerQueuePressure(owner, "memory"),
		ownerQueuePressure(owner, "summary"),
	]);
	const oldestAt = [memory?.oldestAt, summary?.oldestAt].filter(
		(value): value is string => value !== undefined && value !== null,
	);
	const ages = oldestAt.map(queuePressureAgeSec);
	return {
		memoryQueueDepth: memory?.depth,
		summaryQueueDepth: summary?.depth,
		oldestJobAgeSec: ages.length === 0 ? undefined : Math.max(...ages),
	};
}

export const app = new Hono();
export const daemonMigrationControl = new MigrationControlBoundary(`daemon:${process.pid}:${randomUUID()}`);

app.use("*", async (c, next) => {
	if (["GET", "HEAD", "OPTIONS"].includes(c.req.method)) return await next();
	if (!migrationIntegrityWritesBlocked) return await next();
	const databaseIntegrity = getDatabaseIntegrityStatus();
	const error = migrationWritesDeferred
		? "Writes are blocked: upgrade deferred pending prior-generation verification; restart completes it"
		: new DatabaseIntegrityCorruptError().message;
	return c.json(
		{
			error,
			repairGuidance: databaseIntegrity.repairGuidance,
		},
		503,
	);
});

export function createRecallDbOwnerOptions(
	sqlitePath: string | undefined,
	migrationControl: MigrationControlBoundary = daemonMigrationControl,
): DbOwnerClientOptions {
	return { dbPath: MEMORY_DB, sqlitePath, migrationControl };
}
const recallOwner = createDbOwnerClient(createRecallDbOwnerOptions(undefined, daemonMigrationControl));
recallDbOwner = recallOwner;

registerGlobalMiddleware(app);
setGitMigrationControl(daemonMigrationControl);
getOrCreateInferenceRouter(resolveDefaultBasePath());

mountHealthRoutes(app);
mountProtectionRoutes(app, { workspacePath: process.env.SIGNET_PATH });
mountMcpRoute(app);
registerAuthRoutes(app);
registerClassificationRoutes(app);

registerMemoryRoutes(app, { recallOwner });
registerHooksRoutes(app);
registerBoardRoutes(app);
registerKnowledgeRoutes(app);
registerOntologyRoutes(app);
registerRepairRoutes(app);
registerConnectorRoutes(app);
registerHarnessInstallRoutes(app);
registerPluginRoutes(app);
registerGraphiqRoutes(app);
registerSecretRoutes(app);
registerSessionRoutes(app, { gitConfig, stopGitSyncTimer, startGitSyncTimer, getGitStatus, gitPull, gitPush, gitSync });
registerSourcesRoutes(app);
registerImportRoutes(app, {
	durableImportAdmission: {
		admit: async ({ fileName, bytes, idempotencyKey }) => {
			const layout = resolveWorkspaceLayout(AGENTS_DIR);
			const row = await admitImport({
				root: layout.root,
				layout,
				fileName,
				bytes,
				idempotencyKey,
				ledger: new DbOwnedImportAdmissionLedger(getDbAccessor(), { agentId: resolveDaemonAgentId() }),
			});
			return {
				key: row.key,
				originalPath: row.originalPath,
				sha256: row.sha256,
				size: row.size,
				status: row.status,
				sourceId: row.sourceId,
				error: row.error,
			};
		},
		begin: async (key) => {
			const ledger = new DbOwnedImportAdmissionLedger(getDbAccessor(), { agentId: resolveDaemonAgentId() });
			await ledger.lease(key);
		},
		complete: async ({ key, status, sourceId, error }) => {
			const ledger = new DbOwnedImportAdmissionLedger(getDbAccessor(), { agentId: resolveDaemonAgentId() });
			await ledger.transition(key, "processing", status, error, { sourceId });
		},
	},
});
registerTranscriptImportRoutes(app);
registerPipelineRoutes(app);
registerReflectionRoutes(app);
registerTelemetryRoutes(app);
registerDatabaseDiagnosticsRoutes(app);
registerCoreMaintenanceRoutes(app);
registerQueueDiagnosticsRoutes(app);
registerMiscRoutes(app);
app.use("/api/inference", async (c, next) => {
	if (c.req.method === "GET") return requirePermission("diagnostics", authConfig)(c, next);
	return requirePermission("admin", authConfig)(c, next);
});
app.use("/api/inference/*", async (c, next) => {
	if (c.req.method === "GET") return requirePermission("diagnostics", authConfig)(c, next);
	return requirePermission("admin", authConfig)(c, next);
});
app.use("/api/assistant/*", async (c, next) => requirePermission("recall", authConfig)(c, next));
mountInferenceRoutes(app, {
	getAuthMode: () => authConfig.mode,
	getTelemetry: () => telemetryRef,
});

setFetchEmbedding(fetchEmbedding);
mountSkillAnalyticsRoutes(app);
mountSkillsRoutes(app);
mountMarketplaceReviewsRoutes(app);
mountChangelogRoutes(app);
setupDashboardRoutes(app);

let watcher: ReturnType<typeof watch> | null = null;
let configWatcher: ReturnType<typeof watch> | null = null;
let nativeMemoryBridge: NativeMemoryBridgeHandle | null = null;
const ingestedMemoryFiles = new Map<string, string>();
const LEGACY_MARKDOWN_IMPORTER_VERSION = 1;
const MEMORY_IMPORT_POLL_MS = 30_000;
const STALE_SESSION_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
const ACP_DELIVERY_RECONCILIATION_INTERVAL_MS = 30_000;
const STALE_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const HOOK_HEAD_IDLE_TTL_MS = Number(process.env.SIGNET_HOOK_HEAD_IDLE_TTL_MS ?? STALE_SESSION_TTL_MS);
if (
	!Number.isSafeInteger(HOOK_HEAD_IDLE_TTL_MS) ||
	HOOK_HEAD_IDLE_TTL_MS < 1 ||
	HOOK_HEAD_IDLE_TTL_MS > 7 * 24 * 60 * 60 * 1000
)
	throw new RangeError("SIGNET_HOOK_HEAD_IDLE_TTL_MS must be an integer from 1 through 604800000");
const MEMORY_IMPORT_FILE_DELAY_MS = 50;
let memoryImportTimer: ReturnType<typeof setInterval> | null = null;
let staleSessionSweepTimer: ReturnType<typeof setInterval> | null = null;
let acpDeliveryReconciliationTimer: ReturnType<typeof setInterval> | null = null;
let memoryImportInFlight = false;

let syncTimer: ReturnType<typeof setTimeout> | null = null;
let startupSourceSyncTimer: ReturnType<typeof setTimeout> | null = null;
const SYNC_DEBOUNCE_MS = 2000;

function startTelemetry(memoryCfg: ResolvedMemoryConfig): TelemetryCollector | undefined {
	if (telemetryRef || shuttingDown || !memoryCfg.pipelineV2.telemetryEnabled || telemetryDisabledByEnv())
		return telemetryRef;
	if (migrationIntegrityWritesBlocked) {
		logger.warn("telemetry", "Telemetry stays off while database writes are blocked by a migration integrity check");
		return undefined;
	}
	const telemetryCollector = createTelemetryCollector(
		getDbAccessor(),
		memoryCfg.pipelineV2.telemetry,
		CURRENT_VERSION,
		{
			telemetryLogPath: defaultTelemetryLogPath(AGENTS_DIR),
			configSnapshot: buildTelemetryConfigSnapshot(AGENTS_DIR, memoryCfg),
			owner: daemonDbOwner(),
			dbPath: MEMORY_DB,
		},
	);
	telemetryCollector.start();
	telemetryRef = telemetryCollector;
	setTelemetryRef(telemetryCollector);
	setActiveTelemetry(telemetryCollector);

	heartbeatTimer = setInterval(
		() => {
			void (async () => {
				if (!telemetryRef) return;
				try {
					const liveCfg = loadMemoryConfig(AGENTS_DIR);
					const owner = daemonDbOwner();
					const [memoryRow, queue] = await Promise.all([
						dbOwnerQuery<{ readonly cnt?: number } | null>(
							ownerStatement(
								"SELECT COUNT(*) as cnt FROM memories WHERE is_deleted = 0 OR is_deleted IS NULL",
								[],
								"get",
							),
							{ operation: "heartbeat.memory-count", lane: "read", deadlineMs: 5_000 },
						),
						ownerQueuePressureSnapshot(owner),
					]);
					const memoryCount = memoryRow?.cnt ?? 0;
					let runtimePressure: ReturnType<typeof buildRuntimePressureEnvelope> | undefined;
					let resourceTelemetry: ReturnType<typeof buildResourceUtilizationTelemetry> | undefined;
					try {
						const workers = getPipelineWorkerStatus();
						const resources = getResourceSnapshot();
						resourceTelemetry = buildResourceUtilizationTelemetry(
							resources,
							getSystemPressure(),
							dreamingWorkerHandle?.running === true,
						);
						const recoveryOutcome: PressureRecoveryOutcome = restartedHeartbeatPending
							? "restarted"
							: getPressureRecoveryOutcome();
						runtimePressure = buildRuntimePressureEnvelope({
							memoryQueueDepth: queue.memoryQueueDepth,
							summaryQueueDepth: queue.summaryQueueDepth,
							oldestJobAgeSec: queue.oldestJobAgeSec,
							activeWorkers: countActiveWorkers(
								[
									workers.summary.running,
									workers.document.running,
									workers.retention.running,
									workers.maintenance.running,
									workers.synthesis.running,
									workers.hints.running,
									workers.dreaming.running,
								],
								workers.llmConcurrency.concurrency.running,
							),
							batchSize: liveCfg.pipelineV2.embeddingTracker.batchSize,
							memoryRssMb: resources.rss,
							cpuPercent: resources.cpuPercent,
							recoveryOutcome,
						});
						setRuntimePressureEnvelope(runtimePressure);
					} catch {}
					telemetryRef?.record("daemon.heartbeat", {
						uptimeMs: Math.floor(process.uptime() * 1000),
						version: CURRENT_VERSION,
						platform: process.platform,
						memoryCount,
						pipelineMode: readPipelineMode(liveCfg.pipelineV2),
						extractionProvider: providerRuntimeResolution.extraction.effective,
						embeddingProvider: liveCfg.embedding.provider,
						...(runtimePressure ?? {}),
						...(resourceTelemetry ?? {}),
					});
					if (runtimePressure?.recoveryOutcome === "restarted") restartedHeartbeatPending = false;
				} catch {}
			})();
		},
		5 * 60 * 1000,
	);
	setHeartbeatTimer(heartbeatTimer);
	return telemetryCollector;
}

async function syncHarnessConfigs() {
	const identityMode = loadIdentityMode(AGENTS_DIR);
	if (!identityModeManagesFiles(identityMode)) {
		await cleanupStaleHarnessIdentity();
		await ensureArchitectureDoc();
		return;
	}
	const agentsMdPath = join(AGENTS_DIR, "AGENTS.md");
	if (!existsSync(agentsMdPath)) return;
	const activeHarnesses = new Set(loadConfiguredHarnesses(AGENTS_DIR));

	const rawContent = await readFileAsync(agentsMdPath, "utf8");
	const content = stripSignetBlock(rawContent);

	const buildHeader = (targetName: string) => {
		const files = [
			{ name: "SOUL.md", desc: "Personality & tone" },
			{ name: "IDENTITY.md", desc: "Agent identity" },
			{ name: "USER.md", desc: "User profile & preferences" },
			{ name: "MEMORY.md", desc: "Working memory context" },
			{ name: "agent.yaml", desc: "Configuration & settings" },
		];

		const safe = (p: string) => p.replace(/[\n\r]/g, "");

		const existingFiles = files.filter((f) => existsSync(join(AGENTS_DIR, f.name)));
		const fileList = existingFiles.map((f) => `#   - ${safe(join(AGENTS_DIR, f.name))} (${f.desc})`).join("\n");

		return `# ${targetName}
# ============================================================================
# AUTO-GENERATED from ${safe(agentsMdPath)} by Signet
# Generated: ${new Date().toISOString()}
#
# DO NOT EDIT THIS FILE - changes will be overwritten
# Edit the source file instead: ${safe(agentsMdPath)}
#
# Signet Agent Home: ${safe(AGENTS_DIR)}
# Dashboard: http://127.0.0.1:3850
# CLI: signet --help
#
# Related documents:
${fileList}
#
# Memory commands: /remember <content> | /recall <query>
# ============================================================================

`;
	};

	const identityExtras = (
		await Promise.all(
			["SOUL.md", "IDENTITY.md", "USER.md", "MEMORY.md"].map(async (name) => {
				const identityPath = join(AGENTS_DIR, name);
				if (!existsSync(identityPath)) return "";
				try {
					const fileContent = (await readFileAsync(identityPath, "utf8")).trim();
					if (!fileContent) return "";
					if (
						name === "MEMORY.md" &&
						(
							await requestMemoryHead<{ generated: boolean }>({
								readScope: localAllReadScope({ kind: "own", agentId: "default" }),
								action: "inspect",
								agentId: "default",
								content: fileContent,
							})
						).generated
					)
						return "";
					const header = name.replace(".md", "");
					return `\n## ${header}\n\n${name === "MEMORY.md" ? redactCredentials(fileContent) : fileContent}`;
				} catch {
					return "";
				}
			}),
		)
	)
		.filter(Boolean)
		.join("\n");

	const composed = content + identityExtras;

	const opencodeDir = join(homedir(), ".config", "opencode");
	if (activeHarnesses.has("opencode") && existsSync(opencodeDir)) {
		try {
			const opencodeAgentsPath = join(opencodeDir, "AGENTS.md");
			if (await writeFileIfChangedAsync(opencodeAgentsPath, buildHeader("AGENTS.md") + composed)) {
				logger.sync.harness("opencode", "~/.config/opencode/AGENTS.md");
			}
		} catch (error) {
			logger.sync.failed("opencode", error instanceof Error ? error : new Error(String(error)));
		}
	}

	await syncAgentWorkspaces({
		agentsDir: AGENTS_DIR,
		onWorkspaceSynced: (name, workspaceAgentsPath) => {
			logger.sync.harness(`openclaw:${name}`, workspaceAgentsPath);
		},
		onError: (name, error) => {
			logger.error("sync", `Failed to sync agent workspace: ${name}`, error);
		},
	});
	await ensureArchitectureDoc();
}
async function cleanupStaleHarnessIdentity(): Promise<void> {
	const activeHarnesses = new Set(loadConfiguredHarnesses(AGENTS_DIR));
	const targets: Array<{ path: string; harness: string }> = [];

	const opencodeDir = join(homedir(), ".config", "opencode");
	if (activeHarnesses.has("opencode") && existsSync(opencodeDir)) {
		targets.push({ path: join(opencodeDir, "AGENTS.md"), harness: "opencode" });
	}
	if (activeHarnesses.has("gemini")) {
		const geminiDir = join(homedir(), ".gemini");
		if (existsSync(geminiDir)) {
			targets.push({ path: join(geminiDir, "GEMINI.md"), harness: "gemini" });
			try {
				const settingsPath = join(geminiDir, "settings.json");
				if (existsSync(settingsPath)) {
					const parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
					const ctx =
						typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).context : null;
					if (typeof ctx === "object" && ctx !== null) {
						const fn = (ctx as Record<string, unknown>).fileName;
						if (Array.isArray(fn) && typeof fn[0] === "string") {
							const custom = resolve(geminiDir, fn[0]);
							if (custom.startsWith(resolve(geminiDir) + sep) && custom !== join(geminiDir, "GEMINI.md")) {
								targets.push({ path: custom, harness: "gemini" });
							}
						}
					}
				}
			} catch {}
		}
	}

	for (const { path: targetPath, harness } of targets) {
		if (!existsSync(targetPath)) continue;
		try {
			const raw = await readFileAsync(targetPath, "utf8");
			const lines = raw.split("\n").slice(0, 5);
			const isGenerated = lines.some(
				(line, i) =>
					/^#\s+AUTO-GENERATED\s+from\s+.*\s+by\s+Signet/i.test(line) ||
					(/^#\s+Auto-generated\s+from\s+/.test(line) && i + 1 < lines.length && /^#\s+Source:\s+/.test(lines[i + 1])),
			);
			if (isGenerated) {
				await unlinkAsync(targetPath);
				logger.sync.harness(harness, `cleaned stale generated file: ${targetPath}`);
			}
		} catch {}
	}
}

async function ensureArchitectureDoc(): Promise<void> {
	const archPath = join(AGENTS_DIR, "SIGNET-ARCHITECTURE.md");
	try {
		const archContent = buildArchitectureDoc(AGENTS_DIR);
		if (await writeFileIfChangedAsync(archPath, archContent)) {
			logger.info("sync", "SIGNET-ARCHITECTURE.md updated");
		}
	} catch (error) {
		logger.error(
			"sync",
			"Failed to write SIGNET-ARCHITECTURE.md",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

const syncRunner = createSingleFlightRunner(
	async () => {
		await syncHarnessConfigs();
	},
	(error) => {
		logger.error("sync", "Harness sync failed", error);
	},
);

function scheduleSyncHarnessConfigs() {
	if (syncTimer) {
		clearTimeout(syncTimer);
	}

	syncTimer = setTimeout(async () => {
		if (syncRunner.running) {
			syncRunner.requestRerun();
			return;
		}
		await syncRunner.execute();
	}, SYNC_DEBOUNCE_MS);
}

function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

function chunkMarkdownHierarchically(
	content: string,
	maxTokens = 512,
): {
	text: string;
	tokenCount: number;
	header: string;
	level: "section" | "paragraph";
}[] {
	const results: {
		text: string;
		tokenCount: number;
		header: string;
		level: "section" | "paragraph";
	}[] = [];
	const lines = content.split("\n");

	let currentHeader = "";
	let currentContent: string[] = [];
	const headerPattern = /^(#{1,3})\s+(.+)$/;

	const flushSection = () => {
		if (currentContent.length === 0) return;

		const sectionText = currentContent.join("\n").trim();
		if (!sectionText) return;

		const sectionTokens = estimateTokens(sectionText);

		if (sectionTokens <= maxTokens) {
			const textWithHeader = currentHeader ? `${currentHeader}\n\n${sectionText}` : sectionText;
			results.push({
				text: textWithHeader,
				tokenCount: estimateTokens(textWithHeader),
				header: currentHeader,
				level: "section",
			});
		} else {
			const paragraphs = sectionText.split(/\n\n+/);
			let chunkParas: string[] = [];
			let chunkTokens = currentHeader ? estimateTokens(currentHeader) : 0;

			for (const para of paragraphs) {
				const paraTokens = estimateTokens(para);

				if (paraTokens > maxTokens) {
					if (chunkParas.length > 0) {
						const text = currentHeader ? `${currentHeader}\n\n${chunkParas.join("\n\n")}` : chunkParas.join("\n\n");
						results.push({
							text,
							tokenCount: chunkTokens,
							header: currentHeader,
							level: "paragraph",
						});
						chunkParas = [];
						chunkTokens = currentHeader ? estimateTokens(currentHeader) : 0;
					}

					const text = currentHeader ? `${currentHeader}\n\n${para}` : para;
					results.push({
						text,
						tokenCount: estimateTokens(text),
						header: currentHeader,
						level: "paragraph",
					});
					continue;
				}

				if (chunkTokens + paraTokens + 2 > maxTokens && chunkParas.length > 0) {
					const text = currentHeader ? `${currentHeader}\n\n${chunkParas.join("\n\n")}` : chunkParas.join("\n\n");
					results.push({
						text,
						tokenCount: chunkTokens,
						header: currentHeader,
						level: "paragraph",
					});
					chunkParas = [];
					chunkTokens = currentHeader ? estimateTokens(currentHeader) : 0;
				}

				chunkParas.push(para);
				chunkTokens += paraTokens + 2;
			}

			if (chunkParas.length > 0) {
				const text = currentHeader ? `${currentHeader}\n\n${chunkParas.join("\n\n")}` : chunkParas.join("\n\n");
				results.push({
					text,
					tokenCount: chunkTokens,
					header: currentHeader,
					level: "paragraph",
				});
			}
		}

		currentContent = [];
	};

	for (const line of lines) {
		const match = line.match(headerPattern);
		if (match) {
			flushSection();
			currentHeader = line;
		} else {
			currentContent.push(line);
		}
	}

	flushSection();

	if (results.length === 0 && content.trim()) {
		const text = content.trim();
		results.push({
			text,
			tokenCount: estimateTokens(text),
			header: "",
			level: "section",
		});
	}

	return results;
}

export const ARTIFACT_FILENAME_RE = /--(?:summary|transcript|compaction|manifest)\.md$/;
export const MEMORY_BACKUP_FILENAME_RE = /^MEMORY\.(?:backup|bak|pre)-.+\.md$/;

interface LegacyMarkdownFileState {
	readonly mtimeMs: number;
	readonly ctimeMs: number;
	readonly size: number;
}

function daemonDbOwner(): DbOwnerClient {
	if (dbOwnerClient === null) throw new Error("DB owner is unavailable");
	return dbOwnerClient;
}

async function resolveActiveEmbeddingConfigThroughOwner(
	owner: DbOwnerClient,
	configured: ResolvedMemoryConfig["embedding"],
	operation: string,
): Promise<ResolvedMemoryConfig["embedding"]> {
	if (configured.profile) return configured;
	const row = await ownerReadOne<EmbeddingIndexStateRow>(
		owner,
		"SELECT active_profile_json, staging_profile_json, state, last_error FROM embedding_index_state WHERE id = 1",
		[],
		{ operation, deadlineMs: 5_000 },
	);
	return resolveActiveEmbeddingConfigFromState(configured, parseEmbeddingIndexStateRow(row));
}

async function legacyMarkdownFileState(filePath: string): Promise<LegacyMarkdownFileState | null> {
	try {
		const fileStat = await statAsync(filePath);
		return { mtimeMs: Math.round(fileStat.mtimeMs), ctimeMs: Math.round(fileStat.ctimeMs), size: fileStat.size };
	} catch {
		return null;
	}
}

async function readLegacyMarkdownImportState(filePath: string): Promise<{
	readonly mtime_ms: number;
	readonly ctime_ms: number;
	readonly size: number;
	readonly content_hash: string;
	readonly importer_version: number;
	readonly chunk_count: number;
	readonly status: string;
} | null> {
	try {
		const row = await ownerQueryOne<{
			readonly mtime_ms: number;
			readonly ctime_ms: number;
			readonly size: number;
			readonly content_hash: string;
			readonly importer_version: number;
			readonly chunk_count: number;
			readonly status: string;
		}>(
			daemonDbOwner(),
			"startup.legacy-markdown-import-state",
			`SELECT mtime_ms, ctime_ms, size, content_hash, importer_version, chunk_count, status
			 FROM legacy_markdown_imports
			 WHERE path = ?`,
			[filePath],
			{ deadlineMs: 5_000 },
		);
		return row ?? null;
	} catch {
		return null;
	}
}

function legacyMarkdownImportIsCurrent(
	row: Awaited<ReturnType<typeof readLegacyMarkdownImportState>>,
	state: LegacyMarkdownFileState,
): boolean {
	return (
		row !== null &&
		row.importer_version === LEGACY_MARKDOWN_IMPORTER_VERSION &&
		row.mtime_ms === state.mtimeMs &&
		row.ctime_ms === state.ctimeMs &&
		row.size === state.size &&
		(row.status === "imported" || row.status === "empty")
	);
}

async function writeLegacyMarkdownImportState(args: {
	readonly filePath: string;
	readonly state: LegacyMarkdownFileState;
	readonly contentHash: string;
	readonly chunkCount: number;
	readonly status: "imported" | "empty" | "failed";
	readonly error?: string | null;
}): Promise<void> {
	try {
		const now = new Date().toISOString();
		await ownerTransaction(
			daemonDbOwner(),
			"startup.legacy-markdown-import-state-write",
			[
				ownerRunStatement(
					`INSERT INTO legacy_markdown_imports
					 (path, mtime_ms, ctime_ms, size, content_hash, importer_version, chunk_count,
					  last_imported_at, last_seen_at, status, error)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(path) DO UPDATE SET
					   mtime_ms = excluded.mtime_ms,
					   ctime_ms = excluded.ctime_ms,
					   size = excluded.size,
					   content_hash = excluded.content_hash,
					   importer_version = excluded.importer_version,
					   chunk_count = excluded.chunk_count,
					   last_imported_at = excluded.last_imported_at,
					   last_seen_at = excluded.last_seen_at,
					   status = excluded.status,
					   error = excluded.error`,
					[
						args.filePath,
						args.state.mtimeMs,
						args.state.ctimeMs,
						args.state.size,
						args.contentHash,
						LEGACY_MARKDOWN_IMPORTER_VERSION,
						args.chunkCount,
						now,
						now,
						args.status,
						args.error ?? null,
					],
				),
			],
			{ deadlineMs: 5_000 },
		);
	} catch {}
}

async function legacyMarkdownChunkKnown(filePath: string, chunkHash: string): Promise<boolean> {
	try {
		const row = await ownerQueryOne<{ readonly present: number }>(
			daemonDbOwner(),
			"startup.legacy-markdown-chunk-known",
			"SELECT 1 AS present FROM legacy_markdown_chunks WHERE file_path = ? AND chunk_hash = ?",
			[filePath, chunkHash],
			{ deadlineMs: 5_000 },
		);
		return row !== undefined;
	} catch {
		return false;
	}
}

async function recordLegacyMarkdownChunk(args: {
	readonly filePath: string;
	readonly chunkHash: string;
	readonly chunkIndex: number;
	readonly memoryId: string | null;
	readonly sourceId: string;
}): Promise<void> {
	try {
		await ownerTransaction(
			daemonDbOwner(),
			"startup.legacy-markdown-chunk-write",
			[
				ownerRunStatement(
					`INSERT INTO legacy_markdown_chunks
					 (file_path, chunk_hash, chunk_index, memory_id, source_id, created_at)
					 VALUES (?, ?, ?, ?, ?, ?)
					 ON CONFLICT(file_path, chunk_hash) DO UPDATE SET
					   chunk_index = excluded.chunk_index,
					   memory_id = COALESCE(excluded.memory_id, legacy_markdown_chunks.memory_id),
					   source_id = excluded.source_id`,
					[args.filePath, args.chunkHash, args.chunkIndex, args.memoryId, args.sourceId, new Date().toISOString()],
				),
			],
			{ deadlineMs: 5_000 },
		);
	} catch {}
}

function memoryIdFromRememberResponse(value: unknown): string | null {
	if (typeof value !== "object" || value === null) return null;
	const id = (value as { id?: unknown }).id;
	return typeof id === "string" && id.length > 0 ? id : null;
}

async function ingestMemoryMarkdown(filePath: string): Promise<number> {
	if (filePath.endsWith("MEMORY.md")) return 0;

	const filenameWithExt = basename(filePath);
	if (MEMORY_BACKUP_FILENAME_RE.test(filenameWithExt) || ARTIFACT_FILENAME_RE.test(filenameWithExt)) return 0;

	const fileState = await legacyMarkdownFileState(filePath);
	if (fileState === null) return 0;

	const priorState = await readLegacyMarkdownImportState(filePath);
	if (legacyMarkdownImportIsCurrent(priorState, fileState)) return 0;

	let content: string;
	try {
		content = await readFileAsync(filePath, "utf-8");
	} catch (e) {
		logger.error("watcher", "Failed to read memory file", undefined, {
			path: filePath,
			error: String(e),
		});
		return 0;
	}

	const hash = createHash("sha256").update(content).digest("hex").slice(0, 16);
	if (
		priorState?.content_hash === hash &&
		priorState.importer_version === LEGACY_MARKDOWN_IMPORTER_VERSION &&
		(priorState.status === "imported" || priorState.status === "empty")
	) {
		await writeLegacyMarkdownImportState({
			filePath,
			state: fileState,
			contentHash: hash,
			chunkCount: priorState.chunk_count,
			status: priorState.status === "empty" ? "empty" : "imported",
		});
		return 0;
	}

	if (!content.trim()) {
		await writeLegacyMarkdownImportState({
			filePath,
			state: fileState,
			contentHash: hash,
			chunkCount: 0,
			status: "empty",
		});
		return 0;
	}

	const filename = basename(filePath, ".md");
	const dateMatch = filename.match(/^(\d{4}-\d{2}-\d{2})/);
	const date = dateMatch ? dateMatch[1] : null;

	const chunks = chunkMarkdownHierarchically(content, 512);
	let imported = 0;
	let transientFailures = 0;
	let eligibleChunks = 0;
	const yielder = yieldEvery(1);

	for (let i = 0; i < chunks.length; i++) {
		const chunk = chunks[i];

		const body =
			chunk.header && chunk.text.startsWith(chunk.header)
				? chunk.text.slice(chunk.header.length).trim()
				: chunk.text.trim();
		if (body.length < 80) {
			await yielder();
			continue;
		}
		eligibleChunks++;

		const chunkHash = createHash("sha256").update(chunk.text).digest("hex").slice(0, 16);
		const chunkKey = `openclaw:${filename}:${chunkHash}`;
		if (await legacyMarkdownChunkKnown(filePath, chunkHash)) {
			imported++;
			await yielder();
			continue;
		}

		try {
			const response = await fetchInternal(`http://${internalSelfHost()}:${PORT}/api/memory/remember`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					content: chunk.text,
					who: "openclaw-memory",
					importance: chunk.level === "section" ? 0.65 : 0.55,
					sourceType: "openclaw-memory-log",
					sourceId: chunkKey,
					idempotencyKey: chunkKey,
					tags: [
						"openclaw",
						"memory-log",
						date || "named",
						filename,
						chunk.level === "section" ? "hierarchical-section" : "hierarchical-paragraph",
					]
						.filter(Boolean)
						.join(","),
				}),
			});

			if (response.ok) {
				let memoryId: string | null = null;
				try {
					memoryId = memoryIdFromRememberResponse(await response.json());
				} catch {
					memoryId = null;
				}
				await recordLegacyMarkdownChunk({ filePath, chunkHash, chunkIndex: i, memoryId, sourceId: chunkKey });
				imported++;
			} else if (response.status === 409) {
				await recordLegacyMarkdownChunk({ filePath, chunkHash, chunkIndex: i, memoryId: null, sourceId: chunkKey });
				imported++;
				logger.debug("watcher", "Legacy memory chunk already exists", { path: filePath, chunkIndex: i });
			} else {
				transientFailures++;
				logger.warn("watcher", "Failed to ingest memory chunk", {
					path: filePath,
					chunkIndex: i,
					status: response.status,
				});
			}
		} catch (e) {
			transientFailures++;
			const errDetails = e instanceof Error ? { message: e.message } : { error: String(e) };
			logger.error("watcher", "Failed to ingest memory chunk", undefined, {
				path: filePath,
				chunkIndex: i,
				...errDetails,
			});
		}
		await yielder();
	}

	if (transientFailures > 0) {
		ingestedMemoryFiles.delete(filePath);
		await writeLegacyMarkdownImportState({
			filePath,
			state: fileState,
			contentHash: hash,
			chunkCount: imported,
			status: "failed",
			error: `${transientFailures} transient chunk import failure(s)`,
		});
	} else {
		ingestedMemoryFiles.set(filePath, hash);
		await writeLegacyMarkdownImportState({
			filePath,
			state: fileState,
			contentHash: hash,
			chunkCount: imported,
			status: eligibleChunks === 0 ? "empty" : "imported",
		});
	}

	if (imported > 0) {
		logger.info("watcher", "Ingested memory file", {
			path: filePath,
			chunks: imported,
			sections: chunks.filter((c) => c.level === "section").length,
			filename,
		});
	}
	return imported;
}

async function* legacyMarkdownFiles(memoryDir: string): AsyncGenerator<string> {
	let directory: Awaited<ReturnType<typeof opendir>>;
	try {
		directory = await opendir(memoryDir);
	} catch (error) {
		const errDetails = error instanceof Error ? { message: error.message } : { error: String(error) };
		logger.error("daemon", "Failed to read memory directory", undefined, errDetails);
		return;
	}
	for await (const entry of directory) {
		if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name === "MEMORY.md") continue;
		if (ARTIFACT_FILENAME_RE.test(entry.name) || MEMORY_BACKUP_FILENAME_RE.test(entry.name)) continue;
		yield join(memoryDir, entry.name);
	}
}

async function importExistingMemoryFiles(): Promise<number> {
	const memoryDir = resolveWorkspaceLayout(AGENTS_DIR).transcripts;
	if (!existsSync(memoryDir)) {
		logger.debug("daemon", "Memory directory does not exist, skipping initial import");
		return 0;
	}

	let totalChunks = 0;
	let fileCount = 0;
	const yielder = yieldEvery(10);
	for await (const filePath of legacyMarkdownFiles(memoryDir)) {
		fileCount++;
		const count = await ingestMemoryMarkdown(filePath);
		totalChunks += count;
		await yielder();
		if (count > 0) await sleep(MEMORY_IMPORT_FILE_DELAY_MS);
	}

	if (fileCount === 0) {
		logger.debug("daemon", "importExistingMemoryFiles: all files are artifacts/backups, skipping");
		return 0;
	}
	if (totalChunks > 0) {
		logger.info("daemon", "Imported existing memory files", {
			files: fileCount,
			chunks: totalChunks,
		});
	}
	return totalChunks;
}

function sleep(ms: number): Promise<void> {
	return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function startMemoryImportPoller(): void {
	if (memoryImportTimer !== null) return;
	memoryImportTimer = setInterval(() => {
		if (memoryImportInFlight) return;
		memoryImportInFlight = true;
		importExistingMemoryFiles()
			.catch((e) => {
				const errDetails = e instanceof Error ? { message: e.message, stack: e.stack } : { error: String(e) };
				logger.error("daemon", "Failed to import memory files", undefined, errDetails);
			})
			.finally(() => {
				memoryImportInFlight = false;
			});
	}, MEMORY_IMPORT_POLL_MS);
	memoryImportTimer.unref?.();
	logger.debug("watcher", "Started memory import poller", { intervalMs: MEMORY_IMPORT_POLL_MS });
}

function stopMemoryImportPoller(): void {
	if (memoryImportTimer === null) return;
	clearInterval(memoryImportTimer);
	memoryImportTimer = null;
	memoryImportInFlight = false;
}

function startStaleSessionSweeper(): void {
	if (staleSessionSweepTimer !== null) return;
	staleSessionSweepTimer = setInterval(() => {
		void Promise.allSettled([
			sweepStaleSessions({ staleOlderThanMs: STALE_SESSION_TTL_MS, limit: 10, workspaces: workspaceRoots() }),
			purgeExpiredHookUploads({ idleTtlMs: HOOK_HEAD_IDLE_TTL_MS }),
		]).then((results) => {
			results.forEach((result, index) => {
				if (result.status !== "rejected") return;
				const error: unknown = result.reason;
				logger.error("daemon", "Session maintenance failed", undefined, {
					task: index === 0 ? "stale-session-sweep" : "hook-upload-expiry",
					message: error instanceof Error ? error.message : String(error),
				});
			});
		});
	}, STALE_SESSION_SWEEP_INTERVAL_MS);
	staleSessionSweepTimer.unref?.();
	logger.debug("watcher", "Started stale session sweeper", {
		intervalMs: STALE_SESSION_SWEEP_INTERVAL_MS,
		ttlMs: STALE_SESSION_TTL_MS,
	});
}

function stopStaleSessionSweeper(): void {
	if (staleSessionSweepTimer === null) return;
	clearInterval(staleSessionSweepTimer);
	staleSessionSweepTimer = null;
}

function startAcpDeliveryReconciliation(): void {
	if (acpDeliveryReconciliationTimer !== null) return;
	acpDeliveryReconciliationTimer = setInterval(() => {
		void reconcileAcpDeliveries()
			.then((reconciled) => {
				if (reconciled > 0) logger.info("daemon", "Reconciled abandoned ACP delivery attempts", { reconciled });
			})
			.catch((error) => {
				logger.warn("daemon", "ACP delivery reconciliation failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
	}, ACP_DELIVERY_RECONCILIATION_INTERVAL_MS);
	acpDeliveryReconciliationTimer.unref?.();
	logger.debug("watcher", "Started ACP delivery reconciliation", {
		intervalMs: ACP_DELIVERY_RECONCILIATION_INTERVAL_MS,
	});
}

function stopAcpDeliveryReconciliation(): void {
	if (acpDeliveryReconciliationTimer === null) return;
	clearInterval(acpDeliveryReconciliationTimer);
	acpDeliveryReconciliationTimer = null;
}

function invalidateInferenceConfigForPath(path: string): void {
	if (!isInferenceRouterConfigPath(AGENTS_DIR, path)) return;
	getOrCreateInferenceRouter(AGENTS_DIR).invalidateConfig();
}

function applyAuthorityFromDisk(): void {
	void reloadAuthority().then(
		(applied) => logger.info("config", "Auth config reloaded from disk", { mode: applied?.mode ?? null }),
		(error) =>
			logger.error(
				"config",
				"Refused an auth config change; the daemon keeps its current authority",
				error instanceof Error ? error : new Error(String(error)),
			),
	);
}

function startFileWatcher() {
	watcher = watch(
		[
			join(AGENTS_DIR, "AGENTS.md"),
			join(AGENTS_DIR, "SOUL.md"),
			join(AGENTS_DIR, "MEMORY.md"),
			join(AGENTS_DIR, "IDENTITY.md"),
			join(AGENTS_DIR, "USER.md"),
			join(AGENTS_DIR, "SIGNET-ARCHITECTURE.md"),
			join(AGENTS_DIR, ".sigignore"),
			join(AGENTS_DIR, "agents"),
		],
		{ persistent: true, ignoreInitial: true, ignored: createAgentsWatcherIgnoreMatcher(AGENTS_DIR) },
	);

	watcher.on("error", (error) => {
		logger.error("watcher", "File watcher error", error instanceof Error ? error : new Error(String(error)));
	});

	const handleFileChange = (path: string) => {
		logger.info("watcher", "File changed", { path });
		const base = basename(path);
		const isRuntimeConfig = base === "agent.yaml" || base === "AGENT.yaml" || base === "config.yaml";
		if (isRuntimeConfig) {
			try {
				loadMemoryConfig(AGENTS_DIR);
			} catch (error) {
				logger.error(
					"config",
					"Rejected runtime config change",
					error instanceof Error ? error : new Error("invalid runtime configuration"),
				);
				return;
			}
		}
		invalidateInferenceConfigForPath(path);
		scheduleAutoCommit(path);

		if (isRuntimeConfig) {
			applyAuthorityFromDisk();
			telemetryTransition = telemetryTransition
				.then(async () => {
					const config = loadMemoryConfig(AGENTS_DIR);
					if (config.pipelineV2.telemetryEnabled && !telemetryDisabledByEnv()) {
						startTelemetry(config);
						return;
					}
					telemetryRef = undefined;
					setTelemetryRef(undefined);
					if (heartbeatTimer) clearInterval(heartbeatTimer);
					heartbeatTimer = undefined;
					setHeartbeatTimer(undefined);
					await stopActiveTelemetry();
					logger.info("telemetry", "Telemetry disabled from configuration");
				})
				.catch((error: unknown) => {
					logger.error(
						"telemetry",
						"Failed to apply telemetry configuration",
						error instanceof Error ? error : new Error(String(error)),
					);
				});
		}

		const SYNC_TRIGGER_FILES = [
			"agent.yaml",
			"AGENT.yaml",
			"config.yaml",
			"AGENTS.md",
			"SOUL.md",
			"IDENTITY.md",
			"USER.md",
			"MEMORY.md",
		];
		const normalizedForSync = path.replace(/\\/g, "/");
		const isAgentSubdir = normalizedForSync.includes(`${AGENTS_DIR.replace(/\\/g, "/")}/agents/`);
		if (SYNC_TRIGGER_FILES.some((f) => path.endsWith(f)) || isAgentSubdir) {
			scheduleSyncHarnessConfigs();
		}

		const normalizedPath = path.replace(/\\/g, "/");
		if (
			normalizedPath.includes("/memory/") &&
			normalizedPath.endsWith(".md") &&
			!normalizedPath.endsWith("MEMORY.md")
		) {
			ingestMemoryMarkdown(path).catch((e) =>
				logger.error("watcher", "Ingestion failed", undefined, {
					path,
					error: String(e),
				}),
			);
		}
	};
	watcher.on("change", handleFileChange);
	configWatcher = watch(
		["agent.yaml", "AGENT.yaml", "config.yaml"].map((name) => join(AGENTS_DIR, name)),
		{
			persistent: true,
			ignoreInitial: true,
			usePolling: true,
			interval: 500,
		},
	);
	configWatcher.on("error", (error) =>
		logger.error("watcher", "Config watcher error", error instanceof Error ? error : new Error(String(error))),
	);
	configWatcher.on("change", handleFileChange);
	configWatcher.on("add", handleFileChange);
	configWatcher.on("unlink", handleFileChange);

	watcher.on("unlink", (path) => {
		logger.info("watcher", "File removed", { path });
		invalidateInferenceConfigForPath(path);
		if (path.endsWith("SIGNET-ARCHITECTURE.md")) {
			void ensureArchitectureDoc();
		}
		scheduleAutoCommit(path);
	});

	watcher.on("add", (path) => {
		logger.info("watcher", "File added", { path });
		invalidateInferenceConfigForPath(path);
		scheduleAutoCommit(path);

		const normalizedAddPath = path.replace(/\\/g, "/");
		if (
			normalizedAddPath.includes("/memory/") &&
			normalizedAddPath.endsWith(".md") &&
			!normalizedAddPath.endsWith("MEMORY.md")
		) {
			ingestMemoryMarkdown(path).catch((e) =>
				logger.error("watcher", "Ingestion failed", undefined, {
					path,
					error: String(e),
				}),
			);
		}
	});
}

function readPipelineMode(cfg: ResolvedMemoryConfig["pipelineV2"]): string {
	if (!cfg.enabled) return "disabled";
	if (cfg.paused) return "paused";
	if (cfg.mutationsFrozen) return "frozen";
	if (cfg.shadowMode) return "shadow";
	return "controlled-write";
}

async function stopPipelineRuntime(): Promise<void> {
	if (skillReconcilerHandle) {
		try {
			await Promise.resolve(skillReconcilerHandle.stop());
		} catch {}
		skillReconcilerHandle = null;
	}

	if (embeddingTrackerHandle) {
		try {
			await embeddingTrackerHandle.stop();
		} catch {}
		embeddingTrackerHandle = null;
		setEmbeddingTrackerHandle(null);
	}
	if (embeddingIndexMigrationHandle) {
		try {
			await embeddingIndexMigrationHandle.stop();
		} catch {}
		embeddingIndexMigrationHandle = null;
	}
	if (vectorProjectionMaintenanceHandle) {
		await vectorProjectionMaintenanceHandle.stop();
		vectorProjectionMaintenanceHandle = null;
	}
	if (sharedEmbeddingTrackerHandle) {
		try {
			await sharedEmbeddingTrackerHandle.stop();
		} catch {}
		setEmbeddingTrackerHandle(null);
	}

	if (dreamingWorkerHandle) {
		dreamingWorkerHandle.stop();
		if (dreamingWorkerHandle.activePass) {
			const timeout = new Promise<void>((resolve) => setTimeout(resolve, 30_000));
			await Promise.race([dreamingWorkerHandle.activePass.catch(() => undefined), timeout]);
		}
		dreamingWorkerHandle = null;
		setDreamingWorker(null);
	}

	if (reflectionWorkerHandle) {
		reflectionWorkerHandle.stop();
		reflectionWorkerHandle = null;
	}

	try {
		await stopPipeline();
	} catch {}

	closeInferenceProviderResolver();
	stopModelRegistry();
	invalidateDiagnosticsCache();
}

async function restartPipelineRuntime(memoryCfg: ResolvedMemoryConfig, telemetry?: TelemetryCollector): Promise<void> {
	await stopPipelineRuntime();
	await startPipelineRuntime(memoryCfg, telemetry);
}

function restartAfterEmbeddingPromotion(telemetry?: TelemetryCollector): void {
	if (embeddingPromotionRestart) return;
	const activePass = dreamingWorkerHandle?.activePass;
	embeddingPromotionRestart = (async () => {
		if (activePass) {
			logger.info("embedding", "Deferring embedding worker restart until Dreaming pass completes");
			await activePass.catch(() => undefined);
		}
		if (shuttingDown) return;
		await restartPipelineRuntime(loadMemoryConfig(AGENTS_DIR), telemetry);
	})()
		.catch((error) => {
			logger.error("embedding", "Promoted index but could not restart embedding workers", undefined, {
				error: error instanceof Error ? error.message : String(error),
			});
		})
		.finally(() => {
			embeddingPromotionRestart = null;
		});
}

export async function stopDaemonRuntimeForTests(): Promise<void> {
	await stopPipelineRuntime();
}

function executorForTargetRef(
	statusValue: InferenceStatusSummary,
	targetRef: string | undefined,
): RuntimeProviderName | null {
	if (!targetRef) return null;
	const parsed = parseRoutingTargetRef(targetRef);
	if (!parsed.ok) return null;
	return (statusValue.targets[parsed.value.targetId]?.executor as RuntimeProviderName | undefined) ?? null;
}

async function syncAgentRoster(agentsDir: string): Promise<void> {
	const paths = [join(agentsDir, "agent.yaml"), join(agentsDir, "AGENT.yaml")];
	let roster: readonly AgentDefinition[] = [];
	for (const p of paths) {
		if (!existsSync(p)) continue;
		try {
			const yaml = parseSimpleYaml(readFileSync(p, "utf-8")) as Record<string, unknown>;
			const agents = yaml.agents as Record<string, unknown> | undefined;
			const raw = agents?.roster;
			if (Array.isArray(raw)) {
				roster = raw as AgentDefinition[];
			}
		} catch {}
		break;
	}
	if (roster.length === 0) return;

	const now = new Date().toISOString();
	const statements = roster.flatMap((entry) => {
		const normalized = normalizeAgentRosterEntry(entry);
		if (!normalized) return [];
		return [
			ownerStatement(
				`INSERT INTO agents (id, name, read_policy, policy_group, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   name = excluded.name,
				   read_policy = excluded.read_policy,
				   policy_group = excluded.policy_group,
				   updated_at = excluded.updated_at`,
				[normalized.name, normalized.name, normalized.readPolicy, normalized.policyGroup, now, now],
			),
		];
	});
	if (statements.length > 0) {
		await dbOwnerBatch(statements, {
			operation: "startup.sync-agent-roster",
			lane: "write",
			deadlineMs: 5_000,
			estimatedWorkUnits: statements.length,
		});
	}
	logger.info("daemon", "Agent roster synced", { count: roster.length });
}

const INFERENCE_CONFIG_FILES = ["agent.yaml", "AGENT.yaml"] as const;

function configuredInferenceMode(agentsDir: string): "local" | "remote" | "unknown" {
	for (const name of INFERENCE_CONFIG_FILES) {
		const path = join(agentsDir, name);
		if (!existsSync(path)) continue;
		try {
			const routing = parseRoutingConfig(parseSimpleYaml(readFileSync(path, "utf-8")));
			if (routing.ok && routing.value.enabled) {
				const targets = configuredRoutingTargetRefs(routing.value).flatMap((ref) => {
					const [targetId] = ref.split("/", 1);
					const target = routing.value.targets[targetId];
					return target ? [target] : [];
				});
				const localities = targets.map(routingTargetLocality);
				if (localities.includes("remote")) return "remote";
				if (localities.includes("unknown")) return "unknown";
				return "local";
			}
		} catch {}
		break;
	}

	return "unknown";
}

function buildTelemetryConfigSnapshot(agentsDir: string, memoryCfg: ResolvedMemoryConfig): TelemetryConfigSnapshot {
	return {
		graphEnabled: memoryCfg.pipelineV2.graph.enabled,
		rerankerEnabled: memoryCfg.pipelineV2.reranker.enabled,
		autonomousEnabled: memoryCfg.pipelineV2.autonomous.enabled,
		semanticContradictionEnabled: memoryCfg.pipelineV2.semanticContradictionEnabled,
		embeddingProvider: memoryCfg.embedding.provider,
		embeddingModel: memoryCfg.embedding.model,
		inferenceMode: configuredInferenceMode(agentsDir),
		harnesses: [...new Set(loadConfiguredHarnesses(agentsDir))].sort().join(","),
	};
}

function initializeDbOwnerMaintenance(): DbOwnerMaintenance {
	const maintenance = createDbOwnerMaintenance({ dbPath: MEMORY_DB, owner: dbOwnerClient ?? undefined });
	registerDbOwnerMaintenance(maintenance);
	return maintenance;
}

async function startPipelineRuntime(memoryCfg: ResolvedMemoryConfig, telemetry?: TelemetryCollector): Promise<void> {
	const pipelinePaused = memoryCfg.pipelineV2.paused;
	const router = getOrCreateInferenceRouter(AGENTS_DIR);
	const defaultAgentId = resolveDaemonAgentId();
	initInferenceProviderResolver((workload) => {
		switch (workload) {
			case "memoryExtraction":
				return router.createWorkloadProvider("memory_extraction", defaultAgentId);
			case "sessionSynthesis":
				return router.createWorkloadProvider("session_synthesis", defaultAgentId);
			case "aggregateRecall":
				return router.createWorkloadProvider("aggregate_recall", defaultAgentId);
			case "repair":
				return router.createWorkloadProvider("repair", defaultAgentId);
			case "interactive":
				return router.createWorkloadProvider("interactive", defaultAgentId);
			case "default":
				return router.createWorkloadProvider("default", defaultAgentId);
		}
	});
	void router.validateConfigReferences();

	if (dbOwnerMaintenanceHandle === null) {
		dbOwnerMaintenanceHandle = initializeDbOwnerMaintenance();
	}

	const activeEmbeddingCfg = await startDeferredRuntimeAfterDreaming(
		() => {
			if (!pipelinePaused) {
				try {
					dreamingWorkerHandle = startDreamingWorker(
						getDbAccessor(),
						memoryCfg.dreaming,
						AGENTS_DIR,
						defaultAgentId,
						{
							enabled: () => {
								const live = loadMemoryConfig(AGENTS_DIR);
								return (
									live.dreaming.enabled &&
									live.pipelineV2.enabled &&
									!live.pipelineV2.paused &&
									!live.pipelineV2.mutationsFrozen
								);
							},
							policies: () => loadMemoryConfig(AGENTS_DIR).dreaming.policies,
							inferenceAvailable: async (agentId) =>
								(await router.explain({ agentId, operation: "memory_extraction" })).ok,
							acpxMcp: {
								daemonUrl: `http://${internalSelfHost()}:${PORT}`,
								authorizationTokenForAgent: (agentId) =>
									authSecret
										? createToken(
												authSecret,
												{ sub: `dreaming:${agentId}`, role: "agent", scope: { agent: agentId } },
												Math.max(900, Math.ceil(memoryCfg.dreaming.timeout / 1000) + 60),
											)
										: undefined,
							},
							evidenceRetry: {
								cooldownMs: memoryCfg.pipelineV2.repair.requeueCooldownMs,
								hourlyBudget: memoryCfg.pipelineV2.repair.requeueHourlyBudget,
								maxAttempts: 3,
							},
							ownerMaintenance: dbOwnerMaintenanceHandle ?? undefined,
						},
						graphWriteCaps(memoryCfg),
					);
					setDreamingWorker(dreamingWorkerHandle);
				} catch (err) {
					logger.warn("dreaming", "Failed to start dreaming worker (non-fatal)", {
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
		},
		async () => {
			logger.info("dreaming", "Dreaming owns all semantic writes; legacy extraction is retired");
			if (!pipelinePaused) {
				const deadLettered = await retireLegacyExtractionJobsAsync({
					reason: "Dreaming cutover: legacy extraction worker not started",
				});
				if (deadLettered > 0) {
					logger.info("dreaming", "Retired legacy extraction jobs", {
						count: deadLettered,
					});
				}
			}

			return resolveActiveEmbeddingConfigThroughOwner(
				daemonDbOwner(),
				memoryCfg.embedding,
				"startup.resolve-active-embedding",
			);
		},
	);
	configureLlmConcurrency(memoryCfg.pipelineV2.worker.maxLlmConcurrency);
	logger.info("config", "Resolved embedding config", {
		provider: memoryCfg.embedding.provider,
		model: memoryCfg.embedding.model,
		dimensions: memoryCfg.embedding.dimensions,
	});

	const routerStatus = await router.status(false);
	const statusValue = routerStatus.ok ? routerStatus.value : null;
	const extractionWorkloadConfigured = await router.hasWorkload("memory_extraction");
	const synthesisWorkloadConfigured = await router.hasWorkload("session_synthesis");
	const synthesisDecision =
		!pipelinePaused && synthesisWorkloadConfigured
			? await router.explain({ agentId: defaultAgentId, operation: "session_synthesis" })
			: null;
	const synthesisAvailable = Boolean(synthesisDecision?.ok);
	const synthesisEffective =
		(statusValue &&
			(executorForTargetRef(
				statusValue,
				synthesisDecision?.ok ? synthesisDecision.value.targetRef : undefined,
			) as RuntimeSynthesisProviderName | null)) ??
		(synthesisAvailable ? "inference" : null);
	providerRuntimeResolution.extraction = {
		configured: null,
		resolved: "none",
		effective: "none",
		fallbackProvider: "none",
		status: "disabled",
		degraded: false,
		fallbackApplied: false,
		reason: "Dreaming owns semantic writes",
		blockedBy: [],
		since: null,
	};
	providerRuntimeResolution.synthesis = {
		configured: synthesisAvailable
			? statusValue
				? (executorForTargetRef(statusValue, synthesisDecision?.ok ? synthesisDecision.value.targetRef : undefined) ??
					null)
				: null
			: null,
		resolved: synthesisAvailable ? (synthesisEffective as RuntimeSynthesisProviderName | null) : null,
		effective: synthesisEffective,
	};

	logger.info("config", "Inference router workloads", {
		extraction: extractionWorkloadConfigured,
		synthesis: synthesisAvailable,
		interactive: await router.hasWorkload("interactive"),
		default: await router.hasWorkload("default"),
	});

	if (dbOwnerMaintenanceHandle === null) {
		dbOwnerMaintenanceHandle = initializeDbOwnerMaintenance();
	}

	const retentionConfig = {
		...DEFAULT_RETENTION,
		telemetryRetentionMs: memoryCfg.pipelineV2.telemetry.retentionDays * 86400000,
	};
	if (memoryCfg.pipelineV2.enabled && !pipelinePaused) {
		startPipeline(
			getDbAccessor(),
			memoryCfg.pipelineV2,
			activeEmbeddingCfg,
			fetchEmbedding,
			memoryCfg.search,
			defaultAgentId,
			providerTracker,
			analyticsCollector,
			telemetry,
			dbOwnerMaintenanceHandle ?? undefined,
			retentionConfig,
		);
		if (activeEmbeddingCfg.provider === "native" && activeEmbeddingCfg.warmNative !== false) {
			const { configureNativeEmbeddingAssets } = await import("./inference/embeddings/native");
			configureNativeEmbeddingAssets({
				embeddingWorkerPath: resolveEmbeddedWorkerPath("embedding-worker"),
				wasmAssetDir: materializeEmbeddedWasmAssets(),
				transformersRuntimeAssetPath: resolveEmbeddedWorkerPath("embedding-worker-transformers-runtime"),
			});
		}
	} else {
		ensureRetentionWorker(getDbAccessor(), retentionConfig, dbOwnerMaintenanceHandle ?? undefined);
	}

	if (activeEmbeddingCfg.provider !== "none" && memoryCfg.pipelineV2.embeddingTracker.enabled && !pipelinePaused) {
		embeddingTrackerHandle = startEmbeddingTracker(
			getDbAccessor(),
			activeEmbeddingCfg,
			memoryCfg.pipelineV2.embeddingTracker,
			memoryCfg.pipelineV2.repair,
			fetchEmbedding,
			checkEmbeddingProvider,
			defaultAgentId,
		);
		setEmbeddingTrackerHandle(embeddingTrackerHandle);
	}
	try {
		embeddingIndexMigrationHandle = await startEmbeddingIndexMigration({
			accessor: getDbAccessor(),
			paused: pipelinePaused,
			configured: memoryCfg.embedding,
			readConfigured: () => loadMemoryConfig(AGENTS_DIR).embedding,
			fetchEmbedding,
			checkProvider: checkEmbeddingProvider,
			owner: dbOwnerClient ?? undefined,
			pollMs: memoryCfg.pipelineV2.embeddingTracker.pollMs,
			batchSize: memoryCfg.pipelineV2.embeddingTracker.batchSize,
			onPromoted: () => {
				restartAfterEmbeddingPromotion(telemetry);
			},
		});
	} catch (error) {
		logger.warn("embedding", "Embedding index migration deferred after startup admission failure", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	if (dbOwnerClient && !vectorProjectionMaintenanceHandle)
		vectorProjectionMaintenanceHandle = startVectorProjectionMaintenance(dbOwnerClient);

	if (memoryCfg.pipelineV2.reflections.enabled && !pipelinePaused) {
		try {
			reflectionWorkerHandle = startReflectionWorker(memoryCfg.pipelineV2.reflections);
		} catch (err) {
			logger.warn("reflections", "Failed to start reflection worker (non-fatal)", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	if (memoryCfg.pipelineV2.procedural.enabled && !pipelinePaused) {
		skillReconcilerHandle = startReconciler({
			accessor: getDbAccessor(),
			pipelineConfig: memoryCfg.pipelineV2,
			embeddingConfig: memoryCfg.embedding,
			fetchEmbedding,
			agentsDir: AGENTS_DIR,
		});
	}

	invalidateDiagnosticsCache();
}

queueMicrotask(() => setRestartPipelineRuntime(restartPipelineRuntime));

async function cleanup() {
	let organizationShutdownError: Error | null = null;
	const vacuumConversionWorker = vacuumConversionHandle;
	vacuumConversionHandle = null;
	const vacuumConversionStop = vacuumConversionWorker?.stop() ?? Promise.resolve();
	setShuttingDown(true);
	if (authConfig.mode === "team") pauseOrganizationRuntime();
	bindAbort.abort();
	abortHookUploadWork();
	const captureWorker = transcriptCaptureWorkerHandle;
	transcriptCaptureWorkerHandle = null;
	const captureWorkerStop = captureWorker?.stop() ?? Promise.resolve();
	await stopHarnessInstall();
	await stopHarnessHealth();
	logger.info("daemon", "Shutting down");

	if (localEndpoint) {
		await localEndpoint.close();
		localEndpoint = null;
	}
	const closing = httpServers.splice(0);
	listenerAddresses.clear();
	cancelRemoteAccess();
	if ((await Promise.all(closing.map((server) => closeSignetHttpServer(server)))).some(Boolean))
		logger.warn("daemon", "HTTP server drain timed out, forcing close");
	await stopAuthObservations();
	if (authConfig.mode === "team") {
		try {
			await stopOrganizationRuntime();
		} catch (error) {
			organizationShutdownError = error instanceof Error ? error : new Error(String(error));
		}
	}
	await captureWorkerStop;
	daemonMigrationControl.beginDrain();
	const writerDrain = await daemonMigrationControl.close();
	if (!writerDrain.closed) logger.warn("daemon", "Workspace writer drain timed out", writerDrain);

	if (syncTimer) {
		clearTimeout(syncTimer);
		syncTimer = null;
	}
	if (startupSourceSyncTimer) {
		clearTimeout(startupSourceSyncTimer);
		startupSourceSyncTimer = null;
	}
	stopMemoryImportPoller();
	stopStaleSessionSweeper();
	stopAcpDeliveryReconciliation();
	await stopSourceIndexJobs();
	if (nativeMemoryBridge) {
		await nativeMemoryBridge.close();
		nativeMemoryBridge = null;
	}
	await waitForSourceIndexRuns();

	if (heartbeatTimer) {
		clearInterval(heartbeatTimer);
		heartbeatTimer = undefined;
		setHeartbeatTimer(undefined);
	}
	if (checkpointPruneTimer) {
		clearInterval(checkpointPruneTimer);
		checkpointPruneTimer = undefined;
		setCheckpointPruneTimer(undefined);
	}
	await stopProjectionWorkers();
	await stopPiAgentWorkers(true);
	stopResourceMonitors();
	logFdSnapshot("cleanup-start");
	await configWatcher?.close();
	configWatcher = null;
	await telemetryTransition;
	await flushPendingSourceLifecycleTelemetry();
	if (telemetryRef) {
		try {
			await telemetryRef.stop();
		} catch {}
		telemetryRef = undefined;
		setTelemetryRef(undefined);
		setActiveTelemetry(undefined);
	}

	try {
		await flushPendingCheckpoints();
	} catch {}
	if (manualInboxWorkerHandle) {
		await manualInboxWorkerHandle.stop();
		manualInboxWorkerHandle = null;
	}
	if (transcriptImportWorkerHandle) {
		try {
			await transcriptImportWorkerHandle.stop();
		} catch {}
		transcriptImportWorkerHandle = null;
	}
	if (transcriptRecoveryWorkerHandle) {
		try {
			await transcriptRecoveryWorkerHandle.stop();
		} catch {}
		transcriptRecoveryWorkerHandle = null;
	}
	await stopContentCompute();
	await stopPipelineRuntime();

	const maintenanceHandle = dbOwnerMaintenanceHandle;
	const ownerClient = dbOwnerClient;
	dbOwnerMaintenanceHandle = null;
	dbOwnerClient = null;
	if (maintenanceHandle !== null || ownerClient !== null || vacuumConversionWorker !== null) {
		try {
			await closeDbOwnerDuringShutdown({
				stopBackground: () => vacuumConversionStop,
				closeMaintenance: () => (maintenanceHandle === null ? Promise.resolve() : closeRegisteredDbOwnerMaintenance()),
				closeOwner: () => (ownerClient === null ? Promise.resolve() : ownerClient.close()),
			});
		} catch (error) {
			logger.error("daemon", "DB owner shutdown failed", undefined, {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	try {
		const { shutdownNativeProvider } = await import("./inference/embeddings/native");
		await shutdownNativeProvider();
	} catch {}
	try {
		const { shutdownNativeReranker } = await import("./inference/rerank/native");
		await shutdownNativeReranker();
	} catch {}

	const released = releaseAllSessions();
	const cleared = clearAllPresence();
	if (released > 0 || cleared > 0) {
		logger.info("daemon", "Cleaned cross-agent state", { sessions: released, presence: cleared });
	}

	stopSessionCleanup();

	await stopGitSyncTimer({ shutdown: true });
	stopUpdateTimer();

	const renderWorker = getSynthesisRenderWorker();
	if (renderWorker !== null) {
		setSynthesisRenderWorker(null);
		await renderWorker.terminate().catch((e) => {
			logger.debug("daemon", "render worker terminate failed", {
				error: e instanceof Error ? e.message : String(e),
			});
		});
	}

	await recallDbOwner?.close();
	recallDbOwner = null;
	await closeDbOwner();
	await closeDbAccessor();

	if (watcher) {
		logFdSnapshot("pre-cleanup-watcher");
		await watcher.close();
		logFdSnapshot("post-cleanup-watcher");
	}

	if (existsSync(PID_FILE)) {
		try {
			unlinkSync(PID_FILE);
		} catch {}
	}
	if (organizationShutdownError) throw organizationShutdownError;
}

let lifecycleStartedAt = "";

function buildLifecycleRecord(state: DaemonLifecycle["state"], extra: Partial<DaemonLifecycle> = {}): DaemonLifecycle {
	return {
		state,
		pid: process.pid,
		version: CURRENT_VERSION,
		startedAt: lifecycleStartedAt,
		...(DAEMON_RUNTIME === null ? {} : { runtime: DAEMON_RUNTIME }),
		systemdUnit: process.env.SIGNET_DAEMON_UNIT || undefined,
		startAttemptId: process.env.SIGNET_DAEMON_START_ATTEMPT_ID || undefined,
		...extra,
	};
}

let exitFlushInFlight: Promise<void> | null = null;
const shutdownRequestGate = createShutdownRequestGate();
let shutdownFatalError: unknown;
let shutdownCleanupError: Error | null = null;

async function flushAndExit(exitCode: number): Promise<void> {
	if (exitFlushInFlight) {
		forceExitDuringShutdownFlush(
			exitFlushInFlight,
			shutdownRequestGate.exitCode ?? exitCode,
			() => logger.shutdown(),
			(code) => process.exit(code),
		);
		return exitFlushInFlight;
	}
	exitFlushInFlight = (async () => {
		if (telemetryRef) {
			const timeout = new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 2_000);
				if (timer.unref) timer.unref();
			});
			await Promise.race([telemetryRef.stop(), timeout]).catch(() => {});
		}
		logger.shutdown();
		process.exit(shutdownRequestGate.exitCode ?? exitCode);
	})();
	return exitFlushInFlight;
}

function buildTerminalLifecycleRecord(reason: string, exitCode: number, error?: unknown): DaemonLifecycle {
	const { state, ...extra } = terminalLifecycleFields(reason, exitCode, error, new Date().toISOString());
	return buildLifecycleRecord(state, extra);
}
function buildShutdownTerminalRecord(reason: string, exitCode: number, error?: unknown): DaemonLifecycle {
	const fatalRequest = shutdownRequestGate.fatalRequest;
	const terminalError =
		fatalRequest === null ? (error ?? shutdownCleanupError) : (shutdownFatalError ?? new Error(fatalRequest.reason));
	return buildTerminalLifecycleRecord(
		shutdownRequestGate.primary?.reason ?? reason,
		shutdownRequestGate.exitCode ?? exitCode,
		terminalError,
	);
}
const SHUTDOWN_CLEANUP_DEADLINE_MS = 20_000;
function requestShutdown(reason: string, exitCode: number, error?: unknown, runCleanup = true): void {
	const disposition = shutdownRequestGate.begin({ reason, exitCode });
	if (exitCode !== 0 && shutdownFatalError === undefined) shutdownFatalError = error ?? new Error(reason);
	if (shuttingDown || disposition !== "begin") {
		const primaryRequest = shutdownRequestGate.primary;
		if (exitCode !== 0) {
			logger.error("daemon", "Fatal shutdown request arrived during cleanup; forcing exit", undefined, {
				reason,
				exitCode,
				primaryRequest,
			});
			const fatalExitCode = shutdownRequestGate.exitCode ?? exitCode;
			writeDaemonLifecycle(AGENTS_DIR, buildShutdownTerminalRecord(reason, fatalExitCode, error));
			void flushAndExit(fatalExitCode);
		} else {
			logger.warn("daemon", "Ignoring additional shutdown request while cleanup is in progress", {
				reason,
				exitCode,
				primaryRequest,
			});
		}
		return;
	}
	setShuttingDown(true);
	cancelParkedMigrationReverify();
	logger.info("daemon", `Received ${reason}; shutting down`, { exitCode });
	if (!runCleanup) {
		writeDaemonLifecycle(AGENTS_DIR, buildShutdownTerminalRecord(reason, exitCode, error));
		void flushAndExit(exitCode);
		return;
	}
	const cleanupDeadline = setTimeout(() => {
		logger.warn("daemon", "Shutdown cleanup timed out; forcing exit", {
			reason,
			exitCode,
			deadlineMs: SHUTDOWN_CLEANUP_DEADLINE_MS,
		});
		writeDaemonLifecycle(AGENTS_DIR, buildShutdownTerminalRecord(reason, exitCode, error));
		void flushAndExit(exitCode);
	}, SHUTDOWN_CLEANUP_DEADLINE_MS);
	void runShutdownCleanup(cleanup, (cleanupError) => {
		if (cleanupError !== null) {
			shutdownCleanupError ??= cleanupError;
			logger.error("daemon", "Shutdown cleanup failed", cleanupError, { reason });
		}
		clearTimeout(cleanupDeadline);
		const finalExitCode = shutdownRequestGate.exitCode ?? exitCode;
		writeDaemonLifecycle(AGENTS_DIR, buildShutdownTerminalRecord(reason, finalExitCode, error));
		void flushAndExit(finalExitCode);
	});
}

process.on("SIGINT", () => {
	requestShutdown("signal:SIGINT", 0);
});

process.on("SIGTERM", () => {
	requestShutdown("signal:SIGTERM", 0);
});

process.on("uncaughtException", (err) => {
	logger.error("daemon", "Uncaught exception", err);
	telemetryRef?.record("error.occurred", sanitizeCrashError(err, process.uptime() * 1000));
	requestShutdown("error:uncaughtException", 1, err);
});

process.on("unhandledRejection", (reason) => {
	logger.error(
		"daemon",
		"Unhandled rejection",
		reason instanceof Error ? reason : undefined,
		reason instanceof Error ? undefined : { reason: String(reason) },
	);
	telemetryRef?.record("error.occurred", sanitizeCrashError(reason, process.uptime() * 1000));
	if (reason instanceof DbOwnerError && DB_OWNER_SURVIVABLE_CODES.has(String(reason.code))) return;
	requestShutdown("error:unhandledRejection", 1, reason);
});

async function main() {
	if (workspaceLayoutStartup.status === "failed") {
		console.error(`Signet cannot start: workspace layout upgrade failed: ${workspaceLayoutStartup.reason}`);
		logger.shutdown(false);
		process.exitCode = 1;
		return;
	}
	const workspace = preflightWorkspace();
	if (workspace.status === "missing" || workspace.status === "incomplete") {
		console.error(formatWorkspacePreflightError(workspace));
		logger.shutdown(false);
		process.exitCode = 1;
		return;
	}

	if (DAEMON_RUNTIME === null) {
		console.error(
			`Signet cannot start: unsupported ${DAEMON_RUNTIME_ENV} value ${JSON.stringify(process.env.SIGNET_DAEMON_RUNTIME)}. Choose compiled or bun-js.`,
		);
		logger.shutdown(false);
		process.exitCode = 1;
		return;
	}
	try {
		for (const path of retiredDreamingIdentityFiles(readRuntimeConfig(AGENTS_DIR).yaml)) {
			logger.warn(
				"config",
				`identity.special lists ${path} with the retired kind "dreaming"; it is ignored. Dreaming instructions are set per pass type under memory.dreaming.policies.`,
			);
		}
	} catch (error) {
		const detail = error instanceof Error ? error.message : "invalid runtime configuration";
		console.error(`Signet cannot start: ${detail}`);
		logger.shutdown(false);
		process.exitCode = 1;
		return;
	}

	await ensureRuntimeDirectory(DAEMON_DIR);
	mkdirSync(LOG_DIR, { recursive: true });
	mkdirSync(dirname(MEMORY_DB), { recursive: true });

	logger.info("daemon", "Signet Daemon starting", { runtime: DAEMON_RUNTIME });
	logger.info("daemon", `File logging to ${logger.logFilePath}`);
	logger.info("daemon", "Agents directory", { path: AGENTS_DIR });
	if (workspaceLayoutStartup.status === "upgraded" && workspaceLayoutStartup.cleanup)
		logger.warn(
			"daemon",
			"Workspace upgraded to layout v2, but upgrade cleanup did not finish",
			workspaceLayoutStartup,
		);
	else if (workspaceLayoutStartup.status === "upgraded")
		logger.info("daemon", "Workspace upgraded in place to layout v2", workspaceLayoutStartup);
	if (workspaceLayoutStartup.status === "blocked" || workspaceLayoutStartup.status === "skipped")
		logger.warn("daemon", "Workspace layout upgrade did not run", workspaceLayoutStartup);
	logger.info("daemon", "Network configured", { port: PORT, host: HOST, bindHost: BIND_HOST });
	let lock: ReturnType<typeof acquireSingleInstanceLock>;
	try {
		lock = acquireSingleInstanceLock(join(DAEMON_DIR, "daemon.lock"));
	} catch (error) {
		console.error(`Signet cannot start: ${error instanceof Error ? error.message : String(error)}`);
		logger.shutdown(false);
		process.exitCode = 1;
		return;
	}
	if (lock === null) {
		logger.error("daemon", "Another daemon instance is already running or the lock is unavailable. Exiting.");
		logger.shutdown(false);
		process.exitCode = 1;
		return;
	}
	process.on("exit", () => {
		releaseSingleInstanceLock(lock);
	});

	const previousLifecycle = readDaemonLifecycle(AGENTS_DIR);
	lifecycleStartedAt = new Date().toISOString();
	const previousExit = classifyPreviousDaemonExit(previousLifecycle, lifecycleStartedAt);
	restartedHeartbeatPending = previousExit !== null && previousExit.classification !== "clean";
	writeDaemonLifecycle(AGENTS_DIR, buildLifecycleRecord("starting"));
	try {
		migrateConfig(AGENTS_DIR);
		migrateInferenceProviders(AGENTS_DIR);
		migrateLegacyRoutingToRegistry(AGENTS_DIR);
		migrateSessionSynthesisRoute(AGENTS_DIR);
		migrateRetiredExtractionWriterConfig(AGENTS_DIR);
		migrateEmbeddingBaseUrl(AGENTS_DIR);
		migrateRetiredMemoryPipelineRoutingV9(AGENTS_DIR);
	} catch (err) {
		logger.warn("config-migration", "Config migration failed; continuing startup", {
			error: err instanceof Error ? err.message : String(err),
		});
	}
	const startupMemoryConfig = loadMemoryConfig(AGENTS_DIR);
	reloadAuthState(AGENTS_DIR);
	dbOwnerClient = recallOwner;
	await registerDbOwnerClient(MEMORY_DB, dbOwnerClient);
	await dbOwnerClient.start();
	const owner = dbOwnerClient;
	const { createServer: nodeCreateServer } = await import("node:http");
	const BIND_MAX_DELAY_MS = 30_000;
	const BIND_RETRY_BASE_MS = 1000;
	let bootstrapComplete = false;
	const diagnosticPaths = new Set(["/health", "/health/live", "/health/ready", "/api/status"]);
	const bootstrapApp = new Hono();
	const bootstrapAuth = createAuthMiddleware(authConfig, authSecret);
	bootstrapApp.use("*", async (c, next) => {
		if (c.req.method === "GET" && diagnosticPaths.has(c.req.path)) return next();
		if (c.req.header("authorization") || c.req.header("cookie")) return c.json({ error: "database_initializing" }, 503);
		return bootstrapAuth(c, next);
	});
	bootstrapApp.all("*", (c) => {
		const health = owner.health();
		const status = shuttingDown
			? "shutting_down"
			: health.initialization === "migrating"
				? "migrating"
				: health.state === "failed"
					? "failed"
					: "starting";
		const readable = c.req.method === "GET" && diagnosticPaths.has(c.req.path);
		const answers = readable && (c.req.path === "/health/live" || c.req.path === "/api/status");
		return c.json(
			{
				status,
				pid: process.pid,
				agentsDir: AGENTS_DIR,
				db: false,
				dbOwner: health,
				...(readable ? {} : { error: "database_initializing" }),
			},
			answers ? 200 : 503,
		);
	});
	const listen = planDaemonListen(CONFIGURED_NETWORK_MODE, BIND_OVERRIDE, authConfig.mode);
	recordDaemonListen(listen, []);
	if (listen.status === "loopback" || listen.status === "tailnet")
		logger.info("daemon", "Listen addresses planned", { ...listen });
	else logger.warn("daemon", "Listen addresses planned", { ...listen });
	const bindAddress = (address: string, maxDelayMs: number) =>
		new Promise<{ address: string; port: number }>((resolve, reject) => {
			bindWithRetry({
				port: PORT,
				hostname: address,
				signal: bindAbort.signal,
				maxDelayMs,
				baseDelayMs: BIND_RETRY_BASE_MS,
				createServer: () =>
					createSignetHttpServer({
						fetch: (request, env) =>
							admitUnderAuthority(
								request,
								() =>
									refuseOutsideLocalAuthority(request, env, authConfig.mode) ??
									(bootstrapComplete ? app.fetch(request, env) : bootstrapApp.fetch(request, env)),
							),
						hostname: address,
						createServer: nodeCreateServer,
					}),
				onBound: (server) => {
					httpServers.push(server);
					listenerAddresses.set(server, address);
				},
				onListening: resolve,
				onFatalError: reject,
			});
		});
	const bindings = await Promise.all(listen.addresses.map((address) => bindAddress(address, BIND_MAX_DELAY_MS)));
	recordDaemonListen(listen, [...listenerAddresses.values()]);
	const closeListenersOutside = async (plan: ListenPlan) => {
		const wanted = new Set(plan.addresses);
		const removed = httpServers.filter((server) => !wanted.has(listenerAddresses.get(server) ?? ""));
		for (const server of removed) {
			httpServers.splice(httpServers.indexOf(server), 1);
			listenerAddresses.delete(server);
		}
		await Promise.all(removed.map((server) => closeSignetHttpServer(server)));
		recordDaemonListen(plan, [...listenerAddresses.values()]);
	};
	const bindListeners = async (plan: ListenPlan) => {
		const present = new Set(listenerAddresses.values());
		const missing = plan.addresses.filter((address) => !present.has(address));
		const results = await Promise.allSettled(missing.map((address) => bindAddress(address, BIND_RETRY_BASE_MS * 4)));
		const failed = missing.filter((_, index) => results[index]?.status === "rejected");
		if (failed.length) logger.warn("daemon", "Listen addresses could not be bound after a mode change", { failed });
		recordDaemonListen(plan, [...listenerAddresses.values()]);
		return { bound: [...listenerAddresses.values()], failed };
	};
	const retainedMigrationBackupPath = pendingMigrationBackupPath(MEMORY_DB);
	let retainedMigrationCorrupt = false;
	let retainedMigrationStatus: string | null = null;
	let retainedMigrationReadFailed = false;
	if (retainedMigrationBackupPath !== null) {
		try {
			retainedMigrationStatus = await readRetainedMigrationVerifyStatus(
				owner,
				migrationVerifyCheckpointKey(retainedMigrationBackupPath),
				retainedMigrationBackupPath,
			);
			retainedMigrationCorrupt = retainedMigrationStatus === MIGRATION_VERIFY_FAILED_STATUS;
		} catch (error) {
			retainedMigrationReadFailed = true;
			logger.warn(
				"startup-recovery",
				"Could not read retained migration verification checkpoint before initialization; deferring mutating startup",
				{ error: error instanceof Error ? error.message : String(error) },
			);
		}
	}

	const initResult =
		retainedMigrationCorrupt || retainedMigrationReadFailed ? null : await owner.initialize(AGENTS_DIR);
	const initExtensionPath = initResult?.extensionPath ?? getVectorRuntimeStatus().extensionPath ?? "builtin:sqlite-vec";
	const deferredMigrationVerification = initResult?.deferredMigrationVerification === true;
	if (retainedMigrationCorrupt) {
		armMigrationIntegrityWriteBlock();
		publishDatabaseIntegrityStatus("corrupt", ["global integrity verification previously failed"], owner);
		initDbAccessorReadOnly(MEMORY_DB, initExtensionPath ?? "", { agentsDir: AGENTS_DIR });
		logger.error(
			"startup-recovery",
			"Retained migration verification confirmed database corruption; startup writes disabled before initialization",
		);
	} else if (retainedMigrationReadFailed) {
		deferMigrationWriters();
		publishDatabaseIntegrityStatus("degraded", ["degraded:integrity-unverified"], owner);
		initDbAccessorReadOnly(MEMORY_DB, initExtensionPath ?? "", { agentsDir: AGENTS_DIR });
		logger.warn(
			"startup-recovery",
			"Retained migration verification could not be read; serving reads with writes blocked until verification recovers",
		);
	} else if (deferredMigrationVerification) {
		deferMigrationWriters();
		publishDatabaseIntegrityStatus(
			"degraded",
			["upgrade deferred pending prior-generation verification; restart completes it"],
			owner,
		);
		initDbAccessorReadOnly(MEMORY_DB, initExtensionPath ?? "", { agentsDir: AGENTS_DIR });
		logger.warn(
			"startup-recovery",
			"Prior-generation migration verification is still running; serving reads with writes blocked until restart",
		);
	} else {
		initDbAccessorLite(
			MEMORY_DB,
			initExtensionPath ?? "",
			() => owner.health(),
			() => owner.retireWrites(),
		);
		releaseMigrationIntegrityWriteBlock();
		if (retainedMigrationStatus === MIGRATION_VERIFY_PARKED_STATUS || retainedMigrationReadFailed) {
			const parked = retainedMigrationStatus === MIGRATION_VERIFY_PARKED_STATUS;
			publishDatabaseIntegrityStatus(
				"degraded",
				parked
					? ["degraded:integrity-unverified", MIGRATION_VERIFY_OPERATOR_GUIDANCE]
					: ["degraded:integrity-unverified"],
				owner,
				parked ? MIGRATION_VERIFY_OPERATOR_GUIDANCE : null,
			);
		}
	}
	const pendingVecBackfillFromInitialization = initResult?.pendingVecBackfill === true;

	setSessionClaimStore(createSessionClaimStore(getDbAccessor()));
	if (!migrationIntegrityWritesBlocked) {
		startSessionCleanup();
		setSessionEvictionHandler(
			createTtlEvictionHandler({
				accessor: getDbAccessor(),
				maxCheckpointsPerSession: loadMemoryConfig(AGENTS_DIR).pipelineV2.continuity.maxCheckpointsPerSession,
			}),
		);
		const restoredSessions = await restorePersistedSessionsAsync();
		await restoreTranscriptBypasses();
		if (restoredSessions.active > 0 || restoredSessions.expired > 0 || restoredSessions.ended > 0) {
			logger.info("session-tracker", "Restored durable session lifecycle state", restoredSessions);
		}
	} else {
		logger.warn("startup-recovery", "Skipping session restoration and cleanup because database writes are fail-closed");
	}
	logFdSnapshot("post-db-init");
	startEventLoopMonitor();
	startFdPollMonitor();

	dbOwnerMaintenanceHandle = initializeDbOwnerMaintenance();
	setOrganizationRequiresTeam(await organizationRequiresTeamMode());
	if (blockOrganizationWithoutTeamMode(authConfig.mode))
		logger.warn("auth", "Claimed organization started without auth.mode: team; serving health and conversion only", {
			mode: authConfig.mode,
		});
	if (authConfig.mode === "team" && !migrationIntegrityWritesBlocked)
		await startOrganizationRuntime(`http://127.0.0.1:${PORT}`, AGENTS_DIR);
	if (!migrationIntegrityWritesBlocked) {
		vectorProjectionMaintenanceHandle ??= startVectorProjectionMaintenance(owner);
		runStartupRecovery(getDbAccessor(), { owner: dbOwnerClient });
		void startClassificationRecovery(dbOwnerClient).then(() =>
			resumeConversionAfterBoot(AGENTS_DIR, { workspace: AGENTS_DIR, port: PORT }).catch((error: unknown) =>
				logger.warn(
					"auth",
					"Conversion settlement after boot did not finish",
					error instanceof Error ? error : { error: String(error) },
				),
			),
		);
	}

	const { extensionPath } = getVectorRuntimeStatus();
	const bundled = join(__dirname, "synthesis-render-worker.js");
	const workerPath = existsSync(bundled)
		? bundled
		: (resolveEmbeddedWorkerPath("synthesis-render-worker") ??
			join(__dirname, "workers/synthesis/synthesis-render-worker.ts"));
	let synthWorker: Worker | null = null;
	if (!migrationIntegrityWritesBlocked) {
		try {
			synthWorker = new Worker(workerPath);
		} catch (err) {
			logger.warn(
				"daemon",
				"synthesis worker creation failed — using sync rendering",
				err instanceof Error ? err : undefined,
			);
		}
	} else {
		logger.warn("startup-recovery", "Skipping synthesis worker initialization because database writes are fail-closed");
	}
	let synthWorkerReady = false;
	if (synthWorker) {
		const w = synthWorker;
		w.postMessage({ type: "init", dbPath: MEMORY_DB, vecExtensionPath: extensionPath ?? "" });
		await new Promise<void>((res, rej) => {
			const timer = setTimeout(() => {
				rej(new Error("synthesis worker init timeout"));
			}, 10_000);
			const onErr = (err: unknown): void => {
				clearTimeout(timer);
				rej(err instanceof Error ? err : new Error(String(err)));
			};
			const onExit = (code: number): void => {
				clearTimeout(timer);
				rej(new Error(`worker exited during init (code=${code})`));
			};
			w.on("error", onErr);
			w.on("exit", onExit);
			w.once("message", (msg: unknown) => {
				clearTimeout(timer);
				w.removeListener("error", onErr);
				w.removeListener("exit", onExit);
				if (isReadyResponse(msg)) {
					synthWorkerReady = true;
					res();
				} else {
					rej(new Error("unexpected init response"));
				}
			});
		}).catch((err) => {
			logger.warn("daemon", "synthesis worker failed", err instanceof Error ? err : undefined);
			w.terminate().catch((e) => {
				logger.debug("daemon", "synthesis worker terminate failed", {
					error: e instanceof Error ? e.message : String(e),
				});
			});
		});
	}
	if (synthWorker && synthWorkerReady) {
		setSynthesisRenderWorker(synthWorker);
		synthWorker.on("error", (err) => {
			logger.error("daemon", "synthesis worker error", err);
			setSynthesisRenderWorker(null);
		});
		synthWorker.on("exit", (code) => {
			logger.warn("daemon", `synthesis worker exited with code ${code}`);
			setSynthesisRenderWorker(null);
		});
	}

	if (!migrationIntegrityWritesBlocked) await syncAgentRoster(AGENTS_DIR);
	else logger.warn("startup-recovery", "Skipping agent roster sync because database writes are fail-closed");

	invalidateTraversalCache();

	writeFileSync(PID_FILE, process.pid.toString());
	logger.info("daemon", "Process ID", { pid: process.pid });

	if (ensureWorkspaceGitignore()) {
		scheduleAutoCommit(join(AGENTS_DIR, ".gitignore"));
	}

	startFileWatcher();
	logger.info("watcher", "File watcher started");
	logFdSnapshot("post-watcher");

	await ensureArchitectureDoc();

	const memoryCfg = startupMemoryConfig;
	const telemetryCollector = startTelemetry(memoryCfg);
	if (!memoryCfg.pipelineV2.telemetryEnabled && !migrationIntegrityWritesBlocked)
		await discardUnsentTelemetry(daemonDbOwner());
	if (telemetryCollector) {
		if (previousExit !== null) {
			telemetryCollector.record("daemon.previous_exit", previousExitTelemetryProperties(previousExit));
		}
		telemetryCollector.record("daemon.started", {
			version: CURRENT_VERSION,
			platform: process.platform,
			uptimeMs: 0,
		});
		void observeStartupRecoveryCompletion((recovery) => {
			if (recovery.recoveryPhase !== "complete") return;
			for (let index = 0; index < Math.min(recovery.orphanedPassesSwept, 100); index++) {
				recordDreamingPassTelemetry({
					mode: "startup-recovery",
					outcome: "failed",
					outcomeCode: "error",
					effects: {
						artifactsConsidered: 0,
						memoriesCreated: 0,
						memoriesUpdated: 0,
						memoriesSuperseded: 0,
						memoriesRetired: 0,
						claimsChanged: 0,
						relationshipsChanged: 0,
						provenanceLinksChanged: 0,
						toolCalls: 0,
						durationMs: recovery.durationMs,
					},
					usage: null,
				});
			}
		});
		for (const source of loadSourcesConfig(AGENTS_DIR).sources) {
			if (source.enabled) {
				void trackSourceLifecycleWrite(recordSourceConnected(source, resolveDaemonAgentId()));
			}
		}
	}

	if (!migrationIntegrityWritesBlocked && !shuttingDown) {
		const captureWorker = await startTranscriptCaptureWorker(getDbAccessor(), AGENTS_DIR, workspaceRoots);
		if (shuttingDown) await captureWorker.stop();
		else transcriptCaptureWorkerHandle = captureWorker;
	}
	const deferredRuntimeGate = createDeferredRuntimeGate();
	const deferredRuntimeScheduler = createDeferredRuntimeScheduler({
		gate: deferredRuntimeGate,
		schedule: (callback, delayMs) => setTimeout(callback, delayMs),
		onPipelineError: (error): void => {
			logger.error("daemon", "Deferred pipeline runtime startup failed", undefined, {
				error: error instanceof Error ? error.message : String(error),
			});
		},
		onMaintenanceError: (error): void => {
			logger.warn("daemon", "Deferred FTS startup maintenance failed", {
				error: error instanceof Error ? error.message : String(error),
				cause: "fts_index_incomplete",
			});
		},
		onIntegrityFailure: (error): void => {
			logger.error("startup-recovery", "Deferred integrity maintenance rejected", undefined, {
				error: error instanceof Error ? error.message : String(error),
			});
			publishDatabaseIntegrityStatus("degraded", ["degraded:integrity-callback-rejected"], dbOwnerClient ?? undefined);
		},
		completeIntegrityOnCallback: false,
	});

	const VEC_BACKFILL_SLICE_MS = 20;
	let daemonPendingVecBackfill = pendingVecBackfillFromInitialization;
	let vecBackfillScheduled = false;
	const probePendingVecBackfill = async (): Promise<boolean> => {
		if (migrationIntegrityWritesBlocked) return false;
		const activeEmbedding = await resolveActiveEmbeddingConfigThroughOwner(
			daemonDbOwner(),
			memoryCfg.embedding,
			"maintenance.vec-backfill-config",
		);
		return await ownerHasPendingVecBackfill(owner, activeEmbedding.dimensions);
	};
	const probePendingVecBackfillWithRetry = async (): Promise<boolean> => {
		for (let attempt = 0; attempt < 2; attempt++) {
			if (migrationIntegrityWritesBlocked) return false;
			try {
				return await probePendingVecBackfill();
			} catch (error) {
				logger.warn("startup-recovery", "Vector backfill probe failed", {
					attempt: attempt + 1,
					error: error instanceof Error ? error.message : String(error),
				});
				if (attempt === 0) await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
			}
		}
		logger.error("startup-recovery", "Vector backfill probe gave up after one retry");
		return false;
	};
	const schedulePendingVecBackfill = (): void => {
		if (migrationIntegrityWritesBlocked || vecBackfillScheduled) return;
		void probePendingVecBackfillWithRetry()
			.then((pending) => {
				daemonPendingVecBackfill = pending;
				if (!pending || migrationIntegrityWritesBlocked) return;
				vecBackfillScheduled = true;
				deferredRuntimeScheduler.scheduleMaintenance(async (): Promise<void> => {
					let budgetExpired = false;
					try {
						const activeEmbedding = await resolveActiveEmbeddingConfigThroughOwner(
							daemonDbOwner(),
							memoryCfg.embedding,
							"maintenance.vec-backfill-config",
						);
						if (migrationIntegrityWritesBlocked) return;
						const deadlineAt = Date.now() + VEC_EMBEDDING_POST_READY_BUDGET_MS;
						let cursor = "";
						for (;;) {
							if (migrationIntegrityWritesBlocked) return;
							if (Date.now() >= deadlineAt) {
								budgetExpired = true;
								return;
							}
							const remainingMs = Math.max(1, Math.floor(deadlineAt - Date.now()));
							if (remainingMs <= 5_000) {
								budgetExpired = true;
								return;
							}
							const vectorBackfillOwner = dbOwnerClient;
							if (vectorBackfillOwner === null) return;
							const backfill = vectorBackfillOwner.submit<{
								readonly completed: boolean;
								readonly lastId: string;
								readonly processed: number;
							}>(
								{
									kind: "vector_backfill",
									expectedDimensions: activeEmbedding.dimensions,
									maxBatches: 1,
									batchSize: 500,
									afterId: cursor,
									budgetMs: VEC_BACKFILL_SLICE_MS,
								},
								{
									operation: "maintenance.vec-backfill",
									lane: "maintenance",
									deadlineMs: remainingMs,
									estimatedWorkUnits: 1,
								},
							);
							const slice = await vectorBackfillOwner.awaitResult(backfill, remainingMs);
							await new Promise<void>((resolve) => setImmediate(resolve));
							if (slice.processed > 0) {
								cursor = slice.lastId;
								continue;
							}
							if (cursor === "") return;
							cursor = "";
						}
					} finally {
						vecBackfillScheduled = false;
						if (budgetExpired && !migrationIntegrityWritesBlocked) {
							const timer = setTimeout(() => schedulePendingVecBackfill(), 100);
							timer.unref?.();
						}
					}
				});
			})
			.catch((error: unknown) => {
				logger.error("startup-recovery", "Vector backfill probe unexpectedly rejected", undefined, {
					error: error instanceof Error ? error.message : String(error),
				});
			});
	};
	if (daemonPendingVecBackfill) schedulePendingVecBackfill();
	else
		void probePendingVecBackfillWithRetry()
			.then((pending) => {
				if (pending) schedulePendingVecBackfill();
			})
			.catch((error: unknown) => {
				logger.error("startup-recovery", "Vector backfill probe unexpectedly rejected", undefined, {
					error: error instanceof Error ? error.message : String(error),
				});
			});
	initUpdateSystem(
		CURRENT_VERSION,
		AGENTS_DIR,
		(preferredExecutablePath) => {
			if (resolveDaemonRestartMode() === "service-manager") {
				logger.info("daemon", "Update installed; releasing lock for launchd KeepAlive restart");
				setTimeout(() => {
					requestShutdown("update:launchd-restart", 0, undefined, false);
				}, 500);
				return;
			}

			const daemonScript = process.argv[1] ?? "";
			if (!daemonScript) {
				logger.warn("daemon", "Cannot self-restart: process.argv[1] is empty, falling back to clean exit");
				setTimeout(() => {
					requestShutdown("update:no-self-restart", 0, undefined, false);
				}, 500);
				return;
			}

			logger.info("daemon", "Spawning replacement daemon process", {
				execPath: preferredExecutablePath ?? process.execPath,
				script: daemonScript,
			});

			const replacement = spawn(preferredExecutablePath ?? process.execPath, [daemonScript], {
				detached: true,
				stdio: "ignore",
				env: {
					...process.env,
					SIGNET_PORT: String(PORT),
					SIGNET_HOST: HOST,
					SIGNET_PATH: AGENTS_DIR,
					SIGNET_DAEMON_ENTRYPOINT: "1",
				},
			});
			replacement.unref();

			logger.info("daemon", "Replacement daemon spawned, exiting current process");
			setTimeout(() => {
				requestShutdown("update:replacement-spawned", 0, undefined, false);
			}, 500);
		},
		{
			logger,
			onUpgraded: (from, to) => telemetryRef?.record("version.upgraded", { from, to }),
		},
	);
	const startPostReadyRuntime = async (): Promise<void> => {
		await deferredRuntimeGate.waitForIntegrity();
		if (migrationIntegrityWritesBlocked) {
			logger.warn("startup-recovery", "Skipping post-ready runtime startup because database writes are fail-closed");
			return;
		}
		reportStartupGrace();
		await startPipelineRuntime(memoryCfg, telemetryCollector);
		logFdSnapshot("post-pipeline");

		initCheckpointFlush(getDbAccessor());

		if (!transcriptRecoveryWorkerHandle) {
			transcriptRecoveryWorkerHandle = startTranscriptRecoveryWorker(
				getDbAccessor(),
				AGENTS_DIR,
				resolveDaemonAgentId(),
				{ workspaceRoots },
			);
		}
		if (!transcriptImportWorkerHandle) {
			transcriptImportWorkerHandle = startTranscriptImportWorker({
				store: createOwnerTranscriptImportStore(),
				agentId: resolveDaemonAgentId(),
				nextAgentId: nextTranscriptImportAgent,
				workspaceRoot: AGENTS_DIR,
				onBatch: async (_jobId, sourceId, agentId) => {
					const owner = await getDbOwnerForAccessor(getDbAccessor());
					await owner.submit(
						{ kind: "dreaming_imported_source_attention", agentId, sourceId },
						{
							operation: "sources.import.dreaming-attention",
							lane: "write",
							deadlineMs: 5000,
							estimatedWorkUnits: 200,
						},
					).result;
				},
			});
		}
		if (!manualInboxWorkerHandle) {
			const agentId = resolveDaemonAgentId();
			const layout = resolveWorkspaceLayout(AGENTS_DIR);
			const importLedger = new DbOwnedImportAdmissionLedger(getDbAccessor(), { agentId });
			const enabledMarker = join(layout.imports, ".manual-inbox-enabled");
			const manualInboxAdmission: ManualInboxAdmission = {
				isEnabled: async () => existsSync(enabledMarker),
				enable: async () => {
					mkdirSync(layout.imports, { recursive: true });
					const tmp = `${enabledMarker}.tmp-${process.pid}`;
					writeFileSync(tmp, "enabled\n", { mode: 0o600 });
					renameSync(tmp, enabledMarker);
				},
				claim: async ({ key, fileName, bytes }) => {
					const row = await importLedger.find(key);
					if (row?.status === "imported" || row?.status === "duplicate") return null;
					if (row?.status === "processing" && row.sourceId) return { ...row, status: "imported" };
					const admitted =
						row ??
						(await admitImport({
							root: AGENTS_DIR,
							layout,
							fileName,
							bytes,
							idempotencyKey: key,
							ledger: importLedger,
						}));
					await importLedger.lease(key);
					const retainedBytes = new Uint8Array(await Bun.file(admitted.originalPath).arrayBuffer());
					return { key, fileName, originalPath: admitted.originalPath, bytes: retainedBytes, status: "processing" };
				},
				record: async (row) => {
					await importLedger.transition(row.key, "processing", row.status, row.error, { sourceId: row.sourceId });
				},
				recordPublication: async (row) => {
					await importLedger.recordPublication(row);
				},
				reconcile: async () => {
					await importLedger.recoverExpiredLeases();
				},
			};
			manualInboxWorkerHandle = startManualInboxWorker({
				root: AGENTS_DIR,
				inboxPath: layout.files,
				admission: manualInboxAdmission,
				dispatchDocument: async (row) => {
					if (!row.bytes) throw new Error("managed import original is unavailable");
					const result = await importDocument({
						author: LOCAL_AUTHOR,
						principal: { kind: "local" },
						fileName: row.fileName,
						bytes: row.bytes,
						agentId,
						workspaceRoot: layout.root,
					});
					if (result.status.status === "failed") throw new Error(result.status.error);
					return { status: result.status.status, sourceId: result.status.sourceId };
				},
				dispatchTranscript: async (row) => {
					if (!row.bytes) throw new Error("managed transcript original is unavailable");
					const staged = await stageTranscriptImport({
						author: LOCAL_AUTHOR,
						principal: { kind: "local" },
						agentId,
						fileName: row.fileName,
						bytes: row.bytes,
						workspaceRoot: layout.root,
					});
					return { status: "imported", sourceId: staged.sourceId };
				},
			});
		}

		checkpointPruneTimer = setInterval(() => {
			try {
				const cfg = loadMemoryConfig(AGENTS_DIR).pipelineV2.continuity;
				if (cfg.enabled) {
					void pruneCheckpointsAsync(getDbAccessor(), cfg.retentionDays).catch((err: unknown) => {
						logger.warn("daemon", "Checkpoint pruning failed", {
							error: err instanceof Error ? err.message : String(err),
						});
					});
				}
			} catch (err) {
				logger.warn("daemon", "Checkpoint pruning failed", {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}, 3600_000);
		setCheckpointPruneTimer(checkpointPruneTimer);

		startGitSyncTimer();

		initFeatureFlags(AGENTS_DIR);
		startUpdateTimer();
	};
	deferredRuntimeScheduler.schedulePipeline(startPostReadyRuntime);
	if (!migrationIntegrityWritesBlocked) {
		deferredRuntimeScheduler.scheduleMaintenance(async (): Promise<void> => {
			try {
				await cleanupSourceDeletionTombstones(AGENTS_DIR);
			} catch (error) {
				logger.error(
					"daemon",
					"Deferred source-deletion tombstone cleanup failed; retry remains available",
					undefined,
					{
						error: error instanceof Error ? error.message : String(error),
					},
				);
			}
		});
	}

	await initializeOperatorRestart(AGENTS_DIR, () => requestShutdown("operator_restart", 0));
	const INCREMENTAL_INTEGRITY_TABLES_PER_RUN = 8;
	const INCREMENTAL_INTEGRITY_RUN_BUDGET_MS = 5_000;
	const INCREMENTAL_INTEGRITY_OWNER_DEADLINE_MS = 1_000;

	const onListening = (info: { address: string; port: number }): void => {
		logger.info("daemon", "Server listening", {
			address: info.address,
			port: info.port,
		});
		logger.info("daemon", "Daemon ready");
		void reconcileSupervisedRestart().catch((error: unknown) =>
			logger.error("daemon", "Restart completion could not be recorded", error instanceof Error ? error : undefined),
		);
		const migrationBackupPendingAtReady = pendingMigrationBackupPath(MEMORY_DB) !== null;
		if (
			releaseDeferredRuntimeGateIfSafe(deferredRuntimeGate, {
				migrationBackupPending: migrationBackupPendingAtReady,
				writesBlocked: migrationIntegrityWritesBlocked,
			})
		) {
			logger.info(
				"startup-recovery",
				"Starting post-ready runtime without waiting for background integrity maintenance",
			);
		}
		if (!migrationIntegrityWritesBlocked) {
			deferredRuntimeScheduler.scheduleMaintenance(async (): Promise<void> => {
				const integrityHealthy = await deferredRuntimeGate.waitForVerifiedIntegrity();
				const migrationBackupPending = pendingMigrationBackupPath(MEMORY_DB) !== null;
				if (!integrityHealthy || migrationIntegrityWritesBlocked || migrationBackupPending || shuttingDown) {
					logger.warn("startup-recovery", "Skipping FTS startup recovery because integrity is not verified healthy", {
						integrityHealthy,
						migrationIntegrityWritesBlocked,
						migrationBackupPending,
						shuttingDown,
					});
					return;
				}
				const maintenance = dbOwnerMaintenanceHandle;
				if (maintenance === null) throw new Error("DB owner maintenance is unavailable for FTS startup recovery");
				const result = await completeFtsStartupRecovery({
					backfill: maintenance.backfillFts,
					backfillOptions: { checkpointKey: "fts.memories.startup" },
					scheduleContinuation: (callback, delayMs): void => {
						const timer = setTimeout(callback, delayMs);
						timer.unref?.();
					},
				});
				logger.info("daemon", "FTS startup maintenance finished", { ...result });
				if (
					result.status !== "complete" ||
					migrationIntegrityWritesBlocked ||
					shuttingDown ||
					pendingMigrationBackupPath(MEMORY_DB) !== null
				)
					return;
				const owner = dbOwnerClient;
				if (owner === null) throw new Error("DB owner is unavailable for vacuum conversion");
				if (vacuumConversionHandle === null) {
					vacuumConversionHandle = startVacuumConversionWorker(getDbAccessor(), { owner });
				}
			});
		}
		let retainedCorruptMaintenanceLogged = false;
		const registerManualMigrationVerify = (onStart?: () => void, onSettle?: () => void): void => {
			const owner = dbOwnerClient;
			if (owner === null) return;
			registerParkedMigrationReverify({
				owner,
				pendingBackupPath: () => pendingMigrationBackupPath(MEMORY_DB),
				databaseSizeBytes: async () => (await statAsync(MEMORY_DB)).size,
				pruneBackup: (backupPath) => pruneMigrationBackupsAfterIntegrity(MEMORY_DB, undefined, backupPath),
				publishStatus: (state, messages, guidance) =>
					publishDatabaseIntegrityStatus(state, messages, owner, guidance ?? null),
				armWriteBlock: armMigrationIntegrityWriteBlock,
				resetGlobalLatch: resetGlobalIntegrityLatch,
				log: (message, details) => logger.info("startup-recovery", message, details),
				onStart,
				onSettle,
			});
		};
		deferredRuntimeScheduler.scheduleIntegrity(async (): Promise<void> => {
			if (retainedMigrationCorrupt) {
				registerManualMigrationVerify();
				if (!retainedCorruptMaintenanceLogged) {
					retainedCorruptMaintenanceLogged = true;
					logger.warn(
						"startup-recovery",
						"Skipping all mutating post-ready maintenance because database corruption is retained",
					);
				}
				deferredRuntimeGate.completeVerifiedIntegrity(false);
				deferredRuntimeGate.completeIntegrity();
				return;
			}
			logFdSnapshot("server-ready");
			writeDaemonLifecycle(AGENTS_DIR, buildLifecycleRecord("running"));
			const owner = dbOwnerClient;
			const migrationBackupPath = pendingMigrationBackupPath(MEMORY_DB);
			let currentDatabaseSizeBytes = 0;
			try {
				currentDatabaseSizeBytes = (await statAsync(MEMORY_DB)).size;
			} catch (error) {
				logger.warn("startup-recovery", "Could not stat current database for integrity budget", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			const migrationBackupPending = migrationBackupPath !== null;
			if (owner === null) throw new Error("DB owner is unavailable for incremental integrity maintenance");
			let integritySliceTimer: ReturnType<typeof setTimeout> | null = null;
			let integritySlicePending = false;
			let integrityRetryDelayMs = 0;
			let migrationIntegrityGateActive = false;
			let integrityGateCompleted = false;
			let migrationWritersAllowed = Promise.resolve(true);
			let runIntegritySlice: () => Promise<void>;
			const scheduleIntegritySlice = (delayMs: number): void => {
				if (retainedMigrationCorrupt) {
					if (!retainedCorruptMaintenanceLogged) {
						retainedCorruptMaintenanceLogged = true;
						logger.warn(
							"startup-recovery",
							"Skipping incremental integrity maintenance because database corruption is retained",
						);
					}
					return;
				}
				if (shuttingDown) return;
				integritySlicePending = true;
				if (globalVerifyInFlight || integritySliceTimer !== null) return;
				integritySliceTimer = setTimeout(() => {
					integritySliceTimer = null;
					if (shuttingDown || globalVerifyInFlight) return;
					integritySlicePending = false;
					void runIntegritySlice().catch((error) => {
						logger.error("startup-recovery", "Incremental database integrity continuation rejected", error);
						integrityRetryDelayMs = nextIncrementalIntegrityRetryDelay("unavailable", integrityRetryDelayMs);
						if (!migrationIntegrityGateActive && !integrityGateCompleted) {
							integrityGateCompleted = true;
							deferredRuntimeGate.completeIntegrity();
						}
						scheduleIntegritySlice(integrityRetryDelayMs);
					});
				}, delayMs);
				integritySliceTimer.unref?.();
			};
			let scheduledVerifyRuntimeGateReleased = false;
			registerManualMigrationVerify(
				() => {
					globalVerifyInFlight = true;
				},
				() => {
					globalVerifyInFlight = false;
					if (integritySlicePending) scheduleIntegritySlice(0);
				},
			);
			const publishMigrationVerifyStatus = (
				state: "healthy" | "corrupt" | "degraded",
				messages?: readonly string[],
				repairGuidance?: string,
			): void => {
				publishDatabaseIntegrityStatus(state, messages, owner, repairGuidance ?? null);
				if (state === "degraded" && !scheduledVerifyRuntimeGateReleased) {
					scheduledVerifyRuntimeGateReleased = true;
					deferredRuntimeGate.completeIntegrity();
				}
			};
			if (migrationBackupPending && migrationBackupPath !== null) {
				migrationIntegrityGateActive = true;
				let migrationCheckpoint: Awaited<ReturnType<typeof readMigrationVerifyCheckpoint>> = {
					attemptCount: 0,
					status: "running",
				};
				try {
					migrationCheckpoint = await readMigrationVerifyCheckpoint(
						owner,
						migrationVerifyCheckpointKey(migrationBackupPath),
						5_000,
					);
				} catch (error) {
					deferMigrationWriters();
					migrationWritersAllowed = Promise.resolve(false);
					logger.error(
						"startup-recovery",
						"Migration verification checkpoint read failed; retrying verification with writes blocked",
						error instanceof Error ? error : undefined,
					);
					publishMigrationVerifyStatus("degraded", ["degraded:integrity-unverified"]);
				}
				const retainedTerminalCheckpoint =
					migrationCheckpoint.status === MIGRATION_VERIFY_FAILED_STATUS ||
					migrationCheckpoint.status === MIGRATION_VERIFY_PARKED_STATUS;
				let resolveMigrationWriters: ((allowed: boolean) => void) | undefined;
				if (retainedTerminalCheckpoint) {
					migrationWritersAllowed = new Promise<boolean>((resolve) => {
						resolveMigrationWriters = resolve;
					});
				}
				let runMigrationVerifyGate: () => Promise<Awaited<ReturnType<typeof runMigrationIntegrityVerifyGate>>>;
				const releaseVerifyLatch = (): void => {
					if (!globalVerifyInFlight) return;
					globalVerifyInFlight = false;
					if (integritySlicePending) scheduleIntegritySlice(0);
				};
				const migrationVerifyGateOptions: Parameters<typeof runMigrationIntegrityVerifyGate>[0] = {
					owner,
					backupPath: migrationBackupPath,
					databaseSizeBytes: currentDatabaseSizeBytes,
					pruneBackup: () => pruneMigrationBackupsAfterIntegrity(MEMORY_DB, undefined, migrationBackupPath),
					publishStatus: publishMigrationVerifyStatus,
					armWriteBlock: armMigrationIntegrityWriteBlock,
					resetGlobalLatch: resetGlobalIntegrityLatch,
					onProgress: (progress): void => {
						logger.info("startup-recovery", "Migration integrity verify attempt", { ...progress });
					},
					continuation: () => runMigrationVerifyGate(),
					log: (message, details): void => {
						logger.info("startup-recovery", message, details);
					},
					onContinuationRejection: (callback, error): void => setupRetry.handleRejection(callback, error),
				};
				runMigrationVerifyGate = async (): Promise<Awaited<ReturnType<typeof runMigrationIntegrityVerifyGate>>> => {
					globalVerifyInFlight = true;
					let resolveWorker: () => void = () => {};
					let workerSettledResolved = false;
					const settleWorker = (): void => {
						if (workerSettledResolved) return;
						workerSettledResolved = true;
						resolveWorker();
					};
					const workerSettled = new Promise<void>((resolve) => {
						resolveWorker = resolve;
					});
					try {
						const result = await runMigrationIntegrityVerifyGate({
							...migrationVerifyGateOptions,
							scheduleNextAttempt: (callback, delayMs): void => {
								void workerSettled.then(() => {
									const timer = setTimeout(callback, delayMs);
									timer.unref?.();
								});
							},
							onWorkerSettled: settleWorker,
							onAdmissionFailure: () => {
								settleWorker();
								releaseVerifyLatch();
							},
						});
						if (result.phase === "pass") {
							if (deferredMigrationVerification || migrationWritesDeferred) {
								logger.info(
									"startup-recovery",
									"Migration verification passed; scheduling graceful restart before admitting migration",
								);
								setTimeout(() => {
									requestShutdown("migration-verify-complete-restart", 0, undefined, false);
								}, 0);
							}
						} else if (result.phase === "parked" || result.phase === "failed" || result.phase === "terminal") {
							logger.warn("startup-recovery", "Migration verification retained the rollback backup; VACUUM deferred", {
								phase: result.phase,
							});
						}
						if (resolveMigrationWriters !== undefined) {
							const allowed =
								result.phase !== "failed" &&
								!(result.phase === "terminal" && migrationCheckpoint.status === MIGRATION_VERIFY_FAILED_STATUS);
							resolveMigrationWriters(allowed);
							resolveMigrationWriters = undefined;
						}
						if (result.phase === "incomplete" && result.admitted) void workerSettled.then(releaseVerifyLatch);
						else releaseVerifyLatch();
						return result;
					} catch (error) {
						releaseVerifyLatch();
						throw error;
					}
				};
				let setupRetry: ReturnType<typeof createMigrationVerifySetupRetry>;
				setupRetry = createMigrationVerifySetupRetry({
					run: runMigrationVerifyGate,
					publishStatus: publishMigrationVerifyStatus,
					logWarn: (message, details): void => logger.warn("startup-recovery", message, details),
					logError: (message, error, details): void => logger.error("startup-recovery", message, error, details),
				});
				setupRetry.run();
			}

			runIntegritySlice = async (): Promise<void> => {
				if (retainedMigrationCorrupt) {
					if (!retainedCorruptMaintenanceLogged) {
						retainedCorruptMaintenanceLogged = true;
						logger.warn(
							"startup-recovery",
							"Skipping incremental integrity maintenance because database corruption is retained",
						);
					}
					deferredRuntimeGate.completeVerifiedIntegrity(false);
					integritySlicePending = false;
					return;
				}
				if (globalVerifyInFlight) {
					integritySlicePending = true;
					return;
				}
				const result = await runIncrementalDatabaseIntegrityCheck({
					owner,
					checkpointKey: "database.quick-check",
					tablesPerRun: INCREMENTAL_INTEGRITY_TABLES_PER_RUN,
					runBudgetMs: INCREMENTAL_INTEGRITY_RUN_BUDGET_MS,
					ownerDeadlineMs: INCREMENTAL_INTEGRITY_OWNER_DEADLINE_MS,
					onProgress: (progress): void => {
						logger.info("startup-recovery", "Incremental database integrity progress", { ...progress });
					},
				});
				logger.info("startup-recovery", "Incremental database integrity slice complete", { ...result });
				if (result.phase === "unavailable" || result.failedObjects > 0) {
					logger.error("startup-recovery", "Incremental database integrity found a problem", undefined, {
						phase: result.phase,
						errors: result.errors,
						lastObject: result.lastObject,
					});
				}
				if (result.phase === "running" || result.phase === "timed_out" || result.phase === "unavailable") {
					integrityRetryDelayMs = nextIncrementalIntegrityRetryDelay(result.phase, integrityRetryDelayMs);
					if (result.phase !== "running") {
						const ownerHealth = owner.health();
						logger.warn("startup-recovery", "Backing off incremental integrity after an unsuccessful owner slice", {
							phase: result.phase,
							retryDelayMs: integrityRetryDelayMs,
							ownerState: ownerHealth.state,
							activeJobId: ownerHealth.activeJobId,
							activeWorkloadClass: ownerHealth.activeWorkloadClass,
							maintenanceQueuedJobs: ownerHealth.lanes?.maintenance.queuedJobs ?? ownerHealth.maintenanceQueuedJobs,
							foregroundQueuedJobs: ownerHealth.foregroundQueuedJobs,
						});
					}
					scheduleIntegritySlice(integrityRetryDelayMs);
				}
				if (result.phase !== "running" && result.phase !== "timed_out" && result.phase !== "unavailable") {
					deferredRuntimeGate.completeVerifiedIntegrity(result.phase === "complete" && result.failedObjects === 0);
				}
				if (!migrationIntegrityGateActive && !integrityGateCompleted) {
					integrityGateCompleted = true;
					deferredRuntimeGate.completeIntegrity();
				}
			};
			scheduleIntegritySlice(0);
			if (owner.health().state === "failed") {
				logger.error("startup-recovery", "DB owner failed during incremental integrity maintenance", undefined, {
					ownerState: owner.health().state,
				});
			}

			const healthStampPath = join(DAEMON_DIR, "last-healthy-start");
			try {
				let previousVersion: string | null = null;
				if (existsSync(healthStampPath)) {
					const prev = JSON.parse(readFileSync(healthStampPath, "utf-8"));
					previousVersion = typeof prev.version === "string" ? prev.version : null;
				}
				writeFileSync(
					healthStampPath,
					JSON.stringify({
						version: CURRENT_VERSION,
						startedAt: new Date().toISOString(),
						pid: process.pid,
					}),
				);
				if (previousVersion && previousVersion !== CURRENT_VERSION && CURRENT_VERSION !== "0.0.0") {
					logger.info("daemon", `Upgraded from ${previousVersion} to ${CURRENT_VERSION}`, {
						previousVersion,
						currentVersion: CURRENT_VERSION,
					});
					logger.info(
						"daemon",
						"What's new: knowledge graph, session continuity, constellation entity overlay, predictive scorer (opt-in)",
					);
				}
			} catch {}

			const writersAllowed = await migrationWritersAllowed;
			if (!writersAllowed) {
				logger.error(
					"startup-recovery",
					"Skipping startup DB writers because migration verification confirmed corruption",
					undefined,
					{
						checkpointStatus: MIGRATION_VERIFY_FAILED_STATUS,
					},
				);
				return;
			}
			importExistingMemoryFiles().catch((e) => {
				const errDetails = e instanceof Error ? { message: e.message, stack: e.stack } : { error: String(e) };
				logger.error("daemon", "Failed to import existing memory files", undefined, errDetails);
			});
			startMemoryImportPoller();
			startStaleSessionSweeper();
			startAcpDeliveryReconciliation();

			startupSourceSyncTimer = setTimeout(() => {
				startupSourceSyncTimer = null;
				if (!nativeMemoryBridge) {
					const configuredSources = loadSourcesConfig(AGENTS_DIR).sources;
					const startupSourceJobs = new Map<string, string>();
					const startupSources = new Map<string, (typeof configuredSources)[number]>();
					const startupLifecycleWrites: Promise<void>[] = [];
					const startupAgentId = resolveDaemonAgentId();
					for (const source of configuredSources) {
						if (!source.enabled || source.kind !== "obsidian") continue;
						startupSources.set(source.id, source);
						startupLifecycleWrites.push(trackSourceLifecycleWrite(recordSourceConnected(source, startupAgentId)));
						const job = beginSourceIndexJob(source.id, "source-startup");
						startupSourceJobs.set(source.id, job.id);
						markSourceIndexInFlight(source.id);
						markSourceIndexJobRunning(source.id, job.id);
					}
					nativeMemoryBridge = startNativeMemoryBridge(configuredNativeMemorySources(AGENTS_DIR), {
						agentsDir: AGENTS_DIR,
						includeConfiguredSources: true,
						pollIntervalMs: 10_000,
						sourceCleanupEnabled: true,
						shouldCleanupSource: (source) => source.harness !== "obsidian",
						sourceGraphEnabled: true,
						workerOwnedIndexing: true,
						...resolveEmbeddingBridgeOptions(memoryCfg.embedding, fetchEmbedding),
						onFileIndexed: (event) => {
							const sourceId = event.source.sourceId;
							if (!sourceId) return;
							const jobId = startupSourceJobs.get(sourceId);
							if (!jobId) return;
							updateSourceIndexJobProgress(sourceId, jobId, {
								scanned: event.scanned,
								total: event.total,
								indexed: event.changed,
								currentPath: event.filePath,
								statusMessage: event.status,
							});
						},
					});
					const startupRun = Promise.resolve()
						.then(() => nativeMemoryBridge?.syncExisting())
						.then(() => {
							const syncResult = nativeMemoryBridge?.getLastSyncResult?.();
							for (const [sourceId, jobId] of startupSourceJobs) {
								const paused = syncResult?.pausedSources.find((result) => result.sourceId === sourceId);
								if (syncResult?.status === "paused" && paused) {
									pauseSourceIndexJob(sourceId, jobId, {
										pauseReason: paused.pauseReason ?? "provider_unavailable",
										resumeFrontier: paused.resumeFrontier,
										scanned: paused.scanned,
										indexed: paused.indexed,
									});
								} else {
									completeSourceIndexJobFromProgress(sourceId, jobId);
								}
								const source = loadSourcesConfig(AGENTS_DIR).sources.find((entry) => entry.id === sourceId);
								const job = getSourceIndexJob(sourceId);
								if (source) {
									startupLifecycleWrites.push(
										trackSourceLifecycleWrite(
											recordSourceIndexOperation({
												source,
												agentId: startupAgentId,
												discovered: job?.scanned ?? 0,
												accepted: job?.indexed ?? 0,
												durationMs:
													job?.startedAt && job.finishedAt
														? Math.max(0, Date.parse(job.finishedAt) - Date.parse(job.startedAt))
														: 0,
												outcome: syncResult?.status === "paused" && paused ? "partial" : "success",
												failureClass:
													syncResult?.status === "paused" && paused
														? sourceFailureClass(new Error("network provider unavailable"))
														: undefined,
												updateFreshness: syncResult?.status === "paused" && paused ? false : undefined,
												searchable: syncResult?.status === "paused" && paused ? (job?.indexed ?? 0) > 0 : undefined,
											}),
										),
									);
								}
							}
						})
						.catch((e) => {
							for (const [sourceId, jobId] of startupSourceJobs) {
								const source = loadSourcesConfig(AGENTS_DIR).sources.find((entry) => entry.id === sourceId);
								const job = getSourceIndexJob(sourceId);
								if (source) {
									startupLifecycleWrites.push(
										trackSourceLifecycleWrite(
											recordSourceIndexOperation({
												source,
												agentId: startupAgentId,
												discovered: job?.scanned ?? 0,
												accepted: job?.indexed ?? 0,
												failed: 1,
												durationMs: job?.startedAt ? Math.max(0, Date.now() - Date.parse(job.startedAt)) : 0,
												outcome: (job?.indexed ?? 0) > 0 ? "partial" : "failed",
												failureClass: sourceFailureClass(e),
												searchable: (job?.indexed ?? 0) > 0,
											}),
										),
									);
								}
								failSourceIndexJob(sourceId, jobId, e);
							}
							const errDetails = e instanceof Error ? { message: e.message, stack: e.stack } : { error: String(e) };
							logger.error("daemon", "Failed to sync native memory sources", undefined, errDetails);
						})
						.finally(async () => {
							await Promise.allSettled(startupLifecycleWrites);
							for (const [sourceId, jobId] of startupSourceJobs) {
								try {
									const source = startupSources.get(sourceId);
									if (source) {
										await finalizeCancelledSourceIndexJob({
											source,
											jobId,
											agentsDir: AGENTS_DIR,
											agentId: startupAgentId,
										});
									}
								} catch (error) {
									logger.warn("system", `Startup source-index finalization failed for source ${sourceId}`, {
										error: error instanceof Error ? error.message : String(error),
									});
								} finally {
									clearSourceIndexInFlight(sourceId);
								}
							}
						});
					for (const [sourceId, jobId] of startupSourceJobs) {
						trackSourceIndexRun({ sourceId, jobId, kind: "startup", run: startupRun });
					}
					void startupRun;
				}
			}, 30_000);
			startupSourceSyncTimer.unref?.();

			const startupCfg = loadMemoryConfig(AGENTS_DIR);
			const shouldPreloadNative =
				startupCfg.embedding.provider !== "native" || startupCfg.embedding.preloadNative === true;
			if (startupCfg.embedding.provider !== "none" && shouldPreloadNative) {
				checkEmbeddingProvider(startupCfg.embedding)
					.then((embeddingStatus) => {
						if (!embeddingStatus.available) {
							logger.warn(
								"daemon",
								`Embedding provider '${startupCfg.embedding.provider}' is unavailable: ${embeddingStatus.error ?? "unknown error"}`,
							);
							logger.warn(
								"daemon",
								"Vector search and memory embeddings will not work until this is resolved. Run 'signet sync' or reconfigure with 'signet setup'.",
							);
						} else if (embeddingStatus.error) {
							logger.warn("daemon", `Embedding provider using fallback: ${embeddingStatus.error}`);
						} else {
							logger.info(
								"daemon",
								`Embedding provider '${startupCfg.embedding.provider}' is ready (model: ${startupCfg.embedding.model})`,
							);
						}
					})
					.catch((e) => {
						logger.warn(
							"daemon",
							`Embedding provider health check failed: ${e instanceof Error ? e.message : String(e)}`,
						);
					});
			}
		});
	};

	const remoteFeatures = await loadRemoteHostFeatures(AGENTS_DIR, authConfig.mode === "team");
	if (remoteFeatures.startsWith("invalid("))
		logger.warn("daemon", "Remote host features unavailable", { remoteFeatures });
	try {
		localEndpoint = await bindLocalEndpoint(workspaceSocketPath(AGENTS_DIR), app.fetch);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		unavailableLocalEndpoint(reason);
		logger.warn("daemon", "Local endpoint unavailable", { reason });
	}

	bootstrapComplete = true;
	const deferredAuthority = registerOrganizationModeApplier(async () => {
		const next = readAuthState(AGENTS_DIR);
		const unchanged = { bound: [...listenerAddresses.values()], failed: [] };
		if (!next) return { mode: authConfig.mode, listeners: unchanged };
		if (next.mode === authConfig.mode) {
			commitAuthState(next);
			blockOrganizationWithoutTeamMode(authConfig.mode);
			return { mode: authConfig.mode, listeners: unchanged };
		}
		if (next.mode === "local") {
			try {
				await teardownRemoteExposure(
					null,
					{ workspace: AGENTS_DIR, port: PORT },
					{ consultTailscale: "when-enabled", trustedProxies: "all" },
				);
			} catch (error) {
				refuseAuthMode(next.mode);
				throw error;
			}
		}
		const plan = planDaemonListen(CONFIGURED_NETWORK_MODE, BIND_OVERRIDE, next.mode);
		await closeListenersOutside(plan);
		commitAuthState(next);
		const listeners = await bindListeners(plan);
		blockOrganizationWithoutTeamMode(authConfig.mode);
		if (authConfig.mode === "team") await startOrganizationRuntime(`http://127.0.0.1:${PORT}`, AGENTS_DIR);
		else await stopOrganizationRuntime();
		await loadRemoteHostFeatures(AGENTS_DIR, authConfig.mode === "team");
		return { mode: authConfig.mode, listeners };
	});
	if (deferredAuthority) applyAuthorityFromDisk();
	const [primary, ...secondary] = bindings;
	if (!primary) throw new Error("Daemon has no listen address");
	for (const binding of secondary) logger.info("daemon", "Server listening", binding);
	onListening(primary);
}

function isMainEntrypoint(): boolean {
	if (process.env.SIGNET_DAEMON_ENTRYPOINT === "1") return true;
	if (!process.argv[1]) return false;
	try {
		return realpathSync(process.argv[1]) === realpathSync(__filename);
	} catch {
		return false;
	}
}

if (isMainEntrypoint()) {
	main().catch((err) => {
		logger.error("daemon", "Fatal error", err);
		requestShutdown("error:startup", 1, err);
	});
}
