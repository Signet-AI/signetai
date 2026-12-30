import {
	attempt,
	type DaemonHealthState,
	describeDaemonPhase,
	type LiveDaemonHealthState,
	probeDaemonHealth,
	waitForDaemonReadiness,
	LAUNCHD_DAEMON_LABEL,
	launchdDaemonLabel,
	launchdDaemonLegacyPlistPath,
	launchdDaemonPlistPath,
	resolveWorkspaceLayout,
	PRIVATE_DIRECTORY_MODE,
	spawnHidden as spawn,
	spawnSyncHidden as spawnSync,
	type SpawnSyncReturns,
} from "@signet/core";
import { atomicFileWrite } from "@signet/core/private-state";
import { randomUUID } from "node:crypto";
import { assertHostPortAvailable, probeOwnedDaemon, sameWorkspace } from "./host-target.js";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, connect } from "node:net";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import {
	DAEMON_RUNTIME_ENV,
	buildLaunchdEnvironment,
	buildLaunchdPlist,
	formatWorkspacePreflightError,
	parseDaemonRuntime,
	parseSimpleYaml,
	preflightWorkspace,
	resolveDaemonRuntime,
	findLaunchdExecutable,
	isExecutableFile,
	resolveSignetDaemonUrl,
	WORKSPACE_ENV_KEYS,
	type DaemonRuntime,
	type SchemaType,
} from "@signet/core";
import { formatInspectorEndpoint, parseInspectorEndpoint } from "./inspector-proxy.js";
import type { createDaemonClient } from "./daemon.js";
import { type DaemonLaunchSpec, forwardedDaemonEnvironment, resolveDaemonLaunchSpec } from "./daemon-launch-spec.js";
import { resolveDaemonNetwork } from "./network.js";
import { normalizeWorkspacePath, resolveAgentsDir } from "./workspace.js";

export const AGENTS_DIR = resolveAgentsDir().path;
export const DEFAULT_PORT = 3850;

function readConfiguredDaemonUrl(agentsDir: string): string | undefined {
	const file = join(agentsDir, "agent.yaml");
	if (!existsSync(file)) return undefined;
	try {
		const config = parseSimpleYaml(readFileSync(file, "utf-8")) as Record<string, unknown>;
		const daemon = config.daemon;
		if (typeof daemon !== "object" || daemon === null || Array.isArray(daemon)) return undefined;
		const url = Reflect.get(daemon, "url");
		return typeof url === "string" && url.trim().length > 0 ? url.trim() : undefined;
	} catch {
		return undefined;
	}
}

export function resolveDaemonProbeUrls(
	agentsDir = AGENTS_DIR,
	env: Record<string, string | undefined> = process.env,
): string[] {
	let primary: string;
	try {
		primary = resolveSignetDaemonUrl({
			env,
			defaultHost: "127.0.0.1",
			defaultPort: DEFAULT_PORT,
			configUrl: readConfiguredDaemonUrl(agentsDir),
		});
	} catch {
		primary = `http://127.0.0.1:${DEFAULT_PORT}`;
	}
	const parsed = new URL(primary);
	if (parsed.hostname !== "127.0.0.1") return [primary];
	const ipv6 = new URL(primary);
	ipv6.hostname = "[::1]";
	return [primary, ipv6.toString().replace(/\/$/, "")];
}

export type DaemonHealthProbeStatus =
	| "healthy"
	| "degraded"
	| "starting"
	| "migrating"
	| "start-failed"
	| "shutting-down"
	| "listener-unhealthy"
	| "process-unhealthy"
	| "stale-artifact"
	| "absent";

export interface DaemonHealthProbe {
	readonly status: DaemonHealthProbeStatus;
	readonly detail: string;
	readonly url: string | null;
	readonly listenerPresent: boolean;
	readonly processPid: number | null;
	readonly stalePid: number | null;
	readonly readinessReasons?: readonly string[];
	readonly metadataUnavailable?: boolean;
	readonly lastExit?: DaemonLastExit | null;
}

export interface DaemonLastExit {
	readonly state: "starting" | "running" | "clean" | "error";
	readonly pid: number;
	readonly version: string;
	readonly startedAt: string;
	readonly runtime?: DaemonRuntime;
	readonly systemdUnit?: string;
	readonly startAttemptId?: string;
	readonly exitedAt?: string;
	readonly exitCode?: number;
	readonly reason?: string;
	readonly error?: string;
}
export function readDaemonLifecycleRecord(agentsDir: string): DaemonLastExit | null {
	try {
		const raw = readFileSync(join(resolveWorkspaceLayout(agentsDir).runtime, "lifecycle.json"), "utf-8");
		const parsed = JSON.parse(raw) as Partial<DaemonLastExit>;
		if (typeof parsed.state !== "string" || typeof parsed.pid !== "number") return null;
		const { runtime: rawRuntime, ...record } = parsed;
		const runtime = parseDaemonRuntime(rawRuntime);
		return runtime === null ? (record as DaemonLastExit) : ({ ...record, runtime } as DaemonLastExit);
	} catch {
		return null;
	}
}

export interface DaemonOpenClawHealthSummary {
	readonly status: "connected" | "stale" | "never-seen";
	readonly lastHeartbeat: string | null;
	readonly pluginVersion: string | null;
	readonly hooksRegistered: readonly string[];
	readonly hooksSucceeded: number;
	readonly hooksFailed: number;
	readonly lastLatencyMs: number;
	readonly lastError: string | null;
}

export interface DaemonResourceUsage {
	readonly rss: number | null;
	readonly heapUsed: number | null;
	readonly physicalFootprint: number | null;
	readonly peakPhysicalFootprint: number | null;
}

interface DaemonInstance {
	readonly baseUrl: string;
	readonly workspacePath: string | null;
	readonly pid: number | null;
	readonly uptime: number | null;
	readonly version: string | null;
	readonly runtime: DaemonRuntime | null;
	readonly host: string | null;
	readonly bindHost: string | null;
	readonly networkMode: string | null;
	readonly resources: DaemonResourceUsage | null;
	readonly extraction: {
		readonly configured: string | null;
		readonly resolved: string | null;
		readonly effective: string | null;
		readonly fallbackProvider: string | null;
		readonly status: string | null;
		readonly degraded: boolean;
		readonly reason: string | null;
		readonly blockedBy: readonly string[];
		readonly since: string | null;
		readonly enabled: boolean;
		readonly paused: boolean;
		readonly workerRunning: boolean;
		readonly ready: boolean;
		readonly blockedReason: string | null;
		readonly hasWorkloadState: boolean;
	} | null;
	readonly dreaming: {
		readonly enabled: boolean;
		readonly workerRunning: boolean;
		readonly blockedBy: DreamingBlockedBy | null;
	} | null;
	readonly workspaceStats: WorkspaceStatusSummaryFromStatus | null;
	readonly workspaceLayoutUpgrade: string | null;
	readonly transcripts: {
		readonly pending: number;
		readonly failed: number;
		readonly dead: number;
		readonly quarantined: number;
		readonly stuckSessions: number;
		readonly waiting: number;
		readonly dropped: number;
	} | null;
	readonly health: {
		readonly score: number | null;
		readonly status: string | null;
	} | null;
	readonly queue: {
		readonly memory: QueueCountsFromStatus | null;
		readonly summary: QueueCountsFromStatus | null;
	} | null;
	readonly scheduler: DreamingSchedulerStatusFromStatus | null;
	readonly probe: DaemonHealthProbe;
	readonly openclaw: DaemonOpenClawHealthSummary | null;
}

type DreamingBlockedBy = "disabled" | "paused" | "frozen" | "no_provider";

interface DreamingSchedulerStatusFromStatus {
	readonly status: "idle" | "deferred" | "blocked";
	readonly reason: "queue_pressure" | "system_pressure" | "inference_unavailable" | null;
	readonly checkedAt: string | null;
}

interface QueueCountsFromStatus {
	readonly pending: number | null;
	readonly leased: number | null;
	readonly completed: number | null;
	readonly failed: number | null;
	readonly dead: number | null;
	readonly oldestAgeSec: number | null;
	readonly oldestDeadAgeSec: number | null;
	readonly lastError: string | null;
	readonly completeness: "exact" | "truncated" | "unknown";
}

interface WorkspaceStatusSummaryFromStatus {
	readonly agentId: string;
	readonly memoryCount: number;
	readonly capturedSessionCount: number | null;
	readonly schema: SchemaType;
	readonly needsMigration: boolean;
	readonly ontology: {
		readonly entityCount: number;
		readonly aspectCount: number;
		readonly attributeCount: number;
		readonly claimCount: number;
		readonly constraintCount: number;
		readonly dependencyCount: number;
		readonly unassignedMemoryCount: number;
		readonly coveragePercent: number;
	};
}

interface DaemonProbeDeps {
	readonly daemonPaths?: readonly string[];
	readonly isAlive?: (pid: number) => boolean;
	readonly readCmd?: (pid: number) => string | null;
	readonly readEnv?: (pid: number) => string | null;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const cliDir = dirname(__dirname);
const pkgDir = dirname(cliDir);

export const DAEMON_JS_WORKER_FILES = [
	"db-owner-worker.js",
	"native-memory-source-worker.js",
	"embedding-worker.js",
	"harness-install-worker.js",
	"dreaming-token-worker.js",
	"transcript-recovery-child.js",
	"transcript-recovery-supervisor.js",
] as const;

const DAEMON_JS_REQUIRED_ASSETS = ["tokenizer WASM"] as const;
const DAEMON_JS_EXTERNAL_DEPENDENCIES = ["@firecrawl/anydoc"] as const;

function currentNativeExecutablePath(execPath: string = process.execPath): string | null {
	const name = basename(execPath).toLowerCase();
	if (name === "bun" || name === "bun.exe" || name === "node" || name === "node.exe") return null;
	return execPath;
}

function pidFile(agentsDir: string): string {
	return join(resolveWorkspaceLayout(agentsDir).runtime, "pid");
}

export function resolveDaemonPaths(env: NodeJS.ProcessEnv = process.env): string[] {
	const currentNativeExecutable = currentNativeExecutablePath();
	const bundledJsDaemon = env.SIGNET_DIR ? join(env.SIGNET_DIR, "runtime", "daemon-js", "daemon.js") : null;
	const bundledRuntimePaths = [bundledJsDaemon];
	return [
		currentNativeExecutable,
		...bundledRuntimePaths,
		join(__dirname, "daemon.js"),
		join(cliDir, "daemon.js"),
		join(pkgDir, "..", "daemon", "dist", "daemon.js"),
		join(pkgDir, "..", "daemon", "src", "daemon.ts"),
	]
		.filter((path): path is string => path !== null)
		.filter((path, index, items) => items.indexOf(path) === index);
}
export function resolveDaemonPath(env: NodeJS.ProcessEnv = process.env): string | null {
	return resolveDaemonPaths(env).find((path) => existsSync(path)) ?? null;
}

export interface DaemonJsBundleInspection {
	readonly daemonPath: string;
	readonly valid: boolean;
	readonly missing: readonly string[];
}

function uniquePaths(paths: readonly string[]): string[] {
	return paths.filter((path, index) => paths.indexOf(path) === index);
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function directoryHasEntries(path: string): boolean {
	try {
		return readdirSync(path).length > 0;
	} catch {
		return false;
	}
}

function findBundleAsset(bundleDir: string, name: string): string | null {
	const roots = uniquePaths([bundleDir, dirname(bundleDir)]);
	for (const root of roots) {
		const candidate = join(root, name);
		if (isFile(candidate)) return candidate;
	}
	return null;
}

function findBundleDirectory(bundleDir: string, name: string): string | null {
	const roots = uniquePaths([bundleDir, dirname(bundleDir)]);
	for (const root of roots) {
		const candidate = join(root, name);
		try {
			if (statSync(candidate).isDirectory()) return candidate;
		} catch {}
	}
	return null;
}

function findDependencyDirectory(bundleDir: string): string | null {
	const candidates = [
		join(bundleDir, "vendor", "node_modules"),
		join(bundleDir, "node_modules"),
		join(dirname(bundleDir), "node_modules"),
	];
	for (const nodeModules of uniquePaths(candidates)) {
		if (
			DAEMON_JS_EXTERNAL_DEPENDENCIES.every((dependency) => {
				try {
					return statSync(join(nodeModules, dependency)).isDirectory();
				} catch {
					return false;
				}
			})
		)
			return nodeModules;
	}
	return null;
}

export function resolveDaemonJsNodePath(daemonPath: string): string | null {
	if (!isJavaScriptDaemonPath(daemonPath)) return null;
	return findDependencyDirectory(dirname(daemonPath));
}

function appendNodePath(path: string | null, existing: string | undefined): string | undefined {
	if (path === null) return existing;
	if (!existing) return path;
	return `${path}${delimiter}${existing}`;
}

export function resolveDaemonJsWasmPath(daemonPath: string): string | null {
	if (!isJavaScriptDaemonPath(daemonPath)) return null;
	const bundleDir = dirname(daemonPath);
	const roots = uniquePaths([bundleDir, dirname(bundleDir)]);
	for (const root of roots) {
		const candidates = [
			join(root, "vendor", "tiktoken_bg.wasm"),
			join(root, "node_modules", "tiktoken", "tiktoken_bg.wasm"),
		];
		const path = candidates.find(isFile);
		if (path) return path;
	}
	return null;
}
export function inspectDaemonJsBundle(daemonPath: string): DaemonJsBundleInspection {
	const missing: string[] = [];
	const bundleDir = dirname(daemonPath);
	if (!isFile(daemonPath) || !daemonPath.endsWith(".js")) missing.push("daemon.js");
	for (const worker of DAEMON_JS_WORKER_FILES) {
		if (!isFile(join(bundleDir, worker))) missing.push(worker);
	}
	if (findBundleAsset(bundleDir, join("dashboard", "index.html")) === null) missing.push("dashboard/index.html");
	const skills = findBundleDirectory(bundleDir, "skills");
	if (skills === null || !directoryHasEntries(skills)) missing.push("skills");
	if (findDependencyDirectory(bundleDir) === null) missing.push(...DAEMON_JS_EXTERNAL_DEPENDENCIES);
	if (resolveDaemonJsWasmPath(daemonPath) === null) missing.push(...DAEMON_JS_REQUIRED_ASSETS);
	return { daemonPath, valid: missing.length === 0, missing };
}

function bunJsDaemonCandidates(env: NodeJS.ProcessEnv): string[] {
	return uniquePaths(
		[
			env.SIGNET_DAEMON_JS_PATH,
			env.SIGNET_DIR ? join(env.SIGNET_DIR, "runtime", "daemon-js", "daemon.js") : null,
			join(__dirname, "daemon.js"),
			join(cliDir, "daemon.js"),
			join(pkgDir, "..", "daemon", "dist", "daemon.js"),
			join(pkgDir, "..", "..", "platform", "daemon", "dist", "daemon.js"),
			join(process.cwd(), "platform", "daemon", "dist", "daemon.js"),
		].filter((path): path is string => typeof path === "string"),
	);
}

export function inspectBunJsDaemonBundles(env: NodeJS.ProcessEnv = process.env): DaemonJsBundleInspection[] {
	return bunJsDaemonCandidates(env).map((path) => inspectDaemonJsBundle(path));
}

export function resolveBunJsDaemonBundle(env: NodeJS.ProcessEnv = process.env): DaemonJsBundleInspection | null {
	const explicitPath = env.SIGNET_DAEMON_JS_PATH?.trim();
	if (explicitPath) return inspectDaemonJsBundle(explicitPath);
	if (env.SIGNET_DIR?.trim()) {
		return inspectDaemonJsBundle(join(env.SIGNET_DIR, "runtime", "daemon-js", "daemon.js"));
	}
	return inspectBunJsDaemonBundles(env).find((bundle) => bundle.valid) ?? null;
}

export function resolveBunJsDaemonPath(env: NodeJS.ProcessEnv = process.env): string | null {
	return resolveBunJsDaemonBundle(env)?.daemonPath ?? null;
}

export function describeBunJsDaemonUnavailable(env: NodeJS.ProcessEnv = process.env): string {
	const inspections = inspectBunJsDaemonBundles(env);
	const existing = inspections.find((bundle) => existsSync(bundle.daemonPath));
	if (existing) return `Bun JavaScript daemon bundle is incomplete: missing ${existing.missing.join(", ")}.`;
	return "Bun JavaScript daemon bundle not found. Build @signet/daemon before selecting --runtime=bun-js.";
}
export function resolveDaemonPathForRuntime(
	runtime: DaemonRuntime,
	env: NodeJS.ProcessEnv = process.env,
	preferredDaemonPath?: string,
): string | null {
	if (runtime === "bun-js") {
		if (preferredDaemonPath) {
			const inspection = inspectDaemonJsBundle(preferredDaemonPath);
			return inspection.valid ? preferredDaemonPath : null;
		}
		const bundle = resolveBunJsDaemonBundle(env);
		return bundle?.valid ? bundle.daemonPath : null;
	}
	if (preferredDaemonPath) {
		if (isJavaScriptDaemonPath(preferredDaemonPath)) return null;
		return isExecutableFile(preferredDaemonPath) ? preferredDaemonPath : null;
	}
	return resolveDaemonPaths(env).find((path) => !isJavaScriptDaemonPath(path) && isExecutableFile(path)) ?? null;
}

function daemonPaths(): string[] {
	return resolveDaemonPaths();
}

function daemonMarks(paths: readonly string[]): string[] {
	return [
		...paths,
		"/signetai/dist/daemon.js",
		"/platform/daemon/dist/daemon.js",
		"/platform/daemon/src/daemon.ts",
	].filter((path, index, items) => items.indexOf(path) === index);
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function isDaemonHealthyAt(baseUrl: string): Promise<boolean> {
	try {
		const response = await fetch(`${baseUrl}/health`, {
			signal: AbortSignal.timeout(1200),
		});
		return response.ok;
	} catch {
		return false;
	}
}
async function isDaemonAliveAt(baseUrl: string): Promise<boolean> {
	try {
		const response = await fetch(`${baseUrl}/health/live`, {
			signal: AbortSignal.timeout(1200),
		});
		return response.ok;
	} catch {
		return false;
	}
}

let daemonLivenessFlight: Promise<boolean> | null = null;
function probeDaemonLiveness(): Promise<boolean> {
	if (daemonLivenessFlight !== null) return daemonLivenessFlight;

	const flight = (async (): Promise<boolean> => {
		const checks = await Promise.all(resolveDaemonProbeUrls().map((baseUrl) => isDaemonAliveAt(baseUrl)));
		return checks.some((reachable) => reachable);
	})();
	daemonLivenessFlight = flight;
	const clearFlight = (): void => {
		if (daemonLivenessFlight === flight) daemonLivenessFlight = null;
	};
	void flight.then(clearFlight, clearFlight);
	return flight;
}

interface DaemonReadiness {
	readonly ready: boolean;
	readonly reasons: string[];
}
async function fetchDaemonReadiness(
	baseUrl: string,
	client?: ReturnType<typeof createDaemonClient>,
): Promise<DaemonReadiness | null> {
	try {
		let data: unknown;
		if (client) {
			const result = await client.fetchDaemonResult<unknown>("/health/ready", { timeout: 1200 });
			if (!result.ok && result.status !== 503) return null;
			data = result.ok ? result.data : result.body;
		} else {
			const response = await fetch(`${baseUrl}/health/ready`, { signal: AbortSignal.timeout(1200) });
			if (!response.ok && response.status !== 503) return null;
			data = await response.json();
		}
		if (!isStatusRecord(data)) return null;
		if (data.status !== "ready" && data.status !== "not_ready") return null;
		return { ready: data.status === "ready", reasons: stringArray(data.reasons) };
	} catch {
		return null;
	}
}

function reachableDaemonProbe(
	baseUrl: string,
	processPid: number | null,
	readiness: DaemonReadiness | null,
	note?: string,
): DaemonHealthProbe {
	const detail = `/health responded successfully at ${baseUrl}${note ?? ""}`;
	if (readiness !== null && !readiness.ready) {
		return {
			status: "degraded",
			detail: `${detail}; readiness degraded`,
			url: baseUrl,
			listenerPresent: true,
			processPid,
			stalePid: null,
			readinessReasons: readiness.reasons,
		};
	}
	return {
		status: "healthy",
		detail,
		url: baseUrl,
		listenerPresent: true,
		processPid,
		stalePid: null,
	};
}

async function fetchJsonOrNull<T>(baseUrl: string, path: string, timeoutMs = 1200): Promise<T | null> {
	try {
		const response = await fetch(`${baseUrl}${path}`, {
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok) return null;
		return (await response.json()) as T;
	} catch {
		return null;
	}
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function summarizeOpenClawHealth(value: unknown): DaemonOpenClawHealthSummary | null {
	if (!value || typeof value !== "object") return null;
	const report = value as Record<string, unknown>;
	const status = report.status;
	if (status !== "connected" && status !== "stale" && status !== "never-seen") return null;
	return {
		status,
		lastHeartbeat: typeof report.lastHeartbeat === "string" ? report.lastHeartbeat : null,
		pluginVersion: typeof report.pluginVersion === "string" ? report.pluginVersion : null,
		hooksRegistered: stringArray(report.hooksRegistered),
		hooksSucceeded: typeof report.hooksSucceeded === "number" ? report.hooksSucceeded : 0,
		hooksFailed: typeof report.hooksFailed === "number" ? report.hooksFailed : 0,
		lastLatencyMs: typeof report.lastLatencyMs === "number" ? report.lastLatencyMs : 0,
		lastError: typeof report.lastError === "string" ? report.lastError : null,
	};
}

function canConnect(host: string, port: number, timeoutMs = 500): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect({ host, port });
		let settled = false;
		const finish = (value: boolean) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolve(value);
		};
		socket.setTimeout(timeoutMs);
		socket.once("connect", () => finish(true));
		socket.once("timeout", () => finish(false));
		socket.once("error", () => finish(false));
	});
}

function readPidArtifact(agentsDir: string): { pid: number | null; stale: boolean } {
	const path = pidFile(agentsDir);
	if (!existsSync(path)) return { pid: null, stale: false };
	try {
		const pid = Number.parseInt(readFileSync(path, "utf-8").trim(), 10);
		if (!Number.isInteger(pid) || pid <= 0) return { pid: null, stale: true };
		return { pid, stale: !isAlive(pid) };
	} catch {
		return { pid: null, stale: true };
	}
}

async function buildUnreachableDaemonProbe(agentsDir: string, selectedUrl?: string): Promise<DaemonHealthProbe> {
	const artifact = readPidArtifact(agentsDir);
	const managedPid = readManagedDaemonPid(agentsDir);
	const processPid = managedPid ?? findMarkedDaemonProcessPids(agentsDir)[0] ?? null;
	const url = selectedUrl ?? resolveDaemonProbeUrls(agentsDir)[0] ?? `http://127.0.0.1:${DEFAULT_PORT}`;
	const parsedUrl = new URL(url);
	const listenerPort = parsedUrl.port
		? Number.parseInt(parsedUrl.port, 10)
		: parsedUrl.protocol === "https:"
			? 443
			: 80;
	const listenerPresent = await canConnect(parsedUrl.hostname, listenerPort);
	const lastExit = readDaemonLifecycleRecord(agentsDir);

	if (listenerPresent) {
		return {
			status: "listener-unhealthy",
			detail: `TCP listener is present on ${url}, but /health did not return successfully within the probe timeout`,
			url,
			listenerPresent,
			processPid,
			stalePid: artifact.stale ? artifact.pid : null,
			lastExit,
		};
	}

	if (processPid !== null) {
		return {
			status: "process-unhealthy",
			detail: "A Signet daemon process appears to be running, but the health endpoint is unreachable",
			url,
			listenerPresent,
			processPid,
			stalePid: artifact.stale ? artifact.pid : null,
			lastExit,
		};
	}

	if (artifact.stale) {
		return {
			status: "stale-artifact",
			detail: "Daemon pid artifact is stale; no live Signet daemon process or healthy listener was found",
			url,
			listenerPresent,
			processPid: null,
			stalePid: artifact.pid,
			lastExit,
		};
	}

	return {
		status: "absent",
		detail: "No Signet daemon process or healthy listener was found",
		url,
		listenerPresent,
		processPid: null,
		stalePid: null,
		lastExit,
	};
}

function pendingDaemonProbe(baseUrl: string, state: LiveDaemonHealthState): DaemonHealthProbe {
	const status =
		state.kind === "migrating"
			? "migrating"
			: state.kind === "failed"
				? "start-failed"
				: state.kind === "shutting_down"
					? "shutting-down"
					: "starting";
	return {
		status,
		detail:
			state.kind === "failed"
				? `Daemon at ${baseUrl} ${describeDaemonPhase(state)}`
				: `Daemon at ${baseUrl} is alive and ${describeDaemonPhase(state)}; it serves requests once it is ready`,
		url: baseUrl,
		listenerPresent: true,
		processPid: state.pid,
		stalePid: null,
	};
}

async function findPendingDaemon(
	client?: ReturnType<typeof createDaemonClient>,
): Promise<{ readonly url: string; readonly state: LiveDaemonHealthState } | null> {
	const selectedFetch = client
		? Object.assign(async (input: Parameters<typeof fetch>[0], options?: RequestInit) => {
				const url = input instanceof Request ? input.url : String(input);
				const result = await client.fetchDaemonResult(new URL(url).pathname, { ...options, timeout: 1200 });
				if (result.ok) return Response.json(result.data);
				if (result.reason === "http" && result.status)
					return Response.json(result.body ?? {}, { status: result.status });
				throw new Error(result.reason);
			}, fetch)
		: undefined;
	const states = await Promise.all(
		(client ? [client.url] : resolveDaemonProbeUrls()).map(async (url) => ({
			url,
			state: await probeDaemonHealth(url, { timeoutMs: 1200, fetch: selectedFetch }),
		})),
	);
	for (const { url, state } of states) if (state.kind !== "down" && state.kind !== "ready") return { url, state };
	return null;
}

export async function waitForLocalDaemonReady(
	probe: () => Promise<DaemonHealthState>,
	report: (line: string) => void = (line) => console.log(chalk.dim(`  ${line}`)),
): Promise<boolean> {
	const result = await waitForDaemonReadiness({
		probe,
		downGraceMs: 5_000,
		onState: (state) => report(`Daemon is ${describeDaemonPhase(state)}; waiting until it is ready...`),
	});
	if (result.kind === "ready") return true;
	if (result.kind === "down")
		console.error(chalk.red("The daemon stopped answering its liveness check before it became ready."));
	else if (result.kind === "stalled")
		console.error(
			chalk.red(
				`The daemon is still ${describeDaemonPhase(result.state)} and reported no progress for ${Math.round(result.stalledMs / 60_000)} minutes. Check \`signet daemon logs\`.`,
			),
		);
	else console.error(chalk.red(`The daemon ${describeDaemonPhase(result.state)}. Check \`signet daemon logs\`.`));
	return false;
}

let reachableDaemonUrlsFlight: Promise<string[]> | null = null;
export function getReachableDaemonUrls(): Promise<string[]> {
	if (reachableDaemonUrlsFlight !== null) return reachableDaemonUrlsFlight;

	const flight = (async (): Promise<string[]> => {
		const checks = await Promise.all(
			resolveDaemonProbeUrls().map(async (baseUrl) => ((await isDaemonHealthyAt(baseUrl)) ? baseUrl : null)),
		);
		return checks.flatMap((url) => (url === null ? [] : [url]));
	})();
	reachableDaemonUrlsFlight = flight;
	const clearFlight = (): void => {
		if (reachableDaemonUrlsFlight === flight) reachableDaemonUrlsFlight = null;
	};
	void flight.then(clearFlight, clearFlight);
	return flight;
}

function workspaceLayoutUpgradeReason(
	upgrade: { state?: unknown; reason?: unknown } | null | undefined,
): string | null {
	if (!upgrade) return null;
	if (upgrade.state === "blocked" && typeof upgrade.reason === "string") return upgrade.reason;
	return upgrade.state === "unreadable" ? "the upgrade record could not be read" : null;
}

async function getDaemonInstances(client?: ReturnType<typeof createDaemonClient>): Promise<DaemonInstance[]> {
	let urls: string[];
	if (client) {
		const result = await client.fetchDaemonResult("/health", { timeout: 1200 });
		urls = result.ok ? [client.url] : [];
	} else {
		urls = await getReachableDaemonUrls();
	}
	const readJson = async <T>(baseUrl: string, path: string, timeout = 1200): Promise<T | null> => {
		if (!client) return fetchJsonOrNull<T>(baseUrl, path, timeout);
		const result = await client.fetchDaemonResult<T>(path, { timeout });
		return result.ok ? result.data : null;
	};
	return Promise.all(
		urls.map(async (baseUrl): Promise<DaemonInstance> => {
			let metadataError: string | null = null;
			try {
				type StatusMetadata = {
					pid?: number;
					uptime?: number;
					version?: string;
					runtime?: string;
					host?: string;
					bindHost?: string;
					networkMode?: string;
					agentsDir?: string;
					workspaceLayout?: { upgrade?: { state?: unknown; reason?: unknown } | null };
					dreaming?: { enabled?: boolean; workerRunning?: boolean; blockedBy?: unknown };
					health?: {
						score?: number;
						status?: string;
					};
					resources?: {
						rss?: number | null;
						heapUsed?: number | null;
						physicalFootprint?: number | null;
						peakPhysicalFootprint?: number | null;
					};
					providerResolution?: {
						extraction?: {
							configured?: string | null;
							resolved?: string | null;
							effective?: string | null;
							fallbackProvider?: string | null;
							status?: string | null;
							degraded?: boolean;
							reason?: string | null;
							blockedBy?: unknown;
							since?: string | null;
							enabled?: boolean;
							paused?: boolean;
							workerRunning?: boolean;
							ready?: boolean;
							blockedReason?: string | null;
						};
					};
					pipeline?: Record<string, unknown>;
					transcripts?: {
						capture?: {
							pending?: number;
							failed?: number;
							dead?: number;
							quarantined?: number;
							stuckSessions?: number;
							waiting?: number;
							dropped?: number;
						};
					};
				};
				const result = client ? await client.fetchDaemonResult<StatusMetadata>("/api/status", { timeout: 1200 }) : null;
				if (result && !result.ok)
					throw new Error(result.status === 401 || result.status === 403 ? "auth" : result.reason);
				const data = result?.ok ? result.data : await fetchJsonOrNull<StatusMetadata>(baseUrl, "/api/status", 1200);
				if (data) {
					const extraction = data.providerResolution?.extraction;
					const transcripts = data.transcripts?.capture;
					const resources = data.resources;
					const runtime = parseDaemonRuntime(data.runtime);
					const [openclawReport, readiness, workspaceStatsRaw] = await Promise.all([
						readJson<unknown>(baseUrl, "/api/diagnostics/openclaw"),
						fetchDaemonReadiness(baseUrl, client),
						readJson<unknown>(baseUrl, "/api/status/workspace", 2500),
					]);
					const workspaceStats = normalizeWorkspaceStatusSummaryFromStatus(workspaceStatsRaw);
					const dreaming = normalizeDreamingStatusFromStatus(data.dreaming);
					const healthRaw = data.health;
					const pipelineRaw = data.pipeline;
					const queueRaw =
						typeof pipelineRaw === "object" && pipelineRaw !== null ? Reflect.get(pipelineRaw, "queue") : undefined;
					const dreamingRaw =
						typeof pipelineRaw === "object" && pipelineRaw !== null ? Reflect.get(pipelineRaw, "dreaming") : undefined;
					const health =
						typeof healthRaw === "object" && healthRaw !== null
							? {
									score:
										typeof Reflect.get(healthRaw, "score") === "number"
											? (Reflect.get(healthRaw, "score") as number)
											: null,
									status:
										typeof Reflect.get(healthRaw, "status") === "string"
											? (Reflect.get(healthRaw, "status") as string)
											: null,
								}
							: null;
					const queue =
						typeof queueRaw === "object" && queueRaw !== null
							? {
									memory: normalizeQueueCountsFromStatus(Reflect.get(queueRaw, "memory")),
									summary: normalizeQueueCountsFromStatus(Reflect.get(queueRaw, "summary")),
								}
							: null;
					const scheduler = normalizeDreamingSchedulerFromStatus(dreamingRaw);
					return {
						baseUrl,
						workspacePath: typeof data.agentsDir === "string" ? data.agentsDir : null,
						workspaceLayoutUpgrade: workspaceLayoutUpgradeReason(data.workspaceLayout?.upgrade),
						pid: data.pid ?? null,
						uptime: data.uptime ?? null,
						version: data.version ?? null,
						runtime,
						host: data.host ?? null,
						bindHost: data.bindHost ?? null,
						networkMode: data.networkMode ?? null,
						resources: resources
							? {
									rss: typeof resources.rss === "number" ? resources.rss : null,
									heapUsed: typeof resources.heapUsed === "number" ? resources.heapUsed : null,
									physicalFootprint:
										typeof resources.physicalFootprint === "number" ? resources.physicalFootprint : null,
									peakPhysicalFootprint:
										typeof resources.peakPhysicalFootprint === "number" ? resources.peakPhysicalFootprint : null,
								}
							: null,
						extraction: extraction
							? {
									configured: extraction.configured ?? null,
									resolved: extraction.resolved ?? null,
									effective: extraction.effective ?? null,
									fallbackProvider: extraction.fallbackProvider ?? null,
									status: extraction.status ?? null,
									degraded: extraction.degraded === true,
									reason: extraction.reason ?? null,
									blockedBy: Array.isArray(extraction.blockedBy)
										? extraction.blockedBy.filter(
												(reason): reason is string => typeof reason === "string" && reason.trim().length > 0,
											)
										: [],
									since: extraction.since ?? null,
									enabled: extraction.enabled === true,
									paused: extraction.paused === true,
									workerRunning: extraction.workerRunning === true,
									ready: extraction.ready === true,
									blockedReason: extraction.blockedReason ?? null,
									hasWorkloadState: typeof extraction.ready === "boolean",
								}
							: null,
						transcripts: transcripts
							? {
									pending: typeof transcripts.pending === "number" ? transcripts.pending : 0,
									failed: typeof transcripts.failed === "number" ? transcripts.failed : 0,
									dead: typeof transcripts.dead === "number" ? transcripts.dead : 0,
									quarantined: typeof transcripts.quarantined === "number" ? transcripts.quarantined : 0,
									stuckSessions: typeof transcripts.stuckSessions === "number" ? transcripts.stuckSessions : 0,
									waiting: typeof transcripts.waiting === "number" ? transcripts.waiting : 0,
									dropped: typeof transcripts.dropped === "number" ? transcripts.dropped : 0,
								}
							: null,
						health,
						queue,
						scheduler,
						dreaming,
						workspaceStats,
						probe: reachableDaemonProbe(baseUrl, data.pid ?? null, readiness),
						openclaw: summarizeOpenClawHealth(openclawReport),
					};
				}
				metadataError = "invalid-json";
			} catch (error) {
				metadataError = error instanceof Error ? error.message : String(error);
			}

			return {
				baseUrl,
				workspacePath: null,
				pid: null,
				uptime: null,
				version: null,
				runtime: null,
				host: null,
				bindHost: null,
				networkMode: null,
				resources: null,
				extraction: null,
				transcripts: null,
				health: null,
				queue: null,
				scheduler: null,
				dreaming: null,
				workspaceStats: null,
				workspaceLayoutUpgrade: null,
				probe: {
					...reachableDaemonProbe(
						baseUrl,
						null,
						await fetchDaemonReadiness(baseUrl, client),
						`; /api/status did not return full metadata${metadataError ? ` (${metadataError})` : ""}`,
					),
					metadataUnavailable: true,
				},
				openclaw: null,
			};
		}),
	);
}

export async function isDaemonRunning(): Promise<boolean> {
	return probeDaemonLiveness();
}

function normalizeCmd(value: string): string {
	return normalize(value).replaceAll("\\", "/").toLowerCase();
}

export function isDaemonEntrypointEnvironment(value: string): boolean {
	return value.split("\u0000").some((entry) => entry === "SIGNET_DAEMON_ENTRYPOINT=1");
}

function matchesDaemon(cmd: string, paths: readonly string[]): boolean {
	const normalizedCmd = normalizeCmd(cmd);
	return daemonMarks(paths).some((path) => normalizedCmd.includes(normalizeCmd(path)));
}

function isStatusRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeQueueCountsFromStatus(value: unknown): QueueCountsFromStatus | null {
	if (!isStatusRecord(value)) return null;
	const lastError = typeof value.lastError === "string" && value.lastError.trim().length > 0 ? value.lastError : null;
	const unknownCounts: QueueCountsFromStatus = {
		pending: null,
		leased: null,
		completed: null,
		failed: null,
		dead: null,
		oldestAgeSec: null,
		oldestDeadAgeSec: null,
		lastError,
		completeness: "unknown",
	};
	if (value.completeness !== "exact" && value.completeness !== "truncated") return unknownCounts;
	const readCount = (key: string): number | null => {
		const raw = value[key];
		return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
	};
	const readAge = (key: string): number | null => {
		const raw = value[key];
		return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null;
	};
	const pending = readCount("pending");
	const leased = readCount("leased");
	const completed = readCount("completed");
	const failed = readCount("failed");
	const dead = readCount("dead");
	const oldestAgeSec = readAge("oldestAgeSec");
	const oldestDeadAgeSec = readAge("oldestDeadAgeSec");
	if (
		pending === null ||
		leased === null ||
		completed === null ||
		failed === null ||
		dead === null ||
		oldestAgeSec === null ||
		oldestDeadAgeSec === null
	) {
		return unknownCounts;
	}
	return {
		pending,
		leased,
		completed,
		failed,
		dead,
		oldestAgeSec,
		oldestDeadAgeSec,
		lastError,
		completeness: value.completeness,
	};
}

function normalizeWorkspaceStatusSummaryFromStatus(value: unknown): WorkspaceStatusSummaryFromStatus | null {
	if (!isStatusRecord(value)) return null;
	const agentId = value.agentId;
	const schema = value.schema;
	const needsMigration = value.needsMigration;
	const rawOntology = value.ontology;
	if (typeof agentId !== "string" || agentId.trim().length === 0) return null;
	if (schema !== "python" && schema !== "cli-v1" && schema !== "core" && schema !== "unknown") return null;
	if (typeof needsMigration !== "boolean") return null;
	if (!isStatusRecord(rawOntology)) return null;
	const readCount = (key: string): number | null => {
		const count = rawOntology[key];
		return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : null;
	};
	const entityCount = readCount("entityCount");
	const aspectCount = readCount("aspectCount");
	const attributeCount = readCount("attributeCount");
	const claimCount = readCount("claimCount");
	const constraintCount = readCount("constraintCount");
	const dependencyCount = readCount("dependencyCount");
	const unassignedMemoryCount = readCount("unassignedMemoryCount");
	const coveragePercent = rawOntology.coveragePercent;
	const memoryCount = value.memoryCount;
	const capturedSessionCount = value.capturedSessionCount;
	if (
		entityCount === null ||
		aspectCount === null ||
		attributeCount === null ||
		claimCount === null ||
		constraintCount === null ||
		dependencyCount === null ||
		unassignedMemoryCount === null ||
		typeof coveragePercent !== "number" ||
		!Number.isFinite(coveragePercent) ||
		coveragePercent < 0 ||
		coveragePercent > 100 ||
		typeof memoryCount !== "number" ||
		!Number.isSafeInteger(memoryCount) ||
		memoryCount < 0 ||
		(capturedSessionCount !== null &&
			(typeof capturedSessionCount !== "number" ||
				!Number.isSafeInteger(capturedSessionCount) ||
				capturedSessionCount < 0))
	) {
		return null;
	}
	return {
		agentId,
		memoryCount,
		capturedSessionCount,
		schema,
		needsMigration,
		ontology: {
			entityCount,
			aspectCount,
			attributeCount,
			claimCount,
			constraintCount,
			dependencyCount,
			unassignedMemoryCount,
			coveragePercent,
		},
	};
}

function normalizeDreamingStatusFromStatus(value: unknown): DaemonInstance["dreaming"] {
	if (!isStatusRecord(value)) return null;
	if (typeof value.enabled !== "boolean" || typeof value.workerRunning !== "boolean") return null;
	const blockedBy = value.blockedBy;
	return {
		enabled: value.enabled,
		workerRunning: value.workerRunning,
		blockedBy:
			blockedBy === "disabled" || blockedBy === "paused" || blockedBy === "frozen" || blockedBy === "no_provider"
				? blockedBy
				: null,
	};
}

function normalizeDreamingSchedulerFromStatus(value: unknown): DreamingSchedulerStatusFromStatus | null {
	if (typeof value !== "object" || value === null) return null;
	const record = value as Record<string, unknown>;
	const status = record.status;
	if (status !== "idle" && status !== "deferred" && status !== "blocked") return null;
	const reason = record.reason;
	const checkedAt = record.checkedAt;
	return {
		status,
		reason:
			reason === "queue_pressure" || reason === "system_pressure" || reason === "inference_unavailable" ? reason : null,
		checkedAt: typeof checkedAt === "string" && checkedAt.trim().length > 0 ? checkedAt : null,
	};
}

function readCmd(pid: number): string | null {
	try {
		if (process.platform === "linux") {
			const raw = readFileSync(`/proc/${pid}/cmdline`, "utf-8");
			const value = raw.replaceAll("\u0000", " ").trim();
			return value.length > 0 ? value : null;
		}
	} catch {}

	if (process.platform === "win32") {
		const script = `$process = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($process) { $process.CommandLine }`;
		for (const command of ["powershell.exe", "pwsh"]) {
			try {
				const proc = spawnSync(command, ["-NoProfile", "-NonInteractive", "-Command", script], {
					encoding: "utf-8",
					timeout: 3000,
				});
				if (proc.status === 0 && proc.stdout.trim()) return proc.stdout.trim();
			} catch {}
		}
	}

	try {
		const proc = spawnSync("ps", ["-o", "command=", "-p", String(pid)], {
			encoding: "utf-8",
		});
		if (proc.status !== 0) return null;
		const value = proc.stdout.trim();
		return value.length > 0 ? value : null;
	} catch {
		return null;
	}
}

function readDaemonEntrypoint(pid: number): boolean | null {
	if (process.platform !== "linux") return null;
	try {
		return isDaemonEntrypointEnvironment(readFileSync(`/proc/${pid}/environ`, "utf-8"));
	} catch {
		return false;
	}
}

function daemonWorkspaceFromEnvironment(value: string): string | null {
	const env: Record<string, string> = {};
	for (const entry of value.split("\u0000")) {
		const index = entry.indexOf("=");
		if (index > 0) env[entry.slice(0, index)] = entry.slice(index + 1);
	}
	const raw = WORKSPACE_ENV_KEYS.map((key) => env[key]?.trim() ?? "").find((entry) => entry.length > 0);
	if (raw === undefined || !(isAbsolute(raw) || raw === "~" || raw.startsWith("~/"))) return null;
	const resolution = resolveAgentsDir(env);
	return resolution.source === "env" ? resolution.path : null;
}

function readDaemonWorkspace(pid: number): string | null {
	if (process.platform !== "linux") return null;
	try {
		return daemonWorkspaceFromEnvironment(readFileSync(`/proc/${pid}/environ`, "utf-8"));
	} catch {
		return null;
	}
}

function findMarkedDaemonProcessPids(agentsDir: string): number[] {
	if (process.platform !== "linux") return [];
	try {
		return readdirSync("/proc", { withFileTypes: true })
			.flatMap((entry) => {
				if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) return [];
				const pid = Number.parseInt(entry.name, 10);
				if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return [];
				if (readDaemonEntrypoint(pid) !== true) return [];
				const workspace = readDaemonWorkspace(pid);
				return workspace !== null && sameWorkspace(workspace, agentsDir) ? [pid] : [];
			})
			.filter((pid, index, items) => items.indexOf(pid) === index);
	} catch {
		return [];
	}
}

function readManagedDaemonProcess(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 1 || !isAlive(pid)) return false;
	const marker = readDaemonEntrypoint(pid);
	if (marker !== null) return marker;
	const cmd = readCmd(pid);
	return cmd !== null && matchesDaemon(cmd, daemonPaths());
}

function readProcessGroupId(pid: number): number | null {
	if (process.platform === "win32") return null;
	try {
		const result = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], {
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		if (result.status !== 0) return null;
		const groupId = Number.parseInt(result.stdout.trim(), 10);
		return Number.isInteger(groupId) && groupId > 1 ? groupId : null;
	} catch {
		return null;
	}
}

function readOwnedProcessGroupId(pid: number): number | null {
	const groupId = readProcessGroupId(pid);
	return groupId === pid ? groupId : null;
}

function isProcessGroupAlive(groupId: number): boolean {
	try {
		const result = spawnSync("ps", ["-o", "stat=", "-g", String(groupId)], {
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		if (result.status !== 0) return false;
		const states = result.stdout
			.split("\n")
			.map((line) => line.trim())
			.filter((state) => state.length > 0);
		return states.some((state) => !state.startsWith("Z"));
	} catch {
		return false;
	}
}

async function waitForProcessGroupExit(groupId: number): Promise<boolean> {
	for (let i = 0; i < 8; i += 1) {
		if (!isProcessGroupAlive(groupId)) return true;
		await sleep(250);
	}
	return !isProcessGroupAlive(groupId);
}

export async function stopManagedDaemonProcess(pid: number): Promise<void> {
	if (process.platform === "win32") {
		try {
			const result = spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
				stdio: ["ignore", "ignore", "ignore"],
				timeout: 5000,
			});
			if (result.status === 0 || !isAlive(pid)) return;
		} catch {}
		try {
			process.kill(pid, "SIGTERM");
		} catch {}
		if (!(await waitForPidExit(pid))) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
			await waitForPidExit(pid);
		}
		return;
	}

	const groupId = readOwnedProcessGroupId(pid);
	try {
		process.kill(groupId === null ? pid : -groupId, "SIGTERM");
	} catch {}

	if (groupId !== null) {
		if (!(await waitForProcessGroupExit(groupId))) {
			try {
				process.kill(-groupId, "SIGKILL");
			} catch {}
			await waitForProcessGroupExit(groupId);
		}
		return;
	}

	const leaderExited = await waitForPidExit(pid);
	if (!leaderExited) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
		await waitForPidExit(pid);
	}
}

export function readManagedDaemonPid(agentsDir: string = AGENTS_DIR, deps: DaemonProbeDeps = {}): number | null {
	const path = pidFile(agentsDir);
	if (!existsSync(path)) {
		return null;
	}

	const alive = deps.isAlive ?? isAlive;
	try {
		const pid = Number.parseInt(readFileSync(path, "utf-8").trim(), 10);
		if (!Number.isInteger(pid) || pid <= 0) {
			rmSync(path, { force: true });
			return null;
		}
		if (!alive(pid)) {
			rmSync(path, { force: true });
			return null;
		}

		const marker = deps.readEnv ? isDaemonEntrypointEnvironment(deps.readEnv(pid) ?? "") : readDaemonEntrypoint(pid);
		if (marker === true) {
			const workspace = deps.readEnv
				? daemonWorkspaceFromEnvironment(deps.readEnv(pid) ?? "")
				: readDaemonWorkspace(pid);
			if (workspace === null || workspace === normalizeWorkspacePath(agentsDir)) return pid;
			rmSync(path, { force: true });
			return null;
		}
		if (marker === false) return null;
		const cmd = (deps.readCmd ?? readCmd)(pid);
		if (!cmd) return null;
		const paths = deps.daemonPaths ?? daemonPaths();
		return matchesDaemon(cmd, paths) ? pid : null;
	} catch {
		return null;
	}
}

export async function hasDaemonProcess(agentsDir: string = AGENTS_DIR): Promise<boolean> {
	return readManagedDaemonPid(agentsDir) !== null || findMarkedDaemonProcessPids(agentsDir).length > 0;
}

async function readDaemonStatus(
	client?: ReturnType<typeof createDaemonClient>,
	agentsDir = AGENTS_DIR,
): Promise<{
	running: boolean;
	workspacePath: string | null;
	pid: number | null;
	uptime: number | null;
	version: string | null;
	runtime: DaemonRuntime | null;
	host: string | null;
	bindHost: string | null;
	networkMode: string | null;
	resources: DaemonResourceUsage | null;
	extraction: DaemonInstance["extraction"];
	dreaming: DaemonInstance["dreaming"];
	workspaceStats: DaemonInstance["workspaceStats"];
	workspaceLayoutUpgrade: DaemonInstance["workspaceLayoutUpgrade"];
	transcripts: DaemonInstance["transcripts"];
	health: DaemonInstance["health"];
	queue: DaemonInstance["queue"];
	scheduler: DaemonInstance["scheduler"];
	probe: DaemonHealthProbe;
	openclaw: DaemonOpenClawHealthSummary | null;
}> {
	const instances = await getDaemonInstances(client);
	if (instances.length > 0) {
		const preferred = instances.find((instance) => typeof instance.uptime === "number") ?? instances[0];
		const fallbackPid =
			typeof preferred.pid === "number" || (client && !client.localWorkspace)
				? null
				: (findMarkedDaemonProcessPids(preferred.workspacePath ?? agentsDir)[0] ?? null);
		return {
			running: true,
			workspacePath: preferred.workspacePath,
			pid: preferred.pid ?? fallbackPid,
			uptime: preferred.uptime,
			version: preferred.version,
			runtime: preferred.runtime,
			host: preferred.host,
			bindHost: preferred.bindHost,
			networkMode: preferred.networkMode,
			resources: preferred.resources,
			extraction: preferred.extraction,
			dreaming: preferred.dreaming,
			workspaceStats: preferred.workspaceStats,
			workspaceLayoutUpgrade: preferred.workspaceLayoutUpgrade,
			transcripts: preferred.transcripts,
			health: preferred.health,
			queue: preferred.queue,
			scheduler: preferred.scheduler,
			probe: {
				...preferred.probe,
				processPid: preferred.probe.processPid ?? fallbackPid,
			},
			openclaw: preferred.openclaw,
		};
	}

	const pending = await findPendingDaemon(client);
	const probe: DaemonHealthProbe = pending
		? pendingDaemonProbe(pending.url, pending.state)
		: client
			? await buildUnreachableDaemonProbe(agentsDir, client.url)
			: await buildUnreachableDaemonProbe(agentsDir);
	return {
		running: false,
		workspacePath: pending?.state.agentsDir ?? null,
		pid: probe.processPid,
		uptime: null,
		version: null,
		runtime: null,
		host: null,
		bindHost: null,
		networkMode: null,
		resources: null,
		extraction: null,
		dreaming: null,
		workspaceStats: null,
		workspaceLayoutUpgrade: null,
		transcripts: null,
		health: null,
		queue: null,
		scheduler: null,
		probe,
		openclaw: null,
	};
}

type DaemonStatusFlight = Promise<Awaited<ReturnType<typeof readDaemonStatus>>>;
const daemonStatusFlights = new Map<string, DaemonStatusFlight>();
const clientDaemonStatusFlights = new WeakMap<ReturnType<typeof createDaemonClient>, Map<string, DaemonStatusFlight>>();
export function getDaemonStatus(
	agentsDir = AGENTS_DIR,
	client?: ReturnType<typeof createDaemonClient>,
): DaemonStatusFlight {
	let flights = client ? clientDaemonStatusFlights.get(client) : daemonStatusFlights;
	if (!flights) {
		flights = new Map();
		if (client) clientDaemonStatusFlights.set(client, flights);
	}
	const existing = flights.get(agentsDir);
	if (existing) return existing;

	const flight = readDaemonStatus(client, agentsDir);
	flights.set(agentsDir, flight);
	const clearFlight = (): void => {
		if (flights.get(agentsDir) === flight) flights.delete(agentsDir);
	};
	void flight.then(clearFlight, clearFlight);
	return flight;
}

export interface DaemonStartArgsInput {
	readonly daemonPath: string;
	readonly command: readonly string[];
	readonly runtime?: DaemonRuntime;
	readonly agentsDir: string;
	readonly port: number;
	readonly host: string;
	readonly bind: string;
	readonly startupLogPath: string;
	readonly unitName?: string;
	readonly startAttemptId?: string;
	readonly bunInspect?: string;
	readonly bunOptions?: string;
	readonly telemetryEnv?: NodeJS.ProcessEnv;
}

export type SystemdDaemonStartArgsInput = DaemonStartArgsInput;

export interface LaunchdDaemonPlistInput extends DaemonStartArgsInput {
	readonly label?: string;
}
export function resolveDaemonChildInspector(
	env: NodeJS.ProcessEnv = process.env,
	runtimeIsBun: boolean = typeof process.versions.bun === "string",
): string | undefined {
	return runtimeIsBun ? undefined : env.BUN_INSPECT;
}

export interface DaemonInspectorForwarding {
	readonly childInspector?: string;
	readonly proxy?: {
		readonly publicInspector: string;
		readonly targetInspector: string;
	};
}

function resolvePublicInspector(env: NodeJS.ProcessEnv): string | undefined {
	const bunInspector = env.BUN_INSPECT?.trim();
	if (bunInspector) return bunInspector;
	const handedOffInspector = env.SIGNET_INSPECTOR_PUBLIC?.trim();
	return handedOffInspector || undefined;
}

function reserveInspectorPort(host: string): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, host, () => {
			const address = server.address();
			if (typeof address !== "object" || address === null) {
				server.close();
				reject(new Error("Inspector port reservation returned no address"));
				return;
			}
			const port = address.port;
			server.close((error) => (error ? reject(error) : resolve(port)));
		});
	});
}

export async function resolveDaemonInspectorForwarding(
	env: NodeJS.ProcessEnv = process.env,
	runtimeIsBun: boolean = typeof process.versions.bun === "string",
): Promise<DaemonInspectorForwarding> {
	const publicInspector = resolvePublicInspector(env);
	if (!runtimeIsBun || !publicInspector) return { childInspector: resolveDaemonChildInspector(env, runtimeIsBun) };

	try {
		parseInspectorEndpoint(publicInspector);
		const targetPort = await reserveInspectorPort("127.0.0.1");
		const targetInspector = formatInspectorEndpoint({ host: "127.0.0.1", port: targetPort, path: "/" }, "/json");
		return { childInspector: targetInspector, proxy: { publicInspector, targetInspector } };
	} catch {
		return { childInspector: undefined };
	}
}

export function buildSystemdDaemonStartArgs(input: SystemdDaemonStartArgsInput): string[] {
	const sourceEnvironment = input.telemetryEnv ?? process.env;
	const runtime = input.runtime ?? resolveDaemonRuntime(undefined, sourceEnvironment);
	const nodePath = runtime === "bun-js" ? resolveDaemonJsNodePath(input.daemonPath) : null;
	const wasmPath = runtime === "bun-js" ? resolveDaemonJsWasmPath(input.daemonPath) : null;
	const environment: Record<string, string> = {
		...forwardedDaemonEnvironment(sourceEnvironment),
		SIGNET_PORT: String(input.port),
		SIGNET_HOST: input.host,
		SIGNET_BIND: input.bind,
		SIGNET_PATH: input.agentsDir,
		[DAEMON_RUNTIME_ENV]: runtime,
		...(nodePath ? { NODE_PATH: appendNodePath(nodePath, sourceEnvironment.NODE_PATH) } : {}),
		...(wasmPath ? { SIGNET_TIKTOKEN_WASM_PATH: wasmPath } : {}),
		SIGNET_DAEMON_ENTRYPOINT: "1",
		...(input.startAttemptId ? { SIGNET_DAEMON_START_ATTEMPT_ID: input.startAttemptId } : {}),
		BUN_INSPECT: input.bunInspect ?? "",
		BUN_OPTIONS: input.bunOptions ?? "",
		...(input.unitName ? { SIGNET_DAEMON_UNIT: input.unitName } : {}),
	};
	return [
		"--user",
		"--quiet",
		"--collect",
		`--unit=${input.unitName ?? `signet-daemon-${process.pid}`}`,
		`--property=WorkingDirectory=${process.cwd()}`,
		"--property=StandardOutput=null",
		`--property=StandardError=append:${input.startupLogPath}`,
		...Object.entries(environment).map(([key, value]) => `--setenv=${key}=${value}`),
		...input.command,
	];
}

interface DaemonStartDiagnosticsDeps {
	readonly readFileSync: (path: string, encoding: "utf-8") => string;
	readonly existsSync: (path: string) => boolean;
	readonly spawnSync: (
		command: string,
		args: readonly string[],
		options: {
			readonly encoding: "utf8";
			readonly stdio: "pipe";
			readonly timeout: number;
		},
	) => { readonly stdout?: string };
}

const daemonStartDiagnosticsDeps: DaemonStartDiagnosticsDeps = {
	readFileSync,
	existsSync,
	spawnSync,
};

type DaemonStartFailureKind = "process-exited" | "deadline";

interface DaemonStartProcessExit {
	readonly code: number | null;
	readonly signal: NodeJS.Signals | null;
}

interface DaemonStartLifecycleProbe {
	readonly read: () => DaemonLastExit | null;
	readonly startAttemptId: string;
	readonly attemptStartedAt: number;
	readonly systemdUnitName?: string;
}

function isDaemonLifecycleFromStartAttempt(
	record: DaemonLastExit | null,
	startAttemptId: string,
	attemptStartedAt: number,
	systemdUnitName?: string,
): record is DaemonLastExit {
	if (record === null) return false;
	const recordStartedAt = Date.parse(record.startedAt);
	if (!Number.isFinite(recordStartedAt) || recordStartedAt < attemptStartedAt) return false;
	if (record.startAttemptId !== undefined) return record.startAttemptId === startAttemptId;
	return systemdUnitName !== undefined && record.systemdUnit === systemdUnitName;
}

function isTerminalDaemonLifecycleFromStartAttempt(
	record: DaemonLastExit | null,
	startAttemptId: string,
	attemptStartedAt: number,
	systemdUnitName?: string,
): boolean {
	if (!isDaemonLifecycleFromStartAttempt(record, startAttemptId, attemptStartedAt, systemdUnitName)) return false;
	return record.state === "clean" || record.state === "error";
}

function formatDaemonLifecycleDiagnostic(record: DaemonLastExit): string {
	const fields = [`state=${record.state}`, `pid=${record.pid}`, `startedAt=${record.startedAt}`];
	if (record.exitCode !== undefined) fields.push(`exitCode=${record.exitCode}`);
	if (record.reason) fields.push(`reason=${record.reason.replace(/\s+/g, "_")}`);
	if (record.exitedAt) fields.push(`exitedAt=${record.exitedAt}`);
	if (record.error) fields.push(`error=${JSON.stringify(record.error.replace(/\s+/g, " ").slice(0, 500))}`);
	return `Daemon lifecycle: ${fields.join(" ")}`;
}

function tailNonEmptyLines(value: string, max: number): string[] {
	return value
		.split("\n")
		.map((line) => line.trimEnd())
		.filter((line) => line.trim().length > 0)
		.slice(-max);
}

export function readDaemonStartFailureDiagnostics(
	input: {
		readonly startupLogPath: string;
		readonly platform?: NodeJS.Platform;
		readonly systemdUnitName?: string;
		readonly failureKind?: DaemonStartFailureKind;
		readonly startupDeadlineMs?: number;
		readonly processExit?: DaemonStartProcessExit | null;
		readonly lifecycleRecord?: DaemonLastExit | null;
	},
	deps: DaemonStartDiagnosticsDeps = daemonStartDiagnosticsDeps,
): string[] {
	const diagnostics: string[] = [];
	if (input.failureKind === "process-exited") diagnostics.push("Daemon process exited before becoming live.");
	if (input.failureKind === "deadline") {
		const seconds = Math.ceil((input.startupDeadlineMs ?? 60_000) / 1000);
		diagnostics.push(`Daemon did not become live before the ${seconds}-second startup deadline.`);
	}
	if (input.processExit) {
		const exitDetails: string[] = [];
		if (input.processExit.code !== null) exitDetails.push(`code=${input.processExit.code}`);
		if (input.processExit.signal !== null) exitDetails.push(`signal=${input.processExit.signal}`);
		if (exitDetails.length > 0) diagnostics.push(`Process exit: ${exitDetails.join(" ")}`);
	}
	if (input.lifecycleRecord) diagnostics.push(formatDaemonLifecycleDiagnostic(input.lifecycleRecord));

	if (deps.existsSync(input.startupLogPath)) {
		try {
			const startupLines = tailNonEmptyLines(deps.readFileSync(input.startupLogPath, "utf-8"), 20);
			if (startupLines.length > 0) {
				const heading = input.failureKind ? "Daemon startup stderr:" : "Daemon failed to start. stderr output:";
				return [...diagnostics, heading, ...startupLines];
			}
		} catch {}
	}

	if ((input.platform ?? process.platform) === "linux" && input.systemdUnitName) {
		const result = deps.spawnSync(
			"journalctl",
			[
				"--user",
				"--unit",
				input.systemdUnitName,
				"--since",
				"5 minutes ago",
				"--no-pager",
				"--output=short-iso",
				"-n",
				"40",
			],
			{ encoding: "utf8", stdio: "pipe", timeout: 3000 },
		);
		const journal = result.stdout ?? "";
		const journalLines = tailNonEmptyLines(journal, 20);
		if (journalLines.length > 0) {
			return [...diagnostics, `Daemon failed to start. journalctl for ${input.systemdUnitName}:`, ...journalLines];
		}
	}

	const missingDiagnostics = input.failureKind
		? ["No startup diagnostics were captured.", `Startup log checked: ${input.startupLogPath}`]
		: [
				"Daemon failed to start, and no startup diagnostics were captured.",
				`Startup log checked: ${input.startupLogPath}`,
			];
	return [...diagnostics, ...missingDiagnostics];
}

function findExecutableOnPath(name: string, pathValue: string | undefined = process.env.PATH): string | null {
	if (!pathValue) return null;
	const names =
		process.platform === "win32" && !name.includes(".") ? [name, `${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name];
	for (const dir of pathValue.split(delimiter)) {
		if (!dir) continue;
		for (const candidateName of names) {
			const candidate = join(dir, candidateName);
			if (isExecutableFile(candidate)) return candidate;
		}
	}
	return null;
}

function isBunExecutablePath(path: string): boolean {
	const name = basename(path).toLowerCase();
	return name === "bun" || name === "bun.exe";
}

export function resolveDaemonRuntimeCommand(
	env: NodeJS.ProcessEnv = process.env,
	execPath: string = process.execPath,
	pathValue: string | undefined = process.env.PATH,
	runtime?: DaemonRuntime,
): string {
	const selectedRuntime = runtime ?? resolveDaemonRuntime(undefined, env);
	if (selectedRuntime !== "bun-js" && env.SIGNET_DIR) {
		const nodeName = process.platform === "win32" ? "node.exe" : "node";
		const bundledNode = join(env.SIGNET_DIR, "runtime", "node", "bin", nodeName);
		if (isExecutableFile(bundledNode)) return bundledNode;
	}

	if (isBunExecutablePath(execPath)) return execPath;
	const found =
		findExecutableOnPath("bun", pathValue) ??
		(process.platform === "darwin" ? findLaunchdExecutable("bun", { environment: env, pathValue }) : null);
	if (found) return found;
	throw new Error("bun executable not found on PATH. Install Bun, or start the compiled daemon runtime.");
}

function isJavaScriptDaemonPath(path: string): boolean {
	const lower = path.toLowerCase();
	return lower.endsWith(".js") || lower.endsWith(".ts");
}

export function resolveDaemonLaunchCommand(
	daemonPath: string,
	env: NodeJS.ProcessEnv = process.env,
	runtime?: DaemonRuntime,
): [string, ...string[]] {
	const selectedRuntime = runtime ?? resolveDaemonRuntime(undefined, env);
	if (!isJavaScriptDaemonPath(daemonPath)) {
		if (selectedRuntime === "bun-js") {
			throw new Error("The bun-js daemon runtime requires a JavaScript daemon bundle.");
		}
		return [daemonPath];
	}
	if (selectedRuntime === "bun-js" && !daemonPath.toLowerCase().endsWith(".js")) {
		throw new Error("The bun-js daemon runtime does not launch TypeScript source. Build @signet/daemon first.");
	}
	return [resolveDaemonRuntimeCommand(env, process.execPath, env.PATH, selectedRuntime), daemonPath];
}

export function macOSLaunchAgentAttributionNotice(
	daemonPath: string,
	opts: {
		readonly env?: NodeJS.ProcessEnv;
		readonly execPath?: string;
		readonly pathValue?: string;
		readonly platform?: NodeJS.Platform;
	} = {},
): string | null {
	if ((opts.platform ?? process.platform) !== "darwin" || !isJavaScriptDaemonPath(daemonPath)) {
		return null;
	}

	const runtime = resolveDaemonRuntimeCommand(opts.env, opts.execPath, opts.pathValue);
	const runtimeName = isBunExecutablePath(runtime)
		? "Bun"
		: basename(runtime).toLowerCase().startsWith("node")
			? "Node.js"
			: basename(runtime);
	const signer = runtimeName === "Bun" ? "Bun's signer (for example, Jarred Sumner)" : `${runtimeName}'s signer`;
	return `macOS may show a Login Items / Background Activity notification naming ${signer} instead of Signet. This is expected when Signet is started from a source checkout or JavaScript daemon path. The public curl, npm, and Bun installers use the compiled Signet binary instead.`;
}
export { LAUNCHD_DAEMON_LABEL } from "@signet/core";

function currentLaunchdDomain(): string {
	const uid = typeof process.getuid === "function" ? process.getuid() : null;
	return uid === null ? "gui/user" : `gui/${uid}`;
}

export { launchdDaemonLabel, launchdDaemonLegacyPlistPath, launchdDaemonPlistPath } from "@signet/core";
export function daemonStartupLogPath(
	agentsDir: string,
	platform: NodeJS.Platform = process.platform,
	home: string = homedir(),
): string {
	if (platform === "darwin")
		return join(home, "Library", "Logs", "Signet", `${launchdDaemonLabel(agentsDir)}.startup.log`);
	return join(resolveWorkspaceLayout(agentsDir).runtime, "logs", "startup.log");
}

interface LaunchdDaemonLoadDeps {
	readonly platform?: NodeJS.Platform;
	readonly spawnSync?: LaunchctlProbeSpawnSync;
}

export type LaunchdDaemonLoadState = "loaded" | "not-loaded" | "unknown";

export function getLaunchdDaemonLoadState(label: string, deps: LaunchdDaemonLoadDeps = {}): LaunchdDaemonLoadState {
	if ((deps.platform ?? process.platform) !== "darwin") return "not-loaded";
	const spawn = deps.spawnSync ?? spawnSync;
	try {
		const result = spawn("launchctl", ["print", `${currentLaunchdDomain()}/${label}`], {
			stdio: "ignore",
			timeout: 3000,
		});
		if (result.status === 0) return "loaded";
		if (result.status === 3) return "not-loaded";
		return "unknown";
	} catch {
		return "unknown";
	}
}

interface LaunchdDaemonMigrationDeps {
	readonly existsSync: (path: string) => boolean;
	readonly readFileSync: (path: string, encoding: "utf-8") => string;
}

const launchdDaemonMigrationDeps: LaunchdDaemonMigrationDeps = {
	existsSync,
	readFileSync,
};

export interface LaunchdDaemonMigration {
	readonly action: "none" | "migrate" | "preserve";
	readonly legacyPlistPath: string;
	readonly legacyWorkspace: string | null;
	readonly warning: string | null;
}

function decodePlistValue(value: string): string {
	return value
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&apos;", "'")
		.replaceAll("&amp;", "&");
}

function readLaunchdWorkspace(plist: string): string | null {
	const match = plist.match(/<key>SIGNET_PATH<\/key>\s*<string>([\s\S]*?)<\/string>/);
	return match?.[1] ? decodePlistValue(match[1]) : null;
}
export function resolveLaunchdDaemonMigration(
	agentsDir: string,
	home: string = homedir(),
	deps: LaunchdDaemonMigrationDeps = launchdDaemonMigrationDeps,
): LaunchdDaemonMigration {
	const legacyPlistPath = launchdDaemonLegacyPlistPath(home);
	if (!deps.existsSync(legacyPlistPath)) {
		return { action: "none", legacyPlistPath, legacyWorkspace: null, warning: null };
	}

	let legacyWorkspace: string | null = null;
	try {
		legacyWorkspace = readLaunchdWorkspace(deps.readFileSync(legacyPlistPath, "utf-8"));
	} catch {}

	if (legacyWorkspace !== null && normalize(legacyWorkspace) !== normalize(agentsDir)) {
		return {
			action: "preserve",
			legacyPlistPath,
			legacyWorkspace,
			warning: `Existing legacy launchd daemon plist ${legacyPlistPath} points to ${legacyWorkspace}. Starting ${agentsDir} will use a separate per-workspace job and leave the existing legacy plist untouched.`,
		};
	}

	if (legacyWorkspace === null) {
		return {
			action: "preserve",
			legacyPlistPath,
			legacyWorkspace: null,
			warning: `Existing legacy launchd daemon plist ${legacyPlistPath} has no confirmable SIGNET_PATH. It will be left untouched while starting the separate per-workspace job for ${agentsDir}.`,
		};
	}

	return {
		action: "migrate",
		legacyPlistPath,
		legacyWorkspace,
		warning: null,
	};
}

export function buildLaunchdDaemonPlist(input: LaunchdDaemonPlistInput): string {
	const label = input.label ?? launchdDaemonLabel(input.agentsDir);
	const sourceEnvironment = input.telemetryEnv ?? process.env;
	const runtime = input.runtime ?? resolveDaemonRuntime(undefined, sourceEnvironment);
	const nodePath = runtime === "bun-js" ? resolveDaemonJsNodePath(input.daemonPath) : null;
	const wasmPath = runtime === "bun-js" ? resolveDaemonJsWasmPath(input.daemonPath) : null;
	const connectorAssetsDir = runtime === "bun-js" ? findBundleDirectory(dirname(input.daemonPath), "connectors") : null;
	const environment = buildLaunchdEnvironment({
		environment: sourceEnvironment,
		values: {
			...forwardedDaemonEnvironment(sourceEnvironment),
			...(sourceEnvironment.SIGNET_DIR ? { SIGNET_DIR: sourceEnvironment.SIGNET_DIR } : {}),
			SIGNET_PORT: String(input.port),
			SIGNET_HOST: input.host,
			SIGNET_BIND: input.bind,
			SIGNET_PATH: input.agentsDir,
			SIGNET_DAEMON_ENTRYPOINT: "1",
			...(input.startAttemptId ? { SIGNET_DAEMON_START_ATTEMPT_ID: input.startAttemptId } : {}),
			SIGNET_DAEMON_RUNTIME: runtime,
			...(nodePath ? { NODE_PATH: appendNodePath(nodePath, sourceEnvironment.NODE_PATH) } : {}),
			...(wasmPath ? { SIGNET_TIKTOKEN_WASM_PATH: wasmPath } : {}),
			...(connectorAssetsDir ? { SIGNET_CONNECTOR_ASSETS_DIR: connectorAssetsDir } : {}),
			SIGNET_DAEMON_SERVICE: "launchd",
			BUN_INSPECT: input.bunInspect ?? "",
		},
	});
	return buildLaunchdPlist({
		label,
		programArguments: input.command,
		environment,
		workingDirectory: process.cwd(),
		standardOutPath: "/dev/null",
		standardErrorPath: input.startupLogPath,
	});
}

export async function writeLaunchdDaemonPlist(input: LaunchdDaemonPlistInput, home?: string): Promise<string> {
	const plistPath = launchdDaemonPlistPath(input.agentsDir, home);
	mkdirSync(dirname(plistPath), { recursive: true });
	await atomicFileWrite(plistPath, buildLaunchdDaemonPlist(input), 0o600);
	return plistPath;
}

export function buildLaunchdDaemonStartArgs(plistPath: string): string[] {
	return ["bootstrap", currentLaunchdDomain(), plistPath];
}

export function buildLaunchdDaemonStopArgs(label: string = LAUNCHD_DAEMON_LABEL): string[] {
	return ["bootout", `${currentLaunchdDomain()}/${label}`];
}
type LaunchctlProbeSpawnSync = (
	command: string,
	args: readonly string[],
	options: { readonly stdio: "ignore"; readonly timeout: number },
) => {
	readonly status: number | null;
};
export function isLaunchdDaemonLoaded(
	agentsDirOrDeps: string | LaunchdDaemonLoadDeps = AGENTS_DIR,
	maybeDeps: LaunchdDaemonLoadDeps = {},
): boolean {
	const agentsDir = typeof agentsDirOrDeps === "string" ? agentsDirOrDeps : AGENTS_DIR;
	const deps = typeof agentsDirOrDeps === "string" ? maybeDeps : agentsDirOrDeps;
	return getLaunchdDaemonLoadState(launchdDaemonLabel(agentsDir), deps) === "loaded";
}

export function hasLaunchdDaemonJob(agentsDir: string, deps: LaunchdDaemonLoadDeps = {}, home?: string): boolean {
	if ((deps.platform ?? process.platform) !== "darwin") return false;
	return isLaunchdDaemonLoaded(agentsDir, deps) || existsSync(launchdDaemonPlistPath(agentsDir, home));
}

export function didSystemdDaemonStart(result: Pick<SpawnSyncReturns<Buffer>, "status" | "signal" | "error">): boolean {
	return result.status === 0 && result.signal === null && result.error === undefined;
}

export const didLaunchdDaemonStart = didSystemdDaemonStart;

function inspectorProxyLaunchCommand(): string[] {
	const nativeExecutable = currentNativeExecutablePath();
	return nativeExecutable ? [nativeExecutable] : [process.execPath, join(__dirname, "inspector-proxy.ts")];
}

function spawnInspectorProxy(proxy: NonNullable<DaemonInspectorForwarding["proxy"]>): void {
	const [command, ...args] = inspectorProxyLaunchCommand();
	const processHandle = spawn(command, args, {
		detached: true,
		stdio: "ignore",
		env: {
			...process.env,
			BUN_INSPECT: "",
			SIGNET_INSPECTOR_PROXY_PUBLIC: proxy.publicInspector,
			SIGNET_INSPECTOR_PROXY_TARGET: proxy.targetInspector,
		},
	});
	processHandle.unref();
}

export async function waitForDaemonLiveness(
	deadline: number,
	shouldStop: () => boolean = () => false,
	pause: (ms: number) => Promise<void> = sleep,
	now: () => number = Date.now,
	lifecycle?: DaemonStartLifecycleProbe,
	probe: () => Promise<boolean> = isDaemonRunning,
): Promise<boolean> {
	while (now() < deadline) {
		await pause(250);
		if (shouldStop()) return false;
		if (
			lifecycle &&
			isTerminalDaemonLifecycleFromStartAttempt(
				lifecycle.read(),
				lifecycle.startAttemptId,
				lifecycle.attemptStartedAt,
				lifecycle.systemdUnitName,
			)
		) {
			return false;
		}
		if (await probe()) return true;
	}
	return false;
}

export async function startDaemon(
	agentsDir: string = AGENTS_DIR,
	preferredSpec?: DaemonLaunchSpec,
	target?: { readonly origin: string },
): Promise<boolean> {
	if (target) await assertHostPortAvailable(target.origin, resolveDaemonNetwork(agentsDir, process.env).bind);
	const workspace = preflightWorkspace({
		env: { ...process.env, SIGNET_PATH: agentsDir },
	});
	if (workspace.status === "missing" || workspace.status === "incomplete") {
		console.error(chalk.red(formatWorkspacePreflightError(workspace)));
		return false;
	}

	const daemonProcess = await hasDaemonProcess(agentsDir);
	if (target && daemonProcess) throw new Error("This workspace already owns a daemon; stop it before setup --host");
	let spec: DaemonLaunchSpec;
	try {
		spec = preferredSpec ?? resolveDaemonLaunchSpec(process.env, { origin: target?.origin });
		const existing = (): Promise<DaemonHealthState> =>
			probeOwnedDaemon(resolveDaemonProbeUrls(agentsDir), { agentsDir });
		const daemonRunning = !target && (await existing()).kind !== "down";
		if (daemonRunning || daemonProcess) {
			if (!spec.runtimeRequested) return await waitForLocalDaemonReady(existing);
			if (daemonRunning && !(await waitForLocalDaemonReady(existing))) return false;
			const current = await getDaemonStatus();
			if (current.running && current.runtime === spec.runtime) return true;
			const stop = await stopDaemon(agentsDir);
			if ("reason" in stop) {
				console.error(chalk.red(`The existing daemon could not be stopped before changing runtimes. ${stop.reason}`));
				return false;
			}
		}
	} catch (error) {
		console.error(chalk.red(error instanceof Error ? error.message : String(error)));
		return false;
	}
	const { runtime, daemonPath, command, port } = spec;

	if (runtime === "bun-js") console.log(chalk.dim(`  Daemon JavaScript bundle: ${daemonPath}`));

	const net = resolveDaemonNetwork(agentsDir, process.env);
	const inspectorForwarding = await resolveDaemonInspectorForwarding();

	mkdirSync(resolveWorkspaceLayout(agentsDir).runtime, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });

	const attributionNotice = macOSLaunchAgentAttributionNotice(daemonPath);
	if (attributionNotice) {
		console.warn(chalk.yellow(`  Note: ${attributionNotice}`));
	}

	const startupLogPath = daemonStartupLogPath(agentsDir);
	mkdirSync(dirname(startupLogPath), { recursive: true });
	const systemdUnitName = `signet-daemon-${process.pid}`;
	const attemptStartedAt = Date.now();
	const startAttemptId = randomUUID();
	let stderrFd: number | null = null;
	let stderrTarget: "ignore" | number = "ignore";
	try {
		stderrFd = openSync(startupLogPath, "w");
		stderrTarget = stderrFd;
	} catch {}

	const tokenizerWasmPath = runtime === "bun-js" ? resolveDaemonJsWasmPath(daemonPath) : null;
	const nodePath = runtime === "bun-js" ? resolveDaemonJsNodePath(daemonPath) : null;
	const daemonEnv = {
		...process.env,
		SIGNET_PORT: port.toString(),
		...(target ? { SIGNET_DAEMON_URL: target.origin } : {}),
		SIGNET_HOST: net.host,
		SIGNET_BIND: net.bind,
		SIGNET_PATH: agentsDir,
		[DAEMON_RUNTIME_ENV]: runtime,
		...(nodePath ? { NODE_PATH: appendNodePath(nodePath, process.env.NODE_PATH) } : {}),
		...(tokenizerWasmPath ? { SIGNET_TIKTOKEN_WASM_PATH: tokenizerWasmPath } : {}),
		SIGNET_DAEMON_ENTRYPOINT: "1",
		SIGNET_DAEMON_START_ATTEMPT_ID: startAttemptId,
		BUN_INSPECT: inspectorForwarding.childInspector,
	};
	let procExited = false;
	let processExit: DaemonStartProcessExit | null = null;
	let startedByServiceManager = false;
	let launchedPid: number | null = null;
	if (process.platform === "linux") {
		const systemdArgs = buildSystemdDaemonStartArgs({
			daemonPath,
			command,
			agentsDir,
			runtime,
			port,
			host: net.host,
			bind: net.bind,
			startupLogPath,
			unitName: systemdUnitName,
			startAttemptId,
			bunInspect: inspectorForwarding.childInspector,
			bunOptions: process.env.BUN_OPTIONS,
			telemetryEnv: process.env,
		});
		const result = spawnSync("systemd-run", systemdArgs, {
			stdio: ["ignore", "ignore", stderrTarget],
			env: daemonEnv,
			timeout: 5000,
		});
		startedByServiceManager = didSystemdDaemonStart(result);
		if (!startedByServiceManager) {
			try {
				appendFileSync(
					startupLogPath,
					`[systemd-run fallback] status=${result.status ?? "null"} error=${result.error?.message ?? ""}\n`,
				);
			} catch {}
		}
	} else if (process.platform === "darwin") {
		const migration = resolveLaunchdDaemonMigration(agentsDir);
		if (migration.warning) console.warn(chalk.yellow(`  Warning: ${migration.warning}`));
		if (migration.action === "migrate") {
			const legacyState = getLaunchdDaemonLoadState(LAUNCHD_DAEMON_LABEL);
			if (legacyState === "unknown") {
				console.error(
					chalk.red(
						"Could not determine whether the legacy global launchd daemon is loaded. Leaving it in place and aborting migration.",
					),
				);
				if (stderrFd !== null) closeSync(stderrFd);
				return false;
			}
			if (legacyState === "loaded") {
				const legacyBootout = spawnSync("launchctl", buildLaunchdDaemonStopArgs(LAUNCHD_DAEMON_LABEL), {
					stdio: ["ignore", "ignore", stderrTarget],
					env: daemonEnv,
					timeout: 5000,
				});
				if (!didLaunchdDaemonStart(legacyBootout)) {
					console.error(
						chalk.red("Could not stop the legacy global launchd daemon. Leaving it in place and aborting migration."),
					);
					if (stderrFd !== null) closeSync(stderrFd);
					return false;
				}
			}
			rmSync(migration.legacyPlistPath, { force: true });
		}
		const plistPath = await writeLaunchdDaemonPlist({
			daemonPath,
			command,
			agentsDir,
			runtime,
			port,
			host: net.host,
			bind: net.bind,
			startupLogPath,
			startAttemptId,
			bunInspect: inspectorForwarding.childInspector,
			telemetryEnv: process.env,
		});
		let bootout: SpawnSyncReturns<Buffer> | null = null;
		if (isLaunchdDaemonLoaded(agentsDir)) {
			bootout = spawnSync("launchctl", buildLaunchdDaemonStopArgs(launchdDaemonLabel(agentsDir)), {
				stdio: ["ignore", "ignore", stderrTarget],
				env: daemonEnv,
				timeout: 5000,
			});
		}
		const bootstrap = spawnSync("launchctl", buildLaunchdDaemonStartArgs(plistPath), {
			stdio: ["ignore", "ignore", stderrTarget],
			env: daemonEnv,
			timeout: 5000,
		});
		startedByServiceManager = didLaunchdDaemonStart(bootstrap);
		if (!startedByServiceManager) {
			const target = buildLaunchdDaemonStopArgs(launchdDaemonLabel(agentsDir))[1];
			const kickstart = spawnSync("launchctl", ["kickstart", "-k", target], {
				stdio: ["ignore", "ignore", stderrTarget],
				env: daemonEnv,
				timeout: 5000,
			});
			startedByServiceManager = didLaunchdDaemonStart(kickstart);
			if (!startedByServiceManager) {
				try {
					appendFileSync(
						startupLogPath,
						`[launchd fallback] bootoutStatus=${bootout ? (bootout.status ?? "null") : "skipped"} bootstrapStatus=${bootstrap.status ?? "null"} kickstartStatus=${kickstart.status ?? "null"} bootoutError=${bootout?.error?.message ?? ""} bootstrapError=${bootstrap.error?.message ?? ""} kickstartError=${kickstart.error?.message ?? ""}
`,
					);
				} catch {}
			}
		}
	}

	if (!startedByServiceManager) {
		const [executable, ...args] = command;
		const proc = spawn(executable, args, {
			detached: true,
			stdio: ["ignore", "ignore", stderrTarget],
			env: daemonEnv,
		});

		proc.on("error", (err) => {
			try {
				appendFileSync(startupLogPath, `[spawn error] ${err.message}\n`);
			} catch {}
		});
		proc.on("exit", (code, signal) => {
			procExited = true;
			processExit = { code, signal };
		});

		if (typeof proc.pid === "number") {
			launchedPid = proc.pid;
			try {
				writeFileSync(pidFile(agentsDir), `${proc.pid}\n`);
			} catch {}
		}

		proc.unref();
	}
	if (inspectorForwarding.proxy) spawnInspectorProxy(inspectorForwarding.proxy);
	if (stderrFd !== null) {
		closeSync(stderrFd);
	}
	const startupDeadlineMs = 60_000;
	const deadline = Date.now() + startupDeadlineMs;
	const lifecycleProbe: DaemonStartLifecycleProbe | undefined = startedByServiceManager
		? {
				read: () => readDaemonLifecycleRecord(agentsDir),
				startAttemptId,
				attemptStartedAt,
				...(process.platform === "linux" ? { systemdUnitName } : {}),
			}
		: undefined;
	const ownedPid = (): number | null => {
		if (launchedPid !== null) return launchedPid;
		const record = readDaemonLifecycleRecord(agentsDir);
		return isDaemonLifecycleFromStartAttempt(
			record,
			startAttemptId,
			attemptStartedAt,
			process.platform === "linux" ? systemdUnitName : undefined,
		)
			? record.pid
			: null;
	};
	const launchedUrls = target
		? [target.origin]
		: resolveDaemonProbeUrls(agentsDir, {
				SIGNET_DAEMON_URL: resolveSignetDaemonUrl({
					env: { SIGNET_HOST: process.env.SIGNET_HOST, SIGNET_PORT: String(port) },
				}),
			});
	const launchedState = async (): Promise<DaemonHealthState> => {
		const pid = ownedPid();
		if (pid === null) return { kind: "down" };
		return await probeOwnedDaemon(launchedUrls, { agentsDir, pid });
	};
	const launchedIsLive = async (): Promise<boolean> => (await launchedState()).kind !== "down";
	let ready: boolean;
	try {
		ready = await waitForDaemonLiveness(deadline, () => procExited, sleep, Date.now, lifecycleProbe, launchedIsLive);
		if (ready) ready = await waitForLocalDaemonReady(launchedState);
	} catch (error) {
		if (target) {
			const pid = ownedPid();
			if (pid !== null) await stopManagedDaemonProcess(pid);
			throw error;
		}
		console.error(chalk.red(error instanceof Error ? error.message : String(error)));
		await stopDaemon(agentsDir);
		return false;
	}
	if (ready) return true;
	if (target) {
		const pid = ownedPid();
		if (pid !== null) await stopManagedDaemonProcess(pid);
	}

	try {
		const latestLifecycleRecord = readDaemonLifecycleRecord(agentsDir);
		const lifecycleRecord = isDaemonLifecycleFromStartAttempt(
			latestLifecycleRecord,
			startAttemptId,
			attemptStartedAt,
			process.platform === "linux" ? systemdUnitName : undefined,
		)
			? latestLifecycleRecord
			: null;
		const processExitedDuringStart =
			procExited ||
			isTerminalDaemonLifecycleFromStartAttempt(
				latestLifecycleRecord,
				startAttemptId,
				attemptStartedAt,
				process.platform === "linux" ? systemdUnitName : undefined,
			);
		const diagnostics = readDaemonStartFailureDiagnostics({
			startupLogPath: existsSync(startupLogPath) ? startupLogPath : daemonStartupLogPath(agentsDir),
			systemdUnitName: process.platform === "linux" ? systemdUnitName : undefined,
			failureKind: processExitedDuringStart ? "process-exited" : "deadline",
			startupDeadlineMs,
			processExit,
			lifecycleRecord,
		});
		if (diagnostics.length > 0) {
			console.error(chalk.red(`\n${diagnostics[0]}`));
			for (const line of diagnostics.slice(1)) {
				console.error(chalk.dim(line));
			}
		}
	} catch {}

	return false;
}

export function stopLaunchdDaemon(
	agentsDir: string,
	launchctl: (args: readonly string[]) => Parameters<typeof didLaunchdDaemonStart>[0] = (args) =>
		spawnSync("launchctl", [...args], { stdio: "ignore", timeout: 5000 }),
	home?: string,
): void {
	const migration = resolveLaunchdDaemonMigration(agentsDir, home);
	if (migration.action === "migrate") {
		const legacyBootout = launchctl(buildLaunchdDaemonStopArgs(LAUNCHD_DAEMON_LABEL));
		if (didLaunchdDaemonStart(legacyBootout)) rmSync(migration.legacyPlistPath, { force: true });
	}
	launchctl(buildLaunchdDaemonStopArgs(launchdDaemonLabel(agentsDir)));
	rmSync(launchdDaemonPlistPath(agentsDir, home), { force: true });
}

export type DaemonStopOutcome =
	| { readonly status: "stopped"; readonly loginItemRemoved: boolean }
	| {
			readonly status: "already-stopped";
			readonly otherDaemon?: { readonly url: string; readonly workspace: string };
			readonly unansweredUrl?: string;
	  }
	| { readonly status: "not-ours"; readonly reason: string }
	| { readonly status: "failed"; readonly reason: string };

export interface DaemonStopTarget {
	readonly url: string;
	readonly named: boolean;
}

interface DaemonResponder {
	readonly url: string;
	readonly state: LiveDaemonHealthState;
}

function servesOtherWorkspace(pid: number, agentsDir: string): boolean {
	const workspace = readDaemonWorkspace(pid);
	return workspace !== null && !sameWorkspace(workspace, agentsDir);
}

function isOwnDaemonProcess(pid: number, agentsDir: string): boolean {
	return readManagedDaemonProcess(pid) && !servesOtherWorkspace(pid, agentsDir);
}

function findOwnDaemonPids(agentsDir: string): Set<number> {
	const pids = new Set(findMarkedDaemonProcessPids(agentsDir));
	const { pid } = readPidArtifact(agentsDir);
	if (pid !== null && isOwnDaemonProcess(pid, agentsDir)) pids.add(pid);
	return pids;
}

async function findDaemonResponders(urls: readonly string[]): Promise<DaemonResponder[]> {
	const responders = await Promise.all(
		urls.map(async (url) => {
			const state = await probeDaemonHealth(url, { timeoutMs: 5_000 });
			return state.kind === "down" ? [] : [{ url, state }];
		}),
	);
	return responders.flat();
}

function isOwnResponder(
	{ state }: DaemonResponder,
	agentsDir: string,
	pids: ReadonlySet<number>,
	named: boolean,
): boolean {
	if (named && (state.agentsDir === null || state.pid === null)) return false;
	if (state.agentsDir !== null && !sameWorkspace(state.agentsDir, agentsDir)) return false;
	if (state.pid !== null && pids.has(state.pid)) return true;
	return state.agentsDir !== null && (state.pid === null || isOwnDaemonProcess(state.pid, agentsDir));
}

function daemonNotOurs({ url, state }: DaemonResponder, agentsDir: string, named: boolean): DaemonStopOutcome {
	const owner =
		state.agentsDir === null
			? "does not report which workspace it serves"
			: sameWorkspace(state.agentsDir, agentsDir)
				? "runs on another machine, in a container, as another user, or was not started by Signet"
				: `belongs to another workspace (${state.agentsDir})`;
	const hint = named ? ` To stop the daemon of ${agentsDir} instead, add --local.` : "";
	return {
		status: "not-ours",
		reason: `The daemon at ${url} ${owner}. Stop it where it is managed. Nothing was changed.${hint}`,
	};
}

export async function stopDaemon(
	agentsDir: string = AGENTS_DIR,
	target?: DaemonStopTarget,
): Promise<DaemonStopOutcome> {
	const named = target?.named === true;
	const probeUrls = resolveDaemonProbeUrls(agentsDir, target ? { SIGNET_DAEMON_URL: target.url } : process.env);
	const urls = named ? probeUrls.slice(0, 1) : probeUrls;
	const pids = findOwnDaemonPids(agentsDir);
	const responders = await findDaemonResponders(urls);
	const own = responders.filter((responder) => isOwnResponder(responder, agentsDir, pids, named));
	const foreign = own.length === 0 ? responders[0] : undefined;
	if (foreign && named) return daemonNotOurs(foreign, agentsDir, named);
	if (target?.named && responders.length === 0) {
		const url = new URL(target.url);
		if (await canConnect(url.hostname, Number(url.port || (url.protocol === "https:" ? 443 : 80))))
			return {
				status: "not-ours",
				reason: `The server at ${target.url} does not identify itself as a Signet daemon. Nothing was changed. To stop the daemon of ${agentsDir} instead, add --local.`,
			};
		if (pids.size > 0)
			return {
				status: "not-ours",
				reason: `No daemon answers at ${target.url}. Nothing was changed. To stop the daemon of ${agentsDir} instead, add --local.`,
			};
		return { status: "already-stopped", unansweredUrl: target.url };
	}
	for (const { state } of own) if (state.pid !== null && isOwnDaemonProcess(state.pid, agentsDir)) pids.add(state.pid);

	const loginItemRemoved = process.platform === "darwin" && hasLaunchdDaemonJob(agentsDir);
	if (loginItemRemoved) stopLaunchdDaemon(agentsDir);

	for (const pid of pids) if (isOwnDaemonProcess(pid, agentsDir)) await stopManagedDaemonProcess(pid);
	const survivors = [...pids].filter((pid) => isOwnDaemonProcess(pid, agentsDir));
	if (survivors.length > 0) return { status: "failed", reason: `Process ${survivors.join(", ")} is still running.` };
	if (own.length > 0) {
		const deadline = Date.now() + (loginItemRemoved ? 25_000 : 0);
		const findRemaining = async (): Promise<DaemonResponder | undefined> =>
			(await findDaemonResponders(urls)).find((responder) => isOwnResponder(responder, agentsDir, pids, named));
		let remaining = await findRemaining();
		while (remaining && Date.now() < deadline) {
			await sleep(250);
			remaining = await findRemaining();
		}
		if (remaining) {
			const pid = remaining.state.pid ?? "unknown";
			return {
				status: "failed",
				reason: `A daemon of this workspace still answers at ${remaining.url} (pid ${pid}).`,
			};
		}
	}
	const stopped = pids.size > 0 || own.length > 0 || loginItemRemoved;
	const otherWorkspace = foreign?.state.agentsDir ?? null;
	const otherDaemon =
		foreign && otherWorkspace !== null && !sameWorkspace(otherWorkspace, agentsDir)
			? { url: foreign.url, workspace: otherWorkspace }
			: undefined;
	if (!stopped && foreign && otherWorkspace !== null && !otherDaemon) return daemonNotOurs(foreign, agentsDir, named);
	const recorded = readPidArtifact(agentsDir).pid;
	if (recorded === null || !readManagedDaemonProcess(recorded))
		attempt(() => rmSync(pidFile(agentsDir), { force: true }));
	return stopped ? { status: "stopped", loginItemRemoved } : { status: "already-stopped", otherDaemon };
}

export function formatUptime(seconds: number): string {
	if (seconds < 60) return `${Math.floor(seconds)}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
	const hours = Math.floor(seconds / 3600);
	const mins = Math.floor((seconds % 3600) / 60);
	return `${hours}h ${mins}m`;
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitForPidExit(pid: number): Promise<boolean> {
	for (let i = 0; i < 20; i += 1) {
		if (!isAlive(pid)) {
			return true;
		}
		await sleep(250);
	}
	return !isAlive(pid);
}
