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
