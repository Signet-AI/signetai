import "../../../../../tests/support/connector-safety.js";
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
		const database = new Database(dbPath);
		database.exec(
			"CREATE TABLE telemetry_events (event TEXT, queue TEXT, timestamp TEXT, unsent INTEGER); CREATE INDEX idx_telemetry_events_event ON telemetry_events(event)",
		);
		database.close();
		const owner = createDbOwnerClient({ dbPath });
		try {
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

	it("runs a Node ESM repair child and verifies its committed indexes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "integrity-repair-success-"));
		const dbPath = join(dir, "memory.db");
		const database = new Database(dbPath);
		database.exec(
			"CREATE TABLE telemetry_events (event TEXT, queue TEXT, timestamp TEXT, unsent INTEGER); CREATE INDEX idx_telemetry_events_event ON telemetry_events(event); CREATE INDEX idx_telemetry_events_queue ON telemetry_events(queue); CREATE INDEX idx_telemetry_events_timestamp ON telemetry_events(timestamp); CREATE INDEX idx_telemetry_events_unsent ON telemetry_events(unsent)",
		);
		database.close();
		const { accessor } = fakeAccessor({ telemetryMessage: "index mismatch", repairAfterFirstTelemetryCheck: true });
		let auditCalls = 0;

		const result = await repairTelemetryIndexes(
			accessor,
			(db) => {
				auditCalls += 1;
				db.exec("INSERT INTO repair_audit VALUES (1)");
			},
			{
				dbPath,
				repairTimeoutMs: 5_000,
				repairRuntimePath: "node",
			},
		);

		expect(result.state).toBe("repaired");
		expect(result.rebuiltIndexes).toHaveLength(4);
		expect(auditCalls).toBe(1);
		const verification = new Database(dbPath);
		const verificationStatement = verification.prepare("PRAGMA integrity_check(telemetry_events)");
		expect(verificationStatement.all()).toEqual([{ integrity_check: "ok" }]);
		verificationStatement.finalize();
		verification.close();
		await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
	});

	it("waits for a concurrent writer before repairing telemetry indexes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "integrity-repair-busy-"));
		const dbPath = join(dir, "memory.db");
		const database = new Database(dbPath);
		database.exec(
			"PRAGMA journal_mode = WAL; CREATE TABLE telemetry_events (event TEXT, queue TEXT, timestamp TEXT, unsent INTEGER); CREATE INDEX idx_telemetry_events_event ON telemetry_events(event); CREATE INDEX idx_telemetry_events_queue ON telemetry_events(queue); CREATE INDEX idx_telemetry_events_timestamp ON telemetry_events(timestamp); CREATE INDEX idx_telemetry_events_unsent ON telemetry_events(unsent); BEGIN IMMEDIATE",
		);
		const insert = database.prepare("INSERT INTO telemetry_events VALUES (?, ?, ?, ?)");
		insert.run("held", "queue", "now", 0);
		insert.finalize();
		const holdMs = 400;
		const startedAt = Date.now();
		const releaseTimer = setTimeout(() => {
			database.exec("COMMIT");
			database.close();
		}, holdMs);

		try {
			const result = await repairTelemetryIndexes(
				fakeAccessor({ telemetryMessage: "index mismatch", repairAfterFirstTelemetryCheck: true }).accessor,
				(db) => {
					db.exec("INSERT INTO repair_audit VALUES (1)");
				},
				{
					dbPath,
					repairTimeoutMs: 5_000,
					repairRuntimePath: "node",
				},
			);

			expect(result.state).toBe("repaired");
			expect(result.rebuiltIndexes).toHaveLength(4);
			expect(Date.now() - startedAt).toBeGreaterThanOrEqual(holdMs - 50);
			const verification = new Database(dbPath, { readonly: true });
			const verificationStatement = verification.prepare("PRAGMA integrity_check(telemetry_events)");
			expect(verificationStatement.all()).toEqual([{ integrity_check: "ok" }]);
			verificationStatement.finalize();
			verification.close();
		} finally {
			clearTimeout(releaseTimer);
			try {
				database.exec("ROLLBACK");
			} catch {}
			try {
				database.close();
			} catch {}
			rmSync(dir, { recursive: true, force: true });
		}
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

	it("fails closed when a production repair audit fails after verification", async () => {
		const dir = mkdtempSync(join(tmpdir(), "integrity-repair-audit-failure-"));
		const dbPath = join(dir, "memory.db");
		const markerPath = join(dir, "child-started");
		const workerPath = join(dir, "marker-worker.mjs");
		const database = new Database(dbPath);
		database.exec(
			"CREATE TABLE telemetry_events (event TEXT); CREATE INDEX idx_telemetry_events_event ON telemetry_events(event)",
		);
		database.close();
		writeFileSync(
			workerPath,
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerPath)}, "started"); process.stdout.write(JSON.stringify({ ok: true }) + "\\n");\n`,
		);

		const result = await repairTelemetryIndexes(
			fakeAccessor({ telemetryMessage: "index mismatch", repairAfterFirstTelemetryCheck: true }).accessor,
			() => {
				throw new Error("audit unavailable");
			},
			{ dbPath, repairWorkerPath: workerPath, repairRuntimePath: "node", repairTimeoutMs: 5_000 },
		);

		expect(result.state).toBe("corrupt");
		expect(result.telemetryCheck.messages).toContain("audit unavailable");
		expect(existsSync(markerPath)).toBe(true);
		rmSync(dir, { recursive: true, force: true });
	});

	it("does not audit a failed production repair child", async () => {
		const dir = mkdtempSync(join(tmpdir(), "integrity-repair-child-failure-"));
		const dbPath = join(dir, "memory.db");
		const workerPath = join(dir, "failed-repair-worker.mjs");
		const database = new Database(dbPath);
		database.exec(
			"CREATE TABLE telemetry_events (event TEXT); CREATE INDEX idx_telemetry_events_event ON telemetry_events(event)",
		);
		database.close();
		writeFileSync(workerPath, 'process.stderr.write("repair failed"); process.exitCode = 1;\n');
		let auditCalls = 0;

		const result = await repairTelemetryIndexes(
			fakeAccessor({ telemetryMessage: "index mismatch" }).accessor,
			() => {
				auditCalls += 1;
			},
			{ dbPath, repairWorkerPath: workerPath, repairRuntimePath: "node", repairTimeoutMs: 5_000 },
		);

		expect(result.state).toBe("corrupt");
		expect(result.telemetryCheck.messages).toContain("telemetry index repair worker exited with code 1: repair failed");
		expect(auditCalls).toBe(0);
		rmSync(dir, { recursive: true, force: true });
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
		const database = new Database(dbPath);
		database.exec(
			"CREATE TABLE check_me (value TEXT); CREATE TABLE telemetry_events (event TEXT); CREATE INDEX telemetry_event_idx ON telemetry_events(event)",
		);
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

	it("does not pass profiler or inspector env to the telemetry repair child", async () => {
		const dir = mkdtempSync(join(tmpdir(), "integrity-repair-worker-env-"));
		const dbPath = join(dir, "memory.db");
		const markerPath = join(dir, "worker-env.json");
		const workerPath = join(dir, "env-repair-worker.mjs");
		const database = new Database(dbPath);
		database.exec(
			"CREATE TABLE telemetry_events (event TEXT); CREATE INDEX idx_telemetry_events_event ON telemetry_events(event)",
		);
		database.close();
		writeFileSync(
			workerPath,
			[
				'import { writeFileSync } from "node:fs";',
				`const keys = ["BUN_INSPECT", "BUN_OPTIONS", "NODE_OPTIONS", "SIGNET_INSPECTOR_HANDOFF", "SIGNET_INSPECTOR_PUBLIC", "SIGNET_INSPECTOR_PROXY_PUBLIC", "SIGNET_INSPECTOR_PROXY_TARGET"]; writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify(Object.fromEntries(keys.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]))));`,
				'process.stdout.write(JSON.stringify({ ok: true }) + "\\n");',
			].join("\n"),
		);
		const keys = [
			"BUN_INSPECT",
			"BUN_OPTIONS",
			"NODE_OPTIONS",
			"SIGNET_INSPECTOR_HANDOFF",
			"SIGNET_INSPECTOR_PUBLIC",
			"SIGNET_INSPECTOR_PROXY_PUBLIC",
			"SIGNET_INSPECTOR_PROXY_TARGET",
		] as const;
		const previous = keys.map((key) => [key, process.env[key]] as const);
		for (const key of keys) process.env[key] = `test-${key}`;
		try {
			const result = await repairTelemetryIndexes(
				fakeAccessor({ telemetryMessage: "index mismatch", repairAfterFirstTelemetryCheck: true }).accessor,
				(db) => db.exec("audit"),
				{
					dbPath,
					repairWorkerPath: workerPath,
					repairRuntimePath: "node",
					repairTimeoutMs: 5_000,
				},
			);
			expect(result.state).toBe("repaired");
			expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({
				BUN_OPTIONS: `--preload=${fileURLToPath(new URL("../../../../../tests/support/block-live-daemon.cjs", import.meta.url))} `,
				NODE_OPTIONS: `--require ${fileURLToPath(new URL("../../../../../tests/support/block-live-daemon.cjs", import.meta.url))} `,
			});
		} finally {
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(dir, { recursive: true, force: true });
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

	it("kills a telemetry repair child at its deadline without corrupting the database", async () => {
		const dir = mkdtempSync(join(tmpdir(), "integrity-repair-timeout-"));
		const dbPath = join(dir, "memory.db");
		const workerPath = join(dir, "blocking-repair-worker.mjs");
		const database = new Database(dbPath);
		database.exec("CREATE TABLE repair_fixture (value TEXT)");
		database.close();
		writeFileSync(workerPath, 'process.stdout.write("started\\n"); setTimeout(() => {}, 1000);\n');

		const result = await repairTelemetryIndexes(
			fakeAccessor({ telemetryMessage: "index mismatch" }).accessor,
			undefined,
			{
				dbPath,
				repairWorkerPath: workerPath,
				repairTimeoutMs: 25,
			},
		);

		expect(result.state).toBe("unavailable");
		expect(result.phase).toBe("timed_out");
		const verified = new Database(dbPath, { readonly: true });
		const verificationStatement = verified.prepare("SELECT COUNT(*) AS n FROM repair_fixture");
		expect(verificationStatement.get()).toEqual({ n: 0 });
		verificationStatement.finalize();
		verified.close();
		await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
	});

	it("rejects a concurrent direct-DB child instead of spawning another one", async () => {
		const dir = mkdtempSync(join(tmpdir(), "integrity-admission-"));
		const dbPath = join(dir, "memory.db");
		const workerPath = join(dir, "blocking-repair-worker.mjs");
		const markerPath = join(dir, "started");
		const database = new Database(dbPath);
		database.exec(
			"CREATE TABLE telemetry_events (event TEXT); CREATE INDEX telemetry_event_idx ON telemetry_events(event)",
		);
		database.close();
		writeFileSync(
			workerPath,
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerPath)}, "started"); setTimeout(() => {}, 1000);\n`,
		);

		const options = {
			dbPath,
			repairWorkerPath: workerPath,
			repairRuntimePath: "node",
			repairTimeoutMs: 250,
		} as const;
		const firstRun = repairTelemetryIndexes(
			fakeAccessor({ telemetryMessage: "index mismatch" }).accessor,
			undefined,
			options,
		);
		try {
			for (let attempt = 0; attempt < 40 && !existsSync(markerPath); attempt += 1) await Bun.sleep(5);
			expect(existsSync(markerPath)).toBe(true);

			const secondResult = await repairTelemetryIndexes(
				fakeAccessor({ telemetryMessage: "index mismatch" }).accessor,
				undefined,
				options,
			);
			expect(secondResult.state).toBe("unavailable");
			expect(secondResult.telemetryCheck.messages).toContain("database integrity child is already running");

			const firstResult = await firstRun;
			expect(firstResult.state).toBe("unavailable");
			expect(firstResult.phase).toBe("timed_out");
		} finally {
			await firstRun;
			rmSync(dir, { recursive: true, force: true });
		}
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
