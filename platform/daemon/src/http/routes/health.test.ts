import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import {
	MAX_READ_CONNECTIONS,
	closeDbAccessor,
	getDbAccessor,
	initDbAccessor,
	initDbAccessorLite,
} from "../../db/owner/accessor";
import { createDbOwnerClient, type DbOwnerClient, type DbOwnerHealth } from "../../db/owner/client";
import type { QueueHealth } from "../../telemetry/diagnostics/diagnostics";
import { EMPTY_QUEUE_COUNTS } from "../../telemetry/diagnostics/queue";
import { publishDatabaseIntegrityStatus, resetGlobalIntegrityLatch } from "../../db/integrity/integrity";
import {
	closeRegisteredDbOwnerMaintenance,
	createDbOwnerMaintenance,
	registerDbOwnerMaintenance,
} from "../../db/maintenance/maintenance";
import { getEventLoopLiveness, resetDbObservability } from "../../db/observability/observability";
import { startEventLoopMonitor, stopResourceMonitors } from "../../telemetry/pressure/resource-monitor";
import { resetPressureState } from "../../telemetry/pressure/system-pressure";
import { mountHealthRoutes } from "./health";
import { loadMemoryConfig } from "../../config/memory-config";
import { setDreamingWorker } from "../../workers";
import { startDreamingWorker } from "../../dreaming/passes/worker";

let dir = "";
let savedSignetPath: string | undefined;

function makeApp(): Hono {
	const app = new Hono();
	mountHealthRoutes(app);
	return app;
}

function makeOwnerHealth(generation: number): DbOwnerHealth {
	const lane = {
		state: "ready",
		pid: 123,
		generation,
		queuedJobs: 0,
		activeJobId: null,
		activeWorkloadClass: null,
		foregroundQueuedJobs: 0,
		maintenanceQueuedJobs: 0,
		foregroundOldestAgeMs: null,
		maintenanceOldestAgeMs: null,
		lastError: null,
	} as const;
	return {
		...lane,
		initialization: "ready",
		lastMeasuredAtMs: Date.now(),
		databaseReady: true,
		lanes: { read: lane, write: lane, maintenance: lane },
	};
}

function makeQueueHealth(): QueueHealth {
	return {
		score: 1,
		status: "healthy",
		depth: 0,
		oldestAgeSec: 0,
		deadRate: 0,
		leaseAnomalies: 0,
		memory: EMPTY_QUEUE_COUNTS,
		summary: EMPTY_QUEUE_COUNTS,
		oldestDeadSummaryJob: null,
		oldestDeadMemoryJob: null,
	};
}

function makeOwner(getHealth: () => DbOwnerHealth, migrationsOk = true, queueHealth = makeQueueHealth): DbOwnerClient {
	return {
		health: getHealth,
		submit: (request: { readonly kind?: string }) => ({
			job: { enqueuedAt: Date.now() },
			result: Promise.resolve(
				request.kind === "health_ready"
					? { migrationsOk, queueHealth: queueHealth() }
					: request.kind === "embedding_migration_progress"
						? null
						: { value: 1 },
			),
			cancel: () => {},
		}),
	} as unknown as DbOwnerClient;
}

beforeEach(async () => {
	await closeRegisteredDbOwnerMaintenance();
	stopResourceMonitors();
	await closeDbAccessor();
	dir = mkdtempSync(join(tmpdir(), "signet-health-routes-"));
	savedSignetPath = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = dir;
	writeFileSync(join(dir, "agent.yaml"), "embedding:\n  provider: none\n");
	initDbAccessor(join(dir, "memory", "memories.db"));
	resetDbObservability();
});

afterEach(async () => {
	stopResourceMonitors();
	resetPressureState();
	resetDbObservability();
	await closeRegisteredDbOwnerMaintenance();
	await closeDbAccessor();
	if (savedSignetPath === undefined) {
		delete process.env.SIGNET_PATH;
	} else {
		process.env.SIGNET_PATH = savedSignetPath;
	}
	rmSync(dir, { recursive: true, force: true });
});

describe("GET /health owner diagnostics", () => {
	test("reports Dreaming registration independently of database readiness and active passes", async () => {
		const owner = makeOwner(() => makeOwnerHealth(1));
		registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: join(dir, "memory", "memories.db"), owner }));
		const app = makeApp();
		const health = async () => (await app.request("/health")).json();
		expect(await health()).toMatchObject({ db: true, workers: { dreaming: { registered: false } } });
		const worker = startDreamingWorker(getDbAccessor(), loadMemoryConfig(dir).dreaming, dir, "default", {
			enabled: () => false,
		});
		try {
			setDreamingWorker(worker);
			expect(worker.running).toBe(false);
			expect(await health()).toMatchObject({ db: true, workers: { dreaming: { registered: true } } });
		} finally {
			worker.stop();
			setDreamingWorker(null);
		}
		expect(await health()).toMatchObject({ db: true, workers: { dreaming: { registered: false } } });
	});

	for (const measuredAt of [null, 1]) {
		test(`reports stale owner liveness without probing: ${measuredAt}`, async () => {
			const owner = makeOwner(() => ({ ...makeOwnerHealth(1), lastMeasuredAtMs: measuredAt }));
			registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: join(dir, "memory", "memories.db"), owner }));
			const response = await makeApp().request("http://localhost/health");
			const body: unknown = await response.json();
			expect(body).toMatchObject({
				status: "degraded",
				db: false,
				dbOwnerLiveness: {
					checkedAtMs: measuredAt,
					stale: true,
					ageMs: measuredAt === null ? null : expect.any(Number),
				},
			});
		});
	}

	test("health answers without waiting for active maintenance", async () => {
		await closeDbAccessor();
		const owner = createDbOwnerClient({ dbPath: join(dir, "memory", "memories.db") });
		await owner.start();
		await owner.initialize(dir);
		initDbAccessorLite(
			join(dir, "memory", "memories.db"),
			"builtin:sqlite-vec",
			() => owner.health(),
			() => {},
		);
		registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: join(dir, "memory", "memories.db"), owner }));
		expect(
			await owner.submit({ kind: "database_probe" }, { operation: "health.probe-test", lane: "read", deadlineMs: 1000 })
				.result,
		).toEqual({ "1": 1 });
		let activeFinished = false;
		const active = owner.submit(
			{ kind: "sleep", durationMs: 100 },
			{ operation: "maintenance.active-health-test", lane: "maintenance", deadlineMs: 1000 },
		);
		void active.result.then(() => {
			activeFinished = true;
		});
		while (owner.health().activeJobId !== active.job.id) await Bun.sleep(1);
		let maintenanceFinished = false;
		const queued = owner
			.submit(
				{ kind: "sleep", durationMs: 300 },
				{ operation: "maintenance.queued-health-test", lane: "maintenance", deadlineMs: 1000 },
			)
			.result.then(() => {
				maintenanceFinished = true;
			});
		const response = await makeApp().request("http://localhost/health");
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ db: true });
		expect(maintenanceFinished).toBe(false);
		expect(activeFinished).toBe(false);
		await Promise.all([active.result, queued]);
	});

	test("reports a missing configured workspace as degraded", async () => {
		const missingPath = join(dir, "moved-workspace");
		process.env.SIGNET_PATH = missingPath;

		const app = makeApp();
		const health = await app.request("http://localhost/health");
		expect(health.status).toBe(200);
		const healthBody = (await health.json()) as {
			status: string;
			workspace: { status: string; path: string; reasons: string[] };
		};
		expect(healthBody.status).toBe("degraded");
		expect(healthBody.workspace.status).toBe("missing");
		expect(healthBody.workspace.path).toBe(missingPath);
		expect(healthBody.workspace.reasons).toContain("configured workspace directory is missing");

		const ready = await app.request("http://localhost/health/ready");
		expect(ready.status).toBe(503);
		const readyBody = (await ready.json()) as { checks: { workspace: { status: string } }; reasons: string[] };
		expect(readyBody.checks.workspace.status).toBe("missing");
		expect(readyBody.reasons).toContain("configured workspace directory is missing");
	});

	test("exposes bounded per-lane owner queue and age metrics from the maintenance authority", async () => {
		const lane = {
			...makeOwnerHealth(4),
			queuedJobs: 2,
			activeJobId: "db-owner-123-1",
			activeWorkloadClass: "maintenance",
			foregroundQueuedJobs: 1,
			maintenanceQueuedJobs: 1,
			foregroundOldestAgeMs: 12,
			maintenanceOldestAgeMs: 34,
		};
		const ownerHealth = {
			...lane,
			lanes: { read: lane, write: lane, maintenance: lane },
		} as DbOwnerHealth;
		registerDbOwnerMaintenance(
			createDbOwnerMaintenance({
				dbPath: join(dir, "memory", "memories.db"),
				owner: makeOwner(() => ownerHealth),
			}),
		);

		const res = await makeApp().request("http://localhost/health");
		expect(res.status).toBe(200);
		const body = (await res.json()) as { dbOwner: DbOwnerHealth };
		expect(body.dbOwner.queuedJobs).toBe(2);
		expect(body.dbOwner.foregroundOldestAgeMs).toBe(12);
		expect(body.dbOwner.maintenanceOldestAgeMs).toBe(34);
		if (body.dbOwner.lanes === undefined) throw new Error("owner lanes missing from /health");
		expect(body.dbOwner.lanes.read.maintenanceQueuedJobs).toBe(1);
		expect(body.dbOwner.lanes.maintenance.foregroundQueuedJobs).toBe(1);
	});

	test("uses one owner-health snapshot for dbOwner and databaseIntegrity", async () => {
		let healthCalls = 0;
		const owner = makeOwner(() => {
			healthCalls += 1;
			return healthCalls === 1 ? makeOwnerHealth(1) : healthCalls === 2 ? makeOwnerHealth(2) : makeOwnerHealth(3);
		});
		resetGlobalIntegrityLatch();
		publishDatabaseIntegrityStatus("healthy", [], owner);
		registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: join(dir, "memory", "memories.db"), owner }));

		const response = await makeApp().request("http://localhost/health");
		const body = (await response.json()) as {
			dbOwner: DbOwnerHealth;
			databaseIntegrity: { ownerState: string | null; ownerGeneration: number | null };
		};
		expect(body.dbOwner.generation).toBe(2);
		expect(body.databaseIntegrity.ownerState).toBe(body.dbOwner.state);
		expect(body.databaseIntegrity.ownerGeneration).toBe(body.dbOwner.generation);
		expect(healthCalls).toBe(2);
	});

	test("clears cached owner fields when no maintenance authority is registered", async () => {
		const owner = makeOwner(() => makeOwnerHealth(3));
		resetGlobalIntegrityLatch();
		publishDatabaseIntegrityStatus("healthy", [], owner);

		const response = await makeApp().request("http://localhost/health");
		const body = (await response.json()) as {
			status: string;
			dbOwner: DbOwnerHealth | null;
			databaseIntegrity: { ownerState: string | null; ownerGeneration: number | null };
		};
		expect(body.status).toBe("degraded");
		expect(body.dbOwner).toBeNull();
		expect(body.databaseIntegrity.ownerState).toBeNull();
		expect(body.databaseIntegrity.ownerGeneration).toBeNull();
	});

	test("does not fall back to the accessor while owner maintenance closes", async () => {
		let releaseClose: (() => void) | undefined;
		const closeGate = new Promise<void>((resolve) => {
			releaseClose = resolve;
		});
		const owner = makeOwner(() => makeOwnerHealth(4));
		const base = createDbOwnerMaintenance({ dbPath: join(dir, "memory", "memories.db"), owner });
		registerDbOwnerMaintenance({
			...base,
			close: async (): Promise<void> => await closeGate,
		});
		const closing = closeRegisteredDbOwnerMaintenance();

		const healthResponse = await makeApp().request("http://localhost/health");
		const healthBody = (await healthResponse.json()) as {
			status: string;
			db: boolean;
			dbOwner: DbOwnerHealth | null;
		};
		expect(healthBody.status).toBe("degraded");
		expect(healthBody.db).toBe(false);
		expect(healthBody.dbOwner).toBeNull();

		const readyResponse = await makeApp().request("http://localhost/health/ready");
		const readyBody = (await readyResponse.json()) as { status: string; reasons: string[] };
		expect(readyResponse.status).toBe(503);
		expect(readyBody.status).toBe("not_ready");
		expect(readyBody.reasons).toContain("database owner maintenance is closing");

		releaseClose?.();
		await closing;
	});
});

describe("GET /health/live", () => {
	test("returns 200 with liveness fields when subsystems are healthy", async () => {
		const app = makeApp();
		const res = await app.request("http://localhost/health/live");

		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.status).toBe("healthy");
		expect(typeof body.uptime).toBe("number");
		expect(typeof body.pid).toBe("number");
		expect(typeof body.version).toBe("string");
		expect(body.shuttingDown).toBe(false);
		const eventLoop = body.eventLoop as Record<string, unknown>;
		expect(eventLoop.status).toBe("ok");
		expect(typeof eventLoop.stallSeconds).toBe("number");
	});

	test("stays 200 even when the database is unavailable", async () => {
		await closeDbAccessor();

		const app = makeApp();
		const res = await app.request("http://localhost/health/live");

		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.status).toBe("healthy");
		expect(typeof body.uptime).toBe("number");
		expect(typeof body.pid).toBe("number");
		expect(typeof body.version).toBe("string");
	});

	test("stays responsive while the read lease pool is saturated", async () => {
		const sync = getDbAccessor() as unknown as {
			withReadDb<T>(fn: (db: import("../../db/owner/accessor").ReadDb) => T): T;
		};
		const app = makeApp();
		let livePromise: Promise<Response> | null = null;
		const acquireNestedReads = (remaining: number): void => {
			if (remaining === 0) {
				livePromise = Promise.resolve(app.request("http://localhost/health/live"));
				return;
			}
			sync.withReadDb(() => acquireNestedReads(remaining - 1));
		};
		acquireNestedReads(MAX_READ_CONNECTIONS);
		const pending = livePromise;
		if (pending === null) throw new Error("liveness request was not started");

		const liveResponse = await pending;
		expect(liveResponse.status).toBe(200);
		expect(getDbAccessor().getReadPressure?.().activeLeases).toBe(0);
	});

	test("latches a late heartbeat for a queued real-server /health/live request", async () => {
		startEventLoopMonitor(50);
		await Bun.sleep(80);

		const app = makeApp();
		app.get("/block-loop", (c) => {
			const startedAt = Date.now();
			while (Date.now() - startedAt < 2_100) {}
			return c.json({ blocked: true });
		});

		const server = Bun.serve({ port: 0, fetch: app.fetch });
		const liveClient = Bun.spawn(
			[
				process.execPath,
				"-e",
				[
					'const { connect } = require("node:net");',
					"const target = new URL(process.argv[1]);",
					"const eol = String.fromCharCode(13, 10);",
					"function request(path) { return new Promise((resolve, reject) => {",
					'let response = "";',
					"const socket = connect({ host: target.hostname, port: Number(target.port) }, () => {",
					'socket.write("GET " + path + " HTTP/1.1" + eol + "Host: " + target.hostname + eol + "Connection: close" + eol + eol);',
					"});",
					'socket.on("data", (chunk) => { response += chunk.toString(); });',
					'socket.on("end", () => resolve(response.split("\\r\\n\\r\\n")[1] ?? ""));',
					'socket.on("error", reject);',
					"}); }",
					'const blocked = request("/block-loop");',
					"await new Promise((resolve) => setTimeout(resolve, 100));",
					'const live = request("/health/live");',
					"await blocked;",
					"console.log(await live);",
				].join(" "),
				`http://127.0.0.1:${server.port}/health/live`,
			],
			{ stdout: "pipe", stderr: "pipe" },
		);

		try {
			const output = await new Response(liveClient.stdout).text();
			expect(await liveClient.exited).toBe(0);
			const body = JSON.parse(output.trim()) as {
				eventLoop: { status: string; stallMs: number; lagP95Ms: number | null };
			};
			expect(["degraded", "wedged"]).toContain(body.eventLoop.status);
			expect(body.eventLoop.stallMs).toBeGreaterThan(0);
			const deadline = Date.now() + 2_000;
			while ((getEventLoopLiveness().lagP95Ms ?? 0) <= 0 && Date.now() < deadline) await Bun.sleep(10);
			expect(getEventLoopLiveness().lagP95Ms).toBeGreaterThan(0);
		} finally {
			if (!liveClient.killed) liveClient.kill();
			server.stop(true);
		}
	});
});

describe("GET /health/ready", () => {
	test("organization readiness does not expose hidden queue counts, ids, errors, or threshold changes", async () => {
		await initTestDbAccessor(join(dir, "memory", "memories.db"));
		const { readOrganization } = await import("../../auth/organization-store");
		const organization = await readOrganization();
		let hidden = false;
		const owner = makeOwner(
			() => makeOwnerHealth(1),
			true,
			() =>
				hidden
					? {
							...makeQueueHealth(),
							depth: 100_000,
							deadRate: 1,
							oldestAgeSec: 100_000,
							memory: { ...EMPTY_QUEUE_COUNTS, dead: 100_000, lastError: "hidden queue error" },
							oldestDeadMemoryJob: {
								id: "hidden-job",
								harness: "test",
								sessionKey: "hidden-session",
								createdAt: "2000",
								attempts: 5,
								error: "hidden queue error",
							},
						}
					: makeQueueHealth(),
		);
		registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: join(dir, "memory", "memories.db"), owner }));
		const app = new Hono();
		app.use("*", async (c, next) => {
			c.set("organization", organization);
			await next();
		});
		mountHealthRoutes(app);
		const before = await app.request("/health/ready");
		expect(before.status).toBe(200);
		const beforeBody = await before.json();
		hidden = true;
		const after = await app.request("/health/ready");
		expect(after.status).toBe(200);
		const afterBody = await after.json();
		expect(afterBody.checks.queue).toEqual(beforeBody.checks.queue);
		expect(afterBody.reasons).toEqual(beforeBody.reasons);
		expect(JSON.stringify(afterBody)).not.toContain("hidden");
		expect(afterBody.checks.embedding).not.toHaveProperty("migration");
	});

	test("returns 200 ready when the db is migrated and healthy", async () => {
		const owner = makeOwner(() => makeOwnerHealth(1));
		registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: join(dir, "memory", "memories.db"), owner }));
		const app = makeApp();
		const res = await app.request("http://localhost/health/ready");

		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			status: string;
			checks: Record<string, unknown>;
		};
		expect(body.status).toBe("ready");
		expect(body.checks).toBeDefined();
		expect(body.checks.db).toBe(true);
		expect(body.checks.migrations).toBe(true);
		expect("embedding" in body.checks).toBe(true);
		expect("inference" in body.checks).toBe(true);
		expect("queue" in body.checks).toBe(true);
	});

	test("returns 503 with a db reason when the database is unavailable", async () => {
		await closeDbAccessor();

		const app = makeApp();
		const res = await app.request("http://localhost/health/ready");

		expect(res.status).toBe(503);
		const body = (await res.json()) as { status: string; reasons: string[] };
		expect(body.status).toBe("not_ready");
		expect(Array.isArray(body.reasons)).toBe(true);
		expect(body.reasons.length).toBeGreaterThan(0);
		expect(body.reasons.every((r) => typeof r === "string")).toBe(true);
		expect(body.reasons.some((r) => /db|database/i.test(r))).toBe(true);
	});

	test("returns 503 with a migrations reason when migrations are pending", async () => {
		const owner = makeOwner(() => makeOwnerHealth(1), false);
		registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: join(dir, "memory", "memories.db"), owner }));
		const app = makeApp();
		const res = await app.request("http://localhost/health/ready");

		expect(res.status).toBe(503);
		const body = (await res.json()) as { status: string; reasons: string[] };
		expect(body.status).toBe("not_ready");
		expect(body.reasons.some((r) => /migration/i.test(r))).toBe(true);
	});

	test("failure responses use a non-2xx status and a string reasons array", async () => {
		await closeDbAccessor();

		const app = makeApp();
		const res = await app.request("http://localhost/health/ready");

		expect(res.status).toBeGreaterThanOrEqual(400);
		expect(res.status).toBeLessThan(600);
		const body = (await res.json()) as { reasons: unknown };
		expect(Array.isArray(body.reasons)).toBe(true);
		for (const reason of body.reasons as unknown[]) {
			expect(typeof reason).toBe("string");
		}
	});

	test("returns a structured 503 (not a 500) when loadMemoryConfig throws on a misconfigured agent.yaml", async () => {
		writeFileSync(
			join(dir, "agent.yaml"),
			"memory:\n  pipelineV2:\n    enabled: true\n    extraction:\n      provider: command\n",
		);

		const app = makeApp();
		const res = await app.request("http://localhost/health/ready");

		expect(res.status).toBe(503);
		const body = (await res.json()) as {
			status: string;
			reasons: string[];
			checks: { inference: { status: string } };
		};
		expect(body.status).toBe("not_ready");
		expect(Array.isArray(body.reasons)).toBe(true);
		expect(body.reasons.some((r) => /config unavailable/i.test(r))).toBe(true);
		expect(body.checks.inference.status).toBe("unknown");
	});
});

describe("GET /health (back-compat)", () => {
	test("returns 200 with db false within the SLA when read admission is saturated", async () => {
		const app = makeApp();
		const accessor = getDbAccessor();
		const original = accessor.withReadDbAsync;
		accessor.withReadDbAsync = async (fn, options) => {
			if (options?.operation === "health") {
				await Bun.sleep(options.timeoutMs ?? 10_000);
				throw new Error("simulated saturated read pool");
			}
			return original(fn, options);
		};
		const startedAt = performance.now();
		const res = await app.request("http://localhost/health", {
			signal: AbortSignal.timeout(900),
		});
		const elapsedMs = performance.now() - startedAt;
		accessor.withReadDbAsync = original;

		expect(res.status).toBe(200);
		expect(elapsedMs).toBeLessThan(900);
		const body = (await res.json()) as { db: boolean };
		expect(body.db).toBe(false);
	});

	test("legacy endpoint still responds", async () => {
		const app = makeApp();
		const res = await app.request("http://localhost/health");

		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(typeof body.uptime).toBe("number");
		expect(typeof body.pid).toBe("number");
		expect(typeof body.version).toBe("string");
		const dbWriter = body.dbWriter as Record<string, unknown>;
		expect(typeof dbWriter.queued).toBe("number");
		expect(typeof dbWriter.maxQueue).toBe("number");
		expect(dbWriter.oldestWaitMs === null || typeof dbWriter.oldestWaitMs === "number").toBe(true);
		expect(dbWriter.lastDurationMs === null || typeof dbWriter.lastDurationMs === "number").toBe(true);
		const dbReader = body.dbReader as Record<string, unknown>;
		expect(typeof dbReader.activeLeases).toBe("number");
		expect(typeof dbReader.maxConnections).toBe("number");
		expect(typeof dbReader.rejected).toBe("number");
		expect(typeof dbReader.syncRejected).toBe("number");
		const dbRuntime = body.dbRuntime as Record<string, unknown>;
		expect(dbRuntime.queue).toBeDefined();
		expect(dbRuntime.eventLoopLag).toBeDefined();
		const eventLoop = body.eventLoop as Record<string, unknown>;
		expect(["ok", "degraded", "wedged"]).toContain(String(eventLoop.status));
		expect(typeof eventLoop.stallSeconds).toBe("number");
		const resources = body.resources as Record<string, unknown>;
		expect(typeof resources.rss).toBe("number");
		expect(typeof resources.heapUsed).toBe("number");
		expect(resources.physicalFootprint === null || typeof resources.physicalFootprint === "number").toBe(true);
		expect(resources.peakPhysicalFootprint === null || typeof resources.peakPhysicalFootprint === "number").toBe(true);
	});
});

describe("GET /api/mode", () => {
	test("reports the local mode auth contract without any token (issue #1001)", async () => {
		const app = makeApp();
		const res = await app.request("/api/mode");
		expect(res.status).toBe(200);
		const body = (await res.json()) as { mode: string; requiresAuth: boolean };
		expect(body.mode).toBe("local");
		expect(body.requiresAuth).toBe(false);
	});

	test("is reachable without an Authorization header (auth-open)", async () => {
		const app = makeApp();
		const res = await app.request("/api/mode", { headers: {} });
		expect(res.status).toBe(200);
	});

	test("does not expose daemon internals beyond the documented shape", async () => {
		const app = makeApp();
		const res = await app.request("/api/mode");
		const body = (await res.json()) as Record<string, unknown>;
		expect(Object.keys(body).sort()).toEqual(["mode", "requiresAuth"]);
	});
});
