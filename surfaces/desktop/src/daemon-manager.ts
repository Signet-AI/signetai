import { spawnHidden as spawn, spawnSyncHidden as spawnSync, type ChildProcess } from "@signet/core";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	type DaemonHealthState,
	LOOPBACK_HOST,
	type LiveDaemonHealthState,
	daemonOutputLogs,
	describeDaemonPhase,
	probeDaemonHealth,
	waitForDaemonReadiness,
} from "@signet/core";
import { type WorkspaceMismatch, healthWorkspaceMismatch } from "./daemon-workspace.js";
import { bunPath, daemonEntry, daemonRoot } from "./paths.js";

export type DaemonMode = "attached" | "bundled" | "none";
export type DesktopDaemonPhase = "ready" | "starting" | "migrating" | "failed" | "shutting_down" | "stopped";
export type DaemonStartupErrorCode = "bundled-runtime-enoent" | "bundled-spawn-failed";

export interface HealthStatus {
	readonly version: string;
	readonly pid: number;
	readonly uptime: number;
	readonly runtime?: string | null;
	readonly agentsDir: string | null;
}

export interface DesktopDaemonStatus {
	readonly running: boolean;
	readonly ready: boolean;
	readonly phase: DesktopDaemonPhase;
	readonly phaseDetail: string | null;
	readonly owned: boolean;
	readonly mode: DaemonMode;
	readonly pid: number | null;
	readonly version: string | null;
	readonly runtime: string | null;
	readonly uptime: number | null;
	readonly port: number;
	readonly baseUrl: string;
	readonly workspacePath: string;
	readonly mismatch: WorkspaceMismatch | null;
	readonly startupError: string | null;
	readonly startupErrorCode: DaemonStartupErrorCode | null;
}

export interface DaemonManagerOptions {
	readonly workspacePath: string;
	readonly runtimePaths?: DaemonManagerRuntimePaths;
}

export interface DaemonManagerRuntimePaths {
	readonly bunPath: () => string;
	readonly daemonEntry: () => string;
	readonly daemonRoot: () => string;
}

function readPort(): number {
	const parsed = Number.parseInt(process.env.SIGNET_PORT ?? "3850", 10);
	return Number.isFinite(parsed) && parsed > 0 && parsed < 65536 ? parsed : 3850;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function numberOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function healthStatusOf(state: LiveDaemonHealthState): HealthStatus {
	return {
		version: stringOrNull(state.body.version) ?? "unknown",
		pid: state.pid ?? 0,
		uptime: numberOrNull(state.body.uptime) ?? 0,
		runtime: stringOrNull(state.body.runtime),
		agentsDir: state.agentsDir,
	};
}

function terminateChildProcess(child: ChildProcess): void {
	if (process.platform === "win32" && typeof child.pid === "number") {
		try {
			const result = spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
				stdio: "ignore",
				timeout: 5000,
			});
			if (result.status === 0) return;
		} catch {}
	}
	child.kill("SIGTERM");
}

export class DaemonManager {
	readonly port = readPort();
	readonly baseUrl = `http://${LOOPBACK_HOST}:${this.port}`;
	readonly #workspacePath: string;
	readonly #runtimePaths: DaemonManagerRuntimePaths;
	#child: ChildProcess | null = null;
	#owned = false;
	#mode: DaemonMode = "none";
	#startPromise: Promise<DesktopDaemonStatus> | null = null;
	#stdoutFd: number | null = null;
	#stderrFd: number | null = null;
	#lastMismatch: WorkspaceMismatch | null = null;
	#startupError: { readonly code: DaemonStartupErrorCode; readonly message: string } | null = null;

	constructor(options: DaemonManagerOptions) {
		this.#workspacePath = resolve(options.workspacePath);
		this.#runtimePaths = options.runtimePaths ?? { bunPath, daemonEntry, daemonRoot };
		process.env.SIGNET_DESKTOP_DAEMON_BASE_URL = this.baseUrl;
	}

	get daemonMode(): DaemonMode {
		return this.#mode;
	}

	async probe(timeoutMs = 1200): Promise<HealthStatus | null> {
		const state = await this.#probeState(timeoutMs);
		return state.kind === "ready" ? healthStatusOf(state) : null;
	}

	async #probeState(timeoutMs = 1200): Promise<DaemonHealthState> {
		const state = await probeDaemonHealth(this.baseUrl, { timeoutMs });
		const mismatch = state.kind === "down" ? null : healthWorkspaceMismatch(this.#workspacePath, state.agentsDir);
		this.#lastMismatch = mismatch;
		return mismatch ? { kind: "down" } : state;
	}

	async status(): Promise<DesktopDaemonStatus> {
		return this.#statusOf(await this.#probeState());
	}

	#statusOf(state: DaemonHealthState): DesktopDaemonStatus {
		const health = state.kind === "down" ? null : healthStatusOf(state);
		return {
			running: state.kind !== "down",
			ready: state.kind === "ready",
			phase: state.kind === "down" ? "stopped" : state.kind,
			phaseDetail: state.kind === "down" || state.kind === "ready" ? null : describeDaemonPhase(state),
			owned: this.#owned,
			mode: this.#mode,
			pid: health?.pid ?? null,
			version: health?.version ?? null,
			runtime: health?.runtime ?? null,
			uptime: health?.uptime ?? null,
			port: this.port,
			baseUrl: this.baseUrl,
			workspacePath: this.#workspacePath,
			mismatch: this.#lastMismatch,
			startupError: this.#startupError?.message ?? null,
			startupErrorCode: this.#startupError?.code ?? null,
		};
	}

	async ensureStarted(
		options: { readonly onPhase?: (status: DesktopDaemonStatus) => void } = {},
	): Promise<DesktopDaemonStatus> {
		if (this.#startPromise) return this.#startPromise;
		this.#startPromise = this.#ensureStarted(options.onPhase);
		try {
			return await this.#startPromise;
		} finally {
			this.#startPromise = null;
		}
	}

	async #ensureStarted(onPhase?: (status: DesktopDaemonStatus) => void): Promise<DesktopDaemonStatus> {
		const first = await probeDaemonHealth(this.baseUrl, { timeoutMs: 500 });
		const mismatch = first.kind === "down" ? null : healthWorkspaceMismatch(this.#workspacePath, first.agentsDir);
		this.#lastMismatch = mismatch;

		if (mismatch) {
			this.#startupError = null;
			throw new Error(
				`Signet daemon on ${this.baseUrl} is using workspace ${mismatch.actual}, expected ${mismatch.expected}. Stop that daemon or start it with the configured workspace before opening the desktop app.`,
			);
		}

		if (first.kind !== "down") {
			this.#owned = this.#child !== null;
			this.#mode = this.#owned ? "bundled" : "attached";
			this.#startupError = null;
			return this.#awaitReady(onPhase);
		}
		if (!this.#child) this.#spawnBundled();
		for (let i = 0; i < 60; i += 1) {
			if (this.#startupError) throw new Error(this.#startupError.message);
			const state = await this.#probeState(500);
			if (state.kind !== "down") return this.#awaitReady(onPhase);
			await sleep(250);
		}
		if (this.#startupError) throw new Error(this.#startupError.message);
		throw new Error("Bundled daemon did not answer its liveness check within 15 seconds");
	}

	async #awaitReady(onPhase?: (status: DesktopDaemonStatus) => void): Promise<DesktopDaemonStatus> {
		const result = await waitForDaemonReadiness({
			probe: async () => {
				if (this.#startupError) throw new Error(this.#startupError.message);
				return this.#probeState(1200);
			},
			onState: (state: LiveDaemonHealthState) => onPhase?.(this.#statusOf(state)),
			downGraceMs: 5_000,
		});
		if (result.kind === "ready") return this.#statusOf(result.state);
		if (result.kind === "down") throw new Error("Signet daemon stopped answering its liveness check while starting");
		if (result.kind === "stalled")
			throw new Error(
				`Signet daemon is still ${describeDaemonPhase(result.state)} and has reported no progress for ${Math.round(result.stalledMs / 60_000)} minutes. Check the daemon logs.`,
			);
		throw new Error(`Signet daemon ${describeDaemonPhase(result.state)}. Check the daemon logs.`);
	}

	async start(): Promise<DesktopDaemonStatus> {
		return this.ensureStarted();
	}

	async stop(): Promise<DesktopDaemonStatus> {
		const state = await this.#probeState();
		if (state.kind === "down") {
			this.#owned = false;
			this.#mode = "none";
			return this.status();
		}

		const child = this.#child;
		if (!child || !this.#owned) return this.status();

		terminateChildProcess(child);
		if (!(await this.#waitForExit(child, 5000))) {
			throw new Error("Owned daemon did not exit within 5 seconds");
		}

		for (let i = 0; i < 30; i += 1) {
			if ((await this.#probeState(300)).kind === "down") break;
			await sleep(100);
		}

		return this.status();
	}

	async restart(): Promise<DesktopDaemonStatus> {
		const stopped = await this.stop();
		if (stopped.running) {
			throw new Error(`Cannot restart daemon because port ${this.port} is still occupied`);
		}
		await sleep(500);
		return this.start();
	}

	shutdownOwned(): void {
		if (!this.#child || !this.#owned) return;
		terminateChildProcess(this.#child);
		this.#child = null;
		this.#owned = false;
		this.#mode = "none";
		this.#closeFds();
	}

	#closeFds(): void {
		if (this.#stdoutFd !== null) {
			try {
				closeSync(this.#stdoutFd);
			} catch {}
			this.#stdoutFd = null;
		}
		if (this.#stderrFd !== null) {
			try {
				closeSync(this.#stderrFd);
			} catch {}
			this.#stderrFd = null;
		}
	}

	#waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
		if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
		return new Promise((resolve) => {
			const timer = setTimeout(() => resolve(false), timeoutMs);
			child.once("exit", () => {
				clearTimeout(timer);
				resolve(true);
			});
		});
	}
	#spawnBundled(): void {
		const entry = this.#runtimePaths.daemonEntry();
		if (!existsSync(entry)) {
			throw new Error(`Bundled daemon entry not found: ${entry}. Install the .dmg or run stage:runtime first.`);
		}

		const logs = daemonOutputLogs(this.#workspacePath);
		mkdirSync(dirname(logs.desktopOut), { recursive: true });
		this.#closeFds();
		this.#stdoutFd = openSync(logs.desktopOut, "a");
		this.#stderrFd = openSync(logs.desktopErr, "a");

		this.#child = spawn(this.#runtimePaths.bunPath(), [entry], {
			cwd: this.#runtimePaths.daemonRoot(),
			detached: false,
			stdio: ["ignore", this.#stdoutFd, this.#stderrFd],
			env: {
				...process.env,
				SIGNET_PORT: String(this.port),
				SIGNET_PATH: this.#workspacePath,
				SIGNET_WORKSPACE: this.#workspacePath,
				SIGNET_DESKTOP: "1",
				SIGNET_DAEMON_RUNTIME: "bun-js",
				SIGNET_DAEMON_JS_PATH: this.#runtimePaths.daemonEntry(),
				SIGNET_TIKTOKEN_WASM_PATH: join(
					this.#runtimePaths.daemonRoot(),
					"node_modules",
					"tiktoken",
					"tiktoken_bg.wasm",
				),
				SIGNET_CONNECTOR_ASSETS_DIR:
					process.env.SIGNET_CONNECTOR_ASSETS_DIR ?? join(this.#runtimePaths.daemonRoot(), "connectors"),
				SIGNET_TELEMETRY_INSTALL_CHANNEL: process.env.SIGNET_TELEMETRY_INSTALL_CHANNEL ?? "desktop",
			},
		});
		this.#owned = true;
		this.#mode = "bundled";
		this.#startupError = null;
		this.#child.once("error", (error: NodeJS.ErrnoException) => {
			const code: DaemonStartupErrorCode = error.code === "ENOENT" ? "bundled-runtime-enoent" : "bundled-spawn-failed";
			const message =
				code === "bundled-runtime-enoent"
					? `Signet could not start the bundled daemon because its Bun runtime is missing or not executable. Reinstall the desktop app or install Bun at ~/.bun/bin/bun, /opt/homebrew/bin/bun, or /usr/local/bin/bun, then reopen Signet. (${error.message})`
					: `Signet could not start the bundled daemon: ${error.message}`;
			this.#startupError = { code, message };
			this.#child = null;
			this.#owned = false;
			this.#mode = "none";
			this.#closeFds();
		});
		this.#child.once("exit", () => {
			this.#child = null;
			this.#owned = false;
			this.#mode = "none";
			this.#closeFds();
		});
	}
}
