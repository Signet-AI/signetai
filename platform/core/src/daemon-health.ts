import { attemptAsync } from "./attempt";

export type DaemonPhase = "ready" | "starting" | "migrating" | "failed" | "shutting_down";

export interface DaemonMigrationProgress {
	readonly version: number;
	readonly name: string;
	readonly completedOperations: number;
}

export type DaemonHealthState =
	| { readonly kind: "down" }
	| {
			readonly kind: DaemonPhase;
			readonly pid: number | null;
			readonly agentsDir: string | null;
			readonly migration: DaemonMigrationProgress | null;
			readonly body: Readonly<Record<string, unknown>>;
	  };

export type LiveDaemonHealthState = Exclude<DaemonHealthState, { readonly kind: "down" }>;

export interface DaemonHealthProbeOptions {
	readonly fetch?: typeof fetch;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
	readonly headers?: Readonly<Record<string, string>>;
}

function record(value: unknown): Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? Object.fromEntries(Object.entries(value))
		: {};
}

function migrationOf(body: Readonly<Record<string, unknown>>): DaemonMigrationProgress | null {
	const owner = record(body.dbOwner);
	const migration = record(owner.migration);
	const version = migration.version;
	const name = migration.name;
	const completed = migration.completedOperations;
	if (typeof version !== "number" || typeof name !== "string" || typeof completed !== "number") return null;
	return { version, name, completedOperations: completed };
}

function phaseOf(status: unknown): DaemonPhase {
	if (status === "migrating" || status === "failed" || status === "shutting_down") return status;
	return "starting";
}

async function readJson(
	url: string,
	options: DaemonHealthProbeOptions,
): Promise<{ readonly ok: boolean; readonly body: Readonly<Record<string, unknown>> } | null> {
	const timeout = AbortSignal.timeout(options.timeoutMs ?? 1200);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	const response = await attemptAsync(() =>
		(options.fetch ?? fetch)(url, { signal, headers: options.headers, redirect: "manual" }),
	);
	if (!response) return null;
	const body: unknown = await attemptAsync(() => response.json());
	return { ok: response.ok, body: record(body) };
}

function live(
	kind: DaemonPhase,
	body: Readonly<Record<string, unknown>>,
	fallback: Readonly<Record<string, unknown>>,
): LiveDaemonHealthState {
	const pid = typeof body.pid === "number" ? body.pid : typeof fallback.pid === "number" ? fallback.pid : null;
	const agentsDir =
		typeof body.agentsDir === "string"
			? body.agentsDir
			: typeof fallback.agentsDir === "string"
				? fallback.agentsDir
				: null;
	return { kind, pid, agentsDir, migration: migrationOf(body) ?? migrationOf(fallback), body };
}

function withoutTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value[end - 1] === "/") end -= 1;
	return value.slice(0, end);
}

export async function probeDaemonHealth(
	baseUrl: string,
	options: DaemonHealthProbeOptions = {},
): Promise<DaemonHealthState> {
	const origin = withoutTrailingSlashes(baseUrl);
	const health = await readJson(`${origin}/health`, options);
	if (health?.ok) {
		const legacyBootstrap =
			health.body.db === false && (health.body.status === "starting" || health.body.status === "migrating");
		return live(legacyBootstrap ? phaseOf(health.body.status) : "ready", health.body, {});
	}
	const liveness = await readJson(`${origin}/health/live`, options);
	if (!liveness?.ok) return { kind: "down" };
	const readiness = health?.body ?? {};
	const status = readiness.status ?? liveness.body.status;
	return live(phaseOf(status), readiness, liveness.body);
}

export function daemonProgressKey(state: DaemonHealthState): string {
	if (state.kind === "down") return "down";
	const migration = state.migration;
	return JSON.stringify([state.kind, state.pid, migration?.version ?? null, migration?.completedOperations ?? null]);
}

export function describeDaemonPhase(state: LiveDaemonHealthState): string {
	if (state.kind === "migrating") {
		const migration = state.migration;
		return migration
			? `migrating the database (migration ${migration.version} ${migration.name}, ${migration.completedOperations} operations done)`
			: "migrating the database";
	}
	if (state.kind === "starting") return "starting";
	if (state.kind === "failed") {
		const message = state.body.message;
		return state.body.error === "DB_SCHEMA_TOO_NEW" && typeof message === "string"
			? `failed to start: ${message}`
			: "failed to start";
	}
	if (state.kind === "shutting_down") return "shutting down";
	return "ready";
}

export const DAEMON_READINESS_STALL_MS = 10 * 60_000;

export type DaemonReadinessResult =
	| { readonly kind: "ready"; readonly state: LiveDaemonHealthState }
	| { readonly kind: "down" }
	| { readonly kind: "failed" | "shutting_down"; readonly state: LiveDaemonHealthState }
	| { readonly kind: "stalled"; readonly state: LiveDaemonHealthState; readonly stalledMs: number };

export interface DaemonReadinessWaitOptions {
	readonly probe: () => Promise<DaemonHealthState>;
	readonly onState?: (state: LiveDaemonHealthState) => void;
	readonly stallMs?: number;
	readonly downGraceMs?: number;
	readonly intervalMs?: number;
	readonly now?: () => number;
	readonly sleep?: (ms: number) => Promise<void>;
	readonly signal?: AbortSignal;
}

export async function waitForDaemonReadiness(options: DaemonReadinessWaitOptions): Promise<DaemonReadinessResult> {
	const now = options.now ?? Date.now;
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const stallMs = options.stallMs ?? DAEMON_READINESS_STALL_MS;
	const downGraceMs = options.downGraceMs ?? 0;
	let progressKey: string | null = null;
	let progressAt = now();
	let downSince: number | null = null;
	let last: LiveDaemonHealthState | null = null;
	for (;;) {
		options.signal?.throwIfAborted();
		const state = await options.probe();
		if (state.kind === "ready") return { kind: "ready", state };
		if (state.kind === "down") {
			downSince ??= now();
			if (now() - downSince >= downGraceMs) return { kind: "down" };
		} else {
			downSince = null;
			if (state.kind === "failed" || state.kind === "shutting_down") return { kind: state.kind, state };
			const key = daemonProgressKey(state);
			if (key !== progressKey) {
				progressKey = key;
				progressAt = now();
				options.onState?.(state);
			}
			last = state;
			const stalledMs = now() - progressAt;
			if (stalledMs >= stallMs) return { kind: "stalled", state: last, stalledMs };
		}
		await sleep(options.intervalMs ?? 500);
	}
}
