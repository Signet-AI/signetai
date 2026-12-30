import { DASHBOARD_HANDOFF_PARAM } from "../../../../libs/sdk/src/dashboard-handoff";
import type { ChildProcess, DaemonRuntime } from "@signet/core";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { confirm } from "../lib/prompts.js";
import { attempt, resolveDaemonRuntime, resolveWorkspaceLayout } from "@signet/core";
import { offlineCoreOptions, openOfflineCoreHost } from "../lib/offline-core.js";
import chalk from "chalk";
import ora from "ora";
import type { LogOptions, PathOptions, RestartOptions, StartOptions } from "../commands/shared.js";
import type { DaemonFetchResult } from "../lib/daemon.js";
import type { DaemonLaunchRequest, DaemonLaunchSpec } from "../lib/daemon-launch-spec.js";
import { type DaemonStopOutcome, type DaemonStopTarget, inspectDaemonJsBundle } from "../lib/runtime.js";
import { LOG_TAIL_MAX_BYTES, readLogTail } from "../lib/log-tail.js";
import { daemonAccessLines } from "../lib/network.js";
import { openUrlWithFallback } from "../lib/open-url.js";

import { readPipelinePauseState, releaseOllamaModels, setPipelinePaused } from "./pipeline-pause.js";

interface DaemonStatus {
	readonly running: boolean;
	readonly probe?: { readonly status: string; readonly detail: string };
	readonly pid: number | null;
	readonly uptime: number | null;
	readonly version: string | null;
	readonly runtime?: string | null;
	readonly host: string | null;
	readonly bindHost: string | null;
	readonly networkMode: string | null;
}

interface LogEntry {
	readonly timestamp: string;
	readonly level: "debug" | "info" | "warn" | "error";
	readonly category: string;
	readonly message: string;
	readonly data?: Record<string, unknown>;
	readonly duration?: number;
	readonly error?: {
		readonly name: string;
		readonly message: string;
		readonly stack?: string;
	};
}

interface LogPayload {
	readonly logs: readonly LogEntry[];
	readonly count: number;
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface DashboardTarget {
	readonly url: string;
	readonly localWorkspace: boolean;
	readonly hasCredential: boolean;
	readonly fetchDaemonResult: <T>(
		path: string,
		opts?: RequestInit & { timeout?: number },
	) => Promise<DaemonFetchResult<T>>;
}

interface Deps {
	readonly agentsDir: string;
	readonly defaultPort: number;
	readonly extractPathOption: (value: unknown) => string | null;
	readonly getDaemonStatus: () => Promise<DaemonStatus>;
	readonly hasDaemonProcess: (agentsDir?: string) => Promise<boolean>;
	readonly isDaemonRunning: () => Promise<boolean>;
	readonly normalizeAgentPath: (pathValue: string) => string;
	readonly signetLogo: () => string;
	readonly sleep: (ms: number) => Promise<void>;
	readonly startDaemon: (agentsDir?: string, spec?: DaemonLaunchSpec) => Promise<boolean>;
	readonly resolveDaemonLaunchSpec: (request: DaemonLaunchRequest) => DaemonLaunchSpec;
	readonly checkDaemonLaunch: (agentsDir: string, spec: DaemonLaunchSpec) => Promise<string | null>;
	readonly setupUnconfiguredWorkspace?: (agentsDir: string) => Promise<boolean>;
	readonly stopDaemon: (agentsDir: string, target: DaemonStopTarget) => Promise<DaemonStopOutcome>;
	readonly confirmRestartSync?: () => Promise<boolean>;
	readonly fetch?: FetchLike;
	readonly isInteractive?: () => boolean;
	readonly syncTemplates?: (basePath: string) => Promise<void>;
	readonly openUrl?: (url: string) => Promise<ChildProcess | undefined>;
	readonly daemonTarget: (agentsDir: string) => DashboardTarget;
}

export async function launchDashboard(options: PathOptions, deps: Deps): Promise<void> {
	console.log(deps.signetLogo());
	const basePath = readPath(options, deps);
	const target = deps.daemonTarget(basePath);
	if (target.localWorkspace) {
		if (await deps.setupUnconfiguredWorkspace?.(basePath)) return;
		const before = await deps.getDaemonStatus();

		if (!before.running) {
			const pending = before.probe?.status === "starting" || before.probe?.status === "migrating";
			console.log(
				chalk.yellow(
					pending
						? `  ${before.probe?.detail ?? "Daemon is starting"}. Waiting...`
						: "  Daemon is not running. Starting...",
				),
			);
			const started = await deps.startDaemon(basePath);
			const after = await deps.getDaemonStatus();

			if (!started || !after.running) {
				console.error(chalk.red("  Failed to start daemon"));
				process.exit(1);
			}
			if (before.pid !== null && before.pid === after.pid) {
				console.log(chalk.dim("  Daemon is running"));
			} else {
				console.log(chalk.green("  Daemon started"));
			}
		}
	}

	console.log();
	console.log(`  ${chalk.cyan(target.url)}`);
	console.log();

	await openUrlWithFallback(await signedInDashboardUrl(target), {
		open: deps.openUrl,
	});
}
async function signedInDashboardUrl(target: DashboardTarget): Promise<string> {
	const mode = await target.fetchDaemonResult<{ mode?: unknown }>("/api/mode");
	if (!mode.ok) {
		if (mode.reason === "offline" || mode.reason === "timeout") {
			const hint = target.localWorkspace
				? ""
				: " Start it on that host, or unset SIGNET_DAEMON_URL and daemon.url to use a local daemon.";
			console.log(chalk.yellow(`  No Signet daemon answered at ${target.url}.${hint}`));
		} else {
			const detail = mode.error ?? `HTTP ${mode.status ?? "error"}`;
			console.log(chalk.dim(`  Could not check how ${target.url} signs in (${detail}). Opening it anyway.`));
		}
		return target.url;
	}
	if (mode.data.mode === "local" || !target.hasCredential) return target.url;
	const result = await target.fetchDaemonResult<{ code?: unknown }>("/api/auth/handoff", { method: "POST" });
	if (result.ok && typeof result.data.code === "string") {
		return `${target.url}/#${DASHBOARD_HANDOFF_PARAM}=${encodeURIComponent(result.data.code)}`;
	}
	const reason = result.ok
		? "the daemon returned no handoff code"
		: result.status === 404
			? "this daemon does not support signed-in handoff"
			: result.status === 401
				? `the daemon rejected your credential${result.error ? ` (${result.error})` : ""}`
				: result.reason === "offline" || result.reason === "timeout"
					? "the daemon could not be reached"
					: (result.error ?? `HTTP ${result.status ?? "error"}`);
	console.log(chalk.dim(`  Could not open the dashboard signed in: ${reason}. Sign in on the page if it asks.`));
	return target.url;
}

export async function migrateSchema(options: PathOptions, deps: Deps): Promise<void> {
	const basePath = readPath(options, deps);
	const dbPath = resolveWorkspaceLayout(basePath).database;

	console.log(deps.signetLogo());

	if (!existsSync(dbPath)) {
		console.log(chalk.yellow("  No database found."));
		console.log(`  Run ${chalk.bold("signet setup")} to create one.`);
		return;
	}

	const spinner = ora("Checking database schema...").start();
	let host: Awaited<ReturnType<typeof openOfflineCoreHost>> | undefined;
	try {
		const options = offlineCoreOptions(basePath, "read");
		host = await openOfflineCoreHost(options);
		const info = await host.call("offline.inspect", {
			scope: { kind: "workspaceBackup", principal: options.principal },
			includeMemoryCount: false,
		});
		if (info.current) {
			spinner.succeed("Database already on unified schema");
			return;
		}
		if (host.mode === "online") {
			process.exitCode = 1;
			spinner.warn("Database schema is not current; online migration is inspect-only");
			console.log(chalk.yellow("  Stop the daemon explicitly before running offline schema migration."));
			return;
		}
		await host.close();
		host = await openOfflineCoreHost(offlineCoreOptions(basePath, "write", "refuse"));
		const result = await host.initialize(new Date().toISOString());
		spinner.succeed(`Migration complete (${result.fromVersion} → ${result.toVersion})`);
	} catch (err) {
		process.exitCode = 1;
		spinner.fail("Migration failed");
		console.log(chalk.red(`  ${readErr(err)}`));
	} finally {
		await host?.close();
	}
}

export async function showLogs(options: LogOptions, deps: Deps): Promise<void> {
	const limit = readLogLimit(options.lines);
	const basePath = readPath(options, deps);

	console.log(deps.signetLogo());

	const status = await deps.getDaemonStatus();
	if (status.running) {
		const logs = await fetchApiLogs(limit, options, deps);
		if (logs !== null) {
			printApiLogs(logs);
			if (options.follow) {
				await followLogs(deps.defaultPort, deps.fetch ?? fetch);
			}
			return;
		}

		console.log(chalk.yellow("  Could not fetch logs from daemon"));
		readFileLogs(basePath, limit, options);
		return;
	}

	console.log(chalk.yellow("  Daemon not running - reading from log files\n"));
	readFileLogs(basePath, limit, options);
}

export async function doStart(options: StartOptions, deps: Deps): Promise<void> {
	console.log(deps.signetLogo());
	const basePath = readPath(options, deps);
	if (await deps.setupUnconfiguredWorkspace?.(basePath)) return;
	const runtime = readRuntime(options.runtime);
	const daemonPath = readDaemonJsPath(options.daemonJsPath, runtime);
	let spec: DaemonLaunchSpec;
	try {
		spec = deps.resolveDaemonLaunchSpec({ runtime, daemonPath });
	} catch (error) {
		console.error(chalk.red(error instanceof Error ? error.message : String(error)));
		process.exit(1);
	}
	let running = await deps.isDaemonRunning();
	if ((runtime !== undefined || daemonPath !== undefined) && running) {
		const status = await deps.getDaemonStatus();
		if (status.runtime !== runtime || daemonPath !== undefined) {
			const stop = await stopForRestart(basePath, spec, deps);
			if ("reason" in stop) {
				console.error(chalk.red(`Daemon runtime not changed. ${stop.reason}`));
				process.exit(1);
			}
			await deps.sleep(500);
			running = false;
		}
	}

	const spinner = ora("Starting daemon...").start();
	const started = await deps.startDaemon(basePath, spec);
	if (started) {
		spinner.succeed(running ? "Daemon ready" : "Daemon started");
		const status = await deps.getDaemonStatus();
		for (const line of daemonAccessLines(deps.defaultPort, status)) {
			console.log(chalk.dim(`  ${line}`));
		}
		return;
	}

	spinner.fail("Failed to start daemon");
	process.exit(1);
}

function stopSelectedDaemon(basePath: string, deps: Deps): Promise<DaemonStopOutcome> {
	const { url, localWorkspace } = deps.daemonTarget(basePath);
	return deps.stopDaemon(basePath, { url, named: !localWorkspace });
}

async function stopForRestart(basePath: string, spec: DaemonLaunchSpec, deps: Deps): Promise<DaemonStopOutcome> {
	const refusal = await deps.checkDaemonLaunch(basePath, spec);
	if (refusal !== null) return { status: "failed", reason: refusal };
	return stopSelectedDaemon(basePath, deps);
}

export async function doStop(options: PathOptions, deps: Deps): Promise<void> {
	console.log(deps.signetLogo());
	const spinner = ora("Stopping daemon...").start();
	const basePath = readPath(options, deps);
	const stop = await stopSelectedDaemon(basePath, deps);
	if (stop.status === "already-stopped") {
		spinner.stop();
		console.log(chalk.yellow("  Daemon is not running"));
		if (stop.unansweredUrl)
			console.log(
				chalk.dim(`  No daemon answers at ${stop.unansweredUrl}. To stop the daemon of ${basePath}, add --local.`),
			);
		if (stop.otherDaemon)
			console.log(
				chalk.dim(
					`  The daemon at ${stop.otherDaemon.url} belongs to another workspace (${stop.otherDaemon.workspace}) and keeps running.`,
				),
			);
		return;
	}
	if (stop.status === "stopped") {
		spinner.succeed("Daemon stopped");
		if (stop.loginItemRemoved)
			console.log(chalk.dim("  Login item removed. The daemon stays stopped until `signet daemon start`."));
		return;
	}

	spinner.fail(stop.status === "not-ours" ? "Daemon not stopped" : "Failed to stop daemon");
	console.error(chalk.red(`  ${stop.reason}`));
	process.exit(1);
}

export async function doRestart(options: RestartOptions, deps: Deps): Promise<void> {
	console.log(deps.signetLogo());
	const basePath = readPath(options, deps);
	if (await deps.setupUnconfiguredWorkspace?.(basePath)) return;
	const runtime = readRuntime(options.runtime);
	const daemonPath = readDaemonJsPath(options.daemonJsPath, runtime);
	let spec: DaemonLaunchSpec;
	try {
		spec = deps.resolveDaemonLaunchSpec({ runtime, daemonPath });
	} catch (error) {
		console.error(chalk.red(error instanceof Error ? error.message : String(error)));
		process.exit(1);
	}
	const spinner = ora("Restarting daemon...").start();
	const running = await deps.isDaemonRunning();
	const stale = running ? false : await deps.hasDaemonProcess(basePath);

	if (running || stale) {
		const stop = await stopForRestart(basePath, spec, deps);
		if ("reason" in stop) {
			spinner.fail("Daemon not restarted");
			console.error(chalk.red(`  ${stop.reason}`));
			process.exit(1);
		}
		await deps.sleep(500);
	}

	const started = await deps.startDaemon(basePath, spec);

	if (started) {
		spinner.succeed(running || stale ? "Daemon restarted" : "Daemon started");
		const status = await deps.getDaemonStatus();
		for (const line of daemonAccessLines(deps.defaultPort, status)) {
			console.log(chalk.dim(`  ${line}`));
		}
	} else {
		spinner.fail("Failed to restart daemon");
		process.exit(1);
	}

	if (options.openclaw === false) {
		console.log(chalk.yellow("  --no-openclaw is deprecated; use --no-sync instead."));
	}

	if (
		options.sync === false ||
		options.openclaw === false ||
		!deps.syncTemplates ||
		!(deps.isInteractive ?? isInteractiveTerminal)()
	) {
		return;
	}

	const sync = await (deps.confirmRestartSync ?? confirmRestartSync)();
	if (sync) {
		await deps.syncTemplates(basePath);
	}
}

export async function doPause(options: PathOptions, deps: Deps): Promise<void> {
	await togglePipelinePause(options, deps, true);
}

export async function doResume(options: PathOptions, deps: Deps): Promise<void> {
	await togglePipelinePause(options, deps, false);
}

function readRuntime(value: string | undefined): DaemonRuntime | undefined {
	return value === undefined ? undefined : resolveDaemonRuntime(value);
}

function readDaemonJsPath(value: string | undefined, runtime: DaemonRuntime | undefined): string | undefined {
	if (value === undefined) return undefined;
	if (resolveDaemonRuntime(runtime) !== "bun-js") {
		throw new Error("--daemon-js-path requires --runtime bun-js or SIGNET_DAEMON_RUNTIME=bun-js.");
	}
	if (!value.trim()) throw new Error("--daemon-js-path must name a built daemon.js file.");
	const path = resolve(value);
	const bundle = inspectDaemonJsBundle(path);
	if (!bundle.valid) {
		throw new Error(`Bun JavaScript daemon bundle at ${path} is incomplete: missing ${bundle.missing.join(", ")}.`);
	}
	return path;
}

function readPath(options: PathOptions, deps: Deps): string {
	return deps.normalizeAgentPath(deps.extractPathOption(options) ?? deps.agentsDir);
}

interface PipelinePauseApiResponse {
	readonly changed: boolean;
	readonly file: string | null;
	readonly mode: string;
	readonly paused: boolean;
	readonly success: boolean;
}

type PipelinePauseApiResult =
	| {
			readonly kind: "fallback";
	  }
	| {
			readonly data: PipelinePauseApiResponse;
			readonly kind: "ok";
	  };

function isPipelinePauseRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPipelinePauseApiResponse(value: unknown): PipelinePauseApiResponse | null {
	if (!isPipelinePauseRecord(value)) return null;
	if (value.success !== true) return null;
	if (typeof value.changed !== "boolean") return null;
	if (typeof value.paused !== "boolean") return null;
	const file = value.file === null ? null : typeof value.file === "string" ? value.file : undefined;
	const mode = typeof value.mode === "string" ? value.mode : undefined;
	if (file === undefined || mode === undefined) return null;
	return {
		changed: value.changed,
		file,
		mode,
		paused: value.paused,
		success: true,
	};
}

function readApiError(value: unknown, fallback: string): string {
	if (!isRecord(value)) return fallback;
	return typeof value.error === "string" && value.error.length > 0 ? value.error : fallback;
}

export async function requestPipelinePauseApi(
	port: number,
	paused: boolean,
	doFetch: FetchLike = fetch,
): Promise<PipelinePauseApiResult> {
	let res: Response;
	try {
		res = await doFetch(`http://127.0.0.1:${port}/api/pipeline/${paused ? "pause" : "resume"}`, {
			method: "POST",
		});
	} catch {
		return { kind: "fallback" };
	}

	if (res.status === 401 || res.status === 403 || res.status === 404) {
		return { kind: "fallback" };
	}

	let body: unknown = null;
	try {
		body = await res.json();
	} catch {
		body = null;
	}

	if (!res.ok) {
		throw new Error(readApiError(body, `Daemon returned HTTP ${res.status}`));
	}

	const data = readPipelinePauseApiResponse(body);
	if (data === null) {
		throw new Error("Daemon returned an invalid pause response");
	}

	return { kind: "ok", data };
}

function printReleaseResults(results: readonly Awaited<ReturnType<typeof releaseOllamaModels>>[number][]): void {
	if (results.length === 0) return;
	const ok = results.filter((item) => item.ok).length;
	const failed = results.length - ok;
	if (ok > 0) {
		console.log(chalk.dim(`  Released ${ok} local Ollama model${ok === 1 ? "" : "s"} from memory.`));
	}
	for (const item of results.filter((entry) => !entry.ok)) {
		console.log(
			chalk.yellow(`  Failed to release ${item.label} model ${item.model}: ${item.error ?? "unknown error"}`),
		);
	}
	if (failed === 0) {
		console.log(chalk.dim("  Local Ollama VRAM should clear as those models unload."));
	}
}

function readPipelineMode(state: { readonly enabled: boolean; readonly paused: boolean }): string {
	if (state.enabled === false) return "disabled";
	if (state.paused) return "paused";
	return "controlled-write";
}

export function summarizePipelineToggle(
	paused: boolean,
	mode: string,
	running: boolean,
): { readonly detail: string; readonly title: string } {
	if (paused) {
		return {
			title: running ? "Extraction pipeline paused" : "Pipeline pause recorded",
			detail: running
				? "  New memories can still queue for later extraction while workers stay offline."
				: "  The daemon is not running. New extraction work will stay paused on next start.",
		};
	}

	if (mode === "disabled") {
		return {
			title: running ? "Pipeline pause cleared, still disabled" : "Pipeline pause cleared",
			detail: running
				? "  Pause flag cleared, but the pipeline is still disabled in config. Enable it before extraction can run."
				: "  The daemon is not running, and the pipeline is still disabled in config. Enable it before extraction can resume on next start.",
		};
	}

	return {
		title: running ? "Extraction pipeline resumed" : "Pipeline resume recorded",
		detail: running
			? "  Queued extraction work can drain again now that the pipeline is active."
			: "  The daemon is not running. Normal extraction will resume on next start.",
	};
}

async function togglePipelinePause(options: PathOptions, deps: Deps, paused: boolean): Promise<void> {
	console.log(deps.signetLogo());
	const basePath = readPath(options, deps);

	let state: ReturnType<typeof readPipelinePauseState>;
	try {
		state = readPipelinePauseState(basePath);
	} catch (err) {
		console.log(chalk.red(`  ${readErr(err)}`));
		process.exitCode = 1;
		return;
	}

	if (!state.exists) {
		console.log(chalk.red("  No Signet config file found."));
		console.log(chalk.dim("  Run `signet setup` first."));
		process.exitCode = 1;
		return;
	}

	if (paused && state.enabled === false) {
		console.log(chalk.yellow("  Pipeline is disabled in config, nothing to pause."));
		return;
	}

	if (!paused && state.enabled === false && state.paused === false) {
		console.log(chalk.yellow("  Pipeline is disabled in config. Enable it before resuming."));
		return;
	}

	if (state.paused === paused) {
		console.log(
			chalk.yellow(paused ? "  Extraction pipeline is already paused." : "  Extraction pipeline is already active."),
		);
		return;
	}

	const spinner = ora(paused ? "Pausing extraction pipeline..." : "Resuming extraction pipeline...").start();

	try {
		const running = await deps.isDaemonRunning();
		if (running) {
			const live = await requestPipelinePauseApi(deps.defaultPort, paused);
			if (live.kind === "ok") {
				const summary = summarizePipelineToggle(paused, live.data.mode, true);
				const released = paused ? await releaseOllamaModels(basePath) : [];
				spinner.succeed(summary.title);
				if (live.data.file) {
					console.log(chalk.dim(`  Config: ${live.data.file}`));
				}
				const status = await deps.getDaemonStatus();
				for (const line of daemonAccessLines(deps.defaultPort, status)) {
					console.log(chalk.dim(`  ${line}`));
				}
				printReleaseResults(released);
				console.log(chalk.dim(summary.detail));
				return;
			}
		}

		const spec = running ? deps.resolveDaemonLaunchSpec({}) : undefined;
		const refusal = spec ? await deps.checkDaemonLaunch(basePath, spec) : null;
		if (refusal !== null) throw new Error(refusal);
		const next = setPipelinePaused(basePath, paused);
		if (spec === undefined) {
			const summary = summarizePipelineToggle(paused, readPipelineMode(next), false);
			spinner.succeed(summary.title);
			console.log(chalk.dim(`  Config: ${next.file}`));
			console.log(chalk.dim(summary.detail));
			return;
		}

		const stop = await stopSelectedDaemon(basePath, deps);
		if ("reason" in stop) throw new Error(`Config updated, but the daemon was not restarted. ${stop.reason}`);

		const released = paused ? await releaseOllamaModels(basePath) : [];
		await deps.sleep(500);

		const started = await deps.startDaemon(basePath, spec);
		if (!started) throw new Error("Config updated, but the daemon failed to restart.");

		const summary = summarizePipelineToggle(paused, readPipelineMode(next), true);
		spinner.succeed(summary.title);
		console.log(chalk.dim(`  Config: ${next.file}`));
		const status = await deps.getDaemonStatus();
		for (const line of daemonAccessLines(deps.defaultPort, status)) {
			console.log(chalk.dim(`  ${line}`));
		}
		printReleaseResults(released);
		console.log(chalk.dim(summary.detail));
	} catch (err) {
		spinner.fail(paused ? "Failed to pause extraction pipeline" : "Failed to resume extraction pipeline");
		console.log(chalk.red(`  ${readErr(err)}`));
		process.exitCode = 1;
	}
}

async function fetchApiLogs(limit: number, options: LogOptions, deps: Deps): Promise<LogPayload | null> {
	try {
		const params = new URLSearchParams({ limit: String(limit) });
		if (options.level) {
			params.set("level", options.level);
		}
		if (options.category) {
			params.set("category", options.category);
		}

		const fetchImpl = deps.fetch ?? fetch;
		const res = await fetchImpl(`http://127.0.0.1:${deps.defaultPort}/api/logs?${params}`);
		const json = await res.json();
		return readLogPayload(json);
	} catch {
		return null;
	}
}

function printApiLogs(payload: LogPayload): void {
	if (payload.logs.length === 0) {
		console.log(chalk.dim("  No logs found"));
		return;
	}

	console.log(chalk.bold(`  Recent Logs (${payload.count})\n`));
	for (const entry of payload.logs) {
		console.log(`  ${formatLogEntry(entry)}`);
	}
}

async function followLogs(port: number, fetchImpl: FetchLike = fetch): Promise<void> {
	console.log();
	console.log(chalk.dim("  Streaming logs... (Ctrl+C to stop)\n"));

	try {
		const res = await fetchImpl(`http://127.0.0.1:${port}/api/logs/stream`, {
			headers: { Accept: "text/event-stream" },
		});
		if (!res.ok || !res.body) {
			console.log(chalk.red("  Stream disconnected"));
			return;
		}

		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";

		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			buffer = printCompleteLogEvents(buffer);
		}

		buffer += decoder.decode();
		printCompleteLogEvents(`${buffer}\n\n`);
	} catch {
		console.log(chalk.red("  Stream disconnected"));
	}
}

function printCompleteLogEvents(buffer: string): string {
	const normalized = buffer.replace(/\r\n/g, "\n");
	let remaining = normalized;
	let boundary = remaining.indexOf("\n\n");
	while (boundary !== -1) {
		const eventBlock = remaining.slice(0, boundary);
		printLogEventBlock(eventBlock);
		remaining = remaining.slice(boundary + 2);
		boundary = remaining.indexOf("\n\n");
	}
	return remaining;
}

function printLogEventBlock(eventBlock: string): void {
	const data = eventBlock
		.split("\n")
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice(5).trimStart())
		.join("\n");
	if (!data) return;

	try {
		const json = JSON.parse(data);
		const entry = readLogEntry(json);
		if (entry === null || entry.category === "connected") {
			return;
		}
		console.log(`  ${formatLogEntry(entry)}`);
	} catch {}
}

const LOG_LEVEL_ORDER = ["debug", "info", "warn", "error"];

function selectLogLine(line: string, options: LogOptions): string | null {
	const entry = attempt(() => readLogEntry(JSON.parse(line)));
	if (!entry) return options.level || options.category ? null : line;
	if (options.level && LOG_LEVEL_ORDER.indexOf(entry.level) < LOG_LEVEL_ORDER.indexOf(options.level)) return null;
	if (options.category && entry.category !== options.category) return null;
	return formatLogEntry(entry);
}

function readFileLogs(basePath: string, limit: number, options: LogOptions): void {
	const logDir = join(resolveWorkspaceLayout(basePath).runtime, "logs");
	const tail = readLogTail(logDir, limit, (line) => selectLogLine(line, options));

	if (!tail.found) {
		console.log(chalk.dim("  No log files found"));
		return;
	}
	for (const line of tail.lines) console.log(`  ${line}`);
	if (tail.changed) {
		console.log(chalk.yellow("  Partial result: log files changed or were removed while being read"));
	}
	if (tail.truncated) {
		console.log(
			chalk.yellow(
				`  Partial result: only the newest ${LOG_TAIL_MAX_BYTES / 1024 / 1024} MiB of log files were searched`,
			),
		);
	} else if (!tail.changed && tail.lines.length === 0) {
		console.log(chalk.dim("  No logs found"));
	}
}

function formatLogEntry(entry: LogEntry): string {
	const colors = {
		debug: chalk.gray,
		info: chalk.cyan,
		warn: chalk.yellow,
		error: chalk.red,
	};
	const paint = colors[entry.level] ?? chalk.white;
	const time = entry.timestamp.split("T")[1]?.slice(0, 8) || "";
	const level = entry.level.toUpperCase().padEnd(5);
	const category = `[${entry.category}]`.padEnd(12);

	let line = `${chalk.dim(time)} ${paint(level)} ${category} ${entry.message}`;
	if (typeof entry.duration === "number") {
		line += chalk.dim(` (${entry.duration}ms)`);
	}
	if (entry.data && Object.keys(entry.data).length > 0) {
		line += chalk.dim(` ${JSON.stringify(entry.data)}`);
	}
	if (entry.error) {
		line += `\n  ${chalk.red(entry.error.name)}: ${entry.error.message}`;
	}
	return line;
}

function isInteractiveTerminal(): boolean {
	return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

async function confirmRestartSync(): Promise<boolean> {
	return confirm({
		message: "Run `signet sync` now?",
		default: false,
	});
}

function readLogPayload(value: unknown): LogPayload | null {
	if (!isRecord(value)) {
		return null;
	}
	if (!Array.isArray(value.logs) || typeof value.count !== "number") {
		return null;
	}
	const logs = value.logs.flatMap((entry) => {
		const log = readLogEntry(entry);
		return log === null ? [] : [log];
	});
	return { logs, count: value.count };
}

function readLogLimit(value: string | undefined): number {
	if (!value) {
		return 50;
	}

	const parsed = Number.parseInt(value, 10);
	if (!Number.isInteger(parsed) || parsed <= 0) {
		return 50;
	}

	return parsed;
}

function readLogEntry(value: unknown): LogEntry | null {
	if (!isRecord(value)) {
		return null;
	}
	const timestamp = readString(value.timestamp);
	const category = readString(value.category);
	const message = readString(value.message);
	const level = readLevel(value.level);
	if (!timestamp || !category || !message || !level) {
		return null;
	}

	const data = isRecord(value.data) ? value.data : undefined;
	const duration = typeof value.duration === "number" ? value.duration : undefined;
	const error = readLogError(value.error);
	return { timestamp, level, category, message, data, duration, error };
}

function readLogError(value: unknown): LogEntry["error"] | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const name = readString(value.name);
	const message = readString(value.message);
	if (!name || !message) {
		return undefined;
	}
	const stack = readString(value.stack) ?? undefined;
	return { name, message, stack };
}

function readLevel(value: unknown): LogEntry["level"] | null {
	switch (value) {
		case "debug":
		case "info":
		case "warn":
		case "error":
			return value;
		default:
			return null;
	}
}

function readString(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function readErr(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
