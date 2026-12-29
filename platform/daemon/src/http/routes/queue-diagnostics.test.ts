import { createMigrationDb } from "../../../../core/binding/test/migrations/fixture.ts";

import type { Connection as Database } from "@signet/core-binding";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { runMigrations } from "../../../../core/binding/test/migrations/fixture.ts";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { createToken, generateSecret, parseAuthConfig } from "../../auth";
import { createIdentityMiddleware } from "../../auth/identity-middleware";
import { localPrincipal } from "../../auth/principal";
import { closeDbAccessor, getDbAccessor, type DbAccessor, type ReadDb, type WriteDb } from "../../db/owner/accessor";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import {
	closeRegisteredDbOwnerMaintenance,
	createDbOwnerMaintenance,
	registerDbOwnerMaintenance,
} from "../../db/maintenance/maintenance";
import { createRateLimiter } from "../../db/maintenance/repair-actions";
import { registerPipelineRoutes } from "./pipeline-routes";
import { registerQueueDiagnosticsRoutes } from "./queue-diagnostics";
import { registerRepairRoutes } from "./repair-routes";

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

	for (const mode of ["local", "team"] as const) {
		it.each([
			["requeue", "memory", "/api/diagnostics/queue/repair", { status: "pending" }],
			["cancel", "memory", "/api/diagnostics/queue/repair", { status: "cancelled" }],
			["prune", "memory", "/api/diagnostics/queue/repair", null],
			["requeue", "capture", "/api/diagnostics/queue/repair", { status: "pending" }],
			["requeue", "memory", "/api/repair/requeue-dead", { status: "pending" }],
		] as const)(`admits %s of %s via %s in ${mode} mode`, async (action, table, path, expected) => {
			const secret = generateSecret();
			const config = { ...parseAuthConfig(undefined, root), mode };
			const routes = new Hono();
			routes.use("*", createIdentityMiddleware(config, secret));
			registerQueueDiagnosticsRoutes(routes, { accessor, limiter: createRateLimiter(), authConfig: config });
			registerRepairRoutes(routes, { getDbAccessor: () => accessor, authConfig: config });
			const at = "2020-01-01T00:00:00.000Z";
			await accessor.withWriteTxAsync((db) => {
				db.prepare("UPDATE memory_jobs SET created_at=?, updated_at=? WHERE id='dead-mem-1'").run(at, at);
				db.prepare(`INSERT INTO transcript_capture_jobs (id,agent_id,harness,session_key,session_id,transcript,
					captured_at,status,attempts,max_attempts,created_at,updated_at)
					VALUES ('quarantined-1','default','codex','s','s','User: evidence',?,'quarantined',2,5,?,?)`).run(at, at, at);
			});
			const send = (role: "admin" | "operator", dryRun: boolean) =>
				routes.request(path, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						...(mode === "team"
							? {
									authorization: `Bearer ${createToken(secret, { sub: "review-w1", role, scope: role === "admin" ? {} : { agent: "default" } }, 60)}`,
								}
							: {}),
					},
					body: JSON.stringify({ action, tables: [table], dryRun }),
				});
			const state = () =>
				accessor.withReadDbAsync((db) =>
					table === "capture"
						? (db.prepare("SELECT status FROM transcript_capture_jobs WHERE id='quarantined-1'").get() ?? null)
						: (db.prepare("SELECT status FROM memory_jobs WHERE id='dead-mem-1'").get() ?? null),
				);
			const initial = { status: table === "capture" ? "quarantined" : "dead" };
			if (mode === "team") {
				expect((await send("operator", false)).status).toBe(403);
				expect(await state()).toEqual(initial);
			}
			if (path === "/api/diagnostics/queue/repair") {
				const preview = await send("admin", true);
				const body = await preview.json();
				expect(preview.status, body.message).toBe(200);
				expect(body).toMatchObject({ success: true, affected: 0, message: expect.stringContaining("1") });
				expect(await state()).toEqual(initial);
			}
			const response = await send("admin", false);
			const body = await response.json();
			expect(response.status, body.message).toBe(200);
			expect(body).toMatchObject({ success: true, affected: 1 });
			expect(await state()).toEqual(expected);
		});
	}

	it.each([{ agent: "default" }, { project: "/fx" }, { agent: "default", project: "/fx" }])(
		"denies workspace queue repair to an admin bound to %j",
		async (scope) => {
			const secret = generateSecret();
			const config = { ...parseAuthConfig(undefined, root), mode: "team" } as const;
			const routes = new Hono();
			routes.use("*", createIdentityMiddleware(config, secret));
			registerQueueDiagnosticsRoutes(routes, { accessor, limiter: createRateLimiter(), authConfig: config });
			const token = createToken(secret, { sub: "bound-admin", role: "admin", scope }, 60);
			const request = (path: string, body?: object) =>
				routes.request(path, {
					method: "POST",
					headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
					body: JSON.stringify(body),
				});
			for (const tables of [["memory"], ["capture"]]) {
				for (const dryRun of [true, false]) {
					const response = await request("/api/diagnostics/queue/repair", { action: "requeue", tables, dryRun });
					expect(response.status).toBe(403);
				}
			}
			expect(
				await accessor.withReadDbAsync((db) =>
					db.prepare("SELECT status FROM memory_jobs WHERE id='dead-mem-1'").get(),
				),
			).toEqual({ status: "dead" });
		},
	);

	it("refuses workspace stale-lease repair for a bound admin without releasing a foreign lease", async () => {
		const dbPath = join(root, "memory", "memories.db");
		const owner = await getDbOwnerForAccessor(accessor);
		registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath, owner }));
		try {
			const stale = "2020-01-01T00:00:00.000Z";
			await accessor.withWriteTxAsync((db) => {
				db.prepare(
					"INSERT INTO documents (id,source_type,agent_id,project,created_at,updated_at) VALUES ('other-doc','text','other','/fx',?,?)",
				).run(stale, stale);
				db.prepare(
					"UPDATE memory_jobs SET document_id='other-doc', status='leased', attempts=1, leased_at=? WHERE id='dead-mem-1'",
				).run(stale);
			});
			const secret = generateSecret();
			const config = { ...parseAuthConfig(undefined, root), mode: "team" } as const;
			const routes = new Hono();
			routes.use("*", createIdentityMiddleware(config, secret));
			registerRepairRoutes(routes, { getDbAccessor: () => accessor, authConfig: config });
			const state = () =>
				accessor.withReadDbAsync((db) => db.prepare("SELECT status FROM memory_jobs WHERE id='dead-mem-1'").get());
			for (const scope of [{ agent: "default", project: "/fx" }, { agent: "default" }, { project: "/fx" }, {}]) {
				const token = createToken(secret, { sub: "lease-admin", role: "admin", scope }, 60);
				const response = await routes.request("/api/repair/release-leases", {
					method: "POST",
					headers: { authorization: `Bearer ${token}` },
				});
				const bound = "agent" in scope || "project" in scope;
				expect(response.status).toBe(bound ? 403 : 200);
				expect(await state()).toEqual({ status: bound ? "leased" : "pending" });
			}
		} finally {
			await closeRegisteredDbOwnerMaintenance();
		}
	});

	it("refuses a workspace retention sweep to a project-bound admin", async () => {
		const secret = generateSecret();
		const config = { ...parseAuthConfig(undefined, root), mode: "team" } as const;
		const routes = new Hono();
		routes.use("*", createIdentityMiddleware(config, secret));
		registerRepairRoutes(routes, { getDbAccessor: () => accessor, authConfig: config });
		const token = createToken(secret, { sub: "retention-admin", role: "admin", scope: { project: "/fx" } }, 60);
		const response = await routes.request("/api/repair/retention-sweep", {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
		});
		expect(response.status).toBe(403);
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
