import { Database } from "bun:sqlite";
import { migrate, openConnection, type IntegrityStepResponse, type MaintenanceCommand } from "@signet/core-binding";
import { afterAll, beforeAll, afterEach, describe, expect, it } from "bun:test";
import { closeSync, copyFileSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDbOwnerClient, DbOwnerDeadlineError, DbOwnerError, type DbOwnerClient } from "../owner/client";
import {
	nextIncrementalIntegrityRetryDelay,
	runIncrementalDatabaseIntegrityCheck,
	readMigrationVerifyCheckpoint,
	type IncrementalIntegrityProgress,
} from "./incremental";
import {
	getDatabaseIntegrityStatus,
	publishDatabaseIntegrityStatus,
	resetGlobalIntegrityLatch,
	updateDatabaseIntegrityStatus,
} from "./integrity";

const templateDirectory = mkdtempSync(join(tmpdir(), "incremental-template-"));
const template = join(templateDirectory, "template.db");
beforeAll(() => {
	migrate(template, { networkFilesystem: false, now: new Date().toISOString() });
});
afterAll(() => {
	rmSync(templateDirectory, { recursive: true, force: true });
});

const patient = { runBudgetMs: 60_000, ownerDeadlineMs: 5_000 };

async function completeSweep(
	options: Omit<Parameters<typeof runIncrementalDatabaseIntegrityCheck>[0], "runBudgetMs" | "ownerDeadlineMs">,
) {
	const errors: string[] = [];
	for (let turn = 0; turn < 32; turn++) {
		const result = await runIncrementalDatabaseIntegrityCheck({ ...options, ...patient });
		errors.push(...result.errors);
		if (result.phase !== "running") return { ...result, errors };
	}
	throw new Error("Integrity sweep exceeded the fixture's bounded frontier");
}

const resources: Array<{ readonly directory: string; readonly owner: ReturnType<typeof createDbOwnerClient> }> = [];

afterEach(async () => {
	for (const resource of resources.splice(0)) {
		await resource.owner.close();
		rmSync(resource.directory, { recursive: true, force: true });
	}
});

function testDatabase(path: string, options: { readonly readonly?: boolean } = {}) {
	const epoch = resources
		.find((resource) => join(resource.directory, "memory.db") === path && resource.owner.health().state === "ready")
		?.owner.health().coreEpoch;
	return openConnection(path, {
		...(epoch === undefined || options.readonly ? { repair: true } : { joinEpoch: epoch, repair: false }),
		networkFilesystem: false,
		lock: "external",
		...options,
		now: new Date().toISOString(),
	});
}

function makeDatabase(): {
	readonly directory: string;
	readonly path: string;
	readonly owner: ReturnType<typeof createDbOwnerClient>;
	readonly objects: number;
} {
	const directory = mkdtempSync(join(tmpdir(), "incremental-integrity-"));
	const path = join(directory, "memory.db");
	copyFileSync(template, path);
	const database = testDatabase(path);
	database.exec("CREATE TABLE alpha (value TEXT); CREATE TABLE beta (value TEXT); CREATE TABLE gamma (value TEXT);");
	const objects =
		database
			.query(
				"SELECT count(*) n FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name <> 'db_integrity_checkpoints' AND type IN ('table','index','view','trigger')",
			)
			.get<{ n: number }>()?.n ?? 0;
	database.close();
	const owner = createDbOwnerClient({ dbPath: path });
	resources.push({ directory, owner });
	return { directory, path, owner, objects };
}

function recordingOwner(owner: DbOwnerClient, steps: IntegrityStepResponse[]): DbOwnerClient {
	return new Proxy(owner, {
		get(target, property) {
			if (property === "submit")
				return (request: Parameters<DbOwnerClient["submit"]>[0], options: Parameters<DbOwnerClient["submit"]>[1]) => {
					if (request.kind === "integrity" && request.command.op === "integrity.step") {
						const handle = target.submit<IntegrityStepResponse>(request, options);
						return {
							...handle,
							result: handle.result.then((result) => {
								steps.push(result);
								return result;
							}),
						};
					}
					return target.submit(request, options);
				};
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

describe("incremental database integrity maintenance (#1683)", () => {
	it("backs off abandoned slices and resets after progress", () => {
		expect(nextIncrementalIntegrityRetryDelay("timed_out", 0)).toBe(1_000);
		expect(nextIncrementalIntegrityRetryDelay("timed_out", 1_000)).toBe(2_000);
		expect(nextIncrementalIntegrityRetryDelay("unavailable", 16_000)).toBe(30_000);
		expect(nextIncrementalIntegrityRetryDelay("timed_out", 30_000)).toBe(30_000);
		expect(nextIncrementalIntegrityRetryDelay("running", 0)).toBe(1_000);
		expect(nextIncrementalIntegrityRetryDelay("running", 8_000)).toBe(1_000);
		expect(nextIncrementalIntegrityRetryDelay("complete", 8_000)).toBe(0);
	});

	it("re-steps checkpoint conflicts within the existing slice admission limit", async () => {
		const database = makeDatabase();
		await database.owner.initialize(database.directory);
		let conflicts = 1;
		let attempts = 0;
		const owner = new Proxy(database.owner, {
			get(target, property) {
				if (property === "submit")
					return (request: Parameters<DbOwnerClient["submit"]>[0], options: Parameters<DbOwnerClient["submit"]>[1]) => {
						if (request.kind === "integrity" && request.command.op === "integrity.step") {
							attempts++;
							if (conflicts > 0) {
								conflicts--;
								return {
									id: "conflict",
									cancel: () => false,
									result: Promise.reject(new DbOwnerError("CONFLICT", "Integrity checkpoint conflict")),
								};
							}
						}
						return target.submit(request, options);
					};
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const options = { owner, checkpointKey: "conflict.test", tablesPerRun: 2, maxWorkUnits: 2, ...patient };
		const progressed = await runIncrementalDatabaseIntegrityCheck(options);
		expect(progressed).toMatchObject({ phase: "running", checkedObjects: 1, errors: [] });
		expect(attempts).toBe(2);
		conflicts = 10;
		attempts = 0;
		const bounded = await runIncrementalDatabaseIntegrityCheck(options);
		expect(bounded).toMatchObject({ phase: "running", checkedObjects: 1, errors: [] });
		expect(attempts).toBe(2);
	});

	it("tolerates concurrent legacy checkpoint upgrades", async () => {
		const database = makeDatabase();
		const legacy = testDatabase(database.path);
		legacy.exec(`
            DROP TABLE db_integrity_checkpoints;
            DELETE FROM schema_migrations WHERE version=199;
			CREATE TABLE db_integrity_checkpoints (
				checkpoint_key TEXT PRIMARY KEY,
				cursor TEXT NOT NULL DEFAULT '',
				checked_tables INTEGER NOT NULL DEFAULT 0,
				failed_tables INTEGER NOT NULL DEFAULT 0,
				pages_checked INTEGER NOT NULL DEFAULT 0,
				bytes_checked INTEGER NOT NULL DEFAULT 0,
				status TEXT NOT NULL DEFAULT 'running',
				updated_at TEXT NOT NULL
			)
		`);
		legacy.close();
		await database.owner.initialize(database.directory);

		const checkpoints = await Promise.all([
			readMigrationVerifyCheckpoint(database.owner, "test.integrity.concurrent-legacy"),
			readMigrationVerifyCheckpoint(database.owner, "test.integrity.concurrent-legacy"),
		]);
		expect(checkpoints).toEqual([
			{ attemptCount: 0, status: "running" },
			{ attemptCount: 0, status: "running" },
		]);

		const verification = testDatabase(database.path, { readonly: true });
		const columns = verification.prepare("PRAGMA table_info(db_integrity_checkpoints)").all() as Array<{
			name: string;
		}>;
		verification.close();
		expect(columns.some((column) => column.name === "attempt_count")).toBe(true);
		expect(columns.some((column) => column.name === "skipped_objects")).toBe(true);
		expect(columns.some((column) => column.name === "schema_version")).toBe(true);
	});

	it("does not multiply the database-wide page count by the object frontier", async () => {
		const database = makeDatabase();
		await database.owner.initialize(database.directory);
		const readPages = () => {
			const db = testDatabase(database.path, { readonly: true });
			const { page_count } = db.prepare("PRAGMA page_count").get() as { page_count: number };
			const { page_size } = db.prepare("PRAGMA page_size").get() as { page_size: number };
			db.close();
			return { count: page_count, size: page_size };
		};

		const before = readPages();
		const result = await completeSweep({
			owner: database.owner,
			checkpointKey: "test.integrity.database-page-count-math",
			tablesPerRun: 64,
			maxWorkUnits: 64,
		});
		const after = readPages();

		expect(result.phase).toBe("complete");
		expect(result.databasePagesObserved).toBeGreaterThanOrEqual(before.count);
		expect(result.databasePagesObserved).toBeLessThanOrEqual(after.count);
		expect(result.databaseBytesObserved).toBe((result.databasePagesObserved ?? 0) * after.size);
	}, 20_000);

	it("skips FTS objects and continues checking later objects", async () => {
		const database = makeDatabase();
		const db = testDatabase(database.path);
		db.exec(`
			
			CREATE VIRTUAL TABLE fixture_fts USING fts5(content);
			CREATE TABLE z_after (value TEXT);
		`);
		db.close();
		await database.owner.initialize(database.directory);
		const scans: string[] = [];

		const first = await completeSweep({
			owner: database.owner,
			checkpointKey: "test.integrity.stuck-frontier-fts-object",
			tablesPerRun: 64,
			maxWorkUnits: 64,
			onObjectScan: (object) => {
				scans.push(`${object.type}:${object.name}`);
			},
		});

		expect(first.phase).toBe("complete");
		expect(first.degradationReason).toBeNull();
		expect(first.skippedObjects).toBeGreaterThan(0);
		expect(first.remainingObjects).toBe(0);
		expect(scans).toContain("table:z_after");
		expect(getDatabaseIntegrityStatus()).toMatchObject({
			state: "healthy",
			phase: "complete",
			ftsVerification: "unverifiable",
		});
		expect(scans.filter((object) => object === "table:fixture_fts")).toHaveLength(1);
	}, 20_000);

	it("restarts the sweep when the schema changes behind the saved cursor", async () => {
		const database = makeDatabase();
		await database.owner.initialize(database.directory);
		const scans: string[] = [];
		const first = await runIncrementalDatabaseIntegrityCheck({
			owner: database.owner,
			checkpointKey: "test.integrity.schema-change",
			tablesPerRun: 2,
			...patient,
			onObjectScan: (object) => {
				scans.push(`${object.type}:${object.name}`);
			},
		});
		expect(first.phase).toBe("running");

		const db = testDatabase(database.path);
		db.exec("CREATE VIRTUAL TABLE a_new_fts USING fts5(value)");
		db.close();

		const resumed = await completeSweep({
			owner: database.owner,
			checkpointKey: "test.integrity.schema-change",
			tablesPerRun: 64,
			maxWorkUnits: 64,
			onObjectScan: (object) => {
				scans.push(`${object.type}:${object.name}`);
			},
		});
		expect(resumed.errors).toEqual([]);
		expect(resumed.phase).toBe("complete");
		expect(resumed.skippedObjects).toBeGreaterThan(0);
		expect(scans).toContain("table:a_new_fts");
	}, 20_000);

	it.each(["restart", "schema change"])(
		"keeps unverified index coverage scoped across %s",
		async (event) => {
			const database = makeDatabase();
			const db = testDatabase(database.path);
			db.exec(`CREATE TABLE "!coverage" (value TEXT);
			CREATE INDEX coverage_unverified ON "!coverage"(value) /* fixture */ WHERE value IS NOT NULL;
			INSERT INTO "!coverage" VALUES ('a'), ('b');`);
			db.close();
			await database.owner.initialize(database.directory);
			const checkpointKey = `test.integrity.coverage.${event === "restart" ? "restart" : "schema"}`;
			let first = await runIncrementalDatabaseIntegrityCheck({
				owner: database.owner,
				checkpointKey,
				tablesPerRun: 1,
				largeTableRows: 1,
				...patient,
			});
			for (let slice = 0; slice < 3 && first.checkedObjects === 0; slice++) {
				first = await runIncrementalDatabaseIntegrityCheck({
					owner: database.owner,
					checkpointKey,
					tablesPerRun: 1,
					largeTableRows: 1,
					...patient,
				});
			}
			expect(first).toMatchObject({
				phase: "running",
				checkedObjects: 1,
				lastObject: "table:!coverage",
				unverifiedIndexes: ["!coverage.coverage_unverified"],
			});
			const options = { owner: database.owner, checkpointKey, largeTableRows: 1, tablesPerRun: 64, maxWorkUnits: 64 };
			if (event === "restart") {
				await database.owner.close();
				const worker = `
					import { createDbOwnerClient } from "./platform/daemon/src/db/owner/client.ts";
					import { runIncrementalDatabaseIntegrityCheck } from "./platform/daemon/src/db/integrity/incremental.ts";
					const [dbPath, directory, checkpointKey] = process.argv.slice(-3);
					const owner = createDbOwnerClient({ dbPath });
					try {
						await owner.initialize(directory);
						for (let turn = 0; turn < 32; turn++) {
							const result = await runIncrementalDatabaseIntegrityCheck({ owner, checkpointKey, largeTableRows: 1, tablesPerRun: 64, maxWorkUnits: 64, runBudgetMs: 60_000, ownerDeadlineMs: 5_000 });
							if (result.phase !== "running") {
								console.log(JSON.stringify(result));
								break;
							}
						}
					} finally {
						await owner.close();
					}
				`;
				const child = Bun.spawn([process.execPath, "-e", worker, database.path, database.directory, checkpointKey], {
					cwd: fileURLToPath(new URL("../../../../..", import.meta.url)),
					stdout: "pipe",
					stderr: "pipe",
				});
				const [status, stdout, stderr] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				if (status !== 0) throw new Error(stderr);
				const finish: unknown = JSON.parse(stdout.trim().split("\n").at(-1) ?? "null");
				expect(finish).toMatchObject({
					phase: "degraded",
					failedObjects: 0,
					unverifiedIndexes: ["!coverage.coverage_unverified"],
					degradationReason:
						"degraded:integrity-unverified: not verifiable with bounded probes: !coverage.coverage_unverified",
				});
			} else {
				const changed = testDatabase(database.path);
				changed.exec("DROP INDEX coverage_unverified");
				changed.close();
				const finish = await completeSweep(options);
				expect(finish).toMatchObject({
					phase: "complete",
					failedObjects: 0,
					unverifiedIndexes: [],
					degradationReason: null,
				});
			}
		},
		60_000,
	);

	it("commits one table frontier per bounded slice and resumes", async () => {
		const database = makeDatabase();
		await database.owner.initialize(database.directory);

		const first = await runIncrementalDatabaseIntegrityCheck({
			owner: database.owner,
			checkpointKey: "test.integrity.resume",
			tablesPerRun: 1,
			...patient,
		});
		expect(first.phase).toBe("running");
		expect(first.checkedObjects).toBe(1);
		expect(first.remainingObjects).toBe(database.objects + 1);
		expect(first.lastObject).toBe("table:_signet_vacuum_conversion");
		expect(first.databasePagesObserved).toBeGreaterThan(0);
		expect(first.databaseBytesObserved).toBeGreaterThan(0);
		expect(first.ownerQueueAdmissionMs).toBeGreaterThanOrEqual(0);
		expect(first.ownerExecutionMs).toBeGreaterThanOrEqual(0);

		const second = await completeSweep({
			owner: database.owner,
			checkpointKey: "test.integrity.resume",
			tablesPerRun: 64,
			maxWorkUnits: 64,
		});
		expect(second.phase).toBe("complete");
		expect(second.checkedObjects + (second.skippedObjects ?? 0)).toBe(database.objects + 2);
		expect(second.remainingObjects).toBe(0);
		expect(second.failedObjects).toBe(0);
		expect(getDatabaseIntegrityStatus()).toMatchObject({
			state: "healthy",
			phase: "complete",
			ftsVerification: "unverifiable",
		});
		expect(getDatabaseIntegrityStatus().incrementalProgress?.phase).toBe("complete");
	}, 20_000);

	it("stops at a checkpoint when cancelled before the next owner job", async () => {
		const database = makeDatabase();
		await database.owner.initialize(database.directory);
		const controller = new AbortController();
		controller.abort();

		const result = await runIncrementalDatabaseIntegrityCheck({
			owner: database.owner,
			checkpointKey: "test.integrity.cancel",
			signal: controller.signal,
		});

		expect(result.phase).toBe("cancelled");
		expect(result.checkedObjects).toBe(0);
		expect(result.cancellationReason).toContain("next table checkpoint");
	});

	it("uses the maintenance lane and records a bounded work estimate", async () => {
		const database = makeDatabase();
		await database.owner.initialize(database.directory);
		const result = await runIncrementalDatabaseIntegrityCheck({
			owner: database.owner,
			checkpointKey: "test.integrity.lane",
			...patient,
			tablesPerRun: 1,
			maxWorkUnits: 1,
		});

		expect(result.checkedObjects).toBe(1);
		expect(database.owner.health().activeJobId).toBeNull();
	});

	it("publishes the committed checkpoint without probing after an owner deadline", async () => {
		const operations: string[] = [];
		let releaseMetrics: (() => void) | undefined;
		let metricsSettled = false;
		const owner = {
			health: () => ({ state: "ready" }),
			submit: (_request: unknown, options: { readonly operation: string }) => {
				operations.push(options.operation);
				return {
					job: { enqueuedAt: Date.now() } as never,
					result: Promise.reject(new DbOwnerDeadlineError("test.integrity.deadline")),
					metrics: new Promise<undefined>((resolve) => {
						releaseMetrics = () => {
							metricsSettled = true;
							resolve(undefined);
						};
					}),
					cancel: (): void => {},
				};
			},
		} as unknown as DbOwnerClient;

		const resultPromise = runIncrementalDatabaseIntegrityCheck({
			owner,
			checkpointKey: "test.integrity.deadline",
			runBudgetMs: 5_000,
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(metricsSettled).toBe(false);
		releaseMetrics?.();

		const result = await resultPromise;
		expect(result.phase).toBe("timed_out");
		expect(result.remainingObjects).toBe(0);
		expect(metricsSettled).toBe(true);
		expect(operations).toEqual(["integrity.checkpointGet"]);
	});

	it("preserves the checkpoint across a hard 100ms run budget and resumes", async () => {
		const database = makeDatabase();
		const extraTables = testDatabase(database.path);
		for (let index = 0; index < 40; index += 1) extraTables.exec(`CREATE TABLE budget_${index} (value TEXT)`);
		extraTables.close();
		await database.owner.initialize(database.directory);

		const timedOut = await runIncrementalDatabaseIntegrityCheck({
			owner: database.owner,
			checkpointKey: "test.integrity.hard-budget",
			tablesPerRun: 64,
			maxWorkUnits: 64,
			runBudgetMs: 100,
			ownerDeadlineMs: 100,
		});
		expect(timedOut.phase).toBe("timed_out");
		expect(getDatabaseIntegrityStatus()).toMatchObject({ state: "unavailable", phase: "timed_out" });

		const resumed = await completeSweep({
			owner: database.owner,
			checkpointKey: "test.integrity.hard-budget",
			tablesPerRun: 64,
			maxWorkUnits: 64,
		});
		expect(resumed.errors).toEqual([]);
		expect(resumed.phase).toBe("complete");
		expect(resumed.checkedObjects).toBeGreaterThan(timedOut.checkedObjects);
	}, 20_000);

	it("leaves the checkpoint alone when the owner queue consumed the slice deadline", async () => {
		const database = makeDatabase();
		await database.owner.initialize(database.directory);
		const key = "test.integrity.queued-slice";
		const sweep = { owner: database.owner, checkpointKey: key, tablesPerRun: 1, maxWorkUnits: 1 };
		const first = await runIncrementalDatabaseIntegrityCheck({ ...sweep, ...patient });
		expect(first.checkedObjects + first.skippedObjects).toBe(1);
		const steps: IntegrityStepResponse[] = [];
		let blocked: Promise<unknown> | undefined;
		const owner = new Proxy(recordingOwner(database.owner, steps), {
			get(target, property) {
				if (property === "submit")
					return (request: Parameters<DbOwnerClient["submit"]>[0], options: Parameters<DbOwnerClient["submit"]>[1]) => {
						if (request.kind === "integrity" && request.command.op === "integrity.step")
							blocked = target.submit(
								{ kind: "sleep", durationMs: 1_200 },
								{ operation: "test.queue-blocker", lane: "maintenance", deadlineMs: 5_000 },
							).result;
						return target.submit(request, options);
					};
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const queued = await runIncrementalDatabaseIntegrityCheck({
			...sweep,
			owner,
			runBudgetMs: 60_000,
			ownerDeadlineMs: 2_000,
		});
		await blocked;
		expect(queued.phase).toBe("timed_out");
		expect(steps).toEqual([]);
		expect(queued.lastObject).toBe(first.lastObject);
		const resumed = await runIncrementalDatabaseIntegrityCheck({ ...sweep, ...patient });
		expect(resumed.checkedObjects + resumed.skippedObjects).toBe(2);
		expect(database.owner.health().generation).toBe(1);
	}, 20_000);

	it("counts a stall against the slice the run budget granted", async () => {
		const database = makeDatabase();
		const db = testDatabase(database.path);
		db.exec("CREATE TABLE zzzz_huge(value TEXT); INSERT INTO zzzz_huge VALUES(hex(zeroblob(134217728)))");
		db.close();
		await database.owner.initialize(database.directory);
		const key = "test.integrity.run-budget-grant";
		const sweep = { owner: database.owner, checkpointKey: key, tablesPerRun: 1, maxWorkUnits: 1 };
		await runIncrementalDatabaseIntegrityCheck({ ...sweep, ...patient });
		const seeded = testDatabase(database.path);
		seeded
			.prepare("UPDATE db_integrity_checkpoints SET cursor='zzzz_huge:',object_cursor=? WHERE checkpoint_key=?")
			.run(`zzzz_huge:table\u001f${JSON.stringify({ stall: { size: 1, count: 15 }, stalls: 15, coverage: [] })}`, key);
		seeded.close();
		const steps: IntegrityStepResponse[] = [];
		const owner = recordingOwner(database.owner, steps);
		const giveUpAt = Date.now() + 30_000;
		while (Date.now() < giveUpAt && !steps.some((step) => step.checkpoint.objectRowid))
			await runIncrementalDatabaseIntegrityCheck({ ...sweep, owner, runBudgetMs: 80, ownerDeadlineMs: 1_000 });
		expect(steps.at(-1)?.checkpoint.objectRowid).toBe("1");
		expect(steps.at(-1)?.checkpoint.objectCursor).toContain('"over_budget":["zzzz_huge row 1"]');
	}, 60_000);

	it.each(["integrity.step", "integrity.fullCheck", "integrity.checkpointResolveParked"] as const)(
		"replays %s after a different queue delay",
		async (op) => {
			const database = makeDatabase();
			const parked = "database.migration-verify:replay.db.bak-v1-1";
			const db = testDatabase(database.path);
			db.prepare(
				"INSERT INTO db_integrity_checkpoints(checkpoint_key,status,attempt_count,schema_version,updated_at) VALUES(?,'degraded:integrity-unverified',8,1,'before')",
			).run(parked);
			db.close();
			await database.owner.initialize(database.directory);
			const principal = { kind: "workspaceMaintenance", operatorId: "test", local: true } as const;
			const limits = { maxRows: 100_000, maxBytes: 1024 ** 3, maxWorkUnits: 100_000, deadlineMs: 5_000 };
			const identity = { requestId: "queued-replay", now: new Date().toISOString(), principal };
			const operator = { ...identity, actor: "operator", reason: "replay", budget: limits };
			const command: MaintenanceCommand =
				op === "integrity.step"
					? {
							op,
							payload: {
								...identity,
								checkpointKey: "test.integrity.replay",
								scope: { kind: "workspaceBackup", principal },
								limits,
							},
						}
					: op === "integrity.fullCheck"
						? { op, payload: operator }
						: { op, payload: { ...operator, checkpointKey: parked } };
			const submit = () =>
				database.owner.submit({ kind: "integrity", command }, { operation: op, lane: "maintenance", deadlineMs: 5_000 })
					.result;
			const first = await submit();
			const blocker = database.owner.submit(
				{ kind: "sleep", durationMs: 700 },
				{ operation: "test.queue-blocker", lane: "maintenance", deadlineMs: 5_000 },
			);
			const replayed = submit();
			await blocker.result;
			expect(await replayed).toEqual(first);
		},
		30_000,
	);

	it("keeps the owner alive when a queued full check cannot write", async () => {
		const database = makeDatabase();
		await database.owner.initialize(database.directory);
		const holder = new Database(database.path);
		try {
			holder.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
			const before = database.owner.health();
			const blocker = database.owner.submit(
				{ kind: "sleep", durationMs: 1_000 },
				{ operation: "test.queue-blocker", lane: "maintenance", deadlineMs: 5_000 },
			);
			const queued = database.owner.submit(
				{
					kind: "integrity",
					command: {
						op: "integrity.fullCheck",
						payload: {
							requestId: "queued",
							now: new Date().toISOString(),
							principal: { kind: "workspaceMaintenance", operatorId: "test", local: true },
							actor: "operator",
							reason: "queued",
							budget: { maxRows: 100_000, maxBytes: 1_073_741_824, maxWorkUnits: 100_000, deadlineMs: 2_000 },
						},
					},
				},
				{ operation: "integrity.fullCheck", lane: "maintenance", deadlineMs: 2_000 },
			);
			const failed = queued.result.then(
				() => "resolved",
				() => "rejected",
			);
			const behind = database.owner.submit(
				{ kind: "sleep", durationMs: 1 },
				{ operation: "test.foreground", lane: "maintenance", deadlineMs: 20_000 },
			);
			await blocker.result;
			expect(await failed).toBe("rejected");
			await behind.result;
			expect(database.owner.health()).toMatchObject({ pid: before.pid, generation: before.generation });
		} finally {
			holder.close();
		}
	}, 30_000);

	it("stays corrupt after a failed probe of a large table until a full check passes", async () => {
		resetGlobalIntegrityLatch();
		const database = makeDatabase();
		const db = testDatabase(database.path);
		db.exec(`CREATE TABLE zzzz_probe(a, b CHECK(b<1000));
		PRAGMA ignore_check_constraints=ON;
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50) INSERT INTO zzzz_probe SELECT i,i+100 FROM n;
		UPDATE zzzz_probe SET b=5000 WHERE a=7;
		PRAGMA ignore_check_constraints=OFF;
		CREATE INDEX zzzz_probe_i ON zzzz_probe(a);
		PRAGMA writable_schema=ON;
		UPDATE sqlite_schema SET sql='CREATE INDEX zzzz_probe_i ON zzzz_probe(b)' WHERE name='zzzz_probe_i';
		PRAGMA writable_schema=RESET`);
		db.close();
		await database.owner.initialize(database.directory);
		const sweep = { owner: database.owner, tablesPerRun: 64, maxWorkUnits: 64, largeTableRows: 10 };
		const change = (sql: string) => {
			const connection = testDatabase(database.path);
			connection.exec(sql);
			connection.close();
		};
		try {
			expect((await completeSweep(sweep)).failedObjects).toBe(1);
			expect(getDatabaseIntegrityStatus().state).toBe("corrupt");
			change("REINDEX zzzz_probe_i");
			expect((await completeSweep(sweep)).errors.join(" ")).toContain("CHECK constraint failed in zzzz_probe");
			expect(getDatabaseIntegrityStatus().state).toBe("corrupt");
			change("UPDATE zzzz_probe SET b=1 WHERE a=7");
			expect(await completeSweep(sweep)).toMatchObject({ phase: "complete", failedObjects: 0 });
			expect(getDatabaseIntegrityStatus().state).not.toBe("corrupt");
		} finally {
			resetGlobalIntegrityLatch();
		}
	}, 120_000);

	it("keeps findings when an older build sweeps under its own checkpoint key", async () => {
		const database = makeDatabase();
		const db = testDatabase(database.path);
		db.exec(`CREATE TABLE zzzz_bounded(value INTEGER CHECK(value<5));
		PRAGMA ignore_check_constraints=ON; INSERT INTO zzzz_bounded VALUES(9); PRAGMA ignore_check_constraints=OFF`);
		db.close();
		await database.owner.initialize(database.directory);
		const sweep = { owner: database.owner, tablesPerRun: 64, maxWorkUnits: 64, largeTableRows: 10 };
		expect((await completeSweep(sweep)).failedObjects).toBe(1);
		const older = testDatabase(database.path);
		older.exec(`INSERT OR IGNORE INTO db_integrity_checkpoints(checkpoint_key,updated_at) VALUES('database.quick-check','older');
		UPDATE db_integrity_checkpoints SET cursor=char(65535)||':telemetry_integrity',failed_tables=0,object_cursor='',object_rowid=NULL,status='complete',schema_version=(SELECT schema_version FROM pragma_schema_version),updated_at='older' WHERE checkpoint_key='database.quick-check';
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50) INSERT INTO zzzz_bounded SELECT 1 FROM n`);
		older.close();
		const upgraded = await completeSweep(sweep);
		expect(upgraded.failedObjects).toBe(1);
		expect(upgraded.errors.join(" ")).toContain("zzzz_bounded");
		const current = testDatabase(database.path, { readonly: true });
		expect(
			current
				.query("SELECT updated_at FROM db_integrity_checkpoints WHERE checkpoint_key='database.quick-check'")
				.get(),
		).toEqual({ updated_at: "older" });
		current.close();
	}, 120_000);

	it("enumerates indexes, views, triggers, and runs the targeted telemetry integrity phase", async () => {
		const database = makeDatabase();
		const db = testDatabase(database.path);
		db.exec(
			"CREATE INDEX telemetry_event_idx ON telemetry_events(event); CREATE VIEW alpha_view AS SELECT value FROM alpha; CREATE TRIGGER alpha_trigger AFTER INSERT ON alpha BEGIN SELECT 1; END",
		);
		db.close();
		await database.owner.initialize(database.directory);
		const scans: string[] = [];

		const result = await completeSweep({
			owner: database.owner,
			checkpointKey: "test.integrity.schema-objects",
			tablesPerRun: 64,
			maxWorkUnits: 64,
			onObjectScan: (object) => {
				scans.push(`${object.type}:${object.name}`);
			},
		});
		expect(result.phase).toBe("complete");
		expect(result.checkedObjects).toBeGreaterThanOrEqual(7);
		expect(scans.filter((object) => object === "table:telemetry_events")).toHaveLength(1);
	}, 20_000);

	it("resumes from the committed frontier without re-querying it after interruption", async () => {
		const database = makeDatabase();
		await database.owner.initialize(database.directory);
		const controller = new AbortController();
		const scans: string[] = [];
		let firstFrontierCommitted = false;
		const first = await runIncrementalDatabaseIntegrityCheck({
			owner: database.owner,
			checkpointKey: "test.integrity.owner-interruption",
			tablesPerRun: 64,
			maxWorkUnits: 64,
			onObjectScan: (object) => {
				scans.push(`${object.type}:${object.name}`);
			},
			onProgress: async (progress) => {
				if (progress.checkedObjects === 1 && !firstFrontierCommitted) {
					firstFrontierCommitted = true;
					controller.abort();
					await database.owner.close();
				}
			},
			signal: controller.signal,
		});
		expect(first.phase).toBe("cancelled");
		expect(first.checkedObjects).toBe(1);
		expect(first.lastObject).toBe("table:_signet_vacuum_conversion");

		const freshOwner = createDbOwnerClient({ dbPath: database.path });
		resources.push({ directory: database.directory, owner: freshOwner });
		await freshOwner.initialize(database.directory);
		const resumedProgress: IncrementalIntegrityProgress[] = [];
		const resumed = await completeSweep({
			owner: freshOwner,
			checkpointKey: "test.integrity.owner-interruption",
			tablesPerRun: 64,
			maxWorkUnits: 64,
			onObjectScan: (object) => {
				scans.push(`${object.type}:${object.name}`);
			},
			onProgress: (progress) => {
				resumedProgress.push(progress);
			},
		});
		expect(resumedProgress[0]?.lastObject).toBe("table:_signet_vacuum_conversion");
		expect(resumedProgress[0]?.checkedObjects).toBe(1);
		expect(resumed.errors).toEqual([]);
		expect(resumed.phase).toBe("complete");
		expect(resumed.checkedObjects + (resumed.skippedObjects ?? 0)).toBe(database.objects + 2);
		expect(scans.filter((object) => object === "table:_signet_vacuum_conversion")).toHaveLength(1);
	}, 20_000);

	it("checks a table too large for one owner job in bounded rowid chunks that resume across runs (#2126)", async () => {
		resetGlobalIntegrityLatch();
		const database = makeDatabase();
		const db = testDatabase(database.path);
		db.exec("CREATE TABLE history (id TEXT PRIMARY KEY, payload TEXT NOT NULL)");
		db.exec("CREATE INDEX history_payload ON history(payload)");
		db.exec(`
			WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4798)
			INSERT INTO history SELECT printf('%032d', i), printf('payload-%d', i) FROM n
		`);
		db.exec(`
			INSERT INTO history (rowid, id, payload) VALUES
				(-7, 'negative', 'payload-negative'),
				(9007199254740993, 'past-safe-integer-1', 'payload-past-1'),
				(9007199254740995, 'past-safe-integer-2', 'payload-past-2')
		`);
		db.close();
		await database.owner.initialize(database.directory);
		const statements: IntegrityStepResponse[] = [];
		const owner = recordingOwner(database.owner, statements);
		const options = {
			owner,
			checkpointKey: "test.integrity.large-table",
			tablesPerRun: 4,
			maxWorkUnits: 4,
			runBudgetMs: 60_000,
			ownerDeadlineMs: 5_000,
			largeTableRows: 1_000,
			scanChunkRows: 1_200,
		};

		const results = [];
		for (let run = 0; run < Math.ceil(database.objects / 4) + 40; run += 1) {
			const result = await runIncrementalDatabaseIntegrityCheck(options);
			results.push(result);
			expect(result.phase === "running" || result.phase === "complete").toBe(true);
			if (result.phase === "complete") break;
		}

		const tableCursor = (step: IntegrityStepResponse): string =>
			(step.checkpoint.objectCursor || step.cursor).split("\u001f")[0] ?? "";
		const midTable = statements.find(
			(step) => tableCursor(step) === "history:table" && typeof step.checkpoint.objectRowid === "string",
		);
		expect(midTable?.remaining).toBeGreaterThan(0);
		expect(midTable?.checkpoint.scannedTables).toBe(0);
		const final = results.at(-1);
		expect(final).toMatchObject({ phase: "complete", failedObjects: 0, scannedObjects: 1, remainingObjects: 0 });
		const scans = statements.filter((step) => tableCursor(step) === "history:table" && step.scannedRows > 0);
		expect(scans.length).toBe(Math.ceil(4801 / 400));
		expect(scans.filter((step) => typeof step.checkpoint.objectRowid === "string")).toHaveLength(
			Math.ceil(4801 / 400) - 1,
		);
		expect(scans.reduce((total, step) => total + step.scannedRows, 0)).toBe(4801);
		expect(scans[0]?.scannedRows).toBe(400);
		const resumeAfter = scans
			.filter((step) => typeof step.checkpoint.objectRowid === "string")
			.map((step) => BigInt(step.checkpoint.objectRowid ?? "0"));
		for (let index = 1; index < resumeAfter.length; index++)
			expect(resumeAfter[index] ?? 0n).toBeGreaterThan(resumeAfter[index - 1] ?? 0n);
		expect(resumeAfter.at(-1)).toBe(9007199254740993n);
		expect(getDatabaseIntegrityStatus()).toMatchObject({ state: "healthy", phase: "complete" });
		expect(getDatabaseIntegrityStatus().quickCheck).toMatchObject({
			ok: true,
			messages: [
				expect.stringContaining("1 large table was verified in bounded rowid and index batches instead of quick_check"),
			],
		});
	}, 20_000);

	it("finishes healthy after chunking 60,000 transcript artifacts (#2548)", async () => {
		resetGlobalIntegrityLatch();
		const { owner, directory, path } = makeDatabase();
		const db = testDatabase(path);
		try {
			db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<60000)
				INSERT INTO memory_artifacts (source_path,source_sha256,source_kind,session_id,session_token,harness,captured_at,updated_at,content)
				SELECT '/path/'||i,printf('%064x',i),'transcript','session-'||i,'token-'||i,'codex',
					'2026-12-12T12:00:00.000Z','2026-12-12T12:00:00.000Z','evidence' FROM n`);
			expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
		} finally {
			db.close();
		}
		await owner.initialize(directory);
		let result: Awaited<ReturnType<typeof runIncrementalDatabaseIntegrityCheck>> | undefined;
		for (let i = 0; i < 40; i++) {
			result = await runIncrementalDatabaseIntegrityCheck({
				owner,
				tablesPerRun: 64,
				maxWorkUnits: 64,
				runBudgetMs: 60_000,
			});
			if (result.phase !== "running" && result.phase !== "timed_out") break;
		}
		expect(result?.unverifiedIndexes).toEqual([]);
		expect(result).toMatchObject({ phase: "complete", failedObjects: 0, remainingObjects: 0, scannedObjects: 1 });
		expect(getDatabaseIntegrityStatus()).toMatchObject({ state: "healthy", phase: "complete" });
	}, 120_000);

	it("moves a table whose size probe exhausts its native budget onto the chunked scan in the next slice", async () => {
		resetGlobalIntegrityLatch();
		const database = makeDatabase();
		const db = testDatabase(database.path);
		db.exec(
			"CREATE TABLE history(payload TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50000) INSERT INTO history SELECT printf('payload-%d',i) FROM n",
		);
		db.close();
		await database.owner.initialize(database.directory);
		const key = "test.integrity.probe-deadline";
		await database.owner.submit(
			{
				kind: "query",
				statement: {
					sql: "INSERT INTO db_integrity_checkpoints(checkpoint_key,cursor,schema_version,updated_at) SELECT ?, (SELECT max(name||':'||type) FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name||':'||type<'history:table'), schema_version,? FROM pragma_schema_version",
					params: [key, new Date().toISOString()],
					result: "run",
					readonly: false,
				},
			},
			{ lane: "write", operation: "test.checkpoint", deadlineMs: 5000 },
		).result;
		let probes = 0;
		const owner = new Proxy(database.owner, {
			get(target, property) {
				if (property === "submit")
					return (request: Parameters<DbOwnerClient["submit"]>[0], options: Parameters<DbOwnerClient["submit"]>[1]) => {
						if (request.kind === "integrity" && request.command.op === "integrity.step" && probes === 0) {
							probes++;
							return target.submit(
								{
									...request,
									command: {
										...request.command,
										payload: {
											...request.command.payload,
											limits: { ...request.command.payload.limits, maxWorkUnits: 4096 },
										},
									},
								},
								options,
							);
						}
						return target.submit(request, options);
					};
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const options = {
			owner,
			checkpointKey: key,
			tablesPerRun: 64,
			maxWorkUnits: 64,
			runBudgetMs: 60_000,
			ownerDeadlineMs: 5000,
			scanChunkRows: 20_000,
		};
		const first = await runIncrementalDatabaseIntegrityCheck(options);
		expect(first.phase).toBe("timed_out");
		const result = await completeSweep(options);
		expect(result).toMatchObject({ phase: "complete", failedObjects: 0, scannedObjects: 1 });
		expect(probes).toBe(1);
	}, 20_000);

	it("scans by an unshadowed rowid alias and skips a large table that declares all of them", async () => {
		resetGlobalIntegrityLatch();
		const database = makeDatabase();
		const db = testDatabase(database.path);
		db.exec("CREATE TABLE shadowed (rowid TEXT, payload TEXT)");
		db.exec("CREATE TABLE unaddressable (rowid TEXT, _rowid_ TEXT, oid TEXT)");
		db.exec(`
			WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50)
			INSERT INTO shadowed SELECT printf('r-%03d', i), printf('payload-%d', i) FROM n
		`);
		db.exec(`
			WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50)
			INSERT INTO unaddressable SELECT 'a', 'b', 'c' FROM n
		`);
		db.close();
		await database.owner.initialize(database.directory);
		const statements: IntegrityStepResponse[] = [];
		const owner = recordingOwner(database.owner, statements);

		let result: Awaited<ReturnType<typeof runIncrementalDatabaseIntegrityCheck>> | undefined;
		for (let run = 0; run < Math.ceil(database.objects / 64) + 10; run += 1) {
			result = await runIncrementalDatabaseIntegrityCheck({
				owner,
				checkpointKey: "test.integrity.shadowed-rowid",
				tablesPerRun: 64,
				maxWorkUnits: 64,
				runBudgetMs: 60_000,
				ownerDeadlineMs: 5_000,
				largeTableRows: 10,
				scanChunkRows: 20,
			});
			expect(result.phase === "running" || result.phase === "complete").toBe(true);
			if (result.phase === "complete") break;
		}

		expect(result).toMatchObject({ phase: "complete", failedObjects: 0 });
		const scans = statements.filter(
			(step) =>
				(step.checkpoint.objectCursor || step.cursor).split("\u001f")[0] === "shadowed:table" && step.scannedRows > 0,
		);
		expect(scans).toHaveLength(Math.ceil(50 / 20));
		expect(scans.reduce((n, step) => n + step.scannedRows, 0)).toBe(50);
		expect(scans.slice(0, -1).map((step) => step.checkpoint.objectRowid)).toEqual(["20", "40"]);
		const skipped = statements.findIndex((step) => step.cursor === "unaddressable:table");
		expect(skipped).toBeGreaterThan(0);
		expect(
			(statements[skipped]?.checkpoint.skippedTables ?? 0) - (statements[skipped - 1]?.checkpoint.skippedTables ?? 0),
		).toBe(1);
		expect(statements[skipped]?.scannedRows).toBe(0);
	}, 20_000);

	it("records an unreadable chunk of a large table as a failed object and finishes the sweep", async () => {
		resetGlobalIntegrityLatch();
		const database = makeDatabase();
		const db = testDatabase(database.path);
		db.exec("CREATE TABLE history (payload TEXT)");
		db.exec(`
			WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
			INSERT INTO history SELECT printf('%0100d', i) FROM n
		`);
		db.exec("CREATE TABLE z_after (value TEXT)");
		let pageSize = (db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
		let lastLeaf = (
			db.prepare("SELECT max(pageno) AS page FROM dbstat WHERE name = 'history' AND pagetype = 'leaf'").get() as {
				page: number;
			}
		).page;
		db.close();
		await database.owner.initialize(database.directory);
		const checkpoint = openConnection(database.path, {
			networkFilesystem: false,
			lock: "external",
			maintenance: true,
			joinEpoch: database.owner.health().coreEpoch,
			now: new Date().toISOString(),
		});
		try {
			checkpoint.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		} finally {
			checkpoint.close();
		}
		await database.owner.submit(
			{ kind: "query", statement: { sql: "PRAGMA shrink_memory", result: "all", readonly: false } },
			{ lane: "write", operation: "test.corrupt-fixture", deadlineMs: 5000 },
		).result;
		const current = testDatabase(database.path, { readonly: true });
		try {
			pageSize = current.query("PRAGMA page_size").get<{ page_size: number }>()?.page_size ?? 0;
			lastLeaf =
				current
					.query("SELECT max(pageno) AS page FROM dbstat WHERE name='history' AND pagetype='leaf'")
					.get<{ page: number }>()?.page ?? 0;
			if (pageSize <= 0 || lastLeaf <= 0) throw new Error("Missing current history page");
		} finally {
			current.close();
		}
		const file = openSync(database.path, "r+");
		writeSync(file, Buffer.from([0xff]), 0, 1, (lastLeaf - 1) * pageSize);
		closeSync(file);
		const scans: string[] = [];

		const errors: string[] = [];
		let result: Awaited<ReturnType<typeof runIncrementalDatabaseIntegrityCheck>> | undefined;
		for (let run = 0; run < Math.ceil(database.objects / 4) + 40; run += 1) {
			result = await runIncrementalDatabaseIntegrityCheck({
				owner: database.owner,
				checkpointKey: "test.integrity.large-table-corrupt",
				tablesPerRun: 64,
				maxWorkUnits: 64,
				runBudgetMs: 60_000,
				ownerDeadlineMs: 5_000,
				largeTableRows: 10,
				scanChunkRows: 100,
				onObjectScan: (object) => {
					scans.push(`${object.type}:${object.name}`);
				},
			});
			errors.push(...result.errors);
			expect(result.phase === "running" || result.phase === "complete", result.errors.join(" | ")).toBe(true);
			if (result.phase === "complete") break;
		}

		expect(result?.phase).toBe("complete");
		expect(result?.failedObjects).toBe(1);
		expect(errors.join(" ")).toContain("history");
		expect(scans).toContain("table:z_after");
		expect(getDatabaseIntegrityStatus().state).toBe("corrupt");
		resetGlobalIntegrityLatch();
	}, 20_000);

	it("does not let an incremental healthy publication mask global corruption", () => {
		const quickCheckBefore = getDatabaseIntegrityStatus().quickCheck;
		publishDatabaseIntegrityStatus("corrupt", ["global integrity failure"]);
		updateDatabaseIntegrityStatus({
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
		});

		expect(getDatabaseIntegrityStatus()).toMatchObject({
			state: "corrupt",
			integrity: "global integrity failure",
			quickCheck: { ok: false, messages: ["global integrity failure"] },
		});
		expect(quickCheckBefore.messages).not.toContain("global integrity failure");
		publishDatabaseIntegrityStatus("healthy");
	});

	const progress = (phase: "running" | "complete" | "timed_out", failedObjects = 0) => ({
		checkpointKey: "database.quick-check",
		phase,
		checkedObjects: 3,
		skippedObjects: 0,
		failedObjects,
		remainingObjects: phase === "complete" ? 0 : 1,
		lastObject: "table:gamma",
		databasePagesObserved: 3,
		databaseBytesObserved: 12_288,
		elapsedMs: 4,
		ownerQueueAdmissionMs: 0,
		ownerExecutionMs: 1,
		cancellationReason: null,
		degradationReason: null,
	});

	it("never publishes healthy next to a stale failed quick check", () => {
		resetGlobalIntegrityLatch();
		updateDatabaseIntegrityStatus(progress("complete", 1), ["row 7 missing from index"]);
		expect(getDatabaseIntegrityStatus()).toMatchObject({ state: "corrupt", quickCheck: { ok: false } });
		publishDatabaseIntegrityStatus("healthy");
		for (const phase of ["running", "timed_out"] as const) {
			updateDatabaseIntegrityStatus(progress(phase));
			expect(getDatabaseIntegrityStatus()).toMatchObject({
				state: "corrupt",
				integrity: "row 7 missing from index",
				quickCheck: { ok: false },
				incrementalProgress: { phase },
			});
		}
		updateDatabaseIntegrityStatus(progress("complete"));
		const status = getDatabaseIntegrityStatus();
		expect(status.state).toBe("healthy");
		expect(status.quickCheck).toEqual({ ok: true, messages: [] });
		expect(status.repairGuidance).toBeNull();
	});

	it("publishes parked-migration guidance only while the parked verdict wins", () => {
		resetGlobalIntegrityLatch();
		const guidance = "Run signet repair migration-verify";
		publishDatabaseIntegrityStatus("degraded", ["degraded:integrity-unverified"], undefined, guidance);
		updateDatabaseIntegrityStatus(progress("complete"));
		expect(getDatabaseIntegrityStatus()).toMatchObject({ state: "degraded", repairGuidance: guidance });
		updateDatabaseIntegrityStatus(progress("timed_out"));
		expect(getDatabaseIntegrityStatus()).toMatchObject({ state: "unavailable", repairGuidance: null });
		resetGlobalIntegrityLatch();
		updateDatabaseIntegrityStatus(progress("complete"));
		expect(getDatabaseIntegrityStatus()).toMatchObject({ state: "healthy", repairGuidance: null });
	});

	it("reports proven corruption despite incomplete index coverage", () => {
		resetGlobalIntegrityLatch();
		const unverifiedIndexes = ["unsupported_index"];
		const degradationReason = "degraded:integrity-unverified";
		updateDatabaseIntegrityStatus(
			{ ...progress("complete", 1), phase: "degraded", degradationReason, unverifiedIndexes },
			["missing index entry"],
		);
		expect(getDatabaseIntegrityStatus()).toMatchObject({
			state: "corrupt",
			quickCheck: { ok: false, messages: ["missing index entry"] },
			incrementalProgress: { degradationReason, unverifiedIndexes },
		});
		updateDatabaseIntegrityStatus({
			...progress("complete", 1),
			phase: "degraded",
			degradationReason,
			unverifiedIndexes,
		});
		expect(getDatabaseIntegrityStatus()).toMatchObject({
			state: "corrupt",
			integrity: "incremental integrity check failed",
			incrementalProgress: { degradationReason, unverifiedIndexes },
		});
	});

	it("reports an operational timeout without repair guidance", () => {
		resetGlobalIntegrityLatch();
		updateDatabaseIntegrityStatus(progress("complete"));
		updateDatabaseIntegrityStatus(progress("timed_out"));
		expect(getDatabaseIntegrityStatus()).toMatchObject({ state: "unavailable", repairGuidance: null });
		expect(getDatabaseIntegrityStatus().quickCheck.ok).toBe(false);
		updateDatabaseIntegrityStatus(progress("complete"));
	});
});
