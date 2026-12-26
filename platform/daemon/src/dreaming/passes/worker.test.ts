import { closeDbOwner } from "../../db/owner/runtime";
import { initTestDbAccessor as initDbAccessor } from "../../../test-support/joined-accessor";
import { openConnection, type Connection as Database } from "@signet/core-binding";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DreamingConfig } from "@signet/core";
import { configureLlmConcurrency, getLlmConcurrencyLimit } from "../../inference/router/provider";
import { closeDbAccessor, getDbAccessor, type DbAccessor, type WriteDb } from "../../db/owner/accessor";
import {
	createDbOwnerClient,
	DbOwnerDeadlineError,
	DbOwnerDiedError,
	type DbOwnerClient,
	type DbOwnerJobHandle,
	type DbOwnerSubmitOptions,
} from "../../db/owner/client";
import {
	closeRegisteredDbOwnerMaintenance,
	createDbOwnerMaintenance,
	registerDbOwnerMaintenance,
	ownerRunStatement,
	ownerTransaction,
	type DbOwnerMaintenance,
} from "../../db/maintenance/maintenance";
import type { DbOwnerRequest } from "../../db/owner/protocol";
import { recallThroughDbOwner } from "../../db/owner/recall";
import { reportEventLoopLag, resetPressureState } from "../../telemetry/pressure/system-pressure";
import { evidenceLeasedByOtherPasses, leaseDreamingEvidence } from "../evidence/leases";
import { DEFAULT_DREAMING_POLICIES } from "./policies";
import {
	type DreamingAgentExecutor,
	enqueueDreamingHygieneAttention,
	getDreamingEpisodicTokenBacklog,
	getDreamingWorkloadDiagnostics,
	readDreamingScheduleSnapshot,
} from "./dreaming";
import {
	AlreadyRunningError,
	type DreamingWorkerOptions,
	createAgentScopeSnapshot,
	getDreamingWorkerAgentIds,
	getDreamingWorkerPartitions,
	partitionDreamingScopes,
	shouldDeferDreamingSweep,
	startDreamingWorker,
	_testDreamingTriggerLogData,
} from "./worker";

function defaultCfg(overrides?: Partial<DreamingConfig>): DreamingConfig {
	return {
		enabled: true,
		tokenThreshold: 100_000,
		maxInterval: 6 * 60 * 60 * 1_000,
		maxInputTokens: 32_000,
		maxOutputTokens: 16_000,
		timeout: 300_000,
		backfillOnFirstRun: false,
		policies: DEFAULT_DREAMING_POLICIES,
		...overrides,
	};
}

function wrapDb(db: Database): DbAccessor {
	const transaction = <T>(fn: (connection: WriteDb) => T): T => db.transaction(() => fn(db))();
	const accessor = {
		withReadDb: <T>(fn: (connection: Database) => T): T => fn(db),
		withReadDbAsync: async <T>(fn: (connection: Database) => T | Promise<T>): Promise<T> => await fn(db),
		withWriteTx: transaction,
		withWriteTxAsync: async <T>(fn: (connection: WriteDb) => T): Promise<T> => transaction(fn),
		withWriteDbAsync: async <T>(fn: (connection: WriteDb) => T): Promise<T> => fn(db),
		close: () => {},
	};
	return accessor;
}

function countingAccessor(inner: DbAccessor, count: () => void): DbAccessor {
	return new Proxy(inner, {
		get(target, property, receiver) {
			const value: unknown = Reflect.get(target, property, receiver);
			if (typeof value !== "function" || property === "close") return value;
			return (...args: unknown[]) => {
				count();
				return Reflect.apply(value, target, args);
			};
		},
	});
}

function slowAccessor(inner: DbAccessor, delayMs: number, calls = Number.POSITIVE_INFINITY): DbAccessor {
	let remaining = calls;
	return new Proxy(inner, {
		get(target, property, receiver) {
			const value: unknown = Reflect.get(target, property, receiver);
			if (typeof value !== "function" || typeof property !== "string" || !property.endsWith("Async")) return value;
			return async (...args: unknown[]) => {
				if (remaining > 0) {
					remaining -= 1;
					await new Promise((resolve) => setTimeout(resolve, delayMs));
				}
				return await Reflect.apply(value, target, args);
			};
		},
	});
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Condition not met within ${timeoutMs}ms`);
}

interface ScopeDelayOwner {
	readonly client: DbOwnerClient;
	arm(durationMs: number): void;
	limitPassCreate(deadlineMs: number): void;
	passCreateJobId(): string | null;
	delayPassCreateReconcile(deadlineMs: number, blockerDurationMs: number): void;
	passCreateResult(): "pending" | "resolved" | "rejected" | null;
	passCreateResults(): readonly ("pending" | "resolved" | "rejected")[];
	passCreateIds(): readonly string[];
	passCreateReconcileJobId(): string | null;
	blocker(): DbOwnerJobHandle<{ readonly sleptMs: number }> | null;
}

function createScopeDelayOwner(owner: DbOwnerClient): ScopeDelayOwner {
	let armed = false;
	let durationMs = 0;
	let passCreateDeadlineMs: number | null = null;
	let reconcileDelay: { readonly deadlineMs: number; readonly blockerDurationMs: number } | null = null;
	let reconcileBlockerQueued = false;
	let currentPassCreateJobId: string | null = null;
	let currentPassCreateResult: "pending" | "resolved" | "rejected" | null = null;
	let passCreateResults: Array<"pending" | "resolved" | "rejected"> = [];
	let passCreateIds: string[] = [];
	let currentReconcileJobId: string | null = null;
	let blocker: DbOwnerJobHandle<{ readonly sleptMs: number }> | null = null;
	const client: DbOwnerClient = {
		start: () => owner.start(),
		initialize: (agentsDir?: string) => owner.initialize(agentsDir),
		submit: <Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions): DbOwnerJobHandle<Result> => {
			if (armed && options.operation === "pipeline/dreaming-worker.agent-scopes") {
				armed = false;
				blocker = owner.submit<{ readonly sleptMs: number }>(
					{ kind: "sleep", durationMs },
					{
						operation: "maintenance.test.dreaming-scope-blocker",
						lane: "maintenance",
						workloadClass: "maintenance",
						deadlineMs: durationMs + 15_000,
					},
				);
			}
			const submitOptions =
				options.operation === "dreaming.pass.create" && passCreateDeadlineMs !== null
					? { ...options, deadlineMs: passCreateDeadlineMs }
					: options.operation === "dreaming.pass.create.reconcile" && reconcileDelay !== null
						? { ...options, deadlineMs: reconcileDelay.deadlineMs }
						: options;
			const handle = owner.submit<Result>(request, submitOptions);
			if (options.operation === "dreaming.pass.create") {
				currentPassCreateJobId = handle.job.id;
				currentPassCreateResult = "pending";
				const resultIndex = passCreateResults.push("pending") - 1;
				if (request.kind === "transaction") {
					const insert = request.transaction.statements.find((statement) =>
						statement.sql.includes("INSERT INTO dreaming_passes"),
					);
					const passId = insert?.params?.[0];
					if (typeof passId === "string") passCreateIds.push(passId);
				}
				void handle.result.then(
					() => {
						currentPassCreateResult = "resolved";
						passCreateResults[resultIndex] = "resolved";
					},
					() => {
						currentPassCreateResult = "rejected";
						passCreateResults[resultIndex] = "rejected";
					},
				);
				if (reconcileDelay !== null && !reconcileBlockerQueued) {
					const delay = reconcileDelay;
					reconcileBlockerQueued = true;
					blocker = owner.submit<{ readonly sleptMs: number }>(
						{ kind: "sleep", durationMs: delay.blockerDurationMs },
						{
							operation: "maintenance.test.dreaming-pass-reconcile-blocker",
							lane: "maintenance",
							workloadClass: "maintenance",
							deadlineMs: delay.blockerDurationMs + 5_000,
						},
					);
				}
			}
			if (options.operation === "dreaming.pass.create.reconcile") {
				currentReconcileJobId = handle.job.id;
				reconcileDelay = null;
			}
			return handle;
		},
		setWriteBlocked: (blocked: boolean) => owner.setWriteBlocked(blocked),
		awaitResult: <Result>(handle: DbOwnerJobHandle<Result>, timeoutMs?: number) => owner.awaitResult(handle, timeoutMs),
		cancel: (jobId: string) => owner.cancel(jobId),
		health: () => owner.health(),
		close: () => owner.close(),
	};
	return {
		client,
		arm(nextDurationMs: number) {
			durationMs = nextDurationMs;
			blocker = null;
			armed = true;
		},
		limitPassCreate(deadlineMs) {
			passCreateDeadlineMs = deadlineMs;
			currentPassCreateJobId = null;
		},
		delayPassCreateReconcile(deadlineMs, blockerDurationMs) {
			reconcileDelay = { deadlineMs, blockerDurationMs };
			reconcileBlockerQueued = false;
			currentPassCreateResult = null;
			passCreateResults = [];
			passCreateIds = [];
			currentReconcileJobId = null;
			blocker = null;
		},
		passCreateResult: () => currentPassCreateResult,
		passCreateResults: () => [...passCreateResults],
		passCreateIds: () => [...passCreateIds],
		passCreateReconcileJobId: () => currentReconcileJobId,
		passCreateJobId: () => currentPassCreateJobId,
		blocker: () => blocker,
	};
}

type TriggerOutcome =
	| { readonly kind: "resolved"; readonly passId: string }
	| { readonly kind: "rejected"; readonly error: unknown };

function observeTrigger(trigger: Promise<string>): Promise<TriggerOutcome> {
	return trigger.then(
		(passId) => ({ kind: "resolved", passId }),
		(error: unknown) => ({ kind: "rejected", error }),
	);
}

function processHasPathDescriptor(processId: number, path: string): boolean {
	if (process.platform !== "linux") return false;
	const descriptorDirectory = `/proc/${processId}/fd`;
	if (!existsSync(descriptorDirectory)) return false;
	return readdirSync(descriptorDirectory).some((descriptor) => {
		try {
			return readlinkSync(join(descriptorDirectory, descriptor)) === path;
		} catch {
			return false;
		}
	});
}

interface RealOwnerTriggerFixture {
	readonly agentsDir: string;
	readonly dbPath: string;
	readonly accessor: DbAccessor;
	readonly owner: DbOwnerClient;
	readonly scopeDelay: ScopeDelayOwner;
	readonly maintenance: DbOwnerMaintenance;
	readonly worker: ReturnType<typeof startDreamingWorker>;
	readonly ownerCommitMarker: string;
	readonly ownerCommitResultGate: string;

	readonly previousSignetPath: string | undefined;
	readonly previousCommitMarker: string | undefined;
	readonly previousCommitPause: string | undefined;
	readonly previousCommitResultPause: string | undefined;
	readonly previousCommitResultGate: string | undefined;
}

async function createRealOwnerTriggerFixture(
	options: {
		readonly commitPauseMs?: number;
		readonly commitResultPauseMs?: number;
		readonly seed?: (db: WriteDb) => void;
		readonly executorFactory?: DreamingWorkerOptions["executorFactory"];
	} = {},
): Promise<RealOwnerTriggerFixture> {
	const agentsDir = mkdtempSync(join(tmpdir(), "dreaming-owner-trigger-"));
	const dbPath = join(agentsDir, "memory", "memories.db");
	const ownerCommitMarker = join(agentsDir, "owner-commit-started");
	const ownerCommitResultGate = join(agentsDir, "owner-commit-result-gate");

	const previousSignetPath = process.env.SIGNET_PATH;
	const previousCommitMarker = process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED;
	const previousCommitPause = process.env.SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS;
	const previousCommitResultPause = process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS;
	const previousCommitResultGate = process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_GATE;

	let owner: DbOwnerClient | null = null;
	let worker: ReturnType<typeof startDreamingWorker> | null = null;
	let registered = false;
	try {
		await closeDbAccessor();
		process.env.SIGNET_PATH = agentsDir;
		mkdirSync(join(agentsDir, "memory"), { recursive: true });
		await initDbAccessor(dbPath, { agentsDir });
		const accessor = getDbAccessor();
		const now = new Date().toISOString();
		await accessor.withWriteTxAsync((db) => {
			db.prepare(
				`INSERT INTO memories (id, content, type, agent_id, created_at, updated_at, updated_by)
				 VALUES ('owner-recall-fixture', 'isolated recall control row', 'fact', 'default', ?, ?, 'fixture')`,
			).run(now, now);
			options.seed?.(db);
		});
		accessor.close();
		await closeDbOwner();

		process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED = ownerCommitMarker;
		if (options.commitPauseMs !== undefined) {
			process.env.SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS = String(options.commitPauseMs);
		} else Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS");
		if (options.commitResultPauseMs !== undefined) {
			process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS = String(options.commitResultPauseMs);
		} else Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS");
		process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_GATE = ownerCommitResultGate;

		owner = createDbOwnerClient({ dbPath, workerPath: resolve(import.meta.dir, "../../db/owner/db-owner-worker.ts") });
		const scopeDelay = createScopeDelayOwner(owner);
		const maintenance = createDbOwnerMaintenance({ dbPath, owner: scopeDelay.client });
		await owner.start();
		await owner.initialize(agentsDir);
		registerDbOwnerMaintenance(maintenance);
		registered = true;
		worker = startDreamingWorker(accessor, defaultCfg(), agentsDir, "default", {
			checkIntervalMs: 60_000,
			ownerMaintenance: maintenance,
			...(options.executorFactory ? { executorFactory: options.executorFactory } : {}),
		});
		return {
			agentsDir,
			dbPath,
			accessor,
			owner,
			scopeDelay,
			maintenance,
			worker,
			ownerCommitMarker,
			ownerCommitResultGate,

			previousSignetPath,
			previousCommitMarker,
			previousCommitPause,
			previousCommitResultPause,
			previousCommitResultGate,
		};
	} catch (error) {
		worker?.stop();
		await owner?.close();
		if (registered) await closeRegisteredDbOwnerMaintenance();
		await closeDbAccessor();
		if (previousSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
		else process.env.SIGNET_PATH = previousSignetPath;
		if (previousCommitMarker === undefined) Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_STARTED");
		else process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED = previousCommitMarker;
		if (previousCommitPause === undefined) Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS");
		else process.env.SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS = previousCommitPause;
		if (previousCommitResultPause === undefined)
			Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS");
		else process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS = previousCommitResultPause;
		if (previousCommitResultGate === undefined)
			Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_RESULT_GATE");
		else process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_GATE = previousCommitResultGate;

		rmSync(agentsDir, { recursive: true, force: true });
		throw error;
	}
}

async function closeRealOwnerTriggerFixture(fixture: RealOwnerTriggerFixture): Promise<void> {
	fixture.worker.stop();
	try {
		await fixture.owner.close();
	} finally {
		try {
			await fixture.worker.activePass?.catch(() => {});
		} finally {
			try {
				await closeRegisteredDbOwnerMaintenance();
			} finally {
				try {
					await closeDbAccessor();
				} finally {
					if (fixture.previousSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
					else process.env.SIGNET_PATH = fixture.previousSignetPath;
					if (fixture.previousCommitMarker === undefined)
						Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_STARTED");
					else process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED = fixture.previousCommitMarker;
					if (fixture.previousCommitPause === undefined)
						Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS");
					else process.env.SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS = fixture.previousCommitPause;
					if (fixture.previousCommitResultPause === undefined)
						Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS");
					else process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS = fixture.previousCommitResultPause;
					if (fixture.previousCommitResultGate === undefined)
						Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_RESULT_GATE");
					else process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_GATE = fixture.previousCommitResultGate;

					rmSync(fixture.agentsDir, { recursive: true, force: true });
				}
			}
		}
	}
}

describe("dreaming worker agent scope", () => {
	let db: Database;
	let accessor: DbAccessor;
	let agentsDir: string;
	const schemaDirectory = mkdtempSync(join(tmpdir(), "dreaming-worker-schema-"));
	const schemaPath = join(schemaDirectory, "template.db");
	let fixtureSequence = 0;
	beforeAll(() => {
		const schema = openConnection(":memory:", { networkFilesystem: false, now: new Date().toISOString() });
		try {
			schema.prepare("VACUUM INTO ?").run(schemaPath);
		} finally {
			schema.close();
		}
	});
	afterAll(() => rmSync(schemaDirectory, { recursive: true, force: true }));
	const freshDatabase = () => {
		const path = join(schemaDirectory, `case-${fixtureSequence++}.db`);
		copyFileSync(schemaPath, path);
		const connection = openConnection(path, { repair: true, networkFilesystem: false, now: new Date().toISOString() });
		connection.exec("PRAGMA journal_mode=MEMORY;PRAGMA synchronous=OFF");
		return connection;
	};

	beforeEach(async () => {
		db = freshDatabase();
		accessor = wrapDb(db);
		agentsDir = mkdtempSync(join(tmpdir(), "dreaming-worker-"));
	});

	afterEach(async () => {
		resetPressureState();
		rmSync(agentsDir, { recursive: true, force: true });
		db.close();
	});

	it("O1 keeps public start order and timing independent of classified backlog and progress", async () => {
		async function starts(secret: boolean): Promise<string[]> {
			if (secret) {
				db.close();
				db = freshDatabase();
				accessor = wrapDb(db);
			}
			db.exec("INSERT OR IGNORE INTO agents(id,name,created_at,updated_at) VALUES ('aaa','aaa','now','now')");
			db.exec("INSERT OR IGNORE INTO classifications(id,name) VALUES ('cls_secret','Secret')");
			db.exec("INSERT OR IGNORE INTO compartments(id,key) VALUES (1,'cls_secret')");
			db.exec("INSERT OR IGNORE INTO compartment_members VALUES (1,'cls_secret')");
			db.exec("DELETE FROM session_transcripts");
			db.exec(`INSERT INTO session_transcripts(session_key,agent_id,content,harness,created_at,updated_at,completed_at)
				VALUES ('public','default','Public evidence backlog','pi','now','now','now')`);
			if (secret)
				db.exec(`INSERT INTO session_transcripts(session_key,agent_id,content,harness,created_at,updated_at,completed_at,compartment_id)
				VALUES ('secret','aaa','Secret evidence backlog','pi','now','now','now',1)`);
			const seen: string[] = [];
			let release = (): void => {};
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const worker = startDreamingWorker(
				accessor,
				defaultCfg({ tokenThreshold: 1, maxConcurrentPasses: 1 }),
				agentsDir,
				"default",
				{
					checkIntervalMs: 10,
					executorFactory: () => ({
						async run(input) {
							const row = db
								.query<{ agent_id: string; compartment_id: number | null }, [string]>(
									"SELECT agent_id,compartment_id FROM dreaming_passes WHERE id=?",
								)
								.get(input.passId);
							if (!row) throw new Error("Missing pass");
							seen.push(`${row.agent_id}:${row.compartment_id ?? "public"}`);
							await held;
							return { text: "Done", inputTokens: 1, outputTokens: 1 };
						},
					}),
				},
			);
			try {
				await waitFor(() => seen.length >= (secret ? 2 : 1), 2000);
				return [...seen];
			} finally {
				worker.stop();
				release();
				await worker.activePass;
			}
		}
		const without = await starts(false);
		const withSecret = await starts(true);
		expect(withSecret.filter((start) => start.endsWith(":public"))).toEqual(without);
		expect(withSecret[0]).toBe("default:public");
		expect(withSecret).toContain("aaa:1");
		async function publicStartAfterProgress(secret: boolean): Promise<number> {
			db.close();
			db = freshDatabase();
			accessor = wrapDb(db);
			db.exec(
				"INSERT INTO agents(id,name,created_at,updated_at) VALUES('aaa','aaa','now','now'); INSERT INTO classifications(id,name) VALUES('cls_secret','Secret'); INSERT INTO compartments(id,key) VALUES(1,'cls_secret'); INSERT INTO compartment_members VALUES(1,'cls_secret')",
			);
			db.exec(
				"INSERT INTO session_transcripts(session_key,agent_id,content,harness,created_at,updated_at,completed_at) VALUES('timing-public','default','Public timing evidence','pi','now','now','now')",
			);
			if (secret)
				db.exec(
					"INSERT INTO session_transcripts(session_key,agent_id,content,harness,created_at,updated_at,completed_at,compartment_id) VALUES('timing-secret','aaa','Hidden progress project exists.','pi','now','now','now',1)",
				);
			let started: number | undefined;
			let release = (): void => {};
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const began = Date.now();
			const worker = startDreamingWorker(
				accessor,
				defaultCfg({ tokenThreshold: 1, maxConcurrentPasses: 1 }),
				agentsDir,
				"default",
				{
					checkIntervalMs: 2_500,
					executorFactory: () => ({
						async run(input) {
							const row = db
								.query<{ agent_id: string; compartment_id: number | null }, [string]>(
									"SELECT agent_id,compartment_id FROM dreaming_passes WHERE id=?",
								)
								.get(input.passId);
							if (!row) throw new Error("Missing timing pass");
							if (row.compartment_id === null) {
								started = Date.now() - began;
								await held;
								return { summary: "Held public timing pass" };
							}
							for (const [name, args] of [
								[
									"apply_ontology_ops",
									{
										agentId: "aaa",
										operations: [
											{
												operation: "create_entity",
												payload: { name: "Hidden progress project", type: "project" },
												reason: "The evidence names the project.",
												confidence: 1,
												evidence: [
													{ source_ref: "transcript:timing-secret", quote: "Hidden progress project exists." },
												],
											},
										],
									},
								],
							] as const) {
								const tool = input.tools.find((item) => item.name === name);
								if (!tool) throw new Error(`Missing ${name}`);
								const reply = await tool.execute(name, args);
								const first = reply.content[0];
								if (first?.type !== "text") throw new Error("Missing timing tool response");
								expect(JSON.parse(first.text)).toMatchObject({ ok: true });
							}
							return { summary: "Classified progress" };
						},
					}),
				},
			);
			try {
				if (secret) {
					const id = await worker.triggerAsync("incremental", "aaa", undefined, undefined, 1);
					await waitFor(
						() => db.query("SELECT status FROM dreaming_passes WHERE id=?").get(id)?.status === "completed",
						2_000,
					);
					expect(db.query("SELECT mutations_applied FROM dreaming_passes WHERE id=?").get(id)).toEqual({
						mutations_applied: 1,
					});
				}
				await waitFor(() => started !== undefined, 8_000);
				if (started === undefined) throw new Error("Public timing pass never started");
				return started;
			} finally {
				worker.stop();
				release();
				await worker.activePass;
			}
		}
		const publicOnlyTime = await publicStartAfterProgress(false);
		const classifiedProgressTime = await publicStartAfterProgress(true);
		expect(Math.abs(classifiedProgressTime - publicOnlyTime)).toBeLessThan(800);
	}, 20_000);

	it("keeps classified hygiene out of public rotation and its exclusive slot", async () => {
		db.exec(
			"INSERT INTO classifications(id,name) VALUES('cls_secret','Secret'); INSERT INTO compartments(id,key) VALUES(1,'cls_secret'); INSERT INTO compartment_members VALUES(1,'cls_secret')",
		);
		db.exec(
			"INSERT INTO dreaming_state(agent_id,consecutive_failures,last_failure_at) VALUES('default',10,datetime('now'))",
		);
		db.exec(`INSERT INTO session_transcripts(session_key,agent_id,content,harness,created_at,updated_at,completed_at,compartment_id)
			VALUES('public','default','Public backlog','pi','now','now','now',NULL),('secret','default','Secret backlog','pi','now','now','now',1)`);
		db.exec(`INSERT INTO dreaming_attention(id,agent_id,kind,subject_ref,details_json,priority,compartment_id)
			VALUES('public','default','hygiene','public','{}',1,NULL),('secret','default','hygiene','secret','{}',1,1)`);
		const started: Array<{ compartment_id: number | null; mode: string }> = [];
		let release = (): void => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const worker = startDreamingWorker(
			accessor,
			defaultCfg({ tokenThreshold: 1, maxConcurrentPasses: 1 }),
			agentsDir,
			"default",
			{
				checkIntervalMs: 10,
				executorFactory: () => ({
					async run(input) {
						const row = db
							.query<{ compartment_id: number | null; mode: string }, [string]>(
								"SELECT compartment_id,mode FROM dreaming_passes WHERE id=?",
							)
							.get(input.passId);
						if (!row) throw new Error("Missing pass");
						started.push(row);
						await held;
						return { text: "Done", inputTokens: 1, outputTokens: 1 };
					},
				}),
			},
		);
		try {
			await waitFor(() => started.length === 1, 2000);
			expect(started[0]).toEqual({ compartment_id: 1, mode: "incremental-hygiene" });
			db.exec("UPDATE dreaming_state SET consecutive_failures=0 WHERE agent_id='default' AND compartment_id IS NULL");
			await waitFor(() => started.length === 2, 2000);
			expect(started[1]).toEqual({ compartment_id: null, mode: "incremental-hygiene" });
		} finally {
			worker.stop();
			release();
			await worker.activePass;
		}
	});

	it("resolves manual modes to personal scopes before creating pass or failure state", async () => {
		db.exec("UPDATE organization SET claimed_at='now',agent_model='personal' WHERE id=1");
		db.exec("UPDATE agents SET kind='organization' WHERE id='default'");
		db.exec("INSERT INTO agents(id,name,kind,created_at,updated_at) VALUES ('alice','Alice','personal','now','now')");
		const seen: string[] = [];
		const worker = startDreamingWorker(accessor, defaultCfg(), agentsDir, "default", {
			checkIntervalMs: 60_000,
			executorFactory: (agent) => ({
				async run() {
					seen.push(agent);
					return { text: "Done", inputTokens: 1, outputTokens: 1 };
				},
			}),
		});
		try {
			for (const mode of ["incremental", "compact", "incremental-content", "incremental-hygiene"] as const) {
				await worker.triggerAsync(mode);
				await worker.activePass;
				await expect(worker.triggerAsync(mode, "default")).rejects.toThrow("org_policy");
				await worker.trigger(mode);
				await worker.activePass;
				await expect(worker.trigger(mode, "default")).rejects.toThrow("org_policy");
			}
			expect(seen.length).toBeGreaterThan(0);
			expect(seen.every((agent) => agent === "alice")).toBe(true);
			expect(db.query("SELECT agent_id,mode FROM dreaming_passes ORDER BY rowid").all()).toEqual(
				["incremental", "compact", "incremental-content", "incremental-hygiene"]
					.flatMap((mode) => [mode, mode])
					.map((mode) => ({ agent_id: "alice", mode })),
			);
			expect(db.query("SELECT id FROM dreaming_passes WHERE agent_id='default'").all()).toEqual([]);
			expect(
				db.query("SELECT agent_id FROM dreaming_state WHERE agent_id='default' AND consecutive_failures>0").all(),
			).toEqual([]);
		} finally {
			worker.stop();
			await worker.activePass;
		}
	});

	it("excludes a claimed organization aggregator in personal mode and admits it in single mode", async () => {
		db.exec("UPDATE organization SET claimed_at='now', agent_model='personal' WHERE id=1");
		db.exec("UPDATE agents SET kind='organization' WHERE id='default'");
		expect(await getDreamingWorkerAgentIds(accessor, "default")).toEqual([]);
		db.exec("UPDATE organization SET agent_model='single' WHERE id=1");
		expect(await getDreamingWorkerAgentIds(accessor, "default")).toEqual(["default"]);
	});

	it("admits the same single-model agent concurrently in distinct compartments", async () => {
		db.exec("UPDATE organization SET claimed_at='now', agent_model='single' WHERE id=1");
		db.exec("UPDATE agents SET kind='organization' WHERE id='default'");
		db.exec("INSERT INTO classifications (id,name) VALUES ('cls_secret','Secret')");
		db.exec("INSERT INTO compartments (id,key) VALUES (1,'cls_secret')");
		db.exec("INSERT INTO compartment_members (compartment_id,classification_id) VALUES (1,'cls_secret')");
		db.exec(`INSERT INTO session_transcripts (session_key,agent_id,content,harness,created_at,updated_at,completed_at,compartment_id)
		VALUES ('public','default','Public evidence','pi','now','now','now',NULL),('secret','default','Secret evidence','pi','now','now','now',1)`);
		db.exec(
			"INSERT INTO users (id,username,display_name,role) VALUES ('usr_public','public','Public User','member'),('usr_secret','secret','Secret User','member')",
		);
		db.exec(
			"UPDATE session_transcripts SET speaker_user_id=CASE session_key WHEN 'public' THEN 'usr_public' ELSE 'usr_secret' END",
		);
		expect(await getDreamingWorkerPartitions(accessor, "default")).toEqual([
			{ agentId: "default", compartmentId: null },
			{ agentId: "default", compartmentId: 1 },
		]);
		const seen: Array<{ compartmentId: unknown; evidence: string }> = [];
		let release = (): void => {};
		const barrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		const worker = startDreamingWorker(accessor, defaultCfg({ maxConcurrentPasses: 2 }), agentsDir, "default", {
			checkIntervalMs: 60_000,
			executorFactory: () => ({
				async run(input) {
					const row = db.query("SELECT compartment_id FROM dreaming_passes WHERE id=?").get(input.passId);
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					if (!search) throw new Error("Missing search_evidence");
					const result = await search.execute("queue", { agentId: "default" });
					seen.push({
						compartmentId: row && typeof row === "object" ? Reflect.get(row, "compartment_id") : undefined,
						evidence: JSON.stringify(result),
					});
					await barrier;
					return { summary: "Partition inspected" };
				},
			}),
		});
		try {
			await worker.triggerAsync("incremental");
			await waitFor(() => seen.length === 2, 2_000);
			expect(worker.activePasses.map((pass) => pass.compartmentId).sort()).toEqual([null, 1].sort());
			expect(seen.find((entry) => entry.compartmentId === null)?.evidence).toContain("Public evidence");
			expect(seen.find((entry) => entry.compartmentId === null)?.evidence).not.toContain("Secret evidence");
			expect(seen.find((entry) => entry.compartmentId === 1)?.evidence).toContain("Secret evidence");
			expect(seen.find((entry) => entry.compartmentId === 1)?.evidence).not.toContain("Public evidence");
		} finally {
			release();
			worker.stop();
			await worker.activePass;
		}
	});

	it("compacts history under the completed pass's compartment", async () => {
		db.exec("INSERT INTO classifications (id,name) VALUES ('cls_secret','Secret')");
		db.exec("INSERT INTO compartments (id,key) VALUES (1,'cls_secret')");
		db.exec("INSERT INTO compartment_members (compartment_id,classification_id) VALUES (1,'cls_secret')");
		db.exec(`INSERT INTO session_transcripts (session_key,agent_id,content,harness,created_at,updated_at,completed_at,compartment_id)
		VALUES ('secret','default','Secret evidence for history','pi','now','now','now',1)`);
		const worker = startDreamingWorker(accessor, defaultCfg(), agentsDir, "default", {
			checkIntervalMs: 60_000,
			executorFactory: () => ({
				async run(input) {
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					if (!search) throw new Error("Missing search_evidence");
					await search.execute("queue", { agentId: "default", limit: 1 });
					return { summary: "Classified history pass" };
				},
			}),
			historyCompleterFactory: () => ({
				async complete() {
					return { text: "Classified evidence reviewed" };
				},
			}),
		});
		try {
			await worker.triggerAsync("incremental", "default", undefined, undefined, 1);
			await worker.activePass;
			expect(db.query("SELECT status,error FROM dreaming_passes").all()).toEqual([
				{ status: "completed", error: null },
			]);
			expect(db.query("SELECT compartment_id,text FROM dreaming_history_nodes").all()).toEqual([
				{ compartment_id: 1, text: "Classified evidence reviewed" },
			]);
		} finally {
			worker.stop();
			await worker.activePass;
		}
	});

	it("runs a claimed personal organization's evidence under its personal agent", async () => {
		db.exec("UPDATE organization SET claimed_at='now', agent_model='personal' WHERE id=1");
		db.exec("UPDATE agents SET kind='organization' WHERE id='default'");
		db.exec("INSERT INTO agents (id,name,kind,created_at,updated_at) VALUES ('alice','Alice','personal','now','now')");
		db.exec(`INSERT INTO session_transcripts (session_key,agent_id,content,harness,created_at,updated_at,completed_at)
		VALUES ('alice-source','alice','Alice evidence','pi','now','now','now'),('org-source','default','Aggregator evidence','pi','now','now','now')`);
		const owners: string[] = [];
		const worker = startDreamingWorker(accessor, defaultCfg(), agentsDir, "default", {
			checkIntervalMs: 60_000,
			executorFactory: (agentId) => ({
				async run() {
					owners.push(agentId);
					return { summary: "Personal pass" };
				},
			}),
		});
		try {
			await worker.triggerAsync("incremental");
			await worker.activePass;
			expect(owners).toEqual(["alice"]);
			expect(db.query("SELECT agent_id,status FROM dreaming_passes").all()).toEqual([
				{ agent_id: "alice", status: "completed" },
			]);
		} finally {
			worker.stop();
			await worker.activePass;
		}
	});

	it("shares a deep scope up to its cap and transfers attention ownership after settlement", async () => {
		const originalConcurrency = getLlmConcurrencyLimit();
		configureLlmConcurrency(3);
		db.exec(`INSERT INTO session_transcripts (session_key,agent_id,content,harness,created_at,updated_at,completed_at)
		VALUES ('deep','default','Substantial unreviewed evidence for concurrent passes','pi','now','now','now')`);
		db.exec(`INSERT INTO dreaming_attention (id,agent_id,kind,subject_ref,details_json)
		VALUES ('attention','default','hygiene','entity:attention-owner-marker','{}')`);
		const prompts: string[] = [];
		const releases: Array<() => void> = [];
		const worker = startDreamingWorker(
			accessor,
			defaultCfg({ maxConcurrentPasses: 3, maxPassesPerScope: 3, tokenThreshold: 1 }),
			agentsDir,
			"default",
			{
				checkIntervalMs: 60_000,
				executorFactory: () => ({
					async run(input) {
						prompts.push(input.prompt);
						const hold = new Promise<void>((resolve) => {
							releases.push(resolve);
						});
						const search = input.tools.find((tool) => tool.name === "search_evidence");
						if (!search) throw new Error("Missing search_evidence");
						await search.execute("queue", { agentId: "default", limit: 1 });
						await hold;
						return { summary: "Shared pass" };
					},
				}),
			},
		);
		try {
			await worker.triggerAsync("incremental");
			await waitFor(() => prompts.length === 3, 2_000);
			expect(prompts.filter((prompt) => prompt.includes("entity:attention-owner-marker"))).toHaveLength(1);
			await expect(worker.triggerAsync("incremental")).rejects.toBeInstanceOf(AlreadyRunningError);
			const firstRelease = releases[0];
			if (!firstRelease) throw new Error("Missing first pass");
			firstRelease();
			await waitFor(() => worker.activePasses.length === 2, 2_000);
			await worker.triggerAsync("incremental");
			await waitFor(() => prompts.length === 4, 2_000);
			expect(prompts[3]).toContain("entity:attention-owner-marker");
		} finally {
			worker.stop();
			for (const release of releases) release();
			await worker.activePass;
			configureLlmConcurrency(originalConcurrency);
		}
	});

	it("does not back off public work for unrelated changes or classification fences", async () => {
		db.exec("INSERT INTO classifications(id,name) VALUES('cls_secret','Secret')");
		db.exec(
			"INSERT INTO session_transcripts(session_key,agent_id,content,harness,created_at,updated_at,completed_at) VALUES('public','default','Public evidence','pi','now','now','now')",
		);
		const releases: Array<() => void> = [];
		const worker = startDreamingWorker(accessor, defaultCfg(), agentsDir, "default", {
			checkIntervalMs: 60_000,
			executorFactory: () => ({
				async run() {
					await new Promise<void>((resolve) => {
						releases.push(resolve);
					});
					return { text: "Done", inputTokens: 1, outputTokens: 1 };
				},
			}),
		});
		try {
			const unaffected = await worker.triggerAsync("incremental", "default");
			await waitFor(() => releases.length === 1, 2000);
			db.exec(
				"INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) VALUES('agent','bob','bob','cls_secret')",
			);
			releases[0]?.();
			await worker.activePass;
			expect(db.query("SELECT status FROM dreaming_passes WHERE id=?").get(unaffected)).toEqual({
				status: "completed",
			});
			const fenced = await worker.triggerAsync("incremental", "default");
			await waitFor(() => releases.length === 2, 2000);
			db.exec(
				"INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) VALUES('agent','default','default','cls_secret')",
			);
			releases[1]?.();
			await worker.activePass;
			expect(db.query("SELECT status FROM dreaming_passes WHERE id=?").get(fenced)).toEqual({ status: "failed" });
			expect(db.query("SELECT agent_id FROM dreaming_state WHERE consecutive_failures>0").all()).toEqual([]);
		} finally {
			worker.stop();
			for (const release of releases) release();
			await worker.activePass;
		}
	});

	it("records a classified pass failure only in that partition", async () => {
		db.exec("INSERT INTO classifications (id,name) VALUES ('cls_secret','Secret')");
		db.exec("INSERT INTO compartments (id,key) VALUES (1,'cls_secret')");
		db.exec("INSERT INTO compartment_members (compartment_id,classification_id) VALUES (1,'cls_secret')");
		db.exec(`INSERT INTO session_transcripts (session_key,agent_id,content,harness,created_at,updated_at,completed_at,compartment_id)
		VALUES ('secret','default','Classified evidence','pi','now','now','now',1)`);
		const worker = startDreamingWorker(accessor, defaultCfg(), agentsDir, "default", {
			checkIntervalMs: 60_000,
			executorFactory: () => ({
				async run() {
					throw new Error("classified provider failure");
				},
			}),
		});
		try {
			await worker.triggerAsync("incremental", "default", undefined, undefined, 1);
			await worker.activePass;
			await waitFor(() => db.query("SELECT 1 FROM dreaming_state WHERE consecutive_failures>0").get() !== null, 2_000);
			expect(db.query("SELECT compartment_id,consecutive_failures FROM dreaming_state").all()).toEqual([
				{ compartment_id: 1, consecutive_failures: 1 },
			]);
		} finally {
			worker.stop();
			await worker.activePass;
		}
	});

	it("continues classified scheduling while the public partition is halted", async () => {
		db.exec("INSERT INTO classifications (id,name) VALUES ('cls_secret','Secret')");
		db.exec("INSERT INTO compartments (id,key) VALUES (1,'cls_secret')");
		db.exec("INSERT INTO compartment_members (compartment_id,classification_id) VALUES (1,'cls_secret')");
		db.exec(`INSERT INTO session_transcripts (session_key,agent_id,content,harness,created_at,updated_at,completed_at,compartment_id)
		VALUES ('secret','default','Classified evidence','pi','now','now','now',1)`);
		db.exec(`INSERT INTO dreaming_state (agent_id,compartment_id,consecutive_failures,last_failure_at)
		VALUES ('default',NULL,10,datetime('now'))`);
		const labels: unknown[] = [];
		const worker = startDreamingWorker(accessor, defaultCfg({ tokenThreshold: 1 }), agentsDir, "default", {
			checkIntervalMs: 10,
			executorFactory: () => ({
				async run(input) {
					const row = db.query("SELECT compartment_id FROM dreaming_passes WHERE id=?").get(input.passId);
					labels.push(row && typeof row === "object" ? Reflect.get(row, "compartment_id") : undefined);
					return { summary: "Classified work admitted" };
				},
			}),
		});
		try {
			await waitFor(() => labels.length > 0, 2_000);
			expect(labels.every((label) => label === 1)).toBe(true);
		} finally {
			worker.stop();
			await worker.activePass;
		}
	});

	it("discovers registered and data-bearing agents for periodic checks", async () => {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO agents (id, name, read_policy, created_at, updated_at)
			 VALUES (?, ?, 'isolated', ?, ?)`,
		).run("noam", "noam", now, now);
		db.prepare(
			`INSERT INTO memories (id, content, type, agent_id, created_at, updated_at, updated_by)
			 VALUES (?, ?, 'fact', ?, ?, ?, 'test')`,
		).run("mem-agent", "agent-owned memory", "memory-agent", now, now);
		db.prepare(
			`INSERT INTO session_summaries (id, agent_id, content, token_count, depth, kind, earliest_at, latest_at, created_at)
			 VALUES (?, ?, ?, 10, 0, 'session', ?, ?, ?)`,
		).run("summary-agent", "summary-agent", "agent-owned summary", now, now, now);
		db.prepare(
			`INSERT INTO dreaming_state (agent_id, tokens_since_last_pass)
			 VALUES (?, 500)`,
		).run("state-agent");
		db.prepare(
			`INSERT INTO memory_artifacts
			 (agent_id, source_path, source_sha256, source_kind, session_id, session_token, captured_at, content, updated_at, is_deleted)
			 VALUES (?, 'sources/agent.md', 'artifact-agent', 'source_markdown', 'artifact-session', 'artifact-token', ?, 'agent artifact', ?, 0)`,
		).run("artifact-agent", now, now);
		db.prepare(
			`INSERT INTO session_transcripts (session_key, content, harness, agent_id, created_at, updated_at)
			 VALUES ('transcript-agent', 'agent transcript', 'pi', ?, ?, ?)`,
		).run("transcript-agent", now, now);
		db.prepare(
			`INSERT INTO dreaming_evidence_exclusions
			 (agent_id, source_kind, source_id, reason, pass_id)
			 VALUES ('quarantine-agent', 'transcript', 'repaired-later', 'semantic_operation_rejected', 'pass-1')`,
		).run();

		expect(await getDreamingWorkerAgentIds(accessor, "default")).toEqual([
			"artifact-agent",
			"default",
			"memory-agent",
			"noam",
			"quarantine-agent",
			"state-agent",
			"summary-agent",
			"transcript-agent",
		]);
	});

	it("routes agent-scope discovery through the DB owner without a parent read", async () => {
		const originalRead = accessor.withReadDbAsync;
		const queries: string[] = [];
		accessor.withReadDbAsync = async () => {
			throw new Error("owner-routed scope discovery must not use the parent read accessor");
		};
		const owner = {
			submit(request: DbOwnerRequest) {
				if (request.kind !== "query") throw new Error(`unexpected owner request: ${request.kind}`);
				queries.push(request.statement.sql);
				return {
					job: {} as never,
					result: Promise.resolve([{ id: "default" }, { id: "owner-agent" }, { id: null }]),
					cancel: (): void => {},
				};
			},
		} as unknown as DbOwnerClient;
		try {
			expect(await getDreamingWorkerAgentIds(accessor, "default", { owner } as DbOwnerMaintenance)).toEqual([
				"default",
				"owner-agent",
			]);
			expect(queries).toHaveLength(1);
		} finally {
			accessor.withReadDbAsync = originalRead;
		}
	});

	it("waits for owner work to settle after an agent-scope deadline", async () => {
		const metricsGate = { release: (): void => {} };
		const metrics = new Promise<void>((resolve) => {
			metricsGate.release = resolve;
		});
		const owner = {
			submit() {
				return {
					job: {} as never,
					result: Promise.reject(new DbOwnerDeadlineError("scope-query")),
					metrics,
					cancel: (): void => {},
				};
			},
		} as unknown as DbOwnerClient;
		const pending = getDreamingWorkerAgentIds(accessor, "default", { owner } as DbOwnerMaintenance);
		let settled = false;
		void pending.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(settled).toBe(false);

		metricsGate.release();
		await expect(pending).rejects.toBeInstanceOf(DbOwnerDeadlineError);
		expect(settled).toBe(true);
	});

	it("serves the agent-scope union from a snapshot refreshed on a cadence", async () => {
		let resolves = 0;
		let now = 0;
		const scopes = createAgentScopeSnapshot(
			1_000,
			() => {
				resolves += 1;
				return ["default", "new-scope"];
			},
			() => now,
		);
		expect(await scopes()).toEqual(["default", "new-scope"]);
		now = 999;
		expect(await scopes()).toEqual(["default", "new-scope"]);
		expect(resolves).toBe(1);
		now = 1_000;
		expect(await scopes()).toEqual(["default", "new-scope"]);
		expect(resolves).toBe(2);
	});

	it("does not schedule a blocking agent-scope warm-up", () => {
		const originalSetTimeout = globalThis.setTimeout;
		const delays: number[] = [];
		globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
			if (timeout !== undefined) delays.push(timeout);
			return originalSetTimeout(handler, timeout, ...args);
		}) as typeof setTimeout;
		const worker = startDreamingWorker(accessor, defaultCfg(), agentsDir, "default", { checkIntervalMs: 60_000 });
		try {
			expect(delays).not.toContain(15_000);
		} finally {
			worker.stop();
			globalThis.setTimeout = originalSetTimeout;
		}
	});

	it("defers a sweep while the shared queue health watermark is exceeded", async () => {
		const now = new Date().toISOString();
		for (let index = 0; index <= 50; index += 1) {
			db.prepare(
				`INSERT INTO memory_jobs (id, memory_id, job_type, status, created_at, updated_at)
				 VALUES (?, ?, 'index', 'pending', ?, ?)`,
			).run(`pressure-${index}`, `memory-${index}`, now, now);
		}
		expect(await shouldDeferDreamingSweep(accessor)).toBe(true);
	});

	it("reports queue pressure only after the scheduler defers a sweep (#1393)", async () => {
		const now = new Date().toISOString();
		for (let index = 0; index <= 50; index += 1) {
			db.prepare(
				`INSERT INTO memory_jobs (id, memory_id, job_type, status, created_at, updated_at)
				 VALUES (?, ?, 'index', 'pending', ?, ?)`,
			).run(`scheduler-pressure-${index}`, `scheduler-memory-${index}`, now, now);
		}
		const worker = startDreamingWorker(accessor, defaultCfg(), agentsDir, "default", { checkIntervalMs: 10 });
		try {
			await waitFor(() => worker.scheduler.reason === "queue_pressure", 2_000);
			expect(worker.scheduler).toEqual({
				status: "deferred",
				reason: "queue_pressure",
				checkedAt: expect.any(String),
			});
		} finally {
			worker.stop();
		}
	});

	it("reports system pressure when both system and queue pressure defer a sweep (#1446)", async () => {
		const now = new Date().toISOString();
		for (let index = 0; index <= 50; index += 1) {
			db.prepare(
				`INSERT INTO memory_jobs (id, memory_id, job_type, status, created_at, updated_at)
				 VALUES (?, ?, 'index', 'pending', ?, ?)`,
			).run(`combined-pressure-${index}`, `combined-memory-${index}`, now, now);
		}
		reportEventLoopLag(600);
		const worker = startDreamingWorker(accessor, defaultCfg(), agentsDir, "default", { checkIntervalMs: 10 });
		try {
			await waitFor(() => worker.scheduler.reason === "system_pressure", 2_000);
			expect(worker.scheduler).toEqual({
				status: "deferred",
				reason: "system_pressure",
				checkedAt: expect.any(String),
			});
		} finally {
			worker.stop();
		}
	});

	it("routes the scheduled hygiene scan and backlog probe through the maintenance owner", async () => {
		let hygieneCalls = 0;
		let probeCalls = 0;
		let backlogMaxSources = 0;
		const ownerMaintenance = {
			queueIsHealthy: async () => true,
			dreamingHygieneAttention: async () => {
				hygieneCalls += 1;
				return 0;
			},
			dreamingSurprisalAttention: async () => null,
			dreamingEpisodicBacklogProbe: async (input: {
				readonly agentId: string;
				readonly tokenThreshold: number;
				readonly maxSources: number;
			}) => {
				probeCalls += 1;
				backlogMaxSources = input.maxSources;
				return { kind: "exact", tokens: 0, hasBacklog: false, sourcesScanned: 0 } as const;
			},
			dreamingEpisodicBacklogExists: async () => false,
		} as unknown as DbOwnerMaintenance;
		const worker = startDreamingWorker(accessor, defaultCfg(), agentsDir, "default", {
			checkIntervalMs: 10,
			ownerMaintenance,
		});
		try {
			await waitFor(() => hygieneCalls === 1 && probeCalls === 1, 2_000);
			expect(hygieneCalls).toBe(1);
			expect(probeCalls).toBe(1);
			expect(backlogMaxSources).toBe(50);
		} finally {
			worker.stop();
		}
	});

	it("runs a scheduled content sweep as the scope it curates and publishes that scope's head", async () => {
		db.prepare(
			`INSERT INTO session_transcripts (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES ('main-session', 'main', 'Main owns the OpenClaw ledger.', 'pi', datetime('now'), datetime('now'), datetime('now'))`,
		).run();
		const runs: Array<{ readonly agentId: string; readonly head: unknown }> = [];
		const worker = startDreamingWorker(
			accessor,
			defaultCfg({ tokenThreshold: 1, maxPassTokens: 10_000 }),
			agentsDir,
			"default",
			{
				checkIntervalMs: 20,
				executorFactory: (agentId) => ({
					async run(input) {
						const commit = input.tools.find((tool) => tool.name === "memory_head_commit");
						if (!commit) throw new Error("Missing memory_head_commit");
						const head = await commit.execute("call", { agentId: "main", entries: [] });
						runs.push({ agentId, head });
						return { summary: "Curated the main head" };
					},
				}),
			},
		);
		try {
			await waitFor(
				() => db.query("SELECT 1 FROM dreaming_passes WHERE status != 'running' LIMIT 1").get() !== null,
				3_000,
			);
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
		}
		expect(
			db.query("SELECT agent_id, scope_key, mode, status, error FROM dreaming_passes ORDER BY rowid LIMIT 1").get(),
		).toEqual({ agent_id: "main", scope_key: "main", mode: "incremental-content", status: "completed", error: null });
		expect(runs[0]?.agentId).toBe("main");
		expect(db.query("SELECT COUNT(*) AS n FROM dreaming_passes WHERE agent_id = 'default'").get()).toEqual({ n: 0 });
		expect(db.query("SELECT COUNT(*) AS n FROM dreaming_passes WHERE scope_key LIKE '%,%'").get()).toEqual({ n: 0 });
	});

	it("keeps alternating to hygiene when the triggering scope has no content work", async () => {
		db.prepare(
			`INSERT INTO session_transcripts (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES ('main-backlog', 'main', 'Main backlog below the token threshold.', 'pi', datetime('now'), datetime('now'), datetime('now'))`,
		).run();
		const pending = db.prepare(
			`INSERT OR IGNORE INTO dreaming_attention (id, agent_id, kind, subject_ref, details_json)
			 VALUES ('default-hygiene', 'default', 'hygiene', 'entity:husk', '{}')`,
		);
		pending.run();
		const worker = startDreamingWorker(
			accessor,
			defaultCfg({ tokenThreshold: 100_000, backfillOnFirstRun: false }),
			agentsDir,
			"default",
			{
				checkIntervalMs: 20,
				executorFactory: () => ({
					async run() {
						db.prepare("UPDATE dreaming_attention SET resolved_at = NULL, resolved_by_pass_id = NULL").run();
						pending.run();
						return { summary: "Deferred the husk" };
					},
				}),
			},
		);
		const modes = (): string[] =>
			(db.query("SELECT mode FROM dreaming_passes ORDER BY rowid").all() as Array<{ mode: string }>).map(
				(row) => row.mode,
			);
		try {
			await waitFor(() => modes().length >= 2, 2_000);
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
		}
		expect(modes().slice(0, 2)).toEqual(["incremental-hygiene", "incremental-hygiene"]);
	});

	it("runs a backlogged scope's content pass while another scope holds persistent hygiene attention", async () => {
		db.prepare(
			`INSERT INTO session_transcripts (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES ('main-backlog', 'main', 'Main backlog above the token threshold.', 'pi', datetime('now'), datetime('now'), datetime('now'))`,
		).run();
		const pending = db.prepare(
			`INSERT OR IGNORE INTO dreaming_attention (id, agent_id, kind, subject_ref, details_json)
			 VALUES ('default-hygiene', 'default', 'hygiene', 'entity:husk', '{}')`,
		);
		pending.run();
		const worker = startDreamingWorker(
			accessor,
			defaultCfg({ tokenThreshold: 1, backfillOnFirstRun: false }),
			agentsDir,
			"default",
			{
				checkIntervalMs: 20,
				executorFactory: (agentId) => ({
					async run(input) {
						db.prepare("UPDATE dreaming_attention SET resolved_at = NULL, resolved_by_pass_id = NULL").run();
						pending.run();
						const commit = input.tools.find((tool) => tool.name === "memory_head_commit");
						if (commit) await commit.execute("call", { agentId, entries: [] });
						return { summary: "Served one scope" };
					},
				}),
			},
		);
		const passes = (): string[] =>
			(
				db.query("SELECT agent_id, mode FROM dreaming_passes ORDER BY rowid").all() as Array<{
					agent_id: string;
					mode: string;
				}>
			).map((row) => `${row.agent_id}:${row.mode}`);
		try {
			await waitFor(() => passes().includes("main:incremental-content") || passes().length >= 5, 3_000);
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
		}
		expect(passes()).toContain("main:incremental-content");
	});

	it("rotates content passes across continuously backlogged scopes", async () => {
		const seed = db.prepare(
			`INSERT INTO session_transcripts (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES (?, ?, ?, 'pi', datetime('now'), datetime('now'), datetime('now'))`,
		);
		const scopes = ["alpha", "beta", "gamma"] as const;
		let n = 0;
		for (const scope of scopes) seed.run(`${scope}-${n++}`, scope, `Backlog for ${scope}.`);
		const worker = startDreamingWorker(
			accessor,
			defaultCfg({ tokenThreshold: 1, backfillOnFirstRun: false }),
			agentsDir,
			"default",
			{
				checkIntervalMs: 20,
				executorFactory: (agentId) => ({
					async run(input) {
						const commit = input.tools.find((tool) => tool.name === "memory_head_commit");
						if (commit) await commit.execute("call", { agentId, entries: [] });
						seed.run(`${agentId}-${n++}`, agentId, `More backlog for ${agentId}.`);
						return { summary: "Served one scope" };
					},
				}),
			},
		);
		const content = (): string[] =>
			(
				db
					.query("SELECT agent_id FROM dreaming_passes WHERE mode = 'incremental-content' ORDER BY rowid")
					.all() as Array<{ agent_id: string }>
			).map((row) => row.agent_id);
		try {
			await waitFor(() => content().length >= 6, 4_000);
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
		}
		const served = content();
		expect(new Set(served.slice(0, 3))).toEqual(new Set(scopes));
		expect(new Set(served.slice(3, 6))).toEqual(new Set(scopes));
	});

	it("keeps scheduled check database work independent of the number of agents", async () => {
		const jobsPerCheck = async (agents: number): Promise<number> => {
			db.close();
			db = freshDatabase();
			const insertAgent = db.prepare(
				"INSERT OR IGNORE INTO agents (id, name, created_at, updated_at) VALUES (?, ?, 'now', 'now')",
			);
			const insertTranscript = db.prepare(
				`INSERT INTO session_transcripts (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
				 VALUES (?, ?, 'A tiny backlog.', 'pi', datetime('now'), datetime('now'), datetime('now'))`,
			);
			for (let index = 0; index < agents; index += 1) {
				const id = `agent-${String(index).padStart(4, "0")}`;
				insertAgent.run(id, id);
				insertTranscript.run(`session-${id}`, id);
			}
			let calls = 0;
			let checks = 0;
			let atFirstCheck = -1;
			const counted = countingAccessor(wrapDb(db), () => {
				calls += 1;
			});
			const originalSetTimeout = globalThis.setTimeout;
			globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
				if (timeout === 41) {
					checks += 1;
					if (checks === 2) atFirstCheck = calls;
				}
				return originalSetTimeout(handler, timeout, ...args);
			}) as typeof setTimeout;
			const worker = startDreamingWorker(counted, defaultCfg({ backfillOnFirstRun: false }), agentsDir, "default", {
				checkIntervalMs: 41,
			});
			try {
				await waitFor(() => atFirstCheck >= 0, 170_000);
			} finally {
				worker.stop();
				globalThis.setTimeout = originalSetTimeout;
				await worker.activePass?.catch(() => undefined);
			}
			return atFirstCheck;
		};
		const small = await jobsPerCheck(50);
		const large = await jobsPerCheck(500);
		expect(large).toBeLessThanOrEqual(small + 5);
	}, 400_000);

	it("leaves halted and backed-off scopes out of scheduled passes", async () => {
		db.exec(`INSERT INTO dreaming_state (agent_id, consecutive_failures, last_failure_at) VALUES
			('default', 5, strftime('%Y-%m-%d %H:%M:%f', 'now')),
			('beta', 1, strftime('%Y-%m-%d %H:%M:%f', 'now'))`);
		db.exec(`INSERT INTO dreaming_attention (id, agent_id, kind, subject_ref, details_json) VALUES
			('alpha-hygiene', 'alpha', 'hygiene', 'entity:alpha-husk', '{}'),
			('beta-hygiene', 'beta', 'hygiene', 'entity:beta-husk', '{}')`);
		const worker = startDreamingWorker(accessor, defaultCfg({ backfillOnFirstRun: false }), agentsDir, "default", {
			checkIntervalMs: 20,
			executorFactory: () => ({
				async run() {
					return { summary: "Inspected the husk" };
				},
			}),
		});
		try {
			await waitFor(() => db.query("SELECT 1 FROM dreaming_passes WHERE status != 'running'").get() !== null, 3_000);
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
		}
		expect(
			db.query("SELECT agent_id, scope_key, mode, status FROM dreaming_passes ORDER BY rowid LIMIT 1").get(),
		).toEqual({ agent_id: "alpha", scope_key: "alpha", mode: "incremental-hygiene", status: "completed" });
		expect(
			db
				.query(
					"SELECT agent_id, consecutive_failures FROM dreaming_state WHERE agent_id IN ('beta', 'default') ORDER BY agent_id",
				)
				.all(),
		).toEqual([
			{ agent_id: "beta", consecutive_failures: 1 },
			{ agent_id: "default", consecutive_failures: 5 },
		]);
	});

	it("never halts a scope for attention scan failures and still schedules its content", async () => {
		db.exec(`INSERT INTO entities (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
			VALUES ('alpha-husk', 'Alpha Husk', 'alpha husk', 'project', 'alpha', 5, datetime('now'), datetime('now'))`);
		db.exec(`INSERT INTO session_transcripts (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			VALUES ('alpha-backlog', 'alpha', 'Alpha evidence awaiting a content pass.', 'pi', datetime('now'), datetime('now'), datetime('now'))`);
		db.exec(`INSERT INTO dreaming_attention (id, agent_id, kind, subject_ref, details_json)
			VALUES ('beta-hygiene', 'beta', 'hygiene', 'entity:beta-husk', '{}')`);
		db.exec(`CREATE TRIGGER reject_alpha_hygiene BEFORE INSERT ON dreaming_attention
			WHEN NEW.agent_id = 'alpha' AND NEW.kind = 'hygiene'
			BEGIN SELECT RAISE(ABORT, 'alpha scan failure'); END`);
		const worker = startDreamingWorker(
			accessor,
			defaultCfg({ tokenThreshold: 1, backfillOnFirstRun: false }),
			agentsDir,
			"default",
			{
				checkIntervalMs: 20,
				executorFactory: (agentId) => ({
					async run(input) {
						const commit = input.tools.find((tool) => tool.name === "memory_head_commit");
						if (commit) await commit.execute("call", { agentId, entries: [] });
						return { summary: "Served one scope" };
					},
				}),
			},
		);
		const alphaContent = (): boolean =>
			db
				.query(
					"SELECT 1 FROM dreaming_passes WHERE agent_id = 'alpha' AND mode = 'incremental-content' AND status = 'completed'",
				)
				.get() !== null;
		const alphaScanFailures = (): number =>
			(worker.scheduler.scanFailures ?? []).filter((failure) => failure.agentId === "alpha").length;
		try {
			await waitFor(() => alphaContent() && alphaScanFailures() >= 6, 5_000);
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
		}
		expect(
			db.query("SELECT COALESCE(MAX(consecutive_failures), 0) AS n FROM dreaming_state WHERE agent_id = 'alpha'").get(),
		).toEqual({ n: 0 });
		expect(
			db
				.query(
					"SELECT 1 AS done FROM dreaming_passes WHERE mode = 'incremental-hygiene' AND status = 'completed' LIMIT 1",
				)
				.get(),
		).toEqual({ done: 1 });
		expect(worker.scheduler.scanFailures?.length).toBeLessThanOrEqual(10);
	});

	it("starts no pass after stop() interrupts a check", async () => {
		db.prepare(
			`INSERT INTO dreaming_attention (id, agent_id, kind, subject_ref, details_json, priority)
			 VALUES ('content-hint', 'default', 'surprisal', 'memory:outlier', '{}', 90)`,
		).run();
		let calls = 0;
		const worker = startDreamingWorker(
			slowAccessor(
				countingAccessor(accessor, () => {
					calls += 1;
				}),
				30,
			),
			defaultCfg({ backfillOnFirstRun: false }),
			agentsDir,
			"default",
			{
				checkIntervalMs: 20,
				executorFactory: () => ({
					async run() {
						return { summary: "Must not run" };
					},
				}),
			},
		);
		try {
			await waitFor(() => calls > 0, 2_000);
			worker.stop();
			await new Promise((resolve) => setTimeout(resolve, 800));
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
		}
		expect(db.query("SELECT COUNT(*) AS n FROM dreaming_passes").get()).toEqual({ n: 0 });
	});

	it("defers on the check deadline while queue health is still pending", async () => {
		db.prepare(
			`INSERT INTO dreaming_attention (id, agent_id, kind, subject_ref, details_json, priority)
			 VALUES ('content-hint', 'default', 'surprisal', 'memory:outlier', '{}', 90)`,
		).run();
		const worker = startDreamingWorker(
			slowAccessor(accessor, 1_500, 1),
			defaultCfg({ backfillOnFirstRun: false }),
			agentsDir,
			"default",
			{
				checkIntervalMs: 20,
				checkDeadlineMs: 60,
				executorFactory: () => ({
					async run() {
						return { summary: "Must not run" };
					},
				}),
			},
		);
		try {
			await waitFor(() => worker.scheduler.status === "deferred" && worker.scheduler.reason === "check_deadline", 700);
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
		}
		expect(db.query("SELECT COUNT(*) AS n FROM dreaming_passes").get()).toEqual({ n: 0 });
	});

	it("drops a stale inference readiness result after the check moved on or stopped", async () => {
		const worker = startDreamingWorker(accessor, defaultCfg({ backfillOnFirstRun: false }), agentsDir, "default", {
			checkIntervalMs: 20,
			checkDeadlineMs: 50,
			inferenceAvailable: () => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300)),
		});
		try {
			await waitFor(() => worker.scheduler.reason === "check_deadline", 2_000);
			worker.stop();
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(worker.scheduler).toMatchObject({ status: "deferred", reason: "check_deadline" });
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
		}
	});

	it("keeps an expired check's deadline status when its abandoned readiness result arrives", async () => {
		const worker = startDreamingWorker(accessor, defaultCfg({ backfillOnFirstRun: false }), agentsDir, "default", {
			checkIntervalMs: 400,
			checkDeadlineMs: 30,
			inferenceAvailable: () => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 80)),
		});
		try {
			await waitFor(() => worker.scheduler.reason === "check_deadline", 3_000);
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(worker.scheduler).toMatchObject({ status: "deferred", reason: "check_deadline" });
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
		}
	});

	it("keeps the public lane's deadline status when the classified lane has no work", async () => {
		const worker = startDreamingWorker(
			slowAccessor(accessor, 25),
			defaultCfg({ backfillOnFirstRun: false }),
			agentsDir,
			"default",
			{ checkIntervalMs: 20, checkDeadlineMs: 60 },
		);
		const seen = new Set<string>();
		try {
			await waitFor(() => worker.scheduler.reason === "check_deadline", 2_000);
			const until = Date.now() + 600;
			while (Date.now() < until) {
				seen.add(`${worker.scheduler.status}:${worker.scheduler.reason}`);
				await new Promise((resolve) => setTimeout(resolve, 3));
			}
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
		}
		expect([...seen]).toEqual(["deferred:check_deadline"]);
	});

	it("starts no pass once the check deadline has passed", async () => {
		db.prepare(
			`INSERT INTO dreaming_attention (id, agent_id, kind, subject_ref, details_json, priority)
			 VALUES ('content-hint', 'default', 'surprisal', 'memory:outlier', '{}', 90)`,
		).run();
		const worker = startDreamingWorker(
			slowAccessor(accessor, 25),
			defaultCfg({ backfillOnFirstRun: false }),
			agentsDir,
			"default",
			{
				checkIntervalMs: 20,
				checkDeadlineMs: 60,
				executorFactory: () => ({
					async run() {
						return { summary: "Must not run" };
					},
				}),
			},
		);
		try {
			await waitFor(
				() => worker.scheduler.status === "deferred" && worker.scheduler.reason === "check_deadline",
				3_000,
			);
			await new Promise((resolve) => setTimeout(resolve, 200));
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
		}
		expect(db.query("SELECT COUNT(*) AS n FROM dreaming_passes").get()).toEqual({ n: 0 });
	});

	it("keeps the content probe rotation across worker restarts", async () => {
		const insertAgent = db.prepare(
			"INSERT OR IGNORE INTO agents (id, name, created_at, updated_at) VALUES (?, ?, 'now', 'now')",
		);
		for (const id of ["a1", "a2", "a3", "a4", "a5", "a6", "zz"]) insertAgent.run(id, id);
		db.prepare(
			`INSERT INTO session_transcripts (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES ('zz-backlog', 'zz', 'Backlog at the end of the rotation.', 'pi', datetime('now'), datetime('now'), datetime('now'))`,
		).run();
		const runOneCheck = async (): Promise<void> => {
			let checks = 0;
			const originalSetTimeout = globalThis.setTimeout;
			globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
				if (timeout === 43) checks += 1;
				return originalSetTimeout(handler, timeout, ...args);
			}) as typeof setTimeout;
			const worker = startDreamingWorker(
				accessor,
				defaultCfg({ tokenThreshold: 1, backfillOnFirstRun: false }),
				agentsDir,
				"default",
				{
					checkIntervalMs: 43,
					executorFactory: (agentId) => ({
						async run(input) {
							const commit = input.tools.find((tool) => tool.name === "memory_head_commit");
							if (commit) await commit.execute("call", { agentId, entries: [] });
							return { summary: "Served one scope" };
						},
					}),
				},
			);
			try {
				await waitFor(() => checks >= 2, 3_000);
			} finally {
				worker.stop();
				globalThis.setTimeout = originalSetTimeout;
				await worker.activePass?.catch(() => undefined);
			}
		};
		for (let restart = 0; restart < 3; restart += 1) await runOneCheck();
		expect(db.query("SELECT agent_id FROM dreaming_passes WHERE mode = 'incremental-content'").all()).toContainEqual({
			agent_id: "zz",
		});
	});

	it("labels scheduled trigger logs with the decision reason and count semantics", () => {
		const exact = { kind: "exact", tokens: 42, hasBacklog: true, sourcesScanned: 5 } as const;
		const partial = { kind: "indeterminate", tokenLowerBound: 12, hasBacklog: true, sourcesScanned: 50 } as const;

		expect(_testDreamingTriggerLogData("scope", { trigger: true, reason: "token-threshold" }, exact, 100)).toEqual({
			scopeId: "scope",
			reason: "token-threshold",
			threshold: 100,
			hasBacklog: true,
			countComplete: true,
			sourcesScanned: 5,
			episodicTokens: 42,
		});

		for (const reason of ["attention", "continuation", "max-interval"] as const) {
			const data = _testDreamingTriggerLogData("scope", { trigger: true, reason }, partial, 100);
			expect(data).toMatchObject({
				scopeId: "scope",
				reason,
				threshold: 100,
				hasBacklog: true,
				countComplete: false,
				sourcesScanned: 50,
				tokenLowerBound: 12,
			});
			expect(data).not.toHaveProperty("episodicTokens");
		}
	});

	it("does not run scheduled checks when automatic Dreaming is disabled", async () => {
		let queueHealthChecks = 0;
		const ownerMaintenance = {
			queueIsHealthy: async () => {
				queueHealthChecks += 1;
				return true;
			},
		} as unknown as DbOwnerMaintenance;
		const worker = startDreamingWorker(accessor, defaultCfg({ enabled: false }), agentsDir, "default", {
			checkIntervalMs: 10,
			ownerMaintenance,
		});
		try {
			await new Promise<void>((resolve) => setTimeout(resolve, 50));
			expect(queueHealthChecks).toBe(0);
		} finally {
			worker.stop();
		}
	});

	it("follows the live automatic Dreaming setting instead of its startup snapshot", async () => {
		let queueHealthChecks = 0;
		let enabled = false;
		const ownerMaintenance = {
			queueIsHealthy: async () => {
				queueHealthChecks += 1;
				return false;
			},
		} as unknown as DbOwnerMaintenance;
		const worker = startDreamingWorker(accessor, defaultCfg({ enabled: true }), agentsDir, "default", {
			checkIntervalMs: 10,
			enabled: () => enabled,
			ownerMaintenance,
		});
		try {
			await new Promise<void>((resolve) => setTimeout(resolve, 50));
			expect(queueHealthChecks).toBe(0);
			enabled = true;
			await waitFor(() => queueHealthChecks > 0, 2_000);
		} finally {
			worker.stop();
		}
	});

	it("waits for an inference provider and resumes once one is available", async () => {
		let queueHealthChecks = 0;
		let available = false;
		const checkedAgents: string[] = [];
		const ownerMaintenance = {
			queueIsHealthy: async () => {
				queueHealthChecks += 1;
				return false;
			},
		} as unknown as DbOwnerMaintenance;
		const worker = startDreamingWorker(accessor, defaultCfg({ enabled: true }), agentsDir, "default", {
			checkIntervalMs: 10,
			inferenceAvailable: async (agentId) => {
				checkedAgents.push(agentId);
				return available || agentId === "scoped";
			},
			ownerMaintenance,
		});
		try {
			await waitFor(() => worker.scheduler.reason === "inference_unavailable", 2_000);
			expect(worker.scheduler).toEqual({
				status: "blocked",
				reason: "inference_unavailable",
				checkedAt: expect.any(String),
			});
			await new Promise<void>((resolve) => setTimeout(resolve, 50));
			expect(queueHealthChecks).toBe(0);
			expect(await worker.inferenceReady()).toBe(false);
			expect(await worker.inferenceReady("scoped")).toBe(true);
			expect(checkedAgents).toContain("scoped");
			expect(worker.scheduler.reason).toBe("inference_unavailable");
			available = true;
			await waitFor(() => queueHealthChecks > 0, 2_000);
			expect(worker.scheduler.reason).not.toBe("inference_unavailable");
			expect(await worker.inferenceReady()).toBe(true);
		} finally {
			worker.stop();
		}
	});

	it("writes manual async trigger passes when automatic Dreaming is disabled", async () => {
		const worker = startDreamingWorker(accessor, defaultCfg({ enabled: false }), agentsDir, "default");
		try {
			const passId = await worker.triggerAsync("incremental", "noam");
			await worker.activePass;

			const row = db.prepare("SELECT agent_id, status, mode FROM dreaming_passes WHERE id = ?").get(passId) as {
				agent_id: string;
				status: string;
				mode: string;
			};
			expect(row).toEqual({ agent_id: "noam", status: "completed", mode: "incremental" });
			expect(
				db.prepare("SELECT COUNT(*) AS count FROM dreaming_passes WHERE agent_id = 'default'").get() as {
					count: number;
				},
			).toEqual({ count: 0 });
		} finally {
			worker.stop();
		}
	});

	it("checks for more work right after a pass that applied changes, but not after a failed or empty one", async () => {
		db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES ('settled-check', 'default', 'Orrin owns the settlement ledger.', 'pi',
			         datetime('now'), datetime('now'), datetime('now'))`,
		).run();
		const originalSetTimeout = globalThis.setTimeout;
		const delays: number[] = [];
		globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
			if (timeout !== undefined) delays.push(timeout);
			return originalSetTimeout(handler, timeout, ...args);
		}) as typeof setTimeout;
		let fail = false;
		let file = false;
		const worker = startDreamingWorker(accessor, defaultCfg({ tokenThreshold: 1 }), agentsDir, "default", {
			checkIntervalMs: 60_000,
			executorFactory: () => ({
				async run(input: {
					tools: ReadonlyArray<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }>;
				}) {
					if (fail) throw new Error("fixture executor failure");
					if (file) {
						const apply = input.tools.find((tool) => tool.name === "apply_ontology_ops");
						if (!apply) throw new Error("Missing apply_ontology_ops");
						await apply.execute("call", {
							agentId: "default",
							operations: [
								{
									operation: "create_entity",
									payload: { name: "Orrin", type: "person" },
									reason: "The evidence names the ledger owner.",
									confidence: 0.9,
									evidence: [
										{
											source_ref: "transcript:settled-check",
											source_kind: "transcript",
											source_id: "settled-check",
											quote: "Orrin owns the settlement ledger.",
										},
									],
								},
							],
						});
					}
					return { summary: "Controlled executor fixture completed." };
				},
			}),
		});
		try {
			delays.length = 0;
			await worker.triggerAsync("incremental");
			const empty = worker.activePass;
			if (empty !== null) await empty;
			await waitFor(() => !worker.running, 2_000);
			expect(delays).not.toContain(1_000);

			file = true;
			delays.length = 0;
			await worker.triggerAsync("incremental");
			const productive = worker.activePass;
			if (productive !== null) await productive;
			await waitFor(() => !worker.running, 2_000);
			expect(delays).toContain(1_000);
			file = false;

			fail = true;
			delays.length = 0;
			await worker.triggerAsync("incremental").catch(() => undefined);
			const failed = worker.activePass;
			if (failed !== null) await failed.catch(() => undefined);
			await waitFor(() => !worker.running, 2_000);
			expect(delays).not.toContain(1_000);
		} finally {
			worker.stop();
			globalThis.setTimeout = originalSetTimeout;
		}
	});

	it("releases a failed async preflight and admits the next trigger", async () => {
		db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES ('async-preflight', 'default', 'Fixture evidence for a completed pass.', 'pi',
			         datetime('now'), datetime('now'), datetime('now'))`,
		).run();
		let rejectNextRead = false;
		const triggerAccessor = {
			...accessor,
			withReadDbAsync: <Result>(fn: (db: Database) => Result): Promise<Result> => {
				if (rejectNextRead) {
					rejectNextRead = false;
					return Promise.reject(new DbOwnerDeadlineError("fixture-agent-scopes"));
				}
				return Promise.resolve(fn(db));
			},
		} as unknown as DbAccessor;
		const worker = startDreamingWorker(triggerAccessor, defaultCfg({ tokenThreshold: 1 }), agentsDir, "default", {
			checkIntervalMs: 60_000,
			executorFactory: () => ({
				async run() {
					return { summary: "Controlled executor fixture completed." };
				},
			}),
		});
		try {
			const controlId = await worker.triggerAsync("incremental");
			const control = worker.activePass;
			if (control !== null) await control;
			expect(db.prepare("SELECT status FROM dreaming_passes WHERE id = ?").get(controlId)).toMatchObject({
				status: "completed",
			});

			rejectNextRead = true;
			const failedTrigger = worker.triggerAsync("incremental");
			expect(worker.activePass).not.toBeNull();
			await expect(failedTrigger).rejects.toBeInstanceOf(DbOwnerDeadlineError);
			await waitFor(() => !worker.running, 2_000);
			expect(worker.activePass).toBeNull();
			expect(db.prepare("SELECT COUNT(*) AS count FROM dreaming_passes WHERE status = 'running'").get()).toEqual({
				count: 0,
			});

			const recoveryId = await worker.triggerAsync("incremental");
			const recovery = worker.activePass;
			if (recovery !== null) await recovery;
			await waitFor(() => !worker.running, 2_000);
			expect(db.prepare("SELECT status FROM dreaming_passes WHERE id = ?").get(recoveryId)).toMatchObject({
				status: "completed",
			});
		} finally {
			worker.stop();
		}
	});

	it("reports scoped Dreaming ages using SQLite UTC timestamps", async () => {
		db.prepare(
			`INSERT INTO dreaming_passes (id, agent_id, mode, status, started_at, created_at)
			 VALUES ('active-pass', 'default', 'incremental', 'running', '2026-08-13 10:00:00', '2026-08-13 10:00:00')`,
		).run();
		db.prepare(
			`INSERT INTO dreaming_attention (id, agent_id, kind, subject_ref, details_json, priority, created_at)
			 VALUES ('pending-attention', 'default', 'review_due', 'subject', '{}', 50, '2026-08-13 09:00:00')`,
		).run();

		const nowMs = Date.UTC(2026, 7, 13, 11);
		expect(await getDreamingWorkloadDiagnostics(accessor, "default", nowMs)).toEqual({
			activePasses: 1,
			oldestPassAgeMs: 60 * 60 * 1_000,
			pendingAttention: 1,
			oldestAttentionAgeMs: 2 * 60 * 60 * 1_000,
		});
		expect(await getDreamingWorkloadDiagnostics(accessor, "other", nowMs)).toEqual({
			activePasses: 0,
			oldestPassAgeMs: null,
			pendingAttention: 0,
			oldestAttentionAgeMs: null,
		});
	});

	it("rejects an overlapping manual pass without skipping the active pass", async () => {
		db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES ('overlap-evidence', 'default', 'Evidence for one in-flight pass.', 'pi',
			         datetime('now'), datetime('now'), datetime('now'))`,
		).run();

		let started = false;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = () => resolve();
		});
		const executorFactory = (): DreamingAgentExecutor => ({
			async run(_input: Parameters<DreamingAgentExecutor["run"]>[0]) {
				started = true;
				await gate;
				return { summary: "Completed one active pass" };
			},
		});

		const worker = startDreamingWorker(accessor, defaultCfg({ tokenThreshold: 1 }), agentsDir, "default", {
			executorFactory,
		});
		try {
			const first = worker.trigger("incremental", "default");
			await waitFor(() => started, 2_000);
			expect(worker.running).toBe(true);
			expect(worker.activeAgentId).toBe("default");
			await expect(worker.trigger("incremental", "default")).rejects.toBeInstanceOf(AlreadyRunningError);
			release();
			await first;

			expect(db.prepare("SELECT status, COUNT(*) AS count FROM dreaming_passes GROUP BY status").all()).toEqual([
				{ status: "completed", count: 1 },
			]);
		} finally {
			worker.stop();
			release();
		}
	});

	it("reads the pass-type policy when each pass starts", async () => {
		const seenPrompts: string[] = [];
		const executorFactory = (): DreamingAgentExecutor => ({
			async run(input: Parameters<DreamingAgentExecutor["run"]>[0]) {
				seenPrompts.push(input.prompt);
				return { summary: "Ran under the configured policy" };
			},
		});
		let combined = "First combined policy.\n";
		const worker = startDreamingWorker(accessor, defaultCfg({ tokenThreshold: 100_000 }), agentsDir, "default", {
			executorFactory,
			policies: () => ({ ...DEFAULT_DREAMING_POLICIES, combined }),
		});
		try {
			await worker.trigger("compact", "default");
			await waitFor(() => !worker.running, 2_000);
			combined = "Edited combined policy.\n";
			await worker.trigger("compact", "default");

			expect(seenPrompts).toHaveLength(2);
			expect(seenPrompts[0]?.startsWith("First combined policy.\n\n")).toBe(true);
			expect(seenPrompts[1]?.startsWith("Edited combined policy.\n\n")).toBe(true);
			for (const prompt of seenPrompts) {
				expect(prompt).not.toContain("You are a bounded Signet maintenance agent");
				expect(prompt).toContain("<pass_history>");
			}
		} finally {
			worker.stop();
		}
	});

	it("records no pass when the policy cannot be read", async () => {
		let executorCalls = 0;
		const executorFactory = (): DreamingAgentExecutor => ({
			async run(_input: Parameters<DreamingAgentExecutor["run"]>[0]) {
				executorCalls += 1;
				return { summary: "Should not run" };
			},
		});
		const worker = startDreamingWorker(accessor, defaultCfg({ tokenThreshold: 100_000 }), agentsDir, "default", {
			executorFactory,
			policies: () => {
				throw new Error("agent.yaml: invalid YAML syntax");
			},
		});
		try {
			await expect(worker.trigger("compact", "default")).rejects.toThrow("invalid YAML syntax");
			await waitFor(() => !worker.running, 2_000);
			expect(executorCalls).toBe(0);
			expect(db.prepare("SELECT COUNT(*) AS count FROM dreaming_passes").get()).toEqual({ count: 0 });
		} finally {
			worker.stop();
		}
	});

	it("backs off the failing scope and keeps checking other scopes (#1198)", async () => {
		const seed = db.prepare(
			`INSERT INTO session_transcripts
		 (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
		 VALUES (?, ?, ?, 'pi', datetime('now'), datetime('now'), datetime('now'))`,
		);
		seed.run("sweep-failure-evidence", "alpha", "Episodic evidence awaiting a doomed pass.");

		const executorFactory = (agentId: string): DreamingAgentExecutor => ({
			async run(input) {
				const search = input.tools.find((tool) => tool.name === "search_evidence");
				if (!search) throw new Error("Missing search_evidence");
				await search.execute("queue", { agentId });
				throw new Error("429 rate_limit_error: Token usage limit reached");
			},
		});
		const unhandled: unknown[] = [];
		const onUnhandledRejection = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandledRejection);
		const passesOf = (agentId: string): Array<{ status: string; error: string | null; scope_key: string }> =>
			db
				.prepare("SELECT status, error, scope_key FROM dreaming_passes WHERE agent_id = ? ORDER BY rowid")
				.all(agentId) as Array<{ status: string; error: string | null; scope_key: string }>;
		const failuresOf = (agentId: string): number | null =>
			(
				db.prepare("SELECT consecutive_failures AS n FROM dreaming_state WHERE agent_id = ?").get(agentId) as {
					n: number;
				} | null
			)?.n ?? null;

		const worker = startDreamingWorker(accessor, defaultCfg({ tokenThreshold: 1 }), agentsDir, "default", {
			executorFactory,
			checkIntervalMs: 20,
		});
		try {
			await waitFor(() => failuresOf("alpha") === 1, 2_000);
			seed.run("later-evidence", "beta", "Episodic evidence that arrives after the failure.");
			await waitFor(() => passesOf("beta").length > 0, 2_000);
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(unhandled).toEqual([]);
			expect(passesOf("alpha")).toEqual([
				{ status: "failed", error: expect.stringContaining("429"), scope_key: "alpha" },
			]);
			expect(failuresOf("alpha")).toBe(1);
			expect(failuresOf("default") ?? 0).toBe(0);
			expect(passesOf("default")).toEqual([]);
			expect(
				db.prepare("SELECT COUNT(*) AS n FROM dreaming_evidence_consumption WHERE agent_id = 'alpha'").get(),
			).toEqual({ n: 0 });
			expect(evidenceLeasedByOtherPasses(db, "alpha", undefined, null)).toEqual([]);
			expect(
				db
					.prepare(
						"SELECT COUNT(*) AS n FROM dreaming_tool_calls WHERE tool_name = 'search_evidence' AND output_json LIKE '%sweep-failure-evidence%'",
					)
					.get(),
			).toEqual({ n: 1 });
			expect(await getDreamingEpisodicTokenBacklog(accessor, "alpha")).toBeGreaterThan(0);
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
			process.off("unhandledRejection", onUnhandledRejection);
		}
	});

	it("records a failed multi-scope pass against every scope it covered", async () => {
		db.prepare(
			`INSERT INTO session_transcripts (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES ('beta-compact', 'beta', 'Beta evidence for a grouped pass.', 'pi', datetime('now'), datetime('now'), datetime('now'))`,
		).run();
		const worker = startDreamingWorker(accessor, defaultCfg({ enabled: false }), agentsDir, "default", {
			checkIntervalMs: 60_000,
			executorFactory: () => ({
				async run() {
					throw new Error("provider unavailable");
				},
			}),
		});
		try {
			await expect(worker.trigger("compact")).rejects.toThrow("provider unavailable");
			await waitFor(
				() =>
					(db.query("SELECT COUNT(*) AS n FROM dreaming_state WHERE consecutive_failures > 0").get() as { n: number })
						.n === 2,
				2_000,
			);
			expect(db.query("SELECT scope_key FROM dreaming_passes").all()).toEqual([{ scope_key: "beta,default" }]);
			expect(db.query("SELECT agent_id, consecutive_failures FROM dreaming_state ORDER BY agent_id").all()).toEqual([
				{ agent_id: "beta", consecutive_failures: 1 },
				{ agent_id: "default", consecutive_failures: 1 },
			]);
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
		}
	});

	it("never starts a manual content pass over another agent's scope", async () => {
		const seed = db.prepare(
			`INSERT INTO session_transcripts (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES (?, ?, ?, 'pi', datetime('now'), datetime('now'), datetime('now'))`,
		);
		seed.run("default-manual", "default", "Default evidence for a manual content pass.");
		seed.run("main-manual", "main", "Main evidence that a default content pass must not curate.");
		const allowed: string[][] = [];
		const worker = startDreamingWorker(accessor, defaultCfg({ enabled: false }), agentsDir, "default", {
			checkIntervalMs: 60_000,
			executorFactory: (agentId) => ({
				async run(input) {
					const commit = input.tools.find((tool) => tool.name === "memory_head_commit");
					if (!commit) throw new Error("Missing memory_head_commit");
					const agentSchema: unknown = Reflect.get(
						Reflect.get(Object(commit.parameters), "properties") ?? {},
						"agentId",
					);
					const only: unknown = Reflect.get(Object(agentSchema), "const");
					const choices: unknown = Reflect.get(Object(agentSchema), "enum");
					allowed.push(typeof only === "string" ? [only] : Array.isArray(choices) ? choices.map(String) : []);
					await commit.execute("call", { agentId, entries: [] });
					return { summary: "Curated one head" };
				},
			}),
		});
		try {
			await worker.trigger("incremental-content");
			await worker.activePass;
			await worker.triggerAsync("incremental-content");
			await worker.activePass;
			expect(db.query("SELECT agent_id, scope_key, status FROM dreaming_passes ORDER BY rowid").all()).toEqual([
				{ agent_id: "default", scope_key: "default", status: "completed" },
				{ agent_id: "default", scope_key: "default", status: "completed" },
			]);
			expect(allowed).toEqual([["default"], ["default"]]);
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
		}
	});

	it("balances agent groups by backlog and leaves scopes with nothing to do out", () => {
		expect(
			partitionDreamingScopes(
				[
					{ scope: "alpha", tokens: 3_000 },
					{ scope: "beta", tokens: 2_000 },
					{ scope: "gamma", tokens: 1_500 },
					{ scope: "default", tokens: 0 },
				],
				2,
			),
		).toEqual([["alpha"], ["beta", "gamma"]]);
		expect(
			partitionDreamingScopes(
				[
					{ scope: "alpha", tokens: 10 },
					{ scope: "default", tokens: 0 },
					{ scope: "idle", tokens: 0 },
				],
				4,
			),
		).toEqual([["alpha"]]);
		expect(partitionDreamingScopes([{ scope: "default", tokens: 0 }], 3)).toEqual([]);
	});

	it("caps each pass at the per-pass token budget and leaves the rest for later passes", () => {
		const haystacks = Array.from({ length: 100 }, (_, i) => ({
			scope: `haystack-${String(i).padStart(3, "0")}`,
			tokens: 115_000,
		}));
		const groups = partitionDreamingScopes(haystacks, 20, 100_000);
		expect(groups).toHaveLength(20);
		expect(groups.every((group) => group.length === 1)).toBe(true);

		const small = Array.from({ length: 10 }, (_, i) => ({ scope: `small-${i}`, tokens: 30_000 }));
		const packed = partitionDreamingScopes(small, 2, 100_000);
		expect(packed.map((group) => group.length)).toEqual([3, 3]);
		expect(packed.flat()).toHaveLength(6);

		expect(partitionDreamingScopes([{ scope: "huge", tokens: 900_000 }], 4, 100_000)).toEqual([["huge"]]);
	});

	it("spreads scopes with only pending attention across free slots", () => {
		expect(
			partitionDreamingScopes(
				[
					{ scope: "alpha", tokens: 10 },
					{ scope: "flagged-a", tokens: 0, attention: true },
					{ scope: "flagged-b", tokens: 0, attention: true },
					{ scope: "idle", tokens: 0 },
				],
				3,
			),
		).toEqual([["alpha"], ["flagged-a"], ["flagged-b"]]);
		expect(
			partitionDreamingScopes(
				[
					{ scope: "alpha", tokens: 10 },
					{ scope: "flagged-a", tokens: 0, attention: true },
				],
				1,
			),
		).toEqual([["alpha"]]);
	});

	it("never piles attention-only scopes into one pass and serves the oldest attention first", () => {
		const flagged = [
			{ scope: "newer", tokens: 0, attention: true, oldestAttentionAt: "2026-10-05 12:00:00" },
			{ scope: "older", tokens: 0, attention: true, oldestAttentionAt: "2026-10-05 09:00:00" },
			{ scope: "oldest", tokens: 0, attention: true, oldestAttentionAt: "2026-10-04 23:00:00" },
		];
		expect(partitionDreamingScopes(flagged, 1)).toEqual([["oldest"]]);
		expect(partitionDreamingScopes(flagged, 2)).toEqual([["oldest"], ["older"]]);
		expect(partitionDreamingScopes([{ scope: "busy", tokens: 500 }, ...flagged], 2)).toEqual([["busy"], ["oldest"]]);
	});

	it("runs disjoint agent groups concurrently after the first pass reaches a tool", async () => {
		const seed = db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES (?, ?, ?, 'pi', datetime('now'), datetime('now'), datetime('now'))`,
		);
		seed.run("alpha-session", "alpha", "Alpha evidence. ".repeat(400));
		seed.run("beta-session", "beta", "Beta evidence. ".repeat(250));
		seed.run("gamma-session", "gamma", "Gamma evidence. ".repeat(200));
		const allowedOf = (tools: ReadonlyArray<{ parameters: unknown }>): string[] => {
			const parameters = tools[0]?.parameters;
			const properties: unknown =
				typeof parameters === "object" && parameters !== null ? Reflect.get(parameters, "properties") : null;
			const agentId: unknown =
				typeof properties === "object" && properties !== null ? Reflect.get(properties, "agentId") : null;
			if (typeof agentId !== "object" || agentId === null) return [];
			const values: unknown = Reflect.get(agentId, "enum");
			const value: unknown = Reflect.get(agentId, "const");
			return Array.isArray(values)
				? values.filter((item): item is string => typeof item === "string")
				: typeof value === "string"
					? [value]
					: [];
		};
		const groups: string[][] = [];
		const crossGroupErrors: string[] = [];
		let running = 0;
		let peak = 0;
		let releaseBarrier: () => void = () => undefined;
		const barrier = new Promise<void>((resolve) => {
			releaseBarrier = resolve;
		});
		const worker = startDreamingWorker(accessor, defaultCfg({ maxConcurrentPasses: 2 }), agentsDir, "default", {
			checkIntervalMs: 60_000,
			executorFactory: () => ({
				async run(input) {
					running++;
					peak = Math.max(peak, running);
					const allowed = allowedOf(input.tools);
					groups.push(allowed);
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					if (!search) throw new Error("Missing search_evidence");
					await search.execute("own", { agentId: allowed[0] }, undefined, undefined, {} as never);
					const outsider = ["alpha", "beta", "gamma"].find((agent) => !allowed.includes(agent));
					if (outsider !== undefined) {
						await search
							.execute("cross", { agentId: outsider }, undefined, undefined, {} as never)
							.catch((error: unknown) => crossGroupErrors.push(error instanceof Error ? error.message : String(error)));
					}
					await Promise.race([barrier, new Promise((resolve) => setTimeout(resolve, 2_000))]);
					running--;
					return { summary: `Processed ${allowed.join(", ")}` };
				},
			}),
		});
		try {
			await worker.triggerAsync("incremental");
			await waitFor(() => groups.length === 2 && running === 2, 2_000);
			await expect(worker.triggerAsync("incremental")).rejects.toBeInstanceOf(AlreadyRunningError);
			releaseBarrier();
			await waitFor(() => !worker.running, 5_000);
			expect(peak).toBe(2);
			const covered = groups.flat();
			expect(new Set(covered).size).toBe(covered.length);
			expect([...covered].sort()).toEqual(expect.arrayContaining(["alpha", "beta", "gamma"]));
			expect(crossGroupErrors).toHaveLength(2);
			expect(crossGroupErrors.every((message) => message.includes("one of this pass's agents"))).toBe(true);
			expect(db.prepare("SELECT status, COUNT(*) AS n FROM dreaming_passes GROUP BY status").all()).toEqual([
				{ status: "completed", n: 2 },
			]);
		} finally {
			worker.stop();
		}
	});

	it("admits no more concurrent passes than the shared LLM limit", async () => {
		const seed = db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES (?, ?, ?, 'pi', datetime('now'), datetime('now'), datetime('now'))`,
		);
		seed.run("alpha-session", "alpha", "Alpha evidence. ".repeat(400));
		seed.run("beta-session", "beta", "Beta evidence. ".repeat(250));
		const previousLimit = getLlmConcurrencyLimit();
		configureLlmConcurrency(1);
		let runs = 0;
		const worker = startDreamingWorker(accessor, defaultCfg({ maxConcurrentPasses: 4 }), agentsDir, "default", {
			checkIntervalMs: 60_000,
			executorFactory: () => ({
				async run(input) {
					runs++;
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					await search?.execute("own", {}, undefined, undefined, {} as never);
					return { summary: "Processed every agent" };
				},
			}),
		});
		try {
			await worker.triggerAsync("incremental");
			await waitFor(() => !worker.running, 2_000);
			expect(runs).toBe(1);
		} finally {
			worker.stop();
			configureLlmConcurrency(previousLimit);
		}
	});

	it("does not fan out when the first pass fails before reaching a tool", async () => {
		const seed = db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES (?, ?, ?, 'pi', datetime('now'), datetime('now'), datetime('now'))`,
		);
		seed.run("alpha-session", "alpha", "Alpha evidence. ".repeat(400));
		seed.run("beta-session", "beta", "Beta evidence. ".repeat(250));
		let runs = 0;
		const worker = startDreamingWorker(accessor, defaultCfg({ maxConcurrentPasses: 2 }), agentsDir, "default", {
			checkIntervalMs: 60_000,
			executorFactory: () => ({
				async run() {
					runs++;
					throw new Error("provider unavailable");
				},
			}),
		});
		try {
			await worker.triggerAsync("incremental");
			await waitFor(() => !worker.running, 2_000);
			expect(runs).toBe(1);
			expect(db.prepare("SELECT status, COUNT(*) AS n FROM dreaming_passes GROUP BY status").all()).toEqual([
				{ status: "failed", n: 1 },
			]);
		} finally {
			worker.stop();
		}
	});

	it("keeps an unrecordable pass failure from becoming an unhandled rejection (#2023)", async () => {
		db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES ('unrecordable-failure', 'default', 'Evidence for a pass that will be interrupted.', 'pi',
			         datetime('now'), datetime('now'), datetime('now'))`,
		).run();
		db.exec(
			`CREATE TRIGGER reject_failure_insert BEFORE INSERT ON dreaming_state
			 WHEN NEW.consecutive_failures > 0
			 BEGIN SELECT RAISE(ABORT, 'owner draining'); END;
			 CREATE TRIGGER reject_failure_update BEFORE UPDATE OF consecutive_failures ON dreaming_state
			 WHEN NEW.consecutive_failures > OLD.consecutive_failures
			 BEGIN SELECT RAISE(ABORT, 'owner draining'); END;`,
		);
		const unhandled: unknown[] = [];
		const onUnhandledRejection = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandledRejection);
		const worker = startDreamingWorker(accessor, defaultCfg({ enabled: false }), agentsDir, "default", {
			executorFactory: () => ({
				async run() {
					throw new Error("pass interrupted");
				},
			}),
		});
		try {
			await worker.triggerAsync("incremental");
			const active = worker.activePass;
			if (active !== null) await active.catch(() => undefined);
			await waitFor(() => !worker.running, 2_000);
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(unhandled).toEqual([]);
			expect(db.prepare("SELECT COUNT(*) AS n FROM dreaming_state WHERE consecutive_failures > 0").get()).toEqual({
				n: 0,
			});
		} finally {
			worker.stop();
			process.off("unhandledRejection", onUnhandledRejection);
		}
	});

	async function scheduledPasses(count: number, reopen: () => void): Promise<string[]> {
		const worker = startDreamingWorker(
			accessor,
			defaultCfg({ tokenThreshold: 1, backfillOnFirstRun: false }),
			agentsDir,
			"default",
			{
				checkIntervalMs: 20,
				executorFactory: (agentId) => ({
					async run(input) {
						reopen();
						const commit = input.tools.find((tool) => tool.name === "memory_head_commit");
						if (commit) await commit.execute("call", { agentId, entries: [] });
						return { summary: "Served one scope" };
					},
				}),
			},
		);
		const passes = (): string[] =>
			(
				db.query("SELECT agent_id, mode FROM dreaming_passes ORDER BY rowid").all() as Array<{
					agent_id: string;
					mode: string;
				}>
			).map((row) => `${row.agent_id}:${row.mode}`);
		try {
			await waitFor(() => passes().length >= count, 3_000);
		} finally {
			worker.stop();
			await worker.activePass?.catch(() => undefined);
		}
		return passes().slice(0, count);
	}

	it("alternates hygiene and content runbooks across sweep checks (#1098)", async () => {
		const seed = db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES (?, 'default', 'New episodic evidence awaiting a content pass.', 'pi', datetime('now'), datetime('now'), datetime('now'))`,
		);
		let sequence = 0;
		seed.run(`sweep-evidence-${sequence++}`);
		const pending = db.prepare(
			`INSERT OR IGNORE INTO dreaming_attention (id, agent_id, kind, subject_ref, details_json)
			 VALUES ('default-hygiene', 'default', 'hygiene', 'entity:husk', '{}')`,
		);
		pending.run();
		expect(
			await scheduledPasses(3, () => {
				db.prepare("UPDATE dreaming_attention SET resolved_at = NULL, resolved_by_pass_id = NULL").run();
				pending.run();
				seed.run(`sweep-evidence-${sequence++}`);
			}),
		).toEqual(["default:incremental-hygiene", "default:incremental-content", "default:incremental-hygiene"]);
	});

	it("reads scheduled attention from the exact compartment", async () => {
		db.exec("INSERT INTO classifications (id,name) VALUES ('cls_secret','Secret')");
		db.exec("INSERT INTO compartments (id,key) VALUES (1,'cls_secret')");
		db.exec("INSERT INTO compartment_members (compartment_id,classification_id) VALUES (1,'cls_secret')");
		db.exec(`INSERT INTO dreaming_attention (id,agent_id,kind,subject_ref,details_json,compartment_id)
		VALUES ('secret-hygiene','default','hygiene','entity:secret','{}',1)`);
		expect(
			await readDreamingScheduleSnapshot(accessor, [
				{ agentId: "default", compartmentId: null },
				{ agentId: "default", compartmentId: 1 },
			]),
		).toEqual([
			expect.objectContaining({ compartmentId: null, hygieneAttention: false }),
			expect.objectContaining({ compartmentId: 1, hygieneAttention: true }),
		]);
	});

	for (const kind of ["surprisal", "review_due"] as const) {
		it(`routes pending ${kind} attention to a content pass without an evidence backlog`, async () => {
			db.prepare(
				`INSERT INTO dreaming_attention (id, agent_id, kind, subject_ref, details_json, priority)
				 VALUES ('content-hint', 'default', ?, 'memory:outlier', '{}', 90)`,
			).run(kind);
			expect(await scheduledPasses(1, () => undefined)).toEqual(["default:incremental-content"]);
		});
	}

	it("seeds deterministic hygiene attention for legacy graph rows", async () => {
		db.prepare(
			`INSERT INTO entities
			 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
			 VALUES ('legacy-husk', 'Legacy Husk', 'legacy husk', 'project', 'default', 5, datetime('now'), datetime('now'))`,
		).run();
		await enqueueDreamingHygieneAttention(accessor, "default");
		expect(db.prepare("SELECT kind, subject_ref FROM dreaming_attention WHERE agent_id = ?").get("default")).toEqual({
			kind: "hygiene",
			subject_ref: "entity:legacy-husk",
		});
	});

	it("runs one universe pass over every agent scope and keeps semantic rows agent-isolated (#946)", async () => {
		const ALPHA = "alpha";
		const BETA = "beta";
		const alphaEvidence = "Alpha is building the Apex platform.";
		const betaEvidence = "Beta is building the Zenith platform.";
		db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES ('summary-alpha', ?, ?, 'pi', datetime('now'), datetime('now'), datetime('now'))`,
		).run(ALPHA, alphaEvidence);
		db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
			 VALUES ('summary-beta', ?, ?, 'pi', datetime('now'), datetime('now'), datetime('now'))`,
		).run(BETA, betaEvidence);
		const seenPrompts: string[] = [];
		const executorFactory = () => ({
			async run(input: {
				prompt: string;
				tools: ReadonlyArray<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }>;
			}) {
				seenPrompts.push(input.prompt);
				const apply = input.tools.find((tool) => tool.name === "apply_ontology_ops");
				if (!apply) throw new Error("Missing apply_ontology_ops");
				await apply.execute("call", {
					agentId: ALPHA,
					operations: [
						{
							operation: "create_entity",
							payload: { name: "Apex", type: "project" },
							reason: "The evidence identifies the project.",
							confidence: 0.9,
							evidence: [
								{
									source_ref: "transcript:summary-alpha",
									source_kind: "transcript",
									source_id: "summary-alpha",
									quote: alphaEvidence,
								},
							],
						},
					],
				});
				await apply.execute("call", {
					agentId: BETA,
					operations: [
						{
							operation: "create_entity",
							payload: { name: "Zenith", type: "project" },
							reason: "The evidence identifies the project.",
							confidence: 0.9,
							evidence: [
								{
									source_ref: "transcript:summary-beta",
									source_kind: "transcript",
									source_id: "summary-beta",
									quote: betaEvidence,
								},
							],
						},
					],
				});
				return { summary: "Consolidated both scopes" };
			},
		});

		const worker = startDreamingWorker(
			accessor,
			defaultCfg({ tokenThreshold: 1, backfillOnFirstRun: true }),
			agentsDir,
			"default",
			{ executorFactory },
		);
		try {
			await worker.trigger("incremental", "default");
			const passes = db
				.prepare("SELECT agent_id, status, mode FROM dreaming_passes ORDER BY created_at")
				.all() as Array<{ agent_id: string; status: string; mode: string }>;
			expect(passes).toEqual([{ agent_id: "default", status: "completed", mode: "incremental" }]);
			expect(seenPrompts).toHaveLength(1);
			expect(seenPrompts[0]).toContain(DEFAULT_DREAMING_POLICIES.combined);
			expect(seenPrompts[0]).toContain("<agent_scopes>");
			expect(seenPrompts[0]).toContain(ALPHA);
			expect(seenPrompts[0]).toContain(BETA);
			const alphaEntities = (
				db
					.prepare("SELECT canonical_name FROM entities WHERE agent_id = ? ORDER BY canonical_name")
					.all(ALPHA) as Array<{
					canonical_name: string;
				}>
			).map((r) => r.canonical_name);
			const betaEntities = (
				db
					.prepare("SELECT canonical_name FROM entities WHERE agent_id = ? ORDER BY canonical_name")
					.all(BETA) as Array<{
					canonical_name: string;
				}>
			).map((r) => r.canonical_name);
			expect(alphaEntities).toEqual(["apex"]);
			expect(betaEntities).toEqual(["zenith"]);
			expect(
				(
					db
						.prepare("SELECT COUNT(*) AS n FROM entities WHERE agent_id = ? AND canonical_name = 'zenith'")
						.get(ALPHA) as {
						n: number;
					}
				).n,
			).toBe(0);
			expect(
				(
					db.prepare("SELECT COUNT(*) AS n FROM entities WHERE agent_id = ? AND canonical_name = 'apex'").get(BETA) as {
						n: number;
					}
				).n,
			).toBe(0);
		} finally {
			worker.stop();
		}
	});
});

describe("dreaming worker async trigger with a real DB owner", () => {
	let fixture: RealOwnerTriggerFixture | null = null;

	beforeEach(async () => {
		fixture = await createRealOwnerTriggerFixture();
	}, 30_000);

	afterEach(async () => {
		if (fixture === null) return;
		await closeRealOwnerTriggerFixture(fixture);
		fixture = null;
	}, 30_000);

	it("arbitrates lease races and source-label guards in the actual DB owner", async () => {
		const current = fixture;
		if (current === null) throw new Error("Missing owner fixture");
		const { maintenance, accessor, owner, dbPath } = current;
		await ownerTransaction(maintenance.owner, "dreaming.test.lease-fixture", [
			ownerRunStatement(`INSERT INTO session_transcripts (session_key,agent_id,content,harness,created_at,updated_at,completed_at)
			VALUES ('race-source','default','Race evidence','pi','now','now','now')`),
			...["a", "b"].map((id) =>
				ownerRunStatement(
					`INSERT INTO dreaming_passes (id,agent_id,mode,status,created_at)
			VALUES (?,'default','incremental','running','now')`,
					[id],
				),
			),
		]);
		const [a, b] = await Promise.all(
			["a", "b"].map((passId) =>
				leaseDreamingEvidence(accessor, {
					agentId: "default",
					passId,
					sourceRefs: ["transcript:race-source"],
					ttlMs: 60_000,
				}),
			),
		);
		expect(Number(a.has("transcript:race-source")) + Number(b.has("transcript:race-source"))).toBe(1);
		await expect(
			leaseDreamingEvidence(accessor, {
				agentId: "default",
				passId: "a",
				sourceRefs: ["transcript:race-source"],
				ttlMs: 60_000,
				compartmentId: 999,
			}),
		).rejects.toThrow("compartment_mismatch");
		expect(
			await recallThroughDbOwner(maintenance.owner, "SELECT COUNT(*) AS n FROM dreaming_evidence_leases", []),
		).toEqual([{ n: 1 }]);
		const pid = owner.health().pid;
		if (pid === null) throw new Error("Missing owner PID");
		if (process.platform === "linux") {
			expect(processHasPathDescriptor(process.pid, dbPath)).toBe(false);
			expect(processHasPathDescriptor(pid, dbPath)).toBe(true);
		}
	});

	it("holds a timed-out scope trigger until owner work settles, then permits a completed pass", async () => {
		const current = fixture;
		if (current === null) throw new Error("real owner trigger fixture was not initialized");
		const { dbPath, maintenance, owner, scopeDelay, worker } = current;
		const ownerPid = owner.health().pid;
		if (ownerPid === null) throw new Error("DB owner did not publish its pid");
		if (process.platform === "linux") {
			expect(processHasPathDescriptor(process.pid, dbPath)).toBe(false);
			expect(processHasPathDescriptor(ownerPid, dbPath)).toBe(true);
		}

		const controlId = await worker.triggerAsync("incremental");
		const controlAttempt = worker.activePass;
		if (controlAttempt !== null) await controlAttempt;
		const controlRows = await recallThroughDbOwner<{ readonly status: string }>(
			maintenance.owner,
			"SELECT status FROM dreaming_passes WHERE id = ?",
			[controlId],
		);
		expect(controlRows).toEqual([{ status: "completed" }]);

		scopeDelay.arm(6_500);
		let triggerSettled = false;
		const triggerOutcome = observeTrigger(worker.triggerAsync("incremental")).then((outcome) => {
			triggerSettled = true;
			return outcome;
		});
		const activeAttempt = worker.activePass;
		await waitFor(() => {
			const blocker = scopeDelay.blocker();
			return blocker !== null && owner.health().activeJobId === blocker.job.id;
		}, 2_000);
		const blocker = scopeDelay.blocker();
		if (blocker === null) throw new Error("scope lookup blocker was not submitted");
		const healthWhileBlocked = owner.health();
		const recallWhileBlocked = recallThroughDbOwner<{ readonly id: string }>(
			maintenance.owner,
			"SELECT id FROM memories WHERE id = ?",
			["owner-recall-fixture"],
			{ deadlineMs: 20_000 },
		);
		const readinessWhileBlocked = maintenance.healthReady({ deadlineMs: 20_000 });
		await new Promise<void>((resolve) => setTimeout(resolve, 5_200));
		const protectedWhileOutstanding =
			!triggerSettled &&
			worker.running &&
			worker.activePass === activeAttempt &&
			owner.health().activeJobId === blocker.job.id;

		await blocker.result;
		const [recallRows, readiness, failedTrigger] = await Promise.all([
			recallWhileBlocked,
			readinessWhileBlocked,
			triggerOutcome,
		]);
		const runningRows = await recallThroughDbOwner<{ readonly id: string }>(
			maintenance.owner,
			"SELECT id FROM dreaming_passes WHERE status = 'running'",
		);
		const releasedAfterSettle = !worker.running && worker.activePass === null;
		const recoveryOutcome = await observeTrigger(worker.triggerAsync("incremental"));
		if (recoveryOutcome.kind === "resolved") {
			const recoveryAttempt = worker.activePass;
			if (recoveryAttempt !== null) await recoveryAttempt;
		}
		const recoveryRows =
			recoveryOutcome.kind === "resolved"
				? await recallThroughDbOwner<{ readonly status: string }>(
						maintenance.owner,
						"SELECT status FROM dreaming_passes WHERE id = ?",
						[recoveryOutcome.passId],
					)
				: [];

		expect(healthWhileBlocked.state).toBe("ready");
		expect(healthWhileBlocked.activeJobId).toBe(blocker.job.id);
		expect(recallRows).toEqual([{ id: "owner-recall-fixture" }]);
		expect(readiness.migrationsOk).toBe(true);
		expect(protectedWhileOutstanding).toBe(true);
		expect(failedTrigger.kind).toBe("rejected");
		if (failedTrigger.kind === "rejected") {
			expect(failedTrigger.error).toBeInstanceOf(DbOwnerDeadlineError);
		}
		expect(releasedAfterSettle).toBe(true);
		expect(runningRows).toEqual([]);
		expect(recoveryOutcome.kind).toBe("resolved");
		expect(recoveryRows).toEqual([{ status: "completed" }]);
	}, 30_000);

	it("finalizes a pass that surfaced more transcripts than the owner admits at once", async () => {
		const initial = fixture;
		if (initial === null) throw new Error("real owner trigger fixture was not initialized");
		await closeRealOwnerTriggerFixture(initial);
		const surfaced: string[] = [];
		fixture = await createRealOwnerTriggerFixture({
			seed: (db) => {
				const insert = db.prepare(
					`INSERT INTO session_transcripts
					 (session_key, agent_id, content, harness, created_at, updated_at, completed_at)
					 VALUES (?, 'default', ?, 'pi', datetime('now'), datetime('now'), datetime('now'))`,
				);
				for (let index = 0; index < 80; index++)
					insert.run(`bulk-session-${index}`, `Bulk session ${index} settled its deployment owner.`);
			},
			executorFactory: () => ({
				async run(input) {
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					if (!search) throw new Error("Missing search_evidence");
					for (let page = 0; page < 10; page++) {
						const result = await search.execute(
							"page",
							{ agentId: "default", limit: 50 },
							undefined,
							undefined,
							{} as never,
						);
						const payload = JSON.parse((result.content[0] as { text: string }).text) as {
							items: Array<{ id: string }>;
							hasMore: boolean;
						};
						surfaced.push(...payload.items.map((item) => item.id));
						if (!payload.hasMore) break;
					}
					return { summary: "Reviewed the bulk sessions" };
				},
			}),
		});
		const { maintenance, worker } = fixture;
		const passId = await worker.triggerAsync("incremental");
		await worker.activePass;
		expect(new Set(surfaced).size).toBe(80);
		expect(
			await recallThroughDbOwner<{ readonly status: string; readonly error: string | null }>(
				maintenance.owner,
				"SELECT status, error FROM dreaming_passes WHERE id = ?",
				[passId],
			),
		).toEqual([{ status: "completed", error: null }]);
	}, 30_000);

	it("holds the trigger fence through a timed-out pass-create commit", async () => {
		const initial = fixture;
		if (initial === null) throw new Error("real owner trigger fixture was not initialized");
		await closeRealOwnerTriggerFixture(initial);
		fixture = await createRealOwnerTriggerFixture({ commitPauseMs: 1_000 });
		const current = fixture;
		const { maintenance, owner, ownerCommitMarker, scopeDelay, worker } = current;
		scopeDelay.limitPassCreate(100);
		let firstSettled = false;
		let secondTrigger: Promise<TriggerOutcome> | null = null;
		let firstOutcome: TriggerOutcome | null = null;
		let secondOutcomeBeforeRelease: TriggerOutcome | null = null;
		let protectedBeforeRelease = false;
		let commitGateObserved = false;
		let triggerSettledBeforeRelease = false;
		let workerRunningBeforeRelease = false;
		let activePassMatchesBeforeRelease = false;
		let ownerAliveBeforeRelease = false;
		let commitWorkSettled = false;
		let passRows: readonly {
			readonly id: string;
			readonly status: string;
		}[] = [];
		const firstTrigger = observeTrigger(worker.triggerAsync("incremental")).then((outcome) => {
			firstSettled = true;
			return outcome;
		});
		const firstAttempt = worker.activePass;
		try {
			await waitFor(() => {
				const jobId = scopeDelay.passCreateJobId();
				return (
					jobId !== null &&
					existsSync(ownerCommitMarker) &&
					readFileSync(ownerCommitMarker, "utf8").includes("waiting") &&
					owner.health().activeJobId === jobId
				);
			}, 5_000);
			commitGateObserved = readFileSync(ownerCommitMarker, "utf8").includes("waiting");
			await new Promise<void>((resolve) => setTimeout(resolve, 250));
			triggerSettledBeforeRelease = firstSettled;
			workerRunningBeforeRelease = worker.running;
			activePassMatchesBeforeRelease = worker.activePass === firstAttempt;
			ownerAliveBeforeRelease = owner.health().state === "ready";
			protectedBeforeRelease =
				!triggerSettledBeforeRelease &&
				workerRunningBeforeRelease &&
				activePassMatchesBeforeRelease &&
				ownerAliveBeforeRelease &&
				commitGateObserved;
			secondTrigger = observeTrigger(worker.triggerAsync("incremental"));
			secondOutcomeBeforeRelease = await Promise.race([
				secondTrigger,
				new Promise<null>((resolve) => setTimeout(() => resolve(null), 50)),
			]);
		} finally {
			firstOutcome = await firstTrigger;
			if (secondTrigger !== null) await secondTrigger;
			await waitFor(() => readFileSync(ownerCommitMarker, "utf8").includes("completed"), 5_000);
			commitWorkSettled = true;
			await worker.activePass?.catch(() => {});
			passRows = await recallThroughDbOwner<{
				readonly id: string;
				readonly status: string;
			}>(maintenance.owner, "SELECT id, status FROM dreaming_passes ORDER BY created_at, id");
		}
		const createdRows = passRows;
		expect({
			commitWorkSettled,
			protectedBeforeRelease,
			commitGateObserved,
			triggerSettledBeforeRelease,
			workerRunningBeforeRelease,
			activePassMatchesBeforeRelease,
			ownerAliveBeforeRelease,
			secondOutcomeBeforeRelease: secondOutcomeBeforeRelease?.kind,
			secondOutcomeError:
				secondOutcomeBeforeRelease?.kind === "rejected"
					? secondOutcomeBeforeRelease.error instanceof Error
						? secondOutcomeBeforeRelease.error.name
						: String(secondOutcomeBeforeRelease.error)
					: null,
			firstOutcome: firstOutcome?.kind,
			newPassCount: createdRows.length,
			runningPassCount: createdRows.filter((row) => row.status === "running").length,
			createdPassStatus: createdRows[0]?.status,
			passId: createdRows[0]?.id,
		}).toMatchObject({
			commitWorkSettled: true,
			protectedBeforeRelease: true,
			commitGateObserved: true,
			triggerSettledBeforeRelease: false,
			workerRunningBeforeRelease: true,
			activePassMatchesBeforeRelease: true,
			ownerAliveBeforeRelease: true,
			secondOutcomeBeforeRelease: "rejected",
			secondOutcomeError: "AlreadyRunningError",
			firstOutcome: "resolved",
			newPassCount: 1,
			runningPassCount: 0,
			createdPassStatus: "completed",
			passId: expect.any(String),
		});
	}, 30_000);

	it("returns an acknowledged pass without a reconciliation read", async () => {
		const current = fixture;
		if (current === null) throw new Error("real owner trigger fixture was not initialized");
		const { maintenance, owner, scopeDelay, worker } = current;
		scopeDelay.delayPassCreateReconcile(100, 500);
		const firstOutcomePromise = observeTrigger(worker.triggerAsync("incremental"));
		await waitFor(() => {
			const blocker = scopeDelay.blocker();
			return (
				scopeDelay.passCreateResult() === "resolved" &&
				blocker !== null &&
				owner.health().activeJobId === blocker.job.id
			);
		}, 5_000);
		const firstOutcome = await firstOutcomePromise;
		const firstPassCreateResults = scopeDelay.passCreateResults();
		const firstPassCreateIds = scopeDelay.passCreateIds();
		const firstReconcileSubmitted = scopeDelay.passCreateReconcileJobId() !== null;
		await worker.activePass?.catch(() => {});
		const firstRows = await recallThroughDbOwner<{ readonly id: string; readonly status: string }>(
			maintenance.owner,
			"SELECT id, status FROM dreaming_passes ORDER BY created_at, id",
		);

		const secondOutcome = await observeTrigger(worker.triggerAsync("incremental"));
		await worker.activePass?.catch(() => {});
		const allRows = await recallThroughDbOwner<{ readonly id: string; readonly status: string }>(
			maintenance.owner,
			"SELECT id, status FROM dreaming_passes ORDER BY created_at, id",
		);

		expect({
			passCreateResults: firstPassCreateResults,
			passCreateIds: firstPassCreateIds,
			reconcileSubmitted: firstReconcileSubmitted,
			firstOutcome: firstOutcome.kind,
			firstPassStatuses: firstRows.map((row) => row.status),
			secondOutcome: secondOutcome.kind,
			passCount: allRows.length,
			runningPassCount: allRows.filter((row) => row.status === "running").length,
			passIdsAreDistinct: allRows.length === 2 && allRows[0]?.id !== allRows[1]?.id,
		}).toMatchObject({
			passCreateResults: ["resolved"],
			passCreateIds: [expect.any(String)],
			reconcileSubmitted: false,
			firstOutcome: "resolved",
			firstPassStatuses: [expect.not.stringContaining("running")],
			secondOutcome: "resolved",
			passCount: 2,
			runningPassCount: 0,
			passIdsAreDistinct: true,
		});
	}, 30_000);

	it("keeps a late-committed pass owned when its reconciliation read times out", async () => {
		const initial = fixture;
		if (initial === null) throw new Error("real owner trigger fixture was not initialized");
		await closeRealOwnerTriggerFixture(initial);
		fixture = await createRealOwnerTriggerFixture({ commitPauseMs: 1_000 });
		const current = fixture;
		const { maintenance, owner, ownerCommitMarker, scopeDelay, worker } = current;
		scopeDelay.limitPassCreate(100);
		scopeDelay.delayPassCreateReconcile(100, 500);
		const firstOutcomePromise = observeTrigger(worker.triggerAsync("incremental"));
		await waitFor(() => {
			const blocker = scopeDelay.blocker();
			return (
				blocker !== null &&
				scopeDelay.passCreateReconcileJobId() !== null &&
				owner.health().activeJobId === blocker.job.id &&
				existsSync(ownerCommitMarker) &&
				readFileSync(ownerCommitMarker, "utf8").includes("completed")
			);
		}, 10_000);
		const firstOutcome = await firstOutcomePromise;
		const firstPassCreateResults = scopeDelay.passCreateResults();
		const firstPassCreateIds = scopeDelay.passCreateIds();
		const firstReconcileSubmitted = scopeDelay.passCreateReconcileJobId() !== null;
		await worker.activePass?.catch(() => {});
		const firstRows = await recallThroughDbOwner<{ readonly id: string; readonly status: string }>(
			maintenance.owner,
			"SELECT id, status FROM dreaming_passes ORDER BY created_at, id",
		);

		const secondOutcome = await observeTrigger(worker.triggerAsync("incremental"));
		await worker.activePass?.catch(() => {});
		const allRows = await recallThroughDbOwner<{ readonly id: string; readonly status: string }>(
			maintenance.owner,
			"SELECT id, status FROM dreaming_passes ORDER BY created_at, id",
		);

		expect({
			passCreateResults: firstPassCreateResults,
			passCreateIds: firstPassCreateIds,
			passCreateIdsAreSame:
				firstPassCreateIds.length === 2 && firstPassCreateIds.every((id) => id === firstPassCreateIds[0]),
			reconcileSubmitted: firstReconcileSubmitted,
			commitCompleted: existsSync(ownerCommitMarker) && readFileSync(ownerCommitMarker, "utf8").includes("completed"),
			firstOutcome: firstOutcome.kind,
			firstPassStatuses: firstRows.map((row) => row.status),
			secondOutcome: secondOutcome.kind,
			passCount: allRows.length,
			runningPassCount: allRows.filter((row) => row.status === "running").length,
			passIdsAreDistinct: allRows.length === 2 && allRows[0]?.id !== allRows[1]?.id,
		}).toMatchObject({
			passCreateResults: ["rejected", "resolved"],
			passCreateIds: [expect.any(String), expect.any(String)],
			passCreateIdsAreSame: true,
			commitCompleted: true,
			firstOutcome: "resolved",
			firstPassStatuses: [expect.not.stringContaining("running")],
			secondOutcome: "resolved",
			passCount: 2,
			runningPassCount: 0,
			passIdsAreDistinct: true,
		});
	}, 30_000);

	it("reconciles a committed pass by pass ID after the owner exits before the trigger sees its result", async () => {
		if (process.platform === "win32") return;
		const initial = fixture;
		if (initial === null) throw new Error("real owner trigger fixture was not initialized");
		await closeRealOwnerTriggerFixture(initial);
		fixture = await createRealOwnerTriggerFixture({ commitResultPauseMs: 30_000 });
		const current = fixture;
		const { maintenance, owner, ownerCommitMarker, ownerCommitResultGate, scopeDelay, worker } = current;
		writeFileSync(ownerCommitResultGate, "pause-next-committed-result\n");
		const triggerOutcomePromise = observeTrigger(worker.triggerAsync("incremental"));
		const activeAttempt = worker.activePass;
		await waitFor(
			() => existsSync(ownerCommitMarker) && readFileSync(ownerCommitMarker, "utf8").includes("result-wait"),
			10_000,
		);
		const ownerPid = owner.health().pid;
		if (ownerPid === null) throw new Error("DB owner did not publish its pid");
		const passCreateJobId = scopeDelay.passCreateJobId();
		const protectedWhileResultHeld =
			worker.running &&
			worker.activePass === activeAttempt &&
			passCreateJobId !== null &&
			owner.health().activeJobId === passCreateJobId;
		const duplicateTrigger = await observeTrigger(worker.triggerAsync("incremental"));
		const generationBeforeRetirement = owner.health().generation;
		process.kill(ownerPid, "SIGKILL");
		await waitFor(
			() => owner.health().state === "ready" && owner.health().generation > generationBeforeRetirement,
			10_000,
		);
		const triggerOutcome = await triggerOutcomePromise;
		await activeAttempt?.catch(() => {});
		const ownerRecovered = owner.health().state === "ready" && owner.health().pid !== ownerPid;
		const passRows = await recallThroughDbOwner<{
			readonly id: string;
			readonly status: string;
		}>(maintenance.owner, "SELECT id, status FROM dreaming_passes ORDER BY created_at, id");
		const nextTriggerOutcome = await observeTrigger(worker.triggerAsync("incremental"));
		await worker.activePass?.catch(() => {});
		const settledPassRows = await recallThroughDbOwner<{
			readonly id: string;
			readonly status: string;
		}>(maintenance.owner, "SELECT id, status FROM dreaming_passes ORDER BY created_at, id");

		expect(protectedWhileResultHeld).toBe(true);
		expect(duplicateTrigger.kind).toBe("rejected");
		if (duplicateTrigger.kind === "rejected") expect(duplicateTrigger.error).toBeInstanceOf(AlreadyRunningError);
		expect(triggerOutcome.kind).toBe("resolved");
		expect(ownerRecovered).toBe(true);
		expect(owner.health().generation).toBeGreaterThan(generationBeforeRetirement);
		expect(passRows).toHaveLength(1);
		expect(passRows[0]).toMatchObject({ status: "completed" });
		if (triggerOutcome.kind === "resolved") expect(passRows[0]?.id).toBe(triggerOutcome.passId);
		expect(nextTriggerOutcome.kind).toBe("resolved");
		expect(settledPassRows).toHaveLength(2);
		expect(settledPassRows.every((row) => row.status === "completed")).toBe(true);
		if (triggerOutcome.kind === "resolved" && nextTriggerOutcome.kind === "resolved") {
			expect(triggerOutcome.passId).not.toBe(nextTriggerOutcome.passId);
		}
	}, 30_000);

	it("releases the deadline fence after owner retirement and completes the next pass after restart", async () => {
		if (process.platform === "win32") return;
		const current = fixture;
		if (current === null) throw new Error("real owner trigger fixture was not initialized");
		const { maintenance, owner, scopeDelay, worker } = current;
		const controlId = await worker.triggerAsync("incremental");
		const controlAttempt = worker.activePass;
		if (controlAttempt !== null) await controlAttempt;
		const controlRows = await recallThroughDbOwner<{ readonly status: string }>(
			maintenance.owner,
			"SELECT status FROM dreaming_passes WHERE id = ?",
			[controlId],
		);
		expect(controlRows).toEqual([{ status: "completed" }]);

		const generationBeforeRetirement = owner.health().generation;
		scopeDelay.arm(60_000);
		let triggerSettled = false;
		const triggerOutcome = observeTrigger(worker.triggerAsync("incremental")).then((outcome) => {
			triggerSettled = true;
			return outcome;
		});
		const activeAttempt = worker.activePass;
		await waitFor(() => {
			const blocker = scopeDelay.blocker();
			return blocker !== null && owner.health().activeJobId === blocker.job.id;
		}, 2_000);
		const blocker = scopeDelay.blocker();
		if (blocker === null) throw new Error("scope lookup blocker was not submitted");
		const blockerOutcome = blocker.result.then(
			(value) => ({ kind: "resolved" as const, value }),
			(error: unknown) => ({ kind: "rejected" as const, error }),
		);
		const ownerPid = owner.health().pid;
		if (ownerPid === null) throw new Error("DB owner did not publish its pid");
		await new Promise<void>((resolve) => setTimeout(resolve, 5_200));
		const protectedBeforeRetirement =
			!triggerSettled &&
			worker.running &&
			worker.activePass === activeAttempt &&
			owner.health().activeJobId === blocker.job.id;

		process.kill(ownerPid, "SIGKILL");
		await waitFor(() => owner.health().state === "dead", 5_000);
		const retiredBlocker = await blockerOutcome;
		const failedTrigger = await triggerOutcome;
		const releasedAfterRetirement = !worker.running && worker.activePass === null;
		const recoveryOutcome = await observeTrigger(worker.triggerAsync("incremental"));
		if (recoveryOutcome.kind === "resolved") {
			const recoveryAttempt = worker.activePass;
			if (recoveryAttempt !== null) await recoveryAttempt;
		}
		if (owner.health().state === "dead") await owner.start();
		const passRows = await recallThroughDbOwner<{
			readonly id: string;
			readonly status: string;
		}>(maintenance.owner, "SELECT id, status FROM dreaming_passes ORDER BY created_at, id");
		const runningRows = passRows.filter((row) => row.status === "running");
		const recoveredRows =
			recoveryOutcome.kind === "resolved" ? passRows.filter((row) => row.id === recoveryOutcome.passId) : [];

		expect(protectedBeforeRetirement).toBe(true);
		expect(retiredBlocker.kind).toBe("rejected");
		if (retiredBlocker.kind === "rejected") {
			expect(retiredBlocker.error).toBeInstanceOf(DbOwnerDiedError);
		}
		expect(failedTrigger.kind).toBe("rejected");
		if (failedTrigger.kind === "rejected") {
			expect(failedTrigger.error).toBeInstanceOf(DbOwnerDeadlineError);
		}
		expect(releasedAfterRetirement).toBe(true);
		expect(owner.health().generation).toBeGreaterThan(generationBeforeRetirement);
		expect(runningRows).toEqual([]);
		expect(recoveryOutcome.kind).toBe("resolved");
		expect(recoveredRows).toEqual([{ id: expect.any(String), status: "completed" }]);
	}, 30_000);
});

describe("shared Dreaming scope partitioning", () => {
	it("fans out deep scope work within the per-scope allowance and token budget", () => {
		expect(partitionDreamingScopes([{ scope: "alice", tokens: 100_000, passes: 3 }], 4, 120_000)).toEqual([
			["alice"],
			["alice"],
			["alice"],
		]);
		expect(partitionDreamingScopes([{ scope: "alice", tokens: 100_000, passes: 0 }], 4, 120_000)).toEqual([]);
	});
});
