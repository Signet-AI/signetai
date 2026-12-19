import { after, afterEach, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	closeSync,
	copyFileSync,
	mkdtempSync,
	openSync,
	rmSync,
	statSync,
	symlinkSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	open,
	maintenanceCall,
	MAINTENANCE_CAPS,
	type CoreHandle,
	type MaintenanceCommand,
	type MaintenancePrincipal,
	type MaintenanceScope,
	type IntegrityCheckRequest,
} from "@signet/core-binding";

const now = "2026-12-12T12:00:00.000Z";
const principal: MaintenancePrincipal = { kind: "workspaceMaintenance", operatorId: "local-operator", local: true };
const scope: MaintenanceScope = { kind: "workspaceBackup", principal };
const budget = { maxRows: 1000, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 };
const mutation = { requestId: "maintenance-request", now };
const root = mkdtempSync(join(tmpdir(), "maintenance-contract-"));
const template = join(root, "template.db");
const handles: CoreHandle[] = [];
let sequence = 0;
before(() => {
	const db = open(template, { networkFilesystem: false, now });
	db.close();
});
afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.close();
});
after(() => rmSync(root, { recursive: true, force: true }));
function workspace(): string {
	const path = join(root, `case-${sequence++}.db`);
	copyFileSync(template, path);
	return path;
}
function host(
	path: string,
	options: Parameters<typeof open>[1] = { networkFilesystem: false, now, requireWorkspaceLock: true },
): CoreHandle {
	const handle = open(path, options);
	handles.push(handle);
	return handle;
}
function commands(epoch: number): readonly MaintenanceCommand[] {
	return [
		{ op: "offline.inspect", payload: { scope, includeMemoryCount: true } },
		{ op: "offline.vectorInspect", payload: { scope } },
		{ op: "offline.importAbort", payload: { principal, importId: "absent-import" } },
		{
			op: "offline.importLogChunk",
			payload: {
				...mutation,
				principal,
				agentId: "agent-a",
				authorUserId: "author-a",
				file: "2026-12-12.md",
				date: "2026-12-12",
				text: "evidence",
				sourceHash: "a".repeat(64),
				chunkOrdinal: 0,
			},
		},
		{
			op: "offline.exportPage",
			payload: { scope, snapshotId: "snapshot-token", maxRows: 1000, maxBytes: 1048576, includeEmbeddings: false },
		},
		{
			op: "offline.exportOpen",
			payload: { scope, now, budget: { ...budget, maxBytes: 1073741824 } },
		},
		{ op: "offline.exportClose", payload: { scope, snapshotId: "snapshot-token" } },
		{
			op: "index.admissionRepairStep",
			payload: { ...mutation, scope, projection: "vec_embeddings", store: "embeddings", budget },
		},
		{ op: "integrity.check", payload: { principal, mode: "quick", budget } },
		{ op: "integrity.step", payload: { ...mutation, principal, scope, checkpointKey: "migration", limits: budget } },
		{ op: "integrity.checkpointGet", payload: { principal, checkpointKey: "migration" } },
		{
			op: "integrity.checkpointAttempt",
			payload: { ...mutation, principal, checkpointKey: "migration", expectedStatus: "running" },
		},
		{
			op: "integrity.checkpointTerminal",
			payload: { ...mutation, principal, checkpointKey: "migration", expectedStatus: "running", status: "complete" },
		},
		{
			op: "integrity.telemetryRepair",
			payload: {
				...mutation,
				principal,
				actor: "operator",
				reason: "repair",
				expectedCheck: { ok: false, checked: 1, messages: ["corrupt"], phase: "complete", schemaVersion: 198 },
				expectedSchemaVersion: 198,
			},
		},
		{
			op: "recovery.startupStep",
			payload: { ...mutation, principal, recoveryEpoch: epoch, phase: "jobs", limit: 1000 },
		},
		{
			op: "telemetry.cliEnqueue",
			payload: {
				...mutation,
				principal,
				installCandidateId: "installation",
				event: { id: "event-a", event: "command.invoked", timestamp: now, properties: {} },
				maxPending: 5000,
			},
		},
		{
			op: "telemetry.cliClaim",
			payload: {
				...mutation,
				installCandidateId: "installation",
				principal,
				token: "claim-a",
				staleBefore: now,
				limit: 500,
			},
		},
		{ op: "telemetry.cliFinish", payload: { ...mutation, principal, token: "claim-a", outcome: "release" } },
		{
			op: "storage.snapshot",
			payload: {
				freeBytes: 10_000_000_000,
				principal,
				destination: join(root, "snapshot.db"),
				now,
				budget: { ...budget, maxBytes: 1073741824 },
			},
		},
	];
}

describe("frozen maintenance contract", () => {
	test("inspection refuses to count a database without memories", () => {
		const handle = host(join(root, `missing-memories-${sequence++}.db`), {
			networkFilesystem: false,
			now,
			deferMigrations: true,
		});
		handle.connection().exec("CREATE TABLE foo(value TEXT)");
		assert.throws(
			() => maintenanceCall(handle, "offline.inspect", { scope, includeMemoryCount: true }),
			/memories table/,
		);
	});

	test("diagnostic default-agent counts retain legacy empty and null ownership", () => {
		const handle = host(join(root, `legacy-agents-${sequence++}.db`), {
			networkFilesystem: false,
			now,
			deferMigrations: true,
		});
		handle
			.connection()
			.exec(
				"CREATE TABLE memories(category TEXT,confidence REAL,source_id TEXT,vector_clock TEXT,agent_id TEXT,is_deleted INTEGER); INSERT INTO memories(agent_id,is_deleted) VALUES('',0),(NULL,0),('default',0),('other',0),('default',1)",
			);
		assert.equal(
			maintenanceCall(handle, "offline.inspect", { scope, includeMemoryCount: true, diagnosticAgentId: "default" })
				.memoryCount,
			3,
		);
		assert.equal(
			maintenanceCall(handle, "offline.inspect", { scope, includeMemoryCount: true, diagnosticAgentId: "other" })
				.memoryCount,
			1,
		);
	});

	test("implemented domains preserve receipts and resource admission", () => {
		const handle = host(workspace());
		const registered = handle.call<readonly { readonly name: string; readonly mutating: boolean }[]>("operations", {});
		let committed = 0;
		for (const command of commands(handle.epoch)) {
			const mutating = "requestId" in command.payload;
			assert.equal(registered.find((entry) => entry.name === command.op)?.mutating, mutating, command.op);
			const requestId = `${mutation.requestId}:${command.op}`;
			const payload = mutating ? { ...command.payload, requestId } : command.payload;
			if (command.op === "integrity.telemetryRepair") {
				assert.throws(() => handle.call(command.op, payload, mutating ? requestId : undefined), /schema conflict/);
			} else if (command.op === "offline.exportPage" || command.op === "offline.exportClose") {
				assert.throws(() => handle.call(command.op, payload), { code: "INVALID_REQUEST" });
			} else if (
				command.op.startsWith("integrity.") ||
				command.op.startsWith("recovery.") ||
				command.op.startsWith("telemetry.") ||
				command.op.startsWith("offline.") ||
				command.op.startsWith("index.") ||
				command.op === "storage.snapshot"
			) {
				const result = handle.call(command.op, payload, mutating ? requestId : undefined);
				assert.ok(result !== undefined, command.op);
				if (mutating) {
					committed++;
					assert.deepEqual(handle.call(command.op, payload, mutating ? requestId : undefined), result);
				}
			} else
				assert.throws(
					() => handle.call(command.op, payload, mutating ? requestId : undefined),
					{ code: "UNSUPPORTED" },
					command.op,
				);
			if (mutating) {
				assert.throws(() => handle.call(command.op, command.payload), { code: "INVALID_REQUEST" });
				assert.throws(() => handle.call(command.op, command.payload, "different-id"), { code: "INVALID_REQUEST" });
				assert.throws(() => handle.call(command.op, { ...command.payload, requestId: "" }, ""), {
					code: "INVALID_REQUEST",
				});
				assert.throws(() => handle.call(command.op, { ...command.payload, now: "not-a-clock" }, mutation.requestId), {
					code: "INVALID_REQUEST",
				});
			}
		}
		assert.equal(
			handle.connection().prepare("SELECT count(*) n FROM core_request_results").get<{ readonly n: number }>()?.n,
			committed,
		);
		assert.equal(handle.connection().inTransaction, false);
	});

	test("every maintenance mutation fences a superseded owner before reaching the unsupported body", () => {
		const path = workspace();
		const first = host(path, { networkFilesystem: false, now, lock: "external" });
		const second = host(path, { networkFilesystem: false, now, lock: "external" });
		assert.ok(second.epoch > first.epoch);
		for (const command of commands(first.epoch)) {
			if ("requestId" in command.payload)
				assert.throws(() => maintenanceCall(first, command.op, command.payload), { code: "STALE_EPOCH" }, command.op);
		}
	});

	test("scope and native limits reject requests before any domain stub", () => {
		const handle = host(workspace());
		const agent: MaintenancePrincipal = { kind: "agent", agentId: "agent-a", userId: "user-a" };
		assert.throws(
			() =>
				maintenanceCall(handle, "offline.inspect", {
					scope: { kind: "workspaceBackup", principal: agent },
					includeMemoryCount: true,
				}),
			/workspace-maintenance principal/,
		);
		assert.throws(
			() =>
				maintenanceCall(handle, "offline.inspect", {
					scope: { kind: "agent", agentId: "agent-b", visibility: "private", principal: agent },
					includeMemoryCount: true,
				}),
			/scope does not match/,
		);
		assert.throws(
			() =>
				maintenanceCall(handle, "offline.inspect", {
					scope: { kind: "agent", agentId: "agent-a", visibility: "private", principal: agent },
					includeMemoryCount: true,
				}),
			{ code: "INVALID_REQUEST" },
		);
		assert.throws(
			() =>
				maintenanceCall(handle, "offline.exportOpen", {
					now,
					scope,
					budget: { ...budget, maxRows: MAINTENANCE_CAPS.maxBudgetRows + 1 },
				}),
			/budget exceeds/,
		);
		const importId = maintenanceCall(handle, "offline.importOpen", { now, principal }).importId;
		assert.throws(
			() =>
				handle.call(
					"offline.importChunk",
					{
						...mutation,
						importId,
						principal,
						bundle: {
							memories: [],
							entities: [],
							relations: Array(10001).fill({
								id: "r",
								source_entity_id: "a",
								target_entity_id: "b",
								relation_type: "link",
							}),
						},
					},
					mutation.requestId,
				),
			/record cap/,
		);
		assert.throws(
			() =>
				handle.call(
					"offline.importLogChunk",
					{
						...commands(handle.epoch).find((entry) => entry.op === "offline.importLogChunk")?.payload,
						text: "a".repeat(MAINTENANCE_CAPS.maxLogChunkBytes + 1),
					},
					mutation.requestId,
				),
			/byte cap/,
		);
		assert.throws(
			() => handle.call("offline.inspect", { scope, includeMemoryCount: true, sql: "DELETE FROM memories" }),
			/unknown field/,
		);
		assert.throws(
			() =>
				handle.call("offline.inspect", {
					scope,
					includeMemoryCount: true,
					extra: "a".repeat(MAINTENANCE_CAPS.maxEnvelopeBytes),
				}),
			/byte limit/,
		);
	});

	test("readonly host creates a missing canonical lock without initializing the database", () => {
		const path = workspace();
		const reader = host(path, { networkFilesystem: false, now, readonly: true, requireWorkspaceLock: true });
		assert.equal(reader.epoch, 0);
		assert.equal(existsSync(`${path}.core.lock`), true);
		if (process.platform !== "win32") assert.equal(statSync(`${path}.core.lock`).mode & 0o777, 0o600);
		assert.throws(() => open(path, { networkFilesystem: false, now }), { code: "WORKSPACE_LOCK" });
		reader.close();
		open(path, { networkFilesystem: false, now }).close();
	});

	if (process.platform !== "win32" && process.getuid?.() !== 0)
		test("readonly host admits an existing read-only lock", () => {
			const path = workspace();
			open(path, { networkFilesystem: false, now }).close();
			chmodSync(`${path}.core.lock`, 0o400);
			try {
				const reader = host(path, { networkFilesystem: false, now, readonly: true, requireWorkspaceLock: true });
				assert.equal(reader.epoch, 0);
				reader.close();
			} finally {
				chmodSync(`${path}.core.lock`, 0o600);
			}
		});

	test("offline readonly admission holds the canonical lock without an epoch or migration", () => {
		const path = workspace();
		const writer = open(path, { networkFilesystem: false, now });
		const epoch = writer.epoch;
		const userVersion = writer
			.connection()
			.prepare("PRAGMA user_version")
			.get<{ readonly user_version: number }>()?.user_version;
		const alias = `${path}.alias`;
		symlinkSync(path, alias);
		assert.throws(() => open(alias, { networkFilesystem: false, now, readonly: true, requireWorkspaceLock: true }), {
			code: "WORKSPACE_LOCK",
		});
		const sharedReader = open(path, { networkFilesystem: false, now, readonly: true });
		sharedReader.close();
		writer.close();
		const reader = host(alias, { networkFilesystem: false, now, readonly: true, requireWorkspaceLock: true });
		assert.equal(reader.epoch, 0);
		assert.equal(
			reader.connection().prepare("SELECT epoch FROM core_owner WHERE id=1").get<{ readonly epoch: number }>()?.epoch,
			epoch,
		);
		assert.equal(
			reader.connection().prepare("PRAGMA user_version").get<{ readonly user_version: number }>()?.user_version,
			userVersion,
		);
		assert.throws(() => open(path, { networkFilesystem: false, now }), { code: "WORKSPACE_LOCK" });
		assert.throws(() => reader.connection().exec("CREATE TABLE must_not_exist (id)"), /readonly|read-only/i);
		assert.throws(
			() => open(path, { networkFilesystem: false, now, readonly: true, requireWorkspaceLock: true, lock: "external" }),
			/cannot use an external lock/,
		);
	});

	test("repair-write acquires a positive epoch without running migrations", () => {
		const path = workspace();
		const previous = open(path, { networkFilesystem: false, now });
		const epoch = previous.epoch;
		previous.connection().exec("PRAGMA user_version=197");
		previous.close();
		for (const options of [
			{ repairWrite: true },
			{ repair: true, repairWrite: true, readonly: true },
			{ repair: true, repairWrite: true, lock: "external" },
		] as const) {
			assert.throws(() => open(path, { networkFilesystem: false, now, ...options }), /repairWrite requires/);
		}
		const handle = host(path, { networkFilesystem: false, now, repair: true, repairWrite: true });
		assert.ok(handle.epoch > epoch);
		assert.equal(
			handle.connection().prepare("PRAGMA user_version").get<{ readonly user_version: number }>()?.user_version,
			197,
		);
		handle.call(
			"queue.admit",
			{
				op: "queue.admit",
				requestId: "repair-ledger",
				now: 1000,
				generation: String(handle.epoch),
				job: {
					id: "repair",
					lane: "write",
					workloadClass: "maintenance",
					enqueuedAt: 0,
					deadlineAt: 60000,
					estimatedWorkUnits: 1,
					metadataRead: false,
				},
			},
			"repair-ledger",
		);
		assert.equal(
			handle
				.connection()
				.prepare("SELECT epoch FROM core_request_results WHERE request_id='repair-ledger'")
				.get<{ readonly epoch: number }>()?.epoch,
			handle.epoch,
		);
	});

	test("repair-write refuses absent or malformed authority metadata and releases its lock", () => {
		for (const damage of [
			"DROP TABLE core_request_results",
			"DROP TABLE core_owner",
			"DELETE FROM core_owner",
			"ALTER TABLE core_request_results RENAME TO ledger_old; CREATE TABLE core_request_results(request_id TEXT, op TEXT, fingerprint TEXT, result BLOB, epoch INTEGER, committed_at TEXT)",
		]) {
			const path = workspace();
			const writer = open(path, { networkFilesystem: false, now });
			writer.connection().exec(damage);
			writer.close();
			assert.throws(
				() => open(path, { networkFilesystem: false, now, repair: true, repairWrite: true }),
				/catalog|owner|authority|no such table|primary key/i,
			);
			const reader = open(path, {
				networkFilesystem: false,
				now,
				readonly: true,
				repair: true,
				requireWorkspaceLock: true,
			});
			assert.equal(reader.epoch, 0);
			reader.close();
		}
	});

	test("a physically corrupt result ledger cannot acquire a repair epoch", () => {
		const path = workspace();
		const writer = open(path, { networkFilesystem: false, now });
		const epoch = writer.epoch;
		const root = writer
			.connection()
			.prepare("SELECT rootpage FROM sqlite_schema WHERE name='core_request_results'")
			.get<{ readonly rootpage: number }>()?.rootpage;
		const pageSize = writer.connection().prepare("PRAGMA page_size").get<{ readonly page_size: number }>()?.page_size;
		writer.close();
		if (root === undefined || pageSize === undefined) throw new Error("Repair fixture page metadata is missing");
		assert.ok(root > 0 && pageSize > 0);
		const file = openSync(path, "r+");
		try {
			assert.equal(writeSync(file, new Uint8Array([0]), 0, 1, (root - 1) * pageSize), 1);
		} finally {
			closeSync(file);
		}
		assert.throws(
			() => open(path, { networkFilesystem: false, now, repair: true, repairWrite: true }),
			/corrupt|malformed/i,
		);
		const reader = host(path, {
			networkFilesystem: false,
			now,
			readonly: true,
			repair: true,
			requireWorkspaceLock: true,
		});
		assert.equal(
			reader.connection().prepare("SELECT epoch FROM core_owner WHERE id=1").get<{ readonly epoch: number }>()?.epoch,
			epoch,
		);
	});

	test("typed native checks resolve catalog tables, interrupt bounded work and clear progress state", () => {
		const handle = host(workspace());
		const request: IntegrityCheckRequest = { principal, mode: "quick", budget };
		const full = maintenanceCall(handle, "integrity.check", {
			...request,
			mode: "full",
			budget: { ...budget, deadlineMs: 900_000 },
		});
		assert.equal(full.ok, true);
		assert.equal(
			full.schemaVersion,
			handle.connection().query("PRAGMA schema_version").get<{ schema_version: number }>()?.schema_version,
		);
		assert.throws(
			() => maintenanceCall(handle, "integrity.check", { ...request, budget: { ...budget, deadlineMs: 30_001 } }),
			/budget exceeds/,
		);
		assert.throws(
			() =>
				maintenanceCall(handle, "integrity.check", {
					...request,
					mode: "full",
					budget: { ...budget, deadlineMs: 900_001 },
				}),
			/budget exceeds/,
		);
		for (const mode of ["quick", "full", "table"] as const) {
			const result = handle.call<{ readonly ok: boolean; readonly phase: string }>("schema.integrity_check", {
				...request,
				mode,
				...(mode === "table" ? { table: "core_owner" } : {}),
			});
			assert.equal(result.ok, true);
			assert.equal(result.phase, "complete");
		}
		assert.throws(
			() =>
				handle.call("schema.integrity_check", {
					...request,
					mode: "table",
					table: "core_owner'); DROP TABLE core_owner; --",
				}),
			/catalog/,
		);
		assert.throws(
			() => handle.call("schema.integrity_check", { ...request, budget: { ...budget, maxWorkUnits: 1 } }),
			/interrupt|budget/i,
		);
		handle
			.connection()
			.exec(
				"CREATE TABLE maintenance_deadline_rows(id INTEGER PRIMARY KEY, payload TEXT); WITH RECURSIVE rows(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM rows WHERE i<100000) INSERT INTO maintenance_deadline_rows SELECT i,printf('%0256d',i) FROM rows",
			);
		assert.throws(
			() =>
				handle.call("schema.integrity_check", {
					...request,
					mode: "table",
					table: "maintenance_deadline_rows",
					budget: { ...budget, deadlineMs: 1 },
				}),
			{ code: "DEADLINE" },
		);
		assert.equal(handle.call<{ readonly ok: boolean }>("schema.integrity_check", request).ok, true);
		assert.equal(handle.connection().inTransaction, false);
	});
});
