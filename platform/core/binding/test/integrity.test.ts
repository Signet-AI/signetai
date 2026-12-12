import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	open,
	type CoreHandle,
	type IntegrityCheckResponse,
	type IntegrityCheckpointGetResponse,
	type IntegrityCheckpointAttemptResponse,
	type IntegrityStepResponse,
	type IntegrityTelemetryRepairResponse,
} from "../index";

const now = "2026-12-12T12:00:00.000Z";
const principal = { kind: "workspaceMaintenance", operatorId: "integrity.test", local: true } as const;
const scope = { kind: "workspaceBackup", principal } as const;
const budget = { maxRows: 100_000, maxBytes: 1024 * 1024 * 1024, maxWorkUnits: 100_000, deadlineMs: 30_000 };
const resources: { readonly root: string; readonly handle: CoreHandle }[] = [];
afterEach(() => {
	for (const { root, handle } of resources.splice(0)) {
		handle.close();
		rmSync(root, { recursive: true, force: true });
	}
});
function fixture(): CoreHandle {
	const root = mkdtempSync(join(tmpdir(), "integrity-core-"));
	const handle = open(join(root, "signet.db"), { networkFilesystem: false, now });
	resources.push({ root, handle });
	handle
		.connection()
		.exec(
			"CREATE TABLE IF NOT EXISTS db_integrity_checkpoints(checkpoint_key TEXT PRIMARY KEY,cursor TEXT NOT NULL DEFAULT '',checked_tables INTEGER NOT NULL DEFAULT 0,failed_tables INTEGER NOT NULL DEFAULT 0,pages_checked INTEGER NOT NULL DEFAULT 0,bytes_checked INTEGER NOT NULL DEFAULT 0,attempt_count INTEGER NOT NULL DEFAULT 0,skipped_objects INTEGER NOT NULL DEFAULT 0,scanned_objects INTEGER NOT NULL DEFAULT 0,object_cursor TEXT NOT NULL DEFAULT '',object_rowid INTEGER,schema_version INTEGER NOT NULL DEFAULT -1,status TEXT NOT NULL DEFAULT 'running',updated_at TEXT NOT NULL)",
		);
	return handle;
}
function check(handle: CoreHandle, mode: "quick" | "full" | "table" = "quick", table?: string): IntegrityCheckResponse {
	return handle.call("integrity.check", { principal, mode, ...(table === undefined ? {} : { table }), budget });
}
function mutation<T>(handle: CoreHandle, op: string, requestId: string, payload: Readonly<Record<string, unknown>>): T {
	return handle.call(op, { principal, requestId, now, ...payload }, requestId);
}
function corrupt(handle: CoreHandle): void {
	handle
		.connection()
		.exec(
			"INSERT INTO telemetry_events(id,event,timestamp,properties,created_at) VALUES('fixture','event','timestamp','{}','fixed'); CREATE INDEX fixture_telemetry_mismatch ON telemetry_events(event); PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql='CREATE INDEX fixture_telemetry_mismatch ON telemetry_events(timestamp)' WHERE name='fixture_telemetry_mismatch'; PRAGMA writable_schema=RESET",
		);
}

describe("Rust integrity operation owner", () => {
	it("checks without migration and rejects foreign principals and unknown table identifiers", () => {
		const handle = fixture();
		expect(check(handle).ok).toBe(true);
		expect(check(handle, "full").ok).toBe(true);
		expect(check(handle, "table", "telemetry_events").ok).toBe(true);
		expect(() => check(handle, "table", "telemetry_events'); DROP TABLE memories;--")).toThrow("catalog");
		expect(() =>
			handle.call("integrity.check", {
				principal: { kind: "agent", agentId: "a", userId: "u" },
				mode: "quick",
				budget,
			}),
		).toThrow("principal");
	});
	it("increments attempts exactly once and refuses terminal regression and payload conflicts", () => {
		const handle = fixture();
		const payload = { checkpointKey: "migration.test", expectedStatus: "running" };
		const first = mutation<IntegrityCheckpointAttemptResponse>(
			handle,
			"integrity.checkpointAttempt",
			"attempt",
			payload,
		);
		expect(first.checkpoint.attemptCount).toBe(1);
		expect(first.checkpoint.schemaVersion).toBe(-1);
		expect(mutation(handle, "integrity.checkpointAttempt", "attempt", payload)).toEqual(first);
		expect(() =>
			mutation(handle, "integrity.checkpointAttempt", "attempt", { ...payload, checkpointKey: "other" }),
		).toThrow();
		mutation(handle, "integrity.checkpointTerminal", "terminal", { ...payload, status: "failed:integrity-unverified" });
		expect(() =>
			mutation(handle, "integrity.checkpointAttempt", "regress", {
				...payload,
				expectedStatus: "failed:integrity-unverified",
			}),
		).toThrow("conflict");
		expect(() =>
			mutation(handle, "integrity.checkpointTerminal", "regress-terminal", {
				...payload,
				expectedStatus: "failed:integrity-unverified",
				status: "complete",
			}),
		).toThrow("conflict");
		expect(
			handle.call<IntegrityCheckpointGetResponse>("integrity.checkpointGet", {
				principal,
				checkpointKey: "migration.test",
			}).checkpoint,
		).toMatchObject({ attemptCount: 1, status: "failed:integrity-unverified" });
	});
	it("commits bounded rowid chunks with exact signed 64-bit cursors, replay, and schema invalidation", () => {
		const handle = fixture();
		const db = handle.connection();
		db.exec(
			"CREATE TABLE aaa_integrity_scan(payload TEXT); INSERT INTO aaa_integrity_scan(rowid,payload) VALUES(-7,'a'),(9007199254740993,'b'),(9007199254740995,'c')",
		);
		const payload = {
			checkpointKey: "scan.test",
			scope,
			largeTableRows: 2,
			scanChunkRows: 2,
			limits: { ...budget, maxRows: 2 },
		};
		const first = mutation<IntegrityStepResponse>(handle, "integrity.step", "slice-1", payload);
		expect(first.hasMore).toBe(true);
		expect(first.scannedRows).toBe(2);
		expect(mutation(handle, "integrity.step", "slice-1", payload)).toEqual(first);
		const cp = handle.call<IntegrityCheckpointGetResponse>("integrity.checkpointGet", {
			principal,
			checkpointKey: "scan.test",
		}).checkpoint;
		expect(cp).toMatchObject({
			objectCursor: "aaa_integrity_scan:table",
			objectRowid: "9007199254740993",
			scannedTables: 0,
		});
		const second = mutation<IntegrityStepResponse>(handle, "integrity.step", "slice-2", payload);
		expect(second.scannedRows).toBe(1);
		expect(second.cursor).toBe("aaa_integrity_scan:table");
		db.exec("CREATE TABLE aa_integrity_new(value TEXT)");
		const third = mutation<IntegrityStepResponse>(handle, "integrity.step", "slice-3", payload);
		expect(third.cursor).toBe("aa_integrity_new:table");
		expect(third.checkedTables).toBe(1);
		expect(() =>
			mutation(handle, "integrity.step", "wrong-scope", {
				...payload,
				scope: { kind: "agent", principal, agentId: "a", visibility: "global" },
			}),
		).toThrow("scope");
	});
	it("quick check misses the telemetry mismatch, repair audits atomically and replay does not reapply", () => {
		const handle = fixture();
		corrupt(handle);
		expect(check(handle).ok).toBe(true);
		const expectedCheck = check(handle, "table", "telemetry_events");
		expect(expectedCheck.ok).toBe(false);
		const version = handle.connection().query("PRAGMA schema_version").get<{ schema_version: number }>();
		expect(version).not.toBeNull();
		const payload = {
			actor: "operator",
			reason: "Repair damaged telemetry index",
			expectedCheck,
			expectedSchemaVersion: version?.schema_version,
		};
		const receipt = mutation<IntegrityTelemetryRepairResponse>(handle, "integrity.telemetryRepair", "repair", payload);
		expect(receipt.repairCommitted).toBe(true);
		expect(receipt.reindexed).toContain("fixture_telemetry_mismatch");
		expect(check(handle, "table", "telemetry_events").ok).toBe(true);
		expect(mutation(handle, "integrity.telemetryRepair", "repair", payload)).toEqual(receipt);
		expect(handle.connection().query("SELECT count(*) n FROM audit_events WHERE id=?").get(receipt.auditId)).toEqual({
			n: 1,
		});
		expect(
			handle.connection().query("SELECT count(*) n FROM core_request_results WHERE request_id='repair'").get(),
		).toEqual({ n: 1 });
	});
	it("bounds byte admission and preserves unshadowed rowid and unchunkable-table semantics", () => {
		const handle = fixture();
		const db = handle.connection();
		db.exec(
			"CREATE TABLE aaa_shadowed(rowid TEXT,payload TEXT); CREATE TABLE aab_unaddressable(rowid TEXT,_rowid_ TEXT,oid TEXT); CREATE TABLE aac_generated(rowid TEXT GENERATED ALWAYS AS ('shadowed'),payload TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50) INSERT INTO aaa_shadowed SELECT 'r','payload' FROM n; WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50) INSERT INTO aab_unaddressable SELECT 'a','b','c' FROM n; WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50) INSERT INTO aac_generated(payload) SELECT 'payload' FROM n",
		);
		const payload = {
			checkpointKey: "aliases.test",
			scope,
			largeTableRows: 20,
			scanChunkRows: 20,
			limits: { ...budget, maxRows: 20 },
		};
		for (let i = 0; i < 3; i++) mutation(handle, "integrity.step", `alias-${i}`, payload);
		expect(
			handle.call<IntegrityCheckpointGetResponse>("integrity.checkpointGet", {
				principal,
				checkpointKey: "aliases.test",
			}).checkpoint,
		).toMatchObject({ cursor: "aaa_shadowed:table", scannedTables: 1, checkedTables: 1 });
		mutation(handle, "integrity.step", "alias-skip", payload);
		expect(
			handle.call<IntegrityCheckpointGetResponse>("integrity.checkpointGet", {
				principal,
				checkpointKey: "aliases.test",
			}).checkpoint,
		).toMatchObject({ cursor: "aab_unaddressable:table", scannedTables: 1, skippedTables: 1 });
		for (let i = 0; i < 3; i++) mutation(handle, "integrity.step", `generated-${i}`, payload);
		expect(
			handle.call<IntegrityCheckpointGetResponse>("integrity.checkpointGet", {
				principal,
				checkpointKey: "aliases.test",
			}).checkpoint,
		).toMatchObject({ cursor: "aac_generated:table", scannedTables: 2, skippedTables: 1, checkedTables: 2 });
		expect(() =>
			mutation(handle, "integrity.step", "byte-denied", {
				checkpointKey: "bytes.test",
				scope,
				largeTableRows: 1,
				scanChunkRows: 1,
				limits: { ...budget, maxRows: 1, maxBytes: 1 },
			}),
		).toThrow("byte budget");
		expect(
			handle.call<IntegrityCheckpointGetResponse>("integrity.checkpointGet", {
				principal,
				checkpointKey: "bytes.test",
			}),
		).toEqual({});
		expect(db.query("SELECT count(*) n FROM core_request_results WHERE request_id='byte-denied'").get()).toEqual({
			n: 0,
		});
	});

	it("binds principal identity, rejects stale epochs, and exposes the replay retention boundary", () => {
		const handle = fixture();
		const payload = { checkpointKey: "ordering.test", expectedStatus: "running" };
		mutation(handle, "integrity.checkpointAttempt", "retained-attempt", payload);
		expect(() =>
			handle.call(
				"integrity.checkpointAttempt",
				{ ...payload, principal: { ...principal, operatorId: "different" }, requestId: "retained-attempt", now },
				"retained-attempt",
			),
		).toThrow();
		const expired = handle.call<IntegrityCheckpointAttemptResponse>(
			"integrity.checkpointAttempt",
			{ ...payload, principal, requestId: "retained-attempt", now: "2026-12-12T14:00:00.000Z" },
			"retained-attempt",
		);
		expect(expired.checkpoint.attemptCount).toBe(2);
		handle.connection().exec("UPDATE core_owner SET epoch=epoch+1");
		expect(() => mutation(handle, "integrity.checkpointAttempt", "stale-attempt", payload)).toThrow("stale");
		expect(
			handle.call<IntegrityCheckpointGetResponse>("integrity.checkpointGet", {
				principal,
				checkpointKey: "ordering.test",
			}).checkpoint?.attemptCount,
		).toBe(2);
	});

	it("rolls back repair and its receipt when the structured audit fails", () => {
		const handle = fixture();
		corrupt(handle);
		handle
			.connection()
			.exec(
				"CREATE TRIGGER deny_integrity_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT,'integrity audit unavailable'); END",
			);
		const expectedCheck = check(handle, "table", "telemetry_events");
		const version = handle.connection().query("PRAGMA schema_version").get<{ schema_version: number }>();
		expect(() =>
			mutation(handle, "integrity.telemetryRepair", "repair-rollback", {
				actor: "operator",
				reason: "Repair damaged telemetry index",
				expectedCheck,
				expectedSchemaVersion: version?.schema_version,
			}),
		).toThrow("integrity audit unavailable");
		expect(check(handle, "table", "telemetry_events").ok).toBe(false);
		expect(handle.connection().query("SELECT count(*) n FROM audit_events").get()).toEqual({ n: 0 });
		expect(
			handle.connection().query("SELECT count(*) n FROM core_request_results WHERE request_id='repair-rollback'").get(),
		).toEqual({ n: 0 });
	});
});
