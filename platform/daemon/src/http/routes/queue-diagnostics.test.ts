import { createMigrationDb } from "../../../../core/binding/test/migrations/fixture.ts";

import type { Connection as Database } from "@signet/core-binding";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { runMigrations } from "../../../../core/binding/test/migrations/fixture.ts";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { localPrincipal } from "../../auth/principal";
import { closeDbAccessor, getDbAccessor, type DbAccessor, type ReadDb, type WriteDb } from "../../db/owner/accessor";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { createRateLimiter } from "../../db/maintenance/repair-actions";
import { registerPipelineRoutes } from "./pipeline-routes";
import { registerQueueDiagnosticsRoutes } from "./queue-diagnostics";

function makeAccessor(db: Database): DbAccessor {
	return {
		async withReadDbAsync<T>(fn: (readDb: ReadDb) => T | Promise<T>): Promise<T> {
			return await fn(db);
		},
		withReadDb<T>(fn: (readDb: ReadDb) => T): T {
			return fn(db as unknown as ReadDb);
		},
		withWriteTx<T>(fn: (writeDb: WriteDb) => T): T {
			db.exec("BEGIN IMMEDIATE");
			try {
				const result = fn(db as unknown as WriteDb);
				db.exec("COMMIT");
				return result;
			} catch (err) {
				db.exec("ROLLBACK");
				throw err;
			}
		},
		async withWriteTxAsync<T>(fn: (writeDb: WriteDb) => T): Promise<T> {
			return this.withWriteTx(fn);
		},
		close(): void {},
	};
}

function seedDb(db: Pick<WriteDb, "prepare">): void {
	const nowIso = new Date().toISOString();
	const oldIso = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
	const memRow = db
		.prepare(
			`INSERT INTO memories (id, type, content, confidence, tags, created_at, updated_at,
				updated_by, version, manual_override, is_deleted, embedding_model)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
		)
		.get("mem-1", "fact", "seed", 0.9, "[]", nowIso, nowIso, "test", 1, 0, 0, null) as { id: string } | undefined;
	if (!memRow) throw new Error("seed failed");

	db.prepare(
		`INSERT INTO memory_jobs (id, memory_id, job_type, status, attempts, max_attempts,
			created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
	).run("dead-mem-1", memRow.id, "document_ingest", "dead", 3, 3, oldIso, oldIso);

	db.prepare(
		`INSERT INTO summary_jobs (id, session_key, harness, project, transcript, status,
			attempts, max_attempts, created_at, error)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run("dead-sum-1", "session-A", "codex", "demo", "transcript", "dead", 3, 3, oldIso, "boom");
	db.prepare(
		`INSERT INTO summary_jobs (id, session_key, harness, project, transcript, status,
			attempts, max_attempts, created_at, error)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run("dead-sum-2", "session-B", "codex", "demo", "transcript", "dead", 3, 3, oldIso, null);
}

interface DbEnv {
	db: Database;
	accessor: DbAccessor;
	app: Hono;
}

function setup(authConfig?: NonNullable<Parameters<typeof registerQueueDiagnosticsRoutes>[1]>["authConfig"]): DbEnv {
	const db = createMigrationDb(":memory:");
	db.exec("PRAGMA journal_mode = WAL");
	runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
	seedDb(db);
	const accessor = makeAccessor(db);
	const limiter = createRateLimiter();
	const app = new Hono();
	registerQueueDiagnosticsRoutes(app, { accessor, limiter, authConfig });
	return { db, accessor, app };
}

describe("/api/diagnostics/queue", () => {
	let env: DbEnv;
	beforeEach(() => {
		env = setup();
	});
	afterEach(() => {
		env.db.close();
	});

	it("requires admin permission in team mode", async () => {
		const guarded = setup({ mode: "team" } as NonNullable<
			Parameters<typeof registerQueueDiagnosticsRoutes>[1]
		>["authConfig"]);
		try {
			const getResponse = await guarded.app.request("/api/diagnostics/queue");
			expect(getResponse.status).toBe(403);
			const repairResponse = await guarded.app.request("/api/diagnostics/queue/repair", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "cancel" }),
			});
			expect(repairResponse.status).toBe(403);
		} finally {
			guarded.db.close();
		}
	});

	it("returns per-queue counts, oldest deads, and thresholds", async () => {
		const res = await env.app.request("/api/diagnostics/queue");
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			queues: { memory: { dead: number }; summary: { dead: number } };
			oldestDeadSummaryJob: { id: string } | null;
			thresholds: { summaryDeadWarn: number };
		};
		expect(body.queues.memory.dead).toBe(1);
		expect(body.queues.summary.dead).toBe(0);
		expect(body.queues).not.toHaveProperty("extraction");
		expect(body.oldestDeadSummaryJob).toBeNull();
		expect(body.thresholds.summaryDeadWarn).toBe(50);
	});

	it("wins over the generic diagnostics domain route", async () => {
		const app = new Hono();
		registerPipelineRoutes(app);
		registerQueueDiagnosticsRoutes(app, { accessor: env.accessor, limiter: createRateLimiter() });

		const res = await app.request("/api/diagnostics/queue");
		expect(res.status).toBe(200);
		const body = (await res.json()) as { timestamp?: string; queues?: { memory?: unknown } };
		expect(body.timestamp).toEqual(expect.any(String));
		expect(body.queues?.memory).toBeDefined();
	});

	it("preserves the queue admin guard after the generic route forwards", async () => {
		const app = new Hono();
		registerPipelineRoutes(app);
		registerQueueDiagnosticsRoutes(app, {
			accessor: env.accessor,
			limiter: createRateLimiter(),
			authConfig: { mode: "team" } as NonNullable<Parameters<typeof registerQueueDiagnosticsRoutes>[1]>["authConfig"],
		});

		expect((await app.request("/api/diagnostics/queue")).status).toBe(403);
	});

	it("does not shadow the concrete OpenClaw diagnostics route", async () => {
		const app = new Hono();
		registerPipelineRoutes(app);

		const res = await app.request("/api/diagnostics/openclaw");
		expect(res.status).toBe(200);
		const body = (await res.json()) as { status?: string };
		expect(body.status).toBeOneOf(["connected", "stale", "never-seen"]);
	});
});

describe("POST /api/diagnostics/queue/repair", () => {
	let root: string;
	let accessor: DbAccessor;
	let app: Hono;
	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "queue-repair-"));
		await initTestDbAccessor(join(root, "memory", "memories.db"), { agentsDir: root });
		accessor = getDbAccessor();
		await accessor.withWriteTxAsync(seedDb);
		app = new Hono();
		app.use("*", async (c, next) => {
			c.set("principal", localPrincipal());
			await next();
		});
		registerQueueDiagnosticsRoutes(app, { accessor, limiter: createRateLimiter() });
	});
	afterEach(async () => {
		await closeDbAccessor();
		rmSync(root, { recursive: true, force: true });
	});

	it("rejects retired summary repair tables with an actionable status", async () => {
		const res = await app.request("/api/diagnostics/queue/repair", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "requeue", tables: ["summary"] }),
		});
		expect(res.status).toBe(410);
		const body = (await res.json()) as { success: boolean; message: string };
		expect(body.success).toBe(false);
		expect(body.message).toContain("summary worker retired");
	});

	it("requeues a quarantined transcript capture only when capture is selected", async () => {
		await accessor.withWriteTxAsync((db) =>
			db
				.prepare(
					`INSERT INTO transcript_capture_jobs (id, agent_id, harness, session_key, session_id, transcript,
					captured_at, status, attempts, max_attempts, created_at, updated_at, error)
				 VALUES ('tcj_poison', 'default', 'codex', 's', 's', 'User: x', ?, 'quarantined', 2, 5, ?, ?, ?)`,
				)
				.run(
					"2026-06-20T10:00:00.000Z",
					"2026-06-20T10:00:00.000Z",
					"2026-06-20T10:00:00.000Z",
					"crashed_daemon (2/2): the daemon exited while this capture was processing; quarantined until an operator retries it",
				),
		);
		const status = () =>
			accessor.withReadDbAsync((db) =>
				db.prepare("SELECT status, attempts, error FROM transcript_capture_jobs WHERE id = 'tcj_poison'").get(),
			);
		const memoryOnly = await app.request("/api/diagnostics/queue/repair", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "requeue", tables: ["memory"], dryRun: false }),
		});
		expect(memoryOnly.status).toBe(200);
		expect(await status()).toMatchObject({ status: "quarantined", attempts: 2 });
		const capture = await app.request("/api/diagnostics/queue/repair", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "requeue", tables: ["capture"], dryRun: false }),
		});
		const body = (await capture.json()) as { success: boolean; affected: number; message: string };
		expect(capture.status, body.message).toBe(200);
		expect(body).toMatchObject({ success: true, affected: 1 });
		expect(body.message).toContain("1 quarantined transcript capture(s)");
		expect(await status()).toEqual({ status: "pending", attempts: 0, error: null });
	});

	it("rejects invalid action with 400", async () => {
		const res = await app.request("/api/diagnostics/queue/repair", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "explode" }),
		});
		expect(res.status).toBe(400);
	});

	it("returns a structured result when a repair action throws (no unstructured 500)", async () => {
		const owner = await getDbOwnerForAccessor(accessor);
		const submit = spyOn(owner, "submit").mockImplementation(() => {
			throw new Error("simulated degraded runtime: DB owner is closed");
		});
		try {
			const res = await app.request("/api/diagnostics/queue/repair", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ action: "cancel", dryRun: false }),
			});
			expect(res.status).toBe(500);
			const body = (await res.json()) as { action: string; success: boolean; affected: number; message: string };
			expect(body.success).toBe(false);
			expect(body.affected).toBe(0);
			expect(body.action).toBe("cancel");
			expect(body.message).toMatch(/simulated degraded runtime/);
		} finally {
			submit.mockRestore();
		}
	});
});
