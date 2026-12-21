import { spawnHidden as nodeSpawn, type ChildProcess } from "@signet/core";
import { mkdirSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { basename, isAbsolute, resolve as resolvePath } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import {
	type AcpxModelSelection,
	DEFAULT_PROVIDER_RATE_LIMIT,
	type LlmGenerateOptions,
	type LlmGenerateResult,
	type LlmProvider,
	type LlmUsage,
	type PipelineProviderChoice,
	type ProviderRateLimitConfig,
	attempt,
	resolveAcpxModelSelection,
	resolveLaunchdExecutable,
} from "@signet/core";
import { backgroundRunDirectory } from "./background-run";
import { MAX_LLM_CONCURRENCY } from "./llm-concurrency-limits";
import { logger } from "../../runtime/logging/logger";
import { getActiveTelemetry } from "../../telemetry/usage/telemetry";
import { endStdin } from "../../runtime/service/child-stdin";
import { which } from "../../runtime/service/which";

const DEFAULT_MAX_LLM_CONCURRENCY = 2;

export class SemaphoreTimeoutError extends Error {
	readonly timeoutMs: number;

	constructor(ms: number, reason?: string) {
		super(reason ?? `semaphore acquisition timed out after ${ms}ms`);
		this.name = "SemaphoreTimeoutError";
		this.timeoutMs = ms;
	}
}

export class LlmConcurrencySemaphore {
	private max: number;
	private active = 0;
	private readonly queue: Array<{
		readonly start: () => void;
		readonly queuedAt: number;
	}> = [];
	private timers = 0;

	constructor(max: number) {
		this.max = max;
	}

	setLimit(max: number): void {
		this.max = max;
		this.drain();
	}

	async acquire(signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) {
			throw new Error("semaphore acquisition aborted");
		}
		if (this.active < this.max) {
			this.active++;
			return;
		}
		return new Promise<void>((resolve, reject) => {
			const onAbort = (): void => {
				const idx = this.queue.indexOf(entry);
				if (idx !== -1) this.queue.splice(idx, 1);
				reject(new Error("semaphore acquisition aborted"));
			};
			const entry = {
				queuedAt: Date.now(),
				start: (): void => {
					signal?.removeEventListener("abort", onAbort);
					this.active++;
					resolve();
				},
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.queue.push(entry);
		});
	}

	async acquireWithTimeout(ms: number, signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) {
			throw new Error("semaphore acquisition aborted");
		}
		if (ms <= 0) {
			throw new SemaphoreTimeoutError(ms, "timeout must be positive");
		}
		if (this.active < this.max) {
			this.active++;
			return;
		}
		return new Promise<void>((resolve, reject) => {
			let settled = false;
			const settle = (fn: () => void): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				this.timers--;
				signal?.removeEventListener("abort", onAbort);
				const idx = this.queue.indexOf(entry);
				if (idx !== -1) this.queue.splice(idx, 1);
				fn();
			};
			const onAbort = (): void => settle(() => reject(new Error("semaphore acquisition aborted")));
			this.timers++;
			const timer = setTimeout(() => {
				settle(() => reject(new SemaphoreTimeoutError(ms)));
			}, ms);
			const entry = {
				queuedAt: Date.now(),
				start: (): void => {
					settle(() => {
						this.active++;
						resolve();
					});
				},
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.queue.push(entry);
		});
	}

	release(): void {
		if (this.active <= 0) {
			throw new Error("LlmConcurrencySemaphore.release(): no active acquisitions to release");
		}
		this.active--;
		this.drain();
	}

	get pending(): number {
		return this.queue.length;
	}

	get oldestPendingAgeMs(): number | null {
		if (this.queue.length === 0) return null;
		const oldestQueuedAt = Math.min(...this.queue.map((entry) => entry.queuedAt));
		return Math.max(0, Date.now() - oldestQueuedAt);
	}

	get running(): number {
		return this.active;
	}

	get limit(): number {
		return this.max;
	}

	get activeTimers(): number {
		return this.timers;
	}

	private drain(): void {
		while (this.active < this.max) {
			const next = this.queue.shift();
			if (!next) return;
			next.start();
		}
	}
}

const llmSemaphore = new LlmConcurrencySemaphore(
	process.env.SIGNET_MAX_LLM_CONCURRENCY !== undefined
		? (() => {
				const parsed = Number(process.env.SIGNET_MAX_LLM_CONCURRENCY);
				if (!Number.isSafeInteger(parsed) || parsed < 1) {
					logger.warn("pipeline", "SIGNET_MAX_LLM_CONCURRENCY is not a valid positive integer, using default", {
						value: process.env.SIGNET_MAX_LLM_CONCURRENCY,
					});
					return DEFAULT_MAX_LLM_CONCURRENCY;
				}
				return parsed;
			})()
		: DEFAULT_MAX_LLM_CONCURRENCY,
);

export function getLlmConcurrencyLimit(): number {
	return llmSemaphore.limit;
}

export function configureLlmConcurrency(limit: number): void {
	const normalized = Number.isSafeInteger(limit)
		? Math.min(MAX_LLM_CONCURRENCY, Math.max(1, limit))
		: DEFAULT_MAX_LLM_CONCURRENCY;
	llmSemaphore.setLimit(normalized);
}

export function getLlmConcurrencyStatus(): {
	readonly running: number;
	readonly pending: number;
	readonly limit: number;
	readonly oldestPendingAgeMs: number | null;
} {
	return {
		running: llmSemaphore.running,
		pending: llmSemaphore.pending,
		limit: llmSemaphore.limit,
		oldestPendingAgeMs: llmSemaphore.oldestPendingAgeMs,
	};
}

export class RateLimitExceededError extends Error {
	constructor(
		public readonly providerName: string,
		public readonly maxCallsPerHour: number,
	) {
		super(`Rate limit exceeded: ${maxCallsPerHour}/hr for ${providerName}`);
		this.name = "RateLimitExceededError";
	}
}

export class TokenBucketRateLimiter {
	private tokens: number;
	private lastRefillMs: number;
	private totalConsumed = 0;
	private totalThrottled = 0;

	constructor(
		private readonly maxCallsPerHour: number,
		private readonly burstSize: number,
	) {
		this.tokens = burstSize;
		this.lastRefillMs = Date.now();
	}

	private refill(): void {
		const now = Date.now();
		const elapsedMs = now - this.lastRefillMs;
		if (elapsedMs <= 0) return;
		const refillAmount = (this.maxCallsPerHour / 3_600_000) * elapsedMs;
		this.tokens = Math.min(this.burstSize, this.tokens + refillAmount);
		this.lastRefillMs = now;
	}

	async acquire(waitMs: number): Promise<boolean> {
		this.refill();
		if (this.tokens >= 1) {
			this.tokens -= 1;
			this.totalConsumed++;
			return true;
		}
		if (waitMs <= 0) {
			this.totalThrottled++;
			return false;
		}
		const deadline = Date.now() + waitMs;
		const pollIntervalMs = Math.max(1, Math.floor(Math.min(100, waitMs / 4)));
		while (Date.now() < deadline) {
			await new Promise<void>((r) => setTimeout(r, pollIntervalMs));
			this.refill();
			if (this.tokens >= 1) {
				this.tokens -= 1;
				this.totalConsumed++;
				return true;
			}
		}
		this.totalThrottled++;
		return false;
	}

	currentStats(): { readonly remaining: number; readonly totalConsumed: number; readonly totalThrottled: number } {
		this.refill();
		return {
			remaining: Math.floor(this.tokens),
			totalConsumed: this.totalConsumed,
			totalThrottled: this.totalThrottled,
		};
	}
}

type RemoteProvider = Exclude<PipelineProviderChoice, "none" | "llama-cpp" | "ollama" | "command">;

const RATE_LIMIT_PROVIDERS: ReadonlySet<string> = new Set([
	"acpx",
	"claude-code",
	"anthropic",
	"openrouter",
	"codex",
	"opencode",
	"openai-compatible",
]);
const _exhaustiveCheck: Record<RemoteProvider, true> = {
	acpx: true,
	"claude-code": true,
	anthropic: true,
	openrouter: true,
	codex: true,
	opencode: true,
	"openai-compatible": true,
};
void _exhaustiveCheck;

function shouldRateLimit(providerName: string): boolean {
	const base = providerName.split(":")[0];
	return RATE_LIMIT_PROVIDERS.has(base);
}

export function withRateLimit(provider: LlmProvider, config?: ProviderRateLimitConfig): LlmProvider {
	if (config === undefined) return provider;
	if (Object.keys(config).length === 0) return provider;
	const maxCallsPerHour = config.maxCallsPerHour ?? DEFAULT_PROVIDER_RATE_LIMIT.maxCallsPerHour;
	const burstSize = config.burstSize ?? DEFAULT_PROVIDER_RATE_LIMIT.burstSize;
	const waitTimeoutMs = config.waitTimeoutMs ?? DEFAULT_PROVIDER_RATE_LIMIT.waitTimeoutMs;
	if (maxCallsPerHour <= 0 || burstSize <= 0) return provider;

	if (!shouldRateLimit(provider.name)) {
		logger.warn(
			"pipeline",
			`rateLimit config ignored for provider "${provider.name}" — only remote/paid providers are throttled`,
			{
				provider: provider.name,
				allowedProviders: Array.from(RATE_LIMIT_PROVIDERS),
			},
		);
		return provider;
	}

	const bucket = new TokenBucketRateLimiter(maxCallsPerHour, burstSize);
	let lastWarnMs = 0;
	const WARN_INTERVAL_MS = 300_000;

	function warnIfThrottled(): void {
		const now = Date.now();
		if (now - lastWarnMs > WARN_INTERVAL_MS) {
			lastWarnMs = now;
			const stats = bucket.currentStats();
			logger.warn("pipeline", `Rate limit throttled ${provider.name} (${stats.totalThrottled} total)`, stats);
		}
	}

	const genWithUsage = provider.generateWithUsage;
	return {
		name: provider.name,
		...(provider.accountingProvenance ? { accountingProvenance: provider.accountingProvenance } : {}),
		...(provider.telemetryAttribution ? { telemetryAttribution: provider.telemetryAttribution } : {}),

		async generate(prompt, opts): Promise<string> {
			if (!(await bucket.acquire(waitTimeoutMs))) {
				warnIfThrottled();
				throw new RateLimitExceededError(provider.name, maxCallsPerHour);
			}
			const fn = provider.generate;
			return fn.call(provider, prompt, opts);
		},

		...(genWithUsage
			? {
					async generateWithUsage(prompt, opts): Promise<LlmGenerateResult> {
						if (!(await bucket.acquire(waitTimeoutMs))) {
							warnIfThrottled();
							throw new RateLimitExceededError(provider.name, maxCallsPerHour);
						}
						return genWithUsage.call(provider, prompt, opts);
					},
				}
			: {}),

		async available(): Promise<boolean> {
			return provider.available();
		},
	};
}
function generateSignal(opts?: {
	readonly signal?: AbortSignal;
	readonly abortSignal?: AbortSignal;
}): AbortSignal | undefined {
	return opts?.signal ?? opts?.abortSignal;
}

export async function withLlmConcurrency<T>(
	fn: () => Promise<T>,
	timeoutMs?: number,
	label?: string,
	signal?: AbortSignal,
): Promise<T> {
	const release = await acquireLlmConcurrencyPermit(timeoutMs, label, signal);
	try {
		return await fn();
	} finally {
		release();
	}
}

export async function acquireLlmConcurrencyPermit(
	timeoutMs?: number,
	label?: string,
	signal?: AbortSignal,
): Promise<() => void> {
	const semaphore = llmSemaphore;
	try {
		if (timeoutMs !== undefined) {
			await semaphore.acquireWithTimeout(timeoutMs, signal);
		} else {
			await semaphore.acquire(signal);
		}
	} catch (err) {
		if (err instanceof SemaphoreTimeoutError && label) {
			throw new SemaphoreTimeoutError(
				err.timeoutMs,
				`${label} timeout after ${err.timeoutMs}ms (semaphore acquisition)`,
			);
		}
		throw err;
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		semaphore.release();
	};
}

export type { LlmProvider, LlmGenerateResult } from "@signet/core";

export type LlmProviderCallOptions = Pick<
	LlmGenerateOptions,
	"timeoutMs" | "maxTokens" | "temperature" | "signal" | "sessionId"
> & {
	readonly abortSignal?: AbortSignal;
	readonly reasoning?: ThinkingLevel | false;
};

export type LlmProviderStreamEvent =
	| { readonly type: "text-delta"; readonly text: string }
	| { readonly type: "done"; readonly text: string; readonly usage: LlmUsage | null };

export interface LlmProviderStreamResult {
	readonly stream: ReadableStream<LlmProviderStreamEvent>;
	cancel(reason?: string): void;
}

export interface StreamCapableLlmProvider extends LlmProvider {
	streamWithUsage?(prompt: string, opts?: LlmProviderCallOptions): Promise<LlmProviderStreamResult>;
}
export async function generateWithTracking(
	provider: LlmProvider,
	prompt: string,
	opts?: LlmProviderCallOptions,
): Promise<LlmGenerateResult> {
	const startedAt = performance.now();
	try {
		const result = provider.generateWithUsage
			? await provider.generateWithUsage(prompt, opts)
			: { text: await provider.generate(prompt, opts), usage: null };
		recordLlmGenerate(provider, result.usage, performance.now() - startedAt, true);
		return result;
	} catch (error) {
		recordLlmGenerate(provider, null, performance.now() - startedAt, false);
		throw error;
	}
}

function recordLlmGenerate(provider: LlmProvider, usage: LlmUsage | null, latencyMs: number, success: boolean): void {
	const telemetry = getActiveTelemetry();
	if (!telemetry) return;
	const attribution = provider.telemetryAttribution;
	telemetry.record("llm.generate", {
		provider: attribution?.executor ?? provider.name,
		...(attribution
			? {
					executor: attribution.executor,
					underlyingProvider: attribution.provider ?? null,
					model: attribution.model ?? null,
					locality: attribution.locality,
				}
			: {}),
		latencyMs: Math.round(latencyMs),
		success,
		inputTokens: usage?.inputTokens ?? null,
		outputTokens: usage?.outputTokens ?? null,
		cacheReadTokens: usage?.cacheReadTokens ?? null,
		cacheCreationTokens: usage?.cacheCreationTokens ?? null,
		totalTokens: usage?.totalTokens ?? null,
		totalCost: usage?.totalCost ?? null,
		accountingProvenance:
			usage?.accountingProvenance ??
			(usage === null && provider.accountingProvenance === "local_zero_cost"
				? "local_zero_cost"
				: provider.accountingProvenance && usage !== null
					? provider.accountingProvenance
					: "unavailable"),
	});
}

interface SpawnResult {
	readonly stdout: ReadableStream<Uint8Array>;
	readonly stderr: ReadableStream<Uint8Array>;
	readonly exited: Promise<number>;
	readonly processGroupId?: number;
	kill(signal?: string): void;
}

const SUBPROCESS_KILL_GRACE_MS = 2000;
const SUBPROCESS_KILL_REAP_MS = 1000;

function unixProcessGroupExists(processGroupId: number): boolean {
	try {
		process.kill(-processGroupId, 0);
		return true;
	} catch (error) {
		if (
			error instanceof Error &&
			"code" in error &&
			(error as NodeJS.ErrnoException).code !== undefined &&
			(error as NodeJS.ErrnoException).code !== "ESRCH"
		) {
			return true;
		}
		return false;
	}
}

async function waitForUnixProcessGroupExit(processGroupId: number, timeoutMs: number): Promise<boolean> {
	const deadline = performance.now() + timeoutMs;
	while (unixProcessGroupExists(processGroupId)) {
		if (performance.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return true;
}

function signalSubprocess(proc: SpawnResult, signal: "SIGTERM" | "SIGKILL"): void {
	const processGroupId = proc.processGroupId;
	if (process.platform !== "win32" && typeof processGroupId === "number") {
		try {
			process.kill(-processGroupId, signal);
			return;
		} catch {}
	}
	try {
		proc.kill(signal);
	} catch {}
}

async function terminateSubprocessWithEscalation(proc: SpawnResult): Promise<void> {
	signalSubprocess(proc, "SIGTERM");
	const processGroupId = proc.processGroupId;
	if (process.platform !== "win32" && typeof processGroupId === "number") {
		const groupExited = await waitForUnixProcessGroupExit(processGroupId, SUBPROCESS_KILL_GRACE_MS);
		if (!groupExited) {
			signalSubprocess(proc, "SIGKILL");
			await waitForUnixProcessGroupExit(processGroupId, SUBPROCESS_KILL_REAP_MS);
		}
		await proc.exited.catch(() => {});
		return;
	}
	const graceTimer = setTimeout(() => signalSubprocess(proc, "SIGKILL"), SUBPROCESS_KILL_GRACE_MS);
	await proc.exited.catch(() => {});
	clearTimeout(graceTimer);
}

export async function awaitSubprocessWithDeadline<T>(
	proc: SpawnResult,
	remainingMs: number,
	label: string,
	originalTimeoutMs: number,
	resultFn: (p: SpawnResult) => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	if (signal?.aborted) {
		await terminateSubprocessWithEscalation(proc);
		throw new Error(`${label} aborted`);
	}
	if (remainingMs <= 0) {
		await terminateSubprocessWithEscalation(proc);
		throw new SemaphoreTimeoutError(
			originalTimeoutMs,
			`${label} timeout after ${originalTimeoutMs}ms (deadline exceeded before subprocess work)`,
		);
	}

	const timeout = Symbol("timeout");
	const aborted = Symbol("aborted");
	let terminationPromise: Promise<void> | undefined;
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	let abortListener: (() => void) | undefined;
	const terminate = (): void => {
		terminationPromise ??= terminateSubprocessWithEscalation(proc);
	};
	const timeoutPromise = new Promise<typeof timeout>((resolve) => {
		deadlineTimer = setTimeout(() => {
			terminate();
			resolve(timeout);
		}, remainingMs);
	});
	const abortPromise = new Promise<typeof aborted>((resolve) => {
		if (!signal) return;
		abortListener = () => {
			terminate();
			resolve(aborted);
		};
		signal.addEventListener("abort", abortListener, { once: true });
	});
	const resultPromise = resultFn(proc).then(
		(value) => ({ ok: true as const, value }),
		(error) => ({ ok: false as const, error }),
	);

	const result = await Promise.race([resultPromise, timeoutPromise, abortPromise]);
	if (result === timeout || result === aborted) {
		if (deadlineTimer) clearTimeout(deadlineTimer);
		await (terminationPromise ?? proc.exited.catch(() => {}));
		if (signal && abortListener) signal.removeEventListener("abort", abortListener);
		if (result === aborted) {
			throw new Error(`${label} aborted`);
		}
		throw new SemaphoreTimeoutError(originalTimeoutMs, `${label} timeout after ${originalTimeoutMs}ms`);
	}

	if (deadlineTimer) clearTimeout(deadlineTimer);
	if (signal && abortListener) signal.removeEventListener("abort", abortListener);
	if (result.ok) {
		return result.value;
	}
	throw result.error;
}

export type AcpxPermissionMode = "inherit" | "deny-all" | "approve-reads" | "approve-all";
export type AcpxHooksMode = "inherit" | "disabled" | "enabled";
export type AcpxTerminalMode = "inherit" | "disabled" | "enabled" | boolean;
export type AcpxSessionMode = "exec" | "session";
export type AcpxOutputFormat = "quiet" | "json";

export type AcpxJsonEvent = Readonly<Record<string, unknown>>;

export interface AcpxProviderConfig {
	readonly agent: string;
	readonly model?: string;
	readonly modelSelection?: AcpxModelSelection;
	readonly version?: string;
	readonly bin?: string;
	readonly package?: string;
	readonly cwd?: string;
	readonly session?: string;
	readonly mode?: AcpxSessionMode;
	readonly permissions?: AcpxPermissionMode;
	readonly hooks?: AcpxHooksMode;
	readonly terminal?: AcpxTerminalMode;
	readonly allowedTools?: readonly string[];
	readonly format?: AcpxOutputFormat;
	readonly captureEvents?: boolean;
	readonly maxCapturedEvents?: number;
	readonly emptyResponseRetries?: number;
	readonly onEvent?: (event: AcpxJsonEvent) => void;
	readonly timeoutMs?: number;
	readonly extraArgs?: readonly string[];
}

const DEFAULT_ACPX_VERSION = "0.12.0";
const DEFAULT_ACPX_EMPTY_RESPONSE_RETRIES = 1;
const MAX_ACPX_EMPTY_RESPONSE_RETRIES = 3;
const DEFAULT_ACPX_EMPTY_RESPONSE_RETRY_DELAY_MS = 100;
const MAX_ACPX_EMPTY_RESPONSE_RETRY_DELAY_MS = 2_000;

const acpxCleanupBarriers = new Map<string, Promise<void>>();
const acpxAdmissionBarriers = new Map<string, Promise<void>>();

function acpxCleanupKey(agent: string): string {
	return normalizeAcpxAgent(agent).toLowerCase();
}

function trackAcpxCleanupBarrier(agent: string, cleanup: Promise<void>): Promise<void> {
	const key = acpxCleanupKey(agent);
	const settledCleanup = cleanup.catch(() => undefined);
	const predecessor = acpxCleanupBarriers.get(key);
	const barrier = predecessor ? Promise.all([predecessor, settledCleanup]).then(() => undefined) : settledCleanup;
	acpxCleanupBarriers.set(key, barrier);
	void barrier.then(() => {
		if (acpxCleanupBarriers.get(key) === barrier) acpxCleanupBarriers.delete(key);
	});
	return barrier;
}

interface AcpxAdmissionLease {
	readonly ready: Promise<void>;
	release(): void;
}

function reserveAcpxAdmission(agent: string): AcpxAdmissionLease {
	const key = acpxCleanupKey(agent);
	const predecessors = [acpxAdmissionBarriers.get(key), acpxCleanupBarriers.get(key)].filter(
		(value): value is Promise<void> => value !== undefined,
	);
	const ready = predecessors.length === 0 ? Promise.resolve() : Promise.all(predecessors).then(() => undefined);
	let resolveOwn!: () => void;
	let released = false;
	const own = new Promise<void>((resolve) => {
		resolveOwn = resolve;
	});
	const barrier = ready.then(() => own);
	acpxAdmissionBarriers.set(key, barrier);
	void barrier.then(() => {
		if (acpxAdmissionBarriers.get(key) === barrier) acpxAdmissionBarriers.delete(key);
	});
	return {
		ready,
		release: () => {
			if (released) return;
			released = true;
			resolveOwn();
		},
	};
}

async function waitForAcpxAdmission(
	lease: AcpxAdmissionLease,
	agent: string,
	deadline: number,
	timeoutMs: number,
	signal: AbortSignal | undefined,
): Promise<void> {
	if (signal?.aborted) {
		lease.release();
		signal.throwIfAborted();
	}
	const remainingMs = deadline - performance.now();
	if (remainingMs <= 1) {
		lease.release();
		throw new Error(`${agent} via ACPX timeout after ${timeoutMs}ms (deadline exceeded waiting for semaphore)`);
	}
	try {
		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const finish = (fn: () => void): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				fn();
			};
			const onAbort = (): void => finish(() => reject(signal?.reason ?? new Error(`${agent} via ACPX aborted`)));
			const timer = setTimeout(
				() =>
					finish(() =>
						reject(
							new Error(`${agent} via ACPX timeout after ${timeoutMs}ms (deadline exceeded waiting for semaphore)`),
						),
					),
				remainingMs,
			);
			timer.unref?.();
			signal?.addEventListener("abort", onAbort, { once: true });
			void lease.ready.then(() => finish(resolve));
		});
	} catch (error) {
		lease.release();
		throw error;
	}
}
export async function waitForAcpxCleanup(agent: string): Promise<void> {
	while (true) {
		const barrier = acpxCleanupBarriers.get(acpxCleanupKey(agent));
		if (!barrier) return;
		await barrier;
		if (acpxCleanupBarriers.get(acpxCleanupKey(agent)) === barrier) return;
	}
}

function normalizeAcpxAgent(agent: string): string {
	return agent === "claude-code" ? "claude" : agent;
}

function acpxPermissionArgs(mode: AcpxPermissionMode | undefined): string[] {
	switch (mode) {
		case "deny-all":
			return ["--deny-all"];
		case "approve-reads":
			return ["--approve-reads"];
		case "approve-all":
			return ["--approve-all"];
		default:
			return [];
	}
}

function isSterileAcpxTarget(config: AcpxProviderConfig): boolean {
	return (
		config.hooks === "disabled" &&
		config.permissions === "deny-all" &&
		(resolveAcpxAllowedTools(config)?.length ?? 0) === 0
	);
}

function mergeSterileOpenCodeConfig(raw: string | undefined, model: string | undefined): string {
	let existing: Record<string, unknown> = {};
	if (raw?.trim()) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			throw new Error(
				`Cannot secure OpenCode ACPX target: OPENCODE_CONFIG_CONTENT is invalid JSON (${error instanceof Error ? error.message : String(error)})`,
			);
		}
		if (!isJsonRecord(parsed)) {
			throw new Error("Cannot secure OpenCode ACPX target: OPENCODE_CONFIG_CONTENT must contain a JSON object");
		}
		existing = { ...parsed };
	}
	const existingTools = isJsonRecord(existing.tools) ? existing.tools : {};
	const existingPermission = isJsonRecord(existing.permission) ? existing.permission : {};
	const existingAgents = isJsonRecord(existing.agent) ? existing.agent : {};
	const existingBuild = isJsonRecord(existingAgents.build) ? existingAgents.build : {};
	return JSON.stringify({
		...existing,
		...(model ? { model } : {}),
		tools: { ...existingTools, "*": false },
		permission: { ...existingPermission, "*": "deny" },
		agent: {
			...existingAgents,
			build: {
				...existingBuild,
				...(model ? { model } : {}),
				tools: { ...(isJsonRecord(existingBuild.tools) ? existingBuild.tools : {}), "*": false },
				permission: {
					...(isJsonRecord(existingBuild.permission) ? existingBuild.permission : {}),
					"*": "deny",
				},
			},
		},
	});
}

function isIsolatedAcpxRun(hooks: AcpxHooksMode | undefined): boolean {
	return hooks === undefined || hooks === "disabled";
}

function acpxEnv(config: AcpxProviderConfig, runId?: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	if (isIsolatedAcpxRun(config.hooks)) {
		env.SIGNET_NO_HOOKS = "1";
		env.SIGNET_ENABLED = "false";
	} else if (config.hooks === "enabled") {
		env.SIGNET_NO_HOOKS = undefined;
	}
	if (normalizeAcpxAgent(config.agent).toLowerCase() === "opencode" && isSterileAcpxTarget(config)) {
		const profileModel =
			resolveAcpxModelSelection(config.agent, config.modelSelection) === "agent" ? config.model : undefined;
		env.OPENCODE_CONFIG_CONTENT = mergeSterileOpenCodeConfig(env.OPENCODE_CONFIG_CONTENT, profileModel);
	}
	if (runId) env.SIGNET_ACPX_RUN_ID = runId;
	return env;
}

function resolveAcpxCwd(cwd: string | undefined, hooks: AcpxHooksMode | undefined): string | undefined {
	if (cwd) return isAbsolute(cwd) ? cwd : resolvePath(cwd);
	if (!isIsolatedAcpxRun(hooks)) return undefined;
	const isolatedCwd = backgroundRunDirectory();
	mkdirSync(isolatedCwd, { recursive: true });
	return isolatedCwd;
}

function resolveAcpxAllowedTools(
	config: Pick<AcpxProviderConfig, "allowedTools" | "hooks">,
): readonly string[] | undefined {
	if (config.allowedTools !== undefined) return config.allowedTools;
	return config.hooks === "disabled" ? [] : undefined;
}

function resolveAcpxFormat(config: AcpxProviderConfig): AcpxOutputFormat {
	if (config.format) return config.format;
	if (config.captureEvents) return "json";
	return normalizeAcpxAgent(config.agent).toLowerCase() === "opencode" && isSterileAcpxTarget(config)
		? "json"
		: "quiet";
}

function resolveAcpxBin({ bin = "npx" }: Pick<AcpxProviderConfig, "bin">): string {
	if (process.platform === "darwin" && bin === "npx") return resolveLaunchdExecutable("npx");
	return basename(bin) === bin ? bin : resolvePath(bin);
}

function buildAcpxCommand(
	config: AcpxProviderConfig,
	timeoutMs: number,
): { bin: string; args: string[]; cwd?: string } {
	const bin = resolveAcpxBin(config);
	const cwd = resolveAcpxCwd(config.cwd, config.hooks);
	const packageRef = config.package ?? (!config.bin ? `acpx@${config.version ?? DEFAULT_ACPX_VERSION}` : undefined);
	const allowedTools = resolveAcpxAllowedTools(config);
	const args: string[] = [];
	if (packageRef) {
		if (bin.endsWith("npx") || bin.endsWith("npx.cmd")) args.push("-y");
		args.push(packageRef);
	}
	args.push("--format", resolveAcpxFormat(config));
	args.push("--timeout", String(Math.max(1, Math.ceil(timeoutMs / 1000))));
	if (cwd) args.push("--cwd", cwd);
	if (config.model && resolveAcpxModelSelection(config.agent, config.modelSelection) === "acp") {
		args.push("--model", config.model);
	}
	args.push(...acpxPermissionArgs(config.permissions));
	if (config.terminal === false || config.terminal === "disabled") args.push("--no-terminal");
	if (allowedTools) args.push("--allowed-tools", allowedTools.join(","));
	args.push(...(config.extraArgs ?? []));
	args.push(normalizeAcpxAgent(config.agent));
	if ((config.mode ?? "exec") === "session" && config.session) {
		args.push("-s", config.session);
	}
	args.push("exec", "--file", "-");
	return { bin, args, cwd };
}

function isJsonRecord(value: unknown): value is AcpxJsonEvent {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function acpxStringField(record: AcpxJsonEvent, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" ? value : undefined;
}

function extractAcpxTextCandidate(event: AcpxJsonEvent): string | undefined {
	for (const key of ["text", "final", "output", "content", "message"] as const) {
		const direct = acpxStringField(event, key);
		if (direct?.trim()) return direct;
	}
	for (const key of ["result", "response", "data"] as const) {
		const nested = event[key];
		if (typeof nested === "string" && nested.trim()) return nested;
		if (isJsonRecord(nested)) {
			const candidate = extractAcpxTextCandidate(nested);
			if (candidate?.trim()) return candidate;
		}
	}
	return undefined;
}

function isAcpxFinalEvent(event: AcpxJsonEvent): boolean {
	const type = acpxStringField(event, "type")?.toLowerCase();
	if (type !== undefined && ["result", "final", "complete", "completed", "done", "response"].includes(type))
		return true;
	const result = event.result;
	return isJsonRecord(result) && typeof result.stopReason === "string";
}

function extractAcpxMessageChunk(event: AcpxJsonEvent): string | undefined {
	if (acpxStringField(event, "method") !== "session/update") return undefined;
	const params = event.params;
	if (!isJsonRecord(params)) return undefined;
	const update = params.update;
	if (!isJsonRecord(update)) return undefined;
	const sessionUpdate = acpxStringField(update, "sessionUpdate")?.toLowerCase();
	if (sessionUpdate !== undefined && !sessionUpdate.includes("message")) return undefined;
	const content = update.content;
	if (typeof content === "string" && content.length > 0) return content;
	if (isJsonRecord(content)) {
		const text = acpxStringField(content, "text");
		if (text !== undefined) return text;
	}
	return undefined;
}

function terminateChildProcessTree(child: ReturnType<typeof nodeSpawn>, signal: NodeJS.Signals = "SIGTERM"): void {
	const pid = child.pid;
	if (pid && process.platform !== "win32") {
		try {
			process.kill(-pid, signal);
			return;
		} catch {}
	}
	child.kill(signal);
}

const ACPX_TERMINATION_WAIT_MS = 100;

function terminateChildProcessTreeWithEscalation(child: ReturnType<typeof nodeSpawn>): void {
	terminateChildProcessTree(child, "SIGTERM");
	const escalation = setTimeout(() => terminateChildProcessTree(child, "SIGKILL"), 1000);
	escalation.unref?.();
	child.once("close", () => clearTimeout(escalation));
}

function waitForAcpxChildTermination(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	const { promise, resolve } = Promise.withResolvers<void>();
	let settled = false;
	const finish = (): void => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		child.off("close", finish);
		resolve();
	};
	const timer = setTimeout(finish, ACPX_TERMINATION_WAIT_MS);
	timer.unref?.();
	child.once("close", finish);
	return promise;
}

function acpxAgentProcessBasenames(agent: string): string[] {
	switch (normalizeAcpxAgent(agent).toLowerCase()) {
		case "codex":
			return ["codex-acp"];
		default:
			return [];
	}
}

function acpxProcRoot(): string {
	return process.env.SIGNET_ACPX_PROC_ROOT || "/proc";
}
function acpxCleanupPlatform(): NodeJS.Platform {
	const override = process.env.SIGNET_ACPX_CLEANUP_PLATFORM;
	if (override === "linux" || override === "darwin") return override;
	return process.platform;
}

function acpxPsBinary(): string {
	return process.env.SIGNET_ACPX_PS || "ps";
}

const MAX_DARWIN_CLEANUP_CANDIDATES = 128;
const DARWIN_PS_SOFT_TIMEOUT_MS = 250;
const DARWIN_PS_HARD_TIMEOUT_MS = 250;
const DARWIN_CLEANUP_SWEEP_TIMEOUT_MS = 2_000;

interface ProcessCaptureResult {
	readonly stdout: string;
	readonly succeeded: boolean;
}

function runProcessCapture(binary: string, args: readonly string[], deadline: number): Promise<ProcessCaptureResult> {
	const remainingMs = deadline - performance.now();
	if (remainingMs <= 0) return Promise.resolve({ stdout: "", succeeded: false });
	return new Promise((resolve) => {
		let child: ReturnType<typeof nodeSpawn>;
		try {
			child = nodeSpawn(binary, [...args], {
				stdio: ["ignore", "pipe", "ignore"],
			});
		} catch {
			resolve({ stdout: "", succeeded: false });
			return;
		}
		let stdout = "";
		let settled = false;
		let softTimer: ReturnType<typeof setTimeout> | undefined;
		let hardTimer: ReturnType<typeof setTimeout> | undefined;
		const onData = (chunk: string | Buffer): void => {
			stdout += String(chunk);
		};
		const clearTimers = (): void => {
			if (softTimer) clearTimeout(softTimer);
			if (hardTimer) clearTimeout(hardTimer);
		};
		const settle = (result: ProcessCaptureResult): void => {
			if (settled) return;
			settled = true;
			clearTimers();
			child.stdout?.removeListener("data", onData);
			resolve(result);
		};
		const kill = (signal: "SIGTERM" | "SIGKILL"): void => {
			try {
				child.kill(signal);
			} catch {}
		};
		const hardKill = (): void => {
			kill("SIGKILL");
			settle({ stdout: "", succeeded: false });
		};
		const softKill = (): void => {
			kill("SIGTERM");
			const hardRemainingMs = Math.min(DARWIN_PS_HARD_TIMEOUT_MS, Math.max(0, deadline - performance.now()));
			hardTimer = setTimeout(hardKill, hardRemainingMs);
		};
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", onData);
		child.on("error", () => settle({ stdout: "", succeeded: false }));
		child.on("close", (code) => settle({ stdout, succeeded: code === 0 }));
		softTimer = setTimeout(softKill, Math.min(DARWIN_PS_SOFT_TIMEOUT_MS, remainingMs));
	});
}

function commandMatchesAgentBasename(command: string, basenames: ReadonlySet<string>): boolean {
	for (const arg of command.split(" ")) {
		const basename = arg.split("/").pop();
		if (basename !== undefined && basenames.has(basename)) return true;
	}
	return false;
}
function psEnvironmentContainsRunId(stdout: string, runId: string): boolean {
	const marker = `SIGNET_ACPX_RUN_ID=${runId}`;
	return stdout.split(/\r?\n/).some((line) => line.split(/\s+/).includes(marker));
}
async function darwinSweepCandidates(basenames: ReadonlySet<string>, runId: string): Promise<number[]> {
	const deadline = performance.now() + DARWIN_CLEANUP_SWEEP_TIMEOUT_MS;
	const listingResult = await runProcessCapture(acpxPsBinary(), ["-axo", "pid=,command="], deadline);
	if (!listingResult.succeeded) {
		logger.warn("inference", "ACPX Darwin orphan sweep could not enumerate processes", {
			mechanism: "ps",
		});
		return [];
	}
	const candidates = new Set<number>();
	for (const line of listingResult.stdout.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		const separator = trimmed.indexOf(" ");
		if (separator <= 0) continue;
		const pid = Number(trimmed.slice(0, separator));
		const command = trimmed.slice(separator + 1);
		if (!Number.isFinite(pid) || pid <= 0) continue;
		if (commandMatchesAgentBasename(command, basenames)) {
			candidates.add(pid);
			if (candidates.size >= MAX_DARWIN_CLEANUP_CANDIDATES) break;
		}
	}
	if (candidates.size >= MAX_DARWIN_CLEANUP_CANDIDATES) {
		logger.warn("inference", "ACPX Darwin orphan sweep reached its candidate cap", {
			candidateCap: MAX_DARWIN_CLEANUP_CANDIDATES,
		});
	}
	const matched: number[] = [];
	let environmentFailures = 0;
	for (const pid of candidates) {
		if (performance.now() >= deadline) break;
		const environment = await runProcessCapture(acpxPsBinary(), ["-p", String(pid), "-E", "-o", "command="], deadline);
		if (!environment.succeeded) {
			environmentFailures++;
			continue;
		}
		if (psEnvironmentContainsRunId(environment.stdout, runId)) matched.push(pid);
	}
	if (environmentFailures > 0) {
		logger.warn("inference", "ACPX Darwin orphan sweep could not verify process ownership", {
			failedChecks: environmentFailures,
			candidateCount: candidates.size,
			mechanism: "ps -E",
		});
	}
	return matched;
}

async function procEnvContainsRunId(procRoot: string, pid: string, runId: string): Promise<boolean> {
	try {
		const environ = await readFile(`${procRoot}/${pid}/environ`, "utf8");
		return environ.includes(`SIGNET_ACPX_RUN_ID=${runId}`);
	} catch {
		return false;
	}
}

async function procCommandMatchesAgent(
	procRoot: string,
	pid: string,
	basenames: ReadonlySet<string>,
): Promise<boolean> {
	try {
		const cmdline = await readFile(`${procRoot}/${pid}/cmdline`, "utf8");
		return cmdline
			.split("\0")
			.filter(Boolean)
			.some((arg) => basenames.has(arg.split("/").pop() ?? ""));
	} catch {
		return false;
	}
}

const ACPX_CLEANUP_GRACE_MS = 1000;
const ACPX_CLEANUP_POLL_MS = 25;

function acpxCleanupProcessExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (
			error instanceof Error &&
			"code" in error &&
			(error as NodeJS.ErrnoException).code !== undefined &&
			(error as NodeJS.ErrnoException).code !== "ESRCH"
		);
	}
}

async function terminateAcpxAgentProcess(pid: number): Promise<void> {
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		return;
	}
	const deadline = performance.now() + ACPX_CLEANUP_GRACE_MS;
	while (acpxCleanupProcessExists(pid)) {
		const remainingMs = deadline - performance.now();
		if (remainingMs <= 0) break;
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, Math.min(ACPX_CLEANUP_POLL_MS, remainingMs));
		await promise;
	}
	if (!acpxCleanupProcessExists(pid)) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch {}
}

async function cleanupAcpxAgentProcesses(agent: string, runId: string): Promise<void> {
	const basenames = new Set(acpxAgentProcessBasenames(agent));
	if (basenames.size === 0) return;
	const platform = acpxCleanupPlatform();
	if (platform !== "linux" && platform !== "darwin") return;
	let pids: number[];
	if (platform === "linux") {
		const procRoot = acpxProcRoot();
		let procEntries: string[];
		try {
			procEntries = await readdir(procRoot);
		} catch {
			logger.warn("inference", "ACPX Linux orphan sweep could not enumerate /proc", {
				procRoot,
			});
			return;
		}
		pids = [];
		for (const pid of procEntries) {
			if (!/^\d+$/.test(pid)) continue;
			if (!(await procCommandMatchesAgent(procRoot, pid, basenames))) continue;
			if (!(await procEnvContainsRunId(procRoot, pid, runId))) continue;
			const numericPid = Number(pid);
			if (Number.isFinite(numericPid) && numericPid > 0) pids.push(numericPid);
		}
	} else if (platform === "darwin") {
		pids = await darwinSweepCandidates(basenames, runId);
	} else {
		logger.warn("inference", "ACPX orphan sweep has no supported process enumeration", {
			platform,
		});
		return;
	}
	await Promise.all(pids.map(terminateAcpxAgentProcess));
}

interface AcpxParsedJsonOutput {
	readonly text?: string;
	readonly finalSeen: boolean;
	readonly messageChunks: number;
	readonly sideEffects: boolean;
	readonly sessionId?: string;
	readonly stopReason?: string;
	readonly usage?: string;
	readonly tokens: LlmUsage | null;
}

interface AcpxAttemptDiagnostics {
	readonly exitCode: number;
	readonly stdoutBytes: number;
	readonly stderrBytes: number;
	readonly format: AcpxOutputFormat;
	readonly durationMs: number;
	readonly sideEffects: boolean;
	readonly sessionId?: string;
	readonly stopReason?: string;
	readonly usage?: string;
}

class AcpxEmptyResponseError extends Error {
	readonly diagnostics: AcpxAttemptDiagnostics;
	readonly usage: LlmUsage | null;

	constructor(agent: string, diagnostics: AcpxAttemptDiagnostics, usage: LlmUsage | null) {
		super(`${agent} via ACPX returned empty response`);
		this.name = "AcpxEmptyResponseError";
		this.diagnostics = diagnostics;
		this.usage = usage;
	}
}

export class InferenceRunError extends Error {
	readonly usage: LlmUsage | null;

	constructor(message: string, usage: LlmUsage | null) {
		super(message);
		this.name = "InferenceRunError";
		this.usage = usage;
	}
}

function addUsageCount(left: number | null, right: number | null): number | null {
	if (left === null) return right;
	return right === null ? left : left + right;
}

function addUsage(left: LlmUsage | null, right: LlmUsage | null): LlmUsage | null {
	if (left === null) return right;
	if (right === null) return left;
	return {
		...right,
		inputTokens: addUsageCount(left.inputTokens, right.inputTokens),
		outputTokens: addUsageCount(left.outputTokens, right.outputTokens),
		cacheReadTokens: addUsageCount(left.cacheReadTokens, right.cacheReadTokens),
		cacheCreationTokens: addUsageCount(left.cacheCreationTokens, right.cacheCreationTokens),
		totalTokens: addUsageCount(left.totalTokens, right.totalTokens),
		totalCost: addUsageCount(left.totalCost, right.totalCost),
		totalDurationMs: addUsageCount(left.totalDurationMs, right.totalDurationMs),
	};
}

function nestedAcpxRecord(event: AcpxJsonEvent, key: "result" | "params"): AcpxJsonEvent | undefined {
	const value = event[key];
	return isJsonRecord(value) ? value : undefined;
}

function extractAcpxSessionId(event: AcpxJsonEvent): string | undefined {
	return (
		acpxStringField(event, "sessionId") ??
		acpxStringField(event, "session_id") ??
		acpxStringField(nestedAcpxRecord(event, "result") ?? {}, "sessionId") ??
		acpxStringField(nestedAcpxRecord(event, "result") ?? {}, "session_id") ??
		acpxStringField(nestedAcpxRecord(event, "params") ?? {}, "sessionId") ??
		acpxStringField(nestedAcpxRecord(event, "params") ?? {}, "session_id")
	);
}

function extractAcpxStopReason(event: AcpxJsonEvent): string | undefined {
	return (
		acpxStringField(event, "stopReason") ??
		acpxStringField(event, "stop_reason") ??
		acpxStringField(nestedAcpxRecord(event, "result") ?? {}, "stopReason") ??
		acpxStringField(nestedAcpxRecord(event, "result") ?? {}, "stop_reason")
	);
}

const ACPX_USAGE_KEYS = {
	input: ["inputTokens", "input_tokens"],
	output: ["outputTokens", "output_tokens"],
	cache_read: ["cachedReadTokens", "cacheReadInputTokens", "cache_read_input_tokens"],
	cache_write: ["cachedWriteTokens", "cacheCreationInputTokens", "cache_creation_input_tokens"],
	total: ["totalTokens", "total_tokens"],
} as const;

type AcpxUsageLabel = keyof typeof ACPX_USAGE_KEYS;

function acpxTokenCount(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function acpxUsage(read: (label: AcpxUsageLabel) => number | null): LlmUsage | null {
	const usage = {
		inputTokens: read("input"),
		outputTokens: read("output"),
		cacheReadTokens: read("cache_read"),
		cacheCreationTokens: read("cache_write"),
		totalTokens: read("total"),
	};
	if (Object.values(usage).every((count) => count === null)) return null;
	return { ...usage, totalCost: null, totalDurationMs: null, accountingProvenance: "provider_reported" };
}

function acpxUsageRecord(event: AcpxJsonEvent): AcpxJsonEvent | undefined {
	const usage = (nestedAcpxRecord(event, "result") ?? event).usage;
	return isJsonRecord(usage) ? usage : undefined;
}

function acpxJsonUsage(event: AcpxJsonEvent): LlmUsage | null {
	const usage = acpxUsageRecord(event);
	if (!usage) return null;
	return acpxUsage((label) => {
		for (const key of ACPX_USAGE_KEYS[label]) {
			const count = acpxTokenCount(usage[key]);
			if (count !== null) return count;
		}
		return null;
	});
}

function extractAcpxUsage(event: AcpxJsonEvent): string | undefined {
	const usage = acpxUsageRecord(event);
	return usage ? JSON.stringify(usage).slice(0, 300) : undefined;
}

function isAcpxSideEffectEvent(event: AcpxJsonEvent): boolean {
	const method = acpxStringField(event, "method")?.toLowerCase();
	if (method?.includes("permission") || method === "session/request_permission") return true;
	if (method !== "session/update") return false;
	const params = nestedAcpxRecord(event, "params");
	const update = params && isJsonRecord(params.update) ? params.update : undefined;
	const kind = update ? acpxStringField(update, "sessionUpdate")?.toLowerCase() : undefined;
	return kind === "tool_call" || kind === "tool_call_update";
}

function parseAcpxJsonOutput(
	stdout: string,
	config: Pick<AcpxProviderConfig, "agent" | "captureEvents" | "maxCapturedEvents" | "onEvent">,
): AcpxParsedJsonOutput {
	const maxCapturedEvents = Math.max(0, config.maxCapturedEvents ?? 200);
	let emittedEvents = 0;
	let finalText: string | undefined;
	let streamedText = "";
	let finalSeen = false;
	let messageChunks = 0;
	let sideEffects = false;
	let sessionId: string | undefined;
	let stopReason: string | undefined;
	let usage: string | undefined;
	let tokens: LlmUsage | null = null;
	const lines = stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] as string;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (error) {
			throw new Error(
				`${config.agent} via ACPX emitted invalid JSON on line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!isJsonRecord(parsed)) {
			throw new Error(`${config.agent} via ACPX emitted non-object JSON event on line ${index + 1}`);
		}
		const chunk = extractAcpxMessageChunk(parsed);
		if (chunk !== undefined) {
			messageChunks += 1;
			streamedText += chunk;
		}
		sideEffects ||= isAcpxSideEffectEvent(parsed);
		sessionId ??= extractAcpxSessionId(parsed);
		if (isAcpxFinalEvent(parsed)) {
			finalSeen = true;
			stopReason ??= extractAcpxStopReason(parsed);
			usage ??= extractAcpxUsage(parsed);
			tokens ??= acpxJsonUsage(parsed);
			const candidate = extractAcpxTextCandidate(parsed);
			if (candidate?.trim()) {
				finalText = candidate;
			} else if (streamedText.trim()) {
				finalText = streamedText;
			}
		}
		if (config.captureEvents === true && emittedEvents < maxCapturedEvents) {
			emittedEvents += 1;
			config.onEvent?.(parsed);
		}
	}

	return {
		...(finalText?.trim() ? { text: finalText.trim() } : {}),
		finalSeen,
		messageChunks,
		sideEffects,
		...(sessionId ? { sessionId } : {}),
		...(stopReason ? { stopReason } : {}),
		...(usage ? { usage } : {}),
		tokens,
	};
}

function resolveEmptyResponseRetries(config: AcpxProviderConfig): number {
	const configured = config.emptyResponseRetries ?? DEFAULT_ACPX_EMPTY_RESPONSE_RETRIES;
	return Math.min(MAX_ACPX_EMPTY_RESPONSE_RETRIES, Math.max(0, Math.floor(configured)));
}

export function calculateAcpxRetryDelayMs(retryIndex: number, random: () => number = Math.random): number {
	const exponent = Math.min(
		MAX_ACPX_EMPTY_RESPONSE_RETRY_DELAY_MS,
		DEFAULT_ACPX_EMPTY_RESPONSE_RETRY_DELAY_MS * 2 ** Math.max(0, Math.floor(retryIndex)),
	);
	const jitter = Math.min(1, Math.max(0, random()));
	return Math.max(1, Math.floor(exponent * (0.5 + jitter * 0.5)));
}

async function waitForAcpxRetry(
	agent: string,
	delayMs: number,
	deadline: number,
	signal: AbortSignal | undefined,
): Promise<void> {
	if (signal?.aborted) throw new Error(`${agent} via ACPX aborted`);
	const remainingMs = deadline - performance.now();
	if (remainingMs <= 0) return;
	const waitMs = Math.min(delayMs, remainingMs);
	await new Promise<void>((resolve, reject) => {
		let settled = false;
		const finish = (fn: () => void): void => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			fn();
		};
		const onAbort = (): void => finish(() => reject(new Error(`${agent} via ACPX aborted`)));
		signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => finish(resolve), waitMs);
		timer.unref?.();
	});
}

const ACPX_EXIT_MEANINGS: Readonly<Record<number, string | undefined>> = {
	2: "usage error",
	3: "timeout",
	4: "no session found",
	5: "permission denied",
	130: "interrupted",
};

function acpxJsonErrorMessage(stdout: string): string | undefined {
	const lines = stdout.split(/\r?\n/);
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index] ?? "";
		if (!line.includes('"error"')) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isJsonRecord(parsed) || !isJsonRecord(parsed.error)) continue;
		const data = parsed.error.data;
		const details = isJsonRecord(data) ? acpxStringField(data, "details")?.trim() : undefined;
		const message = details || acpxStringField(parsed.error, "message")?.trim();
		if (message) return message;
	}
	return undefined;
}

function acpxFailureDetail(code: number | null, format: AcpxOutputFormat, stdout: string, stderr: string): string {
	const reported = (format === "json" ? acpxJsonErrorMessage(stdout) : undefined) ?? stderr.trim();
	const detail = reported || (code === null ? undefined : ACPX_EXIT_MEANINGS[code]) || "no error output";
	return detail.slice(0, 300);
}

function quietUsage(stderr: string): string | undefined {
	return stderr.match(/^\[acpx\] tokens: (.+)$/m)?.[1]?.slice(0, 300);
}

function acpxQuietUsage(stderr: string): LlmUsage | null {
	const line = quietUsage(stderr);
	if (!line) return null;
	return acpxUsage((label) => {
		const count = line.match(new RegExp(`(?:^| )${label}=(\\d+)(?: |$)`))?.[1];
		return count === undefined ? null : acpxTokenCount(Number(count));
	});
}

function partialAcpxUsage(format: AcpxOutputFormat, stdout: string, stderr: string): LlmUsage | null {
	if (format !== "json") return acpxQuietUsage(stderr);
	let usage: LlmUsage | null = null;
	for (const line of stdout.split(/\r?\n/)) {
		const parsed: unknown = attempt(() => JSON.parse(line));
		if (isJsonRecord(parsed)) usage = acpxJsonUsage(parsed) ?? usage;
	}
	return usage;
}

function formatEmptyResponseError(
	agent: string,
	diagnostics: AcpxAttemptDiagnostics,
	retryCount: number,
	totalDurationMs: number,
	usage: LlmUsage | null,
): InferenceRunError {
	const fields = [
		`exitCode=${diagnostics.exitCode}`,
		`stdoutBytes=${diagnostics.stdoutBytes}`,
		`stderrBytes=${diagnostics.stderrBytes}`,
		`format=${diagnostics.format}`,
		`sessionId=${diagnostics.sessionId ?? "unknown"}`,
		`stopReason=${diagnostics.stopReason ?? "unknown"}`,
		`usage=${diagnostics.usage ?? "unknown"}`,
		`retryCount=${retryCount}`,
		`durationMs=${Math.round(totalDurationMs)}`,
	];
	return new InferenceRunError(`${agent} via ACPX returned empty response (${fields.join(", ")})`, usage);
}

function runAcpxAttempt(
	config: AcpxProviderConfig,
	prompt: string,
	remainingMs: number,
	signal: AbortSignal | undefined,
	onCleanup?: (cleanup: Promise<void>) => void,
): Promise<LlmGenerateResult> {
	const { bin, args, cwd } = buildAcpxCommand(config, remainingMs);
	const outputFormat = resolveAcpxFormat(config);
	const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
	const startedAt = performance.now();
	return new Promise<LlmGenerateResult>((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		let settled = false;
		let timer: NodeJS.Timeout | undefined;
		let cleanup: Promise<void> | undefined;
		let terminationError: Error | undefined;
		const child = nodeSpawn(bin, args, {
			cwd,
			env: acpxEnv(config, runId),
			stdio: ["pipe", "pipe", "pipe"],
			detached: process.platform !== "win32",
		});
		const finish = async (fn: () => void, cleanupWait: "all" | "termination" | "none" = "all"): Promise<void> => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			cleanup ??= trackAcpxCleanupBarrier(config.agent, cleanupAcpxAgentProcesses(config.agent, runId));
			onCleanup?.(cleanup);
			if (cleanupWait === "all") await cleanup;
			if (cleanupWait === "termination") await waitForAcpxChildTermination(child);
			fn();
		};
		const terminate = (error: Error): void => {
			if (settled || terminationError) return;
			terminationError = error;
			terminateChildProcessTreeWithEscalation(child);
			void finish(
				() => reject(new InferenceRunError(error.message, partialAcpxUsage(outputFormat, stdout, stderr))),
				"termination",
			);
		};
		const onAbort = (): void => terminate(new Error(`${config.agent} via ACPX aborted`));
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		if (!terminationError) {
			timer = setTimeout(
				() => terminate(new Error(`${config.agent} via ACPX timeout after ${Math.ceil(remainingMs)}ms`)),
				remainingMs,
			);
		}
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("error", (error) => {
			if (!terminationError) void finish(() => reject(error));
		});
		child.on(
			"close",
			(code) =>
				void finish(() => {
					if (terminationError) {
						reject(terminationError);
						return;
					}
					if (code !== 0) {
						reject(
							new InferenceRunError(
								`${config.agent} via ACPX exited ${code}: ${acpxFailureDetail(code, outputFormat, stdout, stderr)}`,
								partialAcpxUsage(outputFormat, stdout, stderr),
							),
						);
						return;
					}
					let text: string | undefined;
					let parsed: AcpxParsedJsonOutput | undefined;
					try {
						if (outputFormat === "json") {
							parsed = parseAcpxJsonOutput(stdout, config);
							text = parsed.text;
						} else {
							text = stdout.trim();
						}
					} catch (error) {
						reject(
							new InferenceRunError(
								error instanceof Error ? error.message : String(error),
								partialAcpxUsage(outputFormat, stdout, stderr),
							),
						);
						return;
					}
					if (!text) {
						if (parsed && (!parsed.finalSeen || parsed.sideEffects)) {
							reject(
								new InferenceRunError(
									`${config.agent} via ACPX JSON output did not include a final response`,
									partialAcpxUsage(outputFormat, stdout, stderr),
								),
							);
							return;
						}
						reject(
							new AcpxEmptyResponseError(
								config.agent,
								{
									exitCode: 0,
									stdoutBytes: Buffer.byteLength(stdout),
									stderrBytes: Buffer.byteLength(stderr),
									format: outputFormat,
									durationMs: performance.now() - startedAt,
									sideEffects: parsed?.sideEffects ?? false,
									...(parsed?.sessionId ? { sessionId: parsed.sessionId } : {}),
									...(parsed?.stopReason ? { stopReason: parsed.stopReason } : {}),
									...(parsed?.usage || quietUsage(stderr) ? { usage: parsed?.usage ?? quietUsage(stderr) } : {}),
								},
								parsed ? parsed.tokens : acpxQuietUsage(stderr),
							),
						);
						return;
					}
					resolve({ text, usage: parsed ? parsed.tokens : acpxQuietUsage(stderr) });
				}, "none"),
		);
		if (!terminationError) endStdin(child, prompt);
	});
}

export function createAcpxProvider(config: AcpxProviderConfig): LlmProvider {
	const provider = {
		name: `acpx:${config.agent}${config.model ? `:${config.model}` : ""}`,
		async generate(prompt, opts): Promise<string> {
			return (await provider.generateWithUsage(prompt, opts)).text;
		},
		async generateWithUsage(prompt, opts): Promise<LlmGenerateResult> {
			const timeoutMs = opts?.timeoutMs ?? config.timeoutMs ?? 60_000;
			const deadline = performance.now() + timeoutMs;
			const signal = generateSignal(opts);
			const retries = isSterileAcpxTarget(config) ? resolveEmptyResponseRetries(config) : 0;
			const startedAt = performance.now();
			let lastEmpty: AcpxEmptyResponseError | undefined;
			let spent: LlmUsage | null = null;
			const withSpent = (error: unknown): unknown => {
				if (error instanceof InferenceRunError)
					return new InferenceRunError(error.message, addUsage(spent, error.usage));
				if (spent === null) return error;
				return new InferenceRunError(error instanceof Error ? error.message : String(error), spent);
			};
			for (let attempt = 0; attempt <= retries; attempt += 1) {
				const remainingMs = deadline - performance.now();
				if (remainingMs <= 1) {
					if (lastEmpty) {
						throw formatEmptyResponseError(
							config.agent,
							lastEmpty.diagnostics,
							attempt - 1,
							performance.now() - startedAt,
							spent,
						);
					}
					throw new Error(
						`${config.agent} via ACPX timeout after ${timeoutMs}ms (deadline exceeded waiting for semaphore)`,
					);
				}
				const attemptConfig = attempt === 0 ? config : { ...config, mode: "exec" as const, session: undefined };
				const admission = reserveAcpxAdmission(attemptConfig.agent);
				let cleanup: Promise<void> | undefined;
				try {
					await waitForAcpxAdmission(admission, attemptConfig.agent, deadline, timeoutMs, signal);
					signal?.throwIfAborted();
					const postAdmissionRemainingMs = deadline - performance.now();
					if (postAdmissionRemainingMs <= 1) {
						throw new Error(
							`${config.agent} via ACPX timeout after ${timeoutMs}ms (deadline exceeded waiting for semaphore)`,
						);
					}
					const result = await withLlmConcurrency(
						async () => {
							signal?.throwIfAborted();
							const acquiredRemainingMs = deadline - performance.now();
							if (acquiredRemainingMs <= 1) {
								throw new Error(
									`${config.agent} via ACPX timeout after ${timeoutMs}ms (deadline exceeded waiting for semaphore)`,
								);
							}
							return runAcpxAttempt(attemptConfig, prompt, acquiredRemainingMs, signal, (barrier) => {
								cleanup = barrier;
							});
						},
						postAdmissionRemainingMs,
						"acpx",
						signal,
					);
					if (cleanup) void cleanup.then(admission.release, admission.release);
					else admission.release();
					return { ...result, usage: addUsage(spent, result.usage) };
				} catch (error) {
					if (!(error instanceof AcpxEmptyResponseError)) {
						if (cleanup) void cleanup.then(admission.release, admission.release);
						else admission.release();
						throw withSpent(error);
					}
					await cleanup?.catch(() => undefined);
					admission.release();
					lastEmpty = error;
					spent = addUsage(spent, error.usage);
					if (attempt >= retries) {
						throw formatEmptyResponseError(
							config.agent,
							error.diagnostics,
							attempt,
							performance.now() - startedAt,
							spent,
						);
					}
					const delayMs = calculateAcpxRetryDelayMs(attempt);
					logger.warn("inference", "Retrying sterile ACPX empty response", {
						agent: config.agent,
						attempt: attempt + 1,
						delayMs,
						format: error.diagnostics.format,
						sessionId: error.diagnostics.sessionId ?? "unknown",
						stopReason: error.diagnostics.stopReason ?? "unknown",
					});
					await waitForAcpxRetry(config.agent, delayMs, deadline, signal).catch((waitError: unknown) => {
						throw withSpent(waitError);
					});
				}
			}
			throw new Error(`${config.agent} via ACPX retry loop exhausted`);
		},
		async available(): Promise<boolean> {
			return which(resolveAcpxBin(config)) !== null;
		},
	} satisfies LlmProvider;
	return provider;
}
