import { describe, expect, test } from "bun:test";
import { probeDaemonHealth, waitForDaemonReadiness, type DaemonHealthState } from "./daemon-health";

function daemon(routes: Record<string, { readonly status: number; readonly body: unknown }>): typeof fetch {
	return Object.assign(
		async (input: RequestInfo | URL): Promise<Response> => {
			const route = routes[new URL(String(input)).pathname];
			if (!route) throw new TypeError("fetch failed: ECONNREFUSED");
			return Response.json(route.body, { status: route.status });
		},
		{ preconnect: fetch.preconnect },
	);
}

const migrating = {
	status: "migrating",
	pid: 41,
	agentsDir: "/isolated/workspace",
	db: false,
	dbOwner: { migration: { version: 191, name: "hook-finalization", completedOperations: 7 } },
};

describe("daemon health probe", () => {
	test("trims a long run of slashes from the base URL in linear time", async () => {
		const requested: string[] = [];
		const started = performance.now();
		await probeDaemonHealth(`http://daemon/${"/".repeat(100_000)}x${"/".repeat(5)}`, {
			fetch: Object.assign(
				async (input: RequestInfo | URL): Promise<Response> => {
					requested.push(String(input));
					return Response.json({ status: "healthy", pid: 41, agentsDir: "/ws", db: true });
				},
				{ preconnect: fetch.preconnect },
			),
		});
		expect(performance.now() - started).toBeLessThan(500);
		expect(requested[0]?.endsWith("x/health")).toBe(true);
	});
	test("reports a serving daemon as ready", async () => {
		const state = await probeDaemonHealth("http://daemon", {
			fetch: daemon({ "/health": { status: 200, body: { status: "healthy", pid: 41, agentsDir: "/ws", db: true } } }),
		});
		expect(state).toMatchObject({ kind: "ready", pid: 41, agentsDir: "/ws" });
	});

	test("reports a live daemon that is not ready with its migration progress", async () => {
		const state = await probeDaemonHealth("http://daemon", {
			fetch: daemon({
				"/health": { status: 503, body: migrating },
				"/health/live": { status: 200, body: migrating },
			}),
		});
		expect(state).toMatchObject({
			kind: "migrating",
			pid: 41,
			agentsDir: "/isolated/workspace",
			migration: { version: 191, name: "hook-finalization", completedOperations: 7 },
		});
	});

	test("reads a legacy bootstrap that answered /health 200 while starting as not ready", async () => {
		const state = await probeDaemonHealth("http://daemon", {
			fetch: daemon({ "/health": { status: 200, body: { status: "starting", pid: 41, db: false } } }),
		});
		expect(state.kind).toBe("starting");
	});

	test("reports down only when liveness itself fails", async () => {
		expect(await probeDaemonHealth("http://daemon", { fetch: daemon({}) })).toEqual({ kind: "down" });
		const unready = await probeDaemonHealth("http://daemon", {
			fetch: daemon({ "/health": { status: 503, body: {} } }),
		});
		expect(unready).toEqual({ kind: "down" });
	});
});

describe("daemon readiness wait", () => {
	const clock = () => {
		let now = 0;
		return { now: () => now, sleep: async (ms: number) => void (now += ms) };
	};
	const progress = (completedOperations: number): DaemonHealthState => ({
		kind: "migrating",
		pid: 41,
		agentsDir: "/ws",
		migration: { version: 191, name: "m", completedOperations },
		body: {},
	});

	test("keeps waiting past any short deadline while a migration progresses", async () => {
		const time = clock();
		let step = 0;
		const seen: number[] = [];
		const result = await waitForDaemonReadiness({
			...time,
			stallMs: 60_000,
			intervalMs: 30_000,
			probe: async (): Promise<DaemonHealthState> =>
				step++ < 20 ? progress(step) : { kind: "ready", pid: 41, agentsDir: "/ws", migration: null, body: {} },
			onState: (state) => seen.push(state.migration?.completedOperations ?? -1),
		});
		expect(result.kind).toBe("ready");
		expect(time.now()).toBe(600_000);
		expect(seen).toHaveLength(20);
	});

	test("reports a stalled migration instead of waiting forever", async () => {
		const time = clock();
		const result = await waitForDaemonReadiness({
			...time,
			stallMs: 60_000,
			intervalMs: 10_000,
			probe: async () => progress(3),
		});
		expect(result).toMatchObject({ kind: "stalled", stalledMs: 60_000 });
	});

	test("reports down after liveness fails for the grace window", async () => {
		const time = clock();
		const result = await waitForDaemonReadiness({
			...time,
			downGraceMs: 5_000,
			intervalMs: 1_000,
			probe: async () => ({ kind: "down" }),
		});
		expect(result).toEqual({ kind: "down" });
		expect(time.now()).toBe(5_000);
	});
});
