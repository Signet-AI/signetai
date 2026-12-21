import type { DreamingPartition } from "@signet/core-binding";
import type { DreamingConfig, DreamingPolicies } from "@signet/core";
import type { WriteAuthor } from "../../auth/audit-owner";
import { prepareTypedStatement } from "../../db/owner/accessor";
import type { DbAccessor } from "../../db/owner/accessor";
import type { DbOwnerMaintenance } from "../../db/maintenance/maintenance";
import { ownerQueryAll, ownerQueryOne } from "../../db/maintenance/maintenance";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { getQueueHealth } from "../../telemetry/diagnostics/diagnostics";
import { getOrCreateInferenceRouter } from "../../inference/router/router";
import type { GraphHygieneCaps } from "../../ontology/graph/hygiene";
import { logger } from "../../runtime/logging/logger";
import { isSystemPressureHigh } from "../../telemetry/pressure/system-pressure";
import type { DreamingPassLiveOptions } from "./dreaming";
import {
	createDreamingPass,
	createDreamingPassThroughOwner,
	type DreamingAgentExecutor,
	type DreamingEpisodicBacklogProbe,
	type DreamingMode,
	type DreamingPassFocus,
	type DreamingTriggerDecision,
	dreamingFocusOfMode,
	dreamingPassPolicy,
	enqueueDreamingHygieneAttention,
	enqueueDreamingSurprisalAttention,
	evaluateDreamingTrigger,
	getDreamingModeServedAt,
	hasDreamingEpisodicBacklog,
	isDreamingHaltActive,
	probeDreamingEpisodicBacklog,
	recordDreamingFailure,
	runDreamingAgentPass,
	selectDreamingPassMode,
} from "./dreaming";
import { DREAMING_CONTENT_ATTENTION_KINDS } from "./attention";
import { DreamingInferenceError } from "./usage";
import { autoRequeueRepairedDreamingEvidence, type DreamingEvidenceRetryPolicy } from "../evidence/retry";
import { compactDreamingHistory, type DreamingHistoryCompleter, narrowDreamingPassScopeKey } from "./history";
import type { PiAgentRetryPolicy } from "../../inference/providers/pi-agent-protocol";
import { getLlmConcurrencyLimit } from "../../inference/router/provider";

const DREAMING_PROVIDER_RETRY: PiAgentRetryPolicy = { maxRetries: 8, baseDelayMs: 2_000, maxAgentDelayMs: 60_000 };
export class AlreadyRunningError extends Error {
	constructor() {
		super("A dreaming pass is already running");
		this.name = "AlreadyRunningError";
	}
}

export interface DreamingWorkerHandle {
	stop(): void;
	trigger(
		mode: DreamingMode,
		agentId?: string,
		compartmentId?: number | null,
	): Promise<{ passId: string; applied: number; skipped: number; failed: number; summary: string }>;
	triggerAsync(
		mode: DreamingMode,
		agentId?: string,
		userRequest?: DreamingPassLiveOptions["userRequest"],
		author?: WriteAuthor,
		compartmentId?: number | null,
	): Promise<string>;
	readonly running: boolean;
	readonly activeAgentId: string | null;
	readonly activePasses: readonly DreamingActivePass[];
	readonly activePass: Promise<unknown> | null;
	readonly scheduler: DreamingSchedulerStatus;
	inferenceReady(agentId?: string): Promise<boolean>;
}
export interface DreamingActivePass {
	readonly passId: string | null;
	readonly agentId: string;
	readonly mode: DreamingMode;
	readonly scopes: readonly string[];
	readonly compartmentId: number | null;
}
interface RunningDreamingPass {
	passId: string | null;
	readonly agentId: string;
	readonly mode: DreamingMode;
	readonly scopes: readonly string[];
	readonly exclusive: boolean;
	readonly shared: boolean;
	readonly attentionScopes: readonly string[];
	readonly compartmentId: number | null;
	readonly slots: number;
	readonly settled: Promise<void>;
}
interface StartedDreamingPass {
	readonly passId: Promise<string>;
	readonly result: Promise<DreamingPassResult>;
	readonly firstToolCall: Promise<boolean>;
}
type DreamingPassResult = { passId: string; applied: number; skipped: number; failed: number; summary: string };

export function partitionDreamingScopes(
	backlogs: ReadonlyArray<{
		readonly scope: string;
		readonly tokens: number;
		readonly attention?: boolean;
		readonly oldestAttentionAt?: string | null;
		readonly passes?: number;
	}>,
	slots: number,
	maxTokensPerPass = Number.POSITIVE_INFINITY,
): string[][] {
	const withBacklog = backlogs
		.filter((item) => item.tokens > 0 && (item.passes ?? 1) > 0)
		.sort((a, b) => b.tokens - a.tokens || a.scope.localeCompare(b.scope));
	const attentionOnly = backlogs
		.filter((item) => item.tokens <= 0 && item.attention === true && (item.passes ?? 1) > 0)
		.sort(
			(a, b) => (a.oldestAttentionAt ?? "").localeCompare(b.oldestAttentionAt ?? "") || a.scope.localeCompare(b.scope),
		)
		.map((item) => item.scope);
	const free = Math.max(1, slots);
	const groups: Array<{ scopes: string[]; tokens: number }> = Array.from(
		{ length: Math.min(free, withBacklog.length) },
		() => ({
			scopes: [],
			tokens: 0,
		}),
	);
	for (const item of withBacklog) {
		const target = groups.reduce((smallest, group) => (group.tokens < smallest.tokens ? group : smallest));
		if (target.scopes.length > 0 && target.tokens + item.tokens > maxTokensPerPass) continue;
		target.scopes.push(item.scope);
		target.tokens += item.tokens;
	}
	for (const scope of attentionOnly.slice(0, free - groups.length)) groups.push({ scopes: [scope], tokens: 0 });
	const extra = new Map(withBacklog.map((item) => [item.scope, Math.max(0, Math.floor(item.passes ?? 1) - 1)]));
	while (groups.length < free && [...extra.values()].some((count) => count > 0)) {
		for (const item of withBacklog) {
			const count = extra.get(item.scope) ?? 0;
			if (count <= 0 || groups.length >= free) continue;
			extra.set(item.scope, count - 1);
			groups.push({ scopes: [item.scope], tokens: item.tokens });
		}
	}
	return groups.map((group) => [...group.scopes].sort()).filter((scopes) => scopes.length > 0);
}
export interface DreamingSchedulerStatus {
	readonly status: "idle" | "deferred" | "blocked";
	readonly reason: "queue_pressure" | "system_pressure" | "inference_unavailable" | null;
	readonly checkedAt: string | null;
}

function scheduledTriggerLogData(
	scopeId: string,
	decision: Extract<DreamingTriggerDecision, { readonly trigger: true }>,
	probe: DreamingEpisodicBacklogProbe,
	threshold: number,
): Record<string, unknown> {
	const common = {
		scopeId,
		reason: decision.reason,
		threshold,
		hasBacklog: probe.hasBacklog,
		countComplete: probe.kind === "exact",
		sourcesScanned: probe.sourcesScanned,
	};
	return probe.kind === "exact"
		? { ...common, episodicTokens: probe.tokens }
		: { ...common, tokenLowerBound: probe.tokenLowerBound };
}

export function _testDreamingTriggerLogData(
	scopeId: string,
	decision: Extract<DreamingTriggerDecision, { readonly trigger: true }>,
	probe: DreamingEpisodicBacklogProbe,
	threshold: number,
): Record<string, unknown> {
	return scheduledTriggerLogData(scopeId, decision, probe, threshold);
}

function routedFailure(error: { readonly message: string; readonly details?: { readonly attempts?: unknown } }): Error {
	const attempts = Array.isArray(error.details?.attempts)
		? error.details.attempts
				.map((attempt) => {
					if (!attempt || typeof attempt !== "object") return "unknown target";
					const targetRef: unknown = Reflect.get(attempt, "targetRef");
					const message: unknown = Reflect.get(attempt, "error");
					return `${typeof targetRef === "string" ? targetRef : "unknown"}: ${typeof message === "string" ? message : "failed"}`;
				})
				.join("; ")
		: "";
	return new Error(attempts ? `${error.message} (${attempts})` : error.message);
}

export interface DreamingWorkerOptions {
	readonly executorFactory?: (agentId: string) => DreamingAgentExecutor;
	readonly historyCompleterFactory?: (agentId: string) => DreamingHistoryCompleter;
	readonly checkIntervalMs?: number;
	readonly enabled?: () => boolean;
	readonly policies?: () => DreamingPolicies;
	readonly inferenceAvailable?: (agentId: string) => Promise<boolean>;
	readonly acpxMcp?: {
		readonly daemonUrl: string;
		readonly authorizationTokenForAgent?: (agentId: string) => string | undefined;
	};
	readonly evidenceRetry?: DreamingEvidenceRetryPolicy;
	readonly ownerMaintenance?: DbOwnerMaintenance;
}

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const INFERENCE_RECHECK_MS = 30 * 1000;
const PASS_SETTLED_CHECK_DELAY_MS = 1_000;
export async function shouldDeferDreamingSweep(
	accessor: DbAccessor,
	ownerMaintenance?: DbOwnerMaintenance,
): Promise<boolean> {
	if (ownerMaintenance) return !(await ownerMaintenance.queueIsHealthy());
	return await accessor.withReadDbAsync((db) => getQueueHealth(db).status !== "healthy", {
		siteToken: "db:dreaming.worker.sweep-deferral.read",
		operation: "dreaming.worker.queue-health",
	});
}

export async function shouldDeferDreamingSweepAsync(
	accessor: DbAccessor,
	ownerMaintenance?: DbOwnerMaintenance,
): Promise<boolean> {
	return await shouldDeferDreamingSweep(accessor, ownerMaintenance);
}

function normalizeAgentId(agentId: string | undefined, fallback: string): string {
	const trimmed = agentId?.trim();
	return trimmed ? trimmed : fallback;
}

export async function getDreamingWorkerAgentIds(
	accessor: DbAccessor,
	defaultAgentId: string,
	ownerMaintenance?: DbOwnerMaintenance,
): Promise<readonly string[]> {
	const sql = `SELECT DISTINCT discovered.id FROM (SELECT id AS id FROM agents
	 UNION ALL
	 SELECT DISTINCT agent_id AS id FROM dreaming_state
	 UNION ALL
	 SELECT DISTINCT agent_id AS id FROM dreaming_passes
	 UNION ALL
	 SELECT DISTINCT agent_id AS id FROM memories WHERE is_deleted = 0
	 UNION ALL
	 SELECT DISTINCT agent_id AS id FROM session_summaries
	 UNION ALL
	 SELECT DISTINCT agent_id AS id FROM memory_artifacts WHERE is_deleted = 0
	 UNION ALL
	 SELECT DISTINCT agent_id AS id FROM session_transcripts
	 UNION ALL
	 SELECT DISTINCT agent_id AS id FROM dreaming_attention WHERE resolved_at IS NULL
	 UNION ALL
	 SELECT DISTINCT agent_id AS id FROM dreaming_evidence_exclusions WHERE resolved_at IS NULL
	 UNION ALL
	 SELECT DISTINCT agent_id AS id FROM entities
	 UNION ALL SELECT ? AS id) discovered
	 WHERE NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = discovered.id AND (a.archived_at IS NOT NULL
	 OR (a.kind = 'organization' AND EXISTS (SELECT 1 FROM organization o WHERE o.id = 1
	 AND o.claimed_at IS NOT NULL AND o.agent_model = 'personal'))))`;
	const rows = ownerMaintenance?.owner
		? await ownerQueryAll<{ id: string | null }>(
				ownerMaintenance.owner,
				"pipeline/dreaming-worker.agent-scopes",
				sql,
				[defaultAgentId],
				{ waitForOwnerCompletionOnDeadline: true },
			)
		: await accessor.withReadDbAsync(
				(db) => {
					return prepareTypedStatement<{ id: string | null }>(db, sql).all(defaultAgentId);
				},
				{ siteToken: "db:dreaming.worker.agent-ids.read", operation: "dreaming.worker.agent-scopes" },
			);
	const ids = new Set<string>();
	for (const row of rows) {
		const id = normalizeAgentId(row.id ?? undefined, "");
		if (id) ids.add(id);
	}
	return [...ids].sort();
}
export async function getDreamingWorkerPartitions(
	accessor: DbAccessor,
	defaultAgentId: string,
	ownerMaintenance?: DbOwnerMaintenance,
): Promise<readonly DreamingPartition[]> {
	const agents = await getDreamingWorkerAgentIds(accessor, defaultAgentId, ownerMaintenance);
	if (agents.length === 0) return [];
	const sql = `SELECT DISTINCT agent_id AS agentId, compartment_id AS compartmentId FROM (
		SELECT id AS agent_id, NULL AS compartment_id FROM agents
		UNION SELECT agent_id, compartment_id FROM memories WHERE is_deleted = 0
		UNION SELECT agent_id, compartment_id FROM session_transcripts
		UNION SELECT agent_id, compartment_id FROM memory_artifacts WHERE is_deleted = 0
		UNION SELECT agent_id, compartment_id FROM session_summaries
		UNION SELECT agent_id, compartment_id FROM dreaming_attention WHERE resolved_at IS NULL
		UNION SELECT agent_id, compartment_id FROM entities
		UNION SELECT ?, NULL
	) WHERE agent_id IN (${agents.map(() => "?").join(",")}) ORDER BY agentId, compartmentId`;
	return await ownerQueryAll<DreamingPartition>(
		ownerMaintenance?.owner ?? (await getDbOwnerForAccessor(accessor)),
		"dreaming.worker.partitions",
		sql,
		[defaultAgentId, ...agents],
		{ deadlineMs: 30_000, estimatedWorkUnits: 100 },
	);
}

export function createAgentScopeSnapshot(
	refreshMs: number,
	resolve: () => readonly string[] | Promise<readonly string[]>,
	now: () => number = Date.now,
): () => Promise<readonly string[]> {
	let snapshot: readonly string[] | null = null;
	let at = 0;
	let refresh: Promise<readonly string[]> | null = null;
	return async () => {
		const t = now();
		if (snapshot !== null && t - at < refreshMs) return snapshot;
		if (refresh === null) {
			refresh = Promise.resolve()
				.then(resolve)
				.then((next) => {
					snapshot = next;
					at = now();
					return next;
				})
				.finally(() => {
					refresh = null;
				});
		}
		const pending = refresh;
		return await pending;
	};
}
async function hasScopedAttention(
	owner: Awaited<ReturnType<typeof getDbOwnerForAccessor>>,
	scopes: readonly string[],
	compartmentId: number | null,
	kinds: readonly string[],
): Promise<boolean> {
	return (
		await Promise.all(
			scopes.map(
				async (scope) =>
					(await ownerQueryOne<{ present: number }>(
						owner,
						"pipeline/dreaming-worker.scoped-attention",
						`SELECT 1 AS present FROM dreaming_attention WHERE agent_id = ? AND compartment_id IS ?
			AND resolved_at IS NULL AND kind IN (${kinds.map(() => "?").join(",")}) LIMIT 1`,
						[scope, compartmentId, ...kinds],
					)) !== undefined,
			),
		)
	).some(Boolean);
}

export async function selectDreamingCheckMode(
	accessor: DbAccessor,
	scopes: readonly string[],
	lastScheduled: DreamingPassFocus | null,
	ownerMaintenance?: DbOwnerMaintenance,
	compartmentId: number | null = null,
): Promise<DreamingMode> {
	const owner = ownerMaintenance?.owner ?? (await getDbOwnerForAccessor(accessor));
	const [hygiene, content, backlogs] = await Promise.all([
		hasScopedAttention(owner, scopes, compartmentId, ["hygiene"]),
		hasScopedAttention(owner, scopes, compartmentId, DREAMING_CONTENT_ATTENTION_KINDS),
		Promise.all(scopes.map((scope) => hasDreamingEpisodicBacklog(accessor, scope, ownerMaintenance, compartmentId))),
	]);
	return selectDreamingPassMode(lastScheduled, hygiene, backlogs.some(Boolean), content);
}

export function startDreamingWorker(
	accessor: DbAccessor,
	cfg: DreamingConfig,
	agentsDir: string,
	defaultAgentId: string,
	options: DreamingWorkerOptions = {},
	caps?: GraphHygieneCaps,
): DreamingWorkerHandle {
	let timer: ReturnType<typeof setTimeout> | null = null;
	const settledTimers = new Map<"public" | "classified", ReturnType<typeof setTimeout>>();
	let stopped = false;
	let admission: Promise<void> | null = null;
	let activeWork: Promise<void> | null = null;
	let knownPartitions: readonly DreamingPartition[] = [];
	const runningPasses = new Set<RunningDreamingPass>();
	const configuredConcurrentPasses = Math.max(1, Math.floor(cfg.maxConcurrentPasses ?? 1));
	const maxPasses = (): number => Math.max(1, Math.min(configuredConcurrentPasses, getLlmConcurrencyLimit()));
	const passesPerScope = Math.max(1, Math.floor(cfg.maxPassesPerScope));
	const sharesScopes = passesPerScope > 1;
	const evidenceLeaseMs = 2 * cfg.timeout;
	let scheduler: DreamingSchedulerStatus = { status: "idle", reason: null, checkedAt: null };
	let nextScheduledFocus: DreamingPassFocus | null = null;
	let nextClassifiedFocus: DreamingPassFocus | null = null;
	const evidenceRetry: DreamingEvidenceRetryPolicy = options.evidenceRetry ?? {
		cooldownMs: 60_000,
		hourlyBudget: 50,
		maxAttempts: 3,
	};
	const executorForAgent = (agentId: string): DreamingAgentExecutor => {
		const factory = options.executorFactory;
		if (factory) return factory(agentId);
		const router = getOrCreateInferenceRouter(agentsDir);
		return {
			async run(input) {
				const result = await router.runAgent(
					{
						agentId,
						operation: "memory_extraction",
						promptPreview: input.prompt.slice(0, 8000),
					},
					input.prompt,
					input.tools,
					{
						timeoutMs: input.timeoutMs,
						maxTokens: input.maxTokens,
						retry: DREAMING_PROVIDER_RETRY,
						onEvent: input.onEvent,
						onUsage: input.onUsage,
						onSessionInfo: input.onSessionInfo,
						...(options.acpxMcp
							? {
									acpxMcp: {
										agentId,
										passId: input.passId,
										daemonUrl: options.acpxMcp.daemonUrl,
										authorizationToken: options.acpxMcp.authorizationTokenForAgent?.(agentId),
									},
								}
							: {}),
					},
				);
				if (!result.ok) {
					throw new DreamingInferenceError(routedFailure(result.error).message, result.attempts);
				}
				const served = result.value.attempts.find((attempt) => attempt.ok)?.targetRef;
				return {
					summary: `Dreaming agent completed through ${served ?? result.value.decision.targetRef}`,
					attribution: result.value.attribution,
					attempts: result.value.attempts,
				};
			},
		};
	};

	const historyCompleterForAgent = (agentId: string): DreamingHistoryCompleter | null => {
		if (options.historyCompleterFactory) return options.historyCompleterFactory(agentId);
		if (options.executorFactory) return null;
		const router = getOrCreateInferenceRouter(agentsDir);
		return {
			async complete(input) {
				const result = await router.execute({ agentId, operation: "memory_extraction" }, input.prompt, {
					timeoutMs: input.timeoutMs,
				});
				if (!result.ok) throw routedFailure(result.error);
				return { text: result.value.text, usage: result.value.usage };
			},
		};
	};

	async function compactHistoryAfterPass(
		runAgentId: string,
		passId: string,
		scopes: readonly string[],
		live?: DreamingPassLiveOptions,
	): Promise<void> {
		try {
			const completer = historyCompleterForAgent(runAgentId);
			if (completer === null || stopped) return;
			const scopeKey = await narrowDreamingPassScopeKey(
				accessor,
				passId,
				live?.userRequest !== undefined ? [runAgentId] : scopes,
			);
			await compactDreamingHistory(accessor, completer, runAgentId, scopeKey, {
				isActive: () => !stopped,
				compartmentId: live?.compartmentId ?? null,
			});
		} catch (error) {
			logger.warn("dreaming-worker", "Dreaming history compaction failed", {
				agentId: runAgentId,
				passId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	function recordDreamingFailureOrLog(scopes: readonly string[], compartmentId: number | null): void {
		recordDreamingFailure(accessor, scopes, compartmentId).catch((error) => {
			logger.warn("dreaming-worker", "Dreaming failure was not recorded", {
				scopes,
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}

	const usedSlots = (compartmentId: number | null = null): number =>
		[...runningPasses]
			.filter((pass) => (pass.compartmentId === null) === (compartmentId === null))
			.reduce((sum, pass) => sum + pass.slots, 0);
	const leasedScopes = (compartmentId: number | null = null): ReadonlySet<string> =>
		new Set([...runningPasses].filter((pass) => pass.compartmentId === compartmentId).flatMap((pass) => pass.scopes));
	const scopePassCounts = (compartmentId: number | null = null): ReadonlyMap<string, number> => {
		const counts = new Map<string, number>();
		for (const scope of [...runningPasses]
			.filter((pass) => pass.compartmentId === compartmentId)
			.flatMap((pass) => pass.scopes))
			counts.set(scope, (counts.get(scope) ?? 0) + 1);
		return counts;
	};
	const closedScopes = (compartmentId: number | null = null): ReadonlySet<string> => {
		if (!sharesScopes) return leasedScopes(compartmentId);
		const counts = scopePassCounts(compartmentId);
		const closed = new Set(
			[...runningPasses]
				.filter((pass) => pass.compartmentId === compartmentId && !pass.shared)
				.flatMap((pass) => pass.scopes),
		);
		for (const [scope, count] of counts) if (count >= passesPerScope) closed.add(scope);
		return closed;
	};
	const exclusiveRunning = (compartmentId: number | null = null): boolean =>
		[...runningPasses].some((pass) => pass.exclusive && (pass.compartmentId === null) === (compartmentId === null));
	const knownScopesLeased = (): boolean => {
		if (runningPasses.size === 0) return false;
		if (knownPartitions.length === 0) return false;
		return (
			knownPartitions.length > 0 &&
			knownPartitions.every(
				(partition) =>
					exclusiveRunning(partition.compartmentId) ||
					usedSlots(partition.compartmentId) >= maxPasses() ||
					closedScopes(partition.compartmentId).has(partition.agentId),
			)
		);
	};

	async function admit<T>(fn: () => Promise<T>): Promise<T> {
		if (admission !== null) throw new AlreadyRunningError();
		let release: () => void = () => undefined;
		admission = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			return await fn();
		} finally {
			admission = null;
			release();
		}
	}

	function reportToolCalls(executor: DreamingAgentExecutor, onToolCall: () => void): DreamingAgentExecutor {
		return {
			run: (input) =>
				executor.run({
					...input,
					tools: input.tools.map((tool) => ({
						...tool,
						execute: (...args: Parameters<typeof tool.execute>) => {
							onToolCall();
							return tool.execute(...args);
						},
					})),
				}),
		};
	}

	function startPass(
		runAgentId: string,
		mode: DreamingMode,
		candidateScopes: readonly string[],
		exclusive: boolean,
		live?: DreamingPassLiveOptions,
		author?: WriteAuthor,
	): StartedDreamingPass {
		const scopes = mode === "incremental-content" ? [runAgentId] : candidateScopes;
		let resolveToolCall: (ok: boolean) => void = () => undefined;
		const firstToolCall = new Promise<boolean>((resolve) => {
			resolveToolCall = resolve;
		});
		let release: () => void = () => undefined;
		const compartmentId = live?.compartmentId ?? null;
		const shared = sharesScopes && !exclusive && author === undefined && live?.userRequest === undefined;
		const attentionHeld = new Set(
			[...runningPasses].filter((pass) => pass.compartmentId === compartmentId).flatMap((pass) => pass.attentionScopes),
		);
		const attentionScopes = shared ? scopes.filter((scope) => !attentionHeld.has(scope)) : scopes;
		const passLive: DreamingPassLiveOptions = {
			...live,
			compartmentId,
			...(shared ? { sharedScope: { evidenceLeaseMs, attentionScopes } } : {}),
		};
		const entry: RunningDreamingPass = {
			passId: null,
			agentId: runAgentId,
			mode,
			scopes,
			exclusive,
			shared,
			attentionScopes,
			compartmentId,
			slots: 1,
			settled: new Promise<void>((resolve) => {
				release = resolve;
			}),
		};
		runningPasses.add(entry);
		const prepared = (async () => {
			const config = options.policies ? { ...cfg, policies: options.policies() } : cfg;
			const policy = dreamingPassPolicy(config.policies, mode);
			const id = options.ownerMaintenance
				? await createDreamingPassThroughOwner(
						options.ownerMaintenance,
						runAgentId,
						mode,
						policy,
						author,
						compartmentId,
					)
				: await createDreamingPass(accessor, runAgentId, mode, policy, author, compartmentId);
			entry.passId = id;
			return { id, config };
		})();
		const passId = prepared.then(({ id }) => id);
		const result = prepared.then(({ id, config }) =>
			runDreamingAgentPass(
				accessor,
				reportToolCalls(executorForAgent(runAgentId), () => resolveToolCall(true)),
				config,
				agentsDir,
				runAgentId,
				scopes,
				mode,
				id,
				caps,
				passLive,
				options.ownerMaintenance,
			).catch((error: unknown) => {
				if (!(error instanceof Error && error.message === "compartment_mismatch"))
					recordDreamingFailureOrLog(scopes, compartmentId);
				logger.error("dreaming-worker", "Dreaming pass failed", undefined, {
					agentId: runAgentId,
					passId: id,
					scopes,
					error: error instanceof Error ? error.message : String(error),
				});
				throw error;
			}),
		);
		void result.then(
			() => resolveToolCall(true),
			() => resolveToolCall(false),
		);
		let madeProgress = false;
		void result
			.then(
				(outcome) => {
					madeProgress = outcome.applied > 0;
				},
				() => undefined,
			)
			.then(async () => compactHistoryAfterPass(runAgentId, await passId, scopes, live))
			.catch(() => undefined)
			.finally(() => {
				runningPasses.delete(entry);
				release();
				if (madeProgress) checkSoon(compartmentId);
			});
		return { passId, result, firstToolCall };
	}

	async function measureScopeWork(
		scopes: readonly string[],
		compartmentId: number | null = null,
	): Promise<
		Array<{
			readonly scope: string;
			readonly tokens: number;
			readonly attention: boolean;
			readonly oldestAttentionAt: string | null;
			readonly passes: number;
		}>
	> {
		const running = scopePassCounts(compartmentId);
		const owner = await getDbOwnerForAccessor(accessor);
		const attention = new Map(
			(
				await ownerQueryAll<{ agentId: string; oldest: string }>(
					owner,
					"dreaming.worker.pending-attention-scopes",
					`SELECT agent_id AS agentId, MIN(created_at) AS oldest FROM dreaming_attention
					 WHERE resolved_at IS NULL AND compartment_id IS ? AND agent_id IN (${scopes.map(() => "?").join(", ")})
					 GROUP BY agent_id`,
					[compartmentId, ...scopes],
					{ deadlineMs: 30_000, estimatedWorkUnits: 1 },
				)
			).map((row) => [row.agentId, row.oldest] as const),
		);
		return await Promise.all(
			scopes.map(async (scope) => {
				const probe = await probeDreamingEpisodicBacklog(
					accessor,
					scope,
					cfg.tokenThreshold,
					options.ownerMaintenance,
					compartmentId,
				);
				const tokens =
					probe.hasBacklog === false ? 0 : Math.max(1, probe.kind === "exact" ? probe.tokens : probe.tokenLowerBound);
				const held = running.get(scope) ?? 0;
				const deep = tokens >= cfg.tokenThreshold || (probe.kind === "indeterminate" && probe.hasBacklog === true);
				const wanted = sharesScopes && deep ? passesPerScope : 1;
				return {
					scope,
					tokens,
					attention: attention.has(scope),
					oldestAttentionAt: attention.get(scope) ?? null,
					passes: Math.max(0, wanted - held),
				};
			}),
		);
	}

	function passTokenBudget(): number {
		return cfg.maxPassTokens;
	}

	async function hasContentWork(scope: string, compartmentId: number | null): Promise<boolean> {
		if (await hasDreamingEpisodicBacklog(accessor, scope, options.ownerMaintenance, compartmentId)) return true;
		const owner = options.ownerMaintenance?.owner ?? (await getDbOwnerForAccessor(accessor));
		return await hasScopedAttention(owner, [scope], compartmentId, DREAMING_CONTENT_ATTENTION_KINDS);
	}

	async function scheduledOwner(
		mode: DreamingMode,
		candidates: readonly string[],
		scopes: readonly string[],
		compartmentId: number | null,
	): Promise<string | null> {
		if (mode !== "incremental-content") {
			return scopes.includes(defaultAgentId) ? defaultAgentId : (candidates[0] ?? null);
		}
		const eligible: string[] = [];
		for (const scope of candidates) if (await hasContentWork(scope, compartmentId)) eligible.push(scope);
		const served = await getDreamingModeServedAt(accessor, eligible, mode, compartmentId, options.ownerMaintenance);
		const order = (scope: string): number => served.get(scope) ?? Number.NEGATIVE_INFINITY;
		return eligible.sort((a, b) => order(a) - order(b) || a.localeCompare(b))[0] ?? null;
	}

	async function startIncrementalPasses(
		runAgentId: string,
		scopes: readonly string[],
		compartmentId: number | null = null,
	): Promise<StartedDreamingPass> {
		const slots = maxPasses() - usedSlots(compartmentId);
		if (scopes.length === 0 || slots <= 0) throw new AlreadyRunningError();
		const measured =
			scopes.length === 1 && !sharesScopes
				? [[...scopes]]
				: partitionDreamingScopes(await measureScopeWork(scopes, compartmentId), slots, passTokenBudget());
		const idle = scopes.filter((scope) => !leasedScopes(compartmentId).has(scope));
		if (measured.length === 0 && idle.length === 0) throw new AlreadyRunningError();
		const groups = measured.length > 0 ? measured : [idle];
		const [firstGroup, ...rest] = groups;
		const firstScopes = firstGroup ?? [...scopes];
		const firstOwner = firstScopes.includes(runAgentId) ? runAgentId : firstScopes[0];
		if (firstOwner === undefined) throw new AlreadyRunningError();
		const first = startPass(firstOwner, "incremental", firstScopes, false, { compartmentId });
		if (rest.length === 0) return first;
		let releaseReservation: () => void = () => undefined;
		const reservation: RunningDreamingPass = {
			passId: null,
			agentId: runAgentId,
			mode: "incremental",
			scopes: rest.flat(),
			exclusive: false,
			shared: sharesScopes,
			attentionScopes: [],
			compartmentId,
			slots: rest.length,
			settled: new Promise<void>((resolve) => {
				releaseReservation = resolve;
			}),
		};
		runningPasses.add(reservation);
		void first.firstToolCall.then((ok) => {
			runningPasses.delete(reservation);
			releaseReservation();
			if (!ok || stopped) {
				logger.warn("dreaming-worker", "Skipped concurrent Dreaming passes after the first pass failed to start", {
					agentId: runAgentId,
					groups: rest.length,
				});
				return;
			}
			for (const group of rest) {
				const owner = group.includes(runAgentId) ? runAgentId : group[0];
				if (owner !== undefined)
					startPass(owner, "incremental", group, false, { compartmentId }).result.catch(() => undefined);
			}
		});
		return first;
	}

	async function startAvailablePartitions(runAgentId: string): Promise<StartedDreamingPass> {
		const partitions = await getDreamingWorkerPartitions(accessor, defaultAgentId, options.ownerMaintenance);
		knownPartitions = partitions;
		const labels = [...new Set(partitions.map((partition) => partition.compartmentId))].sort(
			(a, b) => Number(a !== null) - Number(b !== null),
		);
		let first: StartedDreamingPass | null = null;
		for (const compartmentId of labels) {
			if (exclusiveRunning(compartmentId) || usedSlots(compartmentId) >= maxPasses()) continue;
			const closed = closedScopes(compartmentId);
			const scopes = partitions
				.filter((partition) => partition.compartmentId === compartmentId && !closed.has(partition.agentId))
				.map((partition) => partition.agentId);
			if (scopes.length === 0) continue;
			const measured = await measureScopeWork(scopes, compartmentId);
			const work = measured
				.filter((item) => item.passes > 0 && (item.tokens > 0 || item.attention))
				.map((item) => item.scope);
			if (work.length === 0 && (compartmentId !== null || first !== null || labels.some((label) => label !== null)))
				continue;
			const selected = work.length > 0 ? work : scopes;
			const owner = partitions.some((partition) => partition.agentId === runAgentId) ? runAgentId : selected[0];
			if (owner === undefined) continue;
			const started = await startIncrementalPasses(owner, selected, compartmentId);
			first ??= started;
		}
		if (first === null) throw new AlreadyRunningError();
		return first;
	}

	async function inferenceReady(agentId = defaultAgentId): Promise<boolean> {
		if (agentId !== defaultAgentId) return !options.inferenceAvailable || (await options.inferenceAvailable(agentId));
		if (!options.inferenceAvailable || (await options.inferenceAvailable(agentId))) {
			if (scheduler.reason === "inference_unavailable") {
				logger.info("dreaming-worker", "Inference provider available; Dreaming resumes");
				scheduler = { status: "idle", reason: null, checkedAt: new Date().toISOString() };
			}
			return true;
		}
		const entering = scheduler.reason !== "inference_unavailable";
		if (entering) {
			logger.info("dreaming-worker", "No inference provider is available; Dreaming waits for one");
		}
		scheduler = { status: "blocked", reason: "inference_unavailable", checkedAt: new Date().toISOString() };
		if (entering && timer) {
			clearTimeout(timer);
			schedule();
		}
		return false;
	}

	async function checkLaneSafely(lane: number | null): Promise<void> {
		try {
			await checkLane(lane);
		} catch (error) {
			logger.error(
				"dreaming-worker",
				"Dreaming check failed; scheduling next check",
				error instanceof Error ? error : undefined,
				{
					lane: lane === null ? "public" : "classified",
					error: error instanceof Error ? error.message : String(error),
				},
			);
		}
	}

	async function check(): Promise<void> {
		await checkLaneSafely(null);
		schedule();
		await checkLaneSafely(1);
	}

	async function checkLane(lane: number | null): Promise<void> {
		if (
			stopped ||
			admission !== null ||
			exclusiveRunning(lane) ||
			usedSlots(lane) >= maxPasses() ||
			!(options.enabled ? options.enabled() : cfg.enabled)
		)
			return;
		if (!(await inferenceReady())) return;
		const checkedAt = new Date().toISOString();
		if (isSystemPressureHigh()) {
			scheduler = { status: "deferred", reason: "system_pressure", checkedAt };
			return;
		}
		if (await shouldDeferDreamingSweepAsync(accessor, options.ownerMaintenance)) {
			scheduler = { status: "deferred", reason: "queue_pressure", checkedAt };
			logger.info("dreaming-worker", "Deferring dreaming sweep while queues are under pressure");
			return;
		}
		scheduler = { status: "idle", reason: null, checkedAt };
		const partitions = (await getDreamingWorkerPartitions(accessor, defaultAgentId, options.ownerMaintenance)).filter(
			(partition) =>
				(partition.compartmentId === null) === (lane === null) &&
				!closedScopes(partition.compartmentId).has(partition.agentId),
		);
		if (partitions.length === 0) return;
		const autoRequeued = await autoRequeueRepairedDreamingEvidence(accessor, evidenceRetry);
		if (autoRequeued > 0) {
			logger.info("dreaming-worker", "Automatically requeued repaired Dreaming evidence", {
				affected: autoRequeued,
				budget: evidenceRetry.hourlyBudget,
			});
		}
		const triggered = new Map<
			string,
			{ readonly partition: DreamingPartition; readonly log: Record<string, unknown> }
		>();
		for (const partition of partitions) {
			const scopeId = partition.agentId;
			if (stopped) return;
			if (await isDreamingHaltActive(accessor, scopeId, Date.now(), partition.compartmentId)) continue;
			try {
				if (partition.compartmentId === null) {
					await enqueueDreamingHygieneAttention(
						accessor,
						scopeId,
						undefined,
						caps,
						options.ownerMaintenance,
						partition.compartmentId,
					);
					await enqueueDreamingSurprisalAttention(
						accessor,
						scopeId,
						cfg,
						options.ownerMaintenance,
						partition.compartmentId,
					);
				}
				const probe = await probeDreamingEpisodicBacklog(
					accessor,
					scopeId,
					cfg.tokenThreshold,
					options.ownerMaintenance,
					partition.compartmentId,
				);
				const decision = await evaluateDreamingTrigger(
					accessor,
					cfg,
					scopeId,
					probe,
					Date.now(),
					partition.compartmentId,
				);
				if (!decision.trigger) continue;
				const first = triggered.values().next().value;
				if (first !== undefined && first.partition.compartmentId !== partition.compartmentId) continue;
				triggered.set(scopeId, {
					partition,
					log: scheduledTriggerLogData(scopeId, decision, probe, cfg.tokenThreshold),
				});
			} catch (e) {
				if (e instanceof AlreadyRunningError) return;
				logger.error("dreaming-worker", "Dreaming scope check failed", undefined, {
					agentId: scopeId,
					error: e instanceof Error ? e.message : String(e),
				});
			}
		}
		const first = triggered.values().next().value;
		if (first === undefined) return;
		const { compartmentId } = first.partition;
		const candidates = [...triggered.keys()];
		const scopes = partitions
			.filter((partition) => partition.compartmentId === compartmentId)
			.map((partition) => partition.agentId);
		const mode = await selectDreamingCheckMode(
			accessor,
			candidates,
			compartmentId === null ? nextScheduledFocus : nextClassifiedFocus,
			options.ownerMaintenance,
			compartmentId,
		);
		if (mode !== "incremental" && usedSlots(compartmentId) > 0) return;
		if (compartmentId === null) nextScheduledFocus = dreamingFocusOfMode(mode) ?? nextScheduledFocus;
		else nextClassifiedFocus = dreamingFocusOfMode(mode) ?? nextClassifiedFocus;
		const owner = await scheduledOwner(mode, candidates, scopes, compartmentId);
		if (owner === null) {
			logger.info("dreaming-worker", "Scheduled pass found no eligible scope", { mode, candidates });
			return;
		}
		logger.info("dreaming-worker", "Starting scheduled dreaming pass", {
			...(triggered.get(owner)?.log ?? first.log),
			mode,
			agentId: owner,
		});
		try {
			const started = await admit(async () =>
				mode === "incremental"
					? await startIncrementalPasses(owner, scopes, compartmentId)
					: startPass(owner, mode, scopes, true, { compartmentId }),
			);
			await started.passId;
		} catch (e) {
			if (e instanceof AlreadyRunningError) return;
			logger.error(
				"dreaming-worker",
				"Scheduled dreaming pass failed to start; check loop continues",
				e instanceof Error ? e : undefined,
				{ mode, error: e instanceof Error ? e.message : String(e) },
			);
		}
	}

	function schedule(): void {
		if (stopped) return;
		const delay = nextCheckDelay();
		timer = setTimeout(async () => {
			timer = null;
			await check();
		}, delay);
	}
	function checkSoon(compartmentId: number | null): void {
		const lane = compartmentId === null ? "public" : "classified";
		if (stopped || settledTimers.has(lane)) return;
		settledTimers.set(
			lane,
			setTimeout(async () => {
				settledTimers.delete(lane);
				await checkLaneSafely(compartmentId);
			}, PASS_SETTLED_CHECK_DELAY_MS),
		);
	}

	function nextCheckDelay(): number {
		const interval = options.checkIntervalMs ?? CHECK_INTERVAL_MS;
		return scheduler.reason === "inference_unavailable" ? Math.min(interval, INFERENCE_RECHECK_MS) : interval;
	}
	schedule();
	if (options.enabled ? options.enabled() : cfg.enabled) {
		void inferenceReady().catch((e: unknown) => {
			logger.warn("dreaming-worker", "Initial inference availability check failed", {
				error: e instanceof Error ? e.message : String(e),
			});
		});
	}

	logger.info("dreaming-worker", "Dreaming worker started", {
		threshold: cfg.tokenThreshold,
	});

	return {
		stop() {
			stopped = true;
			for (const pending of settledTimers.values()) clearTimeout(pending);
			settledTimers.clear();
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
		},

		async trigger(mode: DreamingMode, agentId?: string, compartmentId: number | null = null) {
			const started = await admit(async () => {
				const scopes = await getDreamingWorkerAgentIds(
					accessor,
					normalizeAgentId(agentId, defaultAgentId),
					options.ownerMaintenance,
				);
				const requested = normalizeAgentId(agentId, defaultAgentId);
				if (agentId !== undefined && !scopes.includes(requested)) throw new Error("org_policy");
				const owner = scopes.includes(requested) ? requested : scopes[0];
				if (owner === undefined) throw new Error("org_policy");
				if (usedSlots(compartmentId) > 0) throw new AlreadyRunningError();
				return startPass(owner, mode, scopes, true, { compartmentId });
			});
			return await started.result;
		},

		async triggerAsync(
			mode: DreamingMode,
			agentId?: string,
			userRequest?: DreamingPassLiveOptions["userRequest"],
			author?: WriteAuthor,
			compartmentId?: number | null,
		): Promise<string> {
			if (!author && !userRequest && agentId === undefined && compartmentId === undefined && knownScopesLeased())
				throw new AlreadyRunningError();
			const started = await admit(async () => {
				const requested = normalizeAgentId(agentId, defaultAgentId);
				const scopes = await getDreamingWorkerAgentIds(accessor, requested, options.ownerMaintenance);
				if (agentId !== undefined && !scopes.includes(requested)) throw new Error("org_policy");
				const runAgentId = scopes.includes(requested) ? requested : scopes[0];
				if (runAgentId === undefined) throw new Error("org_policy");
				if (
					exclusiveRunning(compartmentId ?? null) &&
					(mode !== "incremental" || author || userRequest || compartmentId !== undefined || agentId !== undefined)
				)
					throw new AlreadyRunningError();
				if (author || compartmentId !== undefined || agentId !== undefined) {
					if (
						(author || userRequest ? leasedScopes(compartmentId ?? null) : closedScopes(compartmentId ?? null)).has(
							runAgentId,
						) ||
						usedSlots(compartmentId ?? null) >= maxPasses()
					)
						throw new AlreadyRunningError();
					return startPass(
						runAgentId,
						mode,
						[runAgentId],
						mode !== "incremental",
						{ compartmentId: compartmentId ?? null, ...(userRequest ? { userRequest } : {}) },
						author,
					);
				}
				if (userRequest) {
					if (leasedScopes(compartmentId ?? null).has(runAgentId) || usedSlots(compartmentId ?? null) >= maxPasses())
						throw new AlreadyRunningError();
					return startPass(runAgentId, mode, [runAgentId], mode !== "incremental", {
						userRequest,
						compartmentId: compartmentId ?? null,
					});
				}
				if (mode !== "incremental") {
					if (usedSlots(compartmentId ?? null) > 0) throw new AlreadyRunningError();
					return startPass(runAgentId, mode, scopes, true);
				}
				return await startAvailablePartitions(runAgentId);
			});
			return await started.passId;
		},

		get running() {
			return runningPasses.size > 0 || admission !== null;
		},

		get activeAgentId() {
			return [...runningPasses][0]?.agentId ?? null;
		},

		get activePasses() {
			return [...runningPasses].map((pass) => ({
				passId: pass.passId,
				agentId: pass.agentId,
				mode: pass.mode,
				scopes: pass.scopes,
				compartmentId: pass.compartmentId,
			}));
		},

		get activePass() {
			if (runningPasses.size === 0 && admission === null) return null;
			if (activeWork === null) {
				const work = (async () => {
					while (runningPasses.size > 0 || admission !== null) {
						const pending = [...runningPasses].map((pass) => pass.settled);
						if (admission !== null) pending.push(admission);
						await Promise.all(pending);
					}
				})().finally(() => {
					if (activeWork === work) activeWork = null;
				});
				activeWork = work;
			}
			return activeWork;
		},
		get scheduler() {
			return scheduler;
		},
		inferenceReady,
	};
}
