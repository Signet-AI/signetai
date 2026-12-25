import { createMigrationDb } from "../../../../core/binding/test/migrations/fixture.ts";

import { createMemoriesFts, refreshMemoriesFtsState, type Connection as Database } from "@signet/core-binding";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../../../../core/binding/test/migrations/fixture.ts";
import {
	closeRegisteredDbOwnerMaintenance,
	createDbOwnerMaintenance,
	getDbOwnerMaintenance,
	isDbOwnerMaintenanceClosing,
	registerDbOwnerMaintenance,
	runOwnerMaintenanceWithRetry,
	submitRegisteredDbOwnerJob,
	withRegisteredDbOwnerMaintenance,
} from "./maintenance";
import type { DbOwnerMaintenance } from "./maintenance";
import {
	createDbOwnerClient,
	DbOwnerAdmissionError,
	DbOwnerDeadlineError,
	DbOwnerDiedError,
	type DbOwnerClient,
} from "../owner/client";
import type { DbOwnerVectorRepairInput } from "../owner/protocol";
import { isFtsIndexIncomplete, setFtsIndexIncomplete } from "../integrity/fts-index-state";
import { completeFtsStartupRecovery } from "../integrity/fts-startup-recovery";
import { getDbOwner } from "../owner/runtime";

async function createInitializedMaintenance(
	options: Parameters<typeof createDbOwnerMaintenance>[0],
): Promise<DbOwnerMaintenance> {
	const owner = options.owner ?? createDbOwnerClient({ dbPath: options.dbPath });
	if (options.owner === undefined) await owner.initialize();
	const maintenance = createDbOwnerMaintenance({ ...options, owner });
	return {
		...maintenance,
		close: async () => {
			await maintenance.close();
			await owner.close();
		},
	};
}

function makeDatabase(memoryCount = 7): { readonly directory: string; readonly path: string } {
	const directory = mkdtempSync(join(tmpdir(), "signet-fts-owner-"));
	const path = join(directory, "memory.db");
	const db = createMigrationDb(path);
	runMigrations(db);
	for (const row of db
		.prepare(
			"SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name='memories' AND sql LIKE '%memories_fts%'",
		)
		.all()) {
		if (typeof row.name !== "string") throw new Error("Fixture trigger name required");
		db.exec(`DROP TRIGGER "${row.name.replaceAll('"', '""')}"`);
	}
	db.exec(
		"DROP TABLE memories_fts; CREATE VIRTUAL TABLE memories_fts USING fts5(content, content='memories', content_rowid='rowid', tokenize='porter unicode61')",
	);
	const insert = db.prepare(
		"INSERT INTO memories (id, content, created_at, updated_at) VALUES (?, ?, '2026-01-01', '2026-01-01')",
	);
	db.transaction(() => {
		for (let index = 0; index < memoryCount; index++) insert.run(`memory-${index}`, `owner backfill memory ${index}`);
	})();
	createMemoriesFts(db);
	refreshMemoriesFtsState(db);
	db.close();
	return { directory, path };
}

function countFts(path: string): number {
	const db = createMigrationDb(path, { readonly: true });
	const row = db.prepare("SELECT COUNT(*) AS count FROM memories_fts WHERE memories_fts MATCH 'memory'").get() as {
		count: number;
	};
	db.close();
	return row.count;
}

function readFtsState(path: string): {
	readonly memoryCount: number;
	readonly indexedCount: number;
	readonly physicalCount: number;
} {
	const db = createMigrationDb(path, { readonly: true });
	const state = db
		.prepare("SELECT memory_count AS memoryCount, indexed_count AS indexedCount FROM memories_fts_state")
		.get() as {
		memoryCount: number;
		indexedCount: number;
	};
	const physical = db.prepare("SELECT COUNT(*) AS count FROM memories_fts_docsize").get() as { count: number };
	db.close();
	return { memoryCount: state.memoryCount, indexedCount: state.indexedCount, physicalCount: physical.count };
}

function countFtsMatches(path: string, query: string): number {
	const db = createMigrationDb(path, { readonly: true });
	const row = db.prepare("SELECT COUNT(*) AS count FROM memories_fts WHERE memories_fts MATCH ?").get(query) as {
		count: number;
	};
	db.close();
	return row.count;
}

describe("DB owner FTS maintenance", () => {
	let maintenance: ReturnType<typeof createDbOwnerMaintenance> | null = null;
	let directory: string | null = null;

	afterEach(async () => {
		await maintenance?.close();
		maintenance = null;
		if (directory !== null) rmSync(directory, { recursive: true, force: true });
		directory = null;
	});

	async function writeWithOwnerStopped(path: string, work: (db: Database) => void): Promise<void> {
		await maintenance?.close();
		const db = createMigrationDb(path);
		try {
			work(db);
		} finally {
			db.close();
		}
		maintenance = await createInitializedMaintenance({ dbPath: path });
	}

	test("recomputes the remaining run budget after an owner retry", async () => {
		const deadlines: number[] = [];
		let attempt = 0;
		const owner = {
			start: async (): Promise<void> => {},
			submit: (_request: unknown, options: { readonly deadlineMs: number }) => {
				deadlines.push(options.deadlineMs);
				const currentAttempt = attempt++;
				const delayMs = currentAttempt === 0 ? 20 : Math.min(250, options.deadlineMs + 10);
				return {
					job: {} as never,
					result: new Promise<unknown>((resolve, reject) => {
						setTimeout(() => {
							if (currentAttempt === 0) reject(new DbOwnerDiedError());
							else resolve("ok");
						}, delayMs);
					}),
					cancel: (): void => {},
				};
			},
		} as unknown as DbOwnerClient;

		const startedAt = Date.now();
		await expect(
			runOwnerMaintenanceWithRetry(owner, { kind: "sleep", durationMs: 0 }, "test.owner-retry", {
				deadlineMs: 100,
			}),
		).resolves.toBe("ok");

		expect(deadlines).toHaveLength(2);
		expect(deadlines[1]).toBeLessThan(deadlines[0]);
		expect(Date.now() - startedAt).toBeLessThan(125);
	});

	test("waits for a full maintenance queue to admit the job within its deadline", async () => {
		let attempts = 0;
		const owner = {
			start: async (): Promise<void> => {},
			submit: () => {
				attempts += 1;
				if (attempts < 4) {
					throw new DbOwnerAdmissionError("DB_OWNER_QUEUE_FULL", "DB owner maintenance admission queue is full");
				}
				return { job: { enqueuedAt: 0 } as never, result: Promise.resolve("ok"), cancel: (): void => {} };
			},
		} as unknown as DbOwnerClient;

		await expect(
			runOwnerMaintenanceWithRetry(owner, { kind: "sleep", durationMs: 0 }, "test.queue-full", { deadlineMs: 1_000 }),
		).resolves.toBe("ok");
		expect(attempts).toBe(4);
	});

	test("fails with the admission error once a full queue outlasts the deadline", async () => {
		const owner = {
			start: async (): Promise<void> => {},
			submit: () => {
				throw new DbOwnerAdmissionError("DB_OWNER_QUEUE_FULL", "DB owner maintenance admission queue is full");
			},
		} as unknown as DbOwnerClient;

		const startedAt = Date.now();
		await expect(
			runOwnerMaintenanceWithRetry(owner, { kind: "sleep", durationMs: 0 }, "test.queue-full", { deadlineMs: 60 }),
		).rejects.toBeInstanceOf(DbOwnerAdmissionError);
		expect(Date.now() - startedAt).toBeLessThan(200);
	});

	test("reports the full queue, not the deadline, when the deadline lapses during the admission wait", async () => {
		const base = 1_000_000;
		const clock = [base, base, base + 50];
		const now = spyOn(Date, "now").mockImplementation(() => clock.shift() ?? base + 61);
		const owner = {
			start: async (): Promise<void> => {},
			submit: () => {
				throw new DbOwnerAdmissionError("DB_OWNER_QUEUE_FULL", "DB owner maintenance admission queue is full");
			},
		} as unknown as DbOwnerClient;
		try {
			await expect(
				runOwnerMaintenanceWithRetry(owner, { kind: "sleep", durationMs: 0 }, "test.queue-full", { deadlineMs: 60 }),
			).rejects.toBeInstanceOf(DbOwnerAdmissionError);
		} finally {
			now.mockRestore();
		}
	});

	test("rejects a full queue immediately when the caller backs off itself", async () => {
		let attempts = 0;
		let admissionFailures = 0;
		const owner = {
			start: async (): Promise<void> => {},
			submit: () => {
				attempts += 1;
				throw new DbOwnerAdmissionError("DB_OWNER_QUEUE_FULL", "DB owner maintenance admission queue is full");
			},
		} as unknown as DbOwnerClient;

		await expect(
			runOwnerMaintenanceWithRetry(owner, { kind: "sleep", durationMs: 0 }, "test.queue-full", {
				deadlineMs: 1_000,
				admission: "reject",
				onOwnerJobAdmissionFailure: () => {
					admissionFailures += 1;
				},
			}),
		).rejects.toBeInstanceOf(DbOwnerAdmissionError);
		expect(attempts).toBe(1);
		expect(admissionFailures).toBe(1);
	});

	test("waits for a deadline-abandoned owner worker when requested", async () => {
		let releaseMetrics: (() => void) | undefined;
		let settledNotifications = 0;
		const owner = {
			start: async (): Promise<void> => {},
			submit: () => ({
				job: { enqueuedAt: 0 } as never,
				result: Promise.reject(new DbOwnerDeadlineError("test.owner-settlement-fence")),
				metrics: new Promise<undefined>((resolve) => {
					releaseMetrics = () => resolve(undefined);
				}),
				cancel: (): void => {},
			}),
		} as unknown as DbOwnerClient;

		let returned = false;
		const run = runOwnerMaintenanceWithRetry(owner, { kind: "sleep", durationMs: 0 }, "test.owner-settlement-fence", {
			deadlineMs: 100,
			waitForOwnerCompletionOnDeadline: true,
			onOwnerJobSettled: () => {
				settledNotifications += 1;
			},
		}).catch((error: unknown) => {
			returned = true;
			throw error;
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(returned).toBe(false);

		releaseMetrics?.();
		await expect(run).rejects.toBeInstanceOf(DbOwnerDeadlineError);
		expect(settledNotifications).toBe(1);
	});

	test("reports queue admission separately from owner execution time", async () => {
		const reported: Array<{ readonly queueAdmissionMs: number; readonly ownerExecutionMs: number }> = [];
		const owner = {
			start: async (): Promise<void> => {},
			submit: () => ({
				job: { enqueuedAt: 100 } as never,
				result: Promise.resolve("ok"),
				metrics: Promise.resolve({ startedAt: 130, finishedAt: 190 }),
				cancel: (): void => {},
			}),
		} as unknown as DbOwnerClient;

		await expect(
			runOwnerMaintenanceWithRetry(owner, { kind: "sleep", durationMs: 0 }, "test.owner-metrics", {
				deadlineMs: 1_000,
				onOwnerMetrics: (metrics) => {
					reported.push(metrics);
				},
			}),
		).resolves.toBe("ok");
		expect(reported).toEqual([{ queueAdmissionMs: 30, ownerExecutionMs: 60 }]);
	});

	test("backfills in bounded owner transactions and persists completion", async () => {
		const database = makeDatabase();
		directory = database.directory;
		maintenance = await createInitializedMaintenance({ dbPath: database.path });

		const progress: number[] = [];
		const result = await maintenance.backfillFts({
			chunkSize: 2,
			onChunk: (chunk): void => {
				progress.push(chunk.inserted);
			},
		});

		expect(result.status).toBe("complete");
		expect(result.chunks).toBe(4);
		expect(result.processed).toBe(7);
		expect(progress).toEqual([2, 2, 2, 1]);
		expect(countFts(database.path)).toBe(7);
		expect(maintenance.health().pid).not.toBe(process.pid);
	});

	test("updates the cached completeness signal as backfill completes", async () => {
		const database = makeDatabase();
		directory = database.directory;
		maintenance = await createInitializedMaintenance({ dbPath: database.path });
		setFtsIndexIncomplete(false);

		const partial = await maintenance.backfillFts({ checkpointKey: "fts.cache", chunkSize: 2, maxChunks: 1 });
		expect(partial.status).toBe("running");
		expect(isFtsIndexIncomplete()).toBe(true);

		const complete = await maintenance.backfillFts({ checkpointKey: "fts.cache", chunkSize: 2 });
		expect(complete.status).toBe("complete");
		expect(isFtsIndexIncomplete()).toBe(false);
	});

	test("resumes startup FTS recovery after the 10,000-unit cap (#1631)", async () => {
		const database = makeDatabase(10_001);
		directory = database.directory;
		maintenance = await createInitializedMaintenance({ dbPath: database.path });
		setFtsIndexIncomplete(false);
		const passes: Array<{ readonly status: string; readonly processed: number; readonly incomplete: boolean }> = [];

		const result = await completeFtsStartupRecovery({
			backfill: maintenance.backfillFts,
			backfillOptions: { checkpointKey: "fts.memories.startup" },
			scheduleContinuation: (callback): void => {
				const timer = setTimeout(callback, 0);
				timer.unref?.();
			},
			onPass: (pass) =>
				passes.push({ status: pass.status, processed: pass.processed, incomplete: isFtsIndexIncomplete() }),
		});

		expect(passes[0]).toMatchObject({ status: "running", processed: 10_000, incomplete: true });
		expect(result).toMatchObject({ status: "complete", processed: 10_001 });
		expect(isFtsIndexIncomplete()).toBe(false);
		expect(readFtsState(database.path)).toEqual({ memoryCount: 10_001, indexedCount: 10_001, physicalCount: 10_001 });
		expect(countFtsMatches(database.path, "10000")).toBe(1);
	}, 30_000);

	test("converges after deleting a row below the active backfill cursor", async () => {
		const database = makeDatabase();
		directory = database.directory;
		maintenance = await createInitializedMaintenance({ dbPath: database.path });

		await maintenance.backfillFts({ checkpointKey: "fts.delete-unindexed", chunkSize: 2, maxChunks: 1 });
		await writeWithOwnerStopped(database.path, (db) => {
			db.prepare("DELETE FROM memories WHERE rowid = ?").run(7);
		});

		const result = await maintenance.backfillFts({ checkpointKey: "fts.delete-unindexed", chunkSize: 2 });

		expect(result.status).toBe("complete");
		expect(readFtsState(database.path)).toEqual({ memoryCount: 6, indexedCount: 6, physicalCount: 6 });
	});

	test("indexes new content and converges after updating a row below the active backfill cursor", async () => {
		const database = makeDatabase();
		directory = database.directory;
		maintenance = await createInitializedMaintenance({ dbPath: database.path });

		await maintenance.backfillFts({ checkpointKey: "fts.update-unindexed", chunkSize: 2, maxChunks: 1 });
		await writeWithOwnerStopped(database.path, (db) => {
			db.prepare("UPDATE memories SET content = ? WHERE rowid = ?").run("updated unindexed content", 7);
		});

		const result = await maintenance.backfillFts({ checkpointKey: "fts.update-unindexed", chunkSize: 2 });

		expect(result.status).toBe("complete");
		expect(readFtsState(database.path)).toEqual({ memoryCount: 7, indexedCount: 7, physicalCount: 7 });
		expect(countFtsMatches(database.path, "updated")).toBe(1);
		expect(countFtsMatches(database.path, "old")).toBe(0);
	});

	test("invalidates a completed checkpoint after the FTS index is lost", async () => {
		const database = makeDatabase();
		directory = database.directory;
		maintenance = await createInitializedMaintenance({ dbPath: database.path });

		await maintenance.backfillFts({ checkpointKey: "fts.checkpoint-poisoning", chunkSize: 2 });
		await writeWithOwnerStopped(database.path, (db) => {
			db.exec("DROP TABLE memories_fts");
			db.exec(
				"CREATE VIRTUAL TABLE memories_fts USING fts5(content, content='memories', content_rowid='rowid', tokenize='porter unicode61')",
			);
		});

		const recovered = await maintenance.backfillFts({ checkpointKey: "fts.checkpoint-poisoning", chunkSize: 2 });

		expect(recovered).toMatchObject({ status: "complete", processed: 7 });
		expect(countFts(database.path)).toBe(7);
	});

	test("resets a running checkpoint after the index is recreated", async () => {
		const database = makeDatabase();
		directory = database.directory;
		maintenance = await createInitializedMaintenance({ dbPath: database.path });

		await expect(
			maintenance.backfillFts({ checkpointKey: "fts.running-reset", chunkSize: 2, maxChunks: 1 }),
		).resolves.toMatchObject({ status: "running", cursor: 2, processed: 2 });

		await writeWithOwnerStopped(database.path, (db) => {
			db.exec("DROP TABLE memories_fts");
			db.exec(
				"CREATE VIRTUAL TABLE memories_fts USING fts5(content, content='memories', content_rowid='rowid', tokenize='porter unicode61')",
			);
		});

		const recovered = await maintenance.backfillFts({ checkpointKey: "fts.running-reset", chunkSize: 2 });

		expect(recovered).toMatchObject({ status: "complete", processed: 7 });
		expect(countFts(database.path)).toBe(7);
	});
	test("stops a backfill at the run-level work budget and resumes later", async () => {
		const database = makeDatabase();
		directory = database.directory;
		maintenance = await createInitializedMaintenance({ dbPath: database.path });

		const bounded = await maintenance.backfillFts({
			checkpointKey: "fts.run-budget",
			chunkSize: 2,
			maxWorkUnits: 1,
		});
		expect(bounded).toMatchObject({ status: "running", chunks: 0, processed: 0 });

		const resumed = await maintenance.backfillFts({
			checkpointKey: "fts.run-budget",
			chunkSize: 2,
			maxWorkUnits: 10,
		});
		expect(resumed).toMatchObject({ status: "complete", processed: 7 });

		const cancelled = new AbortController();
		cancelled.abort();
		const cancelledRun = await maintenance.backfillFts({
			checkpointKey: "fts.cancelled",
			chunkSize: 2,
			signal: cancelled.signal,
		});
		expect(cancelledRun).toMatchObject({ status: "running", chunks: 0, processed: 0 });
	});
	test("reads queue pressure through the owner with age and liveness thresholds", async () => {
		const database = makeDatabase();
		directory = database.directory;
		const db = createMigrationDb(database.path);
		const old = new Date(Date.now() - 301_000).toISOString();
		db.prepare("INSERT INTO memory_jobs (status, job_type, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
			"pending",
			"remember",
			old,
			old,
		);
		db.close();
		maintenance = await createInitializedMaintenance({ dbPath: database.path });

		expect(await maintenance.queueIsHealthy()).toBe(false);
	});

	test("resumes from the durable checkpoint after an owner crash", async () => {
		const database = makeDatabase();
		directory = database.directory;
		const owner = createDbOwnerClient({ dbPath: database.path });
		await owner.initialize(database.directory);
		maintenance = await createInitializedMaintenance({ dbPath: database.path, owner });
		let killed = false;

		await expect(
			maintenance.backfillFts({
				checkpointKey: "fts.crash-resume",
				chunkSize: 2,
				maxChunks: 1,
				onChunk: () => {
					if (killed) return;
					killed = true;
					const pid = owner.health().pid;
					if (pid === null) throw new Error("owner did not publish a pid");
					process.kill(pid, "SIGKILL");
				},
			}),
		).resolves.toMatchObject({ status: "running", processed: 2 });
		const exitDeadline = Date.now() + 10_000;
		while (owner.health().state === "ready" && Date.now() < exitDeadline) await Bun.sleep(5);
		expect(owner.health().state).toBe("dead");

		await expect(maintenance.backfillFts({ checkpointKey: "fts.crash-resume", chunkSize: 2 })).resolves.toMatchObject({
			status: "complete",
			processed: 7,
		});
		expect(countFts(database.path)).toBe(7);
		const replacementPid = owner.health().pid;
		expect(replacementPid).not.toBeNull();
		try {
			await maintenance.close();
			expect(owner.health().state).toBe("closed");
			if (replacementPid !== null) expect(() => process.kill(replacementPid, 0)).toThrow();
		} finally {
			await owner.close();
		}
	});

	test("rebuilds tokenizer state through the owner before chunking", async () => {
		const database = makeDatabase();
		directory = database.directory;
		maintenance = await createInitializedMaintenance({ dbPath: database.path });

		const partial = await maintenance.rebuildFts({ chunkSize: 3, maxChunks: 1 });
		expect(partial).toMatchObject({ status: "running", processed: 3 });
		expect(countFts(database.path)).toBe(3);
		const result = await maintenance.rebuildFts({
			chunkSize: 3,
			audit: {
				action: "fts-rebuild",
				actor: "daemon",
				reason: "test repair",
				actorType: "daemon",
				requestId: "request-test",
				message: "rebuild completed",
			},
		});

		expect(result.status).toBe("complete");
		expect(result.processed).toBe(7);
		expect(countFts(database.path)).toBe(7);
		const db = createMigrationDb(database.path, { readonly: true });
		const audit = db.prepare("SELECT changed_by, reason, actor_type, request_id FROM memory_history").get() as {
			changed_by: string;
			reason: string;
			actor_type: string;
			request_id: string;
		};
		db.close();
		expect(audit).toEqual({
			changed_by: "daemon",
			reason: "test repair",
			actor_type: "daemon",
			request_id: "request-test",
		});
	});
});

describe("registered DB owner maintenance", () => {
	afterEach(async () => {
		await closeRegisteredDbOwnerMaintenance();
	});

	test("clears the registry before awaiting an asynchronous close", async () => {
		let release: (() => void) | undefined;
		const closed = new Promise<void>((resolve) => {
			release = resolve;
		});
		const maintenance = {
			close: async (): Promise<void> => await closed,
		} as unknown as DbOwnerMaintenance;
		registerDbOwnerMaintenance(maintenance);

		const closing = closeRegisteredDbOwnerMaintenance();
		expect(getDbOwnerMaintenance()).toBeNull();
		expect(isDbOwnerMaintenanceClosing()).toBe(true);
		expect(() => registerDbOwnerMaintenance(maintenance)).toThrow("DB owner maintenance is closing");

		release?.();
		await closing;
		expect(getDbOwnerMaintenance()).toBeNull();
		expect(isDbOwnerMaintenanceClosing()).toBe(false);
	});

	test("requires explicit close before replacing the registered maintenance", async () => {
		const first = { close: async (): Promise<void> => {} } as unknown as DbOwnerMaintenance;
		const second = { close: async (): Promise<void> => {} } as unknown as DbOwnerMaintenance;
		registerDbOwnerMaintenance(first);
		expect(() => registerDbOwnerMaintenance(second)).toThrow(
			"DB owner maintenance is already registered; close it before replacement",
		);

		await closeRegisteredDbOwnerMaintenance();
		expect(() => registerDbOwnerMaintenance(second)).not.toThrow();
	});

	test("waits for a registered maintenance lease before closing the owner", async () => {
		let release: (() => void) | undefined;
		let signalStarted: (() => void) | undefined;
		let closeCalls = 0;
		const started = new Promise<void>((resolve) => {
			signalStarted = resolve;
		});
		const maintenance = {
			close: async (): Promise<void> => {
				closeCalls += 1;
			},
		} as unknown as DbOwnerMaintenance;
		registerDbOwnerMaintenance(maintenance);

		const operation = withRegisteredDbOwnerMaintenance(async (current) => {
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			signalStarted?.();
			await gate;
			return current;
		});
		await started;
		const closing = closeRegisteredDbOwnerMaintenance();
		expect(getDbOwnerMaintenance()).toBeNull();
		expect(closeCalls).toBe(0);

		release?.();
		await expect(operation).resolves.toBe(maintenance);
		await closing;
		expect(closeCalls).toBe(1);
	});

	test("keeps a submitted owner job leased through worker completion", async () => {
		let resolveResult: ((value: string) => void) | undefined;
		let resolveMetrics: ((value: undefined) => void) | undefined;
		let closeCalls = 0;
		const owner = {
			submit: () => ({
				job: {} as never,
				result: new Promise<string>((resolve) => {
					resolveResult = resolve;
				}),
				metrics: new Promise<undefined>((resolve) => {
					resolveMetrics = resolve;
				}),
				cancel: (): void => {},
			}),
		} as unknown as DbOwnerClient;
		const maintenance = {
			owner,
			close: async (): Promise<void> => {
				closeCalls += 1;
			},
		} as unknown as DbOwnerMaintenance;
		registerDbOwnerMaintenance(maintenance);

		const handle = submitRegisteredDbOwnerJob<string>(
			owner,
			{ kind: "query", statement: { sql: "SELECT 1", result: "get" } },
			{ operation: "test.registered-submit", lane: "read", deadlineMs: 1_000 },
		);
		if (handle === null) throw new Error("registered owner job was not admitted");
		const closing = closeRegisteredDbOwnerMaintenance();
		resolveResult?.("ok");
		await expect(handle.result).resolves.toBe("ok");
		expect(closeCalls).toBe(0);

		resolveMetrics?.(undefined);
		await closing;
		expect(closeCalls).toBe(1);
	});

	test("keeps active proxy jobs callable while the registry drains", async () => {
		let resolveResult: ((value: string) => void) | undefined;
		let resolveMetrics: ((value: undefined) => void) | undefined;
		let cancelCalls = 0;
		let closeCalls = 0;
		const owner = {
			submit: () => ({
				job: { id: "active" } as never,
				result: new Promise<string>((resolve) => {
					resolveResult = resolve;
				}),
				metrics: new Promise<undefined>((resolve) => {
					resolveMetrics = resolve;
				}),
				cancel: (): void => {},
			}),
			awaitResult: async <Result>(handle: { result: Promise<Result> }): Promise<Result> => await handle.result,
			cancel: (): void => {
				cancelCalls += 1;
			},
		} as unknown as DbOwnerClient;
		registerDbOwnerMaintenance({
			owner,
			close: async (): Promise<void> => {
				closeCalls += 1;
			},
		} as unknown as DbOwnerMaintenance);

		const proxy = await getDbOwner();
		const handle = proxy.submit<string>(
			{ kind: "query", statement: { sql: "SELECT 1", result: "get" } },
			{ operation: "test.proxy-submit", lane: "read", deadlineMs: 1_000 },
		);
		const closing = closeRegisteredDbOwnerMaintenance();
		proxy.cancel("active");
		expect(cancelCalls).toBe(1);
		resolveResult?.("ok");
		await expect(proxy.awaitResult(handle)).resolves.toBe("ok");
		expect(closeCalls).toBe(0);

		resolveMetrics?.(undefined);
		await closing;
		expect(closeCalls).toBe(1);
	});

	test("returns an owner proxy that fails closed after registry retirement", async () => {
		const owner = {
			health: () => ({ state: "ready" }),
		} as unknown as DbOwnerClient;
		const maintenance = {
			owner,
			close: async (): Promise<void> => {},
		} as unknown as DbOwnerMaintenance;
		registerDbOwnerMaintenance(maintenance);

		const proxy = await getDbOwner();
		expect(proxy).not.toBe(owner);
		expect(proxy.health().state).toBe("ready");
		await closeRegisteredDbOwnerMaintenance();
		expect(() => proxy.health()).toThrow("DB owner maintenance is no longer registered");
		await expect(proxy.close()).rejects.toThrow("DB owner maintenance is no longer registered");
	});

	test("rejects stale owner proxies after replacement", async () => {
		const firstOwner = {
			health: () => ({ state: "ready" }),
		} as unknown as DbOwnerClient;
		const secondOwner = {
			health: () => ({ state: "ready" }),
		} as unknown as DbOwnerClient;
		registerDbOwnerMaintenance({
			owner: firstOwner,
			close: async (): Promise<void> => {},
		} as unknown as DbOwnerMaintenance);
		const firstProxy = await getDbOwner();

		await closeRegisteredDbOwnerMaintenance();
		registerDbOwnerMaintenance({
			owner: secondOwner,
			close: async (): Promise<void> => {},
		} as unknown as DbOwnerMaintenance);

		await expect(firstProxy.start()).rejects.toThrow("DB owner maintenance is no longer registered");
		await expect(firstProxy.initialize()).rejects.toThrow("DB owner maintenance is no longer registered");
		const staleHandle = { job: { id: "retired" } } as never;
		await expect(firstProxy.awaitResult(staleHandle)).rejects.toThrow("DB owner maintenance is no longer registered");
		expect(() => firstProxy.cancel("retired")).toThrow("DB owner maintenance is no longer registered");
	});
});

function makeVectorRepairDatabase(rowCount: number): { readonly directory: string; readonly path: string } {
	const directory = mkdtempSync(join(tmpdir(), "signet-vector-repair-owner-"));
	const path = join(directory, "memory.db");
	const db = createMigrationDb(path);
	db.exec("PRAGMA journal_mode = WAL");
	runMigrations(db as never);
	db.exec("DROP TABLE IF EXISTS vec_embeddings");
	db.exec(
		"CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3] distance_metric=cosine)",
	);
	const now = new Date().toISOString();
	const insertMemory = db.prepare(
		`INSERT INTO memories (id, content, content_hash, agent_id, type, created_at, updated_at, updated_by)
		 VALUES (?, ?, ?, 'default', 'fact', ?, ?, 'test')`,
	);
	const insertEmbedding = db.prepare(
		`INSERT INTO embeddings (id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id)
		 VALUES (?, ?, ?, 3, 'memory', ?, ?, ?, 'default')`,
	);
	db.exec("BEGIN");
	for (let index = 0; index < rowCount; index += 1) {
		const memoryId = `owner-vector-memory-${index}`;
		insertMemory.run(memoryId, `owner vector memory ${index}`, `owner-vector-hash-${index}`, now, now);
		insertEmbedding.run(
			`owner-vector-embedding-${index}`,
			`owner-vector-hash-${index}`,
			Buffer.from(new Float32Array([index, index + 1, index + 2]).buffer),
			memoryId,
			`owner vector memory ${index}`,
			now,
		);
	}
	db.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)").run(
		"owner-vector-orphan",
		Buffer.from(new Float32Array([9, 9, 9]).buffer),
	);
	db.exec("COMMIT");
	db.close();
	return { directory, path };
}

describe("DB owner vector repair", () => {
	let maintenance: ReturnType<typeof createDbOwnerMaintenance> | null = null;
	let directory: string | null = null;

	afterEach(async () => {
		await maintenance?.close();
		maintenance = null;
		if (directory !== null) rmSync(directory, { recursive: true, force: true });
		directory = null;
	});

	test("keeps large-corpus owner batches bounded and resumes after owner restart", async () => {
		const database = makeVectorRepairDatabase(250);
		directory = database.directory;
		const request: DbOwnerVectorRepairInput = {
			operation: "resync",
			agentId: "default",
			checkpointId: "compiled-large-corpus-checkpoint",
			batchSize: 50,
			maxVectorBytes: 256 * 1024,
			audit: {
				action: "resyncVectorIndex",
				actor: "test-operator",
				reason: "compiled large-corpus regression",
				actorType: "operator",
			},
		};
		maintenance = await createInitializedMaintenance({ dbPath: database.path });
		const latencies: number[] = [];
		let measuring = true;
		const measureLoop = async (): Promise<void> => {
			while (measuring) {
				const started = performance.now();
				await new Promise<void>((resolve) => setImmediate(resolve));
				latencies.push(performance.now() - started);
			}
		};
		const measuringPromise = measureLoop();

		let result = await maintenance.vectorRepair(request);
		expect(result.batchRows).toBeLessThanOrEqual(50);
		expect(result.batchBytes).toBeLessThanOrEqual(256 * 1024);
		await maintenance.close();
		maintenance = null;
		maintenance = await createInitializedMaintenance({ dbPath: database.path });
		let batches = 1;
		while (result.status !== "complete") {
			result = await maintenance.vectorRepair(request);
			expect(result.batchRows).toBeLessThanOrEqual(50);
			expect(result.batchBytes).toBeLessThanOrEqual(256 * 1024);
			batches += 1;
			if (batches > 20) throw new Error("owner vector repair did not converge");
		}
		measuring = false;
		await measuringPromise;

		expect(result.remaining).toBe(0);
		expect(result.affected).toBe(250);
		expect(batches).toBeGreaterThan(3);
		expect(latencies.reduce((maximum, latency) => Math.max(maximum, latency), 0)).toBeLessThan(500);
		const finalDb = createMigrationDb(database.path, { readonly: true });
		expect(finalDb.prepare("SELECT COUNT(*) AS n FROM vec_embeddings").get()).toEqual({ n: 251 });
		expect(finalDb.prepare("SELECT id FROM vec_embeddings WHERE id = 'owner-vector-orphan'").get()).toEqual({
			id: "owner-vector-orphan",
		});
		const audits = finalDb
			.prepare("SELECT metadata FROM memory_history WHERE metadata LIKE '%operationId%'")
			.all() as Array<{ metadata: string }>;
		finalDb.close();
		expect(audits.length).toBeGreaterThan(1);
		expect(audits.some((row) => row.metadata.includes("repair.vector-resync.missing-vectors"))).toBe(true);
	});
});
