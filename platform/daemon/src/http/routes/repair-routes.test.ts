import { type Connection as Database, type IntegrityStepResponse, migrate, openConnection } from "@signet/core-binding";
import { maintenanceOwnerRequest } from "../../db/maintenance/core-operation";
import { runIncrementalDatabaseIntegrityCheck } from "../../db/integrity/incremental";
import {
	getDatabaseIntegrityStatus,
	publishDatabaseIntegrityStatus,
	resetGlobalIntegrityLatch,
	updateDatabaseIntegrityStatus,
} from "../../db/integrity/integrity";
import { ownerRun, runOwnerJob } from "../../db/maintenance/maintenance";
import { createMigrationDb } from "../../../../core/binding/test/migrations/fixture";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { PassThrough } from "node:stream";
import { Hono } from "hono";
import { attempt, launchdDaemonPlistPath, spawnHidden, runMigrations } from "@signet/core";
import { installFakeLaunchctl } from "../../../../../tests/support/fake-launchctl";

import { parseAuthConfig } from "../../auth";
import type { DbAccessor, ReadAdmissionOptions, ReadDb, WriteDb } from "../../db/owner/accessor";
import { resetPressureState } from "../../telemetry/pressure/system-pressure";
import { encodeRepairCursor } from "../../db/maintenance/repair-cursor";
import { registerRepairRoutes } from "./repair-routes";
import {
	createDbOwnerClient,
	DbOwnerAdmissionError,
	DbOwnerDeadlineError,
	DbOwnerDiedError,
	type DbOwnerClient,
} from "../../db/owner/client";
import { registerParkedMigrationReverify } from "../../db/integrity/migration-verify";
import { registerDaemonLifecycle } from "../../runtime/shutdown/lifecycle";

let db: Database;
let accessor: DbAccessor;

function makeAccessor(database: Database): DbAccessor {
	return {
		withReadDb<T>(fn: (readDb: ReadDb) => T): T {
			return fn(database as unknown as ReadDb);
		},
		withReadDbAsync<T>(fn: (readDb: ReadDb) => T | Promise<T>, _options?: ReadAdmissionOptions): Promise<T> {
			return Promise.resolve(fn(database as unknown as ReadDb));
		},
		withWriteTxAsync<T>(fn: (writeDb: WriteDb) => T): Promise<T> {
			return Promise.resolve(this.withWriteTx(fn));
		},
		withWriteTx<T>(fn: (writeDb: WriteDb) => T): T {
			database.exec("BEGIN IMMEDIATE");
			try {
				const result = fn(database as unknown as WriteDb);
				database.exec("COMMIT");
				return result;
			} catch (error) {
				database.exec("ROLLBACK");
				throw error;
			}
		},
		close(): void {},
	};
}

type RepairRouteDeps = NonNullable<Parameters<typeof registerRepairRoutes>[1]>;

function makeApp(deps: Partial<RepairRouteDeps> = {}): Hono {
	const app = new Hono();
	registerRepairRoutes(app, {
		authConfig: parseAuthConfig(undefined, "/tmp/signet-repair-routes-test"),
		getDbAccessor: () => accessor,
		...deps,
	});
	return app;
}

function requestHeaders(): Record<string, string> {
	return { "Content-Type": "application/json" };
}

function seedRelinkCandidate(): void {
	const now = new Date().toISOString();
	accessor.withWriteTx((db) => {
		db.prepare(
			`INSERT INTO memories (id, content, type, agent_id, created_at, updated_at, updated_by)
			 VALUES (?, ?, 'fact', ?, ?, ?, 'test')`,
		).run("memory-relink", "Nicholai maintains Signet.", "agent-relink", now, now);
		db.prepare(
			`INSERT INTO entities (
				id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at
			) VALUES (?, ?, ?, 'person', ?, 0, ?, ?)`,
		).run("entity-nicholai", "Nicholai", "nicholai", "agent-relink", now, now);
	});
}

function readMutationState(): { mentions: number; entityMentions: number } {
	return accessor.withReadDb((db) => {
		const mentionRow = db.prepare("SELECT COUNT(*) AS count FROM memory_entity_mentions").get() as { count: number };
		const entityRow = db.prepare("SELECT mentions FROM entities WHERE id = ?").get("entity-nicholai") as {
			mentions: number;
		};
		return { mentions: mentionRow.count, entityMentions: entityRow.mentions };
	});
}

beforeEach(() => {
	resetPressureState();
	db = createMigrationDb(":memory:");
	runMigrations(db);
	accessor = makeAccessor(db);
	seedRelinkCandidate();
});

afterEach(() => {
	resetPressureState();
	db.close();
});

describe("POST /api/repair/relink-entities", () => {
	it("previews relinking without persisting mentions when dryRun is true", async () => {
		const before = readMutationState();
		const response = await makeApp().request("/api/repair/relink-entities", {
			method: "POST",
			headers: requestHeaders(),
			body: JSON.stringify({ agentId: "agent-relink", batchSize: 1, dryRun: true }),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			action: "relink-entities",
			dryRun: true,
			processed: 1,
			linked: 1,
			entities: 1,
			remaining: 1,
			projectedRemaining: 0,
		});
		expect(readMutationState()).toEqual(before);
	});

	it("still persists the same links when dryRun is false", async () => {
		const response = await makeApp().request("/api/repair/relink-entities", {
			method: "POST",
			headers: requestHeaders(),
			body: JSON.stringify({ agentId: "agent-relink", batchSize: 1, dryRun: false }),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			action: "relink-entities",
			dryRun: false,
			processed: 1,
			linked: 1,
			entities: 1,
			remaining: 0,
		});
		expect(readMutationState()).toEqual({ mentions: 1, entityMentions: 1 });
	});
});

describe("POST /api/repair/prune-generic-entities", () => {
	it("forwards limits and a keyset cursor to the bounded scan", async () => {
		const now = new Date().toISOString();
		accessor.withWriteTx((db) => {
			db.prepare(
				`INSERT INTO entities (
					id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at
				) VALUES (?, ?, ?, 'project', ?, 1, 0, ?, ?)`,
			).run("entity-prune-cursor", "Project Phoenix", "project phoenix", "agent-relink", now, now);
		});

		const cursor = encodeRepairCursor("prune-generic-entities", "agent-relink", {
			updatedAt: "0000-01-01T00:00:00.000Z",
			id: "zzzz",
			scanGeneration: 2,
		});
		const response = await makeApp().request("/api/repair/prune-generic-entities", {
			method: "POST",
			headers: requestHeaders(),
			body: JSON.stringify({
				agentId: "agent-relink",
				candidateLimit: 7,
				inspectionLimit: 3,
				cursor,
				dryRun: true,
			}),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			action: "pruneGenericEntities",
			details: {
				candidateLimit: 7,
				inspectionLimit: 3,
				complete: true,
				cursor,
			},
		});
	});
	it("rejects a raw object cursor instead of restarting the scan", async () => {
		const response = await makeApp().request("/api/repair/prune-generic-entities", {
			method: "POST",
			headers: requestHeaders(),
			body: JSON.stringify({
				agentId: "agent-relink",
				candidateLimit: 7,
				inspectionLimit: 3,
				cursor: { updatedAt: "0000-01-01T00:00:00.000Z", id: "zzzz" },
				dryRun: true,
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ outcome: { status: "invalid", field: "cursor" } });
	});
});

describe("retired semantic repair routes", () => {
	it("does not expose structural-backfill after the Dreaming cutover", async () => {
		const response = await makeApp().request("/api/repair/structural-backfill", {
			method: "POST",
			headers: requestHeaders(),
		});

		expect(response.status).toBe(404);
	});

	it("does not expose the legacy LLM entity reclassification route", async () => {
		const response = await makeApp().request("/api/repair/reclassify-entities", {
			method: "POST",
			headers: requestHeaders(),
		});

		expect(response.status).toBe(404);
	});
});

describe("POST /api/repair/integrity-check", () => {
	const key = "database.quick-check";
	const principal = { kind: "workspaceMaintenance", operatorId: "test", local: true } as const;
	const limits = { maxRows: 100_000, maxBytes: 1024 ** 3, maxWorkUnits: 6_000, deadlineMs: 5_000 };
	let dir: string;
	let owner: DbOwnerClient;
	let reader: Database;
	let resweeps: number;

	function register(): void {
		registerParkedMigrationReverify({
			owner,
			pendingBackupPath: () => null,
			databaseSizeBytes: async () => 0,
			pruneBackup: () => {},
			resweep: () => {
				resweeps++;
			},
		});
	}

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "signet-integrity-route-"));
		const dbPath = join(dir, "memory.db");
		const now = new Date().toISOString();
		migrate(dbPath, { networkFilesystem: false, now });
		owner = createDbOwnerClient({ dbPath });
		await owner.initialize(dir);
		reader = openConnection(dbPath, { readonly: true, networkFilesystem: false, now });
		resweeps = 0;
		register();
	});
	afterEach(async () => {
		registerParkedMigrationReverify(null);
		reader.close();
		await owner.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const run = (sql: string, params: readonly string[] = []) =>
		ownerRun(owner, "test.integrity-route", sql, params, { deadlineMs: 20_000 });

	async function sweep(): Promise<IntegrityStepResponse> {
		for (let i = 0; i < 2_000; i++) {
			const step = await runOwnerJob<IntegrityStepResponse>(
				owner,
				maintenanceOwnerRequest({
					op: "integrity.step",
					payload: {
						requestId: crypto.randomUUID(),
						now: new Date().toISOString(),
						principal,
						checkpointKey: key,
						scope: { kind: "workspaceBackup", principal },
						limits,
						largeTableRows: 1_000,
					},
				}),
				"integrity.step",
				"maintenance",
				{ deadlineMs: 6_000 },
			);
			if (!step.hasMore) return step;
			if (i === 0) await run("UPDATE db_integrity_checkpoints SET cursor='zzzz' WHERE checkpoint_key=?", [key]);
		}
		throw new Error("Integrity sweep did not finish");
	}

	async function check(): Promise<Record<string, unknown>> {
		const app = makeApp({ getDbAccessor: () => makeAccessor(reader) });
		const response = await app.request("/api/repair/integrity-check", { method: "POST" });
		expect(response.status).toBe(200);
		return await response.json();
	}

	it("lets a passing check release a table too large for the sweep to recheck", async () => {
		const unverified = {
			status: "degraded:integrity-unverified",
			failedTables: 0,
			checkpoint: { unverifiedIndexes: ["zzzz_bounded"] },
		};
		await run("CREATE TABLE zzzz_bounded(value INTEGER CHECK(value<5))");
		await run("PRAGMA ignore_check_constraints=ON");
		await run("INSERT INTO zzzz_bounded VALUES(9)");
		await run("PRAGMA ignore_check_constraints=OFF");
		expect(await sweep()).toMatchObject({ failedTables: 1 });
		await run(
			"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<300000) INSERT INTO zzzz_bounded SELECT 1 FROM n",
		);
		expect(await sweep()).toMatchObject(unverified);

		expect(await check()).toMatchObject({ ok: false, fullCheck: { ok: false } });
		expect(await sweep()).toMatchObject(unverified);
		expect(resweeps).toBe(0);

		await run("DELETE FROM zzzz_bounded WHERE value=9");
		expect(await sweep()).toMatchObject(unverified);
		const passed = await check();
		expect(passed).toMatchObject({ ok: true, messages: [], quickCheck: { ok: true }, fullCheck: { ok: true } });
		expect(await sweep()).toMatchObject({
			status: "complete",
			failedTables: 0,
			checkpoint: { unverifiedIndexes: [] },
		});
		expect(passed.clearedFindings).toEqual(["zzzz_bounded"]);
		expect(resweeps).toBe(1);
	}, 120_000);

	type Submit = DbOwnerClient["submit"];

	function interceptSubmit(intercept: (submit: Submit) => Submit): DbOwnerClient {
		const connected = owner;
		owner = new Proxy(connected, {
			get(target, property) {
				if (property === "submit") return intercept(target.submit.bind(target));
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		register();
		return connected;
	}

	function loseReplies(): DbOwnerClient {
		return interceptSubmit((submit) => (request, options) => {
			const handle = submit<never>(request, options);
			return {
				...handle,
				result: handle.result.then(() => {
					throw new DbOwnerDeadlineError(handle.job.id);
				}),
			};
		});
	}

	async function repair(route: string): Promise<void> {
		const response = await makeApp({ getDbAccessor: () => makeAccessor(reader) }).request(`/api/repair/${route}`, {
			method: "POST",
		});
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({ reason: "unavailable" });
	}

	async function damage(): Promise<void> {
		await run("CREATE TABLE zzzz_bounded(value INTEGER CHECK(value<5))");
		await run("PRAGMA ignore_check_constraints=ON");
		await run("INSERT INTO zzzz_bounded VALUES(9)");
		await run("PRAGMA ignore_check_constraints=OFF");
	}

	it.each(["integrity-check", "rebuild-indexes"])(
		"restarts the sweep when %s loses the owner's reply",
		async (route) => {
			await damage();
			expect(await sweep()).toMatchObject({ failedTables: 1 });
			await run("DELETE FROM zzzz_bounded WHERE value=9");
			const connected = loseReplies();
			await repair(route);
			owner = connected;
			expect(resweeps).toBe(1);
			expect(await sweep()).toMatchObject({ status: "complete", failedTables: 0 });
		},
		120_000,
	);

	it.each(["rejected at admission", "expired before dispatch"])(
		"schedules no sweep when the check is %s",
		async (failure) => {
			const connected = interceptSubmit((submit) => (request, options) => {
				if (failure === "rejected at admission") throw new DbOwnerAdmissionError("DB_OWNER_QUEUE_FULL", "full");
				const handle = submit<never>(request, options);
				return {
					...handle,
					dispatched: () => false,
					result: handle.result.then(() => {
						throw new DbOwnerDeadlineError(handle.job.id);
					}),
				};
			});
			await repair("integrity-check");
			owner = connected;
			expect(resweeps).toBe(0);
		},
		60_000,
	);

	it("keeps the corrupt verdict until a sweep restarted by a lost reply ends", async () => {
		const batch = () =>
			runIncrementalDatabaseIntegrityCheck({
				owner,
				checkpointKey: key,
				tablesPerRun: 1,
				runBudgetMs: 60_000,
				ownerDeadlineMs: 5_000,
			});
		const finish = async (): Promise<void> => {
			await batch();
			await run("UPDATE db_integrity_checkpoints SET cursor='zzzz' WHERE checkpoint_key=?", [key]);
			for (let i = 0; i < 200; i++) if ((await batch()).phase === "complete") return;
			throw new Error("Integrity sweep did not finish");
		};
		resetGlobalIntegrityLatch();
		await damage();
		await finish();
		expect(getDatabaseIntegrityStatus()).toMatchObject({ state: "corrupt", quickCheck: { ok: false } });

		let connected = loseReplies();
		await repair("integrity-check");
		owner = connected;
		expect(resweeps).toBe(1);
		await batch();
		expect(getDatabaseIntegrityStatus()).toMatchObject({
			state: "corrupt",
			quickCheck: { ok: false },
			incrementalProgress: { phase: "running", failedObjects: 0 },
		});
		await finish();
		expect(getDatabaseIntegrityStatus().state).toBe("corrupt");

		await run("DELETE FROM zzzz_bounded WHERE value=9");
		connected = loseReplies();
		await repair("integrity-check");
		owner = connected;
		await batch();
		expect(getDatabaseIntegrityStatus().state).toBe("corrupt");
		await finish();
		expect(getDatabaseIntegrityStatus().state).toBe("healthy");
	}, 120_000);

	it.each([
		{ sweep: "corrupt", global: null, after: "unknown" },
		{ sweep: "degraded", global: null, after: "unknown" },
		{ sweep: "corrupt", global: "healthy", after: "healthy" },
		{ sweep: "corrupt", global: "corrupt", after: "corrupt" },
	] as const)(
		"publishes $after as soon as a full check passes after a $sweep sweep (global: $global)",
		async ({ sweep: verdict, global, after }) => {
			resetGlobalIntegrityLatch();
			if (global !== null) publishDatabaseIntegrityStatus(global, global === "corrupt" ? ["global damage"] : []);
			updateDatabaseIntegrityStatus({
				checkpointKey: key,
				phase: verdict === "degraded" ? "degraded" : "complete",
				checkedObjects: 1,
				skippedObjects: 0,
				failedObjects: verdict === "corrupt" ? 1 : 0,
				remainingObjects: 0,
				lastObject: null,
				databasePagesObserved: 0,
				databaseBytesObserved: 0,
				elapsedMs: 1,
				ownerQueueAdmissionMs: 0,
				ownerExecutionMs: 1,
				cancellationReason: null,
				degradationReason: verdict === "degraded" ? "degraded:integrity-unverified" : null,
			});
			try {
				expect(getDatabaseIntegrityStatus().state).toBe(verdict);
				expect(await check()).toMatchObject({ ok: true });
				expect(getDatabaseIntegrityStatus()).toMatchObject({
					state: after,
					phase: "complete",
					integrity: after === "corrupt" ? "global damage" : null,
					incrementalProgress: null,
				});
				await runIncrementalDatabaseIntegrityCheck({ owner, checkpointKey: key, tablesPerRun: 1 });
				expect(getDatabaseIntegrityStatus().state).toBe(after);
			} finally {
				resetGlobalIntegrityLatch();
			}
		},
		60_000,
	);

	it("reports the check without clearing findings before the owner can write", async () => {
		await owner.close();
		owner = createDbOwnerClient({ dbPath: join(dir, "memory.db") });
		register();
		expect(await check()).toMatchObject({ ok: true, clearedFindings: [] });
	}, 60_000);

	it.each(["GET", "HEAD"])("does not run a check on %s", async (method) => {
		registerParkedMigrationReverify(null);
		const response = await makeApp().request("/api/repair/integrity-check", { method });
		expect(response.status).toBe(404);
	});

	it("reports 503 before integrity maintenance registers the operation", async () => {
		registerParkedMigrationReverify(null);
		const response = await makeApp().request("/api/repair/integrity-check", { method: "POST" });
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({ reason: "unavailable" });
	});
});

describe("POST /api/repair/migration-verify", () => {
	let dir: string;
	let backupPath: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "signet-repair-route-"));
		backupPath = join(dir, "memory.db.bak-v175-1");
	});

	function fakeOwner(status: string | Error, events: string[], resolvedStatus: string): DbOwnerClient {
		const respond = (op: string): unknown => {
			events.push(op);
			if (op === "integrity.checkpointGet") {
				if (status instanceof Error) throw status;
				return { checkpoint: { attemptCount: 8, status } };
			}
			if (op === "integrity.checkpointResolveParked")
				return {
					checkpoint: { status: resolvedStatus },
					auditId: "integrity:route",
					clearedFindings: [],
					sweepRestarted: false,
					messages: ["check result"],
					checked: 1,
				};
			throw new Error(`unexpected ${op}`);
		};
		const owner = createDbOwnerClient({ dbPath: join(dir, "memory.db") });
		const submission: { submit: typeof owner.submit<unknown> } = owner;
		spyOn(submission, "submit").mockImplementation((request, options) => {
			const op = request.kind === "integrity" ? request.command.op : request.kind;
			const enqueuedAt = Date.now();
			return {
				job: {
					id: op,
					operation: options.operation,
					lane: options.lane,
					workloadClass: "maintenance",
					enqueuedAt,
					deadlineAt: enqueuedAt + options.deadlineMs,
					estimatedWorkUnits: 1,
					cancellation: "pending",
					request,
				},
				result: Promise.resolve(respond(op)),
				cancel: () => {},
			};
		});
		return owner;
	}
	function register(
		status: string | Error,
		events: string[],
		pending: { current: string | null },
		resolvedStatus = "complete",
	): void {
		registerParkedMigrationReverify({
			owner: fakeOwner(status, events, resolvedStatus),
			pendingBackupPath: () => pending.current,
			databaseSizeBytes: async () => 0,
			pruneBackup: () => {
				events.push("prune");
				pending.current = null;
			},
		});
	}
	afterEach(() => {
		registerParkedMigrationReverify(null);
		rmSync(dir, { recursive: true, force: true });
	});

	async function post(): Promise<Response> {
		return await makeApp().request("/api/repair/migration-verify", { method: "POST", headers: requestHeaders() });
	}

	it("reports 503 before integrity maintenance registers the operation", async () => {
		const response = await post();
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({ reason: "unavailable" });
	});

	it("reports owner loss as unavailable without pruning the backup", async () => {
		const events: string[] = [];
		register(new DbOwnerDiedError(), events, { current: backupPath });
		const response = await post();
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({ reason: "unavailable", outcome: { status: "unavailable" } });
		expect(events).toEqual(["integrity.checkpointGet"]);
	});

	it("maps refusals to 404 and 409 without running a check", async () => {
		const events: string[] = [];
		register("degraded:integrity-unverified", events, { current: null });
		expect((await post()).status).toBe(404);
		for (const [status, reason] of [
			["running", "not_parked"],
			["failed:integrity-unverified", "failed_terminal"],
		] as const) {
			register(status, events, { current: backupPath });
			const response = await post();
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({ reason });
		}
		expect(events.filter((event) => event !== "integrity.checkpointGet")).toEqual([]);
	});

	it("rejects malformed, non-object and unknown-field bodies before any work", async () => {
		const events: string[] = [];
		register("degraded:integrity-unverified", events, { current: backupPath });
		for (const body of [
			"{not json",
			"null",
			"[]",
			'"reason"',
			"42",
			'{"reason":123}',
			'{"reason":null}',
			'{"reason":""}',
			'{"reason":"  "}',
			'{"reason":"ok","force":true}',
			JSON.stringify({ reason: "x".repeat(2001) }),
		]) {
			const response = await makeApp().request("/api/repair/migration-verify", {
				method: "POST",
				headers: requestHeaders(),
				body,
			});
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ outcome: { status: "invalid" } });
		}
		expect(events).toEqual([]);
	});

	it("rejects a 2001-byte reason before querying the owner", async () => {
		const events: string[] = [];
		const pending = { current: backupPath };
		register("degraded:integrity-unverified", events, pending);
		const send = (reason: string) =>
			makeApp().request("/api/repair/migration-verify", {
				method: "POST",
				headers: requestHeaders(),
				body: JSON.stringify({ reason }),
			});
		const rejected = await send("界".repeat(667));
		expect(rejected.status).toBe(400);
		expect(await rejected.json()).toMatchObject({ outcome: { status: "invalid", field: "reason" } });
		expect(events).toEqual([]);
		expect(pending.current).toBe(backupPath);
		expect((await send(`${"界".repeat(666)}ab`)).status).toBe(200);
	});

	it("returns the passing operation result with 200", async () => {
		const events: string[] = [];
		register("degraded:integrity-unverified", events, { current: backupPath });
		const response = await post();
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			status: "pass",
			checkpointStatus: "complete",
			auditId: "integrity:route",
			migrationBackupPending: false,
			outcome: { status: "completed" },
			success: true,
		});
		expect(events).toEqual(["integrity.checkpointGet", "integrity.checkpointResolveParked", "prune"]);
	});

	it.each([
		["failed:integrity-unverified", 422, "failed", "failed"],
		["degraded:integrity-unverified", 503, "incomplete", "unavailable"],
	])("keeps the backup on %s", async (checkpointStatus, httpStatus, status, outcomeStatus) => {
		const events: string[] = [];
		register("degraded:integrity-unverified", events, { current: backupPath }, checkpointStatus);
		const response = await post();
		expect(response.status).toBe(httpStatus);
		expect(await response.json()).toMatchObject({
			status,
			checkpointStatus,
			migrationBackupPending: true,
			outcome: { status: outcomeStatus },
			success: false,
		});
		expect(events).toEqual(["integrity.checkpointGet", "integrity.checkpointResolveParked"]);
	});
});

describe("POST /api/troubleshoot/exec", () => {
	it("pauses child output for slow consumers and terminates it when the client disconnects", async () => {
		const script = [
			"const chunk = 'x'.repeat(64 * 1024);",
			"(async () => { for (let i = 0; i < 256; i++) if (!process.stdout.write(chunk)) await new Promise((resolve) => process.stdout.once('drain', resolve)); setInterval(() => {}, 1000); })();",
		].join("\n");
		let child: ChildProcess | undefined;
		const app = makeApp({
			resolveExecutable: () => process.execPath,
			spawnCommand: (_command, _args, options) => {
				child = spawnHidden(process.execPath, ["-e", script], options);
				return child;
			},
		});
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				return app.fetch(request);
			},
		});
		const serverPort = server.port;
		let socket: ReturnType<typeof createConnection> | undefined;

		try {
			if (serverPort === undefined) throw new Error("Troubleshoot test server did not bind a port");
			const client = createConnection({ host: "127.0.0.1", port: serverPort });
			socket = client;
			await new Promise<void>((resolve, reject) => {
				client.once("connect", resolve);
				client.once("error", reject);
			});
			client.on("error", () => undefined);
			const body = JSON.stringify({ key: "status" });
			client.write(
				[
					"POST /api/troubleshoot/exec HTTP/1.1",
					`Host: 127.0.0.1:${serverPort}`,
					"Content-Type: application/json",
					`Content-Length: ${Buffer.byteLength(body)}`,
					"Connection: keep-alive",
					"",
					body,
				].join("\r\n"),
			);

			const spawnDeadline = Date.now() + 2_000;
			while (child === undefined && Date.now() < spawnDeadline) {
				await new Promise<void>((resolve) => setTimeout(resolve, 5));
			}
			const spawnedChild = child;
			if (!spawnedChild) throw new Error("Troubleshoot route did not spawn a child process");

			const pauseDeadline = Date.now() + 5_000;
			while (!spawnedChild.stdout?.isPaused() && Date.now() < pauseDeadline) {
				await new Promise<void>((resolve) => setTimeout(resolve, 5));
			}
			expect(spawnedChild.stdout?.isPaused()).toBe(true);

			client.destroy();
			if (spawnedChild.exitCode === null && spawnedChild.signalCode === null) {
				await new Promise<void>((resolve, reject) => {
					const timeout = setTimeout(
						() => reject(new Error("Troubleshoot child did not stop after client disconnect")),
						5_000,
					);
					spawnedChild.once("close", () => {
						clearTimeout(timeout);
						resolve();
					});
				});
			}
			expect(spawnedChild.exitCode !== null || spawnedChild.signalCode !== null).toBe(true);
			if (process.platform !== "win32") expect(spawnedChild.signalCode).toBe("SIGTERM");
		} finally {
			socket?.destroy();
			if (child && child.exitCode === null && child.signalCode === null) {
				child.kill("SIGTERM");
				await new Promise<void>((resolve) => child?.once("close", () => resolve()));
			}
			server.stop(true);
		}
	});
});

describe("POST /api/troubleshoot/exec output framing", () => {
	it("streams one oversized child chunk without terminating the child", async () => {
		let child: ChildProcess | null = null;
		let stdout: PassThrough | undefined;
		const response = await makeApp({
			resolveExecutable: () => process.execPath,
			spawnCommand: () => {
				const spawned = spawnHidden(process.execPath, ["-e", "setTimeout(() => process.exit(0), 1000)"], {
					stdio: "pipe",
				});
				child = spawned;
				stdout = new PassThrough();
				spawned.stdout = stdout;
				spawned.stderr = new PassThrough();
				return spawned;
			},
		}).request("/api/troubleshoot/exec", {
			method: "POST",
			headers: requestHeaders(),
			body: JSON.stringify({ key: "status" }),
		});
		const spawnedChild = child;
		const childStdout = stdout;
		if (!spawnedChild || !childStdout) throw new Error("Troubleshoot route did not expose child output");

		try {
			const frameChars = 32 * 1024;
			const expectedOutput = `${"x".repeat(frameChars - 1)}😀${"x".repeat(256 * 1024 - frameChars - 1)}`;
			childStdout.end(Buffer.from(expectedOutput, "utf8"));
			const body = await response.text();
			if (spawnedChild.exitCode === null && spawnedChild.signalCode === null) {
				await new Promise<void>((resolve) => spawnedChild.once("close", () => resolve()));
			}

			const stdoutPayload = [...body.matchAll(/^data: (.+)$/gm)]
				.map((match) => {
					const payload: unknown = JSON.parse(match[1] ?? "");
					if (
						typeof payload !== "object" ||
						payload === null ||
						!("type" in payload) ||
						payload.type !== "stdout" ||
						!("data" in payload) ||
						typeof payload.data !== "string"
					)
						return "";
					return payload.data;
				})
				.join("");
			expect(stdoutPayload).toBe(expectedOutput);
			expect(body).not.toContain("event: overflow");
			expect(spawnedChild.exitCode).toBe(0);
			expect(spawnedChild.signalCode).toBeNull();
		} finally {
			if (spawnedChild.exitCode === null && spawnedChild.signalCode === null) {
				await new Promise<void>((resolve) => {
					spawnedChild.once("close", () => resolve());
					spawnedChild.kill("SIGTERM");
				});
			}
		}
	});
});

describe("POST /api/troubleshoot/exec daemon lifecycle (#1797)", () => {
	it("hands restart to the daemon lifecycle owner instead of signalling itself on a timer", async () => {
		const requests: string[] = [];
		let answer = "agent.yaml: invalid YAML syntax";
		registerDaemonLifecycle({
			agentsDir: "/unused",
			planRestart: () => ({
				mode: "replacement",
				command: [process.execPath, "-e", `console.log('signet-start-check:${JSON.stringify(answer || null)}')`],
				env: { ...process.env },
			}),
			run: ({ mode }, reason) => {
				requests.push(`${mode}:${reason}`);
			},
		});
		const kill = spyOn(process, "kill").mockImplementation(() => true);
		try {
			const restart = () =>
				makeApp({ resolveExecutable: () => null }).request("/api/troubleshoot/exec", {
					method: "POST",
					headers: requestHeaders(),
					body: JSON.stringify({ key: "daemon-restart" }),
				});
			const refused = await (await restart()).text();
			expect(refused).toContain('"type":"error"');
			expect(refused).toContain(answer);
			expect(refused).not.toContain('"type":"accepted"');
			expect(requests).toEqual([]);
			answer = "";
			const response = await restart();
			const body = await response.text();
			await new Promise((resolve) => setTimeout(resolve, 2500));
			expect(response.status).toBe(200);
			expect(requests).toEqual(["replacement:troubleshoot:restart"]);
			expect(body).toContain('"type":"accepted"');
			expect(body).not.toContain('"type":"exit"');
			expect(kill.mock.calls.filter(([pid]) => pid === process.pid)).toEqual([]);
		} finally {
			kill.mockRestore();
		}
	});

	for (const { launchd, exit } of [
		{ launchd: "unloads", exit: 0 },
		{ launchd: "refuses to unload", exit: 5 },
	]) {
		it(`reports a stop when launchd ${launchd} the job (#2637)`, async () => {
			const home = mkdtempSync(join(tmpdir(), "signet-troubleshoot-stop-"));
			const agentsDir = join(home, ".agents");
			const plist = launchdDaemonPlistPath(agentsDir, home);
			mkdirSync(dirname(plist), { recursive: true });
			writeFileSync(plist, "<plist></plist>");
			const launchctl = installFakeLaunchctl(home, { current: exit });
			const stops: string[] = [];
			registerDaemonLifecycle({
				agentsDir,
				env: { SIGNET_DAEMON_SERVICE: "launchd" },
				home,
				planRestart: () => {
					throw new Error("not a restart");
				},
				run: ({ mode }) => {
					stops.push(mode);
				},
			});
			try {
				const response = await makeApp().request("/api/troubleshoot/exec", {
					method: "POST",
					headers: requestHeaders(),
					body: JSON.stringify({ key: "daemon-stop" }),
				});
				const body = await response.text();
				expect(launchctl.calls()).toEqual([
					expect.stringMatching(/^bootout gui\/.*\/ai\.signet\.daemon\.[0-9a-f]{12}$/),
				]);
				expect(existsSync(plist)).toBe(exit !== 0);
				expect(stops).toEqual(exit === 0 ? ["stop"] : []);
				expect(body).toContain(exit === 0 ? '"type":"accepted"' : '"type":"error"');
				expect(body).toContain(exit === 0 ? "Stop accepted. The daemon is shutting down" : "Boot-out failed: 5");
				expect(body.includes('"type":"accepted"')).toBe(exit === 0);
			} finally {
				launchctl.restore();
				rmSync(home, { recursive: true, force: true });
			}
		});
	}
});

describe("POST /api/repair/re-embed", () => {
	it("rejects a zero batch size before opening the repair database", async () => {
		const response = await makeApp().request("/api/repair/re-embed", {
			method: "POST",
			headers: requestHeaders(),
			body: JSON.stringify({ agentId: "agent-relink", batchSize: 0 }),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ outcome: { status: "invalid", field: "batchSize" } });
	});
});

function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	if (process.platform !== "linux") return true;
	const stat = attempt(() => readFileSync(`/proc/${pid}/stat`, "utf8"));
	return stat !== undefined && stat[stat.lastIndexOf(")") + 2] !== "Z";
}

async function eventually(done: () => boolean, limitMs = 15_000): Promise<void> {
	const deadline = Date.now() + limitMs;
	while (!done()) {
		if (Date.now() > deadline) throw new Error("condition was not reached in time");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function within<T>(promise: Promise<T>, limitMs = 20_000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("the response did not end in time")), limitMs);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

describe.skipIf(process.platform === "win32")("POST /api/troubleshoot/exec process lifetime (#1798)", () => {
	const directories: string[] = [];
	const leftovers: number[] = [];
	let restoreTimers = (): void => {};

	afterEach(() => {
		restoreTimers();
		restoreTimers = () => {};
		for (const pid of leftovers.splice(0)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
		for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	});

	function shortenTimeLimits(): void {
		const original = globalThis.setTimeout;
		const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: () => void,
			delay?: number,
			...rest: unknown[]
		) => original(handler, delay === 60_000 || delay === 20 * 60_000 ? 1_500 : delay, ...rest)) as typeof setTimeout);
		restoreTimers = () => spy.mockRestore();
	}

	async function run(key: string, script: (directory: string) => string) {
		const directory = mkdtempSync(join(tmpdir(), "signet-troubleshoot-tree-"));
		directories.push(directory);
		const app = makeApp({
			resolveExecutable: () => process.execPath,
			spawnCommand: (_command, _args, options) => spawnHidden(process.execPath, ["-e", script(directory)], options),
		});
		const again = async () =>
			app.request("/api/troubleshoot/exec", {
				method: "POST",
				headers: requestHeaders(),
				body: JSON.stringify({ key }),
			});
		const response = await again();
		const pids = async (count: number): Promise<number[]> => {
			const path = join(directory, "pids");
			const read = () => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(Number) : []);
			await eventually(() => read().length >= count);
			leftovers.push(...read());
			return read();
		};
		return { directory, response, pids, again };
	}

	const stubborn = (directory: string): string =>
		`process.on("SIGTERM", () => require("node:fs").writeFileSync(${JSON.stringify(join(directory, "termed"))}, ""));
require("node:fs").appendFileSync(${JSON.stringify(join(directory, "pids"))}, process.pid + "\\n");
setInterval(() => {}, 1000);`;

	const withGrandchild = (directory: string, leader: string, stdio = "inherit"): string =>
		`require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(stubborn(directory))}], { stdio: "${stdio}" });
${leader}`;

	it("ends the whole tree at the time limit before reporting it, when the command ignores TERM", async () => {
		shortenTimeLimits();
		const { response, pids } = await run("status", (directory) => withGrandchild(directory, stubborn(directory)));
		const spawned = await pids(2);
		const body = await within(response.text());
		expect(spawned.filter(running)).toEqual([]);
		expect(body).toContain("limit and was stopped");
	}, 30_000);

	for (const stdio of ["inherit", "ignore"]) {
		it(`ends what a finished command left behind before reporting its exit (stdio: ${stdio})`, async () => {
			const { response, pids } = await run("sync", (directory) =>
				withGrandchild(
					directory,
					`const wait = setInterval(() => {
	if (!require("node:fs").existsSync(${JSON.stringify(join(directory, "pids"))})) return;
	clearInterval(wait);
	process.stdout.write("result", () => process.exit(0));
}, 10);`,
					stdio,
				),
			);
			const spawned = await pids(1);
			const body = await within(response.text());
			expect(spawned.filter(running)).toEqual([]);
			expect(body).toContain('"data":"result"');
			expect(body).toContain('"type":"exit","code":0');
		}, 30_000);
	}

	it("ends the whole tree when a slow reader of a read command disconnects", async () => {
		const { response, pids } = await run("status", (directory) =>
			withGrandchild(
				directory,
				`${stubborn(directory)}\nsetInterval(() => process.stdout.write("x".repeat(65536)), 5);`,
			),
		);
		const spawned = await pids(2);
		await response.body?.cancel();
		await eventually(() => spawned.filter(running).length === 0);
	}, 30_000);

	it("still kills a command that ignores TERM when the client disconnects after the time limit", async () => {
		shortenTimeLimits();
		const { directory, response, pids } = await run("status", stubborn);
		const spawned = await pids(1);
		await eventually(() => existsSync(join(directory, "termed")));
		await response.body?.cancel();
		await eventually(() => spawned.filter(running).length === 0);
	}, 30_000);

	it("keeps a retried command the only one after the first reached its time limit", async () => {
		shortenTimeLimits();
		const { response, pids, again } = await run("sync", (directory) => {
			const holder = `setTimeout(() => {}, 2_000)`;
			return `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(holder)}], { stdio: "inherit", detached: true }).unref();
require("node:fs").appendFileSync(${JSON.stringify(join(directory, "pids"))}, process.pid + "\\n");
setInterval(() => {}, 1000);`;
		});
		await pids(1);
		expect(await within(response.text())).toContain("limit and was stopped");
		const retried = await again();
		expect(retried.status).toBe(200);
		const seen: number[] = [];
		for (let attempt = 0; attempt < 10; attempt += 1) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			const extra = await again();
			seen.push(extra.status);
			if (extra.status === 200) void extra.body?.cancel();
		}
		expect(new Set(seen)).toEqual(new Set([409]));
		await within(retried.text());
		await pids(2);
	}, 30_000);

	it("accepts a command again once a process that could not be stopped is gone", async () => {
		const { directory, response, pids, again } = await run("sync", (directory) =>
			withGrandchild(
				directory,
				`const wait = setInterval(() => {
	if (!require("node:fs").existsSync(${JSON.stringify(join(directory, "pids"))})) return;
	clearInterval(wait);
	process.exit(0);
}, 10);`,
				"ignore",
			),
		);
		const kill = process.kill.bind(process);
		const spy = spyOn(process, "kill").mockImplementation((pid, signal) =>
			pid < 0 && signal !== 0 ? true : kill(pid, signal),
		);
		try {
			const [survivor = 0] = await pids(1);
			expect(await within(response.text())).toContain("could not be stopped and may still be running");
			expect((await again()).status).toBe(409);
			kill(survivor, "SIGKILL");
		} finally {
			spy.mockRestore();
		}
		rmSync(join(directory, "pids"));
		const deadline = Date.now() + 5_000;
		let next = await again();
		while (next.status === 409 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			next = await again();
		}
		expect(next.status).toBe(200);
		const spawned = await pids(1);
		expect(await within(next.text())).toContain('"type":"exit","code":0');
		expect(spawned.filter(running)).toEqual([]);
	}, 40_000);

	it("lets a command that changes something run to its end after the client disconnects", async () => {
		const { directory, response, pids, again } = await run(
			"sync",
			(directory) => `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(join(directory, "pids"))}, process.pid + "\\n");
const wait = setInterval(() => {
	if (!fs.existsSync(${JSON.stringify(join(directory, "gate"))})) return;
	clearInterval(wait);
	process.stdout.write("x".repeat(4 * 1024 * 1024), () => fs.writeFileSync(${JSON.stringify(join(directory, "done"))}, ""));
}, 10);`,
		);
		const spawned = await pids(1);
		await response.body?.cancel();
		const repeated = await again();
		expect(repeated.status).toBe(409);
		expect(await repeated.json()).toEqual({ error: "signet sync is already running" });
		writeFileSync(join(directory, "gate"), "");
		await eventually(() => existsSync(join(directory, "done")) || spawned.filter(running).length === 0);
		await eventually(() => spawned.filter(running).length === 0);
		expect(existsSync(join(directory, "done"))).toBe(true);
		const deadline = Date.now() + 15_000;
		let next = await again();
		while (next.status === 409 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			next = await again();
		}
		expect(await within(next.text())).toContain('"type":"exit","code":0');
	}, 30_000);
});
