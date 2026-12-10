import "../../../../../tests/support/connector-safety.js";
import { migrate, openConnection } from "@signet/core-binding";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	getDatabaseIntegrityStatus,
	publishDatabaseIntegrityStatus,
	resetGlobalIntegrityLatch,
	repairTelemetryIndexes,
	runDeferredIntegrityCheck,
	type DatabaseIntegrityProgress,
	updateDatabaseIntegrityStatus,
} from "./integrity";
import { createDbOwnerClient } from "../owner/client";
import type { DbAccessor, ReadDb, WriteDb } from "../owner/accessor";

function fakeAccessor(options: {
	readonly quickMessage?: string;
	readonly telemetryMessage?: string;
	readonly repairAfterFirstTelemetryCheck?: boolean;
}): {
	readonly accessor: DbAccessor;
	readonly reindexed: string[];
} {
	let repaired = false;
	let telemetryChecks = 0;
	const reindexed: string[] = [];
	const readDb: ReadDb = {
		prepare(sql: string) {
			return {
				run(): { readonly changes: number } {
					return { changes: 0 };
				},
				get(): undefined {
					return undefined;
				},
				all<Row = unknown>(): Row[] {
					if (sql === "PRAGMA quick_check") return [{ quick_check: options.quickMessage ?? "ok" }] as Row[];
					if (sql === "PRAGMA integrity_check(telemetry_events)") {
						telemetryChecks += 1;
						const externallyRepaired = options.repairAfterFirstTelemetryCheck === true && telemetryChecks > 1;
						return [
							{ integrity_check: repaired || externallyRepaired ? "ok" : (options.telemetryMessage ?? "ok") },
						] as Row[];
					}
					if (
						sql ===
						"SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'telemetry_events' AND sql IS NOT NULL ORDER BY name"
					) {
						return [
							{ name: "idx_telemetry_events_event" },
							{ name: "idx_telemetry_events_queue" },
							{ name: "idx_telemetry_events_timestamp" },
							{ name: "idx_telemetry_events_unsent" },
						] as Row[];
					}
					throw new Error(`unexpected query: ${sql}`);
				},
			};
		},
	};
	const writeDb: WriteDb = {
		exec(sql: string): void {
			repaired = true;
			reindexed.push(sql);
		},
		prepare(_sql: string) {
			return {
				run(): { readonly changes: number } {
					return { changes: 0 };
				},
				get(): undefined {
					return undefined;
				},
				all<Row = unknown>(): Row[] {
					return [] as Row[];
				},
			};
		},
	};
	const accessor: DbAccessor = {
		withReadDb<T>(fn: (db: ReadDb) => T): T {
			return fn(readDb);
		},
		withReadDbAsync<T>(fn: (db: ReadDb) => Promise<T>): Promise<T> {
			return fn(readDb);
		},
		withWriteTx<T>(fn: (db: WriteDb) => T): T {
			return fn(writeDb);
		},
		withWriteTxAsync<T>(fn: (db: WriteDb) => T): Promise<T> {
			return Promise.resolve(fn(writeDb));
		},
		checkpointWal(): void {},
		incrementalVacuum(): number {
			return 0;
		},
		close(): void {},
	};
	return { accessor, reindexed };
}

async function withCorruptTelemetry(
	run: (owner: ReturnType<typeof createDbOwnerClient>, path: string) => Promise<void>,
): Promise<void> {
	const directory = mkdtempSync(join(tmpdir(), "owner-telemetry-repair-"));
	const path = join(directory, "signet.db");
	const db = openConnection(path, { networkFilesystem: false, now: new Date().toISOString() });
	db.exec(
		"INSERT INTO telemetry_events(id,event,timestamp,properties,created_at) VALUES('fixture','event','timestamp','{}','fixed'); CREATE INDEX fixture_telemetry_mismatch ON telemetry_events(event); PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql='CREATE INDEX fixture_telemetry_mismatch ON telemetry_events(timestamp)' WHERE name='fixture_telemetry_mismatch'; PRAGMA writable_schema=OFF",
	);
	db.close();
	const owner = createDbOwnerClient({ dbPath: path });
	try {
		await owner.initialize(directory);
		await run(owner, path);
	} finally {
		await owner.close();
		rmSync(directory, { recursive: true, force: true });
	}
}

function incrementalProgress(overrides: Partial<DatabaseIntegrityProgress> = {}): DatabaseIntegrityProgress {
	return {
		checkpointKey: "database.quick-check",
		phase: "complete",
		checkedObjects: 3,
		skippedObjects: 0,
		failedObjects: 0,
		remainingObjects: 0,
		lastObject: "table:gamma",
		databasePagesObserved: 3,
		databaseBytesObserved: 12_288,
		elapsedMs: 4,
		ownerQueueAdmissionMs: 0,
		ownerExecutionMs: 1,
		cancellationReason: null,
		degradationReason: null,
		...overrides,
	};
}

afterEach(async () => {
	await repairTelemetryIndexes(fakeAccessor({}).accessor);
});

describe("telemetry database integrity recovery (#1360)", () => {
	it("runs quick_check and telemetry verification through the DB owner", async () => {
		const dir = mkdtempSync(join(tmpdir(), "integrity-owner-"));
		const dbPath = join(dir, "memory.db");
		migrate(dbPath, { networkFilesystem: false, now: new Date().toISOString() });
		const owner = createDbOwnerClient({ dbPath });
		try {
			await owner.initialize(dir);
			const result = await repairTelemetryIndexes(fakeAccessor({}).accessor, undefined, {
				owner,
				repairTimeoutMs: 5_000,
			});
			expect(result.state).toBe("healthy");
			expect(result.quickCheck.ok).toBe(true);
			expect(result.telemetryCheck.ok).toBe(true);
			expect(result.ownerState).toBe("ready");
			expect(result.ownerGeneration).toBe(1);
		} finally {
			await owner.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rebuilds disposable telemetry indexes after quick_check misses the mismatch", async () => {
		const { accessor, reindexed } = fakeAccessor({
			telemetryMessage: "row 111120 missing from index idx_telemetry_events_event",
		});

		const result = await repairTelemetryIndexes(accessor);

		expect(result.state).toBe("repaired");
		expect(result.quickCheck.ok).toBe(true);
		expect(result.telemetryCheck.ok).toBe(true);
		expect(reindexed).toEqual([
			'REINDEX "idx_telemetry_events_event"',
			'REINDEX "idx_telemetry_events_queue"',
			'REINDEX "idx_telemetry_events_timestamp"',
			'REINDEX "idx_telemetry_events_unsent"',
		]);
	});

	it("repairs through the owner and verifies committed indexes", async () => {
		await withCorruptTelemetry(async (owner) => {
			const result = await repairTelemetryIndexes(fakeAccessor({}).accessor, undefined, {
				owner,
				repairTimeoutMs: 5000,
				ownerAudit: () => [
					{
						sql: "INSERT INTO telemetry_events(id,event,timestamp,properties,created_at) VALUES('audit','audit','fixed','{}','fixed')",
						result: "run",
					},
				],
			});
			expect(result.state).toBe("repaired");
			expect(result.rebuiltIndexes).toContain("fixture_telemetry_mismatch");
			const rows = await owner.submit(
				{
					kind: "query",
					statement: { sql: "SELECT count(*) n FROM telemetry_events WHERE id='audit'", result: "get", readonly: true },
				},
				{ lane: "read", operation: "test.audit", deadlineMs: 5000 },
			).result;
			expect(rows).toEqual({ n: 1 });
			expect((await repairTelemetryIndexes(fakeAccessor({}).accessor, undefined, { owner })).state).toBe("healthy");
		});
	});

	it("waits for a concurrent writer before owner repair", async () => {
		await withCorruptTelemetry(async (owner, path) => {
			const writer = openConnection(path, {
				lock: "external",
				joinEpoch: owner.health().coreEpoch,
				networkFilesystem: false,
				now: new Date().toISOString(),
			});
			writer.exec("BEGIN IMMEDIATE");
			const started = Date.now();
			const timer = setTimeout(() => writer.exec("COMMIT"), 400);
			try {
				const result = await repairTelemetryIndexes(fakeAccessor({}).accessor, undefined, {
					owner,
					repairTimeoutMs: 5000,
				});
				expect(result.state).toBe("repaired");
				expect(result.rebuiltIndexes).toContain("fixture_telemetry_mismatch");
				expect(Date.now() - started).toBeGreaterThanOrEqual(350);
			} finally {
				clearTimeout(timer);
				if (writer.inTransaction) writer.exec("ROLLBACK");
				writer.close();
			}
		});
	});

	it("audits the repair inside the write transaction", async () => {
		const { accessor } = fakeAccessor({ telemetryMessage: "index mismatch" });
		let auditedIndexes: readonly string[] = [];
		let detectionMessages: readonly string[] = [];

		const result = await repairTelemetryIndexes(accessor, (_db, indexes, messages) => {
			auditedIndexes = indexes;
			detectionMessages = messages;
		});

		expect(result.state).toBe("repaired");
		expect(auditedIndexes).toEqual([
			"idx_telemetry_events_event",
			"idx_telemetry_events_queue",
			"idx_telemetry_events_timestamp",
			"idx_telemetry_events_unsent",
		]);
		expect(detectionMessages).toEqual(["index mismatch"]);
	});

	it("fails closed when the repair audit cannot be written", async () => {
		const { accessor } = fakeAccessor({ telemetryMessage: "index mismatch" });

		const result = await repairTelemetryIndexes(accessor, () => {
			throw new Error("memory_history unavailable");
		});

		expect(result.state).toBe("corrupt");
		expect(result.rebuiltIndexes).toEqual([]);
		expect(result.telemetryCheck.messages).toContain("memory_history unavailable");
	});

	it("rolls back owner repair when its audit fails", async () => {
		await withCorruptTelemetry(async (owner) => {
			const result = await repairTelemetryIndexes(fakeAccessor({}).accessor, undefined, {
				owner,
				ownerAudit: () => [{ sql: "INSERT INTO missing_repair_audit VALUES(1)", result: "run" }],
			});
			expect(result.state).toBe("corrupt");
			expect(result.rebuiltIndexes).toEqual([]);
			expect(result.telemetryCheck.messages.join(" ")).toContain("missing_repair_audit");
		});
	});

	it("does not commit audit for a failed owner repair", async () => {
		await withCorruptTelemetry(async (owner) => {
			const result = await repairTelemetryIndexes(fakeAccessor({}).accessor, undefined, {
				owner,
				ownerAudit: () => [
					{ sql: "CREATE TABLE rollback_repair_audit(value TEXT)", result: "run" },
					{ sql: "INSERT INTO nonexistent_repair_target VALUES(1)", result: "run" },
				],
			});
			expect(result.state).toBe("corrupt");
			expect(result.telemetryCheck.messages.join(" ")).toContain("nonexistent_repair_target");
			const audit = await owner.submit(
				{
					kind: "query",
					statement: {
						sql: "SELECT name FROM sqlite_schema WHERE name='rollback_repair_audit'",
						result: "all",
						readonly: true,
					},
				},
				{ lane: "read", operation: "test.rollback", deadlineMs: 5000 },
			).result;
			expect(audit).toEqual([]);
		});
	});

	it("does not rewrite an unrelated database when quick_check fails", async () => {
		const { accessor, reindexed } = fakeAccessor({
			quickMessage: "database disk image is malformed",
			telemetryMessage: "row 111120 missing from index idx_telemetry_events_event",
		});

		const result = await repairTelemetryIndexes(accessor);

		expect(result.state).toBe("corrupt");
		expect(result.quickCheck.ok).toBe(false);
		expect(reindexed).toEqual([]);
	});
});

describe("deferred database integrity recovery (#1513)", () => {
	it("keeps confirmed corruption fail-closed after the worker reports it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "integrity-corrupt-"));
		const workerPath = join(dir, "corrupt-worker.mjs");
		writeFileSync(
			workerPath,
			'process.stdout.write(JSON.stringify({ type: "result", result: { quickCheck: { ok: false, messages: ["database disk image is malformed"] } } }) + "\\n");\n',
		);

		const result = await runDeferredIntegrityCheck(fakeAccessor({}).accessor, "/tmp/not-used.db", {
			workerPath,
			timeoutMs: 1000,
		});

		expect(result.state).toBe("corrupt");
		expect(result.phase).toBe("complete");
		expect(result.quickCheck.messages).toEqual(["database disk image is malformed"]);
		expect(result.repairGuidance).toContain("back up the database");
	});

	it("uses the bounded worker for a healthy SQLite database", async () => {
		const dir = mkdtempSync(join(tmpdir(), "integrity-healthy-"));
		const dbPath = join(dir, "memory.db");
		const database = new Database(dbPath);
		database.exec("CREATE TABLE check_me (value TEXT)");
		database.close();

		const result = await runDeferredIntegrityCheck(fakeAccessor({}).accessor, dbPath, { timeoutMs: 5000 });

		expect(result.state).toBe("healthy");
		expect(result.phase).toBe("complete");
		expect(result.quickCheck.ok).toBe(true);
	});

	it("routes owner checks through the DB owner without launching the direct-DB child", async () => {
		const dir = mkdtempSync(join(tmpdir(), "integrity-owner-deferred-"));
		const dbPath = join(dir, "memory.db");
		migrate(dbPath, { networkFilesystem: false, now: new Date().toISOString() });
		const database = new Database(dbPath);
		database.exec("CREATE TABLE check_me (value TEXT)");
		database.close();
		const owner = createDbOwnerClient({ dbPath });
		let childStarted = false;
		try {
			const result = await runDeferredIntegrityCheck(fakeAccessor({}).accessor, dbPath, {
				owner,
				workerPath: join(dir, "must-not-launch.mjs"),
				onWorkerStarted: () => {
					childStarted = true;
				},
				timeoutMs: 5_000,
				ownerTimeoutMs: 5_000,
			});

			expect(result.state).toBe("healthy");
			expect(result.ownerState).toBe("ready");
			expect(childStarted).toBe(false);
		} finally {
			await owner.close();
			await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
		}
	});

	it("handles worker construction failures as unavailable", async () => {
		const result = await runDeferredIntegrityCheck(fakeAccessor({}).accessor, "/tmp/not-used.db", {
			workerPath: "/tmp/missing-database-integrity-worker.mjs",
			timeoutMs: 1000,
		});

		expect(result.state).toBe("unavailable");
		expect(result.phase).toBe("complete");
		expect(result.repairGuidance).toContain("back up the database");
	});

	it("does not pass profiler or inspector env to the integrity child", async () => {
		const dir = mkdtempSync(join(tmpdir(), "integrity-worker-env-"));
		const markerPath = join(dir, "worker-env.json");
		const workerPath = join(dir, "env-worker.mjs");
		writeFileSync(
			workerPath,
			[
				'import { writeFileSync } from "node:fs";',
				`writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ bunInspect: process.env.BUN_INSPECT, bunOptions: process.env.BUN_OPTIONS, handoff: process.env.SIGNET_INSPECTOR_HANDOFF, public: process.env.SIGNET_INSPECTOR_PUBLIC, proxyPublic: process.env.SIGNET_INSPECTOR_PROXY_PUBLIC, proxyTarget: process.env.SIGNET_INSPECTOR_PROXY_TARGET }));`,
				'process.stdout.write(JSON.stringify({ type: "result", result: { quickCheck: { ok: true, messages: [] } } }) + "\\n");',
			].join("\n"),
		);
		const keys = [
			"BUN_INSPECT",
			"BUN_OPTIONS",
			"SIGNET_INSPECTOR_HANDOFF",
			"SIGNET_INSPECTOR_PUBLIC",
			"SIGNET_INSPECTOR_PROXY_PUBLIC",
			"SIGNET_INSPECTOR_PROXY_TARGET",
		] as const;
		const previous = keys.map((key) => [key, process.env[key]] as const);
		for (const key of keys) process.env[key] = `test-${key}`;
		try {
			const result = await runDeferredIntegrityCheck(fakeAccessor({}).accessor, "/tmp/not-used.db", {
				workerPath,
				timeoutMs: 1000,
			});
			expect(result.state).toBe("healthy");
			expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({
				bunOptions: `--preload=${fileURLToPath(new URL("../../../../../tests/support/block-live-daemon.cjs", import.meta.url))} `,
			});
		} finally {
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects retired repair runtime and worker overrides", async () => {
		for (const options of [
			{ repairRuntimePath: "node" },
			{ repairWorkerPath: "do-not-launch.mjs" },
			{ dbPath: "do-not-open.db" },
		]) {
			const retired = { quickCheck: { ok: true, messages: [] }, ...options };
			await expect(repairTelemetryIndexes(fakeAccessor({}).accessor, undefined, retired)).rejects.toThrow(
				"Repair children are retired; use the DB owner",
			);
		}
	});

	it("kills a synchronous scan at the deadline on a large fixture", async () => {
		const dir = mkdtempSync(join(tmpdir(), "integrity-large-"));
		const dbPath = join(dir, "memory.db");
		const workerPath = join(dir, "blocking-worker.mjs");
		const database = new Database(dbPath);
		database.exec("CREATE TABLE large_fixture (value TEXT)");
		database.exec(
			"WITH RECURSIVE numbers(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM numbers WHERE value < 250000) INSERT INTO large_fixture SELECT printf('fixture-%06d', value) FROM numbers",
		);
		database.close();
		writeFileSync(
			workerPath,
			[
				'import { Database } from "bun:sqlite";',
				"const dbPath = process.env.SIGNET_DATABASE_INTEGRITY_DB_PATH;",
				'if (dbPath === undefined) throw new Error("missing database path");',
				'process.stdout.write("started\\n");',
				"const database = new Database(dbPath, { readonly: true });",
				'while (true) database.prepare("PRAGMA quick_check").all();',
			].join("\n"),
		);

		const startedAt = Date.now();
		let scanStarted = false;
		const result = await runDeferredIntegrityCheck(fakeAccessor({}).accessor, dbPath, {
			workerPath,
			timeoutMs: 250,
			onWorkerStarted: () => {
				scanStarted = true;
			},
		});

		expect(scanStarted).toBe(true);
		expect(result.phase).toBe("timed_out");
		expect(Date.now() - startedAt).toBeLessThan(1_000);
		rmSync(dir, { recursive: true, force: true });
	});

	it("bounds a worker that does not complete and returns actionable guidance", async () => {
		const dir = mkdtempSync(join(tmpdir(), "integrity-timeout-"));
		const workerPath = join(dir, "slow-worker.mjs");
		writeFileSync(workerPath, "setTimeout(() => {}, 1000);\n");
		const result = await runDeferredIntegrityCheck(fakeAccessor({}).accessor, "/tmp/not-used.db", {
			workerPath,
			timeoutMs: 10,
		});

		expect(result.state).toBe("unavailable");
		expect(result.phase).toBe("timed_out");
		expect(result.repairGuidance).toContain("back up the database");
	});

	it("bounds owner repair at its deadline without corrupting the database", async () => {
		await withCorruptTelemetry(async (owner, path) => {
			const writer = openConnection(path, {
				lock: "external",
				joinEpoch: owner.health().coreEpoch,
				networkFilesystem: false,
				now: new Date().toISOString(),
			});
			writer.exec("BEGIN IMMEDIATE");
			try {
				const result = await repairTelemetryIndexes(fakeAccessor({}).accessor, undefined, {
					owner,
					repairTimeoutMs: 100,
				});
				expect(result.state).toBe("unavailable");
				expect(result.phase).toBe("timed_out");
			} finally {
				writer.exec("ROLLBACK");
				writer.close();
			}
		});
	});

	it("serializes concurrent repair requests on the same owner", async () => {
		await withCorruptTelemetry(async (owner) => {
			const results = await Promise.all([
				repairTelemetryIndexes(fakeAccessor({}).accessor, undefined, { owner }),
				repairTelemetryIndexes(fakeAccessor({}).accessor, undefined, { owner }),
			]);
			for (const result of results) expect(["healthy", "repaired"]).toContain(result.state);
			expect((await repairTelemetryIndexes(fakeAccessor({}).accessor, undefined, { owner })).state).toBe("healthy");
		});
	});
});

describe("integrity state severity merge", () => {
	beforeEach(() => {
		resetGlobalIntegrityLatch();
		updateDatabaseIntegrityStatus(incrementalProgress());
	});
	it("publishes incremental corruption and repair guidance over a degraded latch", () => {
		publishDatabaseIntegrityStatus("degraded", ["global verification incomplete"]);
		updateDatabaseIntegrityStatus(incrementalProgress({ failedObjects: 1 }), ["confirmed corruption"]);

		expect(getDatabaseIntegrityStatus()).toMatchObject({
			state: "corrupt",
			integrity: "confirmed corruption",
		});
		expect(getDatabaseIntegrityStatus().repairGuidance).toContain("back up the database");
		publishDatabaseIntegrityStatus("healthy");
		expect(getDatabaseIntegrityStatus()).toMatchObject({
			state: "corrupt",
			integrity: "confirmed corruption",
		});
	});

	it("retains a corrupt global latch over a healthy incremental result", () => {
		publishDatabaseIntegrityStatus("corrupt", ["global corruption"]);
		updateDatabaseIntegrityStatus(incrementalProgress());

		expect(getDatabaseIntegrityStatus()).toMatchObject({
			state: "corrupt",
			integrity: "global corruption",
		});
		publishDatabaseIntegrityStatus("healthy");
	});

	it("retains a degraded global latch over a healthy incremental result", () => {
		resetGlobalIntegrityLatch();
		publishDatabaseIntegrityStatus("degraded", ["degraded:integrity-unverified"]);
		updateDatabaseIntegrityStatus(incrementalProgress());

		expect(getDatabaseIntegrityStatus()).toMatchObject({
			state: "degraded",
			integrity: "degraded:integrity-unverified",
		});
		publishDatabaseIntegrityStatus("healthy");
	});

	it("does not downgrade a latched corrupt verdict during persistence retries", () => {
		resetGlobalIntegrityLatch();
		publishDatabaseIntegrityStatus("corrupt", ["confirmed corruption"]);
		publishDatabaseIntegrityStatus("degraded", ["degraded:integrity-unverified"]);

		expect(getDatabaseIntegrityStatus()).toMatchObject({
			state: "corrupt",
			integrity: "confirmed corruption",
		});

		resetGlobalIntegrityLatch();
		publishDatabaseIntegrityStatus("healthy");
		expect(getDatabaseIntegrityStatus().state).toBe("healthy");
	});
});
it("rejects retired repair child options before launching code", async () => {
	const directory = mkdtempSync(join(tmpdir(), "retired-repair-"));
	const workerPath = join(directory, "must-not-run.mjs");
	const marker = join(directory, "started");
	writeFileSync(
		workerPath,
		`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "started"); process.stdout.write(JSON.stringify({ ok: true }) + "\\n");`,
	);
	try {
		const retired = {
			quickCheck: { ok: true, messages: [] },
			dbPath: join(directory, "unused.db"),
			repairWorkerPath: workerPath,
		};
		await expect(
			repairTelemetryIndexes(fakeAccessor({ telemetryMessage: "index mismatch" }).accessor, undefined, retired),
		).rejects.toThrow("Repair children are retired; use the DB owner");
		expect(existsSync(marker)).toBe(false);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
