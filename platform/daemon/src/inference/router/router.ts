import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { PiAgentRetryPolicy, PiAgentTool } from "../providers/pi-agent-protocol";
import { createHash, randomUUID } from "node:crypto";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type {
	AcpxModelSelection,
	LlmGenerateResult,
	LlmProvider,
	LlmUsage,
	RouteDecision,
	RouteRequest,
	RouterError,
	RouterResult,
	RoutingAccountConfig,
	RoutingConfig,
	RoutingOperationKind,
	RoutingRuntimeSnapshot,
	RoutingRuntimeState,
	RoutingTargetKind,
	RoutingValidationIssue,
} from "@signet/core";
import {
	allTargetRefs,
	attemptAsync,
	isLocalInferenceEndpoint,
	parseRoutingConfig,
	parseRoutingTargetRef,
	resolveAcpxModelSelection,
	resolveRoutingDecision,
	routingTelemetryAttribution,
	validateRoutingReferences,
} from "@signet/core";
import {
	type AccountModelAccess,
	type AccountModelList,
	accountModelAccess,
	accountModelListApplies,
	peekCodexAccountModels,
	refreshCodexAccountModels,
	resetAccountModelCache,
} from "../providers/account-models";
import { isOAuthProvider, resolveOAuthCredential } from "../providers/oauth";
import { type ResolvedInferenceCredential, createRoutingProvider } from "./provider-factory";
import { readRuntimeConfig, type RuntimeConfigSnapshot } from "../../config/memory-config";
import { ownedRuntimeConfig } from "../../config/runtime-config-store";
import { logger } from "../../runtime/logging/logger";
import { createDreamingAcpxMcpConfig } from "../../dreaming/tools/acpx-mcp";
import { bindDreamingPassTools } from "../../dreaming/tools/pass-tools";
import {
	type PiAgentSession,
	PiProviderDeadlineError,
	isPiAgentSessionProvider,
	mapSessionStatsToUsage,
} from "../providers/pi-provider";
import {
	type AcpxHooksMode,
	type LlmProviderStreamEvent,
	type StreamCapableLlmProvider,
	acquireLlmConcurrencyPermit,
	generateWithTracking,
	InferenceRunError,
	SemaphoreTimeoutError,
} from "./provider";
import { getSecret } from "../../secrets/secrets";
import {
	type PipelineCauseFamily,
	normalizePipelineCause,
	pipelineErrorStatus,
} from "../../runtime/logging/pipeline-operation";

const SNAPSHOT_TTL_MS = 15_000;
const OBSERVED_RATE_LIMIT_TTL_MS = 60_000;
const OBSERVED_AUTH_TTL_MS = 5 * 60_000;
const OBSERVED_MISSING_TTL_MS = 60_000;
const OBSERVED_MODEL_REJECTED_TTL_MS = 15 * 60_000;
const RECENT_FAILURE_TTL_MS = 60 * 60_000;
const REDACTED_UPSTREAM_DETAIL = "[redacted upstream detail]";
const BACKGROUND_OPERATIONS = new Set<RoutingOperationKind>(["memory_extraction", "session_synthesis", "repair"]);

function normalizeAttributionValue(value: string | undefined): string | null {
	const trimmed = value?.trim();
	return trimmed ? trimmed : null;
}

export interface BackgroundInferenceQuiescence {
	readonly activeAtStart: number;
	readonly aborted: number;
	readonly remaining: number;
	readonly timedOut: boolean;
}

export interface BackgroundWorkloadDiagnostics {
	readonly active: number;
	readonly agentSessions: number;
	readonly oldestAgeMs: number | null;
	readonly oldestAgentSessionAgeMs: number | null;
	readonly byOperation: Readonly<Partial<Record<RoutingOperationKind, number>>>;
}

export interface InferenceExecutionAttempt {
	readonly targetRef: string;
	readonly ok: boolean;
	readonly durationMs: number;
	readonly error?: string;
	readonly causeFamily?: PipelineCauseFamily;
	readonly usage?: LlmUsage | null;
	readonly account?: string;
	readonly kind?: RoutingTargetKind;
	readonly billedCost?: number | null;
	readonly running?: boolean;
}

export type RoutedInferenceFailureCause = "provider_unavailable" | "internal_error";

export class InferenceExecutionError extends Error {
	readonly causeFamily: RoutedInferenceFailureCause;

	constructor(message: string, causeFamily: RoutedInferenceFailureCause) {
		super(message);
		this.name = "InferenceExecutionError";
		this.causeFamily = causeFamily;
	}
}

export interface InferenceExecutionResult {
	readonly text: string;
	readonly usage: LlmUsage | null;
	readonly decision: RouteDecision;
	readonly attempts: readonly InferenceExecutionAttempt[];
}
export interface AgentModelSelection {
	readonly targetRef: string;
	readonly model: string;
}
export interface AgentModelOption extends AgentModelSelection {
	readonly name: string;
	readonly provider: string;
	readonly account: string;
}

export interface InferenceAgentExecutionResult {
	readonly decision: RouteDecision;
	readonly attempts: readonly InferenceExecutionAttempt[];
	readonly attribution: InferenceExecutionAttribution | null;
}

export type InferenceAgentRunResult =
	| { readonly ok: true; readonly value: InferenceAgentExecutionResult }
	| {
			readonly ok: false;
			readonly error: RouterError;
			readonly attempts: readonly InferenceExecutionAttempt[];
	  };

export interface InferenceExecutionAttribution {
	readonly executor: string;
	readonly provider: string;
	readonly model: string;
	readonly locality: "local" | "remote" | "unknown";
}

export type InferenceStreamEvent =
	| {
			readonly type: "delta";
			readonly text: string;
	  }
	| {
			readonly type: "done";
			readonly text: string;
			readonly usage: LlmUsage | null;
			readonly decision: RouteDecision;
			readonly attempts: readonly InferenceExecutionAttempt[];
	  }
	| {
			readonly type: "error";
			readonly error: string;
			readonly partialText: string;
			readonly decision: RouteDecision;
			readonly attempts: readonly InferenceExecutionAttempt[];
	  }
	| {
			readonly type: "cancelled";
			readonly partialText: string;
			readonly decision: RouteDecision;
			readonly attempts: readonly InferenceExecutionAttempt[];
	  };

export interface InferenceStreamResult {
	readonly decision: RouteDecision;
	readonly stream: ReadableStream<InferenceStreamEvent>;
	cancel(reason?: string): void;
}

export class PiAgentSessionTimeoutError extends Error {
	readonly cleanup: Promise<void>;

	constructor(deadlineMs: number, cleanup: Promise<void>) {
		super(`Agent session exceeded the ${deadlineMs}ms deadline`);
		this.name = "PiAgentSessionTimeoutError";
		this.cleanup = cleanup;
	}
}
export async function promptPiAgentSession(
	session: PiAgentSession,
	prompt: string,
	deadlineMs: number | undefined,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let aborting: Promise<void> | undefined;
	const abort = (): Promise<void> => {
		aborting ??= Promise.resolve().then(() => session.abort());
		return aborting;
	};
	const promptResult = session.prompt(prompt);
	const cleanup = (): Promise<void> =>
		Promise.all([
			promptResult.then(
				() => undefined,
				() => undefined,
			),
			abort().catch(() => {}),
		]).then(() => undefined);
	try {
		if (deadlineMs === undefined) {
			await promptResult;
			return;
		}
		if (deadlineMs <= 0) {
			throw new PiAgentSessionTimeoutError(deadlineMs, cleanup());
		}
		const timedOut = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new PiAgentSessionTimeoutError(deadlineMs, cleanup())), deadlineMs);
		});
		await Promise.race([promptResult, timedOut]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export interface InferenceAccountSummary {
	readonly kind: string;
	readonly providerFamily: string;
	readonly label?: string;
}

export interface InferenceTargetSummary {
	readonly kind: string;
	readonly executor: string;
	readonly account?: string;
	readonly privacy?: string;
	readonly models: Readonly<Record<string, { readonly model: string; readonly label?: string }>>;
	readonly acpx?: {
		readonly agent: string;
		readonly modelSelection: AcpxModelSelection;
	};
}

export interface InferenceStatusSummary {
	readonly enabled: boolean;
	readonly source: RoutingConfig["source"] | "disabled";
	readonly defaultPolicy?: string;
	readonly defaultAgentId: string;
	readonly policies: readonly string[];
	readonly taskClasses: readonly string[];
	readonly targetRefs: readonly string[];
	readonly workloadBindings: {
		readonly default?: string;
		readonly interactive?: string;
		readonly memoryExtraction?: string;
		readonly aggregateRecall?: string;
		readonly repair?: string;
	};
	readonly accounts: Readonly<Record<string, InferenceAccountSummary>>;
	readonly targets: Readonly<Record<string, InferenceTargetSummary>>;
	readonly agents: readonly string[];
	readonly configIssues: readonly RoutingValidationIssue[];
	readonly runtimeSnapshot: RoutingRuntimeSnapshot;
	readonly modelAccess: Readonly<Record<string, AccountModelAccess>>;
	readonly recentFailures: Readonly<Record<string, InferenceTargetFailure>>;
}

export interface InferenceTargetFailure {
	readonly at: string;
	readonly error: string;
}

interface LoadedRoutingConfig {
	readonly config: RoutingConfig;
	readonly signature: string;
	readonly path: string | null;
	readonly configIssues: readonly RoutingValidationIssue[];
}

function attributionForTarget(
	loaded: LoadedRoutingConfig,
	targetId: string,
	modelId: string,
): InferenceExecutionAttribution | null {
	const target = loaded.config.targets[targetId];
	const model = target?.models[modelId];
	if (!target || !model) return null;
	const account = target.account ? loaded.config.accounts[target.account] : undefined;
	const attribution = routingTelemetryAttribution(target, model, account);
	const provider = normalizeAttributionValue(attribution.provider);
	const configuredModel = normalizeAttributionValue(attribution.model);
	if (!provider || !configuredModel) return null;
	return {
		executor: attribution.executor,
		provider,
		model: configuredModel,
		locality: attribution.locality,
	};
}

interface SnapshotCacheEntry {
	readonly signature: string;
	readonly expiresAt: number;
	readonly snapshot: RoutingRuntimeSnapshot;
}

interface ObservedRuntimeOverride {
	readonly state: RoutingRuntimeState;
	readonly expiresAt: number;
	readonly identity: string;
}

interface ObservedFailure {
	readonly at: number;
	readonly error: string;
	readonly identity: string;
}

function normalizePromptPreview(prompt: string): string {
	return prompt.slice(0, 8000);
}

function defaultAgentIdForConfig(config: RoutingConfig): string {
	if (config.agents.default) return "default";
	const ids = Object.keys(config.agents);
	if (ids.length === 1) return ids[0];
	return "default";
}

function formatExecutionError(error: unknown): string {
	return sanitizeErrorText(error instanceof Error ? error.message : String(error));
}

function sanitizeErrorText(value: string): string {
	let next = value.trim();
	const httpDetail = next.match(/^(.*\bHTTP \d{3}:\s*)([\s\S]+)$/);
	if (httpDetail) {
		const prefix = httpDetail[1] ?? "";
		const detail = httpDetail[2] ?? "";
		next = `${prefix}${sanitizeUpstreamDetail(detail)}`;
	}
	return sanitizeInlineSecrets(next);
}

function sanitizeInlineSecrets(value: string): string {
	let next = value;
	next = next.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+\b/gi, "Bearer [redacted]");
	next = next.replace(/([?&](?:api[_-]?key|access[_-]?token|token|session(?:[_-]?ref)?)=)[^&\s]+/gi, "$1[redacted]");
	next = next.replace(
		/((?:api[_-]?key|access[_-]?token|token|session(?:[_-]?ref)?|authorization)\s*["'=:\s]+\s*)(?:"[^"]*"|'[^']*'|[^\s,}]+)/gi,
		"$1[redacted]",
	);
	next = next.replace(/"prompt"\s*:\s*"[^"]*"/gi, '"prompt":"[redacted]"');
	next = next.replace(/"content"\s*:\s*"[^"]*"/gi, '"content":"[redacted]"');
	next = next.replace(/"session(?:[_-]?ref)"\s*:\s*"[^"]*"/gi, '"sessionRef":"[redacted]"');
	next = next.replace(/"authorization"\s*:\s*"[^"]*"/gi, '"authorization":"[redacted]"');
	return next;
}

function sanitizeUpstreamDetail(detail: string): string {
	const trimmed = detail.trim();
	if (trimmed.length === 0) return "";
	if (
		/[{[]/.test(trimmed) &&
		/"prompt"|"content"|"messages"|"api[_-]?key"|"session(?:[_-]?ref)"|Bearer\s+/i.test(trimmed)
	) {
		return REDACTED_UPSTREAM_DETAIL;
	}
	return sanitizeInlineSecrets(trimmed);
}

function isAbortLikeError(error: unknown): boolean {
	return (
		error instanceof PiProviderDeadlineError ||
		error instanceof DOMException ||
		(error instanceof Error &&
			(error.name === "AbortError" ||
				error.message.toLowerCase().includes("aborted") ||
				error.message.toLowerCase().includes("cancelled")))
	);
}

function cloneAttempts(attempts: readonly InferenceExecutionAttempt[]): readonly InferenceExecutionAttempt[] {
	return attempts.map((attempt) => ({ ...attempt }));
}

function credentialFingerprint(credential: ResolvedInferenceCredential | undefined): string | null {
	if (!credential) return null;
	const material = credential.oauthCredentials?.refresh ?? credential.apiKey;
	return createHash("sha256")
		.update(material ?? "")
		.digest("hex");
}

function isRuntimeBlocked(state: RoutingRuntimeState): boolean {
	return (
		!state.available ||
		state.circuitOpen ||
		state.health === "blocked" ||
		state.accountState === "missing" ||
		state.accountState === "expired" ||
		state.accountState === "rate_limited"
	);
}

function servingAccount(
	loaded: LoadedRoutingConfig,
	targetId: string,
): { readonly account?: string; readonly kind?: RoutingTargetKind } {
	const target = loaded.config.targets[targetId];
	if (!target) return {};
	const account = target.account ? loaded.config.accounts[target.account] : undefined;
	const kind = account?.kind ?? target.kind;
	return {
		...(target.account ? { account: target.account } : {}),
		kind: isOAuthBackedAccount(account) ? "subscription_session" : kind,
	};
}

function billedCost(kind: RoutingTargetKind | undefined, usage: LlmUsage | null): number | null {
	if (usage === null) return null;
	return kind === "subscription_session" || kind === "local" ? 0 : usage.totalCost;
}

function isOAuthBackedAccount(account: RoutingAccountConfig | undefined): account is RoutingAccountConfig {
	return (
		account !== undefined &&
		isOAuthProvider(account.providerFamily) &&
		(account.kind === "subscription_session" || !account.credentialRef)
	);
}

function buildPromptFromMessages(messages: ReadonlyArray<{ readonly role: string; readonly content: string }>): string {
	return messages.map((message) => `${message.role.toUpperCase()}:\n${message.content}`).join("\n\n");
}

export class InferenceRouter {
	private configCache: RouterResult<LoadedRoutingConfig> | null = null;
	private configLoad: Promise<RouterResult<LoadedRoutingConfig>> | null = null;
	private configLoadForced = false;
	private configGeneration = 0;
	private configSnapshot: RuntimeConfigSnapshot | undefined;
	private snapshotCache: SnapshotCacheEntry | null = null;
	private readonly snapshotFlights = new Map<string, Promise<RoutingRuntimeSnapshot>>();
	private runtimeCacheGeneration = 0;
	private readonly providerCache = new Map<string, Promise<StreamCapableLlmProvider>>();
	private readonly observedTargetState = new Map<string, ObservedRuntimeOverride>();
	private readonly observedAccountState = new Map<string, ObservedRuntimeOverride>();
	private readonly recentFailures = new Map<string, ObservedFailure>();
	private readonly credentialEpochs = new Map<string, number>();
	private readonly credentialFingerprints = new Map<string, string | null>();
	private credentialEpoch = 0;
	private lastValidationSignature: string | null = null;
	private backgroundAdmissionsOpen = true;
	private readonly activeBackgroundExecutions = new Map<
		number,
		{
			readonly controller: AbortController;
			readonly operation: RoutingOperationKind;
			readonly agentId: string;
			kind: "inference" | "agent" | "pi";
			readonly startedAt: number;
		}
	>();
	private readonly backgroundSettledWaiters = new Set<() => void>();
	private nextBackgroundExecutionId = 1;

	constructor(private readonly agentsDir: string) {}
	async validateConfigReferences(): Promise<void> {
		try {
			const loaded = await this.loadConfig();
			if (!loaded.ok) return;
		} catch (error) {
			logger.error("inference", "Routing config boot validation failed", error as Error);
		}
	}

	resumeBackgroundInference(): void {
		this.backgroundAdmissionsOpen = true;
	}

	async quiesceBackgroundInference(timeoutMs = 5_000): Promise<BackgroundInferenceQuiescence> {
		this.backgroundAdmissionsOpen = false;
		const activeAtStart = this.activeBackgroundExecutions.size;
		for (const execution of this.activeBackgroundExecutions.values()) execution.controller.abort();
		if (this.activeBackgroundExecutions.size === 0) {
			return { activeAtStart, aborted: activeAtStart, remaining: 0, timedOut: false };
		}

		let timeout: ReturnType<typeof setTimeout> | null = null;
		let timedOut = false;
		let settledWaiter: (() => void) | null = null;
		await Promise.race([
			new Promise<void>((resolve) => {
				settledWaiter = resolve;
				this.backgroundSettledWaiters.add(resolve);
			}),
			new Promise<void>((resolve) => {
				timeout = setTimeout(() => {
					timedOut = true;
					resolve();
				}, timeoutMs);
			}),
		]);
		if (timeout) clearTimeout(timeout);
		if (settledWaiter) this.backgroundSettledWaiters.delete(settledWaiter);
		return { activeAtStart, aborted: activeAtStart, remaining: this.activeBackgroundExecutions.size, timedOut };
	}

	private beginBackgroundExecution(
		operation: RoutingOperationKind,
		agentId: string | undefined,
		kind: "inference" | "agent",
	): { readonly id: number; readonly signal: AbortSignal } | null | undefined {
		if (!BACKGROUND_OPERATIONS.has(operation)) return undefined;
		if (!this.backgroundAdmissionsOpen) return null;
		const id = this.nextBackgroundExecutionId++;
		const controller = new AbortController();
		this.activeBackgroundExecutions.set(id, {
			controller,
			operation,
			agentId: agentId?.trim() || "default",
			kind,
			startedAt: Date.now(),
		});
		return { id, signal: controller.signal };
	}

	getBackgroundWorkloadDiagnostics(agentId = "default"): BackgroundWorkloadDiagnostics {
		const byOperation: Partial<Record<RoutingOperationKind, number>> = {};
		const scopedAgentId = agentId.trim() || "default";
		let active = 0;
		let agentSessions = 0;
		let oldestAgeMs: number | null = null;
		let oldestAgentSessionAgeMs: number | null = null;
		const now = Date.now();
		for (const execution of this.activeBackgroundExecutions.values()) {
			if (execution.agentId !== scopedAgentId) continue;
			active += 1;
			byOperation[execution.operation] = (byOperation[execution.operation] ?? 0) + 1;
			const ageMs = Math.max(0, now - execution.startedAt);
			oldestAgeMs = oldestAgeMs === null ? ageMs : Math.max(oldestAgeMs, ageMs);
			if (execution.kind === "pi") {
				agentSessions += 1;
				oldestAgentSessionAgeMs = oldestAgentSessionAgeMs === null ? ageMs : Math.max(oldestAgentSessionAgeMs, ageMs);
			}
		}
		return { active, agentSessions, oldestAgeMs, oldestAgentSessionAgeMs, byOperation };
	}

	private finishBackgroundExecution(id: number | undefined): void {
		if (id === undefined) return;
		this.activeBackgroundExecutions.delete(id);
		if (this.activeBackgroundExecutions.size !== 0) return;
		for (const resolve of this.backgroundSettledWaiters) resolve();
		this.backgroundSettledWaiters.clear();
	}

	private markBackgroundExecutionAsPi(id: number | undefined): void {
		if (id === undefined) return;
		const execution = this.activeBackgroundExecutions.get(id);
		if (execution) execution.kind = "pi";
	}
	invalidateConfig(): void {
		this.configGeneration += 1;
		this.configCache = null;
		this.configLoad = null;
		this.configLoadForced = false;
		this.lastValidationSignature = null;
		this.providerCache.clear();
		this.resetRuntimeCaches();
	}

	private async loadConfig(forceReload = false): Promise<RouterResult<LoadedRoutingConfig>> {
		const snapshot = ownedRuntimeConfig(this.agentsDir);
		if (snapshot !== this.configSnapshot) {
			this.configSnapshot = snapshot;
			this.invalidateConfig();
			this.observedTargetState.clear();
			this.observedAccountState.clear();
		}
		if (forceReload && this.configLoad && this.configLoadForced) return this.configLoad;
		if (forceReload) this.invalidateConfig();
		if (this.configCache) return this.configCache;
		if (this.configLoad) return this.configLoad;

		const generation = this.configGeneration;
		const load = this.readConfigSnapshot();
		const pending = load.then((result) => {
			if (generation === this.configGeneration) this.configCache = result;
			return result;
		});
		const tracked = pending.finally(() => {
			if (this.configLoad !== tracked) return;
			this.configLoad = null;
			this.configLoadForced = false;
		});
		this.configLoad = tracked;
		this.configLoadForced = forceReload;
		return tracked;
	}

	private async readConfigSnapshot(): Promise<RouterResult<LoadedRoutingConfig>> {
		let raw: Record<string, unknown>;
		let path: string | null;
		try {
			const runtime = readRuntimeConfig(this.agentsDir);
			raw = runtime.yaml;
			path = runtime.path ?? null;
		} catch (error) {
			return {
				ok: false,
				error: {
					code: "invalid-config",
					message: `Failed to parse inference config: ${formatExecutionError(error)}`,
				},
			};
		}
		const signature =
			path === null ? "no-config" : `${path}:${createHash("sha256").update(JSON.stringify(raw)).digest("hex")}`;

		const parsed = parseRoutingConfig(raw);
		if (!parsed.ok) {
			this.logConfigError(parsed.error, signature);
			return parsed;
		}

		const configIssues = validateRoutingReferences(parsed.value);
		if (signature !== this.lastValidationSignature) {
			this.logConfigIssues(configIssues, signature);
		}

		return {
			ok: true,
			value: {
				config: parsed.value,
				signature,
				path,
				configIssues,
			},
		};
	}

	private logConfigIssues(issues: readonly RoutingValidationIssue[], signature: string): void {
		this.lastValidationSignature = signature;
		if (issues.length === 0) return;
		for (const issue of issues) {
			const data = { field: issue.field, ref: issue.ref };
			if (issue.severity === "error") {
				logger.error("inference", `Routing config error: ${issue.message}`, undefined, data);
			} else {
				logger.warn("inference", `Routing config warning: ${issue.message}`, data);
			}
		}
	}

	private logConfigError(
		error: { readonly message: string; readonly details?: Readonly<Record<string, unknown>> },
		signature: string,
	): void {
		if (signature === this.lastValidationSignature) return;
		this.lastValidationSignature = signature;
		logger.error(
			"inference",
			`Routing config failed to load: ${error.message}`,
			undefined,
			error.details as Record<string, unknown> | undefined,
		);
	}

	private resetRuntimeCaches(): void {
		this.runtimeCacheGeneration += 1;
		this.snapshotCache = null;
		this.snapshotFlights.clear();
	}

	private pruneObservedState(now = Date.now()): void {
		for (const [targetRef, entry] of this.observedTargetState.entries()) {
			if (entry.expiresAt <= now) this.observedTargetState.delete(targetRef);
		}
		for (const [accountId, entry] of this.observedAccountState.entries()) {
			if (entry.expiresAt <= now) this.observedAccountState.delete(accountId);
		}
	}

	private accountIdentity(config: RoutingConfig, accountId: string): string {
		const account = config.accounts[accountId];
		const epoch = account ? (this.credentialEpochs.get(account.providerFamily) ?? 0) : 0;
		const fingerprint = account ? (this.credentialFingerprints.get(JSON.stringify(account)) ?? null) : null;
		return JSON.stringify([accountId, account ?? null, this.credentialEpoch, epoch, fingerprint]);
	}

	private targetIdentity(config: RoutingConfig, targetRef: string): string | undefined {
		const parsed = parseRoutingTargetRef(targetRef);
		if (!parsed.ok) return undefined;
		const target = config.targets[parsed.value.targetId];
		const model = target?.models[parsed.value.modelId];
		if (!target || !model) return undefined;
		const { models: _models, ...settings } = target;
		const account = target.account ? this.accountIdentity(config, target.account) : this.credentialEpoch;
		return JSON.stringify([targetRef, settings, model, account]);
	}

	private observedRuntimeStateForTarget(
		loaded: LoadedRoutingConfig,
		targetRef: string,
	): RoutingRuntimeState | undefined {
		this.pruneObservedState();
		const direct = this.observedTargetState.get(targetRef);
		if (direct && direct.identity === this.targetIdentity(loaded.config, targetRef)) return direct.state;
		const parsed = parseRoutingTargetRef(targetRef);
		if (!parsed.ok) return undefined;
		const target = loaded.config.targets[parsed.value.targetId];
		if (!target?.account) return undefined;
		const shared = this.observedAccountState.get(target.account);
		if (!shared || shared.identity !== this.accountIdentity(loaded.config, target.account)) return undefined;
		return shared.state;
	}

	private recentFailure(config: RoutingConfig, targetRef: string, since: number): InferenceTargetFailure | undefined {
		const failure = this.recentFailures.get(targetRef);
		if (!failure || failure.at < since || failure.identity !== this.targetIdentity(config, targetRef)) return undefined;
		return { at: new Date(failure.at).toISOString(), error: failure.error };
	}

	private clearObservedRuntimeState(loaded: LoadedRoutingConfig, targetRef: string): void {
		this.recentFailures.delete(targetRef);
		let changed = this.observedTargetState.delete(targetRef);
		const parsed = parseRoutingTargetRef(targetRef);
		if (!parsed.ok) {
			if (changed) this.resetRuntimeCaches();
			return;
		}
		const target = loaded.config.targets[parsed.value.targetId];
		if (target?.account) {
			changed = this.observedAccountState.delete(target.account) || changed;
		}
		if (changed) this.resetRuntimeCaches();
	}

	private classifyObservedFailure(
		message: string,
		hasAccount: boolean,
		status: number | undefined,
	): { readonly state: RoutingRuntimeState; readonly ttlMs: number; readonly scope: "target" | "account" } | null {
		const lower = message.toLowerCase();
		if (
			status === 429 ||
			status === 402 ||
			lower.includes("http 429") ||
			lower.includes("rate limit") ||
			lower.includes("rate-limit") ||
			lower.includes("too many requests") ||
			lower.includes("quota") ||
			lower.includes("usage limit") ||
			lower.includes("http 402") ||
			lower.includes("payment required") ||
			lower.includes("insufficient credit") ||
			lower.includes("insufficient credits") ||
			lower.includes("credit balance") ||
			lower.includes("billing") ||
			lower.includes("balance")
		) {
			return {
				state: {
					available: false,
					health: "degraded",
					circuitOpen: false,
					accountState: "rate_limited",
					unavailableReason: message,
				},
				ttlMs: OBSERVED_RATE_LIMIT_TTL_MS,
				scope: hasAccount ? "account" : "target",
			};
		}
		if (
			status === 401 ||
			status === 403 ||
			lower.includes("http 401") ||
			lower.includes("http 403") ||
			lower.includes("unauthorized") ||
			lower.includes("forbidden") ||
			lower.includes("invalid api key") ||
			lower.includes("invalid key") ||
			lower.includes("expired session") ||
			lower.includes("authentication") ||
			lower.includes("auth failed")
		) {
			return {
				state: {
					available: false,
					health: "blocked",
					circuitOpen: false,
					accountState: "expired",
					unavailableReason: message,
				},
				ttlMs: OBSERVED_AUTH_TTL_MS,
				scope: hasAccount ? "account" : "target",
			};
		}
		if (
			lower.includes("model is not supported") ||
			lower.includes("model_not_found") ||
			(lower.includes("model") && lower.includes("does not exist"))
		) {
			return {
				state: {
					available: false,
					health: "blocked",
					circuitOpen: false,
					accountState: "ready",
					unavailableReason: message,
				},
				ttlMs: OBSERVED_MODEL_REJECTED_TTL_MS,
				scope: "target",
			};
		}
		if (lower.includes("missing credential") || lower.includes("api key") || lower.includes("credential")) {
			return {
				state: {
					available: false,
					health: "blocked",
					circuitOpen: false,
					accountState: "missing",
					unavailableReason: message,
				},
				ttlMs: OBSERVED_MISSING_TTL_MS,
				scope: hasAccount ? "account" : "target",
			};
		}
		return null;
	}

	private observeExecutionFailure(
		loaded: LoadedRoutingConfig,
		targetRef: string,
		message: string,
		error: unknown,
	): void {
		const identity = this.targetIdentity(loaded.config, targetRef);
		if (!identity) return;
		if (!isAbortLikeError(error)) {
			this.recentFailures.set(targetRef, { at: Date.now(), error: message.slice(0, 500), identity });
		}
		const parsed = parseRoutingTargetRef(targetRef);
		if (!parsed.ok) return;
		const target = loaded.config.targets[parsed.value.targetId];
		if (!target) return;
		const classified = this.classifyObservedFailure(message, Boolean(target.account), pipelineErrorStatus(error));
		if (!classified) return;
		const expiresAt = Date.now() + classified.ttlMs;
		if (classified.scope === "account" && target.account) {
			this.observedAccountState.set(target.account, {
				state: classified.state,
				expiresAt,
				identity: this.accountIdentity(loaded.config, target.account),
			});
		} else {
			this.observedTargetState.set(targetRef, { state: classified.state, expiresAt, identity });
		}
		this.resetRuntimeCaches();
	}

	async hasExplicitRouting(): Promise<boolean> {
		const loaded = await this.loadConfig();
		return loaded.ok && loaded.value.config.source === "explicit" && loaded.value.config.enabled;
	}

	async hasWorkload(operation: RoutingOperationKind): Promise<boolean> {
		const loaded = await this.loadConfig();
		if (!loaded.ok || !loaded.value.config.enabled) return false;
		const config = loaded.value.config;
		switch (operation) {
			case "memory_extraction":
				return Boolean(config.workloads?.memoryExtraction ?? config.workloads?.default ?? config.defaultPolicy);
			case "session_synthesis":
				return Boolean(config.workloads?.memoryExtraction ?? config.workloads?.default ?? config.defaultPolicy);
			case "repair":
				return Boolean(
					config.workloads?.repair ??
						config.workloads?.memoryExtraction ??
						config.workloads?.default ??
						config.defaultPolicy,
				);
			case "default":
				return Boolean(config.workloads?.default ?? config.defaultPolicy);
			default:
				return Boolean(config.workloads?.interactive ?? config.workloads?.default ?? config.defaultPolicy);
		}
	}

	private async resolveCredential(
		account: RoutingAccountConfig | undefined,
	): Promise<ResolvedInferenceCredential | undefined> {
		const credential = await this.readCredential(account);
		if (account) this.credentialFingerprints.set(JSON.stringify(account), credentialFingerprint(credential));
		return credential;
	}

	private async readCredential(
		account: RoutingAccountConfig | undefined,
	): Promise<ResolvedInferenceCredential | undefined> {
		if (isOAuthBackedAccount(account)) {
			const oauth = await resolveOAuthCredential(account.providerFamily);
			if (oauth) return { apiKey: oauth.apiKey, oauthCredentials: oauth.credentials };
		}
		const credentialRef = account?.credentialRef;
		if (!credentialRef) return undefined;
		const envValue = process.env[credentialRef];
		if (typeof envValue === "string" && envValue.trim().length > 0) {
			return { apiKey: envValue.trim() };
		}
		try {
			return { apiKey: await getSecret(credentialRef) };
		} catch {
			return undefined;
		}
	}

	private async createProvider(
		loaded: LoadedRoutingConfig,
		targetId: string,
		modelId: string,
		acpxHooks?: AcpxHooksMode,
		acpxExtraArgs?: readonly string[],
		transient = false,
	): Promise<StreamCapableLlmProvider> {
		const cacheKey = `${loaded.signature}:${targetId}/${modelId}:${acpxHooks ?? "configured-hooks"}`;
		const target = loaded.config.targets[targetId];
		const account = target?.account ? loaded.config.accounts[target.account] : undefined;
		const oauthBacked = isOAuthBackedAccount(account);
		if (!oauthBacked && !acpxExtraArgs && !transient) {
			const cached = this.providerCache.get(cacheKey);
			if (cached) return cached;
		}

		const build = (async (): Promise<StreamCapableLlmProvider> => {
			return createRoutingProvider({
				config: loaded.config,
				targetId,
				modelId,
				acpxHooks,
				acpxExtraArgs,
				resolveCredential: (candidateAccount) => this.resolveCredential(candidateAccount),
			});
		})();

		if (!oauthBacked && !acpxExtraArgs && !transient) this.providerCache.set(cacheKey, build);
		return build;
	}

	private async runtimeStateForTarget(loaded: LoadedRoutingConfig, targetRef: string): Promise<RoutingRuntimeState> {
		const parsed = parseRoutingTargetRef(targetRef);
		if (!parsed.ok) {
			return {
				available: false,
				health: "blocked",
				circuitOpen: false,
				accountState: "missing",
				unavailableReason: parsed.error.message,
			};
		}
		const target = loaded.config.targets[parsed.value.targetId];
		const model = target?.models[parsed.value.modelId];
		if (!target || !model) {
			return {
				available: false,
				health: "blocked",
				circuitOpen: false,
				accountState: "missing",
				unavailableReason: "target not found",
			};
		}
		const account = target.account ? loaded.config.accounts[target.account] : undefined;
		const oauthCredentialAccount = isOAuthBackedAccount(account);
		const needsCredential =
			oauthCredentialAccount ||
			target.executor === "anthropic" ||
			target.executor === "openrouter" ||
			(target.executor === "openai-compatible" && !isLocalInferenceEndpoint(target.endpoint));
		if (target.account && !account) {
			return {
				available: false,
				health: "blocked",
				circuitOpen: false,
				accountState: "missing",
				unavailableReason: `account ${target.account} not found`,
			};
		}
		let credential: ResolvedInferenceCredential | undefined;
		let credentialError: unknown;
		if (account || needsCredential) {
			try {
				credential = await this.resolveCredential(account);
			} catch (error) {
				credentialError = error;
			}
		}
		const observed = this.observedRuntimeStateForTarget(loaded, targetRef);
		if (observed) return observed;
		try {
			if (needsCredential) {
				if (credentialError !== undefined) throw credentialError;
				if (!credential) {
					return {
						available: false,
						health: "blocked",
						circuitOpen: false,
						accountState: target.kind === "subscription_session" ? "expired" : "missing",
						unavailableReason: `missing credential${target.account ? ` for ${target.account}` : ""}`,
					};
				}
			}
			const provider = await this.createProvider(loaded, parsed.value.targetId, parsed.value.modelId);
			const available = await provider.available();
			return {
				available,
				health: available ? "healthy" : "blocked",
				circuitOpen: false,
				accountState: available ? "ready" : target.kind === "subscription_session" ? "expired" : "unknown",
				...(available ? {} : { unavailableReason: "executor unavailable" }),
			};
		} catch (error) {
			return {
				available: false,
				health: "blocked",
				circuitOpen: false,
				accountState: "unknown",
				unavailableReason: formatExecutionError(error),
			};
		}
	}

	invalidateCredentialState(providerFamily?: string): void {
		resetAccountModelCache();
		if (providerFamily) this.credentialEpochs.set(providerFamily, (this.credentialEpochs.get(providerFamily) ?? 0) + 1);
		else this.credentialEpoch += 1;
		this.providerCache.clear();
		this.resetRuntimeCaches();
	}

	private async runtimeSnapshot(loaded: LoadedRoutingConfig, refresh = false): Promise<RoutingRuntimeSnapshot> {
		if (
			!refresh &&
			this.snapshotCache &&
			this.snapshotCache.signature === loaded.signature &&
			this.snapshotCache.expiresAt > Date.now()
		) {
			return this.snapshotCache.snapshot;
		}

		const existingFlight = this.snapshotFlights.get(loaded.signature);
		if (existingFlight) return existingFlight;

		const generation = this.runtimeCacheGeneration;
		const build = (async (): Promise<RoutingRuntimeSnapshot> => {
			const entries = await Promise.all(
				allTargetRefs(loaded.config).map(async (targetRef) => {
					const state = await this.runtimeStateForTarget(loaded, targetRef);
					return [targetRef, state] as const;
				}),
			);
			const snapshot: RoutingRuntimeSnapshot = {
				targets: Object.fromEntries(entries),
			};
			if (generation === this.runtimeCacheGeneration) {
				this.snapshotCache = {
					signature: loaded.signature,
					expiresAt: Date.now() + SNAPSHOT_TTL_MS,
					snapshot,
				};
			}
			return snapshot;
		})();
		this.snapshotFlights.set(loaded.signature, build);
		const clearFlight = (): void => {
			if (this.snapshotFlights.get(loaded.signature) === build) {
				this.snapshotFlights.delete(loaded.signature);
			}
		};
		void build.then(clearFlight, clearFlight);
		return build;
	}

	async explain(request: RouteRequest, refresh = false): Promise<RouterResult<RouteDecision>> {
		const loaded = await this.loadConfig(refresh);
		if (!loaded.ok) return loaded;
		const snapshot = await this.runtimeSnapshot(loaded.value, refresh);
		return resolveRoutingDecision(
			loaded.value.config,
			{
				...request,
				agentId: request.agentId ?? defaultAgentIdForConfig(loaded.value.config),
			},
			snapshot,
		);
	}

	async execute(
		request: RouteRequest,
		prompt: string,
		opts?: {
			readonly timeoutMs?: number;
			readonly maxTokens?: number;
			readonly refresh?: boolean;
			readonly acpxHooks?: AcpxHooksMode;
			readonly signal?: AbortSignal;
			readonly abortSignal?: AbortSignal;
			readonly sessionId?: string;
		},
	): Promise<RouterResult<InferenceExecutionResult>> {
		const background = this.beginBackgroundExecution(request.operation, request.agentId, "inference");
		if (background === null) {
			return {
				ok: false,
				error: { code: "execution-failed", message: "Background inference is paused." },
			};
		}
		const callerSignal = opts?.signal ?? opts?.abortSignal;
		const signal = background
			? callerSignal
				? AbortSignal.any([background.signal, callerSignal])
				: background.signal
			: callerSignal;
		try {
			return await this.executeRouted(request, prompt, { ...opts, signal });
		} finally {
			this.finishBackgroundExecution(background?.id);
		}
	}
	async agentModels(agentId: string): Promise<RouterResult<readonly AgentModelOption[]>> {
		const loaded = await this.loadConfig(false);
		if (!loaded.ok) return loaded;
		const targetRefs = allTargetRefs(loaded.value.config);
		const runtimeSnapshot: RoutingRuntimeSnapshot = {
			targets: Object.fromEntries(
				targetRefs.map((targetRef) => [
					targetRef,
					{ available: true, health: "healthy", circuitOpen: false, accountState: "ready" },
				]),
			),
		};
		const selectableTargetRefs = new Set(
			targetRefs.filter((targetRef) => {
				const decision = resolveRoutingDecision(
					loaded.value.config,
					{ agentId, operation: "interactive", explicitTargets: [targetRef], requireTools: true },
					runtimeSnapshot,
				);
				return decision.ok && decision.value.targetRef === targetRef;
			}),
		);
		const models: AgentModelOption[] = [];
		const connections = new Set<string>();
		for (const [targetId, target] of Object.entries(loaded.value.config.targets)) {
			if (target.executor === "acpx" || !target.account) continue;
			const slot = Object.entries(target.models).find(
				([modelId, model]) => model.toolUse !== false && selectableTargetRefs.has(`${targetId}/${modelId}`),
			);
			if (!slot) continue;
			const connection = `${target.account}:${target.executor}:${target.endpoint ?? ""}`;
			if (connections.has(connection)) continue;
			const account = loaded.value.config.accounts[target.account];
			if (!account || !(await this.resolveCredential(account))) continue;
			const provider = getBuiltinProviders().find((id) => id === account.providerFamily);
			if (!provider) continue;
			connections.add(connection);
			for (const model of getBuiltinModels(provider).filter((candidate) => candidate.input.includes("text"))) {
				models.push({
					targetRef: `${targetId}/${slot[0]}`,
					model: model.id,
					name: model.name,
					provider,
					account: account.label ?? target.account,
				});
			}
		}
		return { ok: true, value: models };
	}

	async runAgent(
		request: RouteRequest,
		prompt: string,
		tools: readonly PiAgentTool[],
		opts?: {
			readonly timeoutMs?: number;
			readonly maxTokens?: number;
			readonly refresh?: boolean;
			readonly modelSelection?: AgentModelSelection;
			readonly persistentSessionKey?: string;
			readonly continuationPrompt?: string;
			readonly systemPrompt?: string;
			readonly retry?: PiAgentRetryPolicy;
			readonly signal?: AbortSignal;
			readonly onEvent?: (event: AgentSessionEvent) => void;
			readonly onUsage?: (attempts: readonly InferenceExecutionAttempt[]) => void;
			readonly onSessionInfo?: (info: {
				readonly sessionId?: string;
				readonly model?: string;
				readonly systemPrompt?: string;
			}) => void;
			readonly acpxMcp?: {
				readonly agentId: string;
				readonly passId: string;
				readonly daemonUrl: string;
				readonly authorizationToken?: string;
			};
		},
	): Promise<InferenceAgentRunResult> {
		const attempts: InferenceExecutionAttempt[] = [];
		const fail = (error: RouterError): InferenceAgentRunResult => ({ ok: false, error, attempts });
		const background = this.beginBackgroundExecution(request.operation, request.agentId, "agent");
		if (background === null) {
			return fail({ code: "execution-failed", message: "Background inference is paused." });
		}
		const backgroundExecutionId = background?.id;
		const callerSignal = opts?.signal;
		const signal = background
			? callerSignal
				? AbortSignal.any([background.signal, callerSignal])
				: background.signal
			: callerSignal;
		try {
			let loaded = await this.loadConfig(opts?.refresh ?? false);
			if (!loaded.ok) return fail(loaded.error);
			const selection = opts?.modelSelection;
			if (selection) {
				const available = await this.agentModels(request.agentId ?? defaultAgentIdForConfig(loaded.value.config));
				if (!available.ok) return fail(available.error);
				if (
					!available.value.some(
						(option) => option.targetRef === selection.targetRef && option.model === selection.model,
					)
				) {
					return fail({
						code: "execution-failed",
						message: "Selected model is not available through a connected Signet account.",
					});
				}
			}
			let decision = await this.explain(
				selection ? { ...request, explicitTargets: [selection.targetRef] } : request,
				false,
			);
			if (!decision.ok) return fail(decision.error);
			if (selection) {
				if (decision.value.targetRef !== selection.targetRef)
					return fail({ code: "execution-failed", message: "Selected model route was not admitted." });
				const parsed = parseRoutingTargetRef(selection.targetRef);
				if (!parsed.ok) return fail(parsed.error);
				const target = loaded.value.config.targets[parsed.value.targetId];
				const slot = target?.models[parsed.value.modelId];
				if (!target || !slot)
					return fail({ code: "execution-failed", message: "Selected model target is unavailable." });
				loaded = {
					ok: true,
					value: {
						...loaded.value,
						config: {
							...loaded.value.config,
							targets: {
								...loaded.value.config.targets,
								[parsed.value.targetId]: {
									...target,
									models: {
										...target.models,
										[parsed.value.modelId]: {
											...slot,
											model: selection.model,
											label: selection.model,
											contextWindow: undefined,
										},
									},
								},
							},
						},
					},
				};
				decision = { ok: true, value: { ...decision.value, fallbackTargetRefs: [] } };
			}
			for (const targetRef of [decision.value.targetRef, ...decision.value.fallbackTargetRefs]) {
				if (signal?.aborted) break;
				const parsed = parseRoutingTargetRef(targetRef);
				if (!parsed.ok) {
					attempts.push({ targetRef, ok: false, durationMs: 0, error: parsed.error.message });
					continue;
				}
				const startedAt = Date.now();
				const serving = servingAccount(loaded.value, parsed.value.targetId);
				let sessionUsage: LlmUsage | null = null;
				let mcpConfig: ReturnType<typeof createDreamingAcpxMcpConfig> | undefined;
				let releasePassTools: (() => Promise<void>) | undefined;
				try {
					const target = loaded.value.config.targets[parsed.value.targetId];
					if (target?.executor === "acpx") {
						if (!opts?.acpxMcp) {
							throw new Error("ACPX agent target requires the scoped Signet MCP binding");
						}
						mcpConfig = createDreamingAcpxMcpConfig(opts.acpxMcp);
						releasePassTools = bindDreamingPassTools({
							passId: opts.acpxMcp.passId,
							agentId: opts.acpxMcp.agentId,
							tools,
						});
					}
					const provider = await this.createProvider(
						loaded.value,
						parsed.value.targetId,
						parsed.value.modelId,
						undefined,
						mcpConfig ? ["--mcp-config", mcpConfig.path] : undefined,
						Boolean(selection),
					);
					if (!isPiAgentSessionProvider(provider)) {
						if (opts?.persistentSessionKey) throw new Error("Persistent dashboard chat requires a Pi agent target");
						const call = { timeoutMs: opts?.timeoutMs, maxTokens: opts?.maxTokens };
						const generated = provider.generateWithUsage
							? await provider.generateWithUsage(prompt, call)
							: { text: await provider.generate(prompt, call), usage: null };
						if (!generated.text.trim()) throw new Error("ACPX agent returned no completion");
						this.clearObservedRuntimeState(loaded.value, targetRef);
						attempts.push({
							targetRef,
							...serving,
							ok: true,
							durationMs: Date.now() - startedAt,
							usage: generated.usage,
							billedCost: billedCost(serving.kind, generated.usage),
						});
						return {
							ok: true,
							value: {
								decision: decision.value,
								attempts,
								attribution: attributionForTarget(loaded.value, parsed.value.targetId, parsed.value.modelId),
							},
						};
					}
					this.markBackgroundExecutionAsPi(backgroundExecutionId);
					const deadlineMs = opts?.timeoutMs ?? provider.agentSessionTimeoutMs;
					const deadline = deadlineMs > 0 ? performance.now() + deadlineMs : undefined;
					const remainingBeforePermit = deadline === undefined ? undefined : deadline - performance.now();
					if (remainingBeforePermit !== undefined && remainingBeforePermit <= 0) {
						throw new PiAgentSessionTimeoutError(deadlineMs, Promise.resolve());
					}
					let release: (() => void) | undefined;
					try {
						release = await acquireLlmConcurrencyPermit(remainingBeforePermit, "pi-agent", signal);
					} catch (error) {
						if (error instanceof SemaphoreTimeoutError) {
							throw new PiAgentSessionTimeoutError(deadlineMs, Promise.resolve());
						}
						throw error;
					}
					let session: PiAgentSession | undefined;
					let unsubscribeSessionEvents: (() => void) | undefined;
					let unsubscribeUsage: (() => void) | undefined;
					const remainingBeforeInitialization = deadline === undefined ? undefined : deadline - performance.now();
					const initializationController = new AbortController();
					let initializationTimer: ReturnType<typeof setTimeout> | undefined;
					let initializationTimedOut = false;
					let initializationTimeout: PiAgentSessionTimeoutError | undefined;
					const abortInitialization = (): void => {
						initializationTimedOut = true;
						initializationTimeout = new PiAgentSessionTimeoutError(deadlineMs, Promise.resolve());
						initializationController.abort(initializationTimeout);
					};
					if (remainingBeforeInitialization !== undefined && remainingBeforeInitialization <= 0) {
						abortInitialization();
					} else if (remainingBeforeInitialization !== undefined) {
						initializationTimer = setTimeout(() => {
							abortInitialization();
						}, remainingBeforeInitialization);
					}
					try {
						try {
							session = await provider.createAgentSession(tools, {
								maxTokens: opts?.maxTokens,
								signal: signal
									? AbortSignal.any([initializationController.signal, signal])
									: initializationController.signal,
								systemPrompt: opts?.systemPrompt,
								persistentSessionKey: opts?.persistentSessionKey,
								continuationPrompt: opts?.continuationPrompt,
								...(opts?.retry ? { retry: opts.retry } : {}),
							});
						} catch (error) {
							if (initializationTimedOut) {
								throw initializationTimeout ?? new PiAgentSessionTimeoutError(deadlineMs, Promise.resolve());
							}
							throw error;
						}
						if (initializationTimedOut)
							throw initializationTimeout ?? new PiAgentSessionTimeoutError(deadlineMs, Promise.resolve());
						if (initializationTimer) clearTimeout(initializationTimer);
						initializationTimer = undefined;
						if (opts?.onSessionInfo) {
							try {
								opts.onSessionInfo({
									sessionId: session.getSessionId?.(),
									model: session.getModelName?.(),
									systemPrompt: session.getSystemPrompt?.(),
								});
							} catch {}
						}
						if (opts?.onEvent && session.subscribe) {
							try {
								unsubscribeSessionEvents = session.subscribe(opts.onEvent);
							} catch {}
						}
						const onUsage = opts?.onUsage;
						const active = session;
						if (onUsage && active.subscribeUsage) {
							unsubscribeUsage = active.subscribeUsage(() => {
								const usage = mapSessionStatsToUsage(
									active.getStats(),
									Date.now() - startedAt,
									provider.accountingProvenance ?? "unavailable",
									active.getRequestUsages(),
								);
								onUsage([
									...attempts,
									{
										targetRef,
										...serving,
										ok: false,
										running: true,
										durationMs: Date.now() - startedAt,
										usage,
										billedCost: billedCost(serving.kind, usage),
									},
								]);
							});
						}
						const remainingMs = deadline === undefined ? undefined : deadline - performance.now();
						if (remainingMs !== undefined && remainingMs <= 0) {
							throw new PiAgentSessionTimeoutError(deadlineMs, Promise.resolve());
						}
						try {
							const cancel = () => {
								void session?.abort();
							};
							signal?.addEventListener("abort", cancel, { once: true });
							try {
								if (signal?.aborted) throw new Error("Agent request cancelled");
								await promptPiAgentSession(session, prompt, remainingMs);
							} finally {
								signal?.removeEventListener("abort", cancel);
							}
						} catch (error) {
							if (error instanceof PiAgentSessionTimeoutError) await error.cleanup;
							throw error;
						}
						const failure = session.getFailureMessage();
						if (failure) throw new Error(failure);
					} finally {
						if (initializationTimer) clearTimeout(initializationTimer);
						try {
							unsubscribeSessionEvents?.();
							unsubscribeUsage?.();
						} finally {
							unsubscribeSessionEvents = undefined;
							unsubscribeUsage = undefined;
						}
						try {
							if (session)
								sessionUsage = mapSessionStatsToUsage(
									session.getStats(),
									Date.now() - startedAt,
									provider.accountingProvenance ?? "unavailable",
									session.getRequestUsages(),
								);
						} finally {
							try {
								await session?.dispose();
							} finally {
								release?.();
							}
						}
					}
					this.clearObservedRuntimeState(loaded.value, targetRef);
					attempts.push({
						targetRef,
						...serving,
						ok: true,
						durationMs: Date.now() - startedAt,
						usage: sessionUsage,
						billedCost: billedCost(serving.kind, sessionUsage),
					});
					return {
						ok: true,
						value: {
							decision: decision.value,
							attempts,
							attribution: attributionForTarget(loaded.value, parsed.value.targetId, parsed.value.modelId),
						},
					};
				} catch (error) {
					const message = formatExecutionError(error);
					logger.warn("inference", `Inference agent target ${targetRef} failed`, {
						targetRef,
						error: message.slice(0, 200),
					});
					this.observeExecutionFailure(loaded.value, targetRef, message, error);
					const usage = error instanceof InferenceRunError ? error.usage : sessionUsage;
					attempts.push({
						targetRef,
						...serving,
						ok: false,
						durationMs: Date.now() - startedAt,
						error: message,
						usage,
						billedCost: billedCost(serving.kind, usage),
					});
					if (error instanceof PiAgentSessionTimeoutError || error instanceof PiProviderDeadlineError) break;
				} finally {
					if (releasePassTools) await releasePassTools();
					mcpConfig?.dispose();
				}
			}
			return fail({ code: "execution-failed", message: "All routed agent targets failed.", details: { attempts } });
		} finally {
			this.finishBackgroundExecution(backgroundExecutionId);
		}
	}

	private async executeRouted(
		request: RouteRequest,
		prompt: string,
		opts?: {
			readonly timeoutMs?: number;
			readonly maxTokens?: number;
			readonly refresh?: boolean;
			readonly acpxHooks?: AcpxHooksMode;
			readonly signal?: AbortSignal;
			readonly sessionId?: string;
		},
	): Promise<RouterResult<InferenceExecutionResult>> {
		const loaded = await this.loadConfig(opts?.refresh ?? false);
		if (!loaded.ok) return loaded;
		const decision = await this.explain(request, false);
		if (!decision.ok) return decision;
		const attempts: InferenceExecutionAttempt[] = [];
		const sessionId = opts?.sessionId ?? randomUUID();
		for (const targetRef of [decision.value.targetRef, ...decision.value.fallbackTargetRefs]) {
			if (opts?.signal?.aborted) break;
			const parsed = parseRoutingTargetRef(targetRef);
			if (!parsed.ok) {
				attempts.push({
					targetRef,
					ok: false,
					durationMs: 0,
					error: parsed.error.message,
				});
				continue;
			}
			const startedAt = Date.now();
			const observed = this.observedRuntimeStateForTarget(loaded.value, targetRef);
			if (observed && isRuntimeBlocked(observed)) {
				const reason = observed.unavailableReason ?? `account state ${observed.accountState}`;
				attempts.push({
					targetRef,
					ok: false,
					durationMs: 0,
					error: reason,
					causeFamily: normalizePipelineCause(reason),
				});
				continue;
			}
			try {
				const provider = await this.createProvider(
					loaded.value,
					parsed.value.targetId,
					parsed.value.modelId,
					opts?.acpxHooks,
				);
				const result = await generateWithTracking(provider, prompt, {
					timeoutMs: opts?.timeoutMs,
					maxTokens: opts?.maxTokens,
					signal: opts?.signal,
					sessionId,
					reasoning: request.operation === "aggregate_recall" ? false : undefined,
				});
				this.clearObservedRuntimeState(loaded.value, targetRef);
				attempts.push({
					targetRef,
					ok: true,
					durationMs: Date.now() - startedAt,
					usage: result.usage,
				});
				return {
					ok: true,
					value: {
						text: result.text,
						usage: result.usage,
						decision: decision.value,
						attempts,
					},
				};
			} catch (error) {
				const message = formatExecutionError(error);
				const causeFamily = normalizePipelineCause(error);
				logger.warn("inference", `Inference target ${targetRef} failed`, {
					targetRef,
					error: message.slice(0, 200),
				});
				this.observeExecutionFailure(loaded.value, targetRef, message, error);
				attempts.push({
					targetRef,
					ok: false,
					durationMs: Date.now() - startedAt,
					error: message,
					causeFamily,
				});
				if (opts?.signal?.aborted || error instanceof PiProviderDeadlineError) break;
			}
		}
		const causeFamily: RoutedInferenceFailureCause = attempts.some(
			(attempt) => attempt.causeFamily === "provider_unavailable",
		)
			? "provider_unavailable"
			: "internal_error";
		return {
			ok: false,
			error: {
				code: "execution-failed",
				message: "All routed targets failed.",
				details: { attempts, causeFamily },
			},
		};
	}

	async stream(
		request: RouteRequest,
		prompt: string,
		opts?: {
			readonly timeoutMs?: number;
			readonly maxTokens?: number;
			readonly refresh?: boolean;
			readonly abortSignal?: AbortSignal;
			readonly sessionId?: string;
		},
	): Promise<RouterResult<InferenceStreamResult>> {
		const loaded = await this.loadConfig(opts?.refresh ?? false);
		if (!loaded.ok) return loaded;
		const decision = await this.explain(
			{
				...request,
				requireStreaming: true,
			},
			false,
		);
		if (!decision.ok) return decision;

		const attempts: InferenceExecutionAttempt[] = [];
		const sessionId = opts?.sessionId ?? randomUUID();
		for (const targetRef of [decision.value.targetRef, ...decision.value.fallbackTargetRefs]) {
			const parsed = parseRoutingTargetRef(targetRef);
			if (!parsed.ok) {
				attempts.push({
					targetRef,
					ok: false,
					durationMs: 0,
					error: parsed.error.message,
				});
				continue;
			}

			const startedAt = Date.now();
			const observed = this.observedRuntimeStateForTarget(loaded.value, targetRef);
			if (observed && isRuntimeBlocked(observed)) {
				attempts.push({
					targetRef,
					ok: false,
					durationMs: 0,
					error: observed.unavailableReason ?? `account state ${observed.accountState}`,
				});
				continue;
			}
			try {
				const provider = await this.createProvider(loaded.value, parsed.value.targetId, parsed.value.modelId);
				if (!provider.streamWithUsage) {
					attempts.push({
						targetRef,
						ok: false,
						durationMs: Date.now() - startedAt,
						error: "target does not support streaming execution",
					});
					continue;
				}

				const upstream = await provider.streamWithUsage(prompt, {
					timeoutMs: opts?.timeoutMs,
					maxTokens: opts?.maxTokens,
					abortSignal: opts?.abortSignal,
					sessionId,
					reasoning: request.operation === "aggregate_recall" ? false : undefined,
				});

				const router = this;
				const stream = new ReadableStream<InferenceStreamEvent>({
					start(controller) {
						let partialText = "";
						let finished = false;
						const reader = upstream.stream.getReader();

						const closeWith = (event: InferenceStreamEvent): void => {
							if (finished) return;
							finished = true;
							controller.enqueue(event);
							controller.close();
						};

						const failAttempt = (error: string): void => {
							attempts.push({
								targetRef,
								ok: false,
								durationMs: Date.now() - startedAt,
								error,
							});
						};

						const pump = async (): Promise<void> => {
							try {
								while (true) {
									const next = await reader.read();
									if (next.done) {
										router.clearObservedRuntimeState(loaded.value, targetRef);
										attempts.push({
											targetRef,
											ok: true,
											durationMs: Date.now() - startedAt,
											usage: null,
										});
										closeWith({
											type: "done",
											text: partialText,
											usage: null,
											decision: decision.value,
											attempts: cloneAttempts(attempts),
										});
										return;
									}

									const event = next.value as LlmProviderStreamEvent;
									if (event.type === "text-delta") {
										partialText += event.text;
										controller.enqueue({ type: "delta", text: event.text });
										continue;
									}

									router.clearObservedRuntimeState(loaded.value, targetRef);
									attempts.push({
										targetRef,
										ok: true,
										durationMs: Date.now() - startedAt,
										usage: event.usage,
									});
									closeWith({
										type: "done",
										text: event.text,
										usage: event.usage,
										decision: decision.value,
										attempts: cloneAttempts(attempts),
									});
									return;
								}
							} catch (error) {
								const message = formatExecutionError(error);
								if (isAbortLikeError(error) || opts?.abortSignal?.aborted) {
									failAttempt(message || "stream cancelled");
									closeWith({
										type: "cancelled",
										partialText,
										decision: decision.value,
										attempts: cloneAttempts(attempts),
									});
									return;
								}

								logger.warn("inference", `Inference target ${targetRef} stream failed`, {
									targetRef,
									error: message.slice(0, 200),
								});
								router.observeExecutionFailure(loaded.value, targetRef, message, error);
								failAttempt(message);
								closeWith({
									type: "error",
									error: message,
									partialText,
									decision: decision.value,
									attempts: cloneAttempts(attempts),
								});
							} finally {
								reader.releaseLock();
							}
						};

						void pump();
					},
					cancel(reason) {
						upstream.cancel(typeof reason === "string" ? reason : "client disconnected");
					},
				});

				return {
					ok: true,
					value: {
						decision: decision.value,
						stream,
						cancel(reason?: string) {
							upstream.cancel(reason);
						},
					},
				};
			} catch (error) {
				const message = formatExecutionError(error);
				logger.warn("inference", `Inference target ${targetRef} failed to start stream`, {
					targetRef,
					error: message.slice(0, 200),
				});
				this.observeExecutionFailure(loaded.value, targetRef, message, error);
				attempts.push({
					targetRef,
					ok: false,
					durationMs: Date.now() - startedAt,
					error: message,
				});
			}
		}

		return {
			ok: false,
			error: {
				code: "execution-failed",
				message: "All routed streaming targets failed.",
				details: { attempts },
			},
		};
	}

	createWorkloadProvider(operation: RoutingOperationKind, defaultAgentId?: string): LlmProvider {
		const router = this;
		return {
			name: `routing:${operation}`,
			async generate(prompt, opts): Promise<string> {
				const result = await router.execute(
					{
						agentId: defaultAgentId,
						operation,
						promptPreview: normalizePromptPreview(prompt),
					},
					prompt,
					opts,
				);
				if (!result.ok) {
					const causeFamily =
						result.error.details?.causeFamily === "provider_unavailable" ? "provider_unavailable" : "internal_error";
					throw new InferenceExecutionError(result.error.message, causeFamily);
				}
				return result.value.text;
			},
			async generateWithUsage(prompt, opts): Promise<LlmGenerateResult> {
				const result = await router.execute(
					{
						agentId: defaultAgentId,
						operation,
						promptPreview: normalizePromptPreview(prompt),
					},
					prompt,
					opts,
				);
				if (!result.ok) {
					const causeFamily =
						result.error.details?.causeFamily === "provider_unavailable" ? "provider_unavailable" : "internal_error";
					throw new InferenceExecutionError(result.error.message, causeFamily);
				}
				return { text: result.value.text, usage: result.value.usage };
			},
			async available(): Promise<boolean> {
				return router.hasWorkload(operation);
			},
		};
	}

	async status(refresh = false): Promise<RouterResult<InferenceStatusSummary>> {
		const loaded = await this.loadConfig(refresh);
		if (!loaded.ok) return loaded;
		const snapshot = await this.runtimeSnapshot(loaded.value, refresh);
		const modelAccess = await this.accountModelAccess(loaded.value.config, refresh);
		const targetRefs = allTargetRefs(loaded.value.config);
		const failureCutoff = Date.now() - RECENT_FAILURE_TTL_MS;
		const accounts = Object.fromEntries(
			Object.entries(loaded.value.config.accounts).map(([accountId, account]) => [
				accountId,
				{
					kind: account.kind,
					providerFamily: account.providerFamily,
					...(account.label ? { label: account.label } : {}),
				},
			]),
		) as Record<string, InferenceAccountSummary>;
		const targets = Object.fromEntries(
			Object.entries(loaded.value.config.targets).map(([targetId, target]) => [
				targetId,
				{
					kind: target.kind,
					executor: target.executor,
					...(target.acpx
						? {
								acpx: {
									agent: target.acpx.agent,
									modelSelection: resolveAcpxModelSelection(target.acpx.agent, target.acpx.modelSelection),
								},
							}
						: {}),
					...(target.account ? { account: target.account } : {}),
					...(target.privacy ? { privacy: target.privacy } : {}),
					models: Object.fromEntries(
						Object.entries(target.models).map(([modelId, model]) => [
							modelId,
							{ model: model.model, ...(model.label ? { label: model.label } : {}) },
						]),
					),
				},
			]),
		) as Record<string, InferenceTargetSummary>;
		return {
			ok: true,
			value: {
				enabled: loaded.value.config.enabled,
				source: loaded.value.config.enabled ? loaded.value.config.source : "disabled",
				...(loaded.value.config.defaultPolicy ? { defaultPolicy: loaded.value.config.defaultPolicy } : {}),
				defaultAgentId: defaultAgentIdForConfig(loaded.value.config),
				policies: Object.keys(loaded.value.config.policies),
				taskClasses: Object.keys(loaded.value.config.taskClasses),
				targetRefs,
				workloadBindings: {
					default: loaded.value.config.workloads?.default?.policy ?? loaded.value.config.workloads?.default?.target,
					interactive:
						loaded.value.config.workloads?.interactive?.policy ?? loaded.value.config.workloads?.interactive?.target,
					memoryExtraction:
						loaded.value.config.workloads?.memoryExtraction?.policy ??
						loaded.value.config.workloads?.memoryExtraction?.target,
					aggregateRecall:
						loaded.value.config.workloads?.aggregateRecall?.policy ??
						loaded.value.config.workloads?.aggregateRecall?.target,
					repair: loaded.value.config.workloads?.repair?.policy ?? loaded.value.config.workloads?.repair?.target,
				},
				accounts,
				targets,
				agents: Object.keys(loaded.value.config.agents),
				configIssues: loaded.value.configIssues,
				runtimeSnapshot: snapshot,
				modelAccess,
				recentFailures: Object.fromEntries(
					targetRefs.flatMap((ref) => {
						const failure = this.recentFailure(loaded.value.config, ref, failureCutoff);
						return failure ? [[ref, failure] as const] : [];
					}),
				),
			},
		};
	}

	private async accountModelAccess(
		config: RoutingConfig,
		refresh: boolean,
	): Promise<Readonly<Record<string, AccountModelAccess>>> {
		const lists = new Map<string, AccountModelList | null>();
		const listFor = async (accountId: string, account: RoutingAccountConfig): Promise<AccountModelList | null> => {
			const known = lists.get(accountId);
			if (known !== undefined) return known;
			const credential = await attemptAsync(() => this.resolveCredential(account));
			const token = credential?.apiKey;
			const list = token ? (refresh ? await refreshCodexAccountModels(token) : peekCodexAccountModels(token)) : null;
			lists.set(accountId, list);
			return list;
		};
		const entries: Array<readonly [string, AccountModelAccess]> = [];
		for (const [targetId, target] of Object.entries(config.targets)) {
			const accountId = target.account;
			const account = accountId ? config.accounts[accountId] : undefined;
			if (!accountId || !isOAuthBackedAccount(account) || !accountModelListApplies(account.providerFamily)) continue;
			const list = await listFor(accountId, account);
			if (!list) continue;
			for (const [modelId, model] of Object.entries(target.models)) {
				entries.push([`${targetId}/${modelId}`, accountModelAccess(list, model.model)]);
			}
		}
		return Object.fromEntries(entries);
	}

	async gatewayModels(refresh = false): Promise<RouterResult<readonly string[]>> {
		const status = await this.status(refresh);
		if (!status.ok) return status;
		return {
			ok: true,
			value: [
				"signet:auto",
				...status.value.policies.map((policyId) => `policy:${policyId}`),
				...status.value.targetRefs,
			],
		};
	}

	parseGatewayModel(model: string | undefined): Pick<RouteRequest, "explicitPolicy" | "explicitTargets"> {
		const trimmed = model?.trim();
		if (!trimmed || trimmed === "signet:auto" || trimmed === "auto") return {};
		if (trimmed.startsWith("policy:")) {
			return { explicitPolicy: trimmed.slice("policy:".length) };
		}
		if (trimmed.includes("/")) {
			return { explicitTargets: [trimmed] };
		}
		return {};
	}

	buildGatewayPrompt(messages: ReadonlyArray<{ readonly role: string; readonly content: string }>): string {
		return buildPromptFromMessages(messages);
	}
}

let inferenceRouter: InferenceRouter | null = null;
let inferenceRouterAgentsDir: string | null = null;

export function getOrCreateInferenceRouter(agentsDir: string): InferenceRouter {
	if (!inferenceRouter || inferenceRouterAgentsDir !== agentsDir) {
		inferenceRouter = new InferenceRouter(agentsDir);
		inferenceRouterAgentsDir = agentsDir;
	}
	return inferenceRouter;
}

export function getInferenceRouterOrNull(): InferenceRouter | null {
	return inferenceRouter;
}

export function resetInferenceRouterForTests(): void {
	inferenceRouter = null;
	inferenceRouterAgentsDir = null;
}
