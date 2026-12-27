import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parseRoutingConfig } from "@signet/core";
import { type DbAccessor, type WriteDb, closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { getDbOwner } from "../../db/owner/runtime";
import type { DbOwnerClient } from "../../db/owner/client";
import { createRoutingProvider } from "../../inference/router/provider-factory";
import { generateWithTracking } from "../../inference/router/provider";
import {
	TELEMETRY_EVENTS,
	type TelemetryCollector,
	type TelemetryConfigSnapshot,
	createTelemetryCollector,
	defaultTelemetryLogPath,
	nextFlushIntervalMs,
	parseTelemetryTimestamp,
	TELEMETRY_LOG_MAX_BYTES,
	TELEMETRY_LOG_MAX_ROTATED_FILES,
	sanitizeCrashError,
	setActiveTelemetry,
	telemetryDeployment,
	telemetryDeploymentRole,
	telemetryDisabledByEnv,
	telemetryInstallChannel,
	telemetryReportedVersion,
} from "./telemetry";
import { cleanupTestTempDir, createTestTempDir } from "../../runtime/testing/test-temp-dir";

const TELEMETRY_CONFIG = {
	posthogHost: "http://posthog.test",
	posthogApiKey: "phc_test_key",
	flushIntervalMs: 60000,
	flushBatchSize: 50,
	retentionDays: 90,
	memorySearchQaEnabled: false,
} as const;

interface CapturedBody {
	readonly api_key: string;
	readonly batch: ReadonlyArray<{
		readonly event: string;
		readonly distinct_id: string;
		readonly properties: Record<string, unknown>;
	}>;
}

let dir = "";
let logPath = "";
let captured: Array<{ readonly url: string; readonly body: CapturedBody }> = [];
let pendingFetch: { readonly gate: Promise<void>; readonly started: () => void } | null = null;
let fetchStatus = 200;
const originalFetch = globalThis.fetch;

function installFetchMock(): void {
	captured = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		captured.push({
			url: String(input),
			body: JSON.parse(String(init?.body ?? "{}")) as CapturedBody,
		});
		const blocked = pendingFetch;
		pendingFetch = null;
		if (blocked) {
			blocked.started();
			await blocked.gate;
		}
		return new Response(fetchStatus === 200 ? "1" : "failure", { status: fetchStatus });
	}) as typeof fetch;
}

async function resetWorkspace(): Promise<void> {
	await closeDbAccessor();
	rmSync(join(dir, "memory"), { recursive: true, force: true });
	rmSync(join(dir, ".daemon"), { recursive: true, force: true });
	mkdirSync(join(dir, "memory"), { recursive: true });
	await initTestDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
}

function makeCollector(configSnapshot?: TelemetryConfigSnapshot): TelemetryCollector {
	return createTelemetryCollector(getDbAccessor(), TELEMETRY_CONFIG, "0.0.0-test", {
		configSnapshot,
		dbPath: join(dir, "memory", "memories.db"),
	});
}

function delayOwnerReads(base: DbOwnerClient, gate: Promise<void>, started: () => void): DbOwnerClient {
	let firstRead = true;
	return new Proxy(base, {
		get(target, property, receiver) {
			if (property !== "submit") return Reflect.get(target, property, receiver);
			return <Result>(
				request: Parameters<DbOwnerClient["submit"]>[0],
				options: Parameters<DbOwnerClient["submit"]>[1],
			) => {
				const handle = target.submit<Result>(request, options);
				if (firstRead && request.kind === "query") {
					firstRead = false;
					started();
					return {
						...handle,
						result: handle.result.then(async (result) => {
							await gate;
							return result;
						}),
					};
				}
				return handle;
			};
		},
	});
}

function delayAsyncWrites(gate: Promise<void>, started: () => void): DbAccessor {
	const base = getDbAccessor();
	let firstWrite = true;
	return {
		...base,
		async withWriteTxAsync<T>(fn: (db: WriteDb) => T): Promise<T> {
			if (firstWrite) {
				firstWrite = false;
				started();
				await gate;
			}
			return base.withWriteTxAsync(fn);
		},
	};
}
function fakeDbAccessor(): DbAccessor {
	const stmt = { run: () => ({ changes: 1 }), get: () => undefined, all: () => [] };
	return {
		withWriteTx: (fn: (db: { prepare(sql: string): typeof stmt }) => unknown) => fn({ prepare: () => stmt }),
		withWriteTxAsync: async (fn: (db: { prepare(sql: string): typeof stmt }) => unknown) => fn({ prepare: () => stmt }),
		withReadDb: (fn: (db: { prepare(sql: string): typeof stmt }) => unknown) => fn({ prepare: () => stmt }),
		withReadDbAsync: async (fn: (db: { prepare(sql: string): typeof stmt }) => Promise<unknown>) =>
			fn({ prepare: () => stmt }),
	} as unknown as DbAccessor;
}

function lastBatchDistinctId(): string {
	const last = captured.at(-1);
	if (!last) throw new Error("no PostHog request captured");
	const first = last.body.batch[0];
	if (!first) throw new Error("captured batch was empty");
	return first.distinct_id;
}

function unsentCount(): number {
	return getDbAccessor().withReadDb((db) => {
		const row = db.prepare("SELECT COUNT(*) AS count FROM telemetry_events WHERE sent_to_posthog = 0").get() as {
			readonly count: number;
		};
		return row.count;
	});
}

function installRowCount(): number {
	return getDbAccessor().withReadDb((db) => {
		const row = db.prepare("SELECT COUNT(*) AS count FROM telemetry_install").get() as { readonly count: number };
		return row.count;
	});
}
beforeAll(async () => {
	dir = createTestTempDir("signet-telemetry-");
	installFetchMock();
	await resetWorkspace();
});

beforeEach(async () => {
	captured = [];
	pendingFetch = null;
	fetchStatus = 200;
	logPath = defaultTelemetryLogPath(dir);
	await resetWorkspace();
});

afterAll(async () => {
	globalThis.fetch = originalFetch;
	await closeDbAccessor();
	cleanupTestTempDir(dir);
});

describe("telemetry collector", () => {
	it("uses a different anonymous id for different workspaces", async () => {
		const collectorA = makeCollector();
		collectorA.record("daemon.heartbeat", { uptimeMs: 1 });
		await collectorA.flush();
		const idA = lastBatchDistinctId();
		expect(idA).not.toBe("signet-anonymous");

		const dirB = createTestTempDir("signet-telemetry-b-");
		try {
			await closeDbAccessor();
			await initTestDbAccessor(join(dirB, "memory", "memories.db"), { agentsDir: dirB });
			const collectorB = makeCollector();
			collectorB.record("daemon.heartbeat", { uptimeMs: 1 });
			await collectorB.flush();
			expect(lastBatchDistinctId()).not.toBe(idA);
		} finally {
			await closeDbAccessor();
			cleanupTestTempDir(dirB);
			await resetWorkspace();
		}
	});

	it("keeps one stable anonymous id across collector restarts", async () => {
		const first = makeCollector();
		first.record("daemon.heartbeat", { uptimeMs: 1 });
		await first.flush();
		const idA = lastBatchDistinctId();
		const second = makeCollector();
		second.record("daemon.heartbeat", { uptimeMs: 2 });
		await second.flush();
		expect(lastBatchDistinctId()).toBe(idA);
		expect(installRowCount()).toBe(1);
	});

	it("keeps owner-supplied install identity off the parent async DB accessor", async () => {
		let directWrites = 0;
		const base = getDbAccessor();
		const guardedDb: DbAccessor = {
			...base,
			async withWriteTxAsync<T>(fn: (db: WriteDb) => T): Promise<T> {
				directWrites++;
				return await base.withWriteTxAsync(fn);
			},
		};
		const owner = await getDbOwner(join(dir, "memory", "memories.db"));
		const first = createTelemetryCollector(guardedDb, TELEMETRY_CONFIG, "0.0.0-test", { owner });
		first.record("daemon.heartbeat", { uptimeMs: 1 });
		await first.flush();
		const firstId = lastBatchDistinctId();

		expect(directWrites).toBe(0);
		expect(captured[0]?.body.batch[0]?.event).toBe("install.activated");
		expect(installRowCount()).toBe(1);

		const second = createTelemetryCollector(guardedDb, TELEMETRY_CONFIG, "0.0.0-test", { owner });
		second.record("daemon.heartbeat", { uptimeMs: 2 });
		await second.flush();
		expect(lastBatchDistinctId()).toBe(firstId);
		expect(captured.at(-1)?.body.batch.map((event) => event.event)).toEqual(["daemon.heartbeat"]);
		expect(directWrites).toBe(0);
	});

	it("posts batches with the install id and marks events sent", async () => {
		const collector = makeCollector();
		collector.record("session.start", { harness: "hermes-agent" });
		collector.record("llm.generate", { provider: "test", latencyMs: 42, success: true });
		await collector.flush();

		expect(captured).toHaveLength(1);
		const body = captured[0]?.body;
		expect(body?.api_key).toBe("phc_test_key");
		expect(body?.batch).toHaveLength(3);
		expect(body?.batch[0]?.event).toBe("install.activated");
		expect(body?.batch[0]?.distinct_id).toBe(lastBatchDistinctId());
		expect(body?.batch[1]?.properties.$lib).toBe("signet-daemon");
		expect(unsentCount()).toBe(0);
	});

	it("does not leak arbitrary ACPX labels through routed llm.generate telemetry (#1442)", async () => {
		const agent = "person@example.test";
		const bin = join(dir, `fake-acpx-${crypto.randomUUID()}.sh`);
		writeFileSync(bin, "#!/usr/bin/env bash\ncat >/dev/null\nprintf 'ok\\n'\n");
		chmodSync(bin, 0o755);
		const parsed = parseRoutingConfig({
			inference: {
				targets: {
					harness: {
						executor: "acpx",
						acpx: { agent, bin },
						models: { default: { model: "gpt-5.4-mini" } },
					},
				},
			},
		});
		if (!parsed.ok) throw new Error(parsed.error.message);
		const provider = await createRoutingProvider({
			config: parsed.value,
			targetId: "harness",
			modelId: "default",
			async resolveCredential() {
				return undefined;
			},
		});
		expect(provider.name).toContain(agent);
		const collector = makeCollector();
		setActiveTelemetry(collector);
		try {
			await expect(generateWithTracking(provider, "telemetry regression prompt")).resolves.toMatchObject({
				text: "ok",
			});
			await collector.flush();
			const local = (await collector.query()).find((event) => event.event === "llm.generate");
			const outbound = captured
				.flatMap((request) => request.body.batch)
				.find((event) => event.event === "llm.generate");
			expect(local?.properties.provider).toBe("acpx");
			expect(local?.properties.underlyingProvider).toBe("unknown");
			expect(outbound?.properties.provider).toBe("acpx");
			expect(outbound?.properties.underlyingProvider).toBe("unknown");
			expect(JSON.stringify(local?.properties)).not.toContain(agent);
			expect(JSON.stringify(outbound?.properties)).not.toContain(agent);
		} finally {
			setActiveTelemetry(undefined);
			rmSync(bin, { force: true });
		}
	});

	it("does not resend events already marked sent", async () => {
		const collector = makeCollector();
		collector.record("daemon.heartbeat", { uptimeMs: 1 });
		await collector.flush();
		await collector.flush();
		expect(captured).toHaveLength(1);
	});

	it("does not claim CLI-owned command events", async () => {
		const collector = makeCollector();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO telemetry_events
				 (id, event, timestamp, properties, sent_to_posthog, created_at, source)
				 VALUES (?, ?, ?, ?, 0, ?, 'cli')`,
			).run(
				"cli-event",
				"command.invoked",
				new Date().toISOString(),
				JSON.stringify({ command: "status" }),
				new Date().toISOString(),
			);
		});

		await collector.flush();

		const events = captured.flatMap((request) => request.body.batch.map((event) => event.event));
		expect(events).not.toContain("command.invoked");
		expect(
			getDbAccessor().withReadDb((db) => {
				const row = db.prepare("SELECT sent_to_posthog FROM telemetry_events WHERE id = ?").get("cli-event") as {
					readonly sent_to_posthog: number;
				};
				return row.sent_to_posthog;
			}),
		).toBe(0);
	});

	it("emits install.activated exactly once per install", async () => {
		const first = makeCollector();
		first.record("daemon.heartbeat", { uptimeMs: 1 });
		await first.flush();
		expect(captured[0]?.body.batch[0]?.event).toBe("install.activated");
		expect(captured[0]?.body.batch[0]?.properties.version).toBe("0.0.0-test");
		const second = makeCollector();
		second.record("daemon.heartbeat", { uptimeMs: 2 });
		await second.flush();
		const lastBatch = captured.at(-1)?.body.batch ?? [];
		expect(lastBatch.map((e) => e.event)).not.toContain("install.activated");
	});

	it("anonymizeAgentId: stable per install, differs across installs, never raw", async () => {
		const { cleanupTestTempDir, createTestTempDir } = await import("../../runtime/testing/test-temp-dir");
		const dir = createTestTempDir("signet-anon-");
		try {
			await closeDbAccessor();
			await initTestDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
			const collector = createTelemetryCollector(
				getDbAccessor(),
				{
					posthogHost: "",
					posthogApiKey: "",
					flushIntervalMs: 60000,
					flushBatchSize: 50,
					retentionDays: 90,
					memorySearchQaEnabled: false,
				},
				"0.0.0-test",
			);
			const a = collector.anonymizeAgentId("hermes-agent");
			const b = collector.anonymizeAgentId("hermes-agent");
			expect(a).toBe(b);
			expect(a).not.toContain("hermes-agent");
			expect(a).toMatch(/^[0-9a-f]{16}$/);
			expect(collector.anonymizeAgentId("agent-a")).not.toBe(collector.anonymizeAgentId("agent-b"));
		} finally {
			await closeDbAccessor();
			cleanupTestTempDir(dir);
		}
	});

	it("anonymizeAgentId differs across installs for the same agent id", async () => {
		const { cleanupTestTempDir, createTestTempDir } = await import("../../runtime/testing/test-temp-dir");
		const dirA = createTestTempDir("signet-anon-a-");
		const dirB = createTestTempDir("signet-anon-b-");
		try {
			await closeDbAccessor();
			await initTestDbAccessor(join(dirA, "memory", "memories.db"), { agentsDir: dirA });
			const ca = createTelemetryCollector(
				getDbAccessor(),
				{
					posthogHost: "",
					posthogApiKey: "",
					flushIntervalMs: 60000,
					flushBatchSize: 50,
					retentionDays: 90,
					memorySearchQaEnabled: false,
				},
				"0.0.0-test",
			);
			const ha = ca.anonymizeAgentId("default");
			await closeDbAccessor();
			await initTestDbAccessor(join(dirB, "memory", "memories.db"), { agentsDir: dirB });
			const cb = createTelemetryCollector(
				getDbAccessor(),
				{
					posthogHost: "",
					posthogApiKey: "",
					flushIntervalMs: 60000,
					flushBatchSize: 50,
					retentionDays: 90,
					memorySearchQaEnabled: false,
				},
				"0.0.0-test",
			);
			const hb = cb.anonymizeAgentId("default");
			expect(ha).not.toBe(hb);
		} finally {
			await closeDbAccessor();
			cleanupTestTempDir(dirA);
			cleanupTestTempDir(dirB);
		}
	});

	it("emits first.remember and first.recall exactly once per install", async () => {
		const first = makeCollector();
		first.recordFirstUse("remember");
		first.recordFirstUse("remember");
		first.recordFirstUse("recall");
		await first.flush();

		const rememberEvent = captured.flatMap((c) => c.body.batch).find((e) => e.event === "first.remember");
		const recallEvent = captured.flatMap((c) => c.body.batch).find((e) => e.event === "first.recall");
		expect(rememberEvent).toBeDefined();
		expect(recallEvent).toBeDefined();
		expect(rememberEvent?.properties).toMatchObject({ version: "0.0.0-test", platform: process.platform });
		expect(Object.keys(rememberEvent?.properties ?? {})).toEqual([
			"version",
			"platform",
			"deploymentRole",
			"installChannel",
			"$insert_id",
			"$lib",
			"$lib_version",
		]);
		const firstBatch = captured.flatMap((c) => c.body.batch.map((e) => e.event));
		expect(firstBatch.filter((e) => e === "first.remember")).toHaveLength(1);
		expect(firstBatch.filter((e) => e === "first.recall")).toHaveLength(1);
		const second = makeCollector();
		second.recordFirstUse("remember");
		second.recordFirstUse("recall");
		second.record("daemon.heartbeat", { uptimeMs: 2 });
		await second.flush();
		const lastBatch = captured.at(-1)?.body.batch ?? [];
		expect(lastBatch.map((e) => e.event)).toEqual(["daemon.heartbeat"]);
	});

	it("recovers first-use events after termination before the normal flush", async () => {
		const first = createTelemetryCollector(getDbAccessor(), { ...TELEMETRY_CONFIG, posthogHost: "" }, "0.0.0-test");
		first.recordFirstUse("remember");
		first.recordFirstUse("remember");
		first.recordFirstUse("recall");
		first.recordFirstUse("recall");
		await first.flush();

		const beforeRestart = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT first_remember_at, first_recall_at FROM telemetry_install").get() as {
					first_remember_at: string | null;
					first_recall_at: string | null;
				},
		);
		const pendingEvents = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						"SELECT event, sent_to_posthog FROM telemetry_events WHERE event IN ('first.remember', 'first.recall') ORDER BY event",
					)
					.all() as Array<{ readonly event: string; readonly sent_to_posthog: number }>,
		);
		expect(beforeRestart.first_remember_at).not.toBeNull();
		expect(beforeRestart.first_recall_at).not.toBeNull();
		expect(pendingEvents).toEqual([
			{ event: "first.recall", sent_to_posthog: 0 },
			{ event: "first.remember", sent_to_posthog: 0 },
		]);
		await closeDbAccessor();
		await initTestDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
		const restarted = makeCollector();
		restarted.recordFirstUse("remember");
		restarted.recordFirstUse("recall");
		await restarted.flush();
		await restarted.flush();

		const delivered = captured
			.flatMap((request) => request.body.batch.map((event) => event.event))
			.filter((event) => event.startsWith("first."));
		expect(delivered).toEqual(["first.remember", "first.recall"]);
		expect(
			getDbAccessor().withReadDb((db) =>
				db
					.prepare(
						"SELECT event FROM telemetry_events WHERE event IN ('first.remember', 'first.recall') AND sent_to_posthog = 0",
					)
					.all(),
			),
		).toEqual([]);
	});

	it("drains events recorded while a PostHog flush is in flight before shutdown", async () => {
		let releaseFetch: (() => void) | undefined;
		let signalFetchStarted: (() => void) | undefined;
		const fetchStarted = new Promise<void>((resolve) => {
			signalFetchStarted = resolve;
		});
		const fetchGate = new Promise<void>((resolve) => {
			releaseFetch = resolve;
		});
		pendingFetch = { gate: fetchGate, started: () => signalFetchStarted?.() };

		const collector = makeCollector();
		collector.record("daemon.heartbeat", { uptimeMs: 1 });
		const firstFlush = collector.flush();
		await fetchStarted;
		collector.record("daemon.heartbeat", { uptimeMs: 2 });

		let stopResolved = false;
		const stop = collector.stop().then(() => {
			stopResolved = true;
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		expect(stopResolved).toBe(false);

		releaseFetch?.();
		await Promise.all([firstFlush, stop]);
		expect(captured).toHaveLength(2);
		expect(captured.at(-1)?.body.batch.map((event) => event.event)).toEqual(["daemon.heartbeat"]);
		expect(unsentCount()).toBe(0);
	});

	it("discards buffered and unsent events when telemetry is disabled", async () => {
		const collector = createTelemetryCollector(getDbAccessor(), { ...TELEMETRY_CONFIG, posthogHost: "" }, "0.0.0-test");
		collector.record("daemon.heartbeat", { uptimeMs: 1 });
		await collector.flush();
		expect(unsentCount()).toBeGreaterThan(0);

		await collector.discardPending?.();
		collector.record("daemon.heartbeat", { uptimeMs: 2 });
		expect(captured).toHaveLength(0);
		expect(unsentCount()).toBe(0);
	});

	it("waits for an in-flight first-use write before completing telemetry opt-out", async () => {
		let releaseWrite: (() => void) | undefined;
		const writeGate = new Promise<void>((resolve) => {
			releaseWrite = resolve;
		});
		let signalWriteStarted: (() => void) | undefined;
		const writeStarted = new Promise<void>((resolve) => {
			signalWriteStarted = resolve;
		});
		const collector = createTelemetryCollector(
			delayAsyncWrites(writeGate, () => signalWriteStarted?.()),
			{ ...TELEMETRY_CONFIG, posthogHost: "" },
			"0.0.0-test",
		);

		collector.recordFirstUse("remember");
		await writeStarted;

		let discardResolved = false;
		const discard = collector.discardPending?.().then(() => {
			discardResolved = true;
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		expect(discardResolved).toBe(false);

		releaseWrite?.();
		await discard;
		const row = await getDbAccessor().withReadDbAsync(
			async (db) =>
				db.prepare("SELECT COUNT(*) AS count FROM telemetry_events WHERE event = 'first.remember'").get() as {
					readonly count: number;
				},
		);
		expect(row.count).toBe(0);
	});

	it("emits one config snapshot alongside install activation", async () => {
		const snapshot: TelemetryConfigSnapshot = {
			graphEnabled: true,
			rerankerEnabled: false,
			autonomousEnabled: true,
			semanticContradictionEnabled: true,
			embeddingProvider: "native",
			embeddingModel: "nomic-embed-text-v1.5",
			inferenceMode: "local",
			harnesses: "codex,hermes-agent",
		};
		const first = makeCollector(snapshot);
		first.record("daemon.heartbeat", { uptimeMs: 1 });
		await first.flush();

		const firstBatch = captured[0]?.body.batch ?? [];
		expect(firstBatch.map((event) => event.event)).toEqual([
			"install.activated",
			"config.snapshot",
			"daemon.heartbeat",
		]);
		expect(firstBatch[1]?.properties).toMatchObject({
			graphEnabled: true,
			rerankerEnabled: false,
			embeddingProvider: "native",
			embeddingModel: "nomic-embed-text-v1.5",
			inferenceMode: "local",
			harnesses: "codex,hermes-agent",
		});

		const second = makeCollector(snapshot);
		second.record("daemon.heartbeat", { uptimeMs: 2 });
		await second.flush();
		expect(captured[1]?.body.batch.map((event) => event.event)).toEqual(["daemon.heartbeat"]);
	});

	it("sanitizes crash reports: truncation, home-path stripping, frame cap", () => {
		const longMessage =
			'SQLiteError: database is locked near "a very long embedded fragment that goes on and on" at /home/alice/.agents/memory/memories.db'.repeat(
				10,
			);
		const err = new Error(longMessage);
		err.stack = [
			"Error: database is locked",
			"    at run (/home/alice/.agents/platform/daemon/src/db/owner/accessor.ts:1045:12)",
			"    at withWriteTx (/home/alice/.agents/platform/daemon/src/db/owner/accessor.ts:1060:14)",
			"    at main (/home/alice/.agents/platform/daemon/src/daemon.ts:2001:9)",
			"    at Module._compile (node:internal/modules/cjs/loader:1234:17)",
			"    at Module._extensions..js (node:internal/modules/cjs/loader:987:10)",
			"    at Module.load (node:internal/modules/cjs/loader:812:32)",
			"    at Module._load (node:internal/modules/cjs/loader:685:12)",
			"    at Function.executeUserEntryPoint [as runMain] (node:internal/modules/run_main_module:99:12)",
			"    at node:internal/main/run_main_module:18:47",
		].join("\n");

		const props = sanitizeCrashError(err, 123456);
		expect(props.type).toBe("Error");
		expect(props.message.length).toBeLessThanOrEqual(400);
		expect(props.message).not.toContain("/home/alice");
		expect(props.message).toContain("~");
		expect(props.uptimeMs).toBe(123456);
		const frames = (props.stack as string).split("\n");
		expect(frames.length).toBeLessThanOrEqual(8);
		expect(frames[0]).toBe("Error: database is locked");
		expect(frames[1]).not.toContain("/home/alice");
		expect(frames[1]).toContain("~");
	});

	it("degrades non-Error rejections to a truncated string", () => {
		const props = sanitizeCrashError(`oops: ${"x".repeat(500)}`, 42);
		expect(props.type).toBe("UnhandledRejection");
		expect(props.message.length).toBeLessThanOrEqual(400);
		expect(props.uptimeMs).toBe(42);
	});

	it("adds collector version and installation metadata to crash events", async () => {
		const collector = makeCollector();
		collector.record("error.occurred", { type: "DbOwnerError" });
		await collector.flush();

		const event = captured.flatMap((request) => request.body.batch).find((entry) => entry.event === "error.occurred");
		expect(event?.properties).toMatchObject({
			version: "0.0.0-test",
			deploymentRole: "unknown",
			installChannel: "unknown",
		});
	});

	it("uses the running version for missing or blank caller versions", async () => {
		const collector = makeCollector();
		collector.record("error.occurred", { type: "missing-version" });
		collector.record("error.occurred", { type: "blank-version", version: "   " });
		collector.record("error.occurred", { type: "explicit-version", version: "0.176.7" });
		await collector.flush();

		const events = captured
			.flatMap((request) => request.body.batch)
			.filter((entry) => entry.event === "error.occurred");
		expect(events.map((entry) => entry.properties.version)).toEqual(["0.0.0-test", "0.0.0-test", "0.176.7"]);
	});

	it("honors SIGNET_TELEMETRY_OPTOUT as a runtime opt-out", () => {
		expect(telemetryDisabledByEnv({})).toBe(false);
		expect(telemetryDisabledByEnv({ SIGNET_TELEMETRY_OPTOUT: "1" })).toBe(true);
		expect(telemetryDisabledByEnv({ SIGNET_TELEMETRY_OPTOUT: "true" })).toBe(true);
		expect(telemetryDisabledByEnv({ SIGNET_TELEMETRY_OPTOUT: "0" })).toBe(false);
	});

	it("tags development telemetry and marks its reported version", async () => {
		expect(telemetryDeployment({})).toBeUndefined();
		expect(telemetryDeployment({ SIGNET_TELEMETRY_ENV: "DEV" })).toBe("dev");
		expect(telemetryDeployment({ SIGNET_TELEMETRY_ENV: "production" })).toBeUndefined();
		expect(telemetryReportedVersion("0.176.8", "dev")).toBe("0.176.8-dev");
		expect(telemetryReportedVersion("0.176.8-dev", "dev")).toBe("0.176.8-dev");

		const collector = createTelemetryCollector(getDbAccessor(), TELEMETRY_CONFIG, "0.176.8", {
			env: { SIGNET_TELEMETRY_ENV: "dev" },
			telemetryLogPath: logPath,
		});
		collector.record("daemon.started", { version: "0.176.8", platform: process.platform });
		await collector.flush();

		const batch = captured[0]?.body.batch ?? [];
		expect(batch).toHaveLength(2);
		for (const event of batch) {
			expect(event.properties.deployment).toBe("dev");
			expect(event.properties.$lib_version).toBe("0.176.8-dev");
		}
		expect(batch[0]?.properties.version).toBe("0.176.8-dev");
		expect(batch[1]?.properties.version).toBe("0.176.8-dev");

		const lines = readFileSync(logPath, "utf-8").trim().split("\n");
		for (const line of lines) {
			expect((JSON.parse(line) as { properties: { deployment: string } }).properties.deployment).toBe("dev");
		}
	});

	it("uses explicit bounded deployment metadata and keeps unknown as the fallback", async () => {
		expect(telemetryDeploymentRole(undefined, { SIGNET_TELEMETRY_ENV: "dev" })).toBe("development");
		expect(telemetryInstallChannel(undefined, { SIGNET_TELEMETRY_INSTALL_CHANNEL: "container" })).toBe("container");

		const collector = createTelemetryCollector(
			getDbAccessor(),
			{
				...TELEMETRY_CONFIG,
				deploymentRole: "service",
				installChannel: "container",
			},
			"0.176.8",
			{ telemetryLogPath: logPath },
		);
		collector.record("daemon.started", { version: "0.176.8", platform: process.platform });
		await collector.flush();

		const event = captured[0]?.body.batch.at(-1);
		expect(event?.properties.deploymentRole).toBe("service");
		expect(event?.properties.installChannel).toBe("container");

		const unknown = createTelemetryCollector(getDbAccessor(), TELEMETRY_CONFIG, "0.176.8", {
			env: {
				SIGNET_TELEMETRY_DEPLOYMENT_ROLE: "not-a-role",
				SIGNET_TELEMETRY_INSTALL_CHANNEL: "not-a-channel",
			},
		});
		unknown.record("daemon.heartbeat", { uptimeMs: 1 });
		await unknown.flush();
		const unknownEvent = captured.at(-1)?.body.batch.at(-1);
		expect(unknownEvent?.properties.deploymentRole).toBe("unknown");
		expect(unknownEvent?.properties.installChannel).toBe("unknown");

		const envRole = createTelemetryCollector(getDbAccessor(), TELEMETRY_CONFIG, "0.176.8", {
			env: { SIGNET_TELEMETRY_DEPLOYMENT_ROLE: "CI" },
		});
		envRole.record("daemon.heartbeat", { uptimeMs: 2 });
		await envRole.flush();
		expect(captured.at(-1)?.body.batch.at(-1)?.properties.deploymentRole).toBe("ci");
	});

	it("reports observed version transitions without calling them upgrades", async () => {
		const first = createTelemetryCollector(getDbAccessor(), TELEMETRY_CONFIG, "0.176.8");
		await first.flush();
		const second = createTelemetryCollector(getDbAccessor(), TELEMETRY_CONFIG, "0.176.9");
		await second.flush();

		const observed = (await second.query({ event: "version.observed" }))[0];
		expect(observed?.properties).toMatchObject({ from: "0.176.8", to: "0.176.9" });
		expect(await second.query({ event: "version.upgraded" })).toHaveLength(0);
	});

	it("keeps an observed prior version raw when the deployment marker changes", async () => {
		const first = createTelemetryCollector(getDbAccessor(), TELEMETRY_CONFIG, "0.176.8");
		await first.flush();
		const second = createTelemetryCollector(getDbAccessor(), TELEMETRY_CONFIG, "0.176.9", {
			env: { SIGNET_TELEMETRY_ENV: "dev" },
		});
		await second.flush();

		expect((await second.query({ event: "version.observed" }))[0]?.properties).toMatchObject({
			from: "0.176.8",
			to: "0.176.9-dev",
		});
	});

	it("marks both sides of development upgrade events", async () => {
		const collector = createTelemetryCollector(getDbAccessor(), TELEMETRY_CONFIG, "0.176.8", {
			env: { SIGNET_TELEMETRY_ENV: "dev" },
		});
		collector.record("version.upgraded", { from: "0.176.6", to: "0.176.8" });
		await collector.flush();
		const [event] = await collector.query({ event: "version.upgraded" });
		expect(event?.properties.from).toBe("0.176.6-dev");
		expect(event?.properties.to).toBe("0.176.8-dev");
	});

	it("backs off after three consecutive PostHog failures", () => {
		expect(nextFlushIntervalMs(60000, 0)).toBe(60000);
		expect(nextFlushIntervalMs(60000, 2)).toBe(60000);
		expect(nextFlushIntervalMs(60000, 3)).toBe(300000);
		expect(nextFlushIntervalMs(60000, 9)).toBe(300000);
	});

	it("waits for startup delivery state before sending during backoff", async () => {
		let releaseReads: (() => void) | undefined;
		const readsReleased = new Promise<void>((resolve) => {
			releaseReads = resolve;
		});
		let signalReadStarted: (() => void) | undefined;
		const deliveryStateReadStarted = new Promise<void>((resolve) => {
			signalReadStarted = resolve;
		});
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE telemetry_delivery_state SET consecutive_failures = 3, last_attempt_at = ? WHERE id = 1").run(
				now,
			);
		});

		const owner = delayOwnerReads(await getDbOwner(join(dir, "memory", "memories.db")), readsReleased, () =>
			signalReadStarted?.(),
		);
		const collector = createTelemetryCollector(
			getDbAccessor(),
			{ ...TELEMETRY_CONFIG, flushIntervalMs: 10 },
			"0.0.0-test",
			{ owner },
		);
		collector.record("daemon.heartbeat", { uptimeMs: 1 });
		collector.start();
		await deliveryStateReadStarted;
		await new Promise<void>((resolve) => setTimeout(resolve, 30));
		expect(captured).toHaveLength(0);
		const loadedAt = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE telemetry_delivery_state SET last_attempt_at = ? WHERE id = 1").run(loadedAt);
		});
		releaseReads?.();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		expect(captured).toHaveLength(0);
		await collector.discardPending?.();
	});

	it("parses SQLite CURRENT_TIMESTAMP as UTC regardless of host timezone", () => {
		expect(parseTelemetryTimestamp("2026-08-10 12:34:56")).toBe(Date.parse("2026-08-10T12:34:56.000Z"));
	});

	it("persists delivery health and retries failed events with stable insert ids", async () => {
		fetchStatus = 503;
		const collector = makeCollector();
		collector.record("daemon.heartbeat", { uptimeMs: 1 });
		await collector.flush();

		const failedHealth = collector.deliveryHealth();
		expect(failedHealth.status).toBe("degraded");
		expect(failedHealth.queuedUnsentEventCount).toBeGreaterThan(0);
		expect(failedHealth.recentDeliveryFailureCount).toBe(1);
		expect(failedHealth.backoffActive).toBe(false);
		const firstIds = captured[0]?.body.batch.map((event) => event.properties.$insert_id);
		expect(firstIds?.every((id) => typeof id === "string")).toBe(true);
		const attempts = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare("SELECT delivery_attempts, last_failure_code FROM telemetry_events WHERE event = ?")
					.all("daemon.heartbeat") as Array<{
					readonly delivery_attempts: number;
					readonly last_failure_code: string;
				}>,
		);
		expect(attempts[0]).toMatchObject({ delivery_attempts: 1, last_failure_code: "http" });

		fetchStatus = 200;
		await collector.flush();
		expect(captured[1]?.body.batch.map((event) => event.properties.$insert_id)).toEqual(firstIds);
		expect(collector.deliveryHealth().queuedUnsentEventCount).toBe(0);
		expect(collector.deliveryHealth().lastSuccessfulDeliveryAgeSec).not.toBeNull();
	});

	it("emits a bounded local health event without exposing delivery secrets", async () => {
		const collector = createTelemetryCollector(getDbAccessor(), TELEMETRY_CONFIG, "0.0.0-test", {
			telemetryLogPath: logPath,
		});
		collector.record("daemon.heartbeat", { uptimeMs: 1 });
		await collector.stop();

		const health = (await collector.query({ event: "telemetry.health" }))[0];
		expect(health).toBeDefined();
		expect(health?.properties).toMatchObject({
			queuedUnsentEventCount: 2,
			deliveryConfigured: true,
		});
		expect(health?.properties).not.toHaveProperty("posthogApiKey");
		expect(health?.properties).not.toHaveProperty("posthogHost");
		expect(health?.properties).not.toHaveProperty("installId");
		expect(readFileSync(logPath, "utf-8")).toContain('"event":"telemetry.health"');
	});

	it("drains events recorded during an in-flight flush before stopping", async () => {
		let releaseFetch: (() => void) | undefined;
		const fetchBlocked = new Promise<void>((resolve) => {
			releaseFetch = resolve;
		});
		globalThis.fetch = (async () => {
			await fetchBlocked;
			return new Response("1", { status: 200 });
		}) as unknown as typeof fetch;

		const collector = makeCollector();
		collector.record("daemon.heartbeat", { uptimeMs: 1 });
		const firstFlush = collector.flush();
		collector.record("daemon.heartbeat", { uptimeMs: 2 });
		releaseFetch?.();
		await firstFlush;
		await collector.stop();

		expect(
			getDbAccessor().withReadDb(
				(db) =>
					db.prepare("SELECT COUNT(*) AS count FROM telemetry_events WHERE event = 'daemon.heartbeat'").get() as {
						readonly count: number;
					},
			).count,
		).toBe(2);
	});

	it("finds the last daemon event without reading every daemon event", async () => {
		getDbAccessor().withWriteTx((db) => {
			const insert = db.prepare(
				"INSERT INTO telemetry_events (id, event, timestamp, properties, sent_to_posthog, created_at, source) VALUES (?, ?, ?, '{}', 1, ?, ?)",
			);
			for (const [event, timestamp, source] of [
				["daemon.heartbeat", "2026-01-01T00:00:00.000Z", "daemon"],
				["daemon.heartbeat", "2026-01-02T00:00:00.000Z", "daemon"],
				["telemetry.health", "2026-01-03T00:00:00.000Z", "daemon"],
				["cli.command", "2026-01-04T00:00:00.000Z", "cli"],
			])
				insert.run(timestamp, event, timestamp, timestamp, source);
		});
		const base = await getDbOwner(join(dir, "memory", "memories.db"));
		const { promise, resolve } = Promise.withResolvers<string>();
		const owner = new Proxy(base, {
			get(target, property, receiver) {
				if (property !== "submit") return Reflect.get(target, property, receiver);
				return <Result>(
					request: Parameters<DbOwnerClient["submit"]>[0],
					options: Parameters<DbOwnerClient["submit"]>[1],
				) => {
					if (request.kind === "query" && options.operation === "telemetry.queue.refresh")
						resolve(request.statement.sql);
					return target.submit<Result>(request, options);
				};
			},
		});
		const collector = createTelemetryCollector(getDbAccessor(), TELEMETRY_CONFIG, "0.0.0-test", { owner });
		const sql = await promise;
		const { row, plan } = getDbAccessor().withReadDb((db) => ({
			row: db.prepare(sql).get(),
			plan: db
				.prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
				.all()
				.map((step) => step.detail),
		}));
		await collector.discardPending?.();

		expect(row).toMatchObject({ lastTimestamp: "2026-01-02T00:00:00.000Z" });
		expect(plan).toContain("SCAN telemetry_events USING INDEX idx_telemetry_events_timestamp");
		expect(plan.filter((step) => step.endsWith("(source=?)") || step.includes("TEMP B-TREE"))).toEqual([]);
	});

	it("finds claimed events without reading sent events", async () => {
		installFetchMock();
		const base = await getDbOwner(join(dir, "memory", "memories.db"));
		const seen = new Map<string, string[]>();
		const refused = ["telemetry.delivery.mark-sent", "telemetry.delivery.release-claim"];
		const owner = new Proxy(base, {
			get(target, property, receiver) {
				if (property !== "submit") return Reflect.get(target, property, receiver);
				return <Result>(
					request: Parameters<DbOwnerClient["submit"]>[0],
					options: Parameters<DbOwnerClient["submit"]>[1],
				) => {
					if (request.kind === "transaction" && options.operation.startsWith("telemetry.delivery."))
						seen.set(
							options.operation,
							request.transaction.statements.map((statement) => statement.sql),
						);
					if (refused.includes(options.operation)) throw new Error("refused");
					return target.submit<Result>(request, options);
				};
			},
		});
		const collector = createTelemetryCollector(getDbAccessor(), TELEMETRY_CONFIG, "0.0.0-test", { owner });
		for (const status of [200, 503]) {
			fetchStatus = status;
			collector.record("daemon.heartbeat", { uptimeMs: 1 });
			await collector.flush();
		}
		fetchStatus = 200;
		await collector.stop();

		expect([...seen.keys()].sort()).toEqual([
			"telemetry.delivery.claim-unsent",
			"telemetry.delivery.mark-sent",
			"telemetry.delivery.mark-sent-fallback",
			"telemetry.delivery.release-claim",
			"telemetry.delivery.release-claim-fallback",
		]);
		const byToken = [...seen.values()].flat().filter((sql) => /WHERE claim_token = \?/.test(sql));
		expect(byToken).toHaveLength(5);
		const plans = getDbAccessor().withReadDb((db) =>
			byToken.map((sql) =>
				db
					.prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
					.all()
					.map((step) => step.detail)
					.join("; "),
			),
		);
		for (const plan of plans) expect(plan).toContain("USING INDEX idx_telemetry_events_unsent (sent_to_posthog=?)");
	});

	it("retains old unsent events during retention pruning", async () => {
		const old = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString();
		getDbAccessor().withWriteTx((w) => {
			w.prepare(
				"INSERT INTO telemetry_events (id, event, timestamp, properties, sent_to_posthog, created_at) VALUES (?, ?, ?, ?, 0, ?)",
			).run("old-unsent", "daemon.heartbeat", old, "{}", old);
		});
		const collector = createTelemetryCollector(
			getDbAccessor(),
			{ ...TELEMETRY_CONFIG, posthogHost: "", posthogApiKey: "" },
			"0.0.0-test",
		);
		for (let i = 0; i < 10; i++) await collector.flush();
		const row = getDbAccessor().withReadDb((db) =>
			db.prepare("SELECT id FROM telemetry_events WHERE id = ?").get("old-unsent"),
		);
		expect(row).toBeDefined();
	});

	it("prunes events older than the retention window", async () => {
		const old = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString();
		getDbAccessor().withWriteTx((w) => {
			w.prepare(
				"INSERT INTO telemetry_events (id, event, timestamp, properties, sent_to_posthog, created_at) VALUES (?, ?, ?, ?, 1, ?)",
			).run("old-1", "daemon.heartbeat", old, "{}", old);
		});

		const collector = makeCollector();
		collector.record("daemon.heartbeat", { uptimeMs: 1 });
		for (let i = 0; i < 10; i++) {
			await collector.flush();
		}

		const rows = getDbAccessor().withReadDb(
			(db) => db.prepare("SELECT id FROM telemetry_events").all() as Array<{ readonly id: string }>,
		);
		expect(rows.map((r) => r.id)).not.toContain("old-1");
		expect(rows.length).toBe(2);
	});
});

describe("telemetry lifecycle events (issue #1026 Phase 2)", () => {
	it("declares the Phase-2 lifecycle event types", () => {
		for (const event of [
			"daemon.started",
			"daemon.previous_exit",
			"command.invoked",
			"error.occurred",
			"version.upgraded",
		]) {
			expect(TELEMETRY_EVENTS).toContain(event);
		}
	});

	it("mirrors recorded events to the open JSONL log", async () => {
		const collector = createTelemetryCollector(
			fakeDbAccessor(),
			{
				posthogHost: "",
				posthogApiKey: "",
				flushIntervalMs: 60000,
				flushBatchSize: 50,
				retentionDays: 90,
				memorySearchQaEnabled: false,
			},
			"0.163.15",
			{ telemetryLogPath: logPath },
		);

		collector.record("daemon.started", { version: "0.163.15", platform: process.platform, uptimeMs: 0 });
		collector.record("command.invoked", { command: "status" });
		await collector.flush();

		expect(existsSync(logPath)).toBe(true);
		const lines = readFileSync(logPath, "utf-8").trim().split("\n");
		expect(lines).toHaveLength(3);
		const first = JSON.parse(lines[0]) as { event: string; properties: { version: string } };
		expect(first.event).toBe("install.activated");
		expect(first.properties.version).toBe("0.163.15");
		const second = JSON.parse(lines[1]) as { event: string; properties: { version: string } };
		expect(second.event).toBe("daemon.started");
		expect(second.properties.version).toBe("0.163.15");
		const third = JSON.parse(lines[2]) as { event: string; properties: { command: string } };
		expect(third.event).toBe("command.invoked");
		expect(third.properties.command).toBe("status");
	});

	it("persists wedge events to the local audit log before normal flush", async () => {
		const collector = createTelemetryCollector(
			fakeDbAccessor(),
			{
				posthogHost: "",
				posthogApiKey: "",
				flushIntervalMs: 60000,
				flushBatchSize: 50,
				retentionDays: 90,
				memorySearchQaEnabled: false,
			},
			"0.163.15",
			{ telemetryLogPath: logPath },
		);

		const before = existsSync(logPath) ? readFileSync(logPath, "utf-8") : "";
		collector.recordDeferred?.("error.occurred", { type: "EventLoopLag", lagMs: 900 });
		await collector.flush();
		const afterRecord = readFileSync(logPath, "utf-8");
		expect(afterRecord).not.toBe(before);
		expect(afterRecord).toContain('"event":"error.occurred"');
		expect(readFileSync(logPath, "utf-8")).toContain('"event":"error.occurred"');
	});

	it("writes queued JSONL events asynchronously in record order", async () => {
		const collector = createTelemetryCollector(fakeDbAccessor(), { ...TELEMETRY_CONFIG, posthogHost: "" }, "0.163.15", {
			telemetryLogPath: logPath,
		});
		collector.record("daemon.started", { marker: "first" });
		collector.record("command.invoked", { marker: "second" });
		collector.record("error.occurred", { marker: "third" });
		await collector.flush();

		const lines = readFileSync(logPath, "utf-8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { readonly properties: { readonly marker?: string } });
		expect(lines.map((line) => line.properties.marker).filter((marker) => marker)).toEqual([
			"first",
			"second",
			"third",
		]);
	});

	it("rotates the JSONL log at its size bound and retains only recent files", async () => {
		const collector = createTelemetryCollector(fakeDbAccessor(), { ...TELEMETRY_CONFIG, posthogHost: "" }, "0.163.15", {
			telemetryLogPath: logPath,
			telemetryLogMaxBytes: 500,
			telemetryLogMaxRotatedFiles: 2,
		});
		for (let i = 0; i < 8; i++) {
			collector.record("command.invoked", { marker: `event-${i}` });
		}
		await collector.flush();

		const files = readdirSync(join(dir, ".daemon", "telemetry")).filter((file) => file.endsWith(".jsonl"));
		const rotated = files.filter((file) => file !== "events.jsonl");
		expect(rotated.length).toBeLessThanOrEqual(2);
		expect(files).toContain("events.jsonl");
		expect(readFileSync(logPath, "utf-8")).toContain('"marker":"event-7"');
		expect(TELEMETRY_LOG_MAX_BYTES).toBeGreaterThan(0);
		expect(TELEMETRY_LOG_MAX_ROTATED_FILES).toBeGreaterThan(0);
	});

	it("removes rotated JSONL files outside the retention window", async () => {
		const telemetryDir = join(dir, ".daemon", "telemetry");
		mkdirSync(telemetryDir, { recursive: true });
		const oldPath = join(telemetryDir, "events.older.jsonl");
		const recentPath = join(telemetryDir, "events.recent.jsonl");
		await Bun.write(oldPath, "old\n");
		await Bun.write(recentPath, "recent\n");
		const oldTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1_000);
		utimesSync(oldPath, oldTime, oldTime);

		const collector = createTelemetryCollector(fakeDbAccessor(), { ...TELEMETRY_CONFIG, posthogHost: "" }, "0.163.15", {
			telemetryLogPath: logPath,
			telemetryLogRetentionDays: 1,
		});
		collector.record("daemon.started", { marker: "cleanup" });
		await collector.flush();

		expect(existsSync(oldPath)).toBe(false);
		expect(existsSync(recentPath)).toBe(true);
	});

	it("counts JSONL events dropped when rotation fails without breaking the hot path", async () => {
		const collector = createTelemetryCollector(
			fakeDbAccessor(),
			{
				posthogHost: "",
				posthogApiKey: "",
				flushIntervalMs: 60000,
				flushBatchSize: 50,
				retentionDays: 90,
				memorySearchQaEnabled: false,
			},
			"0.163.15",
			{
				telemetryLogPath: "/proc/self/stat",
				telemetryLogMaxBytes: 1,
			},
		);

		expect(() => collector.record("daemon.started", { version: "0.163.15" })).not.toThrow();
		await collector.flush();
		expect(collector.deliveryHealth().droppedEventCount).toBeGreaterThan(0);
	});

	it("does not write a log when telemetryLogPath is omitted", () => {
		const collector = createTelemetryCollector(
			fakeDbAccessor(),
			{
				posthogHost: "",
				posthogApiKey: "",
				flushIntervalMs: 60000,
				flushBatchSize: 50,
				retentionDays: 90,
				memorySearchQaEnabled: false,
			},
			"0.163.15",
		);
		collector.record("daemon.started", { version: "0.163.15" });
		expect(existsSync(logPath)).toBe(false);
	});

	it("counts JSONL events dropped when log preparation fails without breaking the hot path", async () => {
		const collector = createTelemetryCollector(
			fakeDbAccessor(),
			{
				posthogHost: "",
				posthogApiKey: "",
				flushIntervalMs: 60000,
				flushBatchSize: 50,
				retentionDays: 90,
				memorySearchQaEnabled: false,
			},
			"0.163.15",
			{ telemetryLogPath: "/dev/full" },
		);

		expect(() => collector.record("daemon.started", { version: "0.163.15" })).not.toThrow();
		await collector.flush();
		expect(collector.deliveryHealth().droppedEventCount).toBeGreaterThan(0);
	});
});

describe("session economics (issue #1201)", () => {
	it("aggregates embedding and LLM spend into the matching session end", async () => {
		const collector = makeCollector();
		collector.record("session.start", { sessionHash: "session-1" });
		collector.record("llm.generate", {
			sessionHash: "session-1",
			inputTokens: 100,
			outputTokens: 20,
			cacheReadTokens: 10,
			cacheCreationTokens: 5,
			totalCost: 0.5,
			accountingProvenance: "provider_reported",
		});
		collector.record("pipeline.embedding", {
			sessionHash: "session-1",
			tokens: 2_000_000,
			cost: 0.04,
			accountingProvenance: "configured_rate",
		});
		collector.record("session.end", { sessionHash: "session-1" });
		await collector.flush();

		const end = (await collector.query({ event: "session.end" }))[0];
		expect(end?.properties.tokensInput).toBe(2_000_100);
		expect(end?.properties.tokensOutput).toBe(20);
		expect(end?.properties.tokensCacheRead).toBe(10);
		expect(end?.properties.tokensCacheWrite).toBe(5);
		expect(end?.properties.cost).toBe(0.54);
		expect(end?.properties.accountingProvenance).toBe("mixed");
	});

	it("recovers from a missing session-end key without poisoning later sessions", async () => {
		const collector = makeCollector();
		collector.record("session.start", { sessionHash: "session-a" });
		collector.record("llm.generate", { inputTokens: 100, totalCost: 0.5 });
		collector.record("session.end", {});
		collector.record("session.start", { sessionHash: "session-c" });
		collector.record("llm.generate", { inputTokens: 200, totalCost: 1 });
		collector.record("session.end", { sessionHash: "session-c" });
		await collector.flush();

		const ends = await collector.query({ event: "session.end" });
		const sessionA = ends.find((event) => event.properties.tokensInput === 100);
		const sessionC = ends.find((event) => event.properties.tokensInput === 200);
		expect(sessionA?.properties.cost).toBe(0.5);
		expect(sessionC?.properties.cost).toBe(1);
	});

	it("reopens the accumulator for a resumed session", async () => {
		const collector = makeCollector();
		collector.record("session.start", { sessionHash: "session-1" });
		collector.record("llm.generate", { inputTokens: 100, totalCost: 0.5 });
		collector.record("session.end", { sessionHash: "session-1" });
		collector.reopenSession("session-1");
		collector.record("llm.generate", { inputTokens: 300, totalCost: 1.5 });
		collector.record("session.end", { sessionHash: "session-1" });
		await collector.flush();

		const ends = await collector.query({ event: "session.end" });
		const first = ends.find((event) => event.properties.tokensInput === 100);
		const resumed = ends.find((event) => event.properties.tokensInput === 300);
		expect(first?.properties.tokensInput).toBe(100);
		expect(resumed?.properties.tokensInput).toBe(300);
		expect(resumed?.properties.cost).toBe(1.5);
	});
});
