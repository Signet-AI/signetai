import { after, afterEach, before, describe, test } from "node:test";
import { verifyImportReplay } from "./import-replay-fixture.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, coreOperationMutates } from "@signet/core-binding";
import { agentFixtures } from "./ordering-agent-fixtures";
import { captureFixtures } from "./ordering-capture-fixtures";
import type { Context, Fixtures } from "./ordering-domain-fixtures";
import { headFixtures } from "./ordering-head-fixtures";
import { jobFixtures } from "./ordering-job-fixtures";
import { memoryFixtures } from "./ordering-memory-fixtures";
import { ontologyFixtures } from "./ordering-ontology-fixtures";

const directories: string[] = [];
const handles: ReturnType<typeof open>[] = [];
const schemaDirectory = mkdtempSync(join(tmpdir(), "core-ordering-schema-"));
const schemaPath = join(schemaDirectory, "template.db");
before(() => {
	const schema = open(schemaPath, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z" });
	schema.close();
});
after(() => rmSync(schemaDirectory, { recursive: true, force: true }));

function workspace(): string {
	const directory = mkdtempSync(join(tmpdir(), "core-ordering-"));
	directories.push(directory);
	const path = join(directory, "signet.db");
	copyFileSync(schemaPath, path);
	return path;
}

function owner(path: string): ReturnType<typeof open> {
	const handle = open(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z", lock: "external" });
	handles.push(handle);
	return handle;
}

function job(id: string, lane = "write", workloadClass = "foreground", deadlineAt = 60_000, metadataRead = false) {
	return { id, lane, workloadClass, enqueuedAt: 0, deadlineAt, estimatedWorkUnits: 1, metadataRead };
}

function mutate(
	handle: ReturnType<typeof open>,
	op: string,
	requestId: string,
	payload: Readonly<Record<string, unknown>>,
) {
	return handle.call<unknown>(op, { op, requestId, ...payload }, requestId);
}

function replay(
	handle: ReturnType<typeof open>,
	op: string,
	requestId: string,
	payload: Readonly<Record<string, unknown>>,
) {
	const first = mutate(handle, op, requestId, payload);
	assert.deepEqual(mutate(handle, op, requestId, payload), first);
	return first;
}

function next(handle: ReturnType<typeof open>, now: number) {
	return handle.call<unknown>("queue.next_runnable", { op: "queue.next_runnable", now });
}

afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.close();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("workspace ordering through the native binding", () => {
	test("read operations reuse query-only snapshots but reject open writable transactions", () => {
		const handle = owner(workspace());
		const db = handle.connection();
		const payload = {
			scope: {
				kind: "workspaceBackup",
				principal: { kind: "workspaceMaintenance", operatorId: "nested-read", local: true },
			},
			includeMemoryCount: true,
		};
		db.exec("PRAGMA query_only=ON; BEGIN");
		try {
			assert.equal(handle.call<{ memoryCount: number }>("offline.inspect", payload).memoryCount, 0);
			assert.equal(db.inTransaction, true);
		} finally {
			db.exec("ROLLBACK; PRAGMA query_only=OFF");
		}
		db.exec("BEGIN");
		try {
			assert.throws(() => handle.call("offline.inspect", payload), /nested core transaction/);
			assert.equal(db.inTransaction, true);
		} finally {
			db.exec("ROLLBACK");
		}
	});
	test("handoff fences old writes and replay but preserves fresh reads", () => {
		const path = workspace();
		const first = owner(path);
		replay(first, "queue.admit", "before-handoff", { generation: String(first.epoch), now: 1000, job: job("before") });
		const second = owner(path);
		assert.ok(second.epoch > first.epoch);
		assert.throws(
			() => mutate(first, "queue.admit", "old-write", { generation: String(first.epoch), now: 1000, job: job("old") }),
			/stale.*epoch/i,
		);
		assert.throws(
			() =>
				mutate(first, "queue.admit", "before-handoff", {
					generation: String(first.epoch),
					now: 1000,
					job: job("before"),
				}),
			/stale.*epoch/i,
		);
		assert.deepEqual(first.connection().prepare("SELECT epoch FROM core_owner WHERE id=1").get(), {
			epoch: second.epoch,
		});
	});

	test("every queue mutation replays its durable result once", () => {
		const handle = owner(workspace());
		assert.deepEqual(
			replay(handle, "queue.admit", "admit", { generation: String(handle.epoch), now: 1000, job: job("write") }),
			{ type: "admission", value: { status: "admitted" } },
		);
		assert.deepEqual(replay(handle, "queue.start", "start", { now: 1000, jobId: "write" }), {
			type: "effects",
			value: [{ type: "started", jobId: "write" }],
		});
		replay(handle, "queue.set_deadlines", "deadlines", {
			now: 1000,
			jobId: "write",
			deadlines: { softDeadlineAt: 61_000, hardDeadlineAt: 62_000 },
		});
		replay(handle, "queue.cancel", "cancel", { now: 1001, jobId: "write" });
		assert.deepEqual(
			replay(handle, "queue.complete", "complete", {
				now: 1002,
				jobId: "write",
				completion: { committed: true, failed: false, cancelled: false },
			}),
			{
				type: "effects",
				value: [{ type: "finished", jobId: "write", outcome: "completed", committed: true }],
			},
		);
		replay(handle, "queue.expire", "expire", { now: 1003 });
		replay(handle, "queue.set_write_blocked", "block", { now: 1003, blocked: true });
		replay(handle, "queue.begin_drain", "drain", { now: 1003 });
		replay(handle, "queue.owner_died", "death", { now: 1003 });
		assert.deepEqual(handle.connection().prepare("SELECT count(*) AS n FROM core_request_results").get(), { n: 9 });
		assert.throws(
			() => mutate(handle, "queue.cancel", "admit", { now: 1003, jobId: "write" }),
			/request id.*operation/i,
		);
		assert.deepEqual(handle.connection().prepare("SELECT count(*) AS n FROM core_request_results").get(), { n: 9 });
	});

	test("metadata priority is bounded and maintenance gets a turn", () => {
		const handle = owner(workspace());
		mutate(handle, "queue.admit", "corpus", {
			generation: String(handle.epoch),
			now: 1000,
			job: job("corpus", "read"),
		});
		mutate(handle, "queue.admit", "maintenance", {
			generation: String(handle.epoch),
			now: 1000,
			job: job("maintenance", "verify", "maintenance", 900_000),
		});
		for (let index = 0; index < 32; index++) {
			mutate(handle, "queue.admit", `metadata-${index}`, {
				generation: String(handle.epoch),
				now: 1000,
				job: job(`metadata-${index}`, "read", "foreground", 60_000, true),
			});
		}
		for (let index = 0; index < 32; index++) {
			const id = index === 8 ? "corpus" : `metadata-${index < 8 ? index : index - 1}`;
			assert.deepEqual(next(handle, 1000), {
				type: "runnable",
				value: job(id, "read", "foreground", 60_000, id !== "corpus"),
			});
			mutate(handle, "queue.start", `start-${id}`, { now: 1000, jobId: id });
			mutate(handle, "queue.complete", `complete-${id}`, {
				now: 1000,
				jobId: id,
				completion: { committed: false, failed: false, cancelled: false },
			});
		}
		assert.deepEqual(next(handle, 1000), {
			type: "runnable",
			value: job("maintenance", "verify", "maintenance", 900_000),
		});
	});

	test("deadline races preserve durable outcomes and reject late completions", () => {
		for (const scenario of [
			{ lane: "read", committed: false, outcome: "timed_out", callerTimeout: false },
			{ lane: "read", committed: true, outcome: "completed", callerTimeout: true },
			{ lane: "write", committed: false, outcome: "completed", callerTimeout: false },
		] as const) {
			const handle = owner(workspace());
			mutate(handle, "queue.admit", "admit", {
				generation: String(handle.epoch),
				now: 1000,
				job: job("late", scenario.lane, "foreground", 2000),
			});
			mutate(handle, "queue.start", "start", { now: 1000, jobId: "late" });
			assert.deepEqual(
				mutate(handle, "queue.complete", "complete", {
					now: 2000,
					jobId: "late",
					completion: { committed: scenario.committed, failed: false, cancelled: false },
				}),
				{
					type: "effects",
					value: [
						...(scenario.callerTimeout ? [{ type: "caller_timed_out", jobId: "late" }] : []),
						{ type: "finished", jobId: "late", outcome: scenario.outcome, committed: scenario.committed },
					],
				},
			);
		}
		const handle = owner(workspace());
		mutate(handle, "queue.admit", "admit", {
			generation: String(handle.epoch),
			now: 1000,
			job: job("hard", "write", "foreground", 2000),
		});
		mutate(handle, "queue.start", "start", { now: 1000, jobId: "hard" });
		assert.deepEqual(mutate(handle, "queue.expire", "soft", { now: 2000 }), {
			type: "effects",
			value: [{ type: "caller_timed_out", jobId: "hard" }],
		});
		assert.deepEqual(mutate(handle, "queue.expire", "hard", { now: 3000 }), {
			type: "effects",
			value: [
				{ type: "retire_owner", jobId: "hard" },
				{ type: "finished", jobId: "hard", outcome: "owner_died", committed: null },
			],
		});
		assert.throws(
			() =>
				mutate(handle, "queue.complete", "late", {
					now: 3001,
					jobId: "hard",
					completion: { committed: false, failed: false, cancelled: false },
				}),
			/not active/,
		);
	});

	test("queued cancellation retains admission until cleanup and ends once", () => {
		const handle = owner(workspace());
		for (let index = 0; index < 64; index++)
			mutate(handle, "queue.admit", `admit-${index}`, {
				generation: String(handle.epoch),
				now: 1000,
				job: job(`job-${index}`),
			});
		mutate(handle, "queue.cancel", "cancel", { now: 1001, jobId: "job-0" });
		assert.deepEqual(
			mutate(handle, "queue.admit", "full", { generation: String(handle.epoch), now: 1001, job: job("overflow") }),
			{ type: "admission", value: { status: "rejected", reason: "queue_full" } },
		);
		assert.deepEqual(mutate(handle, "queue.start", "cancelled-start", { now: 1002, jobId: "job-0" }), {
			type: "effects",
			value: [
				{ type: "started", jobId: "job-0" },
				{ type: "finished", jobId: "job-0", outcome: "cancelled", committed: false },
			],
		});
		assert.throws(
			() =>
				mutate(handle, "queue.complete", "late-complete", {
					now: 1003,
					jobId: "job-0",
					completion: { committed: false, failed: false, cancelled: false },
				}),
			/not active/,
		);
	});
});

test("dispatcher mutations replay once and bind receipts to payload identity", () => {
	const handle = owner(workspace());
	const db = handle.connection();
	db.exec(
		"INSERT INTO classifications(id,name,created_at,updated_at) VALUES('test','Test','fixed','fixed'); INSERT INTO compartments(id,key,created_at) VALUES(1,'test','fixed'); INSERT INTO compartment_members VALUES(1,'test'); DROP TABLE IF EXISTS vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3] distance_metric=cosine)",
	);
	const offlineMemory = "replay-memory-seed";
	const seedTime = "2026-12-09T00:00:00.000Z";
	handle.call(
		"offline_store.addMemory",
		{
			id: offlineMemory,
			requestId: offlineMemory,
			now: seedTime,
			input: {
				memory: {
					type: "fact",
					content: "replay fixture",
					confidence: 1,
					updatedBy: "fixture",
					tags: [],
					vectorClock: {},
					manualOverride: false,
				},
				identity: { agentId: "fixture", authorUserId: null },
			},
		},
		offlineMemory,
	);
	for (const [id, jobType, status] of [
		["replay-job-seed", "complete-fixture", "pending"],
		["replay-lease-seed", "lease-fixture", "pending"],
		["replay-dead-seed", "dead-fixture", "dead"],
	]) {
		handle.call(
			"offline_store.enqueueJob",
			{
				id,
				requestId: id,
				now: seedTime,
				input: { memoryId: offlineMemory, jobType, status, maxAttempts: 1 },
			},
			id,
		);
	}
	const operations = handle.call<readonly { readonly name: string; readonly mutating: boolean }[]>("operations", {});
	const fixtureContext: Context = { handle, now: seedTime, memory: offlineMemory };
	const fixtures: Fixtures = {
		...agentFixtures(fixtureContext),
		...memoryFixtures(fixtureContext),
		...captureFixtures(fixtureContext),
		...headFixtures(fixtureContext),
		...jobFixtures(fixtureContext),
		...ontologyFixtures(fixtureContext),
		"offline_store.addMemory": () => ({
			input: {
				memory: {
					type: "fact",
					content: "durable replay",
					confidence: 1,
					updatedBy: "fixture",
					tags: [],
					vectorClock: {},
					manualOverride: false,
				},
				identity: { agentId: "fixture", authorUserId: null },
			},
		}),
		"offline_store.addHistoryEvent": () => ({
			input: { memoryId: offlineMemory, event: "created", changedBy: "fixture" },
		}),
		"offline_store.enqueueJob": () => ({
			input: { memoryId: offlineMemory, jobType: "fixture", status: "pending", maxAttempts: 1 },
		}),
		"offline_store.leaseJob": () => ({ input: { jobType: "lease-fixture" } }),
		"offline_store.completeJob": () => ({ input: { id: "replay-job-seed", result: "done" } }),
		"offline_store.failJob": () => ({ input: { id: "replay-job-seed", error: "failed" } }),
		"offline_store.requeueDead": () => ({ input: {} }),
		"queue.admit": () => ({ generation: String(handle.epoch), now: 1000, job: job("replay-admit") }),
		"queue.start": () => ({ now: 1000, jobId: "replay-admit" }),
		"queue.cancel": () => ({ now: 1001, jobId: "replay-admit" }),
		"queue.complete": () => ({
			now: 1002,
			jobId: "replay-admit",
			completion: { committed: true, failed: false, cancelled: false },
		}),
		"queue.expire": () => ({ now: 1003 }),
		"queue.owner_died": () => ({ now: 1003 }),
		"queue.set_write_blocked": () => ({ now: 1003, blocked: true }),
		"queue.set_deadlines": () => ({
			now: 1000,
			jobId: "replay-admit",
			deadlines: { softDeadlineAt: 61000, hardDeadlineAt: 62000 },
		}),
		"queue.begin_drain": () => ({ now: 1003 }),
		"integrity.step": () => {
			db.exec(
				"CREATE TABLE IF NOT EXISTS db_integrity_checkpoints(checkpoint_key TEXT PRIMARY KEY,cursor TEXT NOT NULL DEFAULT '',checked_tables INTEGER NOT NULL DEFAULT 0,failed_tables INTEGER NOT NULL DEFAULT 0,pages_checked INTEGER NOT NULL DEFAULT 0,bytes_checked INTEGER NOT NULL DEFAULT 0,attempt_count INTEGER NOT NULL DEFAULT 0,skipped_objects INTEGER NOT NULL DEFAULT 0,scanned_objects INTEGER NOT NULL DEFAULT 0,object_cursor TEXT NOT NULL DEFAULT '',object_rowid INTEGER,schema_version INTEGER NOT NULL DEFAULT -1,status TEXT NOT NULL DEFAULT 'running',updated_at TEXT NOT NULL)",
			);
			const principal = { kind: "workspaceMaintenance", operatorId: "ordering.test", local: true };
			return {
				principal,
				checkpointKey: "ordering.scan",
				scope: { kind: "workspaceBackup", principal },
				limits: { maxRows: 100_000, maxBytes: 1024 * 1024 * 1024, maxWorkUnits: 100_000, deadlineMs: 30_000 },
			};
		},
		"integrity.checkpointAttempt": () => ({
			principal: { kind: "workspaceMaintenance", operatorId: "ordering.test", local: true },
			checkpointKey: "ordering.verify",
			expectedStatus: "running",
		}),
		"integrity.checkpointTerminal": () => ({
			principal: { kind: "workspaceMaintenance", operatorId: "ordering.test", local: true },
			checkpointKey: "ordering.verify",
			expectedStatus: "running",
			status: "complete",
		}),
		"integrity.checkpointResolveParked": () => {
			db.exec(
				"CREATE TABLE IF NOT EXISTS db_integrity_checkpoints(checkpoint_key TEXT PRIMARY KEY,cursor TEXT NOT NULL DEFAULT '',checked_tables INTEGER NOT NULL DEFAULT 0,failed_tables INTEGER NOT NULL DEFAULT 0,pages_checked INTEGER NOT NULL DEFAULT 0,bytes_checked INTEGER NOT NULL DEFAULT 0,attempt_count INTEGER NOT NULL DEFAULT 0,skipped_objects INTEGER NOT NULL DEFAULT 0,scanned_objects INTEGER NOT NULL DEFAULT 0,object_cursor TEXT NOT NULL DEFAULT '',object_rowid INTEGER,schema_version INTEGER NOT NULL DEFAULT -1,status TEXT NOT NULL DEFAULT 'running',updated_at TEXT NOT NULL); INSERT OR REPLACE INTO db_integrity_checkpoints(checkpoint_key,status,attempt_count,schema_version,updated_at) VALUES('database.migration-verify:ordering.db.bak-v1-1','degraded:integrity-unverified',8,(SELECT schema_version FROM pragma_schema_version),'fixed')",
			);
			const principal = { kind: "workspaceMaintenance", operatorId: "ordering.test", local: true };
			return {
				principal,
				checkpointKey: "database.migration-verify:ordering.db.bak-v1-1",
				actor: "ordering.test",
				reason: "Resolve parked fixture",
				budget: { maxRows: 100_000, maxBytes: 1024 * 1024 * 1024, maxWorkUnits: 100_000, deadlineMs: 30_000 },
			};
		},
		"integrity.fullCheck": () => ({
			principal: { kind: "workspaceMaintenance", operatorId: "ordering.test", local: true },
			actor: "ordering.test",
			reason: "Full check fixture",
			budget: { maxRows: 100_000, maxBytes: 1024 * 1024 * 1024, maxWorkUnits: 100_000, deadlineMs: 30_000 },
		}),
		"integrity.telemetryRepair": () => {
			db.exec(
				"INSERT INTO telemetry_events(id,event,timestamp,properties,created_at) VALUES('ordering-mismatch','event','timestamp','{}','fixed'); CREATE INDEX ordering_telemetry_mismatch ON telemetry_events(event); PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql='CREATE INDEX ordering_telemetry_mismatch ON telemetry_events(timestamp)' WHERE name='ordering_telemetry_mismatch'; PRAGMA writable_schema=RESET",
			);
			const principal = { kind: "workspaceMaintenance", operatorId: "ordering.test", local: true };
			return {
				principal,
				actor: "ordering.test",
				reason: "Repair telemetry fixture",
				expectedSchemaVersion: db.query("PRAGMA schema_version").get<{ schema_version: number }>()?.schema_version,
				expectedCheck: handle.call("integrity.check", {
					principal,
					mode: "table",
					table: "telemetry_events",
					budget: { maxRows: 100_000, maxBytes: 1024 * 1024 * 1024, maxWorkUnits: 100_000, deadlineMs: 30_000 },
				}),
			};
		},
		"recovery.startupStep": () => ({
			principal: { kind: "workspaceMaintenance", operatorId: "replay-fixture", local: true },
			recoveryEpoch: handle.epoch,
			phase: "jobs",
			limit: 1000,
		}),
		"telemetry.cliEnqueue": () => ({
			principal: { kind: "workspaceMaintenance", operatorId: "replay", local: true },
			installCandidateId: "replay-install",
			event: { id: "replay-cli", event: "command.invoked", timestamp: seedTime, properties: { command: "status" } },
			maxPending: 5000,
		}),
		"telemetry.cliClaim": () => ({
			installCandidateId: "replay-install",
			principal: { kind: "workspaceMaintenance", operatorId: "replay", local: true },
			token: "replay-claim",
			staleBefore: "2026-12-08T00:00:00.000Z",
			limit: 500,
		}),
		"telemetry.cliFinish": () => ({
			principal: { kind: "workspaceMaintenance", operatorId: "replay", local: true },
			token: "replay-claim",
			outcome: "sent",
		}),
		"offline.importChunk": () => ({}),
		"offline.importCommit": () => ({}),
		"offline.importLogChunk": () => ({
			principal: { kind: "workspaceMaintenance", operatorId: "ordering", local: true },
			agentId: "fixture",
			authorUserId: "ordering",
			file: "2026-12-08.md",
			date: "2026-12-08",
			text: "durable log replay",
			sourceHash: "a".repeat(64),
			chunkOrdinal: 0,
		}),
		"index.admissionRepairStep": () => ({
			scope: {
				kind: "workspaceBackup",
				principal: { kind: "workspaceMaintenance", operatorId: "ordering-vector", local: true },
			},
			projection: "vec_embeddings",
			store: "embeddings",
			budget: { maxRows: 100, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 },
		}),
		"compartments.prepare_fts_admission_writer": () => ({}),
		"compartments.repair_fts_admission_step_in_tx": () => ({ base: "memories_fts" }),
		"index.project": () => ({
			principal: { kind: "local" },
			mode: { kind: "sync", ids: [] },
			store: "embeddings",
			projection: "vec_embeddings",
		}),
		"fts.partition": () => ({
			principal: { kind: "local" },
			action: "ensure",
			base: "memories_fts",
			budget: { maxRows: 100, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 },
		}),
		"memory.stageEmbeddings": () => {
			const profileId = JSON.stringify({ model: "stage-fixture", dimensions: 3 });
			const profile = JSON.stringify({ fingerprint: profileId, model: "stage-fixture", dimensions: 3 });
			db.prepare(
				"INSERT INTO embedding_index_state(id,active_profile_json,staging_profile_json,state,created_at,updated_at) VALUES(1,?,?,'building',?,?) ON CONFLICT(id) DO UPDATE SET active_profile_json=excluded.active_profile_json,staging_profile_json=excluded.staging_profile_json,state='building'",
			).run(profile, profile, seedTime, seedTime);
			db.exec(
				"CREATE VIRTUAL TABLE IF NOT EXISTS vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
			);
			db.prepare(
				"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,agent_id,created_at) VALUES('ordering-stage','ordering-stage-hash',zeroblob(12),3,'source_chunk','ordering:stage','ordering evidence','fixture',?)",
			).run(seedTime);
			return {
				deadlineMs: 5000,
				actor: { kind: "principal", principal: { kind: "local" } },
				target: { kind: "workspace" },
				operation: {
					op: "memory.stageEmbeddings",
					input: {
						profileId,
						model: "stage-fixture",
						dimensions: 3,
						slot: "staging",
						items: [
							{
								activeId: "ordering-stage",
								agentId: "fixture",
								compartmentId: null,
								sourceType: "source_chunk",
								sourceId: "ordering:stage",
								contentHash: "ordering-stage-hash",
								chunkText: "ordering evidence",
								vector: [1, 0, 0],
							},
						],
					},
				},
			};
		},
		"classification.mutate": () => ({
			op: "create",
			principal: { kind: "local" },
			name: "Replay label",
			color: null,
			description: null,
			audience: [],
			appliers: [],
		}),
		"classification.import": () => ({
			op: "import-identity",
			principal: { kind: "local" },
			agentId: "fixture",
			classificationId: null,
			jobId: null,
			contentHash: "b".repeat(64),
			newGeneration: false,
			legacySources: [],
		}),
		"classification.reconcileSupersede": () => {
			db.prepare(
				"INSERT OR IGNORE INTO memories(id,type,content,agent_id,created_at,updated_at) VALUES('replay-supersede','fact','replay','fixture',?,?)",
			).run(seedTime, seedTime);
			return { principal: { kind: "local" }, memoryId: "replay-supersede", cause: "replay" };
		},
	};
	for (const operation of operations) {
		assert.equal(coreOperationMutates(operation.name), operation.mutating, operation.name);
	}
	const mutations = operations.filter((operation) => operation.mutating);
	assert.ok(mutations.length > 0);
	for (const [index, operation] of mutations.entries()) {
		const fixture = fixtures[operation.name];
		assert.equal(typeof fixture, "function", `A replay fixture is required for ${operation.name}`);
		if (fixture === undefined) throw new Error(operation.name);
		if (operation.name === "offline.importChunk" || operation.name === "offline.importCommit") {
			verifyImportReplay(workspace(), operation.name, index);
			continue;
		}
		const requestId = `enumerated-${index}`;
		const payload = operation.name.startsWith("queue.")
			? { op: operation.name, requestId, ...fixture() }
			: operation.name.startsWith("offline_store.")
				? { id: requestId, requestId, now: "2026-12-09T00:00:00.000Z", ...fixture() }
				: { requestId, now: "2026-12-09T00:00:00.000Z", ...fixture() };
		const before = db.query("SELECT total_changes() n").get();
		const withoutRequestId = Object.fromEntries(Object.entries(payload).filter(([name]) => name !== "requestId"));
		assert.throws(() => handle.call(operation.name, withoutRequestId, requestId));
		assert.deepEqual(db.query("SELECT total_changes() n").get(), before);
		const first = handle.call(operation.name, payload, requestId);
		const changes = db.query("SELECT total_changes() n").get();
		assert.deepEqual(handle.call(operation.name, payload, requestId), first);
		assert.deepEqual(db.query("SELECT total_changes() n").get(), changes);
		assert.deepEqual(
			db
				.query(
					"SELECT count(*) n FROM core_request_results WHERE request_id=? AND committed_at IS NOT NULL AND length(fingerprint)=64",
				)
				.get(requestId),
			{ n: 1 },
		);
		assert.deepEqual(
			handle.call(
				operation.name,
				{ ...payload, now: operation.name.startsWith("queue.") ? 2000 : "2026-12-09T00:00:01.000Z" },
				requestId,
			),
			first,
		);
		assert.throws(
			() =>
				mutate(handle, operation.name === "queue.expire" ? "queue.begin_drain" : "queue.expire", requestId, {
					now: 2000,
				}),
			{ code: "REQUEST_ID_CONFLICT" },
		);
		assert.deepEqual(db.query("SELECT total_changes() n").get(), changes);
	}
});
test("mutating isolation operations authorize before their stored receipt", () => {
	const handle = owner(workspace());
	const db = handle.connection();
	const at = "2026-12-09T00:00:00.000Z";
	db.exec(
		`UPDATE organization SET claimed_at='${at}',organization_agent_id='org-agent' WHERE id=1;
		INSERT INTO users(id,username,display_name,role,compliance,status) VALUES('u1','u1','u1','member',0,'active'),('boss','boss','boss','admin',1,'active');
		INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at,revoked_at) VALUES('s1','u1','browser','h','2027-01-01T00:00:00.000Z',NULL),('s-revoked','u1','browser','h','2027-01-01T00:00:00.000Z','${at}'),('s-boss','boss','browser','h','2027-01-01T00:00:00.000Z',NULL)`,
	);
	db.prepare(
		"INSERT INTO core_request_results(request_id,op,fingerprint,result,epoch,committed_at) VALUES('stored','classification.mutate','stale',x'80',1,?)",
	).run(at);
	const create = (userId: string, session: string, compliance: boolean) =>
		handle.call(
			"classification.mutate",
			{
				op: "create",
				requestId: "stored",
				now: at,
				principal: {
					kind: "user",
					userId,
					credential: { kind: "session", id: session },
					role: userId === "boss" ? "admin" : "member",
					permissions: compliance ? ["classify", "admin"] : ["remember"],
					compliance,
					sessionId: session,
					sourceKeyId: null,
					boundAgentId: null,
					allowedProjects: null,
				},
				name: "L3",
				color: null,
				description: null,
				audience: [],
				appliers: [],
			},
			"stored",
		);
	assert.throws(() => create("u1", "s-revoked", false), { code: "unauthorized" });
	assert.throws(() => create("u1", "s1", false), { code: "permission" });
	assert.throws(() => create("boss", "s-boss", true), { code: "REQUEST_ID_CONFLICT" });
});
test("replay receipts expire after one hour in bounded transactional batches", () => {
	const handle = owner(workspace());
	const db = handle.connection();
	mutate(handle, "queue.expire", "expired", { now: 0 });
	const insert = db.prepare(
		"INSERT INTO core_request_results SELECT ?, op, fingerprint, result, epoch, committed_at FROM core_request_results WHERE request_id='expired'",
	);
	db.exec("BEGIN");
	for (let i = 0; i < 600; i++) insert.run(`old-${i}`);
	db.exec("COMMIT");
	mutate(handle, "queue.expire", "fresh", { now: 3600000 });
	assert.deepEqual(db.prepare("SELECT count(*) n FROM core_request_results").get(), { n: 346 });
	assert.deepEqual(db.prepare("SELECT count(*) n FROM core_request_results WHERE request_id='fresh'").get(), { n: 1 });
	mutate(handle, "queue.expire", "next", { now: 3600001 });
	mutate(handle, "queue.expire", "last", { now: 3600002 });
	assert.deepEqual(db.prepare("SELECT count(*) n FROM core_request_results").get(), { n: 3 });
	assert.ok(db.prepare("SELECT name FROM sqlite_schema WHERE name='idx_core_request_results_committed_at'").get());
});
test("replay identity still rejects a changed semantic payload", () => {
	const handle = owner(workspace());
	mutate(handle, "queue.admit", "identity", { generation: String(handle.epoch), now: 1000, job: job("original") });
	assert.throws(
		() =>
			mutate(handle, "queue.admit", "identity", { generation: String(handle.epoch), now: 1001, job: job("different") }),
		{ code: "REQUEST_ID_CONFLICT" },
	);
});
test("core status reports statically linked vector support", () => {
	const handle = owner(workspace());
	const status = handle.call<{ readonly sqliteVecVersion?: string }>("status", {});
	assert.equal(typeof status.sqliteVecVersion, "string");
	assert.deepEqual(handle.connection().prepare("SELECT vec_version() version").get(), {
		version: status.sqliteVecVersion,
	});
});
