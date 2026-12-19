import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, type MaintenancePrincipal, type MaintenanceScope } from "@signet/core-binding";
import { createDbOwnerClient, type DbOwnerClient } from "../owner/client";
import { coreOperation } from "./core-operation";

let owner: DbOwnerClient | undefined;
let directory: string | undefined;
const now = "2026-12-12T12:00:00.000Z";
const principal: MaintenancePrincipal = { kind: "workspaceMaintenance", operatorId: "local-operator", local: true };
const scope: MaintenanceScope = { kind: "workspaceBackup", principal };

afterEach(async () => {
	await owner?.close();
	owner = undefined;
	if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
	directory = undefined;
});

async function startOwner(initialize = true): Promise<DbOwnerClient> {
	directory = mkdtempSync(join(tmpdir(), "maintenance-owner-"));
	const path = join(directory, "memory.db");
	const initial = open(path, { networkFilesystem: false, now });
	initial.close();
	const client = createDbOwnerClient({ dbPath: path });
	owner = client;
	if (initialize) await client.initialize(directory);
	else await client.start();
	return client;
}

describe("typed maintenance owner transport", () => {
	test("owner export pins one view across writes and releases its reader on close", async () => {
		const client = await startOwner();
		const query = async (sql: string) =>
			client.submit<readonly Record<string, unknown>[]>(
				{ kind: "query", statement: { sql, result: "all", readonly: false } },
				{ lane: "write", operation: "export.concurrent-writer", deadlineMs: 10000 },
			).result;
		await query(
			"INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('a','first','default','now','now'),('b','original','default','now','now')",
		);
		const resource = await coreOperation(
			client,
			{
				op: "offline.exportOpen",
				payload: {
					scope,
					now,
					budget: { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 },
				},
			},
			{ deadlineMs: 10000 },
		);
		const request = { scope, snapshotId: resource.snapshotId, maxRows: 1, maxBytes: 1048576, includeEmbeddings: false };
		const first = await coreOperation(client, { op: "offline.exportPage", payload: request }, { deadlineMs: 10000 });
		expect(first.rows.map((r) => r.row.id)).toEqual(["a"]);
		await query("UPDATE memories SET content='changed' WHERE id='b';");
		await query(
			"INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('c','later','default','now','now')",
		);
		const second = await coreOperation(
			client,
			{ op: "offline.exportPage", payload: { ...request, cursor: first.nextCursor } },
			{ deadlineMs: 10000 },
		);
		expect(second.rows.map((r) => r.row.id)).toEqual(["b"]);
		expect(second.rows[0]?.row).toMatchObject({ content: "original" });
		expect(second.complete).toBe(true);
		await query("CREATE TABLE export_wal_growth(data BLOB)");
		await query("INSERT INTO export_wal_growth VALUES(zeroblob(5*1024*1024))");
		await query("UPDATE memories SET content='after checkpoint pressure' WHERE id='b'");
		expect(client.health().databaseReady).toBe(true);
		const epoch = client.health().coreEpoch;
		if (epoch === undefined) throw new Error("Missing owner epoch");
		const observer = open(join(directory ?? "", "memory.db"), {
			networkFilesystem: false,
			now,
			lock: "external",
			joinEpoch: epoch,
			maintenance: true,
		});
		try {
			observer.connection().exec("PRAGMA busy_timeout=0");
			const held = observer.connection().query("PRAGMA wal_checkpoint(TRUNCATE)").get<{ busy: number; log: number }>();
			expect(held).toMatchObject({ busy: 1 });
			expect(held?.log).toBeGreaterThan(1000);
			client.setWriteBlocked(true);
			await coreOperation(
				client,
				{ op: "offline.exportClose", payload: { scope, snapshotId: resource.snapshotId } },
				{ deadlineMs: 10000, lane: "verify" },
			);
			expect(observer.connection().query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({
				busy: 0,
				log: 0,
				checkpointed: 0,
			});
		} finally {
			observer.close();
		}
	});
	test("dispatches every request family on the initialized locked handle without changing epoch", async () => {
		const client = await startOwner();
		const epoch = client.health().coreEpoch;
		expect(epoch).toBeGreaterThan(0);
		const options = { deadlineMs: 10000 };
		await expect(
			coreOperation(client, { op: "offline.inspect", payload: { scope, includeMemoryCount: true } }, options),
		).resolves.toMatchObject({ current: true, memoryCount: 0 });
		await expect(
			coreOperation(
				client,
				{ op: "integrity.checkpointGet", payload: { principal, checkpointKey: "startup" } },
				options,
			),
		).resolves.toEqual({});
		await expect(
			coreOperation(
				client,
				{
					op: "telemetry.cliFinish",
					payload: { requestId: "claim-finish", now, principal, token: "token-a", outcome: "release" },
				},
				options,
			),
		).resolves.toEqual({ affected: 0 });
		await expect(
			coreOperation(
				client,
				{
					op: "recovery.startupStep",
					payload: { requestId: "recovery", now, principal, recoveryEpoch: epoch ?? 0, phase: "jobs", limit: 1 },
				},
				options,
			),
		).resolves.toMatchObject({ phase: "jobs", affected: 0, complete: true });
		await expect(
			coreOperation(
				client,
				{
					op: "storage.snapshot",
					payload: {
						freeBytes: 10_000_000_000,
						principal,
						now,
						destination: join(directory ?? "", "snapshot.db"),
						budget: { maxRows: 1000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 1000 },
					},
				},
				options,
			),
		).resolves.toMatchObject({ complete: true, snapshotPath: join(directory ?? "", "snapshot.db") });
		await expect(
			coreOperation(
				client,
				{
					op: "integrity.checkpointAttempt",
					payload: {
						requestId: "verify-checkpoint",
						now,
						principal,
						checkpointKey: "migration.verify",
						expectedStatus: "running",
					},
				},
				{ ...options, lane: "verify" },
			),
		).resolves.toMatchObject({ checkpoint: { attemptCount: 1, schemaVersion: -1 } });
		expect(client.health().coreEpoch).toBe(epoch);
		const rows = await client.submit<readonly { readonly epoch: number; readonly results: number }[]>(
			{
				kind: "query",
				statement: {
					sql: "SELECT epoch,(SELECT count(*) FROM core_request_results) AS results FROM core_owner WHERE id=1",
					result: "all",
					readonly: true,
				},
			},
			{ operation: "maintenance-proof", lane: "read", deadlineMs: 10000 },
		).result;
		expect(rows).toEqual([{ epoch, results: 3 }]);
	});

	test("verify-only checks keep the staged zero-epoch handle without initializing", async () => {
		const client = await startOwner(false);
		await expect(
			coreOperation(
				client,
				{
					op: "integrity.check",
					payload: {
						principal,
						mode: "quick",
						budget: { maxRows: 1000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 1000 },
					},
				},
				{ deadlineMs: 10000, lane: "verify" },
			),
		).resolves.toMatchObject({ ok: true, phase: "complete" });
		await expect(
			coreOperation(
				client,
				{
					op: "integrity.checkpointAttempt",
					payload: { requestId: "staged-mutation", now, principal, checkpointKey: "staged", expectedStatus: "running" },
				},
				{ deadlineMs: 10000, lane: "verify" },
			),
		).rejects.toThrow("writable owner lane");
		expect(client.health().coreEpoch).toBeUndefined();
		expect(client.health().databaseReady).toBe(false);
	});

	test("preserves native SQLite failure codes without committing a receipt", async () => {
		const client = await startOwner();
		await client.submit(
			{ kind: "query", statement: { sql: "DROP TABLE telemetry_install", result: "run", readonly: false } },
			{ lane: "write", operation: "test.fail-schema", deadlineMs: 10000 },
		).result;
		await expect(
			coreOperation(
				client,
				{
					op: "telemetry.cliClaim",
					payload: {
						requestId: "failed-claim",
						now,
						principal,
						installCandidateId: "install",
						token: "token",
						staleBefore: now,
						limit: 1,
					},
				},
				{ deadlineMs: 10000 },
			),
		).rejects.toMatchObject({ code: "SQLITE_ERROR", sqliteCode: 1 });
		const receipts = await client.submit(
			{
				kind: "query",
				statement: {
					sql: "SELECT count(*) n FROM core_request_results WHERE request_id='failed-claim'",
					result: "get",
					readonly: true,
				},
			},
			{ lane: "read", operation: "test.failed-receipt", deadlineMs: 10000 },
		).result;
		expect(receipts).toEqual({ n: 0 });
	});

	test("a cancelled admission never starts a typed operation", async () => {
		const client = await startOwner();
		const signal = AbortSignal.abort();
		await expect(
			coreOperation(
				client,
				{ op: "offline.inspect", payload: { scope, includeMemoryCount: true } },
				{ deadlineMs: 10000, signal },
			),
		).rejects.toThrow("cancelled before admission");
		expect(client.health().state).toBe("ready");
	});
});
