import { existsSync, readFileSync } from "node:fs";
import { admitAuthMode } from "../../auth/organization-mode-guard";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DaemonRuntime, NetworkMode } from "@signet/core";
import {
	networkModeFromBindHost,
	normalizeLoopbackHost,
	resolveDaemonRuntime,
	resolveWorkspacePath,
	resolveNetworkBinding,
	resolveWorkspaceLayout,
} from "@signet/core";
import { createAnalyticsCollector } from "../../telemetry/usage/analytics";
import { type AuthConfig, AuthRateLimiter, loadOrCreateSecret, parseAuthConfig } from "../../auth";
import { DEVELOPMENT_ORIGINS } from "../../auth/origins";
import { getDbAccessor, type ReadDb } from "../../db/owner/accessor";
import {
	createProviderTracker,
	type DiagnosticsOptions,
	type DiagnosticsReport,
	getDiagnostics,
	type OpenClawHealth,
} from "../../telemetry/diagnostics/diagnostics";
import type { EmbeddingTrackerHandle } from "../../embeddings/index/tracker";
import { logger } from "../../runtime/logging/logger";
import { loadMemoryConfig, type ResolvedMemoryConfig, readRuntimeConfig } from "../../config/memory-config";
import { createRateLimiter } from "../../db/maintenance/repair-actions";
import type { TelemetryCollector } from "../../telemetry/usage/telemetry";
import { getUpdateState } from "../../runtime/update/system";

export let restartPipelineRuntimeRef:
	| ((memoryCfg: ResolvedMemoryConfig, telemetry?: TelemetryCollector) => Promise<void>)
	| null = null;
export const AGENTS_DIR = resolveWorkspacePath().path;
export const WORKSPACE_LAYOUT = resolveWorkspaceLayout(AGENTS_DIR);
export const DAEMON_DIR = WORKSPACE_LAYOUT.runtime;
export const PID_FILE = join(DAEMON_DIR, "pid");
export const LOG_DIR = join(DAEMON_DIR, "logs");
export const MEMORY_DB = WORKSPACE_LAYOUT.database;
export const SCRIPTS_DIR = join(AGENTS_DIR, "scripts");
export const DAEMON_RUNTIME: DaemonRuntime | null = (() => {
	try {
		return resolveDaemonRuntime(undefined, process.env);
	} catch {
		return null;
	}
})();

export function getCurrentAgentsDir(): string {
	return resolveWorkspacePath().path;
}

export function workspaceRoots(): readonly string[] {
	const current = getCurrentAgentsDir();
	return current === AGENTS_DIR ? [AGENTS_DIR] : [AGENTS_DIR, current];
}

export function getCurrentMemoryDbPath(): string {
	return resolveWorkspaceLayout(getCurrentAgentsDir()).database;
}
export function readEnvTrimmed(key: string): string | undefined {
	const raw = process.env[key];
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeBaseUrl(url: string | undefined): string | undefined {
	if (!url) return undefined;
	return url.endsWith("/") ? url.slice(0, -1) : url;
}

export function parseOriginPort(url: URL): number | null {
	if (url.port.length > 0) {
		const port = Number.parseInt(url.port, 10);
		return Number.isInteger(port) ? port : null;
	}
	if (url.protocol === "http:") return 80;
	if (url.protocol === "https:") return 443;
	return null;
}

export function normalizeOriginHost(host: string): string {
	return host.toLowerCase().replace(/^\[|\]$/g, "");
}

export function isLoopbackOriginHost(host: string): boolean {
	return host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1" || host.startsWith("127.");
}

export function isTailscaleOriginHost(host: string): boolean {
	if (host.endsWith(".ts.net")) return true;
	if (host.startsWith("fd7a:115c:a1e0:")) return true;
	if (!host.startsWith("100.")) return false;
	const parts = host.split(".");
	if (parts.length !== 4) return false;
	const second = Number.parseInt(parts[1], 10);
	return Number.isInteger(second) && second >= 64 && second <= 127;
}

export function parsePort(raw: string | undefined, fallback: number): number {
	const parsed = Number.parseInt(raw ?? "", 10);
	return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535 ? parsed : fallback;
}

export function normalizeRuntimeBaseUrl(url: string | undefined, fallback: string): string {
	const base = normalizeBaseUrl(url) ?? fallback;
	try {
		const parsed = new URL(base);
		parsed.hostname = normalizeLoopbackHost(parsed.hostname);
		return normalizeBaseUrl(parsed.toString()) ?? fallback;
	} catch {
		return base;
	}
}

export function resolveRegistryLlamaCppBaseUrl(provider: string, endpoint: string | undefined): string | undefined {
	if (provider !== "llama-cpp") return undefined;
	return normalizeRuntimeBaseUrl(endpoint, "http://127.0.0.1:8080");
}

export function resolveRegistryOllamaBaseUrl(provider: string, endpoint: string | undefined): string | undefined {
	if (provider !== "ollama") return undefined;
	return normalizeRuntimeBaseUrl(endpoint, "http://127.0.0.1:11434");
}

export function resolveRegistryOpenRouterBaseUrl(provider: string, endpoint: string | undefined): string | undefined {
	if (provider !== "openrouter") return undefined;
	return normalizeRuntimeBaseUrl(endpoint, "https://openrouter.ai/api/v1");
}

export function resolveRegistryOpenAiCompatibleBaseUrl(
	provider: string,
	endpoint: string | undefined,
): string | undefined {
	if (provider !== "openai-compatible") return undefined;
	return normalizeRuntimeBaseUrl(endpoint, "http://127.0.0.1:1234/v1");
}

export function isManagedOpenCodeLocalEndpoint(baseUrl: string): boolean {
	try {
		const parsed = new URL(baseUrl);
		const isLoopbackHost =
			parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
		if (!isLoopbackHost) return false;
		if (parsed.protocol !== "http:") return false;
		const port = parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : 80;
		return port === 4096;
	} catch {
		return false;
	}
}

export function redactUrlForLogs(url: string | undefined): string | undefined {
	if (!url) return undefined;
	try {
		const parsed = new URL(url);
		parsed.username = "";
		parsed.password = "";
		parsed.search = "";
		parsed.hash = "";
		return normalizeBaseUrl(parsed.toString()) ?? url;
	} catch {
		return url;
	}
}

export function readConfiguredNetworkBinding(agentsDir: string): { readonly host: string; readonly bind: string } {
	return resolveNetworkBinding(readRuntimeConfig(agentsDir).network);
}

export const PORT = parsePort(readEnvTrimmed("SIGNET_PORT"), 3850);
export const BIND_OVERRIDE = readEnvTrimmed("SIGNET_BIND") ?? null;

function daemonNetwork(mode: NetworkMode) {
	const { host, bind } = resolveNetworkBinding(mode);
	return {
		mode,
		host: normalizeLoopbackHost(readEnvTrimmed("SIGNET_HOST") ?? host),
		bindHost: normalizeLoopbackHost(BIND_OVERRIDE ?? bind),
	};
}

export let startupNetwork = daemonNetwork("localhost");
export function setStartupNetwork(mode: NetworkMode): void {
	startupNetwork = daemonNetwork(mode);
}
const _ALLOWED_ORIGINS = new Set(DEVELOPMENT_ORIGINS);
export const ALLOWED_ORIGINS = _ALLOWED_ORIGINS;

export function isAllowedOrigin(origin: string | undefined): boolean {
	if (!origin) return false;
	if (ALLOWED_ORIGINS.has(origin)) return true;
	const agentsDir = getCurrentAgentsDir();
	const binding = readConfiguredNetworkBinding(agentsDir);
	const networkMode = networkModeFromBindHost(normalizeLoopbackHost(readEnvTrimmed("SIGNET_BIND") ?? binding.bind));
	const port = parsePort(readEnvTrimmed("SIGNET_PORT"), PORT);
	if (networkMode !== "tailscale") return false;

	try {
		const url = new URL(origin);
		if (url.protocol !== "http:" && url.protocol !== "https:") return false;
		if (parseOriginPort(url) !== port) return false;
		const host = normalizeOriginHost(url.hostname);
		if (isLoopbackOriginHost(host)) return false;
		return isTailscaleOriginHost(host);
	} catch {
		return false;
	}
}
export type RuntimeProviderName =
	| "none"
	| "ollama"
	| "llama-cpp"
	| "acpx"
	| "claude-code"
	| "opencode"
	| "codex"
	| "anthropic"
	| "openrouter"
	| "openai-compatible"
	| "command"
	| "inference";

export type RuntimeSynthesisProviderName =
	| "none"
	| "ollama"
	| "llama-cpp"
	| "acpx"
	| "claude-code"
	| "codex"
	| "opencode"
	| "anthropic"
	| "openrouter"
	| "openai-compatible"
	| "inference";

export interface ProviderRuntimeResolution {
	extraction: {
		configured: string | null;
		resolved: RuntimeProviderName;
		effective: RuntimeProviderName;
		fallbackProvider: RuntimeProviderName;
		status: "active" | "degraded" | "blocked" | "disabled" | "paused";
		degraded: boolean;
		fallbackApplied: boolean;
		reason: string | null;
		blockedBy: readonly string[];
		since: string | null;
	};
	synthesis: {
		configured: string | null;
		resolved: RuntimeSynthesisProviderName | null;
		effective: RuntimeSynthesisProviderName | null;
	};
}

export type ExtractionWorkloadState = ProviderRuntimeResolution["extraction"] & {
	readonly enabled: boolean;
	readonly paused: boolean;
	readonly workerRunning: boolean;
	readonly ready: boolean;
	readonly blockedReason: string | null;
};
export function getExtractionWorkloadState(input: {
	readonly enabled: boolean;
	readonly paused: boolean;
}): ExtractionWorkloadState {
	const base = providerRuntimeResolution.extraction;
	const status = !input.enabled ? "disabled" : input.paused ? "paused" : base.status;
	const blockedReason = status === "blocked" ? base.reason : null;
	return {
		...base,
		status,
		enabled: input.enabled,
		paused: input.paused,
		workerRunning: false,
		ready: status === "active" || status === "degraded",
		blockedReason,
	};
}
export const providerRuntimeResolution: ProviderRuntimeResolution = {
	extraction: {
		configured: null,
		resolved: "claude-code",
		effective: "claude-code",
		fallbackProvider: "llama-cpp",
		status: "active",
		degraded: false,
		fallbackApplied: false,
		reason: null,
		blockedBy: [],
		since: null,
	},
	synthesis: {
		configured: null,
		resolved: null,
		effective: null,
	},
};

export let telemetryRef: TelemetryCollector | undefined;
export let embeddingTrackerHandle: EmbeddingTrackerHandle | null = null;
export let pipelineTransition = false;
export const harnessLastSeen = new Map<string, string>();
export let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
export let checkpointPruneTimer: ReturnType<typeof setInterval> | undefined;
export let shuttingDown = false;
export const bindAbort = new AbortController();
export let diagnosticsCache: {
	readonly report: DiagnosticsReport;
	readonly expiresAt: number;
} | null = null;
export const DIAGNOSTICS_CACHE_TTL_MS = 2000;
export interface OpenClawHeartbeatData {
	readonly pluginVersion: string;
	readonly hooksRegistered: string[];
	readonly lastHookCall: string | null;
	readonly lastError: string | null;
	readonly latencyMs: number;
	readonly lastFailedDelta: number;
	readonly totalSucceeded: number;
	readonly totalFailed: number;
}
export let openClawHeartbeat: { timestamp: string; data: OpenClawHeartbeatData } | null = null;
export const OPENCLAW_STALE_MS = 10 * 60 * 1000;
export const projectionInFlight = new Map<number, Promise<void>>();
export const projectionErrors = new Map<number, { message: string; expires: number }>();
export const PROJECTION_ERROR_TTL_MS = 30_000;

export let authConfig: AuthConfig = parseAuthConfig(undefined, AGENTS_DIR);
export let authSecret: Buffer | null = null;
export let authForgetLimiter = new AuthRateLimiter(60_000, 30);
export let authModifyLimiter = new AuthRateLimiter(60_000, 60);
export let authBatchForgetLimiter = new AuthRateLimiter(60_000, 5);
export let authAdminLimiter = new AuthRateLimiter(60_000, 10);
export let authLoginLimiter = new AuthRateLimiter(60_000, 5);
export let authRecallLlmLimiter = new AuthRateLimiter(60_000, 60);
export const authCrossAgentMessageLimiter = new AuthRateLimiter(60_000, 120);
export const providerTracker = createProviderTracker();
export const analyticsCollector = createAnalyticsCollector();
export const repairLimiter = createRateLimiter();
function getDaemonVersion(): string {
	const envVersion = readEnvTrimmed("SIGNET_VERSION");
	if (envVersion) {
		return envVersion;
	}

	const __filename = fileURLToPath(import.meta.url);
	const __dirname = join(__filename, "..");

	const candidates = [
		join(__dirname, "..", "package.json"),
		join(__dirname, "..", "..", "signetai", "package.json"),
		join(__dirname, "..", "..", "..", "package.json"),
	];

	for (const candidate of candidates) {
		if (!existsSync(candidate)) continue;
		try {
			const raw = readFileSync(candidate, "utf8");
			const parsed = JSON.parse(raw) as { version?: unknown };
			if (typeof parsed.version === "string" && parsed.version) {
				return parsed.version;
			}
		} catch {}
	}

	return "0.0.0";
}

export const CURRENT_VERSION = getDaemonVersion();
export function invalidateDiagnosticsCache(): void {
	diagnosticsCache = null;
}

export function buildOpenClawHealth(): OpenClawHealth {
	if (!openClawHeartbeat) {
		return {
			status: "never-seen",
			lastHeartbeat: null,
			pluginVersion: null,
			hooksRegistered: [],
			hooksSucceeded: 0,
			hooksFailed: 0,
			lastLatencyMs: 0,
			lastError: null,
		};
	}
	const age = Date.now() - new Date(openClawHeartbeat.timestamp).getTime();
	const status = age < OPENCLAW_STALE_MS ? "connected" : "stale";
	const d = openClawHeartbeat.data;
	return {
		status,
		lastHeartbeat: openClawHeartbeat.timestamp,
		pluginVersion: d.pluginVersion,
		hooksRegistered: d.hooksRegistered,
		hooksSucceeded: d.totalSucceeded,
		hooksFailed: d.totalFailed,
		lastLatencyMs: d.latencyMs,
		lastError: d.lastError,
	};
}

export function getDiagnosticsOptions(): DiagnosticsOptions {
	try {
		const cfg = loadMemoryConfig(getCurrentAgentsDir()).pipelineV2;
		return {
			graphEnabled: cfg.graph.enabled,
			traversalPrimary: cfg.traversal?.primary === true,
		};
	} catch (err) {
		logger.warn("diagnostics", "Failed to load graph diagnostics config; defaulting graph health to enabled", {
			error: err instanceof Error ? err.message : String(err),
		});
		return { graphEnabled: true };
	}
}

export function getCachedDiagnosticsReport(): DiagnosticsReport {
	const now = Date.now();
	if (diagnosticsCache !== null && diagnosticsCache.expiresAt > now) {
		return diagnosticsCache.report;
	}

	const diagnosticsOptions = getDiagnosticsOptions();
	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
	const report = getDbAccessor().withReadDb(
		(db: ReadDb) => getDiagnostics(db, providerTracker, getUpdateState(), buildOpenClawHealth(), diagnosticsOptions),
		"db:diagnostics.cached.read",
	);
	diagnosticsCache = {
		report,
		expiresAt: now + DIAGNOSTICS_CACHE_TTL_MS,
	};
	return report;
}
export function getCachedDiagnosticsReportIfFresh(): DiagnosticsReport | null {
	const now = Date.now();
	return diagnosticsCache !== null && diagnosticsCache.expiresAt > now ? diagnosticsCache.report : null;
}

export function setPipelineTransition(value: boolean): void {
	pipelineTransition = value;
}

export function setTelemetryRef(value: TelemetryCollector | undefined): void {
	telemetryRef = value;
}

export function setHeartbeatTimer(value: ReturnType<typeof setInterval> | undefined): void {
	heartbeatTimer = value;
}

export function setCheckpointPruneTimer(value: ReturnType<typeof setInterval> | undefined): void {
	checkpointPruneTimer = value;
}

export function setShuttingDown(value: boolean): void {
	shuttingDown = value;
}

export function setEmbeddingTrackerHandle(value: EmbeddingTrackerHandle | null): void {
	embeddingTrackerHandle = value;
}

export function reloadAuthState(agentsDir: string): void {
	const next = readAuthState(agentsDir);
	if (next) commitAuthState(next);
}

export function readAuthState(agentsDir: string): AuthConfig | null {
	const cfg = loadMemoryConfig(agentsDir);
	if (!cfg.auth) throw new Error("Missing auth section in agent.yaml");
	if (!cfg.auth.rateLimits) throw new Error("Missing rateLimits in auth config");
	if (!admitAuthMode(authConfig, cfg.auth)) {
		logger.warn("auth", "Refused auth.mode change away from team while the organization is claimed", {
			requested: cfg.auth.mode,
		});
		return null;
	}
	return cfg.auth;
}

export function commitAuthState(next: AuthConfig): void {
	authConfig = next;
	authSecret = authConfig.mode !== "local" ? loadOrCreateSecret(authConfig.secretPath) : null;

	if (authConfig.mode !== "local" && !authSecret) {
		logger.error(
			"auth",
			"reloadAuthState: token/team mode active but authSecret is null — all non-local requests will be rejected with 503",
		);
	}

	const rl = authConfig.rateLimits;
	authForgetLimiter = rl.forget
		? new AuthRateLimiter(rl.forget.windowMs, rl.forget.max)
		: new AuthRateLimiter(60_000, 30);
	authModifyLimiter = rl.modify
		? new AuthRateLimiter(rl.modify.windowMs, rl.modify.max)
		: new AuthRateLimiter(60_000, 60);
	authBatchForgetLimiter = rl.batchForget
		? new AuthRateLimiter(rl.batchForget.windowMs, rl.batchForget.max)
		: new AuthRateLimiter(60_000, 5);
	authAdminLimiter = rl.admin ? new AuthRateLimiter(rl.admin.windowMs, rl.admin.max) : new AuthRateLimiter(60_000, 10);
	authLoginLimiter = rl.login ? new AuthRateLimiter(rl.login.windowMs, rl.login.max) : new AuthRateLimiter(60_000, 5);
	authRecallLlmLimiter = rl.recallLlm
		? new AuthRateLimiter(rl.recallLlm.windowMs, rl.recallLlm.max)
		: new AuthRateLimiter(60_000, 60);
}

export function setOpenClawHeartbeat(value: { timestamp: string; data: OpenClawHeartbeatData } | null): void {
	openClawHeartbeat = value;
}
export { AGENTS_DIR as default, getUpdateState };

function readPipelineMode(cfg: ResolvedMemoryConfig["pipelineV2"]): string {
	if (!cfg.enabled) return "disabled";
	if (cfg.paused) return "paused";
	if (cfg.mutationsFrozen) return "frozen";
	if (cfg.shadowMode) return "shadow";
	return "controlled-write";
}

export { readPipelineMode };

export function setRestartPipelineRuntime(
	fn: (memoryCfg: ResolvedMemoryConfig, telemetry?: TelemetryCollector) => Promise<void>,
): void {
	restartPipelineRuntimeRef = fn;
}
