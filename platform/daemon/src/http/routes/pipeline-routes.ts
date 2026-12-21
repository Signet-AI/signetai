import { listenNetworkMode, listenPlan } from "../server/listen-plan";
import { operatorRestartCapabilities } from "../../runtime/operator/restart";
import { registerPublicReadResponse } from "../../recall/scope/public-response";
import { logger } from "../../runtime/logging/logger";
import type { ReadScope } from "../../recall/scope/read-scope";
import { resolveKnowledgeReadScope } from "./read-scope";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configuredAgent } from "../../config/workspace-settings";
import { changePipelinePause } from "../../workers/pipeline-control";
import { hintConfigRetry } from "../../auth/identity-middleware";
import { IdentityError } from "../../auth/organization-store";
import type { Context, Hono } from "hono";
import { isAgentRegistered, resolveAgentId, resolveDaemonAgentId } from "../../agents/identity/agent-id.js";
import { requirePermission, requirePermissionWithRateLimit } from "../../auth";
import { isolationPrincipal, type Principal } from "../../auth/principal";
import { principalAccess, reconcileAgentSources, resolveReadAgent } from "../../auth/agent-access";
import { hybridProxyDetected } from "../../auth/middleware";
import { auditRuntimeStatus } from "../../auth/organization-runtime";
import type { ReadDb } from "../../db/owner/accessor";
import { getDbAccessor } from "../../db/owner/accessor.js";
import { DbOwnerCancelledError, isDbOwnerUnavailable } from "../../db/owner/client";
import {
	getDbOwnerMaintenanceState,
	ownerQueryAll,
	ownerQueryOne,
	withRegisteredDbOwnerMaintenance,
} from "../../db/maintenance/maintenance.js";
import { getVacuumConversionStatusAsync } from "../../db/maintenance/vacuum.js";
import { getQueueDiagnosticsSnapshot, type QueueCounts } from "../../telemetry/diagnostics/queue.js";
import { readEmbeddingUsageSummary } from "../../embeddings/usage/usage";
import type { BackgroundWorkloadDiagnostics } from "../../inference/router/router.js";
import { getInferenceRouterOrNull } from "../../inference/router/router.js";
import { getLlmProvider } from "../../inference/router/llm.js";
import { getMcpWorkloadDiagnostics } from "../mcp/route.js";
import { graphWriteCaps, loadMemoryConfig } from "../../config/memory-config.js";
import { readableCompartments, resolveReadScope } from "../../recall/scope/read-scope";
import {
	getActiveDreamingPasses,
	getDreamingEvidenceExclusions,
	getDreamingPass,
	getDreamingPasses,
	getDreamingPassPolicy,
	getDreamingQualityReport,
	getDreamingReviewedEvidence,
	getDreamingState,
	getDreamingToolCalls,
	getDreamingWorker,
	getDreamingWorkloadDiagnostics,
	getPipelineWorkerStatus,
	requestDreamingEvidenceRequeue,
} from "../../workers";
import { getDreamingAttentionScoped } from "../../dreaming/passes/attention";
import { getFeedbackTelemetry } from "../../ontology/proposals/aspect-feedback.js";
import { probeDreamingEpisodicBacklog } from "../../dreaming/passes/dreaming";
import { getDreamingCapability, getDreamingCapabilityManifest } from "../../dreaming/operations/capabilities.js";
import { getDreamingEvidenceCoverage } from "../../dreaming/evidence/coverage";
import {
	DREAMING_LIVE_HEARTBEAT_MS,
	type DreamingLiveEvent,
	dreamingLiveEvents,
} from "../../dreaming/passes/live-events";
import { applyDreamingOperations, DREAMING_MAX_OPERATIONS_PER_REQUEST } from "../../dreaming/operations/operations.js";
import { callDreamingPassTool } from "../../dreaming/tools/pass-tools";
import { DEFAULT_DREAMING_POLICIES } from "../../dreaming/passes/policies";
import { getDreamingEpisodicTokenBacklogCachedOrNull } from "../../dreaming/passes/token-cache";
import { AlreadyRunningError, type DreamingSchedulerStatus } from "../../dreaming/passes/worker.js";
import { getTraversalStatus } from "../../recall/graph/traversal.js";
import {
	getAvailableModels,
	getModelsByProvider,
	getRegistryStatus,
	refreshRegistry,
} from "../../inference/router/model-registry.js";
import { getLlmConcurrencyStatus } from "../../inference/router/provider.js";
import { jsonBody } from "../server/request-body";
import { getCachedResourceSnapshot } from "../../telemetry/pressure/resource-monitor.js";
import { activeSessionCount, getBypassedSessionKeys, getSessionTrackerStats } from "../../sessions/tracker.js";
import { getSseDiagnosticsSnapshot, openBoundedSse } from "../server/sse-stream.js";
import { getWorkspaceStatusSummary } from "../../telemetry/diagnostics/status-summary.js";
import { telemetryDisabledByEnv } from "../../telemetry/usage/telemetry.js";
import { hookUploadPrincipalId } from "../../transcripts/capture/hook-uploads";
import type { CaptureAuthor } from "../../transcripts/capture/owner";
import { getTranscriptCaptureHealth, getTranscriptCaptureStatus } from "../../transcripts/capture/worker.js";
import { getTranscriptHealthReport } from "../../transcripts/store/health.js";
import { readWorkspaceLayoutStatus } from "../../workspace/layout-upgrade";
import { isRetryableWritePressure, WRITE_PRESSURE_RETRY_AFTER_SECONDS } from "../../db/maintenance/write-pressure";
import {
	AGENTS_DIR,
	analyticsCollector,
	authAdminLimiter,
	authConfig,
	BIND_HOST,
	buildOpenClawHealth,
	CURRENT_VERSION,
	DAEMON_RUNTIME,
	getCachedDiagnosticsReport,
	getCachedDiagnosticsReportIfFresh,
	getExtractionWorkloadState,
	getUpdateState,
	HOST,
	invalidateDiagnosticsCache,
	LOG_DIR,
	MEMORY_DB,
	type OpenClawHeartbeatData,
	openClawHeartbeat,
	PORT,
	pipelineTransition,
	providerRuntimeResolution,
	readEnvTrimmed,
	readPipelineMode,
	setOpenClawHeartbeat,
	WORKSPACE_LAYOUT,
} from "./state.js";
import {
	cachedEmbeddingStatus,
	resolveMutationActor,
	resolveScopedAgentId,
	STATUS_CACHE_TTL,
	statusCacheTime,
} from "./utils.js";

interface PipelineQueueBlock {
	readonly memory: QueueCounts;
	readonly summary: QueueCounts;
	readonly oldestDeadSummaryJob: ReturnType<typeof getQueueDiagnosticsSnapshot>["oldestDeadSummaryJob"];
}

const EMPTY_QUEUE_COUNTS_SHAPE: QueueCounts = {
	pending: 0,
	leased: 0,
	completed: 0,
	failed: 0,
	dead: 0,
	oldestAgeSec: 0,
	oldestDeadAgeSec: 0,
	lastError: null,
	completeness: "exact",
};

const UNKNOWN_QUEUE_COUNTS_SHAPE: QueueCounts = {
	...EMPTY_QUEUE_COUNTS_SHAPE,
	completeness: "unknown",
};

export function pipelineQueueBlock(options: { readonly allowSynchronousRead?: boolean } = {}): PipelineQueueBlock {
	if (options.allowSynchronousRead === false) {
		return {
			memory: { ...UNKNOWN_QUEUE_COUNTS_SHAPE },
			summary: { ...UNKNOWN_QUEUE_COUNTS_SHAPE },
			oldestDeadSummaryJob: null,
		};
	}
	try {
		const accessor = getDbAccessor();
		// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
		return accessor.withReadDb((db: ReadDb) => {
			const snapshot = getQueueDiagnosticsSnapshot(db);
			return {
				memory: snapshot.memory,
				summary: snapshot.summary,
				oldestDeadSummaryJob: snapshot.oldestDeadSummaryJob,
			};
		}, "db:pipeline.queue-diagnostics.snapshot.read");
	} catch {
		return {
			memory: { ...UNKNOWN_QUEUE_COUNTS_SHAPE },
			summary: { ...UNKNOWN_QUEUE_COUNTS_SHAPE },
			oldestDeadSummaryJob: null,
		};
	}
}

async function workloadDiagnosticsSnapshot(agentId: string): Promise<{
	readonly inference: BackgroundWorkloadDiagnostics;
	readonly mcp: ReturnType<typeof getMcpWorkloadDiagnostics>;
	readonly pi: {
		readonly active: number;
		readonly oldestAgeMs: number | null;
	};
	readonly providerSemaphore: ReturnType<typeof getLlmConcurrencyStatus>;
	readonly dreaming: Awaited<ReturnType<typeof getDreamingWorkloadDiagnostics>>;
}> {
	const inference: BackgroundWorkloadDiagnostics = getInferenceRouterOrNull()?.getBackgroundWorkloadDiagnostics(
		agentId,
	) ?? {
		active: 0,
		agentSessions: 0,
		oldestAgeMs: null,
		oldestAgentSessionAgeMs: null,
		byOperation: {},
	};
	return {
		inference,
		mcp: getMcpWorkloadDiagnostics(agentId),
		pi: { active: inference.agentSessions, oldestAgeMs: inference.oldestAgentSessionAgeMs },
		providerSemaphore: getLlmConcurrencyStatus(),
		dreaming: await getDreamingWorkloadDiagnostics(getDbAccessor(), agentId),
	};
}

async function workloadDiagnostics(c: Context): Promise<Response> {
	const requestedAgentId = c.req.query("agentId") ?? c.req.query("agent_id") ?? c.req.header("x-signet-agent-id");
	const scopedAgent = resolveScopedAgentId(c, requestedAgentId, resolveDaemonAgentId());
	if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
	const agentId = resolveAgentId({ agentId: scopedAgent.agentId });
	return c.json({ agentId, ...(await workloadDiagnosticsSnapshot(agentId)) });
}

const pipelineAdminGuard = (c: Context, next: () => Promise<void>) =>
	requirePermissionWithRateLimit("admin", "admin", authAdminLimiter, authConfig)(c, next);

function asRecord(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return value as Record<string, unknown>;
}

function readString(record: Readonly<Record<string, unknown>>, key: string): string | undefined {
	const value = record[key];
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function readNumber(record: Readonly<Record<string, unknown>>, key: string): number | undefined {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function _readBoolean(record: Readonly<Record<string, unknown>>, key: string): boolean | undefined {
	const value = record[key];
	if (typeof value === "boolean") return value;
	if (value === "true") return true;
	if (value === "false") return false;
	return undefined;
}

function readArray(record: Readonly<Record<string, unknown>>, key: string): readonly unknown[] | undefined {
	const value = record[key];
	return Array.isArray(value) ? value : undefined;
}

function requestedDreamAgentId(c: Context, body: Readonly<Record<string, unknown>> = {}): string | undefined {
	return (
		readString(body, "agentId") ??
		readString(body, "agent_id") ??
		c.req.query("agentId") ??
		c.req.query("agent_id") ??
		c.req.header("x-signet-agent-id")
	);
}

export function resolveDreamRequestAgentId(c: Context, body: Readonly<Record<string, unknown>> = {}): string {
	return resolveAgentId({ agentId: requestedDreamAgentId(c, body) ?? resolveDaemonAgentId() });
}

function resolveScopedDreamAgent(
	c: Context,
	body: Readonly<Record<string, unknown>> = {},
): { readonly agentId: string; readonly error?: string } {
	return resolveScopedAgentId(c, requestedDreamAgentId(c, body), resolveDaemonAgentId());
}

async function resolveScopedDreamRead(
	c: Context,
	body: Readonly<Record<string, unknown>> = {},
): Promise<
	| { readonly agentId: string; readonly readScope: ReadScope; readonly local: boolean }
	| { readonly error: string; readonly status: 400 | 401 | 403 | 404 }
> {
	const principal: Principal | undefined = c.get("principal");
	if (!principal || !["local", "user", "legacy"].includes(principal.kind))
		return { error: "unauthorized", status: 401 };
	const requested = reconcileAgentSources([
		readString(body, "agentId"),
		readString(body, "agent_id"),
		c.req.query("agentId"),
		c.req.query("agent_id"),
		c.req.header("x-signet-agent-id"),
	]);
	if (!requested.ok) return { error: requested.error.reason, status: requested.error.status };
	if (principal.boundAgentId && requested.value && requested.value !== principal.boundAgentId)
		return { error: "agent_binding_conflict", status: 403 };
	if (c.get("organization")) {
		const readScope = await resolveKnowledgeReadScope(c, requested.value);
		const agentId: unknown = c.get("readAuditAgent");
		if (typeof agentId !== "string") throw new Error("Dreaming read agent is unresolved");
		return { agentId, readScope, local: false };
	}
	const access = principalAccess(principal);
	const resolved = access
		? resolveReadAgent(principal, requested.value)
		: resolveScopedDreamAgent(c, { ...body, agentId: requested.value ?? principal.boundAgentId ?? undefined });
	if ("ok" in resolved && !resolved.ok) return { error: resolved.error.reason, status: resolved.error.status };
	if (!("ok" in resolved) && resolved.error) return { error: resolved.error, status: 403 };
	if (principal.kind === "user" && !access) return { error: "org_policy", status: 403 };
	const agentId = "ok" in resolved ? resolved.value : resolved.agentId;
	const legacyProject = c.get("auth")?.claims?.scope.project;
	const projects = legacyProject
		? principal.allowedProjects === null || principal.allowedProjects.includes(legacyProject)
			? [legacyProject]
			: []
		: principal.allowedProjects;
	const reach = { kind: "own" as const, agentId };
	if (principal.kind === "legacy" && !access && !principal.boundAgentId && !c.get("auth")?.claims)
		return { error: "unauthorized", status: 401 };
	if (principal.kind === "legacy")
		return {
			agentId,
			local: false,
			readScope: {
				reach,
				compartments: [],
				projects,
				source: {
					reader: {
						principal: isolationPrincipal(principal),
						requestedReach: reach,
						projects: projects === null ? null : [...projects],
						now: new Date().toISOString(),
					},
				},
			},
		};
	if (principal.kind === "user" && !principal.userId) return { error: "unauthorized", status: 401 };
	const readScope = await resolveReadScope({ reach, projects }, principal);
	return { agentId, readScope, local: localOperator(principal) };
}

function parseDreamingCursor(value: string | undefined): number | null | "invalid" {
	if (value === undefined || value.trim() === "") return null;
	if (!/^\d+$/.test(value.trim())) return "invalid";
	const cursor = Number.parseInt(value, 10);
	return Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : "invalid";
}

function isTerminalDreamingEvent(event: DreamingLiveEvent): boolean {
	return event.type === "pass_completed" || event.type === "pass_failed";
}

const DREAMING_LIVE_STREAM_HIGH_WATER_MARK_BYTES = 1024 * 1024;

export function getDreamingTriggerBlockReason(
	transitioning: boolean,
	pipeline: { readonly enabled: boolean; readonly paused: boolean; readonly mutationsFrozen: boolean },
): { readonly status: 409 | 503; readonly error: string } | null {
	if (transitioning) return { status: 409, error: "Pipeline transition already in progress" };
	if (!pipeline.enabled) return { status: 503, error: "Pipeline is disabled" };
	if (pipeline.paused) return { status: 503, error: "Pipeline is paused" };
	if (pipeline.mutationsFrozen) return { status: 503, error: "Mutations are frozen (kill switch active)" };
	return null;
}

export type DreamingBlockedBy = "disabled" | "paused" | "frozen" | "no_provider";

function localOperator(principal: Principal | undefined): boolean {
	return principal?.kind === "local" && !principal.osIdentity;
}

function visibleDreamingScheduler(
	principal: Principal | undefined,
	scheduler: DreamingSchedulerStatus | null,
): DreamingSchedulerStatus | null {
	if (scheduler === null || scheduler.scanFailures === undefined || localOperator(principal)) return scheduler;
	return { status: scheduler.status, reason: scheduler.reason, checkedAt: scheduler.checkedAt };
}

export function getDreamingBlockedBy(
	pipeline: { readonly enabled: boolean; readonly paused: boolean; readonly mutationsFrozen: boolean },
	scheduler: DreamingSchedulerStatus | null,
): DreamingBlockedBy | null {
	if (!pipeline.enabled) return "disabled";
	if (pipeline.paused) return "paused";
	if (pipeline.mutationsFrozen) return "frozen";
	if (scheduler?.reason === "inference_unavailable") return "no_provider";
	return null;
}

async function togglePipelinePause(c: Context, paused: boolean): Promise<Response> {
	const p = c.get("principal");
	if (!p) return c.json({ error: "authentication required", reason: "missing_credential" }, 401);
	try {
		return c.json(await changePipelinePause(p, paused));
	} catch (error) {
		if (error instanceof IdentityError) {
			hintConfigRetry(c, error);
			return c.json({ error: error.message, reason: error.reason }, error.status);
		}
		return c.json({ error: "Pipeline transition failed", reason: "pipeline_transition_failed" }, 500);
	}
}

const scopedTotalsUnavailable = { status: "unavailable", reason: "scoped_totals_omitted" } as const;

function captureAuthor(principal: Principal | undefined): CaptureAuthor | undefined {
	if (!principal?.userId) return undefined;
	return { userId: principal.userId, uploadPrincipal: hookUploadPrincipalId(principal) };
}

async function ownCaptureHealth(author: CaptureAuthor): Promise<object | null> {
	try {
		const health = await getTranscriptCaptureHealth(getDbAccessor(), null, undefined, author, { deadlineMs: 100 });
		return { scope: "own", ...health };
	} catch (error) {
		if (isDbOwnerUnavailable(error)) return null;
		throw error;
	}
}

export function registerPipelineRoutes(app: Hono): void {
	registerPublicReadResponse(app, "/api/dream/*");
	app.use("/api/diagnostics", async (c, next) => {
		return requirePermission("diagnostics", authConfig)(c, next);
	});
	app.use("/api/diagnostics/*", async (c, next) => {
		return requirePermission("diagnostics", authConfig)(c, next);
	});
	app.get("/api/diagnostics/transcripts", async (c) => {
		if (c.get("organization")) {
			const scoped = await resolveScopedDreamRead(c);
			if ("error" in scoped) return c.json({ error: scoped.error }, scoped.status);
			return c.json({
				...scopedTotalsUnavailable,
				agentId: scoped.agentId,
				capture: await getTranscriptCaptureHealth(
					getDbAccessor(),
					scoped.agentId,
					scoped.readScope,
					captureAuthor(c.get("principal")),
				),
			});
		}
		const requestedAgentId = c.req.query("agentId") ?? c.req.query("agent_id") ?? c.req.header("x-signet-agent-id");
		const scopedAgent = resolveScopedAgentId(c, requestedAgentId, resolveDaemonAgentId());
		if (scopedAgent.error) {
			return c.json({ error: scopedAgent.error }, 403);
		}
		const agentId = resolveAgentId({ agentId: scopedAgent.agentId });
		return c.json(await getTranscriptHealthReport(getDbAccessor(), AGENTS_DIR, agentId));
	});

	app.get("/api/diagnostics/workloads", (c) =>
		c.get("organization") ? c.json(scopedTotalsUnavailable) : workloadDiagnostics(c),
	);

	app.get("/api/status", async (c) => {
		if (c.get("organization")) {
			const author = captureAuthor(c.get("principal"));
			const capture = author ? await ownCaptureHealth(author) : null;
			return c.json({
				...operatorRestartCapabilities(),
				status: "running",
				version: CURRENT_VERSION,
				port: PORT,
				runtime: DAEMON_RUNTIME,
				auth: { hybridProxyDetected },
				audit: { dropped: auditRuntimeStatus().dropped },
				content: scopedTotalsUnavailable,
				...(capture ? { transcripts: { capture } } : {}),
			});
		}
		const config = loadMemoryConfig(AGENTS_DIR);
		const extractionWorkload = getExtractionWorkloadState({
			enabled: false,
			paused: config.pipelineV2.paused,
		});
		const configuredLogFile = readEnvTrimmed("SIGNET_LOG_FILE");
		const configuredLogDir = readEnvTrimmed("SIGNET_LOG_DIR") ?? LOG_DIR;
		const datedLogFile = join(configuredLogDir, `signet-${new Date().toISOString().slice(0, 10)}.log`);

		let health: { score: number; status: string } | undefined;
		try {
			const report = getCachedDiagnosticsReportIfFresh();
			if (report !== null) health = report.composite;
		} catch {}

		const us = getUpdateState();
		const dreamingWorker = getDreamingWorker();
		let embeddingMigration = null;
		try {
			embeddingMigration =
				(await withRegisteredDbOwnerMaintenance((maintenance) =>
					maintenance.embeddingMigrationProgress(config.embedding.base_url),
				)) ?? null;
		} catch {}

		const agentCreatedAt = configuredAgent(AGENTS_DIR).created ?? null;

		let transcriptCapture:
			| {
					pending: number;
					failed: number;
					dead: number;
					quarantined: number;
					stuckSessions: number;
					waiting: number;
					dropped: number;
					processing: number;
			  }
			| undefined;
		try {
			const capture = await getTranscriptCaptureStatus(getDbAccessor(), resolveDaemonAgentId());
			transcriptCapture = {
				pending: capture.pending,
				failed: capture.failed,
				dead: capture.dead,
				...(await getTranscriptCaptureHealth(getDbAccessor(), resolveDaemonAgentId(), undefined, undefined, {
					deadlineMs: 100,
				})),
				processing: capture.processing,
			};
		} catch {}

		return c.json({
			status: "running",
			auth: { hybridProxyDetected },
			audit: auditRuntimeStatus(),
			runtime: DAEMON_RUNTIME,
			version: CURRENT_VERSION,
			pid: process.pid,
			uptime: process.uptime(),
			startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
			port: PORT,
			host: HOST,
			bindHost: BIND_HOST,
			networkMode: listenNetworkMode(),
			binding: listenPlan(),
			agentId: resolveDaemonAgentId(),
			agentsDir: AGENTS_DIR,
			memoryDb: existsSync(MEMORY_DB),
			workspaceLayout: readWorkspaceLayoutStatus(AGENTS_DIR, WORKSPACE_LAYOUT.version),
			resources: getCachedResourceSnapshot(),
			pipelineV2: config.pipelineV2,
			telemetryDisabledByEnv: telemetryDisabledByEnv(),
			pipeline: {
				queue: pipelineQueueBlock({ allowSynchronousRead: false }),
				dreaming: visibleDreamingScheduler(c.get("principal"), dreamingWorker?.scheduler ?? null),
			},
			dreaming: {
				enabled: config.dreaming.enabled,
				workerRunning: dreamingWorker?.running ?? false,
				blockedBy: getDreamingBlockedBy(config.pipelineV2, dreamingWorker?.scheduler ?? null),
			},
			providerResolution: { ...providerRuntimeResolution, extraction: extractionWorkload },
			logging: {
				logDir: configuredLogFile ? dirname(configuredLogFile) : configuredLogDir,
				logFile: configuredLogFile ?? datedLogFile,
			},
			activeSessions: activeSessionCount(),
			bypassedSessions: getBypassedSessionKeys().size,
			sessions: { lifecycle: getSessionTrackerStats() },
			...(transcriptCapture ? { transcripts: { capture: transcriptCapture } } : {}),
			agentCreatedAt,
			...(health ? { health } : {}),
			update: {
				currentVersion: us.currentVersion,
				latestVersion: us.lastCheck?.latestVersion ?? null,
				updateAvailable: us.lastCheck?.updateAvailable ?? false,
				pendingRestart: us.pendingRestartVersion,
				autoInstall: us.config.autoInstall,
				checkInterval: us.config.checkInterval,
				lastCheckAt: us.lastCheckTime?.toISOString() ?? null,
				lastError: us.lastAutoUpdateError,
				timerActive: us.timerActive,
			},
			embedding: {
				provider: config.embedding.provider,
				model: config.embedding.model,
				...(cachedEmbeddingStatus && Date.now() - statusCacheTime < STATUS_CACHE_TTL
					? { available: cachedEmbeddingStatus.available }
					: {}),
				usage: await readEmbeddingUsageSummary(getDbAccessor()),
				migration: embeddingMigration,
			},
		});
	});

	let greetingCache: { greeting: string; cachedAt: string; expires: number } | null = null;

	app.get("/api/home/greeting", async (c) => {
		const now = Date.now();
		if (greetingCache && now < greetingCache.expires) {
			return c.json({ greeting: greetingCache.greeting, cachedAt: greetingCache.cachedAt });
		}

		const soulPath = join(AGENTS_DIR, "SOUL.md");
		let soulContent = "";
		try {
			soulContent = readFileSync(soulPath, "utf-8").slice(0, 500);
		} catch {}

		const hour = new Date().getHours();
		const timeOfDay = hour < 12 ? "morning" : hour < 17 ? "afternoon" : "evening";

		try {
			const provider = getLlmProvider();
			if (provider) {
				const prompt = `Given this agent personality description:\n\n${soulContent}\n\nGenerate a brief ${timeOfDay} greeting in this character's voice. Max 15 words. No emojis. No quotes around the greeting.`;
				const text = await provider.generate(prompt, { timeoutMs: 10000, maxTokens: 50 });
				const greeting = text.trim().replace(/^["']|["']$/g, "");
				greetingCache = { greeting, cachedAt: new Date().toISOString(), expires: now + 3600000 };
				return c.json({ greeting: greetingCache.greeting, cachedAt: greetingCache.cachedAt });
			}
		} catch {}

		const fallback = `good ${timeOfDay}`;
		greetingCache = { greeting: fallback, cachedAt: new Date().toISOString(), expires: now + 3600000 };
		return c.json({ greeting: greetingCache.greeting, cachedAt: greetingCache.cachedAt });
	});

	app.get("/api/diagnostics", async (c) => {
		if (c.get("organization")) return c.json(scopedTotalsUnavailable);
		const report = getCachedDiagnosticsReport();
		const requestedAgentId = c.req.query("agentId") ?? c.req.query("agent_id") ?? c.req.header("x-signet-agent-id");
		const scopedAgent = resolveScopedAgentId(c, requestedAgentId, resolveDaemonAgentId());
		if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
		const agentId = resolveAgentId({ agentId: scopedAgent.agentId });
		return c.json({
			...report,
			sse: getSseDiagnosticsSnapshot(),
			workloads: { agentId, ...(await workloadDiagnosticsSnapshot(agentId)) },
		});
	});

	app.get("/api/diagnostics/:domain", async (c, next) => {
		const domain = c.req.param("domain");
		if (domain === "queue" || domain === "openclaw" || domain === "workloads") return next();
		if (c.get("organization")) return c.json(scopedTotalsUnavailable);
		const report = getCachedDiagnosticsReport();

		const domainData = report[domain as keyof typeof report];
		if (!domainData || typeof domainData === "string") {
			return c.json({ error: `Unknown domain: ${domain}` }, 400);
		}
		return c.json(domainData);
	});

	app.post("/api/diagnostics/openclaw/heartbeat", async (c) => {
		let body: unknown;
		try {
			body = await jsonBody(c)();
		} catch {
			return c.json({ error: "Invalid JSON" }, 400);
		}
		if (!body || typeof body !== "object") {
			return c.json({ error: "Body must be an object" }, 400);
		}
		const b = body as Record<string, unknown>;
		if (typeof b.pluginVersion !== "string") {
			return c.json({ error: "pluginVersion (string) is required" }, 400);
		}
		const prev = openClawHeartbeat?.data;
		const newData: OpenClawHeartbeatData = {
			pluginVersion: b.pluginVersion.slice(0, 128),
			hooksRegistered: Array.isArray(b.hooksRegistered)
				? (b.hooksRegistered as unknown[])
						.filter((x): x is string => typeof x === "string")
						.map((s) => s.slice(0, 128))
						.slice(0, 50)
				: [],
			lastHookCall: typeof b.lastHookCall === "string" ? b.lastHookCall.slice(0, 512) : null,
			lastError: typeof b.lastError === "string" ? b.lastError.slice(0, 512) : null,
			latencyMs: typeof b.latencyMs === "number" && Number.isFinite(b.latencyMs) ? b.latencyMs : 0,
			lastFailedDelta: Math.max(
				0,
				typeof b.hooksFailed === "number" ? b.hooksFailed : typeof b.errorCount === "number" ? b.errorCount : 0,
			),
			totalSucceeded:
				(prev?.totalSucceeded ?? 0) + Math.max(0, typeof b.hooksSucceeded === "number" ? b.hooksSucceeded : 0),
			totalFailed:
				(prev?.totalFailed ?? 0) +
				Math.max(
					0,
					typeof b.hooksFailed === "number" ? b.hooksFailed : typeof b.errorCount === "number" ? b.errorCount : 0,
				),
		};
		setOpenClawHeartbeat({
			timestamp: new Date().toISOString(),
			data: newData,
		});
		invalidateDiagnosticsCache();
		return c.json({ ok: true });
	});

	app.get("/api/diagnostics/openclaw", (c) => {
		if (c.get("organization")) return c.json(scopedTotalsUnavailable);
		return c.json(buildOpenClawHealth());
	});

	app.get("/api/pipeline/status", async (c) => {
		if (c.get("organization")) return c.json(scopedTotalsUnavailable);
		const cfg = loadMemoryConfig(AGENTS_DIR);
		const accessor = getDbAccessor();
		const toCountMap = (rows: readonly { status: string; count: number }[]): Record<string, number> => {
			const out: Record<string, number> = {
				pending: 0,
				leased: 0,
				completed: 0,
				failed: 0,
				dead: 0,
			};
			for (const r of rows) out[r.status] = r.count;
			return out;
		};
		const ownerRows = await withRegisteredDbOwnerMaintenance((maintenance) =>
			ownerQueryAll<{ status: string; count: number }>(
				maintenance.owner,
				"db:pipeline.memory-job-counts.read",
				"SELECT status, COUNT(*) as count FROM memory_jobs GROUP BY status",
			),
		);
		const ownerState = getDbOwnerMaintenanceState();
		if (ownerRows === undefined && ownerState !== "closing") {
			return c.json({ error: "DB owner maintenance is unavailable" }, 503);
		}
		const memoryRows = ownerRows ?? [];
		const dbData = {
			queues: {
				memory: toCountMap(memoryRows),
				summary: toCountMap([]),
			},
		};
		const diagnostics = getCachedDiagnosticsReport();

		const pipelineV2 = cfg.pipelineV2;
		const workers = getPipelineWorkerStatus();
		const mode = readPipelineMode(pipelineV2);

		return c.json({
			workers,
			databaseMaintenance: {
				vacuumConversion: await getVacuumConversionStatusAsync(accessor),
			},
			providerResolution: {
				...providerRuntimeResolution,
				extraction: getExtractionWorkloadState({
					enabled: false,
					paused: pipelineV2.paused,
				}),
			},
			queues: dbData.queues,
			diagnostics,
			latency: analyticsCollector.getLatency(),
			errorSummary: analyticsCollector.getErrorSummary(),
			mode,
			feedback: getFeedbackTelemetry(),
			traversal: {
				enabled: pipelineV2.graph.enabled && (pipelineV2.traversal?.enabled ?? true),
				lastRun: getTraversalStatus(),
			},
		});
	});

	app.use("/api/pipeline/pause", pipelineAdminGuard);
	app.use("/api/pipeline/resume", pipelineAdminGuard);

	app.post("/api/pipeline/pause", (c) => {
		return togglePipelinePause(c, true);
	});

	app.post("/api/pipeline/resume", (c) => {
		return togglePipelinePause(c, false);
	});

	app.get("/api/pipeline/models", (c) => {
		const provider = c.req.query("provider");
		const includeDeprecated = c.req.query("deprecated") === "true";
		return c.json({
			models: getAvailableModels(provider ?? undefined, includeDeprecated),
			registry: getRegistryStatus(),
		});
	});

	app.get("/api/pipeline/models/by-provider", (c) => {
		return c.json(getModelsByProvider());
	});

	let lastRefreshRequestAt = 0;
	const REFRESH_COOLDOWN_MS = 60_000;

	app.post("/api/pipeline/models/refresh", async (c) => {
		const now = Date.now();
		if (now - lastRefreshRequestAt < REFRESH_COOLDOWN_MS) {
			return c.json(
				{
					models: getModelsByProvider(),
					registry: getRegistryStatus(),
					throttled: true,
				},
				429,
			);
		}
		lastRefreshRequestAt = now;
		await refreshRegistry();
		return c.json({
			models: getModelsByProvider(),
			registry: getRegistryStatus(),
		});
	});
	app.use("/api/dream/operations", async (c, next) => {
		return requirePermission("modify", authConfig)(c, next);
	});
	app.use("/api/dream/tools/*", async (c, next) => requirePermission("modify", authConfig)(c, next));
	app.use("/api/dream/tools", async (c, next) => requirePermission("modify", authConfig)(c, next));
	app.use("/api/dream/*", async (c, next) => {
		if (
			c.req.path === "/api/dream/operations" ||
			c.req.path === "/api/dream/tools" ||
			c.req.path.startsWith("/api/dream/tools/")
		)
			return next();
		return requirePermission("admin", authConfig)(c, next);
	});

	app.get("/api/dream/evidence/coverage", async (c) => {
		const scopedAgent = await resolveScopedDreamRead(c);
		if ("error" in scopedAgent) return c.json({ error: scopedAgent.error }, scopedAgent.status);
		let registered: boolean;
		try {
			registered = await isAgentRegistered(scopedAgent.agentId);
		} catch (error) {
			if (isDbOwnerUnavailable(error)) {
				c.header("Retry-After", String(WRITE_PRESSURE_RETRY_AFTER_SECONDS));
				return c.json({ error: error.message, code: String(error.code), retryable: true }, 503);
			}
			throw error;
		}
		if (!registered) {
			return c.json({ error: `Agent not found: ${scopedAgent.agentId}` }, 404);
		}
		if (!scopedAgent.local)
			return c.json({ agentId: scopedAgent.agentId, status: "unavailable", reason: "scoped_totals_omitted" });
		const coverage = await getDreamingEvidenceCoverage(getDbAccessor(), scopedAgent.agentId);
		return c.json(coverage);
	});
	app.get("/api/dream/status", async (c) => {
		const cfg = loadMemoryConfig(AGENTS_DIR);
		const accessor = getDbAccessor();
		const scopedAgent = await resolveScopedDreamRead(c);
		if ("error" in scopedAgent) return c.json({ error: scopedAgent.error }, scopedAgent.status);
		const agentId = scopedAgent.agentId;

		const state = await getDreamingState(accessor, agentId, null, scopedAgent.readScope);
		const probe =
			scopedAgent.local && c.req.query("measure") === "1"
				? await probeDreamingEpisodicBacklog(accessor, agentId, cfg.dreaming.tokenThreshold)
				: null;
		const episodicTokensPending =
			probe === null
				? scopedAgent.local
					? getDreamingEpisodicTokenBacklogCachedOrNull(agentId)
					: null
				: probe.kind === "exact"
					? probe.tokens
					: null;
		const passes = await getDreamingPasses(accessor, agentId, 10, scopedAgent.readScope);
		const exclusions = await getDreamingEvidenceExclusions(accessor, agentId, scopedAgent.readScope);
		const reviewedEvidence = await getDreamingReviewedEvidence(scopedAgent.readScope);
		const attention = await getDreamingAttentionScoped(accessor, agentId, {
			limit: 20,
			readScope: scopedAgent.readScope,
		});
		const worker = getDreamingWorker();
		const activePasses = (
			await getActiveDreamingPasses(accessor, agentId, { readScope: scopedAgent.readScope, signal: c.req.raw.signal })
		).map((pass) => ({
			passId: pass.id,
			mode: pass.mode,
			...(pass.author ? { author: pass.author } : {}),
			...(pass.team !== undefined ? { team: pass.team } : {}),
			...(pass.classifications ? { classifications: pass.classifications } : {}),
		}));

		return c.json({
			worker: {
				running: worker !== null,
				active: activePasses.length > 0,
				activeAgentId: activePasses.length > 0 ? agentId : null,
				activePasses,
			},
			scheduler: scopedAgent.local ? (worker?.scheduler ?? null) : null,
			state,
			episodicTokensPending,
			config: {
				tokenThreshold: cfg.dreaming.tokenThreshold,
				maxPassTokens: cfg.dreaming.maxPassTokens,
				backfillOnFirstRun: cfg.dreaming.backfillOnFirstRun,
				maxInputTokens: cfg.dreaming.maxInputTokens,
				maxOutputTokens: cfg.dreaming.maxOutputTokens,
				maxConcurrentPasses: cfg.dreaming.maxConcurrentPasses,
				codemode: cfg.dreaming.codemode,
				timeout: cfg.dreaming.timeout,
				surprisal: cfg.dreaming.surprisal,
				policies: cfg.dreaming.policies,
				defaultPolicies: DEFAULT_DREAMING_POLICIES,
				policyProblems: cfg.dreamingPolicyProblems,
			},
			passes,
			attention,
			exclusions,
			reviewedEvidence,
		});
	});
	app.get("/api/dream/passes/active", async (c) => {
		const scopedAgent = await resolveScopedDreamRead(c);
		if ("error" in scopedAgent) return c.json({ error: scopedAgent.error }, scopedAgent.status);
		const requestSignal = c.req.raw.signal;
		try {
			return c.json({
				agentId: scopedAgent.agentId,
				items: await getActiveDreamingPasses(getDbAccessor(), scopedAgent.agentId, {
					signal: requestSignal,
					readScope: scopedAgent.readScope,
				}),
			});
		} catch (error) {
			if (requestSignal.aborted && error instanceof DbOwnerCancelledError) return new Response(null, { status: 499 });
			throw error;
		}
	});
	app.get("/api/dream/passes/:passId/events", async (c) => {
		const scopedAgent = await resolveScopedDreamRead(c);
		if ("error" in scopedAgent) return c.json({ error: scopedAgent.error }, scopedAgent.status);
		const passId = c.req.param("passId").trim();
		if (!passId) return c.json({ error: "Missing Dreaming pass id" }, 400);
		const requestSignal = c.req.raw.signal;
		let pass: Awaited<ReturnType<typeof getDreamingPass>>;
		try {
			pass = await getDreamingPass(getDbAccessor(), scopedAgent.agentId, passId, {
				signal: requestSignal,
				readScope: scopedAgent.readScope,
			});
		} catch (error) {
			if (requestSignal.aborted && error instanceof DbOwnerCancelledError) return new Response(null, { status: 499 });
			throw error;
		}
		if (!pass) return c.json({ error: "Dreaming pass not found" }, 404);

		const cursorValue = c.req.query("after") ?? c.req.header("last-event-id");
		const afterCursor = parseDreamingCursor(cursorValue);
		if (afterCursor === "invalid") return c.json({ error: "after/Last-Event-ID must be a non-negative integer" }, 400);

		dreamingLiveEvents.ensurePass({
			passId: pass.id,
			agentId: pass.agentId,
			mode: pass.mode,
			startedAt: pass.startedAt,
			status: pass.status,
			completedAt: pass.completedAt,
			summary: pass.summary,
			error: pass.error,
		});

		let lastCursor = afterCursor ?? 0;
		const sse = openBoundedSse({
			requestSignal,
			highWaterMarkBytes: DREAMING_LIVE_STREAM_HIGH_WATER_MARK_BYTES,
			maxFrameBytes: 512 * 1024,
			heartbeat: { intervalMs: DREAMING_LIVE_HEARTBEAT_MS, comment: "heartbeat" },
			overflowEvent: {
				payload: (reason) => ({ type: "overflow", passId, reason, after: lastCursor, reconnect: true }),
			},
			headers: { "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" },
			onStart(producer) {
				let subscription: ReturnType<typeof dreamingLiveEvents.subscribe> | null = null;
				producer.addDisposer(() => subscription?.unsubscribe());
				if (producer.signal.aborted) return;
				const write = (eventName: string, data: unknown, cursor?: number): boolean => {
					const status = producer.write(data, { event: eventName, id: cursor });
					if (status !== "accepted") return false;
					if (cursor !== undefined) lastCursor = cursor;
					return true;
				};
				const finishScoped = (reason: string) => {
					producer.writeFinal({ type: "overflow", reason, after: lastCursor, reconnect: true }, { event: "overflow" });
					producer.close();
				};
				const pending: DreamingLiveEvent[] = [];
				let pendingBytes = 0;
				let draining = false;
				producer.addDisposer(() => {
					pending.length = 0;
					pendingBytes = 0;
				});
				const send = (event: DreamingLiveEvent): void => {
					if (!write(event.type, event, event.cursor)) return;
					if (isTerminalDreamingEvent(event)) producer.close();
				};
				const drain = async (): Promise<void> => {
					draining = true;
					try {
						while (pending.length > 0 && !producer.isClosed) {
							const event = pending.shift();
							if (!event) break;
							pendingBytes -= Buffer.byteLength(JSON.stringify(event));
							const current = await resolveScopedDreamRead(c);
							if ("error" in current) {
								finishScoped("scope_changed");
								return;
							}
							const currentScope = current.readScope;
							const visible = await getDreamingPass(getDbAccessor(), scopedAgent.agentId, passId, {
								readScope: currentScope,
								signal: producer.signal,
							});
							if (!visible) {
								finishScoped("scope_changed");
								return;
							}
							send(event);
						}
					} catch (error) {
						if (!producer.signal.aborted)
							logger.warn("pipeline", "Dreaming event scope read failed", {
								passId,
								error: error instanceof Error ? error.message : String(error),
							});
						if (!producer.signal.aborted) finishScoped("scope_unavailable");
						else producer.close();
					} finally {
						draining = false;
					}
				};
				const writeLiveEvent = (event: DreamingLiveEvent): void => {
					if (scopedAgent.local && scopedAgent.readScope.projects === null) {
						send(event);
						return;
					}
					pendingBytes += Buffer.byteLength(JSON.stringify(event));
					if (pendingBytes > DREAMING_LIVE_STREAM_HIGH_WATER_MARK_BYTES || pending.length >= 256) {
						finishScoped("queue_limit");
						return;
					}
					pending.push(event);
					if (!draining) void drain();
				};
				try {
					subscription = dreamingLiveEvents.subscribe(passId, afterCursor, (event) => {
						writeLiveEvent(event);
					});
				} catch (error) {
					producer.write({ error: error instanceof Error ? error.message : String(error) }, { event: "error" });
					producer.close();
					return;
				}
				if (!subscription) {
					producer.write({ error: "Dreaming pass live stream is unavailable" }, { event: "error" });
					producer.close();
					return;
				}
				if (producer.isClosed) {
					subscription.unsubscribe();
					return;
				}
				write("snapshot", {
					type: "snapshot",
					passId,
					snapshot: {
						...subscription.snapshot,
						tokensConsumed: pass.tokensConsumed,
						tokensInput: pass.tokensInput,
						tokensOutput: pass.tokensOutput,
						tokensCacheRead: pass.tokensCacheRead,
						tokensCacheWrite: pass.tokensCacheWrite,
						tokensCost: pass.tokensCost,
						mutationsApplied: pass.mutationsApplied,
						mutationsSkipped: pass.mutationsSkipped,
						mutationsFailed: pass.mutationsFailed,
					},
				});
				if (subscription.gap && !producer.isClosed) {
					write("gap", { type: "gap", passId, gap: subscription.gap });
				}
				for (const event of subscription.replay) {
					if (producer.isClosed) break;
					writeLiveEvent(event);
				}
				if (producer.isClosed) return;
				if (subscription.snapshot.status !== "running" && !scopedAgent.readScope) producer.close();
				if (subscription.snapshot.status !== "running" && scopedAgent.readScope) {
					const closeWhenDrained = setInterval(() => {
						if (!draining && pending.length === 0) producer.close();
					}, 10);
					producer.addDisposer(() => clearInterval(closeWhenDrained));
				}
			},
		});
		return sse.response;
	});
	app.get("/api/dream/passes/:passId/tools", async (c) => {
		const scopedAgent = await resolveScopedDreamRead(c);
		if ("error" in scopedAgent) return c.json({ error: scopedAgent.error }, scopedAgent.status);
		const passId = c.req.param("passId").trim();
		if (!passId) return c.json({ error: "Missing Dreaming pass id" }, 400);
		return c.json({
			agentId: scopedAgent.agentId,
			passId,
			items: await getDreamingToolCalls(getDbAccessor(), scopedAgent.agentId, passId, scopedAgent.readScope),
		});
	});
	app.get("/api/dream/passes/:passId/policy", async (c) => {
		const scopedAgent = await resolveScopedDreamRead(c);
		if ("error" in scopedAgent) return c.json({ error: scopedAgent.error }, scopedAgent.status);
		const passId = c.req.param("passId").trim();
		if (!passId) return c.json({ error: "Missing Dreaming pass id" }, 400);
		const found = await getDreamingPassPolicy(getDbAccessor(), scopedAgent.agentId, passId, scopedAgent.readScope);
		if (!found) return c.json({ error: "Dreaming pass not found" }, 404);
		return c.json({ agentId: scopedAgent.agentId, passId, policy: found.policy });
	});
	app.get("/api/dream/quality", async (c) => {
		const scopedAgent = await resolveScopedDreamRead(c);
		if ("error" in scopedAgent) return c.json({ error: scopedAgent.error }, scopedAgent.status);
		if (!scopedAgent.local || scopedAgent.readScope.projects !== null)
			return c.json({ agentId: scopedAgent.agentId, unavailable: true });
		return c.json(await getDreamingQualityReport(getDbAccessor(), scopedAgent.agentId, scopedAgent.readScope));
	});

	app.post("/api/dream/exclusions/requeue", async (c) => {
		const raw: unknown = await jsonBody(c)().catch(() => null);
		if (raw === null) return c.json({ error: "Malformed JSON body" }, 400);
		const body = asRecord(raw);
		const sourceKind = readString(body, "sourceKind");
		if (
			sourceKind !== "memory" &&
			sourceKind !== "artifact" &&
			sourceKind !== "transcript" &&
			sourceKind !== "summary"
		) {
			return c.json({ error: "Invalid episodic source kind" }, 400);
		}
		const sourceId = readString(body, "sourceId");
		if (!sourceId) return c.json({ error: "Missing episodic source id" }, 400);
		const scopedAgent = await resolveScopedDreamRead(c, body);
		if ("error" in scopedAgent) return c.json({ error: scopedAgent.error }, scopedAgent.status);
		const agentId = scopedAgent.agentId;
		if (sourceKind === "summary") {
			const accessor = getDbAccessor();
			const ownerPresent = await withRegisteredDbOwnerMaintenance(
				async (maintenance) =>
					(await ownerQueryOne<{ present: number }>(
						maintenance.owner,
						"db:pipeline.dream-evidence-preview.read",
						"SELECT 1 AS present FROM dreaming_evidence_exclusions WHERE agent_id = ? AND source_kind = 'summary' AND source_id = ? AND resolved_at IS NULL",
						[agentId, sourceId],
					)) != null,
			);
			if (ownerPresent === undefined) {
				return c.json(
					{
						error:
							getDbOwnerMaintenanceState() === "closing"
								? "DB owner maintenance is closing"
								: "DB owner maintenance is unavailable",
					},
					503,
				);
			}
			if (ownerPresent) {
				return c.json({ error: "Summary evidence requeue is retired; requeue the completed transcript instead" }, 410);
			}
			const reviewedSummaryRequeued = await requestDreamingEvidenceRequeue(
				accessor,
				agentId,
				sourceKind,
				sourceId,
				scopedAgent.readScope,
				{ reviewed: true, signal: c.req.raw.signal },
			);
			if (!reviewedSummaryRequeued) {
				return c.json({ error: "Summary evidence requeue is retired; requeue the completed transcript instead" }, 410);
			}
			return c.json({ requeued: true, reviewedExcluded: true, agentId, sourceKind, sourceId });
		}
		const requeued = await requestDreamingEvidenceRequeue(
			getDbAccessor(),
			agentId,
			sourceKind,
			sourceId,
			scopedAgent.readScope,
			{ signal: c.req.raw.signal },
		);
		const reviewedRequeued = await requestDreamingEvidenceRequeue(
			getDbAccessor(),
			agentId,
			sourceKind,
			sourceId,
			scopedAgent.readScope,
			{ reviewed: true, signal: c.req.raw.signal },
		);
		if (!requeued && !reviewedRequeued) return c.json({ error: "Dreaming evidence exclusion not found" }, 404);
		return c.json({
			requeued: true,
			...(reviewedRequeued ? { reviewedExcluded: true } : {}),
			agentId,
			sourceKind,
			sourceId,
		});
	});
	app.post("/api/dream/operations", async (c) => {
		const raw: unknown = await jsonBody(c)().catch(() => null);
		if (raw === null) return c.json({ error: "Malformed JSON body" }, 400);
		const body = asRecord(raw);
		const operations = readArray(body, "operations");
		if (!operations || operations.length === 0) return c.json({ error: "operations are required" }, 400);
		if (operations.length > DREAMING_MAX_OPERATIONS_PER_REQUEST) {
			return c.json({ error: `operations cannot exceed ${DREAMING_MAX_OPERATIONS_PER_REQUEST} items` }, 400);
		}
		const scopedAgent = resolveScopedDreamAgent(c, body);
		if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
		const agentId = scopedAgent.agentId;
		const principal: Principal | undefined = c.get("principal");
		if (!principal) return c.json({ error: "unauthorized" }, 401);
		const passId = readString(body, "passId");
		if (body.passId !== undefined && passId === undefined)
			return c.json({ error: "passId must be a non-empty string" }, 400);
		const scopedRead = await resolveScopedDreamRead(c, body);
		if ("error" in scopedRead) return c.json({ error: scopedRead.error }, scopedRead.status);
		if (passId === undefined) {
			if (!principal.permissions.has("admin") || requestedDreamAgentId(c, body) === undefined)
				return c.json({ error: "A running owned Dreaming pass or an explicit admin target is required" }, 403);
		} else {
			const pass = await getDreamingPass(getDbAccessor(), agentId, passId, {
				readScope: { ...scopedRead.readScope, reach: { kind: "own", agentId } },
				signal: c.req.raw.signal,
			});
			if (!pass || pass.agentId !== agentId || pass.status !== "running")
				return c.json({ error: "Dreaming pass not found" }, 404);
		}
		const actor = readString(body, "actor") ?? c.req.header("x-signet-actor") ?? "dreaming-agent";
		const result = await applyDreamingOperations({
			accessor: getDbAccessor(),
			agentId,
			actor,
			passId,
			readScope: scopedRead.readScope,
			writeCaps: graphWriteCaps(loadMemoryConfig(AGENTS_DIR)),
			operations: operations.map((rawOperation) => {
				const operation = asRecord(rawOperation);
				return {
					operation: readString(operation, "operation") ?? "",
					payload: asRecord(operation.payload),
					reason: readString(operation, "reason") ?? readString(operation, "rationale"),
					evidence: readArray(operation, "evidence"),
					provenance: readString(operation, "provenance"),
					confidence: readNumber(operation, "confidence"),
					risk: readString(operation, "risk") ?? null,
				};
			}),
		});
		return c.json({ ...result, agentId }, result.ok ? 200 : result.retryable ? 503 : 400);
	});
	app.get("/api/dream/tools", (c) => c.json({ items: getDreamingCapabilityManifest() }));
	app.post("/api/dream/tools/:capability", async (c) => {
		const raw: unknown = await jsonBody(c)().catch(() => null);
		if (raw === null) return c.json({ error: "Malformed JSON body" }, 400);
		const body = asRecord(raw);
		const readOnly =
			getDreamingCapabilityManifest().find((item) => item.id === c.req.param("capability"))?.readOnly === true;
		const scopedAgent = readOnly
			? await resolveScopedDreamRead(c, body)
			: (() => {
					const write = resolveScopedDreamAgent(c, body);
					return write.error
						? { error: write.error, status: 403 as const }
						: { agentId: write.agentId, readScope: undefined, local: false };
				})();
		if ("error" in scopedAgent) return c.json({ error: scopedAgent.error }, scopedAgent.status);
		const input = asRecord(body.input);
		const requestedInputAgent = readString(input, "agentId");
		const foreign =
			requestedInputAgent !== undefined &&
			requestedInputAgent !== scopedAgent.agentId &&
			!(readOnly && scopedAgent.readScope);
		const capabilityAgentId =
			readOnly && scopedAgent.readScope ? (requestedInputAgent ?? scopedAgent.agentId) : scopedAgent.agentId;
		const scopeError = { error: "Dreaming capability agent scope does not match the credential" };
		const passId = readString(body, "passId");
		if (passId === undefined && body.passId !== undefined) {
			return c.json({ error: "passId must be a non-empty string" }, 400);
		}
		if (passId !== undefined && (!readOnly || !c.get("organization"))) {
			if (requestedInputAgent !== undefined && requestedInputAgent !== scopedAgent.agentId)
				return c.json(scopeError, 403);
			if (c.get("principal")?.kind !== "local") {
				const scopedRead = await resolveScopedDreamRead(c, body);
				if ("error" in scopedRead) return c.json({ error: scopedRead.error }, scopedRead.status);
				const pass = await getDreamingPass(getDbAccessor(), scopedAgent.agentId, passId, {
					readScope: { ...scopedRead.readScope, reach: { kind: "own", agentId: scopedAgent.agentId } },
					signal: c.req.raw.signal,
				});
				if (!pass || pass.agentId !== scopedAgent.agentId || pass.status !== "running")
					return c.json({ error: "Dreaming pass not found" }, 404);
			}
			const outcome = await callDreamingPassTool({
				passId,
				agentId: scopedAgent.agentId,
				capabilityId: c.req.param("capability"),
				input,
			});
			if (outcome.kind === "inactive") return c.json({ error: "Dreaming pass is not accepting tool calls" }, 409);
			if (outcome.kind === "forbidden") return c.json(scopeError, 403);
			if (outcome.kind === "unknown") return c.json({ error: "Unknown Dreaming capability" }, 404);
			return c.json(
				{ ...outcome.result, agentId: scopedAgent.agentId },
				outcome.result.ok ? 200 : outcome.result.retryable === true ? 503 : 400,
			);
		}
		if (!readOnly) {
			const principal: Principal | undefined = c.get("principal");
			if (!principal) return c.json({ error: "unauthorized" }, 401);
			if (!principal.permissions.has("admin") || requestedDreamAgentId(c, body) === undefined)
				return c.json({ error: "A running owned Dreaming pass or an explicit admin target is required" }, 403);
		}
		const capabilityReadScope = readOnly
			? scopedAgent.readScope
			: await resolveKnowledgeReadScope(c, scopedAgent.agentId);
		const capability = getDreamingCapability(
			{
				accessor: getDbAccessor(),
				agentId: capabilityAgentId,
				readScope: capabilityReadScope,
				actor: readString(body, "actor") ?? c.req.header("x-signet-actor") ?? "dreaming-client",
			},
			c.req.param("capability"),
		);
		if (!capability) return c.json({ error: "Unknown Dreaming capability" }, 404);
		if (foreign) return c.json(scopeError, 403);
		const result = await capability.invoke({ ...input, agentId: capabilityAgentId });
		return c.json({ ...result, agentId: scopedAgent.agentId }, result.ok ? 200 : result.retryable === true ? 503 : 400);
	});

	app.post("/api/dream/trigger", async (c) => {
		const config = loadMemoryConfig(AGENTS_DIR);
		const blocked = getDreamingTriggerBlockReason(pipelineTransition, config.pipelineV2);
		if (blocked) return c.json({ error: blocked.error }, blocked.status);

		const worker = getDreamingWorker();
		if (!worker) {
			return c.json({ error: "Dreaming worker not running" }, 503);
		}

		const contentType = c.req.header("content-type") ?? "";
		let mode: "compact" | "incremental" = "incremental";
		let body: Record<string, unknown> = {};
		if (contentType.includes("application/json")) {
			const raw: unknown = await jsonBody(c)().catch(() => null);
			if (raw === null) {
				return c.json({ error: "Malformed JSON body" }, 400);
			}
			body = asRecord(raw);
			if (body.mode === "compact") {
				mode = "compact";
			}
		}
		const scopedAgent = resolveScopedDreamAgent(c, body);
		if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
		const agentId = scopedAgent.agentId;
		if (!(await worker.inferenceReady(agentId))) {
			return c.json({ error: "No inference provider is connected" }, 503);
		}

		let compartmentId: number | null = null;
		if (body.compartmentId !== undefined && body.compartmentId !== null) {
			if (typeof body.compartmentId !== "number" || !Number.isSafeInteger(body.compartmentId) || body.compartmentId < 1)
				return c.json({ error: "compartmentId must be a positive integer or null" }, 400);
			const principal = c.get("principal");
			if (!principal) return c.json({ error: "unauthorized" }, 403);
			if (principal.allowedProjects !== null) return c.json({ error: "project_not_permitted" }, 403);
			const readable = await readableCompartments(principal);
			if (readable !== "all" && !readable.includes(body.compartmentId))
				return c.json({ error: "classification_not_permitted" }, 403);
			compartmentId = body.compartmentId;
		}
		let userRequest: { sourceRef: string; content: string } | undefined;
		if (body.instructionSourceRef !== undefined) {
			if (typeof body.instructionSourceRef !== "string" || body.instructionSourceRef.length > 200)
				return c.json({ error: "Invalid instruction source reference" }, 400);
			const capability = getDreamingCapability(
				{ accessor: getDbAccessor(), agentId, actor: resolveMutationActor(c, "dashboard-user").changedBy },
				"search_evidence",
			);
			if (!capability) return c.json({ error: "Evidence retrieval unavailable" }, 503);
			const evidence = await capability.invoke({
				agentId,
				sourceRef: body.instructionSourceRef,
				offset: 0,
				chunkSize: 16000,
			});
			const item = Array.isArray(evidence.items) ? evidence.items[0] : undefined;
			if (
				!evidence.ok ||
				typeof item !== "object" ||
				item === null ||
				!("content" in item) ||
				typeof item.content !== "string" ||
				!("sourceRef" in item) ||
				typeof item.sourceRef !== "string"
			)
				return c.json({ error: "Instruction evidence not found in this agent scope" }, 400);
			if ("contentHasNext" in item && item.contentHasNext === true)
				return c.json({ error: "Instruction is too long; provide a shorter request" }, 400);
			userRequest = { sourceRef: item.sourceRef, content: item.content };
		}
		let passId: string;
		try {
			passId = await worker.triggerAsync(mode, agentId, userRequest, c.get("author"), compartmentId);
		} catch (e) {
			if (e instanceof AlreadyRunningError) return c.json({ error: e.message }, 409);
			const msg = e instanceof Error ? e.message : String(e);
			if (isRetryableWritePressure(e)) {
				c.header("Retry-After", String(WRITE_PRESSURE_RETRY_AFTER_SECONDS));
				return c.json({ error: msg, retryable: true }, 503);
			}
			return c.json({ error: msg }, 500);
		}
		return c.json({ accepted: true, passId, status: "running", mode, agentId }, 202);
	});

	app.get("/api/status/workspace", async (c) => {
		if (c.get("organization")) return c.json(scopedTotalsUnavailable);
		try {
			return c.json(await getWorkspaceStatusSummary(getDbAccessor(), resolveDaemonAgentId()));
		} catch {
			return c.json({ error: "Workspace statistics are unavailable" }, 503);
		}
	});
}
