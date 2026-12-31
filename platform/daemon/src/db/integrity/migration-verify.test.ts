import { afterEach, describe, expect, test } from "bun:test";
import { spawn as spawnChild } from "node:child_process";
import { migrate, openConnection } from "@signet/core-binding";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRetainedMigrationVerifyStatus } from "./migration-startup";
import {
	getDatabaseIntegrityStatus,
	publishDatabaseIntegrityStatus,
	resetGlobalIntegrityLatch,
	updateDatabaseIntegrityStatus,
} from "./integrity";
import {
	readMigrationVerifySidecarStatus,
	MIGRATION_VERIFY_FAILED_STATUS,
	MIGRATION_VERIFY_OPERATOR_GUIDANCE,
	ParkedMigrationReverifyRefused,
	cancelParkedMigrationReverify,
	registerParkedMigrationReverify,
	reverifyParkedMigration,
} from "./migration-verify";
import { pendingMigrationBackupPath, releaseMigrationBackups } from "../owner/accessor";
import type { DbOwnerClient } from "../owner/client";
import { createDbOwnerClient, DbOwnerAdmissionError, DbOwnerDeadlineError } from "../owner/client";
import { DB_OWNER_MAX_MAINTENANCE_DEADLINE_MS } from "../owner/protocol";
import {
	MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS,
	MIGRATION_VERIFY_MAX_INCOMPLETE_ATTEMPTS,
	MIGRATION_VERIFY_PARKED_STATUS,
	MIGRATION_VERIFY_RETRY_INTERVAL_MS,
	createMigrationVerifySetupRetry,
	migrationVerifyAttemptDeadlineMs,
	migrationVerifyCheckpointKey,
	runMigrationIntegrityVerify,
	runMigrationIntegrityVerifyGate,
	type MigrationVerifyCheckpointStore,
	type MigrationVerifyResult,
} from "./migration-verify";
import {
	readMigrationVerifyCheckpoint,
	resolveParkedMigrationVerify,
	type MigrationVerifyCheckpoint,
	markMigrationVerifyTerminal,
} from "./incremental";

const owner = {} as DbOwnerClient;

function attempt(phase: MigrationVerifyResult["phase"]): MigrationVerifyResult {
	return {
		phase,
		admitted: true,
		messages: phase === "failed" ? ["corrupt"] : [],
		elapsedMs: 12,
		attemptDeadlineMs: 300_000,
	};
}

function fakeStore(
	initialAttemptCount = 0,
	events: string[] = [],
): {
	store: MigrationVerifyCheckpointStore;
	state: { checkpoint: MigrationVerifyCheckpoint; terminal: string | null };
} {
	const state = {
		checkpoint: { attemptCount: initialAttemptCount, status: "running" } as MigrationVerifyCheckpoint,
		terminal: null as string | null,
	};
	return {
		state,
		store: {
			read: async () => state.checkpoint,
			incrementIncompleteAttempt: async () => {
				events.push("attempt-persisted");
				state.checkpoint = { ...state.checkpoint, attemptCount: state.checkpoint.attemptCount + 1 };
				return state.checkpoint.attemptCount;
			},
			markTerminal: async (status) => {
				state.terminal = status;
				state.checkpoint = { ...state.checkpoint, status };
			},
		},
	};
}

describe("migration integrity verify gate", () => {
	test("returns a failed result for recognized corruption errors", async () => {
		const failure = new Error("database disk image is malformed");
		const progress: MigrationVerifyResult[] = [];
		const failingOwner = {
			submit: () => ({ result: Promise.reject(failure), metrics: Promise.resolve(undefined), job: {} }),
		} as unknown as DbOwnerClient;

		await expect(
			runMigrationIntegrityVerify({
				owner: failingOwner,
				onProgress: (result) => {
					progress.push(result);
				},
			}),
		).resolves.toMatchObject({ phase: "failed", messages: ["database disk image is malformed"] });
		expect(progress).toHaveLength(1);
		expect(progress[0]?.phase).toBe("failed");
	});

	for (const code of [{ code: "SQLITE_CORRUPT" }, { code: "SQLITE_CORRUPT_VTAB", sqliteCode: 267 }])
		test(`returns a failed result for a novel message with ${code.code}`, async () => {
			const failure = Object.assign(new Error("malformed database schema (novel variant)"), code);
			const failingOwner = {
				submit: () => ({ result: Promise.reject(failure), metrics: Promise.resolve(undefined), job: {} }),
			} as unknown as DbOwnerClient;

			await expect(runMigrationIntegrityVerify({ owner: failingOwner })).resolves.toMatchObject({
				phase: "failed",
				messages: ["malformed database schema (novel variant)"],
			});
		});

	test("treats non-ok integrity rows as corruption", async () => {
		const corruptOwner = {
			submit: () => ({
				result: Promise.resolve({ ok: false, messages: ["row missing from index"], checked: 1, phase: "complete" }),
				metrics: Promise.resolve(undefined),
				job: {},
			}),
		} as unknown as DbOwnerClient;

		expect(await runMigrationIntegrityVerify({ owner: corruptOwner })).toMatchObject({ phase: "failed" });
	});

	test("treats infrastructure errors as incomplete so they remain retryable", async () => {
		const failure = new Error("owner queue rejected transiently");
		const failingOwner = {
			submit: () => ({ result: Promise.reject(failure), metrics: Promise.resolve(undefined), job: {} }),
		} as unknown as DbOwnerClient;

		await expect(runMigrationIntegrityVerify({ owner: failingOwner })).resolves.toMatchObject({
			phase: "incomplete",
			messages: ["owner queue rejected transiently"],
		});
	});

	test("releases admission failures without waiting for a nonexistent worker", async () => {
		let admissionFailures = 0;
		const admissionOwner = {
			submit: () => {
				throw new DbOwnerAdmissionError("DB_OWNER_QUEUE_FULL", "maintenance queue is full");
			},
		} as unknown as DbOwnerClient;

		const result = await runMigrationIntegrityVerify({
			owner: admissionOwner,
			onAdmissionFailure: () => {
				admissionFailures += 1;
			},
		});

		expect(result).toMatchObject({ phase: "incomplete", admitted: false });
		expect(admissionFailures).toBe(1);
	});

	test("keeps deadline completion tied to the owner worker result", async () => {
		let resolveMetrics: () => void = () => {};
		const metrics = new Promise<void>((resolve) => {
			resolveMetrics = resolve;
		});
		const settled: boolean[] = [];
		const deadlineOwner = {
			submit: () => ({
				result: Promise.reject(new DbOwnerDeadlineError("integrity-job")),
				metrics,
				job: { enqueuedAt: Date.now() },
			}),
		} as unknown as DbOwnerClient;

		await expect(
			runMigrationIntegrityVerify({
				owner: deadlineOwner,
				onWorkerSettled: () => {
					settled.push(true);
				},
			}),
		).resolves.toMatchObject({
			phase: "incomplete",
			admitted: true,
		});
		expect(settled).toEqual([]);
		resolveMetrics();
		await Bun.sleep(0);
		expect(settled).toEqual([true]);
	});

	test("completes a full check whose work exceeds a per-slice budget against the real owner", async () => {
		const directory = mkdtempSync(join(tmpdir(), "migration-verify-owner-"));
		const path = join(directory, "memory.db");
		const now = new Date().toISOString();
		migrate(path, { networkFilesystem: false, now });
		const database = openConnection(path, { repair: true, networkFilesystem: false, lock: "external", now });
		database.exec(
			"CREATE TABLE heavy(a TEXT,b TEXT,c TEXT); CREATE INDEX heavy_a ON heavy(a); CREATE INDEX heavy_b ON heavy(b,a); CREATE INDEX heavy_c ON heavy(c,b); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<600000) INSERT INTO heavy SELECT 'a'||i,'b'||(i%97),'c'||(i%13) FROM n",
		);
		database.close();
		const realOwner = createDbOwnerClient({ dbPath: path });
		try {
			const result = await runMigrationIntegrityVerify({ owner: realOwner, attemptDeadlineMs: 120_000 });
			expect(result).toMatchObject({ phase: "pass", admitted: true, messages: ["ok"] });
		} finally {
			await realOwner.close();
			rmSync(directory, { recursive: true, force: true });
		}
	}, 120_000);

	test("scopes checkpoint state to the backup generation", () => {
		expect(migrationVerifyCheckpointKey("/tmp/memories.db.bak-v151-1234")).toBe(
			"database.migration-verify:memories.db.bak-v151-1234",
		);
		expect(migrationVerifyCheckpointKey("/tmp/memories.db.bak-v152-5678")).not.toBe(
			migrationVerifyCheckpointKey("/tmp/memories.db.bak-v151-1234"),
		);
	});

	test("derives an admissible attempt budget from the database size", () => {
		expect(migrationVerifyAttemptDeadlineMs(0)).toBe(MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS);
		expect(migrationVerifyAttemptDeadlineMs(10 * 1024 * 1024)).toBe(MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS + 1000);
		expect(migrationVerifyAttemptDeadlineMs(128 * 1024 * 1024)).toBeGreaterThan(migrationVerifyAttemptDeadlineMs(1024));
		const largeDatabaseBudget = migrationVerifyAttemptDeadlineMs(7.8 * 1024 ** 3);
		expect(largeDatabaseBudget).toBeGreaterThanOrEqual(MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS);
		expect(largeDatabaseBudget).toBeLessThanOrEqual(DB_OWNER_MAX_MAINTENANCE_DEADLINE_MS);
		expect(migrationVerifyAttemptDeadlineMs(Number.MAX_VALUE)).toBe(DB_OWNER_MAX_MAINTENANCE_DEADLINE_MS);
		expect(MIGRATION_VERIFY_RETRY_INTERVAL_MS).toBe(30 * 60_000);
	});

	test("bounds setup rejection retries and shares the policy with continuations", async () => {
		const scheduled: Array<() => void> = [];
		const warnings: number[] = [];
		const giveUps: number[] = [];
		let calls = 0;
		const retry = createMigrationVerifySetupRetry({
			run: async () => {
				calls += 1;
				throw new Error(`rejection ${calls}`);
			},
			scheduleNextAttempt: (callback, delayMs) => {
				expect(delayMs).toBe(MIGRATION_VERIFY_RETRY_INTERVAL_MS);
				scheduled.push(callback);
			},
			logWarn: (_message, details) => warnings.push(Number(details.attemptCount)),
			logError: (_message, _error, details) => giveUps.push(Number(details.attemptCount)),
		});

		retry.run();
		await Bun.sleep(0);
		scheduled.shift()?.();
		await Bun.sleep(0);
		scheduled.shift()?.();
		await Bun.sleep(0);

		expect(calls).toBe(3);
		expect(warnings).toEqual([1, 2]);
		expect(giveUps).toEqual([3]);
	});

	test("blocks writes when the real owner finds the checkpoint table corrupt", async () => {
		const directory = mkdtempSync(join(tmpdir(), "migration-verify-corrupt-"));
		const path = join(directory, "memory.db");
		const now = new Date().toISOString();
		migrate(path, { networkFilesystem: false, now });
		const database = openConnection(path, { repair: true, networkFilesystem: false, lock: "external", now });
		const roots = database
			.prepare("SELECT rootpage FROM sqlite_master WHERE tbl_name='db_integrity_checkpoints' AND rootpage>0")
			.all();
		database.close();
		const bytes = readFileSync(path);
		const pageSize = bytes.readUInt16BE(16) === 1 ? 65536 : bytes.readUInt16BE(16);
		for (const row of roots) bytes.fill(0xff, (Number(row.rootpage) - 1) * pageSize, Number(row.rootpage) * pageSize);
		writeFileSync(path, bytes);
		const backupPath = `${path}.bak-v151-1234`;
		const states: string[] = [];
		let blocked = false;
		const realOwner = createDbOwnerClient({ dbPath: path });
		try {
			const result = await runMigrationIntegrityVerifyGate({
				owner: realOwner,
				backupPath,
				pruneBackup: () => {
					throw new Error("A corrupt database must keep its rollback backup");
				},
				armWriteBlock: () => {
					blocked = true;
				},
				publishStatus: (state) => states.push(state),
			});
			expect(result).toMatchObject({ phase: "failed", scheduled: false });
			expect(blocked).toBe(true);
			expect(states.at(-1)).toBe("corrupt");
			expect(readMigrationVerifySidecarStatus(backupPath)).toBe(MIGRATION_VERIFY_FAILED_STATUS);
		} finally {
			await realOwner.close();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test("prunes the rollback backup only after a pass result", async () => {
		const { store, state } = fakeStore();
		let pruned = false;
		let reset = false;
		const publications: Array<{ state: string; messages: readonly string[] | undefined }> = [];
		const result = await runMigrationIntegrityVerifyGate({
			owner,
			backupPath: "/tmp/memories.db.bak-v151-1234",
			checkpointStore: store,
			runAttempt: async () => attempt("pass"),
			pruneBackup: () => {
				pruned = true;
			},
			resetGlobalLatch: () => {
				reset = true;
			},
			publishStatus: (publishedState, messages) => {
				publications.push({ state: publishedState, messages });
			},
		});

		expect(result.phase).toBe("pass");
		expect(pruned).toBe(true);
		expect(reset).toBe(true);
		expect(state.terminal).toBe("complete");
		expect(publications).toEqual([
			{ state: "degraded", messages: ["degraded:integrity-unverified"] },
			{ state: "healthy", messages: undefined },
		]);
	});

	test.each([
		{ damage: "only the sweep", global: false, after: { state: "healthy", integrity: null, repairGuidance: null } },
		{ damage: "the whole database", global: true, after: { state: "corrupt", integrity: "global damage" } },
	])("publishes the right verdict after a pass when $damage was corrupt", async ({ global, after }) => {
		const progress = {
			checkpointKey: "database.quick-check",
			phase: "complete",
			checkedObjects: 1,
			skippedObjects: 0,
			failedObjects: 1,
			remainingObjects: 0,
			lastObject: null,
			databasePagesObserved: 0,
			databaseBytesObserved: 0,
			elapsedMs: 1,
			ownerQueueAdmissionMs: 0,
			ownerExecutionMs: 1,
			cancellationReason: null,
			degradationReason: null,
		} as const;
		resetGlobalIntegrityLatch();
		try {
			publishDatabaseIntegrityStatus("degraded", ["degraded:integrity-unverified"], undefined, "parked guidance");
			if (global) publishDatabaseIntegrityStatus("corrupt", ["global damage"]);
			updateDatabaseIntegrityStatus(progress);
			expect(getDatabaseIntegrityStatus().state).toBe("corrupt");
			let resets = 0;
			const result = await runMigrationIntegrityVerifyGate({
				owner,
				backupPath: "/tmp/memories.db.bak-v151-1234",
				checkpointStore: fakeStore().store,
				runAttempt: async () => attempt("pass"),
				pruneBackup: () => {},
				resetGlobalLatch: () => {
					resets++;
					resetGlobalIntegrityLatch();
				},
				publishStatus: (state, messages) => publishDatabaseIntegrityStatus(state, messages),
			});
			expect(result.phase).toBe("pass");
			expect(getDatabaseIntegrityStatus()).toMatchObject(after);
			expect(resets).toBe(global ? 0 : 1);
		} finally {
			resetGlobalIntegrityLatch();
			updateDatabaseIntegrityStatus({ ...progress, failedObjects: 0 });
		}
	});

	test("records the pass checkpoint before rollback pruning", async () => {
		const { store, state } = fakeStore();
		const logs: Array<{ message: string; details: Record<string, unknown> | undefined }> = [];
		const pruneError = new Error("disk full while deleting backup");

		await expect(
			runMigrationIntegrityVerifyGate({
				owner,
				backupPath: "/tmp/memories.db.bak-v151-1234",
				checkpointStore: store,
				runAttempt: async () => attempt("pass"),
				pruneBackup: () => {
					throw pruneError;
				},
				log: (message, details) => logs.push({ message, details }),
			}),
		).rejects.toThrow("disk full while deleting backup");

		expect(state.terminal).toBe("complete");
		expect(logs).toContainEqual({
			message: "Global integrity check passed but rollback backup prune failed",
			details: { error: "disk full while deleting backup" },
		});
	});

	test("retains the rollback backup and schedules only one fixed-delay retry after incomplete", async () => {
		const events: string[] = [];
		const { store, state } = fakeStore(0, events);
		let pruned = false;
		let scheduledDelay = 0;
		const publications: Array<{ state: string; messages: readonly string[] | undefined }> = [];
		const result = await runMigrationIntegrityVerifyGate({
			owner,
			backupPath: "/tmp/memories.db.bak-v151-1234",
			checkpointStore: store,
			runAttempt: async () => {
				expect(events).toEqual(["attempt-persisted"]);
				events.push("integrity-check");
				return attempt("incomplete");
			},
			pruneBackup: () => {
				pruned = true;
			},
			scheduleNextAttempt: (_callback, delayMs) => {
				scheduledDelay = delayMs;
			},
			publishStatus: (publishedState, messages) => {
				publications.push({ state: publishedState, messages });
			},
		});

		expect(result.phase).toBe("incomplete");
		expect(result.scheduled).toBe(true);
		expect(pruned).toBe(false);
		expect(scheduledDelay).toBe(MIGRATION_VERIFY_RETRY_INTERVAL_MS);
		expect(state.checkpoint.attemptCount).toBe(1);
		expect(publications).toEqual([{ state: "degraded", messages: ["degraded:integrity-unverified"] }]);
	});

	test("routes continuation retries through the injected wrapped runner", async () => {
		const { store } = fakeStore();
		let scheduled: (() => void) | undefined;
		let wrappedCalls = 0;
		await runMigrationIntegrityVerifyGate({
			owner,
			backupPath: "/tmp/memories.db.bak-v151-wrapped",
			checkpointStore: store,
			runAttempt: async () => attempt("incomplete"),
			pruneBackup: () => {},
			scheduleNextAttempt: (callback) => {
				scheduled = callback;
			},
			continuation: async () => {
				wrappedCalls += 1;
				return { phase: "terminal", attemptCount: 1, admitted: false, scheduled: false };
			},
		});

		scheduled?.();
		await Bun.sleep(0);
		expect(wrappedCalls).toBe(1);
	});

	test("retains the rollback backup and stops immediately after a failed result", async () => {
		const { store, state } = fakeStore();
		let pruned = false;
		let scheduled = false;
		const publications: Array<{ state: string; messages: readonly string[] | undefined }> = [];
		const result = await runMigrationIntegrityVerifyGate({
			owner,
			backupPath: "/tmp/memories.db.bak-v151-1234",
			checkpointStore: store,
			runAttempt: async () => attempt("failed"),
			pruneBackup: () => {
				pruned = true;
			},
			scheduleNextAttempt: () => {
				scheduled = true;
			},
			publishStatus: (publishedState, messages) => {
				publications.push({ state: publishedState, messages });
			},
		});

		expect(result.phase).toBe("failed");
		expect(pruned).toBe(false);
		expect(scheduled).toBe(false);
		expect(state.terminal).toBe("failed:integrity-unverified");
		expect(publications).toEqual([
			{ state: "degraded", messages: ["degraded:integrity-unverified"] },
			{ state: "corrupt", messages: ["corrupt"] },
		]);
	});

	test("arms the write block when a durable failed checkpoint is discovered late", async () => {
		const { store, state } = fakeStore();
		state.checkpoint = { attemptCount: 4, status: "failed:integrity-unverified" };
		let armed = 0;
		const published: string[] = [];

		const result = await runMigrationIntegrityVerifyGate({
			owner,
			backupPath: "/tmp/memories.db.bak-v151-late-failure",
			checkpointStore: store,
			pruneBackup: () => {},
			armWriteBlock: () => {
				armed += 1;
			},
			publishStatus: (status) => published.push(status),
		});

		expect(result.phase).toBe("terminal");
		expect(armed).toBe(1);
		expect(published).toEqual(["corrupt"]);
	});

	test.each(["failed", "incomplete"] as const)(
		"retains %s verdict before rejected checkpoint persistence and startup",
		async (phase) => {
			const root = mkdtempSync(join(tmpdir(), "migration-sidecar-"));
			const backupPath = join(root, "backup.db");
			const status = phase === "failed" ? MIGRATION_VERIFY_FAILED_STATUS : MIGRATION_VERIFY_PARKED_STATUS;
			const { store } = fakeStore(MIGRATION_VERIFY_MAX_INCOMPLETE_ATTEMPTS - 1);
			const failingStore: MigrationVerifyCheckpointStore = {
				...store,
				markTerminal: async () => {
					expect(readMigrationVerifySidecarStatus(backupPath)).toBe(status);
					throw new Error("checkpoint persistence rejected");
				},
			};
			try {
				await expect(
					runMigrationIntegrityVerifyGate({
						owner,
						backupPath,
						checkpointStore: failingStore,
						runAttempt: async () => attempt(phase),
						pruneBackup: () => {},
					}),
				).rejects.toThrow("checkpoint persistence rejected");
				expect(await readRetainedMigrationVerifyStatus(owner, "sidecar-failure", backupPath)).toBe(status);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	test("publishes corruption before a terminal checkpoint write fails", async () => {
		const { store } = fakeStore();
		const events: string[] = [];
		const publications: string[] = [];
		const logs: string[] = [];
		const failingStore: MigrationVerifyCheckpointStore = {
			...store,
			markTerminal: async () => {
				events.push("mark-terminal");
				throw new Error("checkpoint owner rejected");
			},
		};

		await expect(
			runMigrationIntegrityVerifyGate({
				owner,
				backupPath: "/tmp/memories.db.bak-v151-1234",
				checkpointStore: failingStore,
				runAttempt: async () => attempt("failed"),
				pruneBackup: () => {},
				publishStatus: (state) => {
					events.push(`publish-${state}`);
					publications.push(state);
				},
				armWriteBlock: () => events.push("block-writes"),
				log: (message) => logs.push(message),
			}),
		).rejects.toThrow("checkpoint owner rejected");

		expect(events).toEqual(["publish-degraded", "publish-corrupt", "block-writes", "mark-terminal"]);
		expect(publications).toEqual(["degraded", "corrupt"]);
		expect(logs).toContain("Global integrity check failed; terminal checkpoint persistence rejected");
	});

	test("parks after eight incomplete attempts with degraded:integrity-unverified", async () => {
		const { store, state } = fakeStore(MIGRATION_VERIFY_MAX_INCOMPLETE_ATTEMPTS - 1);
		let pruned = false;
		let scheduled = false;
		const publications: Array<{ state: string; messages: readonly string[] | undefined }> = [];
		const result = await runMigrationIntegrityVerifyGate({
			owner,
			backupPath: "/tmp/memories.db.bak-v151-1234",
			checkpointStore: store,
			runAttempt: async () => attempt("incomplete"),
			pruneBackup: () => {
				pruned = true;
			},
			scheduleNextAttempt: () => {
				scheduled = true;
			},
			publishStatus: (publishedState, messages) => {
				publications.push({ state: publishedState, messages });
			},
		});

		expect(result.phase).toBe("parked");
		expect(result.attemptCount).toBe(MIGRATION_VERIFY_MAX_INCOMPLETE_ATTEMPTS);
		expect(state.terminal).toBe(MIGRATION_VERIFY_PARKED_STATUS);
		expect(pruned).toBe(false);
		expect(scheduled).toBe(false);
		expect(publications).toEqual([
			{ state: "degraded", messages: ["degraded:integrity-unverified"] },
			{ state: "degraded", messages: ["degraded:integrity-unverified", MIGRATION_VERIFY_OPERATOR_GUIDANCE] },
		]);
		expect(MIGRATION_VERIFY_OPERATOR_GUIDANCE).toContain("signet repair migration-verify");
	});
});

interface ParkedFixture {
	readonly directory: string;
	readonly dbPath: string;
	readonly backupPath: string;
	readonly key: string;
	readonly owner: ReturnType<typeof createDbOwnerClient>;
	readonly published: Array<{ readonly state: string; readonly guidance?: string }>;
	readonly writeBlocks: number[];
	readonly latches: number[];
	readonly settled: string[];
}

const parkedFixtures: ParkedFixture[] = [];
afterEach(async () => {
	registerParkedMigrationReverify(null);
	for (const fixture of parkedFixtures.splice(0)) {
		await fixture.owner.close();
		rmSync(fixture.directory, { recursive: true, force: true });
	}
});

function parkedFixture(
	options: { readonly status?: string | null; readonly corruptIndex?: boolean; readonly backup?: boolean } = {},
): ParkedFixture {
	const directory = mkdtempSync(join(tmpdir(), "migration-reverify-"));
	const dbPath = join(directory, "memory.db");
	const backupPath = `${dbPath}.bak-v175-1797826404724`;
	const key = migrationVerifyCheckpointKey(backupPath);
	const now = new Date().toISOString();
	migrate(dbPath, { networkFilesystem: false, now });
	const database = openConnection(dbPath, { repair: true, networkFilesystem: false, lock: "external", now });
	database.exec(
		"CREATE TABLE heavy(a TEXT,b TEXT); CREATE INDEX heavy_a ON heavy(a); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000) INSERT INTO heavy SELECT 'a'||i,'b'||i FROM n",
	);
	if (options.corruptIndex === true)
		database.exec(
			"CREATE INDEX heavy_mismatch ON heavy(a); PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql='CREATE INDEX heavy_mismatch ON heavy(b)' WHERE name='heavy_mismatch'; PRAGMA writable_schema=RESET",
		);
	const status = options.status === undefined ? MIGRATION_VERIFY_PARKED_STATUS : options.status;
	if (status !== null)
		database
			.prepare(
				"INSERT INTO db_integrity_checkpoints(checkpoint_key,status,attempt_count,schema_version,updated_at) VALUES(?,?,8,(SELECT schema_version FROM pragma_schema_version),?)",
			)
			.run(key, status, now);
	database.close();
	if (options.backup !== false) {
		copyFileSync(dbPath, backupPath);
		const source = statSync(dbPath);
		writeFileSync(
			`${backupPath}.cursor.json`,
			JSON.stringify({
				sourcePath: dbPath,
				sourceSize: source.size,
				sourceMtimeMs: source.mtimeMs,
				destination: backupPath,
				offset: source.size,
			}),
		);
		if (status !== null && status !== "running")
			writeFileSync(`${backupPath}.verdict.json`, JSON.stringify({ status, classifiedAt: now, findingsCount: 1 }));
	}
	const fixture: ParkedFixture = {
		directory,
		dbPath,
		backupPath,
		key,
		owner: createDbOwnerClient({ dbPath }),
		published: [],
		writeBlocks: [],
		latches: [],
		settled: [],
	};
	parkedFixtures.push(fixture);
	return fixture;
}

async function registerFixture(
	fixture: ParkedFixture,
	owner: DbOwnerClient = fixture.owner,
	log?: (message: string, details?: Record<string, unknown>) => void,
): Promise<void> {
	await fixture.owner.initialize(fixture.directory);
	registerParkedMigrationReverify({
		owner,
		pendingBackupPath: () => pendingMigrationBackupPath(fixture.dbPath),
		databaseSizeBytes: async () => statSync(fixture.dbPath).size,
		pruneBackup: (backupPath) => releaseMigrationBackups(fixture.dbPath, backupPath),
		publishStatus: (state, _messages, guidance) => fixture.published.push({ state, guidance }),
		armWriteBlock: () => fixture.writeBlocks.push(1),
		resetGlobalLatch: () => fixture.latches.push(1),
		log,
		onStart: () => fixture.settled.push("start"),
		onSettle: () => fixture.settled.push("settle"),
	});
}

function auditRows(
	fixture: ParkedFixture,
): Array<{ action: string; target_id: string; detail_json: string; actor_user_id: string }> {
	const database = openConnection(fixture.dbPath, {
		repair: true,
		networkFilesystem: false,
		lock: "external",
		readonly: true,
		now: new Date().toISOString(),
	});
	try {
		return database
			.query("SELECT action,target_id,detail_json,actor_user_id FROM audit_events WHERE target_id=?")
			.all<{ action: string; target_id: string; detail_json: string; actor_user_id: string }>(fixture.key);
	} finally {
		database.close();
	}
}

describe("manual verification of a parked migration checkpoint", () => {
	test("bounds the actor in UTF-8 bytes without splitting a character", async () => {
		const fixture = parkedFixture();
		await registerFixture(fixture);
		const result = await reverifyParkedMigration({ actor: "é".repeat(101), reason: "multibyte actor" });
		expect(result.status).toBe("pass");
		expect(auditRows(fixture)[0]?.actor_user_id).toBe("é".repeat(100));
	});
	test("re-verifies a parked checkpoint through the real owner and releases the backup", async () => {
		const fixture = parkedFixture();
		await registerFixture(fixture);
		const result = await reverifyParkedMigration({ actor: "operator", reason: "manual re-verify" });
		expect(result).toMatchObject({
			status: "pass",
			checkpointKey: fixture.key,
			checkpointStatus: "complete",
			messages: ["ok"],
			migrationBackupPending: false,
			ftsStartupRecovery: "next_start",
		});
		expect(result.auditId).toStartWith("integrity:");
		expect(existsSync(fixture.backupPath)).toBe(false);
		expect(existsSync(`${fixture.backupPath}.cursor.json`)).toBe(false);
		expect(existsSync(`${fixture.backupPath}.verdict.json`)).toBe(false);
		expect((await readMigrationVerifyCheckpoint(fixture.owner, fixture.key)).status).toBe("complete");
		const audit = auditRows(fixture);
		expect(audit).toHaveLength(1);
		expect(audit[0]?.action).toBe("database.migration_verify.resolve_parked");
		expect(JSON.parse(audit[0]?.detail_json ?? "{}")).toMatchObject({
			from: MIGRATION_VERIFY_PARKED_STATUS,
			to: "complete",
			reason: "manual re-verify",
		});
		expect(fixture.published.at(-1)).toEqual({ state: "healthy", guidance: undefined });
		expect(fixture.latches).toEqual([1]);
		expect(fixture.settled).toEqual(["start", "settle"]);
		await expect(reverifyParkedMigration({ actor: "operator", reason: "again" })).rejects.toMatchObject({
			reason: "no_backup",
		});
	}, 60_000);

	test.each([
		[false, false, false],
		[false, true, false],
		[true, false, false],
		[true, true, false],
		[true, true, true],
	] as const)(
		"supersedes only older degraded sweep coverage (cleanup retry: %s, newer verdict: %s, corrupt: %s)",
		async (cleanupRetry, newer, corrupt) => {
			const fixture = parkedFixture();
			await fixture.owner.initialize(fixture.directory);
			const progress = {
				checkpointKey: "database.quick-check",
				phase: "degraded",
				checkedObjects: 1,
				skippedObjects: 0,
				failedObjects: 0,
				remainingObjects: 0,
				lastObject: null,
				databasePagesObserved: 0,
				databaseBytesObserved: 0,
				elapsedMs: 1,
				ownerQueueAdmissionMs: 0,
				ownerExecutionMs: 1,
				cancellationReason: null,
				degradationReason: "index coverage unavailable",
				unverifiedIndexes: ["old_index"],
			} as const;
			resetGlobalIntegrityLatch();
			try {
				updateDatabaseIntegrityStatus(progress);
				expect(getDatabaseIntegrityStatus().state).toBe("degraded");
				if (cleanupRetry) {
					await Bun.sleep(2);
					await resolveParkedMigrationVerify(fixture.owner, fixture.key, {
						requestId: "interrupted-sweep",
						actor: "operator",
						reason: "coverage",
						deadlineMs: 60_000,
					});
					if (newer) updateDatabaseIntegrityStatus({ ...progress, unverifiedIndexes: ["new_index"] });
					if (corrupt) publishDatabaseIntegrityStatus("corrupt", ["new corruption"]);
				}
				registerParkedMigrationReverify({
					owner: fixture.owner,
					pendingBackupPath: () => pendingMigrationBackupPath(fixture.dbPath),
					databaseSizeBytes: async () => statSync(fixture.dbPath).size,
					pruneBackup: (backup) => {
						const released = releaseMigrationBackups(fixture.dbPath, backup);
						if (newer && !cleanupRetry)
							updateDatabaseIntegrityStatus({ ...progress, unverifiedIndexes: ["new_index"] });
						return released;
					},
					publishStatus: (state, messages) => publishDatabaseIntegrityStatus(state, messages),
					resetGlobalLatch: resetGlobalIntegrityLatch,
				});
				expect((await reverifyParkedMigration({ actor: "operator", reason: "coverage" })).status).toBe("pass");
				expect(getDatabaseIntegrityStatus()).toMatchObject(
					corrupt
						? { state: "corrupt", integrity: "new corruption" }
						: newer
							? { state: "degraded", incrementalProgress: { unverifiedIndexes: ["new_index"] } }
							: { state: "healthy", incrementalProgress: null },
				);
			} finally {
				resetGlobalIntegrityLatch();
				updateDatabaseIntegrityStatus({
					...progress,
					phase: "complete",
					degradationReason: null,
					unverifiedIndexes: [],
				});
			}
		},
		60_000,
	);

	test("returns a clean pass when the owner committed but the caller lost the reply", async () => {
		const fixture = parkedFixture();
		const lostReply = "caller lost the committed owner reply";
		const logged: unknown[] = [];
		const owner = new Proxy(fixture.owner, {
			get(target, property) {
				if (property === "submit")
					return (request: Parameters<DbOwnerClient["submit"]>[0], options: Parameters<DbOwnerClient["submit"]>[1]) => {
						const handle = target.submit(request, options);
						if (request.kind !== "integrity" || request.command.op !== "integrity.checkpointResolveParked")
							return handle;
						return {
							...handle,
							result: handle.result.then(() => {
								throw new Error(lostReply);
							}),
						};
					};
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		await registerFixture(fixture, owner, (_message, details) => logged.push(details?.error));
		const result = await reverifyParkedMigration({ actor: "operator", reason: "lost reply" });
		expect(result).toMatchObject({
			status: "pass",
			checkpointStatus: "complete",
			messages: [],
			migrationBackupPending: false,
		});
		expect(logged).toContain(lostReply);
		expect(auditRows(fixture)).toHaveLength(1);
	}, 60_000);

	test("refuses every checkpoint state that is not parked", async () => {
		await expect(reverifyParkedMigration({ actor: "operator", reason: "r" })).rejects.toMatchObject({
			reason: "unavailable",
		});
		const missing = parkedFixture({ backup: false });
		await registerFixture(missing);
		await expect(reverifyParkedMigration({ actor: "operator", reason: "r" })).rejects.toMatchObject({
			reason: "no_backup",
		});
		for (const [status, reason] of [
			[null, "not_parked"],
			["running", "not_parked"],
			[MIGRATION_VERIFY_FAILED_STATUS, "failed_terminal"],
		] as const) {
			const failed = status === MIGRATION_VERIFY_FAILED_STATUS;
			const fixture = parkedFixture({ status: failed ? null : status });
			await registerFixture(fixture);
			if (status === MIGRATION_VERIFY_FAILED_STATUS)
				await markMigrationVerifyTerminal(fixture.owner, status, fixture.key);
			await expect(reverifyParkedMigration({ actor: "operator", reason: "r" })).rejects.toBeInstanceOf(
				ParkedMigrationReverifyRefused,
			);
			await expect(reverifyParkedMigration({ actor: "operator", reason: "r" })).rejects.toMatchObject({ reason });
			expect(existsSync(fixture.backupPath)).toBe(true);
			expect(fixture.settled).toEqual([]);
		}
	}, 60_000);

	test("runs once when invoked concurrently and the owner refuses a second resolution", async () => {
		const fixture = parkedFixture();
		await registerFixture(fixture);
		const results = await Promise.allSettled([
			reverifyParkedMigration({ actor: "operator", reason: "first" }),
			reverifyParkedMigration({ actor: "operator", reason: "second" }),
		]);
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		const rejected = results.find((result) => result.status === "rejected");
		expect(rejected?.status === "rejected" ? rejected.reason : null).toMatchObject({ reason: "in_progress" });
		expect(auditRows(fixture)).toHaveLength(1);
		await expect(
			resolveParkedMigrationVerify(fixture.owner, fixture.key, {
				requestId: "replay-after-resolution",
				actor: "operator",
				reason: "replay",
				deadlineMs: 60_000,
			}),
		).rejects.toThrow("not parked");
		expect(auditRows(fixture)).toHaveLength(1);
	}, 60_000);

	test("finishes the side effects of a resolution whose owner commit outlived the caller", async () => {
		const fixture = parkedFixture();
		await registerFixture(fixture);
		await resolveParkedMigrationVerify(fixture.owner, fixture.key, {
			requestId: "interrupted",
			actor: "operator",
			reason: "interrupted",
			deadlineMs: 60_000,
		});
		expect(existsSync(fixture.backupPath)).toBe(true);
		expect(readMigrationVerifySidecarStatus(fixture.backupPath)).toBe(MIGRATION_VERIFY_PARKED_STATUS);
		const result = await reverifyParkedMigration({ actor: "operator", reason: "finish" });
		expect(result).toMatchObject({ status: "pass", checkpointStatus: "complete", migrationBackupPending: false });
		expect(existsSync(fixture.backupPath)).toBe(false);
		expect(existsSync(`${fixture.backupPath}.verdict.json`)).toBe(false);
		expect(auditRows(fixture)).toHaveLength(1);
		expect(fixture.settled).toEqual([]);
	}, 60_000);

	test("restarts the sweep when the owner commits a resolution but its reply is lost", async () => {
		const fixture = parkedFixture();
		await registerFixture(fixture);
		let resweeps = 0;
		registerParkedMigrationReverify({
			owner: new Proxy(fixture.owner, {
				get(target, property) {
					if (property === "submit")
						return (
							request: Parameters<DbOwnerClient["submit"]>[0],
							options: Parameters<DbOwnerClient["submit"]>[1],
						) => {
							const handle = target.submit(request, options);
							if (request.kind !== "integrity" || request.command.op !== "integrity.checkpointResolveParked")
								return handle;
							return {
								...handle,
								result: handle.result.then(() => {
									throw new Error("owner reply lost");
								}),
							};
						};
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			}),
			pendingBackupPath: () => pendingMigrationBackupPath(fixture.dbPath),
			databaseSizeBytes: async () => statSync(fixture.dbPath).size,
			pruneBackup: (backup) => releaseMigrationBackups(fixture.dbPath, backup),
			resweep: () => {
				resweeps++;
			},
		});
		const result = await reverifyParkedMigration({ actor: "operator", reason: "lost reply" });
		expect(result).toMatchObject({ status: "pass", checkpointStatus: "complete" });
		expect(resweeps).toBe(1);
	}, 60_000);

	test("schedules no sweep when the owner refuses a resolution at admission", async () => {
		const fixture = parkedFixture();
		await registerFixture(fixture);
		let resweeps = 0;
		registerParkedMigrationReverify({
			owner: new Proxy(fixture.owner, {
				get(target, property) {
					if (property === "submit")
						return (
							request: Parameters<DbOwnerClient["submit"]>[0],
							options: Parameters<DbOwnerClient["submit"]>[1],
						) => {
							if (request.kind === "integrity" && request.command.op === "integrity.checkpointResolveParked")
								throw new DbOwnerAdmissionError("DB_OWNER_QUEUE_FULL", "full");
							return target.submit(request, options);
						};
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			}),
			pendingBackupPath: () => pendingMigrationBackupPath(fixture.dbPath),
			databaseSizeBytes: async () => statSync(fixture.dbPath).size,
			pruneBackup: () => [],
			resweep: () => {
				resweeps++;
			},
		});
		const result = await reverifyParkedMigration({ actor: "operator", reason: "refused" });
		expect(result).toMatchObject({ status: "incomplete", messages: ["full"] });
		expect(resweeps).toBe(0);
	}, 60_000);

	test("records a real integrity failure as terminal failed and keeps the backup", async () => {
		const fixture = parkedFixture({ corruptIndex: true });
		await registerFixture(fixture);
		const result = await reverifyParkedMigration({ actor: "operator", reason: "manual re-verify" });
		expect(result.status).toBe("failed");
		expect(result.checkpointStatus).toBe(MIGRATION_VERIFY_FAILED_STATUS);
		expect((await readMigrationVerifyCheckpoint(fixture.owner, fixture.key)).status).toBe(
			MIGRATION_VERIFY_FAILED_STATUS,
		);
		expect(readMigrationVerifySidecarStatus(fixture.backupPath)).toBe(MIGRATION_VERIFY_FAILED_STATUS);
		expect(existsSync(fixture.backupPath)).toBe(true);
		expect(fixture.writeBlocks).toEqual([1]);
		expect(fixture.published.at(-1)?.state).toBe("corrupt");
		expect(auditRows(fixture)).toHaveLength(1);
		await expect(reverifyParkedMigration({ actor: "operator", reason: "r" })).rejects.toMatchObject({
			reason: "failed_terminal",
		});
	}, 60_000);

	test("cancels only the caller and reports the durable parked state when the owner job ends without committing", async () => {
		const fixture = parkedFixture();
		let cancelled = 0;
		const blocking = new Proxy(fixture.owner, {
			get(target, property, receiver) {
				if (property !== "submit") return Reflect.get(target, property, receiver);
				return (request: Parameters<DbOwnerClient["submit"]>[0], options: Parameters<DbOwnerClient["submit"]>[1]) => {
					if (options.operation !== "integrity.checkpointResolveParked") return target.submit(request, options);
					let reject: (error: Error) => void = () => {};
					const result = new Promise<never>((_resolve, fail) => {
						reject = fail;
					});
					return {
						job: { enqueuedAt: Date.now() },
						result,
						metrics: Promise.resolve(undefined),
						cancel: () => {
							cancelled += 1;
							reject(new DbOwnerDeadlineError("integrity-job"));
						},
					};
				};
			},
		});
		await registerFixture(fixture, blocking);
		const pending = reverifyParkedMigration({ actor: "operator", reason: "manual re-verify" });
		await Bun.sleep(50);
		cancelParkedMigrationReverify();
		const result = await pending;
		expect(cancelled).toBe(1);
		expect(result).toMatchObject({ status: "incomplete", checkpointStatus: MIGRATION_VERIFY_PARKED_STATUS });
		expect((await readMigrationVerifyCheckpoint(fixture.owner, fixture.key)).status).toBe(
			MIGRATION_VERIFY_PARKED_STATUS,
		);
		expect(existsSync(fixture.backupPath)).toBe(true);
		expect(readMigrationVerifySidecarStatus(fixture.backupPath)).toBe(MIGRATION_VERIFY_PARKED_STATUS);
		expect(auditRows(fixture)).toHaveLength(0);
		expect(fixture.settled).toEqual(["start", "settle"]);
	}, 60_000);

	test.skipIf(process.platform === "win32")(
		"an owner whose parent exits mid-check rolls back the resolution and exits",
		async () => {
			const fixture = parkedFixture();
			const now = new Date().toISOString();
			const database = openConnection(fixture.dbPath, {
				repair: true,
				networkFilesystem: false,
				lock: "external",
				now,
			});
			database.exec(
				"CREATE TABLE heavy_parent(a TEXT,b TEXT,c TEXT); CREATE INDEX heavy_parent_a ON heavy_parent(a); CREATE INDEX heavy_parent_b ON heavy_parent(b,a); CREATE INDEX heavy_parent_c ON heavy_parent(c,b); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1500000) INSERT INTO heavy_parent SELECT 'a'||i,'b'||(i%97),'c'||(i%13) FROM n",
			);
			database.close();
			const alive = (pid: number): boolean => {
				try {
					process.kill(pid, 0);
					return true;
				} catch {
					return false;
				}
			};
			const entered = join(fixture.directory, "resolution-entered");
			const parent = spawnChild(
				process.execPath,
				[
					join(import.meta.dir, "../../../test-support/parked-resolution-parent.ts"),
					fixture.dbPath,
					fixture.directory,
					fixture.key,
				],
				{
					detached: true,
					env: { ...process.env, SIGNET_TEST_RESOLUTION_ENTERED: entered },
					stdio: ["ignore", "pipe", "inherit"],
				},
			);
			const parentExited = new Promise<void>((resolve) => parent.once("exit", () => resolve()));
			const group = parent.pid;
			let ownerPid = 0;
			try {
				const line = await new Promise<string>((resolve, reject) => {
					let buffered = "";
					parent.stdout?.on("data", (chunk: Buffer) => {
						buffered += chunk.toString("utf8");
						const end = buffered.indexOf("\n");
						if (end !== -1) resolve(buffered.slice(0, end));
					});
					parent.once("exit", (code) =>
						reject(new Error(`parked resolution parent exited before its job was active (code ${code})`)),
					);
				});
				const event: unknown = JSON.parse(line);
				if (typeof event !== "object" || event === null || !("ownerPid" in event) || typeof event.ownerPid !== "number")
					throw new Error("Expected the parked resolution owner PID");
				ownerPid = event.ownerPid;
				expect(ownerPid).toBeGreaterThan(0);
				expect(alive(ownerPid)).toBe(true);
				expect(existsSync(entered)).toBe(true);
				expect(existsSync(`${entered}.error`)).toBe(false);
				const killedAt = Date.now();
				parent.kill("SIGKILL");
				await parentExited;
				while (alive(ownerPid) && Date.now() - killedAt < 60_000) await Bun.sleep(25);
				expect(alive(ownerPid)).toBe(false);
				expect(Date.now() - killedAt).toBeLessThan(5_000);
				expect(readFileSync(`${entered}.error`, "utf8")).toBe("OWNER_ORPHANED");
				const after = openConnection(fixture.dbPath, {
					repair: true,
					networkFilesystem: false,
					lock: "external",
					readonly: true,
					now,
				});
				try {
					expect(
						after
							.query("SELECT status FROM db_integrity_checkpoints WHERE checkpoint_key=?")
							.get<{ status: string }>(fixture.key),
					).toEqual({ status: MIGRATION_VERIFY_PARKED_STATUS });
				} finally {
					after.close();
				}
				expect(auditRows(fixture)).toHaveLength(0);
				expect(existsSync(fixture.backupPath)).toBe(true);
			} finally {
				for (const target of [group === undefined ? 0 : -group, ownerPid]) {
					if (target === 0) continue;
					try {
						process.kill(target, "SIGKILL");
					} catch {}
				}
				await Promise.race([parentExited, Bun.sleep(10_000)]);
				const reapedBy = Date.now() + 10_000;
				while (ownerPid > 0 && alive(ownerPid) && Date.now() < reapedBy) await Bun.sleep(25);
			}
		},
		120_000,
	);
});
