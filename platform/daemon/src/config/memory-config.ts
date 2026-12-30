import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import {
	DEFAULT_PIPELINE_TIMEOUT_MS,
	DEFAULT_PROVIDER_RATE_LIMIT,
	DEFAULT_TELEMETRY_FLUSH_BATCH_SIZE,
	DEFAULT_TELEMETRY_FLUSH_INTERVAL_MS,
	DEFAULT_TELEMETRY_POSTHOG_API_KEY,
	DEFAULT_TELEMETRY_POSTHOG_HOST,
	DREAMING_PASS_TYPES,
	type DreamingConfig,
	type DreamingPassType,
	type DreamingPolicies,
	LOOPBACK_HOST,
	NETWORK_MODES,
	type NetworkMode,
	PIPELINE_FLAGS,
	type PipelineFlag,
	type PipelineV2Config,
	TELEMETRY_DEPLOYMENT_ROLES,
	TELEMETRY_INSTALL_CHANNELS,
	parseRuntimeYaml,
	AGENT_CONFIG_FILE,
	parseRoutingConfig,
	resolveAgentConfigFile,
} from "@signet/core";
import { type AuthConfig, parseAuthConfig } from "../auth/config";
import type { EmbeddingCostRates } from "../embeddings/usage/cost";
import { MAX_LLM_CONCURRENCY } from "../inference/router/llm-concurrency-limits";
import { logger } from "../runtime/logging/logger";
import { ownedRuntimeConfig } from "./runtime-config-store";
import { DEFAULT_DREAMING_POLICIES } from "../dreaming/passes/policies";

export interface EmbeddingConfig {
	provider: "native" | "llama-cpp" | "ollama" | "openai" | "none";
	model: string;
	dimensions: number;
	base_url: string;
	costRates?: EmbeddingCostRates;
	profile?: string;
	indexGeneration?: "staging";
	api_key?: string;
	skipOwnerlessMigrationRows?: boolean;
	promptSubmitTimeoutMs?: number;
	llamaCppMaxInputTokens?: number;
	idleTtlMs?: number;
	preloadNative?: boolean;
	warmNative?: boolean;
	runtime?: NativeEmbeddingRuntime;
	onnxRuntimePath?: string;
}

export type NativeEmbeddingRuntime = "wasm" | "onnxruntime";

export interface MemorySearchConfig {
	top_k: number;
	min_score: number;
	rehearsal_enabled: boolean;
	rehearsal_weight: number;
	rehearsal_half_life_days: number;
	temporal_prior_enabled: boolean;
	temporal_prior_weight: number;
	temporal_prior_half_life_days: number;
	transcript_evidence_limit: number;
}

export { PIPELINE_FLAGS };
export type { PipelineFlag, PipelineV2Config, DreamingConfig };
export function detectLocalTimeZone(): string {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	} catch {
		return "UTC";
	}
}

function isValidTimeZone(timeZone: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone });
		return true;
	} catch {
		return false;
	}
}

const DEFAULT_DREAMING_SURPRISAL = {
	enabled: false,
	sampleSize: 128,
	maxCandidates: 5,
	minObservations: 20,
	neighborCount: 5,
	treeLeafSize: 10,
	minScore: 0.75,
} as const;

export const DEFAULT_DREAMING: DreamingConfig = {
	enabled: true,
	tokenThreshold: 100_000,
	maxPassTokens: 200_000,
	maxInterval: 6 * 60 * 60 * 1_000,
	timeout: 20 * 60 * 1_000,
	maxInputTokens: 128_000,
	maxOutputTokens: null,
	maxConcurrentPasses: 2,
	maxPassesPerScope: 1,
	codemode: false,
	backfillOnFirstRun: true,
	surprisal: DEFAULT_DREAMING_SURPRISAL,
	policies: DEFAULT_DREAMING_POLICIES,
};

const MAX_DREAMING_POLICY_CHARS = 64_000;

function isDreamingPassType(value: string): value is DreamingPassType {
	return DREAMING_PASS_TYPES.some((type) => type === value);
}

interface DreamingPolicyRead {
	readonly policies: DreamingPolicies;
	readonly problems: Readonly<Record<string, string>>;
}

function readDreamingPolicies(memory: unknown): DreamingPolicyRead {
	const policies: Record<DreamingPassType, string> = { ...DEFAULT_DREAMING_POLICIES };
	const problems: Record<string, string> = {};
	const dreaming = isRecord(memory) ? memory.dreaming : undefined;
	const raw = isRecord(dreaming) ? dreaming.policies : undefined;
	if (raw === undefined || raw === null) return { policies, problems };
	if (!isRecord(raw)) {
		problems["dreaming.policies"] = "must be a mapping of pass type to policy text; every pass uses its default policy";
		return { policies, problems };
	}
	for (const [key, value] of Object.entries(raw)) {
		if (!isDreamingPassType(key)) {
			problems[`dreaming.policies.${key}`] = `is not a pass type (${DREAMING_PASS_TYPES.join(", ")}); it is ignored`;
			continue;
		}
		if (value === undefined || value === null) continue;
		if (typeof value !== "string") {
			problems[`dreaming.policies.${key}`] = `is not text; the ${key} pass uses its default policy`;
			continue;
		}
		if (value.length > MAX_DREAMING_POLICY_CHARS) {
			problems[`dreaming.policies.${key}`] =
				`is longer than ${MAX_DREAMING_POLICY_CHARS.toLocaleString("en-US")} characters; the ${key} pass uses its default policy`;
			continue;
		}
		if (value.trim()) policies[key] = value;
	}
	return { policies, problems };
}

export function retiredDreamingIdentityFiles(yaml: Record<string, unknown>): readonly string[] {
	const identity = yaml.identity;
	const special = isRecord(identity) ? identity.special : undefined;
	if (!Array.isArray(special)) return [];
	return special.flatMap((entry) =>
		isRecord(entry) && entry.kind === "dreaming" ? [typeof entry.path === "string" ? entry.path : "(no path)"] : [],
	);
}

function loadDreamingPolicies(memory: unknown): DreamingPolicies {
	const { policies, problems } = readDreamingPolicies(memory);
	for (const [key, problem] of Object.entries(problems)) logger.warn("config", `${key} ${problem}`);
	return policies;
}

class PipelineConfigValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PipelineConfigValidationError";
	}
}

export type ResolvedPipelineV2Config = PipelineV2Config & {
	readonly health: { readonly queue: QueueThresholds };
};

export interface QueueThresholds {
	readonly summaryDeadWarn: number;
	readonly summaryDeadFail: number;
	readonly summaryOldestPendingWarnSec: number;
	readonly summaryOldestPendingFailSec: number;
	readonly summaryOldestDeadWarnSec: number;
	readonly memoryDeadWarn: number;
	readonly memoryDeadFail: number;
	readonly memoryOldestPendingWarnSec: number;
	readonly memoryOldestPendingFailSec: number;
}

export const DEFAULT_QUEUE_THRESHOLDS: QueueThresholds = {
	summaryDeadWarn: 50,
	summaryDeadFail: 500,
	summaryOldestPendingWarnSec: 300,
	summaryOldestPendingFailSec: 1800,
	summaryOldestDeadWarnSec: 86_400,
	memoryDeadWarn: 50,
	memoryDeadFail: 500,
	memoryOldestPendingWarnSec: 300,
	memoryOldestPendingFailSec: 1800,
};

export const DEFAULT_PIPELINE_V2: ResolvedPipelineV2Config = {
	enabled: true,
	paused: false,
	shadowMode: false,
	mutationsFrozen: false,
	semanticContradictionEnabled: true,
	extraction: {
		strength: "low",
		timeout: DEFAULT_PIPELINE_TIMEOUT_MS,
	},
	worker: {
		maxRetries: 3,
		leaseTimeoutMs: 300000,
		maxLlmConcurrency: 2,
	},
	graph: {
		enabled: true,
		boostWeight: 0.15,
		boostTimeoutMs: 500,
	},
	traversal: {
		enabled: true,
		primary: true,
		maxAspectsPerEntity: 20,
		maxAttributesPerAspect: 50,
		maxWriteAspectsPerEntity: 20,
		maxWriteAttributesPerAspect: 50,
		maxDependencyHops: 10,
		minDependencyStrength: 0.3,
		maxBranching: 4,
		maxTraversalPaths: 50,
		minConfidence: 0.5,
		timeoutMs: 500,
		boostWeight: 0.2,
		constraintBudgetChars: 1000,
	},
	reranker: {
		enabled: true,
		model: "",
		crossEncoderModel: "mixedbread-ai/mxbai-rerank-xsmall-v1",
		useExtractionModel: false,
		topN: 20,
		timeoutMs: 2000,
		device: "default",
		onnxRuntimePath: "",
		cudaLibraryPaths: [],
	},
	autonomous: {
		enabled: true,
		frozen: false,
		maintenanceIntervalMs: 30 * 60 * 1000,
		maintenanceMode: "execute",
	},
	repair: {
		reembedCooldownMs: 300000,
		reembedHourlyBudget: 10,
		requeueCooldownMs: 60000,
		requeueHourlyBudget: 50,
		dedupCooldownMs: 600000,
		dedupHourlyBudget: 3,
		dedupSemanticThreshold: 0.92,
		dedupBatchSize: 100,
	},
	documents: {
		workerIntervalMs: 10000,
		chunkSize: 2000,
		chunkOverlap: 200,
		maxContentBytes: 10 * 1024 * 1024,
	},
	guardrails: {
		maxContentChars: 800,
		chunkTargetChars: 600,
		recallTruncateChars: 500,
	},
	continuity: {
		enabled: true,
		promptInterval: 10,
		timeIntervalMs: 900_000,
		maxCheckpointsPerSession: 50,
		retentionDays: 7,
		recoveryBudgetChars: 2000,
	},
	subagents: {
		inheritContext: true,
		tailChars: 3000,
	},
	telemetryEnabled: false,
	telemetry: {
		posthogHost: DEFAULT_TELEMETRY_POSTHOG_HOST,
		posthogApiKey: DEFAULT_TELEMETRY_POSTHOG_API_KEY,
		flushIntervalMs: DEFAULT_TELEMETRY_FLUSH_INTERVAL_MS,
		flushBatchSize: DEFAULT_TELEMETRY_FLUSH_BATCH_SIZE,
		retentionDays: 90,
		memorySearchQaEnabled: false,
		deploymentRole: "unknown",
		installChannel: "unknown",
	},
	embeddingTracker: {
		enabled: true,
		pollMs: 5000,
		batchSize: 8,
	},
	procedural: {
		enabled: true,
		decayRate: 0.99,
		importanceOnInstall: 0.7,
		reconcileIntervalMs: 60000,
	},
	feedback: {
		enabled: true,
		maxAspectWeight: 1.0,
		minAspectWeight: 0.1,
		decayEnabled: false,
		decayRate: 0,
		staleDays: 14,
	},
	hints: {
		enabled: true,
		max: 5,
		timeout: 60000,
		maxTokens: 1024,
		poll: 5000,
	},
	reflections: {
		enabled: true,
		model: "qwen3:4b",
		timeout: 120000,
		maxTokens: 4000,
		schedule: "0 6 * * *",
		timezone: detectLocalTimeZone(),
		count: 3,
	},
	health: { queue: DEFAULT_QUEUE_THRESHOLDS },
};

export const DEFAULT_OLLAMA_BASE_URL = `http://${LOOPBACK_HOST}:11434`;
export const DEFAULT_LLAMACPP_BASE_URL = `http://${LOOPBACK_HOST}:8080`;
export const DEFAULT_LLAMACPP_MAX_INPUT_TOKENS = 1400;
export const NATIVE_EMBEDDING_MAX_INPUT_TOKENS = 2048;
export const MIN_LLAMACPP_MAX_INPUT_TOKENS = 128;
export const MAX_LLAMACPP_MAX_INPUT_TOKENS = 131072;
export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_PROMPT_SUBMIT_EMBEDDING_TIMEOUT_MS = 1000;
export const MIN_PROMPT_SUBMIT_EMBEDDING_TIMEOUT_MS = 1000;
export const MAX_PROMPT_SUBMIT_EMBEDDING_TIMEOUT_MS = 300000;
export const DEFAULT_NATIVE_EMBEDDING_IDLE_TTL_MS = 10 * 60 * 1000;
export const MIN_NATIVE_EMBEDDING_IDLE_TTL_MS = 1000;
export const MAX_NATIVE_EMBEDDING_IDLE_TTL_MS = 24 * 60 * 60 * 1000;

export interface ResolvedMemoryConfig {
	embedding: EmbeddingConfig;
	search: MemorySearchConfig;
	pipelineV2: ResolvedPipelineV2Config;
	dreaming: DreamingConfig;
	dreamingPolicyProblems: Readonly<Record<string, string>>;
	auth: AuthConfig;
}

export class MemoryConfigValidationError extends Error {
	constructor(
		path: string,
		readonly detail: string,
	) {
		super(`${path}: ${detail}`);
	}
}

function absoluteConfigPath(raw: unknown, key: string): string {
	if (raw === undefined || raw === null || raw === "") return "";
	if (typeof raw !== "string") throw new PipelineConfigValidationError(`${key} must be a path string`);
	const trimmed = raw.trim();
	const expanded = trimmed === "~" || trimmed.startsWith("~/") ? join(homedir(), trimmed.slice(1)) : trimmed;
	if (!isAbsolute(expanded)) throw new PipelineConfigValidationError(`${key} must be an absolute path`);
	return expanded;
}

function documentChunkWindow(size: number, overlap: number): { chunkSize: number; chunkOverlap: number } {
	return { chunkSize: size, chunkOverlap: overlap < size ? overlap : Math.floor(size / 2) };
}

function clampPositive(raw: unknown, min: number, max: number, fallback: number): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
	return Math.max(min, Math.min(max, raw));
}

function resolveTelemetryValue<T extends string>(raw: unknown, allowed: readonly T[], fallback: T): T {
	if (typeof raw !== "string") return fallback;
	const normalized = raw.trim().toLowerCase();
	return (allowed as readonly string[]).includes(normalized) ? (normalized as T) : fallback;
}

function clampNonNegative(raw: unknown, max: number, fallback: number): number {
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return fallback;
	return Math.min(max, raw);
}

function parseOptionalPositive(raw: unknown, min: number, max: number): number | undefined {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
	return Math.max(min, Math.min(max, raw));
}

const cost = z.number().nonnegative().optional();
const costs = z.object({ native: cost, "llama-cpp": cost, ollama: cost, openai: cost, openrouter: cost });
const fraction = z.number().min(0).max(1);
const runtimeSchema = z.object({
	embedding: z
		.object({
			provider: z.enum(["local", "native", "llama-cpp", "ollama", "openai", "none"]).optional(),
			model: z.string().default("nomic-embed-text-v1.5"),
			dimensions: z.number().int().positive().default(768),
			base_url: z.string().optional(),
			baseUrl: z.string().optional(),
			endpoint: z.string().optional(),
			api_key: z.string().optional(),
			skipOwnerlessMigrationRows: z.boolean().optional(),
			warmNative: z.boolean().default(true),
			preloadNative: z.boolean().default(false),
			runtime: z.enum(["wasm", "onnxruntime"]).default("wasm"),
			onnxRuntimePath: z.string().optional(),
			promptSubmitTimeoutMs: z.number().default(DEFAULT_PROMPT_SUBMIT_EMBEDDING_TIMEOUT_MS),
			llamaCppMaxInputTokens: z.number().default(DEFAULT_LLAMACPP_MAX_INPUT_TOKENS),
			idleTtlMs: z.number().int().default(DEFAULT_NATIVE_EMBEDDING_IDLE_TTL_MS),
			costRates: costs.optional(),
			cost_rates: costs.optional(),
		})
		.prefault({}),
	search: z
		.object({
			alpha: z.unknown().optional(),
			top_k: z.number().int().positive().optional(),
			min_score: fraction.optional(),
			rehearsal_enabled: z.boolean().default(true),
			rehearsal_weight: fraction.default(0.1),
			rehearsal_half_life_days: z.number().min(1).max(Number.MAX_SAFE_INTEGER).default(30),
			temporal_prior_enabled: z.boolean().default(true),
			temporal_prior_weight: fraction.default(0.15),
			temporal_prior_half_life_days: z.number().min(1).max(365).default(14),
			transcript_evidence_limit: z.number().int().min(0).max(5).default(2),
		})
		.prefault({}),
	memory: z.record(z.string(), z.unknown()).optional(),
	network: z.object({ mode: z.enum(NETWORK_MODES).default("localhost") }).prefault({}),
});
export interface RuntimeConfig {
	readonly path: string | undefined;
	readonly yaml: Record<string, unknown>;
	readonly embedding: EmbeddingConfig;
	readonly search: MemorySearchConfig;
	readonly auth: AuthConfig;
	readonly network: NetworkMode;
}

export interface RuntimeConfigSnapshot {
	readonly runtime: RuntimeConfig;
	readonly memory: ResolvedMemoryConfig;
}

export function readRuntimeConfig(agentsDir: string): RuntimeConfig {
	const owned = ownedRuntimeConfig(agentsDir);
	if (owned) return owned.runtime;
	const { path, source } = readConfigSource(agentsDir);
	return parseRuntimeConfig(agentsDir, path, source);
}

export function parseSnapshot(agentsDir: string, path: string | undefined, source: string): RuntimeConfigSnapshot {
	const runtime = parseRuntimeConfig(agentsDir, path, source);
	return { runtime, memory: resolveMemoryConfig(agentsDir, runtime) };
}

export function parseWorkspaceConfig(agentsDir: string): RuntimeConfigSnapshot {
	const { path, source } = readConfigSource(agentsDir);
	return parseSnapshot(agentsDir, path, source);
}

export function routingProblem(config: RuntimeConfigSnapshot): string | null {
	const routing = parseRoutingConfig(config.runtime.yaml);
	return "error" in routing ? routing.error.message : null;
}

export function parseCandidateConfig(agentsDir: string, source: string): ResolvedMemoryConfig {
	const path = join(agentsDir, AGENT_CONFIG_FILE);
	const candidate = parseSnapshot(agentsDir, path, source);
	const problem = routingProblem(candidate);
	if (problem !== null) throw new MemoryConfigValidationError(path, problem);
	return candidate.memory;
}

function configError(agentsDir: string, path: string | undefined, error: unknown): MemoryConfigValidationError {
	return new MemoryConfigValidationError(
		path ?? join(agentsDir, AGENT_CONFIG_FILE),
		error instanceof Error ? error.message : "invalid runtime configuration",
	);
}

export function readConfigSource(agentsDir: string): { readonly path: string | undefined; readonly source: string } {
	const path = resolveAgentConfigFile(agentsDir) ?? undefined;
	try {
		return { path, source: path ? readFileSync(path, "utf8") : "" };
	} catch (error) {
		throw configError(agentsDir, path, error);
	}
}

function parseRuntimeConfig(agentsDir: string, path: string | undefined, source: string): RuntimeConfig {
	try {
		const yaml = source ? parseRuntimeYaml(source) : {};
		const result = runtimeSchema.safeParse(yaml);
		if (!result.success) throw new Error(`${result.error.issues[0]?.path.join(".")} is invalid`);
		const { embedding, search, network } = result.data;
		const provider = embedding.provider === "local" ? "native" : (embedding.provider ?? "native");
		const active = provider !== "none";
		const endpoint = embedding.base_url ?? embedding.endpoint;
		const endpoints = {
			native: "",
			none: "",
			ollama: DEFAULT_OLLAMA_BASE_URL,
			"llama-cpp": DEFAULT_LLAMACPP_BASE_URL,
			openai: DEFAULT_OPENAI_BASE_URL,
		};
		const rates = embedding.costRates ?? embedding.cost_rates;
		return {
			path,
			yaml,
			network: network.mode,
			auth: parseAuthConfig(yaml.auth, agentsDir),
			embedding: {
				provider,
				model: active ? embedding.model : "nomic-embed-text-v1.5",
				dimensions: active ? embedding.dimensions : 768,
				base_url: active ? (endpoint?.trim() ? endpoint : endpoints[provider]) : "",
				api_key: active ? embedding.api_key : undefined,
				...(embedding.skipOwnerlessMigrationRows ? { skipOwnerlessMigrationRows: true } : {}),
				warmNative: embedding.warmNative,
				preloadNative: embedding.preloadNative,
				...(provider === "native" && embedding.runtime === "onnxruntime" ? { runtime: "onnxruntime" as const } : {}),
				...(embedding.onnxRuntimePath?.trim()
					? { onnxRuntimePath: absoluteConfigPath(embedding.onnxRuntimePath, "embedding.onnxRuntimePath") }
					: {}),
				promptSubmitTimeoutMs: Math.max(
					MIN_PROMPT_SUBMIT_EMBEDDING_TIMEOUT_MS,
					Math.min(MAX_PROMPT_SUBMIT_EMBEDDING_TIMEOUT_MS, embedding.promptSubmitTimeoutMs),
				),
				llamaCppMaxInputTokens: Math.max(
					MIN_LLAMACPP_MAX_INPUT_TOKENS,
					Math.min(MAX_LLAMACPP_MAX_INPUT_TOKENS, embedding.llamaCppMaxInputTokens),
				),
				idleTtlMs: Math.max(
					MIN_NATIVE_EMBEDDING_IDLE_TTL_MS,
					Math.min(MAX_NATIVE_EMBEDDING_IDLE_TTL_MS, embedding.idleTtlMs),
				),
				...(rates && Object.keys(rates).length ? { costRates: rates } : {}),
			},
			search: runtimeSearchConfig(search),
		};
	} catch (error) {
		throw configError(agentsDir, path, error);
	}
}

let retiredAlphaWarned = false;

function runtimeSearchConfig(search: z.infer<typeof runtimeSchema>["search"]): MemorySearchConfig {
	const { alpha, top_k, min_score, ...rest } = search;
	if (alpha !== undefined && !retiredAlphaWarned) {
		retiredAlphaWarned = true;
		logger.warn("config", "search.alpha is retired and ignored; remove it from agent.yaml");
	}
	return { ...rest, top_k: top_k ?? 20, min_score: min_score ?? (alpha === undefined ? 0.1 : 0.3) };
}

function clampFraction(raw: unknown, fallback: number): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
	return Math.max(0, Math.min(1, raw));
}

function isExtractionStrength(v: unknown): v is "low" | "medium" | "high" {
	return typeof v === "string" && ["low", "medium", "high"].includes(v);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectRetiredEmbeddingConfig(yaml: Record<string, unknown>): void {
	if (Object.hasOwn(yaml, "embeddings")) {
		throw new Error(
			"embeddings is retired; configure provider, model, and dimensions under the canonical embedding block instead.",
		);
	}
	const memory = yaml.memory;
	if (isRecord(memory) && Object.hasOwn(memory, "embeddings")) {
		throw new Error(
			"memory.embeddings is retired; configure provider, model, and dimensions under the canonical embedding block instead.",
		);
	}
}

function parseRateLimitConfig(raw: unknown): PipelineV2Config["extraction"]["rateLimit"] | undefined {
	if (!isRecord(raw)) return undefined;
	const maxCallsPerHour = parseOptionalPositive(raw.maxCallsPerHour, 0, 10000);
	const burstSize = parseOptionalPositive(raw.burstSize, 1, 1000);
	const waitTimeoutMs = parseOptionalPositive(raw.waitTimeoutMs, 0, 60000);
	if (maxCallsPerHour === undefined && burstSize === undefined && waitTimeoutMs === undefined) return undefined;
	return {
		maxCallsPerHour: maxCallsPerHour ?? DEFAULT_PROVIDER_RATE_LIMIT.maxCallsPerHour,
		burstSize: burstSize ?? DEFAULT_PROVIDER_RATE_LIMIT.burstSize,
		waitTimeoutMs: waitTimeoutMs ?? DEFAULT_PROVIDER_RATE_LIMIT.waitTimeoutMs,
	};
}

function resolveMaxLlmConcurrency(rawValue: unknown, defaultValue: number): number {
	const env = process.env.SIGNET_MAX_LLM_CONCURRENCY;
	const candidate: unknown = env !== undefined ? Number(env) : rawValue;
	const isValidCandidate = typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 1;
	if (env !== undefined && !isValidCandidate) {
		logger.warn("pipeline", "SIGNET_MAX_LLM_CONCURRENCY is not a valid positive integer, using config/default", {
			value: env,
		});
		return clampPositive(rawValue, 1, MAX_LLM_CONCURRENCY, defaultValue);
	}
	return clampPositive(candidate, 1, MAX_LLM_CONCURRENCY, defaultValue);
}
function envBool(name: string): boolean | undefined {
	const value = process.env[name];
	if (value === undefined) return undefined;
	const normalized = value.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(normalized)) return true;
	if (["0", "false", "no", "off"].includes(normalized)) return false;
	return undefined;
}

const IGNORED_PIPELINE_KEYS = [
	["semanticContradictionTimeoutMs"],
	["minFactConfidenceForWrite"],
	["allowUpdateDelete"],
	["workerPollMs"],
	["claudeCode"],
	["significance"],
	["modelRegistry"],
	["extraction", "minConfidence"],
	["autonomous", "allowUpdateDelete"],
	["procedural", "minImportance"],
	["feedback", "ftsWeightDelta"],
	["feedback", "decayIntervalSessions"],
	["guardrails", "contextBudgetChars"],
	["reflections", "timeWindowHours"],
	["reflections", "maxMemories"],
	["reflections", "maxSummaries"],
] as const;

const warnedIgnoredKeys = new Set<string>();

export function warnIgnoredKeys(root: unknown, prefix: string, paths: readonly (readonly string[])[]): void {
	for (const path of paths) {
		const parent = path.slice(0, -1).reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), root);
		const key = path[path.length - 1];
		const name = `${prefix}.${path.join(".")}`;
		if (key === undefined || !isRecord(parent) || !Object.hasOwn(parent, key) || warnedIgnoredKeys.has(name)) continue;
		warnedIgnoredKeys.add(name);
		logger.warn("config", `${name} is not read and has no effect; remove it from agent.yaml`);
	}
}

function parseQueueThresholds(raw: unknown): QueueThresholds {
	const queue = isRecord(raw) && isRecord(raw.queue) ? raw.queue : {};
	const thresholds: Record<string, number> = {};
	for (const key of Object.keys(DEFAULT_QUEUE_THRESHOLDS)) {
		const value = queue[key];
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
			throw new PipelineConfigValidationError(`memory.pipelineV2.health.queue.${key} must be a non-negative number`);
		}
		thresholds[key] = value;
	}
	return { ...DEFAULT_QUEUE_THRESHOLDS, ...thresholds };
}
export function loadPipelineConfig(yaml: Record<string, unknown>): ResolvedPipelineV2Config {
	const mem = isRecord(yaml.memory) ? yaml.memory : {};
	const raw = isRecord(mem.pipelineV2) ? mem.pipelineV2 : {};
	if (mem.synthesis !== undefined) {
		throw new PipelineConfigValidationError(
			"memory.synthesis is retired; MEMORY.md synthesis follows the canonical inference workload instead.",
		);
	}
	warnIgnoredKeys(raw, "memory.pipelineV2", IGNORED_PIPELINE_KEYS);
	const extractionRaw = raw.extraction as Record<string, unknown> | undefined;
	const workerRaw = raw.worker as Record<string, unknown> | undefined;
	const graphRaw = raw.graph as Record<string, unknown> | undefined;
	const traversalRaw = raw.traversal as Record<string, unknown> | undefined;
	const rerankerRaw = raw.reranker as Record<string, unknown> | undefined;
	const autonomousRaw = raw.autonomous as Record<string, unknown> | undefined;
	const repairRaw = raw.repair as Record<string, unknown> | undefined;
	const documentsRaw = raw.documents as Record<string, unknown> | undefined;
	const guardrailsRaw = raw.guardrails as Record<string, unknown> | undefined;
	const telemetryRaw = raw.telemetry as Record<string, unknown> | undefined;
	const continuityRaw = raw.continuity as Record<string, unknown> | undefined;
	const subagentsRaw = raw.subagents as Record<string, unknown> | undefined;
	const embeddingTrackerRaw = raw.embeddingTracker as Record<string, unknown> | undefined;
	const synthesisValue = raw.synthesis;
	const synthesisRaw = isRecord(synthesisValue) ? synthesisValue : undefined;
	const proceduralRaw = raw.procedural as Record<string, unknown> | undefined;
	const feedbackRaw = raw.feedback as Record<string, unknown> | undefined;
	const hintsRaw = raw.hints as Record<string, unknown> | undefined;
	const reflectionsRaw = raw.reflections as Record<string, unknown> | undefined;
	const d = DEFAULT_PIPELINE_V2;

	function resolveBool(nested: unknown, flat: unknown, fallback: boolean): boolean {
		if (typeof nested === "boolean") return nested;
		if (typeof flat === "boolean") return flat;
		return fallback;
	}
	const legacyRoutingKeys = [
		["memory.pipelineV2.extractionProvider", raw.extractionProvider],
		["memory.pipelineV2.extractionModel", raw.extractionModel],
		["memory.pipelineV2.extractionEndpoint", raw.extractionEndpoint],
		["memory.pipelineV2.extractionBaseUrl", raw.extractionBaseUrl],
		["memory.pipelineV2.extractionFallbackProvider", raw.extractionFallbackProvider],
		["memory.pipelineV2.allowRemoteProviders", raw.allowRemoteProviders],
		["memory.pipelineV2.extraction.provider", extractionRaw?.provider],
		["memory.pipelineV2.extraction.model", extractionRaw?.model],
		["memory.pipelineV2.extraction.endpoint", extractionRaw?.endpoint],
		["memory.pipelineV2.extraction.base_url", extractionRaw?.base_url],
		["memory.pipelineV2.extraction.baseUrl", extractionRaw?.baseUrl],
		["memory.pipelineV2.extraction.fallbackProvider", extractionRaw?.fallbackProvider],
		["memory.pipelineV2.extraction.allowRemoteProviders", extractionRaw?.allowRemoteProviders],
		["memory.pipelineV2.synthesis.provider", synthesisRaw?.provider],
		["memory.pipelineV2.synthesis.model", synthesisRaw?.model],
		["memory.pipelineV2.synthesis.endpoint", synthesisRaw?.endpoint],
		["memory.pipelineV2.synthesis.base_url", synthesisRaw?.base_url],
		["memory.pipelineV2.synthesis.baseUrl", synthesisRaw?.baseUrl],
	];
	const legacyRoutingKey = legacyRoutingKeys.find(([, value]) => value !== undefined);
	if (legacyRoutingKey) {
		throw new PipelineConfigValidationError(
			`${legacyRoutingKey[0]} is retired; configure the canonical inference workload instead.`,
		);
	}
	if (extractionRaw?.command !== undefined || raw.extractionCommand !== undefined) {
		throw new PipelineConfigValidationError(
			"memory.pipelineV2.extraction command configuration is retired; configure the canonical inference workload instead.",
		);
	}
	if (synthesisValue !== undefined) {
		throw new PipelineConfigValidationError(
			"memory.pipelineV2.synthesis is retired; configure the canonical inference workload instead.",
		);
	}
	if (
		raw.writeGate !== undefined ||
		raw.durability !== undefined ||
		raw.writeGateEnabled !== undefined ||
		raw.writeGateThreshold !== undefined ||
		raw.writeGateContinuityDiscount !== undefined
	) {
		throw new PipelineConfigValidationError(
			"memory.pipelineV2.writeGate and durability configuration is retired; Dreaming is the sole semantic writer.",
		);
	}
	if (proceduralRaw?.enrichOnInstall !== undefined || proceduralRaw?.enrichMinDescription !== undefined) {
		throw new PipelineConfigValidationError(
			"memory.pipelineV2.procedural enrichment configuration is retired; skill frontmatter is used as authored.",
		);
	}

	const resolvedTimeout = clampPositive(
		extractionRaw?.timeout ?? raw.extractionTimeout,
		5000,
		300000,
		d.extraction.timeout,
	);
	const maxAW = clampFraction(feedbackRaw?.maxAspectWeight, d.feedback.maxAspectWeight);
	const minAW = clampFraction(feedbackRaw?.minAspectWeight, d.feedback.minAspectWeight);
	const validatedMinAW = minAW > maxAW ? maxAW : minAW;

	return {
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : d.enabled,
		paused: typeof raw.paused === "boolean" ? raw.paused : d.paused,
		shadowMode: typeof raw.shadowMode === "boolean" ? raw.shadowMode : d.shadowMode,
		mutationsFrozen: typeof raw.mutationsFrozen === "boolean" ? raw.mutationsFrozen : d.mutationsFrozen,
		semanticContradictionEnabled:
			typeof raw.semanticContradictionEnabled === "boolean"
				? raw.semanticContradictionEnabled
				: d.semanticContradictionEnabled,

		extraction: {
			strength: (() => {
				const candidate = raw.extractionStrength ?? extractionRaw?.strength;
				return isExtractionStrength(candidate) ? candidate : d.extraction.strength;
			})(),
			timeout: resolvedTimeout,
			rateLimit: parseRateLimitConfig(extractionRaw?.rateLimit),
			structuredOutput: (() => {
				const candidate = extractionRaw?.structuredOutput;
				return typeof candidate === "boolean" ? candidate : undefined;
			})(),
		},

		worker: {
			maxRetries: clampPositive(workerRaw?.maxRetries ?? raw.workerMaxRetries, 1, 10, d.worker.maxRetries),
			leaseTimeoutMs: clampPositive(
				workerRaw?.leaseTimeoutMs ?? raw.leaseTimeoutMs,
				10000,
				600000,
				d.worker.leaseTimeoutMs,
			),
			maxLlmConcurrency: resolveMaxLlmConcurrency(workerRaw?.maxLlmConcurrency, d.worker.maxLlmConcurrency),
		},

		graph: {
			enabled: resolveBool(graphRaw?.enabled, raw.graphEnabled, d.graph.enabled),
			boostWeight: clampFraction(graphRaw?.boostWeight ?? raw.graphBoostWeight, d.graph.boostWeight),
			boostTimeoutMs: clampPositive(
				graphRaw?.boostTimeoutMs ?? raw.graphBoostTimeoutMs,
				50,
				5000,
				d.graph.boostTimeoutMs,
			),
		},

		traversal: {
			enabled: resolveBool(traversalRaw?.enabled, undefined, d.traversal.enabled),
			primary: resolveBool(traversalRaw?.primary, undefined, d.traversal.primary),
			maxAspectsPerEntity: clampPositive(traversalRaw?.maxAspectsPerEntity, 1, 100, d.traversal.maxAspectsPerEntity),
			maxAttributesPerAspect: clampPositive(
				traversalRaw?.maxAttributesPerAspect,
				1,
				200,
				d.traversal.maxAttributesPerAspect,
			),
			maxWriteAspectsPerEntity: clampPositive(
				traversalRaw?.maxWriteAspectsPerEntity,
				1,
				50,
				d.traversal.maxWriteAspectsPerEntity,
			),
			maxWriteAttributesPerAspect: clampPositive(
				traversalRaw?.maxWriteAttributesPerAspect,
				1,
				100,
				d.traversal.maxWriteAttributesPerAspect,
			),
			maxDependencyHops: clampPositive(traversalRaw?.maxDependencyHops, 1, 200, d.traversal.maxDependencyHops),
			minDependencyStrength: clampFraction(traversalRaw?.minDependencyStrength, d.traversal.minDependencyStrength),
			maxBranching: clampPositive(traversalRaw?.maxBranching, 1, 50, d.traversal.maxBranching),
			maxTraversalPaths: clampPositive(traversalRaw?.maxTraversalPaths, 1, 500, d.traversal.maxTraversalPaths),
			minConfidence: clampFraction(traversalRaw?.minConfidence, d.traversal.minConfidence),
			timeoutMs: clampPositive(traversalRaw?.timeoutMs, 50, 5000, d.traversal.timeoutMs),
			boostWeight: clampFraction(traversalRaw?.boostWeight, d.traversal.boostWeight),
			constraintBudgetChars: clampPositive(
				traversalRaw?.constraintBudgetChars,
				200,
				10000,
				d.traversal.constraintBudgetChars,
			),
		},

		reranker: {
			enabled: resolveBool(rerankerRaw?.enabled, raw.rerankerEnabled, d.reranker.enabled),
			model:
				typeof rerankerRaw?.model === "string"
					? rerankerRaw.model
					: typeof raw.rerankerModel === "string"
						? (raw.rerankerModel as string)
						: d.reranker.model,
			crossEncoderModel:
				typeof rerankerRaw?.crossEncoderModel === "string"
					? rerankerRaw.crossEncoderModel.trim()
					: d.reranker.crossEncoderModel,
			useExtractionModel: resolveBool(
				rerankerRaw?.useExtractionModel,
				raw.rerankerUseExtractionModel,
				d.reranker.useExtractionModel,
			),
			topN: clampPositive(rerankerRaw?.topN ?? raw.rerankerTopN, 1, 100, d.reranker.topN),
			timeoutMs: clampPositive(rerankerRaw?.timeoutMs ?? raw.rerankerTimeoutMs, 100, 30000, d.reranker.timeoutMs),
			device: (() => {
				const v = rerankerRaw?.device;
				if (v === undefined) return d.reranker.device;
				if (v === "default" || v === "cuda" || v === "cpu" || v === "metal") return v;
				throw new PipelineConfigValidationError(
					'memory.pipelineV2.reranker.device must be "default", "cpu", "cuda" or "metal"',
				);
			})(),
			onnxRuntimePath: absoluteConfigPath(rerankerRaw?.onnxRuntimePath, "memory.pipelineV2.reranker.onnxRuntimePath"),
			cudaLibraryPaths: (() => {
				const v = rerankerRaw?.cudaLibraryPaths;
				if (v === undefined) return d.reranker.cudaLibraryPaths;
				if (!Array.isArray(v)) {
					throw new PipelineConfigValidationError(
						"memory.pipelineV2.reranker.cudaLibraryPaths must be a list of paths",
					);
				}
				return v.map((entry) => {
					const path = absoluteConfigPath(entry, "memory.pipelineV2.reranker.cudaLibraryPaths");
					if (path === "") {
						throw new PipelineConfigValidationError(
							"memory.pipelineV2.reranker.cudaLibraryPaths entries must be non-empty paths",
						);
					}
					return path;
				});
			})(),
		},

		autonomous: {
			enabled: resolveBool(autonomousRaw?.enabled, raw.autonomousEnabled, d.autonomous.enabled),
			frozen: resolveBool(autonomousRaw?.frozen, raw.autonomousFrozen, d.autonomous.frozen),
			maintenanceIntervalMs: clampPositive(
				autonomousRaw?.maintenanceIntervalMs ?? raw.maintenanceIntervalMs,
				60000,
				86400000,
				d.autonomous.maintenanceIntervalMs,
			),
			maintenanceMode: (() => {
				const v = autonomousRaw?.maintenanceMode ?? raw.maintenanceMode;
				if (v === "execute" || v === "observe") return v;
				return d.autonomous.maintenanceMode;
			})(),
		},

		repair: {
			reembedCooldownMs: clampPositive(
				repairRaw?.reembedCooldownMs ?? raw.repairReembedCooldownMs,
				10000,
				3600000,
				d.repair.reembedCooldownMs,
			),
			reembedHourlyBudget: clampPositive(
				repairRaw?.reembedHourlyBudget ?? raw.repairReembedHourlyBudget,
				1,
				1000,
				d.repair.reembedHourlyBudget,
			),
			requeueCooldownMs: clampPositive(
				repairRaw?.requeueCooldownMs ?? raw.repairRequeueCooldownMs,
				5000,
				3600000,
				d.repair.requeueCooldownMs,
			),
			requeueHourlyBudget: clampPositive(
				repairRaw?.requeueHourlyBudget ?? raw.repairRequeueHourlyBudget,
				1,
				1000,
				d.repair.requeueHourlyBudget,
			),
			dedupCooldownMs: clampPositive(
				repairRaw?.dedupCooldownMs ?? raw.repairDedupCooldownMs,
				10000,
				3600000,
				d.repair.dedupCooldownMs,
			),
			dedupHourlyBudget: clampPositive(
				repairRaw?.dedupHourlyBudget ?? raw.repairDedupHourlyBudget,
				1,
				100,
				d.repair.dedupHourlyBudget,
			),
			dedupSemanticThreshold: clampFraction(
				repairRaw?.dedupSemanticThreshold ?? raw.repairDedupSemanticThreshold,
				d.repair.dedupSemanticThreshold,
			),
			dedupBatchSize: clampPositive(
				repairRaw?.dedupBatchSize ?? raw.repairDedupBatchSize,
				10,
				1000,
				d.repair.dedupBatchSize,
			),
		},

		documents: {
			workerIntervalMs: clampPositive(
				documentsRaw?.workerIntervalMs ?? raw.documentWorkerIntervalMs,
				1000,
				300000,
				d.documents.workerIntervalMs,
			),
			...documentChunkWindow(
				clampPositive(documentsRaw?.chunkSize ?? raw.documentChunkSize, 200, 50000, d.documents.chunkSize),
				clampPositive(documentsRaw?.chunkOverlap ?? raw.documentChunkOverlap, 0, 10000, d.documents.chunkOverlap),
			),
			maxContentBytes: clampPositive(
				documentsRaw?.maxContentBytes ?? raw.documentMaxContentBytes,
				1024,
				100 * 1024 * 1024,
				d.documents.maxContentBytes,
			),
		},

		guardrails: {
			maxContentChars: clampPositive(guardrailsRaw?.maxContentChars, 50, 100000, d.guardrails.maxContentChars),
			chunkTargetChars: clampPositive(guardrailsRaw?.chunkTargetChars, 50, 50000, d.guardrails.chunkTargetChars),
			recallTruncateChars: clampPositive(
				guardrailsRaw?.recallTruncateChars,
				50,
				100000,
				d.guardrails.recallTruncateChars,
			),
		},

		continuity: {
			enabled: resolveBool(continuityRaw?.enabled, undefined, d.continuity.enabled),
			promptInterval: clampPositive(continuityRaw?.promptInterval, 1, 1000, d.continuity.promptInterval),
			timeIntervalMs: clampPositive(continuityRaw?.timeIntervalMs, 60000, 3600000, d.continuity.timeIntervalMs),
			maxCheckpointsPerSession: clampPositive(
				continuityRaw?.maxCheckpointsPerSession,
				1,
				500,
				d.continuity.maxCheckpointsPerSession,
			),
			retentionDays: clampPositive(continuityRaw?.retentionDays, 1, 90, d.continuity.retentionDays),
			recoveryBudgetChars: clampPositive(
				continuityRaw?.recoveryBudgetChars,
				200,
				10000,
				d.continuity.recoveryBudgetChars,
			),
		},
		subagents: {
			inheritContext: resolveBool(subagentsRaw?.inheritContext, undefined, d.subagents.inheritContext),
			tailChars: clampNonNegative(subagentsRaw?.tailChars, 20000, d.subagents.tailChars),
		},

		telemetryEnabled: typeof raw.telemetryEnabled === "boolean" ? raw.telemetryEnabled : d.telemetryEnabled,
		telemetry: {
			posthogHost: typeof telemetryRaw?.posthogHost === "string" ? telemetryRaw.posthogHost : d.telemetry.posthogHost,
			posthogApiKey:
				typeof telemetryRaw?.posthogApiKey === "string" ? telemetryRaw.posthogApiKey : d.telemetry.posthogApiKey,
			flushIntervalMs: clampPositive(telemetryRaw?.flushIntervalMs, 5000, 600000, d.telemetry.flushIntervalMs),
			flushBatchSize: clampPositive(telemetryRaw?.flushBatchSize, 1, 500, d.telemetry.flushBatchSize),
			retentionDays: clampPositive(telemetryRaw?.retentionDays, 1, 365, d.telemetry.retentionDays),
			memorySearchQaEnabled: resolveBool(
				telemetryRaw?.memorySearchQaEnabled,
				undefined,
				d.telemetry.memorySearchQaEnabled,
			),
			deploymentRole: resolveTelemetryValue(
				telemetryRaw?.deploymentRole,
				TELEMETRY_DEPLOYMENT_ROLES,
				d.telemetry.deploymentRole ?? "unknown",
			),
			installChannel: resolveTelemetryValue(
				telemetryRaw?.installChannel,
				TELEMETRY_INSTALL_CHANNELS,
				d.telemetry.installChannel ?? "unknown",
			),
		},

		embeddingTracker: {
			enabled: resolveBool(embeddingTrackerRaw?.enabled, undefined, d.embeddingTracker.enabled),
			pollMs: clampPositive(embeddingTrackerRaw?.pollMs, 1000, 60000, d.embeddingTracker.pollMs),
			batchSize: clampPositive(embeddingTrackerRaw?.batchSize, 1, 20, d.embeddingTracker.batchSize),
		},

		procedural: {
			enabled: resolveBool(proceduralRaw?.enabled, undefined, d.procedural.enabled),
			decayRate: clampFraction(proceduralRaw?.decayRate, d.procedural.decayRate),
			importanceOnInstall: clampFraction(proceduralRaw?.importanceOnInstall, d.procedural.importanceOnInstall),
			reconcileIntervalMs: clampPositive(
				proceduralRaw?.reconcileIntervalMs,
				10000,
				600000,
				d.procedural.reconcileIntervalMs,
			),
		},

		feedback: {
			enabled: resolveBool(feedbackRaw?.enabled, undefined, d.feedback.enabled),
			maxAspectWeight: maxAW,
			minAspectWeight: validatedMinAW,
			decayEnabled: resolveBool(feedbackRaw?.decayEnabled, undefined, d.feedback.decayEnabled),
			decayRate: clampFraction(feedbackRaw?.decayRate, d.feedback.decayRate),
			staleDays: clampPositive(feedbackRaw?.staleDays, 1, 365, d.feedback.staleDays),
		},

		hints: {
			enabled: resolveBool(hintsRaw?.enabled, undefined, d.hints.enabled),
			max: clampPositive(hintsRaw?.max, 1, 10, d.hints.max),
			timeout: clampPositive(hintsRaw?.timeout, 5000, 120000, d.hints.timeout),
			maxTokens: clampPositive(hintsRaw?.maxTokens, 64, 8192, d.hints.maxTokens),
			poll: clampPositive(hintsRaw?.poll, 1000, 60000, d.hints.poll),
		},

		reflections: {
			enabled: resolveBool(reflectionsRaw?.enabled, undefined, d.reflections.enabled),
			model:
				typeof reflectionsRaw?.model === "string" && reflectionsRaw.model.trim().length > 0
					? reflectionsRaw.model
					: d.reflections.model,
			timeout: clampPositive(reflectionsRaw?.timeout, 5000, 300000, d.reflections.timeout),
			maxTokens: clampPositive(reflectionsRaw?.maxTokens, 500, 16000, d.reflections.maxTokens),
			schedule:
				typeof reflectionsRaw?.schedule === "string" && reflectionsRaw.schedule.trim().length > 0
					? reflectionsRaw.schedule
					: d.reflections.schedule,
			timezone:
				typeof reflectionsRaw?.timezone === "string" && isValidTimeZone(reflectionsRaw.timezone)
					? reflectionsRaw.timezone
					: d.reflections.timezone,
			count: clampPositive(reflectionsRaw?.count, 1, 6, d.reflections.count),
		},
		health: { queue: parseQueueThresholds(raw.health) },
	};
}

function clampWarn(field: string, raw: unknown, min: number, max: number, fallback: number): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
	const clamped = Math.max(min, Math.min(max, raw));
	if (clamped !== raw) {
		logger.warn("config", `dreaming.${field} out of range [${min}, ${max}]: ${raw} → clamped to ${clamped}`);
	}
	return clamped;
}

export function loadDreamingConfig(yaml: Record<string, unknown>): DreamingConfig {
	const mem = isRecord(yaml.memory) ? yaml.memory : {};
	const raw = isRecord(mem.dreaming) ? mem.dreaming : {};
	const dd = DEFAULT_DREAMING;
	const defaultSurprisal = dd.surprisal;
	const surprisal = raw.surprisal as Record<string, unknown> | undefined;
	return {
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : dd.enabled,
		tokenThreshold: clampWarn("tokenThreshold", raw.tokenThreshold, 10_000, 1_000_000, dd.tokenThreshold),
		maxPassTokens: clampWarn("maxPassTokens", raw.maxPassTokens, 10_000, 2_000_000, dd.maxPassTokens),
		maxInterval: clampWarn("maxInterval", raw.maxInterval, 5 * 60 * 1_000, 7 * 24 * 60 * 60 * 1_000, dd.maxInterval),
		timeout: clampWarn("timeout", raw.timeout, 30_000, 1_800_000, dd.timeout),
		maxInputTokens: clampWarn("maxInputTokens", raw.maxInputTokens, 8_000, 1_000_000, dd.maxInputTokens),
		maxOutputTokens:
			typeof raw.maxOutputTokens === "number" && Number.isFinite(raw.maxOutputTokens)
				? clampWarn("maxOutputTokens", raw.maxOutputTokens, 1_000, 1_000_000, 1_000)
				: dd.maxOutputTokens,
		maxConcurrentPasses: Math.floor(
			clampWarn("maxConcurrentPasses", raw.maxConcurrentPasses, 1, MAX_LLM_CONCURRENCY, dd.maxConcurrentPasses),
		),
		maxPassesPerScope: Math.floor(clampWarn("maxPassesPerScope", raw.maxPassesPerScope, 1, 16, dd.maxPassesPerScope)),
		codemode: typeof raw.codemode === "boolean" ? raw.codemode : dd.codemode,
		backfillOnFirstRun: typeof raw.backfillOnFirstRun === "boolean" ? raw.backfillOnFirstRun : dd.backfillOnFirstRun,
		surprisal: {
			enabled: typeof surprisal?.enabled === "boolean" ? surprisal.enabled : defaultSurprisal.enabled,
			sampleSize: clampWarn("surprisal.sampleSize", surprisal?.sampleSize, 20, 500, defaultSurprisal.sampleSize),
			maxCandidates: clampWarn(
				"surprisal.maxCandidates",
				surprisal?.maxCandidates,
				1,
				20,
				defaultSurprisal.maxCandidates,
			),
			minObservations: clampWarn(
				"surprisal.minObservations",
				surprisal?.minObservations,
				8,
				500,
				defaultSurprisal.minObservations,
			),
			neighborCount: clampWarn(
				"surprisal.neighborCount",
				surprisal?.neighborCount,
				1,
				32,
				defaultSurprisal.neighborCount,
			),
			treeLeafSize: clampWarn("surprisal.treeLeafSize", surprisal?.treeLeafSize, 2, 64, defaultSurprisal.treeLeafSize),
			minScore: clampWarn("surprisal.minScore", surprisal?.minScore, 0, 1, defaultSurprisal.minScore),
		},
		policies: loadDreamingPolicies(mem),
	};
}
export function graphWriteCaps(cfg: ResolvedMemoryConfig): {
	readonly maxAspectsPerEntity: number;
	readonly maxAttributesPerAspect: number;
} {
	const traversal = cfg.pipelineV2.traversal;
	return {
		maxAspectsPerEntity: traversal.maxWriteAspectsPerEntity,
		maxAttributesPerAspect: traversal.maxWriteAttributesPerAspect,
	};
}

export function loadMemoryConfig(agentsDir: string): ResolvedMemoryConfig {
	return ownedRuntimeConfig(agentsDir)?.memory ?? parseWorkspaceConfig(agentsDir).memory;
}
function resolveMemoryConfig(agentsDir: string, config: RuntimeConfig): ResolvedMemoryConfig {
	try {
		rejectRetiredEmbeddingConfig(config.yaml);
		const warmNative = envBool("SIGNET_EMBEDDING_WARM_NATIVE");
		return {
			embedding: { ...config.embedding, ...(warmNative === undefined ? {} : { warmNative }) },
			search: config.search,
			auth: config.auth,
			pipelineV2: loadPipelineConfig(config.yaml),
			dreaming: loadDreamingConfig(config.yaml),
			dreamingPolicyProblems: readDreamingPolicies(config.yaml.memory).problems,
		};
	} catch (error) {
		throw configError(agentsDir, config.path, error);
	}
}
