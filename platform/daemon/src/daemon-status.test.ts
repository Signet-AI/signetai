import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Hono } from "hono";
import { cleanupTestTempDir, createTestTempDir } from "./runtime/testing/test-temp-dir";
import { initTestDbAccessor } from "../test-support/joined-accessor";
import { createDbOwnerClient, type DbOwnerClient } from "./db/owner/client";

let app: Hono;
let dir = "";
let prev: string | undefined;
let countConnectorsActive: (connectors: readonly { readonly status: string }[]) => number;
const originalSpawn = Bun.spawn;
const originalWhich = Bun.which;

async function waitForMarker(path: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!existsSync(path) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
	expect(existsSync(path)).toBe(true);
}

function _streamFromString(value: string): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(value));
			controller.close();
		},
	});
}

describe("daemon status contract", () => {
	beforeAll(async () => {
		prev = process.env.SIGNET_PATH;
		dir = createTestTempDir("signet-daemon-status-");
		mkdirSync(join(dir, "memory"), { recursive: true });
		writeFileSync(
			join(dir, "agent.yaml"),
			`memory:
  pipelineV2:
    enabled: true
`,
		);
		process.env.SIGNET_PATH = dir;

		const daemon = await import("./daemon");
		const state = await import("./http/routes/state.js");
		await initTestDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
		state.reloadAuthState(dir);
		app = daemon.app;
		countConnectorsActive = daemon.countConnectorsActive;
	});

	afterAll(async () => {
		try {
			const { closeDbAccessor } = await import("./db/owner/accessor");
			const daemon = await import("./daemon");
			await daemon.stopDaemonRuntimeForTests();
			await closeDbAccessor();
		} catch {}
		if (prev === undefined) {
			Reflect.deleteProperty(process.env, "SIGNET_PATH");
		}
		if (prev !== undefined) process.env.SIGNET_PATH = prev;
		cleanupTestTempDir(dir);
	});

	afterEach(async () => {
		const { closeDbAccessor } = await import("./db/owner/accessor");
		await closeDbAccessor();
		await initTestDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
		Bun.spawn = originalSpawn;
		Bun.which = originalWhich;
		const provider = await import("./inference/router/provider");
		provider.configureLlmConcurrency(2);
	});

	it("keeps /health/live responsive while the DB owner is blocked (status genuinely contends, not dropped)", async () => {
		const { getDbAccessor } = await import("./db/owner/accessor");
		const accessor = getDbAccessor();
		const originalWithReadDbAsync = accessor.withReadDbAsync;
		let releaseOwner: (() => void) | undefined;
		const ownerStarted$ = new Promise<void>((resolve) => {
			releaseOwner = resolve;
		});
		let ownerBlocked = false;
		accessor.withReadDbAsync = async (fn, options) => {
			ownerBlocked = true;
			await ownerStarted$;
			return originalWithReadDbAsync(fn, options);
		};

		try {
			const statusStartedAt = performance.now();
			let statusLatencyMs = -1;
			const statusPromise = Promise.resolve(app.request("http://localhost/api/status")).then((response: Response) => {
				statusLatencyMs = performance.now() - statusStartedAt;
				expect(response.status).toBe(200);
				return response;
			});
			await new Promise<void>((resolve) => setTimeout(resolve, 50));
			expect(ownerBlocked).toBe(true);
			const pending = await Promise.race([
				statusPromise.then(() => "resolved"),
				new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 300)),
			]);
			expect(pending).toBe("pending");
			const healthStartedAt = performance.now();
			const healthResponse = await app.request("http://localhost/health/live");
			const healthLatencyMs = performance.now() - healthStartedAt;
			expect(healthResponse.status).toBe(200);
			expect(healthLatencyMs).toBeLessThan(1_000);
			releaseOwner?.();
			const res = await statusPromise;
			expect(res.status).toBe(200);
			expect(statusLatencyMs).toBeGreaterThanOrEqual(0);
			expect(statusLatencyMs).toBeLessThan(1_000);

			console.log(
				JSON.stringify({
					ownerBlockedDuringHealth: true,
					healthLiveLatencyMs: healthLatencyMs,
					statusLatencyAfterReleaseMs: statusLatencyMs,
				}),
			);
		} finally {
			releaseOwner?.();
			accessor.withReadDbAsync = originalWithReadDbAsync;
		}
	});

	it("exposes process memory metrics on /api/status", async () => {
		const res = await app.request("http://localhost/api/status");
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			resources?: {
				rss?: unknown;
				heapUsed?: unknown;
				physicalFootprint?: unknown;
				peakPhysicalFootprint?: unknown;
			};
		};
		expect(typeof body.resources?.rss).toBe("number");
		expect(typeof body.resources?.heapUsed).toBe("number");
		expect(body.resources?.physicalFootprint === null || typeof body.resources?.physicalFootprint === "number").toBe(
			true,
		);
		expect(
			body.resources?.peakPhysicalFootprint === null || typeof body.resources?.peakPhysicalFootprint === "number",
		).toBe(true);
	});

	it("reports agent-scoped workspace and ontology counts", async () => {
		const { getDbAccessor } = await import("./db/owner/accessor");
		const { closeRegisteredDbOwnerMaintenance, createDbOwnerMaintenance, registerDbOwnerMaintenance } = await import(
			"./db/maintenance/maintenance"
		);
		const { getDbOwnerForAccessor } = await import("./db/owner/runtime");
		const agentId = `status-test-${crypto.randomUUID()}`;
		const previousAgentId = process.env.SIGNET_AGENT_ID;
		let owner: DbOwnerClient | undefined;
		let maintenanceRegistered = false;
		process.env.SIGNET_AGENT_ID = agentId;
		const now = new Date().toISOString();
		try {
			owner = await getDbOwnerForAccessor(getDbAccessor());
			registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: join(dir, "memory", "memories.db"), owner }));
			maintenanceRegistered = true;
			await getDbAccessor().withWriteTxAsync(
				(db) => {
					for (const [id, scopedAgent, isDeleted] of [
						["status-memory", agentId, 0],
						["status-unassigned-memory", agentId, 0],
						["deleted-status-memory", agentId, 1],
						["other-memory", "other-agent", 0],
					] as const) {
						db.prepare(
							`INSERT INTO memories (id, content, type, agent_id, updated_by, created_at, updated_at, is_deleted)
					 VALUES (?, ?, 'fact', ?, 'test', ?, ?, ?)`,
						).run(id, id, scopedAgent, now, now, isDeleted);
					}
					for (const [key, scopedAgent] of [
						["status-session", agentId],
						["other-session", "other-agent"],
					]) {
						db.prepare(
							`INSERT INTO session_transcripts (session_key, content, agent_id, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?)`,
						).run(key, key, scopedAgent, now, now);
					}
					for (const [id, name, scopedAgent] of [
						["status-source", "Status Source", agentId],
						["status-target", "Status Target", agentId],
						["other-status-source", "Other Status Source", "other-agent"],
						["other-status-target", "Other Status Target", "other-agent"],
					]) {
						db.prepare(
							`INSERT INTO entities
					 (id, name, entity_type, canonical_name, mentions, agent_id, pinned, pinned_at, created_at, updated_at)
					 VALUES (?, ?, 'concept', ?, 1, ?, 0, NULL, ?, ?)`,
						).run(id, name, name.toLowerCase(), scopedAgent, now, now);
					}
					for (const memoryId of ["status-memory", "status-unassigned-memory"]) {
						db.prepare("INSERT INTO memory_entity_mentions (memory_id, entity_id) VALUES (?, ?)").run(
							memoryId,
							"status-source",
						);
					}
					db.prepare(
						`INSERT INTO entity_aspects (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
				 VALUES ('status-aspect', 'status-source', ?, 'overview', 'overview', 0.5, ?, ?)`,
					).run(agentId, now, now);
					db.prepare(
						`INSERT INTO entity_aspects (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
				 VALUES ('other-status-aspect', 'other-status-source', 'other-agent', 'overview', 'overview', 0.5, ?, ?)`,
					).run(now, now);
					db.prepare(
						`INSERT INTO entity_attributes
					(id, aspect_id, agent_id, kind, content, normalized_content, confidence, importance, memory_id, status, created_at, updated_at)
					VALUES ('status-claim', 'status-aspect', ?, 'claim', 'Status claim', 'status claim', 0.8, 0.5, 'status-memory', 'active', ?, ?)`,
					).run(agentId, now, now);
					db.prepare(
						`INSERT INTO entity_attributes
				 (id, aspect_id, agent_id, kind, content, normalized_content, confidence, importance, status, created_at, updated_at)
				 VALUES ('other-status-claim', 'other-status-aspect', 'other-agent', 'claim', 'Other claim', 'other claim', 0.8, 0.5, 'active', ?, ?)`,
					).run(now, now);
					db.prepare(
						`INSERT INTO entity_dependencies
				 (id, source_entity_id, target_entity_id, agent_id, dependency_type, strength, created_at, updated_at)
				 VALUES ('status-link', 'status-source', 'status-target', ?, 'depends_on', 0.8, ?, ?)`,
					).run(agentId, now, now);
					db.prepare(
						`INSERT INTO entity_dependencies
				 (id, source_entity_id, target_entity_id, agent_id, dependency_type, strength, created_at, updated_at)
				 VALUES ('other-status-link', 'other-status-source', 'other-status-target', 'other-agent', 'depends_on', 0.8, ?, ?)`,
					).run(now, now);
				},
				{ operation: "test.status-workspace.seed" },
			);

			owner?.setWriteBlocked(true);
			const response = await app.request("http://localhost/api/status/workspace");
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				agentId?: string;
				memoryCount?: number;
				capturedSessionCount?: number | null;
				schema?: string;
				needsMigration?: boolean;
				ontology?: {
					entityCount?: number;
					aspectCount?: number;
					claimCount?: number;
					dependencyCount?: number;
					unassignedMemoryCount?: number;
					coveragePercent?: number;
				};
			};
			expect(body).toMatchObject({
				agentId,
				memoryCount: 2,
				capturedSessionCount: 1,
				schema: "core",
				needsMigration: false,
				ontology: {
					entityCount: 2,
					aspectCount: 1,
					claimCount: 1,
					dependencyCount: 1,
					unassignedMemoryCount: 1,
					coveragePercent: 50,
				},
			});
		} finally {
			owner?.setWriteBlocked(false);
			if (maintenanceRegistered) await closeRegisteredDbOwnerMaintenance();
			await owner?.close();
			if (previousAgentId === undefined) Reflect.deleteProperty(process.env, "SIGNET_AGENT_ID");
			else process.env.SIGNET_AGENT_ID = previousAgentId;
		}
	});

	it("serves status without synchronously reading SQLite when the event loop is under pressure", async () => {
		const { getDbAccessor } = await import("./db/owner/accessor");
		const accessor = getDbAccessor();
		// @ts-expect-error LEGACY_SYNC_DB_ACCESS: regression probes retired sync path
		const originalWithReadDb = accessor.withReadDb;
		let syncReadCalled = false;
		// @ts-expect-error LEGACY_SYNC_DB_ACCESS: regression probes retired sync path
		accessor.withReadDb = () => {
			syncReadCalled = true;
			throw new Error("synthetic blocked status read");
		};

		try {
			const res = await app.request("http://localhost/api/status");
			expect(res.status).toBe(200);
			const agentsRes = await app.request("http://localhost/api/agents");
			expect(agentsRes.status).toBe(200);
			expect(syncReadCalled).toBe(false);
		} finally {
			// @ts-expect-error LEGACY_SYNC_DB_ACCESS: regression probes retired sync path
			accessor.withReadDb = originalWithReadDb;
		}
	});

	it("keeps the real HTTP listener responsive during an active DB-owner VACUUM window", async () => {
		const { createDbOwnerClient } = await import("./db/owner/client");
		const { closeDbAccessor, initDbAccessorReadOnly } = await import("./db/owner/accessor");
		await closeDbAccessor();
		const dbPath = join(dir, "memory", "memories.db");
		const legacy = new Database(dbPath);
		legacy.exec("PRAGMA busy_timeout = 5000");
		legacy.exec("PRAGMA auto_vacuum = NONE");
		legacy.exec("VACUUM");
		legacy.exec("DROP TABLE IF EXISTS _signet_vacuum_converted");
		legacy.close();
		const owner = createDbOwnerClient({ dbPath });
		const activeFile = join(dir, "vacuum-active");
		const previousPause = process.env.SIGNET_TEST_DB_OWNER_VACUUM_PAUSE_MS;
		const previousActiveFile = process.env.SIGNET_TEST_DB_OWNER_VACUUM_ACTIVE_FILE;
		process.env.SIGNET_TEST_DB_OWNER_VACUUM_PAUSE_MS = "1000";
		process.env.SIGNET_TEST_DB_OWNER_VACUUM_ACTIVE_FILE = activeFile;
		const server = Bun.serve({ port: 0, fetch: app.fetch });
		try {
			await owner.initialize(dir);
			const { registerDbOwnerClient } = await import("./db/owner/runtime");
			await registerDbOwnerClient(dbPath, owner);
			initDbAccessorReadOnly(dbPath, "builtin:sqlite-vec", { agentsDir: dir });
			const job = owner.submit(
				{ kind: "vacuum_conversion" },
				{ operation: "db.vacuum_conversion", lane: "maintenance", deadlineMs: 10_000, estimatedWorkUnits: 1 },
			);
			void job.result.catch(() => undefined);
			const deadline = Date.now() + 10_000;
			while (!existsSync(activeFile) && Date.now() < deadline) await Bun.sleep(5);
			expect(existsSync(activeFile)).toBe(true);
			expect(owner.health().activeJobId).not.toBeNull();
			const started = performance.now();
			const [live, status] = await Promise.all([
				fetch(`http://127.0.0.1:${server.port}/health/live`),
				fetch(`http://127.0.0.1:${server.port}/api/status`),
			]);
			expect(performance.now() - started).toBeLessThan(250);
			expect(live.status).toBe(200);
			expect(status.status).toBe(200);
			expect(await owner.awaitResult(job, 10_000)).toEqual({ converted: true });
		} finally {
			server.stop(true);
			await owner.close().catch(() => undefined);
			if (previousPause === undefined) Reflect.deleteProperty(process.env, "SIGNET_TEST_DB_OWNER_VACUUM_PAUSE_MS");
			else process.env.SIGNET_TEST_DB_OWNER_VACUUM_PAUSE_MS = previousPause;
			if (previousActiveFile === undefined)
				Reflect.deleteProperty(process.env, "SIGNET_TEST_DB_OWNER_VACUUM_ACTIVE_FILE");
			else process.env.SIGNET_TEST_DB_OWNER_VACUUM_ACTIVE_FILE = previousActiveFile;
		}
	}, 30_000);

	it("reports unknown queue completeness when the status read fails", async () => {
		const { getDbAccessor } = await import("./db/owner/accessor");
		const { pipelineQueueBlock } = await import("./http/routes/pipeline-routes");
		const accessor = getDbAccessor();
		const originalWithReadDb = accessor.withReadDb;
		accessor.withReadDb = () => {
			throw new Error("synthetic queue read failure");
		};

		try {
			const queue = pipelineQueueBlock();
			expect(queue.memory).toEqual({
				pending: 0,
				leased: 0,
				completed: 0,
				failed: 0,
				dead: 0,
				oldestAgeSec: 0,
				oldestDeadAgeSec: 0,
				lastError: null,
				completeness: "unknown",
			});
			expect(queue.summary.completeness).toBe("unknown");
			expect(queue.oldestDeadSummaryJob).toBeNull();
		} finally {
			accessor.withReadDb = originalWithReadDb;
		}
	});

	it("exposes providerResolution.extraction runtime fields on /api/status", async () => {
		const res = await app.request("http://localhost/api/status");
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			providerResolution?: {
				extraction?: {
					configured?: unknown;
					resolved?: unknown;
					effective?: unknown;
					fallbackProvider?: unknown;
					status?: unknown;
					degraded?: unknown;
					fallbackApplied?: unknown;
					reason?: unknown;
					since?: unknown;
				};
			};
		};
		const extraction = body.providerResolution?.extraction;
		expect(extraction).toBeDefined();
		expect(typeof extraction?.resolved).toBe("string");
		expect(typeof extraction?.effective).toBe("string");
		expect(typeof extraction?.fallbackProvider).toBe("string");
		expect(
			extraction?.status === "active" ||
				extraction?.status === "degraded" ||
				extraction?.status === "blocked" ||
				extraction?.status === "disabled" ||
				extraction?.status === "paused",
		).toBe(true);
		expect(typeof extraction?.degraded).toBe("boolean");
		expect(typeof extraction?.fallbackApplied).toBe("boolean");
		expect(extraction).toHaveProperty("reason");
		expect(extraction).toHaveProperty("since");
	});

	it.skip("reports extraction as permanently disabled under the Dreaming cutover [retired config fixture pending migration]", async () => {
		const originalOpenAiKey = process.env.OPENAI_API_KEY;
		Reflect.deleteProperty(process.env, "OPENAI_API_KEY");

		try {
			const { closeDbAccessor, initDbAccessor } = await import("./db/owner/accessor");
			const { loadMemoryConfig } = await import("./config/memory-config");
			const state = await import("./http/routes/state.js");
			closeDbAccessor();
			initDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
			writeFileSync(
				join(dir, "agent.yaml"),
				`memory:
  pipelineV2:
    enabled: true
`,
			);
			expect(state.restartPipelineRuntimeRef).toBeDefined();
			await state.restartPipelineRuntimeRef?.(loadMemoryConfig(dir));

			const res = await app.request("http://localhost/api/status");
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				providerResolution?: {
					extraction?: {
						effective?: unknown;
						status?: unknown;
						reason?: unknown;
					};
				};
			};
			expect(body.providerResolution?.extraction?.effective).toBe("none");
			expect(body.providerResolution?.extraction?.status).toBe("disabled");
			expect(body.providerResolution?.extraction?.reason).toBe("Dreaming owns semantic writes");
		} finally {
			if (originalOpenAiKey === undefined) {
				Reflect.deleteProperty(process.env, "OPENAI_API_KEY");
			} else {
				process.env.OPENAI_API_KEY = originalOpenAiKey;
			}
		}
	});

	it.skip("keeps legacy extraction permanently disabled under the semantic cutover [retired config fixture pending migration]", async () => {
		const { closeDbAccessor, initDbAccessor } = await import("./db/owner/accessor");
		const { loadMemoryConfig } = await import("./config/memory-config");
		const { getLlmConcurrencyStatus } = await import("./inference/router/provider");
		const state = await import("./http/routes/state.js");
		closeDbAccessor();
		initDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
		writeFileSync(
			join(dir, "agent.yaml"),
			`memory:
  pipelineV2:
    enabled: true
    worker:
      maxLlmConcurrency: 1
`,
		);

		expect(state.restartPipelineRuntimeRef).toBeDefined();
		await state.restartPipelineRuntimeRef?.(loadMemoryConfig(dir));
		const res = await app.request("http://localhost/api/status");
		const body = (await res.json()) as {
			providerResolution?: {
				extraction?: {
					configured?: unknown;
					resolved?: unknown;
					effective?: unknown;
					status?: unknown;
					enabled?: unknown;
					paused?: unknown;
					workerRunning?: unknown;
					ready?: unknown;
					blockedReason?: unknown;
				};
			};
		};
		expect(res.status).toBe(200);
		expect(body.providerResolution?.extraction).toMatchObject({
			status: "disabled",
			effective: "none",
			enabled: false,
			paused: false,
			workerRunning: false,
			ready: false,
			blockedReason: null,
		});

		expect(getLlmConcurrencyStatus().limit).toBe(1);
	});

	it("routes daemon boot, heartbeat, and maintenance DB work through the owner", () => {
		const source = readFileSync(new URL("./daemon.ts", import.meta.url), "utf-8");
		const extractionFallback = readFileSync(new URL("./ontology/extraction/fallback.ts", import.meta.url), "utf-8");
		expect(source).not.toContain("withReadDbAsync");
		expect(source).not.toContain("withWriteTxAsync");
		expect(source).toContain("startup.sync-agent-roster");
		expect(source).toContain("heartbeat.queue-pressure");
		expect(source).toContain("resolveActiveEmbeddingConfigThroughOwner");
		expect(extractionFallback).not.toContain("withWriteTxAsync");
		expect(extractionFallback).toContain("dbOwnerTransaction");
	});

	it("keeps DB-owner maintenance available when admitting Dreaming", () => {
		const source = readFileSync(new URL("./daemon.ts", import.meta.url), "utf-8");
		const runtimeStart = source.indexOf("async function startPipelineRuntime");
		const maintenanceStart = source.indexOf("dbOwnerMaintenanceHandle = initializeDbOwnerMaintenance()", runtimeStart);
		const workerStart = source.indexOf("dreamingWorkerHandle = startDreamingWorker", runtimeStart);

		expect(runtimeStart).toBeGreaterThanOrEqual(0);
		expect(maintenanceStart).toBeGreaterThan(runtimeStart);
		expect(maintenanceStart).toBeLessThan(workerStart);
		expect(
			source.slice(workerStart, source.indexOf("setDreamingWorker(dreamingWorkerHandle)", workerStart)),
		).not.toContain("memoryCfg.dreaming.enabled");
	});

	it("counts non-errored connectors as active for heartbeat telemetry", () => {
		expect(countConnectorsActive([{ status: "idle" }, { status: "syncing" }, { status: "error" }])).toBe(2);
	});
});

describe.skip("legacy extraction cutover sweep (#946) [retired config fixtures pending migration]", () => {
	const DREAMING_ENABLED_CONFIG = `memory:
  pipelineV2:
    enabled: true
`;

	function writeConfig(cfg: string): void {
		writeFileSync(join(dir, "agent.yaml"), cfg);
	}

	async function restartRuntime(cfg: string): Promise<void> {
		const { loadMemoryConfig } = await import("./config/memory-config");
		const state = await import("./http/routes/state.js");
		writeConfig(cfg);
		expect(state.restartPipelineRuntimeRef).toBeDefined();
		await state.restartPipelineRuntimeRef?.(loadMemoryConfig(dir));
	}

	function seedMemory(memoryId: string): void {
		const { getDbAccessor } = require("./db/owner/accessor") as typeof import("./db/owner/accessor");
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				"INSERT INTO memories (id, content, source_type, extraction_status, memory_kind, agent_id, created_at, updated_at) VALUES (?, ?, 'manual', 'queued', 'episodic', 'default', ?, ?)",
			).run(memoryId, `seed ${memoryId}`, now, now);
		});
	}

	function seedPendingLegacyJob(memoryId: string, jobId: string): void {
		const { getDbAccessor } = require("./db/owner/accessor") as typeof import("./db/owner/accessor");
		const now = new Date().toISOString();
		seedMemory(memoryId);
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_jobs
				 (id, memory_id, job_type, status, attempts, max_attempts, created_at, updated_at)
				 VALUES (?, ?, 'extract', 'pending', 0, 3, ?, ?)`,
			).run(jobId, memoryId, now, now);
		});
	}

	function seedLeasedLegacyJob(memoryId: string, jobId: string): void {
		const { getDbAccessor } = require("./db/owner/accessor") as typeof import("./db/owner/accessor");
		const now = new Date().toISOString();
		seedMemory(memoryId);
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_jobs
				 (id, memory_id, job_type, status, attempts, max_attempts, leased_at, created_at, updated_at)
				 VALUES (?, ?, 'extract', 'leased', 0, 3, ?, ?, ?)`,
			).run(jobId, memoryId, now, now, now);
		});
	}

	function getJob(jobId: string): { status: string; error: string | null } {
		const { getDbAccessor } = require("./db/owner/accessor") as typeof import("./db/owner/accessor");
		return getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT status, error FROM memory_jobs WHERE id = ?").get(jobId) as {
					status: string;
					error: string | null;
				},
		);
	}

	function getMemoryStatus(memoryId: string): string {
		const { getDbAccessor } = require("./db/owner/accessor") as typeof import("./db/owner/accessor");
		return getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT extraction_status FROM memories WHERE id = ?").get(memoryId) as {
					extraction_status: string;
				},
		).extraction_status;
	}

	function getMemoryKind(memoryId: string): string | null {
		const { getDbAccessor } = require("./db/owner/accessor") as typeof import("./db/owner/accessor");
		return getDbAccessor().withReadDb(
			(db) =>
				(db.prepare("SELECT memory_kind FROM memories WHERE id = ?").get(memoryId) as { memory_kind: string | null })
					.memory_kind,
		);
	}

	function countMemoryJobs(): number {
		const { getDbAccessor } = require("./db/owner/accessor") as typeof import("./db/owner/accessor");
		return getDbAccessor().withReadDb(
			(db) => db.prepare("SELECT COUNT(*) as cnt FROM memory_jobs").get() as { cnt: number },
		).cnt;
	}

	beforeEach(async () => {
		const { closeDbAccessor, initDbAccessor } = await import("./db/owner/accessor");
		closeDbAccessor();
		initDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
	});

	it("retires pre-existing pending legacy extract jobs on startup", async () => {
		seedPendingLegacyJob("mem-cutover", "job-cutover");
		await restartRuntime(DREAMING_ENABLED_CONFIG);

		const job = getJob("job-cutover");
		expect(job.status).toBe("dead");
		expect(job.error).toBe("Dreaming cutover: legacy extraction worker not started");
		expect(getMemoryStatus("mem-cutover")).toBe("retired");
		expect(getMemoryKind("mem-cutover")).toBe("episodic");
	});

	it("terminalizes leased legacy extract jobs during the sweep", async () => {
		seedPendingLegacyJob("mem-pend", "job-pend");
		seedLeasedLegacyJob("mem-leased", "job-leased");

		await restartRuntime(DREAMING_ENABLED_CONFIG);

		const pendingJob = getJob("job-pend");
		expect(pendingJob.status).toBe("dead");
		const leasedJob = getJob("job-leased");
		expect(leasedJob.status).toBe("dead");
		expect(getMemoryStatus("mem-leased")).toBe("retired");
		expect(getMemoryKind("mem-leased")).toBe("episodic");
	});

	it("is idempotent across repeated Dreaming restarts", async () => {
		seedPendingLegacyJob("mem-idem", "job-idem");
		await restartRuntime(DREAMING_ENABLED_CONFIG);
		const afterFirst = countMemoryJobs();
		expect(getJob("job-idem").status).toBe("dead");
		await restartRuntime(DREAMING_ENABLED_CONFIG);
		expect(countMemoryJobs()).toBe(afterFirst);
		const job = getJob("job-idem");
		expect(job.status).toBe("dead");
		expect(job.error).toBe("Dreaming cutover: legacy extraction worker not started");
	});
});
describe.skip("structural worker retirement under Dreaming (#946) [retired config fixtures pending migration]", () => {
	const DREAMING_ENABLED_STRUCTURAL_CONFIG = `memory:
  pipelineV2:
    enabled: true
    graph:
      enabled: true
    structural:
      enabled: true
`;

	function writeConfig(cfg: string): void {
		writeFileSync(join(dir, "agent.yaml"), cfg);
	}

	async function restartRuntime(cfg: string): Promise<void> {
		const { loadMemoryConfig } = await import("./config/memory-config");
		const state = await import("./http/routes/state.js");
		writeConfig(cfg);
		expect(state.restartPipelineRuntimeRef).toBeDefined();
		await state.restartPipelineRuntimeRef?.(loadMemoryConfig(dir));
	}

	function seedPendingStructuralJob(memoryId: string, jobId: string, jobType: string): void {
		const { getDbAccessor } = require("./db/owner/accessor") as typeof import("./db/owner/accessor");
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				"INSERT INTO memories (id, content, extraction_status, agent_id, created_at, updated_at) VALUES (?, ?, 'complete', 'default', ?, ?)",
			).run(memoryId, `seed ${memoryId}`, now, now);
			db.prepare(
				`INSERT INTO memory_jobs
				 (id, memory_id, job_type, status, attempts, max_attempts, created_at, updated_at)
				 VALUES (?, ?, ?, 'pending', 0, 3, ?, ?)`,
			).run(jobId, memoryId, jobType, now, now);
		});
	}

	function countStructuralJobs(): number {
		const { getDbAccessor } = require("./db/owner/accessor") as typeof import("./db/owner/accessor");
		return getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						"SELECT COUNT(*) as cnt FROM memory_jobs WHERE job_type IN ('structural_classify','structural_dependency')",
					)
					.get() as { cnt: number },
		).cnt;
	}

	beforeEach(async () => {
		const { closeDbAccessor, initDbAccessor } = await import("./db/owner/accessor");
		closeDbAccessor();
		initDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
	});

	beforeAll(() => {
		if (process.env.SIGNET_PATH !== dir) process.env.SIGNET_PATH = dir;
	});

	afterAll(() => {
		if (prev === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
		else process.env.SIGNET_PATH = prev;
	});

	it("does not expose legacy structural workers in the status shape and never starts them", async () => {
		await restartRuntime(DREAMING_ENABLED_STRUCTURAL_CONFIG);

		const res = await app.request("http://localhost/api/pipeline/status");
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			workers?: Record<string, { running?: boolean }>;
		};
		const workers = body.workers ?? {};
		expect(workers).not.toHaveProperty("structuralClassify");
		expect(workers).not.toHaveProperty("structuralDependency");
		expect(workers).not.toHaveProperty("dependencySynthesis");
		expect(workers).toHaveProperty("document");
		expect(workers.document).toMatchObject({
			inFlight: 0,
			maxInFlight: 2,
		});
		expect(workers).toHaveProperty("retention");
		expect(workers).toHaveProperty("maintenance");
		expect(workers).toHaveProperty("synthesis");
		expect(workers).toHaveProperty("hints");
		expect(workers).toHaveProperty("dreaming");
	});

	it("does not accumulate new pending structural jobs from pre-existing rows under Dreaming", async () => {
		await restartRuntime(DREAMING_ENABLED_STRUCTURAL_CONFIG);
		seedPendingStructuralJob("mem-pre", "job-struct-pre", "structural_classify");
		const before = countStructuralJobs();
		expect(before).toBe(1);

		await restartRuntime(DREAMING_ENABLED_STRUCTURAL_CONFIG);
		expect(countStructuralJobs()).toBe(before);
	});

	it("does not start the dependency-synthesis worker and cannot produce direct dependency writes under Dreaming", async () => {
		await restartRuntime(DREAMING_ENABLED_STRUCTURAL_CONFIG);
		const { getDbAccessor } = require("./db/owner/accessor") as typeof import("./db/owner/accessor");
		getDbAccessor().withWriteTx((db) => {
			const now = new Date().toISOString();
			const stale = new Date(Date.now() - 3_600_000).toISOString();
			db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at, last_synthesized_at)
				 VALUES ('dep-src', 'dep source', 'dep source', 'system', 'default', 1, ?, ?, NULL)`,
			).run(now, stale);
			db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
				 VALUES ('dep-target', 'dep target', 'dep target', 'system', 'default', 9, ?, ?)`,
			).run(now, now);
			db.prepare(
				`INSERT INTO entity_aspects (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
				 VALUES ('asp-dep', 'dep-src', 'default', 'general', 'general', 0.5, ?, ?)`,
			).run(now, now);
			db.prepare(
				`INSERT INTO entity_attributes
				 (id, aspect_id, agent_id, kind, content, normalized_content, confidence, importance, status, created_at, updated_at)
				 VALUES ('attr-dep', 'asp-dep', 'default', 'fact', 'dep source uses dep target', 'dep source uses dep target', 0.9, 0.5, 'active', ?, ?)`,
			).run(now, now);
		});
		await restartRuntime(DREAMING_ENABLED_STRUCTURAL_CONFIG);
		await new Promise((resolve) => setTimeout(resolve, 1500));

		const res = await app.request("http://localhost/api/pipeline/status");
		const body = (await res.json()) as { workers?: Record<string, unknown> };
		expect(body.workers ?? {}).not.toHaveProperty("dependencySynthesis");

		const { getDbAccessor: getAccessor2 } = require("./db/owner/accessor") as typeof import("./db/owner/accessor");
		const deps = getAccessor2().withReadDb(
			(db) => db.prepare("SELECT COUNT(*) as cnt FROM entity_dependencies").get() as { cnt: number },
		);
		expect(deps.cnt).toBe(0);

		const synthesized = getAccessor2().withReadDb(
			(db) =>
				db.prepare("SELECT last_synthesized_at FROM entities WHERE id = 'dep-src'").get() as {
					last_synthesized_at: string | null;
				},
		);
		expect(synthesized.last_synthesized_at).toBeNull();
	});

	it("keeps the real HTTP surface responsive during owner initialization", async () => {
		const dbPath = join(dir, "memory", "memories.db");
		const startedMarker = join(dir, "init-started");
		const releaseMarker = join(dir, "init-release");
		process.env.SIGNET_DB_OWNER_TEST_INIT_STARTED = startedMarker;
		process.env.SIGNET_DB_OWNER_TEST_INIT_RELEASE = releaseMarker;
		const owner = createDbOwnerClient({ dbPath, workerPath: join(import.meta.dir, "db/owner/db-owner-worker.ts") });
		try {
			await owner.start();
			const initialization = owner.submit(
				{ kind: "initialize", agentsDir: dir },
				{ operation: "db.initialize.liveness-regression", lane: "maintenance", deadlineMs: 60_000 },
			);
			await waitForMarker(startedMarker);
			const started = performance.now();
			const responses = await Promise.all([
				app.request("http://localhost/health/live"),
				app.request("http://localhost/api/status"),
			]);
			const elapsed = performance.now() - started;
			expect(responses[0]?.status).toBe(200);
			expect(responses[1]?.status).toBe(200);
			expect(elapsed).toBeLessThan(500);
			writeFileSync(releaseMarker, "release\n");
			await owner.awaitResult(initialization, 60_000);
		} finally {
			await owner.close();
		}
	});

	it("can safely re-enter initialization after an owner dies", async () => {
		const dbPath = join(dir, "memory", "memories.db");
		const startedMarker = join(dir, "kill-init-started");
		const releaseMarker = join(dir, "kill-init-release");
		process.env.SIGNET_DB_OWNER_TEST_INIT_STARTED = startedMarker;
		process.env.SIGNET_DB_OWNER_TEST_INIT_RELEASE = releaseMarker;
		const first = createDbOwnerClient({ dbPath, workerPath: join(import.meta.dir, "db/owner/db-owner-worker.ts") });
		await first.start();
		const pid = first.health().pid;
		if (pid === null) throw new Error("owner did not publish a pid");
		const pending = first.submit(
			{ kind: "initialize", agentsDir: dir },
			{ operation: "db.initialize.kill-reentry", lane: "maintenance", deadlineMs: 5_000 },
		);
		await waitForMarker(startedMarker);
		process.kill(pid, "SIGKILL");
		await expect(pending.result).rejects.toBeDefined();
		writeFileSync(releaseMarker, "release\n");
		Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_INIT_STARTED");
		Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_INIT_RELEASE");
		await first.close();
		Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_INIT_STARTED");
		Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_INIT_RELEASE");

		const second = createDbOwnerClient({ dbPath });
		try {
			await second.start();
			await second.submit(
				{ kind: "initialize", agentsDir: dir },
				{ operation: "db.initialize.reentry", lane: "maintenance", deadlineMs: 60_000 },
			).result;
			const integrity = await second.submit<{ integrity_check: string }[]>(
				{ kind: "query", statement: { sql: "PRAGMA integrity_check", result: "all" } },
				{ operation: "db.initialize.integrity-after-reentry", lane: "read", deadlineMs: 5_000 },
			).result;
			expect(integrity).toEqual([{ integrity_check: "ok" }]);
		} finally {
			await second.close();
		}
	}, 15000);
});
