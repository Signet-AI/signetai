import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MAINTENANCE_CAPS,
	open,
	openConnection,
	type CoreHandle,
	type IntegrityCheckResponse,
	type IntegrityCheckpointGetResponse,
	type IntegrityCheckpointAttemptResponse,
	type IntegrityCheckpointResolveParkedResponse,
	type IntegrityFullCheckResponse,
	type IntegrityStepResponse,
	type IntegrityTelemetryRepairResponse,
	type OwnerAdmission,
} from "../index";
import { seedIndexFixture } from "./integrity-index-fixture";

setDefaultTimeout(120_000);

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
function mutation<T>(
	handle: CoreHandle,
	op: string,
	requestId: string,
	payload: Readonly<Record<string, unknown>>,
	admission?: OwnerAdmission,
): T {
	return handle.call(op, { principal, requestId, now, ...payload }, requestId, admission);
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
	it("checks cached FTS tables after another admitted writer commits", () => {
		const handle = fixture();
		const writer = open(handle.connection().filename, {
			networkFilesystem: false,
			now,
			lock: "external",
			joinEpoch: handle.epoch,
		});
		try {
			for (const mode of ["quick", "full", "table"] as const) {
				const table = `cached_fts_${mode}`;
				writer.connection().exec(`CREATE VIRTUAL TABLE ${table} USING fts5(content)`);
				handle.connection().query(`SELECT rowid FROM ${table}`).all();
				writer.connection().prepare(`INSERT INTO ${table}(content) VALUES(?)`).run("committed evidence");
				expect(check(handle, mode, mode === "table" ? table : undefined)).toMatchObject({
					ok: true,
					phase: "complete",
					messages: ["ok"],
				});
			}
			corrupt(handle);
			expect(check(handle, "full").ok).toBe(false);
		} finally {
			writer.close();
		}
	});

	it("reports corrupt FTS structure records instead of losing the integrity result", () => {
		const handle = fixture();
		const db = handle.connection();
		db.exec("CREATE VIRTUAL TABLE damaged_fts USING fts5(content); INSERT INTO damaged_fts VALUES('evidence')");
		db.query("SELECT rowid FROM damaged_fts").all();
		const writer = open(db.filename, { networkFilesystem: false, now, lock: "external", joinEpoch: handle.epoch });
		try {
			writer
				.connection()
				.exec(
					"UPDATE damaged_fts_data SET block=x'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' WHERE id=10",
				);
		} finally {
			writer.close();
		}
		const reader = open(db.filename, { networkFilesystem: false, now, readonly: true });
		try {
			for (const mode of ["quick", "full"] as const) {
				const result = check(reader, mode);
				expect(result.ok).toBe(false);
				expect(result.phase).toBe("complete");
				expect(result.messages.join(" ")).toContain('corrupt structure record for table "damaged_fts"');
			}
		} finally {
			reader.close();
		}
	});

	it("preserves PRAGMA results when an external-content FTS content table is absent", () => {
		const handle = fixture();
		const db = handle.connection();
		db.exec(
			"CREATE TABLE missing_content(body); CREATE VIRTUAL TABLE external_fts USING fts5(body,content='missing_content'); DROP TABLE missing_content",
		);
		for (const mode of ["quick", "full"] as const) {
			expect(check(handle, mode)).toMatchObject({ ok: true, phase: "complete", messages: ["ok"] });
		}
	});

	it("visits digit-suffixed catalog objects in cursor order", () => {
		const handle = fixture();
		handle.connection().exec("CREATE TABLE zz(v); CREATE TABLE zz1(v); CREATE TABLE zz2(v); CREATE TABLE zz_x(v)");
		const visited = new Set<string>();
		for (let i = 0; i < 1500; i++) {
			const result = mutation<IntegrityStepResponse>(handle, "integrity.step", `catalog-${i}`, {
				checkpointKey: "catalog.order",
				scope,
				limits: budget,
			});
			visited.add(result.cursor);
			if (!result.hasMore) break;
		}
		for (const name of ["zz", "zz1", "zz2", "zz_x"]) expect(visited.has(`${name}:table`)).toBe(true);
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
		expect(cp?.objectCursor.split("\u001f")[0]).toBe("aaa_integrity_scan:table");
		expect(cp).toMatchObject({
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

	it("durably replays a physically failed object without touching it again", () => {
		const handle = fixture();
		const db = handle.connection();
		db.exec("CREATE TABLE aaa_physical(payload TEXT); INSERT INTO aaa_physical VALUES('a'),('b'),('c')");
		const path = db.query("PRAGMA database_list").get<{ file: string }>()?.file;
		const page = db
			.query("SELECT rootpage FROM sqlite_schema WHERE name='aaa_physical'")
			.get<{ rootpage: number }>()?.rootpage;
		const size = db.query("PRAGMA page_size").get<{ page_size: number }>()?.page_size;
		if (path === undefined || page === undefined || size === undefined) throw new Error("Missing physical fixture");
		db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA shrink_memory");
		const file = openSync(path, "r+");
		try {
			writeSync(file, Buffer.from([0xff]), 0, 1, (page - 1) * size);
		} finally {
			closeSync(file);
		}
		const payload = { checkpointKey: "physical.step", scope, limits: budget, largeTableRows: 2, scanChunkRows: 2 };
		const first = mutation<IntegrityStepResponse>(handle, "integrity.step", "physical-failed", payload);
		expect(first).toMatchObject({ cursor: "aaa_physical:table", failedTables: 1, checkpoint: { failedTables: 1 } });
		expect(first.messages.join(" ")).toContain("malformed");
		expect(mutation(handle, "integrity.step", "physical-failed", payload)).toEqual(first);
		const next = mutation<IntegrityStepResponse>(handle, "integrity.step", "physical-next", payload);
		expect(next.cursor).not.toBe(first.cursor);
		expect(next.failedTables).toBe(1);
		expect(mutation(handle, "integrity.step", "physical-failed", payload)).toEqual(first);
		expect(db.query("SELECT count(*) n FROM core_request_results WHERE request_id='physical-failed'").get()).toEqual({
			n: 1,
		});
	});

	it("replays a committed step without rescanning a terminal checkpoint and still fences stale owners", () => {
		const handle = fixture();
		const db = handle.connection();
		db.exec("CREATE TABLE aaa_replay(payload TEXT); INSERT INTO aaa_replay VALUES('a'),('b'),('c')");
		const payload = {
			checkpointKey: "replay.step",
			expectedSchemaVersion: db.query("PRAGMA schema_version").get<{ schema_version: number }>()?.schema_version,
			scope,
			largeTableRows: 2,
			scanChunkRows: 2,
			limits: { ...budget, maxRows: 2 },
		};
		const first = mutation<IntegrityStepResponse>(handle, "integrity.step", "step-replay", payload);
		db.exec(
			"UPDATE db_integrity_checkpoints SET status='failed:integrity-unverified' WHERE checkpoint_key='replay.step'",
		);
		expect(mutation(handle, "integrity.step", "step-replay", payload)).toEqual(first);
		expect(() => mutation(handle, "integrity.step", "step-new", payload)).toThrow("Terminal checkpoint");
		expect(db.query("SELECT count(*) n FROM core_request_results WHERE request_id='step-new'").get()).toEqual({ n: 0 });
		expect(() => mutation(handle, "integrity.step", "step-replay", { ...payload, checkpointKey: "other" })).toThrow();
		db.exec("CREATE TABLE aab_replay_schema(value TEXT)");
		expect(mutation(handle, "integrity.step", "step-replay", payload)).toEqual(first);
		db.exec("UPDATE core_owner SET epoch=epoch+1");
		expect(() => mutation(handle, "integrity.step", "step-replay", payload)).toThrow("stale");
		expect(db.query("SELECT count(*) n FROM core_request_results WHERE request_id='step-replay'").get()).toEqual({
			n: 1,
		});
	});

	it("finishes the sweep and repairs telemetry despite unrelated physical corruption", () => {
		const handle = fixture();
		corrupt(handle);
		const db = handle.connection();
		db.exec("CREATE TABLE aaa_unrelated(value TEXT); INSERT INTO aaa_unrelated VALUES('evidence')");
		const path = db.query("PRAGMA database_list").get<{ file: string }>()?.file;
		const page = db
			.query("SELECT rootpage FROM sqlite_schema WHERE name='aaa_unrelated'")
			.get<{ rootpage: number }>()?.rootpage;
		const size = db.query("PRAGMA page_size").get<{ page_size: number }>()?.page_size;
		if (path === undefined || page === undefined || size === undefined) throw new Error("Missing corruption fixture");
		db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA shrink_memory");
		const file = openSync(path, "r+");
		try {
			writeSync(file, Buffer.from([0xff]), 0, 1, (page - 1) * size);
		} finally {
			closeSync(file);
		}
		const payload = { checkpointKey: "unrelated.sweep", scope, limits: budget };
		let result = mutation<IntegrityStepResponse>(handle, "integrity.step", "unrelated-0", payload);
		expect(result.failedTables).toBe(1);
		for (let i = 1; result.hasMore && i < 1500; i++)
			result = mutation<IntegrityStepResponse>(handle, "integrity.step", `unrelated-${i}`, payload);
		expect(result).toMatchObject({ status: "complete", hasMore: false, failedTables: 1 });
		expect(check(handle, "table", "telemetry_events").ok).toBe(true);
	});

	it("repairs telemetry detected by the read scan only inside the fenced checkpoint commit", () => {
		const handle = fixture();
		corrupt(handle);
		const db = handle.connection();
		db.exec(
			"INSERT INTO db_integrity_checkpoints(checkpoint_key,cursor,schema_version,updated_at) VALUES('repair.step',char(65534),(SELECT schema_version FROM pragma_schema_version),'before'); CREATE TEMP TRIGGER deny_sweep_audit BEFORE INSERT ON main.audit_events BEGIN SELECT RAISE(ABORT,'sweep audit unavailable'); END",
		);
		const payload = { checkpointKey: "repair.step", scope, limits: budget };
		const detected = mutation<IntegrityStepResponse>(handle, "integrity.step", "sweep-detect", payload);
		expect(detected).toMatchObject({ status: "running", hasMore: true, failedTables: 0, messages: [] });
		expect(db.query("SELECT count(*) n FROM audit_events").get()).toEqual({ n: 0 });
		const before = db.query("SELECT * FROM db_integrity_checkpoints WHERE checkpoint_key='repair.step'").get();
		expect(() => mutation(handle, "integrity.step", "sweep-repair", payload)).toThrow("sweep audit unavailable");
		expect(db.query("SELECT * FROM db_integrity_checkpoints WHERE checkpoint_key='repair.step'").get()).toEqual(before);
		expect(db.query("SELECT count(*) n FROM core_request_results WHERE request_id='sweep-repair'").get()).toEqual({
			n: 0,
		});
		expect(check(handle, "table", "telemetry_events").ok).toBe(false);
		db.exec("DROP TRIGGER deny_sweep_audit");
		let result = mutation<IntegrityStepResponse>(handle, "integrity.step", "sweep-repair", payload);
		expect(mutation(handle, "integrity.step", "sweep-repair", payload)).toEqual(result);
		expect(db.query("SELECT count(*) n FROM audit_events WHERE id='integrity:sweep-repair'").get()).toEqual({ n: 1 });
		for (let i = 0; result.hasMore && i < 65; i++)
			result = mutation<IntegrityStepResponse>(handle, "integrity.step", `sweep-repair-${i}`, payload);
		expect(result).toMatchObject({
			status: "complete",
			failedTables: 0,
			checkpoint: { failedTables: 0 },
			messages: [],
			reindexed: expect.arrayContaining(["fixture_telemetry_mismatch"]),
		});
		expect(check(handle, "table", "telemetry_events").ok).toBe(true);
		expect(
			db.query("SELECT count(*) n FROM audit_events WHERE action='database.telemetry_indexes.repair'").get(),
		).toEqual({ n: result.reindexed?.length });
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

	it("admits the full-check work cap only for full checks", () => {
		const handle = fixture();
		const fullBudget = { ...budget, maxWorkUnits: MAINTENANCE_CAPS.maxFullCheckWorkUnits };
		expect(MAINTENANCE_CAPS.maxFullCheckWorkUnits).toBeGreaterThan(MAINTENANCE_CAPS.maxWorkUnits);
		expect(
			handle.call<IntegrityCheckResponse>("integrity.check", { principal, mode: "full", budget: fullBudget }),
		).toMatchObject({
			ok: true,
			phase: "complete",
		});
		expect(() => handle.call("integrity.check", { principal, mode: "quick", budget: fullBudget })).toThrow("caps");
		expect(() =>
			handle.call("integrity.check", {
				principal,
				mode: "full",
				budget: { ...fullBudget, maxWorkUnits: MAINTENANCE_CAPS.maxFullCheckWorkUnits + 1 },
			}),
		).toThrow("caps");
	});

	function parkedCheckpoint(handle: CoreHandle, key = "database.migration-verify:signet.db.bak-v175-1"): string {
		handle
			.connection()
			.prepare(
				"INSERT OR REPLACE INTO db_integrity_checkpoints(checkpoint_key,status,attempt_count,schema_version,updated_at) VALUES(?,?,8,(SELECT schema_version FROM pragma_schema_version),'before')",
			)
			.run(key, "degraded:integrity-unverified");
		return key;
	}
	function checkpointStatus(handle: CoreHandle, key: string): string | undefined {
		return handle.call<IntegrityCheckpointGetResponse>("integrity.checkpointGet", { principal, checkpointKey: key })
			.checkpoint?.status;
	}
	const fullBudget = () => ({ ...budget, maxWorkUnits: MAINTENANCE_CAPS.maxFullCheckWorkUnits });

	it("never resolves a parked checkpoint from a caller-supplied check result", () => {
		const handle = fixture();
		const key = parkedCheckpoint(handle);
		const quick = check(handle, "quick");
		expect(quick.ok).toBe(true);
		for (const [requestId, forged] of [
			["quick-result", { status: "complete", verification: quick }],
			["forged-result", { status: "complete", verification: { ...quick, checked: 1_000_000 } }],
			["result-only", { verification: quick, budget: fullBudget() }],
		] as const) {
			expect(() =>
				mutation(handle, "integrity.checkpointResolveParked", requestId, {
					checkpointKey: key,
					actor: "operator",
					reason: "forged",
					...forged,
				}),
			).toThrow();
			expect(checkpointStatus(handle, key)).toBe("degraded:integrity-unverified");
		}
		expect(handle.connection().query("SELECT count(*) n FROM audit_events").get()).toEqual({ n: 0 });
	});

	it("resolves a parked checkpoint only from the owner's own full check", () => {
		const handle = fixture();
		const db = handle.connection();
		const key = parkedCheckpoint(handle);
		const resolve = (requestId: string, payload: Readonly<Record<string, unknown>> = {}) =>
			mutation<{ checkpoint: { status: string }; auditId?: string | null; messages: string[]; checked: number }>(
				handle,
				"integrity.checkpointResolveParked",
				requestId,
				{ checkpointKey: key, actor: "operator", reason: "manual re-verify", budget: fullBudget(), ...payload },
			);
		expect(() => resolve("wrong-key", { checkpointKey: "database.quick-check" })).toThrow("migration verification");
		expect(() => resolve("blank-actor", { actor: " " })).toThrow("bounded actor");
		expect(() =>
			resolve("over-cap", { budget: { ...budget, maxWorkUnits: MAINTENANCE_CAPS.maxFullCheckWorkUnits + 1 } }),
		).toThrow("caps");
		const incomplete = resolve("incomplete", { budget: { ...budget, maxWorkUnits: 1 } });
		expect(incomplete).toMatchObject({
			checkpoint: { status: "degraded:integrity-unverified" },
			messages: ["Maintenance work budget exceeded"],
		});
		expect(incomplete.auditId ?? null).toBeNull();
		expect(db.query("SELECT count(*) n FROM audit_events").get()).toEqual({ n: 0 });
		const resolved = resolve("resolve");
		expect(resolved).toMatchObject({
			checkpoint: { status: "complete" },
			auditId: "integrity:resolve",
			messages: ["ok"],
		});
		expect(resolve("resolve")).toEqual(resolved);
		expect(() => resolve("again")).toThrow("not parked");
		expect(() =>
			mutation(handle, "integrity.checkpointTerminal", "terminal-still-closed", {
				checkpointKey: key,
				expectedStatus: "complete",
				status: "degraded:integrity-unverified",
			}),
		).toThrow("conflict");
		expect(db.query("SELECT action,target_id FROM audit_events WHERE id='integrity:resolve'").get()).toEqual({
			action: "database.migration_verify.resolve_parked",
			target_id: key,
		});
	});

	it.skipIf(process.platform === "win32")(
		"refuses to open a parent-bound connection whose expected parent is not the current parent",
		() => {
			const root = mkdtempSync(join(tmpdir(), "integrity-parent-"));
			try {
				expect(() =>
					open(join(root, "signet.db"), { networkFilesystem: false, now, bindToParent: process.pid }),
				).toThrow("DB owner parent exited; commit refused");
				const bound = open(join(root, "signet.db"), { networkFilesystem: false, now, bindToParent: process.ppid });
				bound.close();
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("refuses explicit and autocommit writes on a retired connection only", () => {
		const root = mkdtempSync(join(tmpdir(), "integrity-retirement-"));
		const path = join(root, "signet.db");
		const owner = open(path, { networkFilesystem: false, now, bindToParent: process.ppid, lock: "external" });
		const db = owner.connection();
		try {
			db.exec("CREATE TABLE retirement_fixture (n INTEGER); INSERT INTO retirement_fixture VALUES (1)");
			db.exec("CREATE TEMP TABLE retirement_cache (n INTEGER)");
			db.prepare("ATTACH DATABASE ? AS attached").run(join(root, "attached.db"));
			db.exec("CREATE TABLE attached.retirement_fixture (n INTEGER)");
			db.exec("BEGIN IMMEDIATE; INSERT INTO retirement_fixture VALUES (2)");
			owner.retireWrites();
			expect(() => db.exec("COMMIT")).toThrow(expect.objectContaining({ code: "DB_OWNER_RETIRING" }));
			expect(db.inTransaction).toBe(false);
			db.prepare("INSERT INTO temp.retirement_cache VALUES (?)").run(1);
			db.exec("DELETE FROM temp.retirement_cache WHERE n = 2");
			expect(db.query("SELECT n FROM temp.retirement_cache").all()).toEqual([{ n: 1 }]);
			db.exec("DELETE FROM temp.retirement_cache");
			expect(db.query("SELECT n FROM temp.retirement_cache").all()).toEqual([]);
			expect(() => db.exec("INSERT INTO attached.retirement_fixture VALUES (1)")).toThrow(
				expect.objectContaining({ code: "DB_OWNER_RETIRING" }),
			);
			expect(db.query("SELECT n FROM attached.retirement_fixture").all()).toEqual([]);
			expect(() => db.prepare("INSERT INTO retirement_fixture VALUES (?)").run(3)).toThrow(
				"DB owner is retiring; commit refused",
			);
			expect(db.query("SELECT n FROM retirement_fixture").all()).toEqual([{ n: 1 }]);
			const other = open(path, { networkFilesystem: false, now, repair: true });
			try {
				const autocommit = other.connection();
				expect(autocommit.epoch).toBe(0);
				autocommit.exec("INSERT INTO retirement_fixture VALUES (4)");
				other.retireWrites();
				expect(autocommit.inTransaction).toBe(false);
				expect(() => autocommit.exec("INSERT INTO retirement_fixture VALUES (5)")).toThrow(
					expect.objectContaining({ code: "DB_OWNER_RETIRING" }),
				);
				expect(db.query("SELECT n FROM retirement_fixture ORDER BY n").all()).toEqual([{ n: 1 }, { n: 4 }]);
			} finally {
				other.close();
			}
		} finally {
			owner.close();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		["epoch-owning", { lock: "external" }],
		["autocommit", { repair: true }],
	] as const)("reports a refused RETURNING commit instead of its rows on an %s connection", (_name, options) => {
		const root = mkdtempSync(join(tmpdir(), "integrity-returning-"));
		const path = join(root, "signet.db");
		open(path, { networkFilesystem: false, now }).close();
		const owner = open(path, { networkFilesystem: false, now, ...options });
		const db = owner.connection();
		try {
			db.exec("CREATE TABLE returning_fixture (n INTEGER); CREATE TEMP TABLE returning_cache (n INTEGER)");
			const insert = db.prepare("INSERT INTO returning_fixture VALUES (7), (8) RETURNING n");
			expect(insert.get()).toEqual({ n: 7 });
			owner.retireWrites();
			const retired = expect.objectContaining({ code: "DB_OWNER_RETIRING" });
			for (const read of [
				() => insert.get(),
				() => insert.all(),
				() => insert.values(),
				() => insert.iterate().next(),
				() => db.prepare("UPDATE returning_fixture SET n = 9 RETURNING n").get(),
				() => db.prepare("DELETE FROM returning_fixture RETURNING n").get(),
			])
				expect(read).toThrow(retired);
			expect(db.inTransaction).toBe(false);
			expect(db.query("SELECT n FROM returning_fixture ORDER BY n").all()).toEqual([{ n: 7 }, { n: 8 }]);
			expect(db.prepare("INSERT INTO temp.returning_cache VALUES (1), (2) RETURNING n").get()).toEqual({ n: 1 });
			expect(db.query("SELECT n FROM temp.returning_cache ORDER BY n").all()).toEqual([{ n: 1 }, { n: 2 }]);
		} finally {
			owner.close();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("refuses native maintenance writes and snapshot publication after retirement", () => {
		const root = mkdtempSync(join(tmpdir(), "integrity-retired-maintenance-"));
		const owner = open(join(root, "signet.db"), { networkFilesystem: false, now, deferMigrations: true });
		const db = owner.connection();
		try {
			db.exec(`CREATE TABLE fixture (data BLOB); CREATE INDEX fixture_index ON fixture(length(data));
				WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<500)
				INSERT INTO fixture SELECT randomblob(4000) FROM rows;
				DELETE FROM fixture; INSERT INTO fixture VALUES (X'01')`);
			const pages = () => db.query<{ page_count: number }>("PRAGMA page_count").get()?.page_count;
			const before = pages();
			expect(before).toBeGreaterThan(500);
			const preparedVacuum = db.prepare("VACUUM");
			owner.retireWrites();
			const retired = expect.objectContaining({ code: "DB_OWNER_RETIRING" });
			expect(() => preparedVacuum.run()).toThrow(retired);
			expect(() => db.exec("VACUUM")).toThrow(retired);
			const destination = join(root, "retired-snapshot.db");
			expect(() =>
				owner.call("storage.snapshot", { destination, now, principal, budget, freeBytes: 2_000_000_000 }),
			).toThrow(retired);
			expect(existsSync(destination)).toBe(false);
			for (const sql of [
				"REINDEX",
				"ANALYZE",
				"PRAGMA optimize",
				"PRAGMA incremental_vacuum(2)",
				'PRAGMA "main"."wal_checkpoint"(TRUNCATE)',
				"PRAGMA journal_mode=DELETE",
			])
				expect(() => db.exec(sql)).toThrow(retired);
			expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
			expect(pages()).toBe(before);
			expect(db.query("SELECT hex(data) AS data FROM fixture").all()).toEqual([{ data: "01" }]);
		} finally {
			owner.close();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform !== "win32")("opens a connection with a no-op parent binding on Windows", () => {
		const root = mkdtempSync(join(tmpdir(), "integrity-parent-"));
		try {
			const bound = open(join(root, "signet.db"), { networkFilesystem: false, now, bindToParent: process.pid });
			bound.close();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"rolls back a parked resolution whose bound parent exited before commit",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "integrity-orphan-"));
			const path = join(root, "signet.db");
			const resultPath = join(root, "result.json");
			const key = "database.migration-verify:signet.db.bak-v175-1";
			const setup = open(path, { networkFilesystem: false, now });
			setup
				.connection()
				.exec(
					"CREATE TABLE IF NOT EXISTS db_integrity_checkpoints(checkpoint_key TEXT PRIMARY KEY,cursor TEXT NOT NULL DEFAULT '',checked_tables INTEGER NOT NULL DEFAULT 0,failed_tables INTEGER NOT NULL DEFAULT 0,pages_checked INTEGER NOT NULL DEFAULT 0,bytes_checked INTEGER NOT NULL DEFAULT 0,attempt_count INTEGER NOT NULL DEFAULT 0,skipped_objects INTEGER NOT NULL DEFAULT 0,scanned_objects INTEGER NOT NULL DEFAULT 0,object_cursor TEXT NOT NULL DEFAULT '',object_rowid INTEGER,schema_version INTEGER NOT NULL DEFAULT -1,status TEXT NOT NULL DEFAULT 'running',updated_at TEXT NOT NULL)",
				);
			parkedCheckpoint(setup, key);
			setup.close();
			let childPid: number | undefined;
			try {
				const parent = Bun.spawn(
					[process.execPath, join(import.meta.dir, "support/orphaned-resolution.ts"), "parent", path, key, resultPath],
					{ stdout: "ignore", stderr: "inherit" },
				);
				expect(await parent.exited).toBe(0);
				childPid = Number(readFileSync(`${resultPath}.pid`, "utf8"));
				const deadline = Date.now() + 60_000;
				while (!existsSync(resultPath) && Date.now() < deadline) await Bun.sleep(25);
				const outcome: unknown = JSON.parse(readFileSync(resultPath, "utf8"));
				if (typeof outcome !== "object" || outcome === null) throw new Error("Invalid orphan result");
				expect("ok" in outcome ? outcome.ok : undefined).toBeUndefined();
				expect(outcome).toMatchObject({ error: "DB owner parent exited; commit refused", code: "OWNER_ORPHANED" });
				const after = open(path, { networkFilesystem: false, now });
				try {
					expect(checkpointStatus(after, key)).toBe("degraded:integrity-unverified");
					expect(
						after
							.connection()
							.query("SELECT count(*) n FROM audit_events WHERE action='database.migration_verify.resolve_parked'")
							.get(),
					).toEqual({ n: 0 });
				} finally {
					after.close();
				}
			} finally {
				if (childPid !== undefined && Number.isSafeInteger(childPid) && childPid > 0) {
					try {
						process.kill(childPid, "SIGKILL");
					} catch {}
				}
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"fails the orphan handshake when the child cannot open its database",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "integrity-orphan-handshake-"));
			const parent = Bun.spawn(
				[
					process.execPath,
					join(import.meta.dir, "support/orphaned-resolution.ts"),
					"parent",
					root,
					"unused",
					join(root, "result"),
				],
				{ stdout: "ignore", stderr: "pipe" },
			);
			const timeout = setTimeout(() => parent.kill("SIGKILL"), 5_000);
			try {
				const [code, stderr] = await Promise.all([parent.exited, new Response(parent.stderr).text()]);
				expect(code).toBe(1);
				expect(stderr).toContain("Resolution child exited before its handshake");
			} finally {
				clearTimeout(timeout);
				if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
				await parent.exited;
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("records failed from the owner's own check when the database has findings", () => {
		const handle = fixture();
		corrupt(handle);
		const key = parkedCheckpoint(handle);
		const resolved = mutation<{ checkpoint: { status: string }; auditId?: string | null; messages: string[] }>(
			handle,
			"integrity.checkpointResolveParked",
			"corrupt",
			{ checkpointKey: key, actor: "operator", reason: "manual re-verify", budget: fullBudget() },
		);
		expect(resolved.checkpoint.status).toBe("failed:integrity-unverified");
		expect(resolved.auditId).toBe("integrity:corrupt");
		expect(resolved.messages.join(" ")).toContain("fixture_telemetry_mismatch");
	});

	function sweepFrom(
		handle: CoreHandle,
		key: string,
		cursor: string,
		payload: Readonly<Record<string, unknown>>,
		afterStep?: (step: IntegrityStepResponse) => void,
		stopAt?: string,
		objectCursor = "",
		beforeStep?: () => void,
	): {
		readonly last: IntegrityStepResponse | undefined;
		readonly failures: readonly string[];
		readonly messages: readonly string[];
	} {
		handle
			.connection()
			.prepare(
				"INSERT INTO db_integrity_checkpoints(checkpoint_key,cursor,object_cursor,schema_version,updated_at) VALUES(?,?,?,(SELECT schema_version FROM pragma_schema_version),'before')",
			)
			.run(key, cursor, objectCursor);
		let last: IntegrityStepResponse | undefined;
		const failures: string[] = [];
		const messages: string[] = [];
		for (let i = 0; i < 400 && last?.hasMore !== false; i++) {
			beforeStep?.();
			try {
				last = mutation<IntegrityStepResponse>(handle, "integrity.step", `${key}-${i}`, {
					checkpointKey: key,
					scope,
					limits: budget,
					...payload,
				});
				messages.push(...last.messages);
			} catch (error) {
				failures.push(error instanceof Error ? error.message : String(error));
				continue;
			}
			afterStep?.(last);
			if (last.cursor === stopAt) break;
		}
		return { last, failures, messages };
	}

	function sweepIndex(
		handle: CoreHandle,
		key: string,
		table: string,
		chunk: number,
		resume: Readonly<Record<string, unknown>> = {},
	): {
		readonly last: IntegrityStepResponse | undefined;
		readonly failures: readonly string[];
		readonly pages: readonly string[];
	} {
		const cursor = `${table}:table`;
		const pages: string[] = [];
		const { last, failures } = sweepFrom(
			handle,
			key,
			`${table}:`,
			{ largeTableRows: 1, scanChunkRows: chunk },
			(step) => pages.push(step.checkpoint.objectCursor),
			cursor,
			`${cursor}\u001f${JSON.stringify({ index: 0, coverage: [`${table}_i`], ...resume })}`,
		);
		return { last, failures, pages };
	}

	function expectVerified(handle: CoreHandle, key: string, table: string, order: string, chunk: number): void {
		const { last, failures, pages } = sweepIndex(handle, key, table, chunk);
		expect(failures.slice(0, 1), key).toEqual([]);
		expect(last, key).toMatchObject({ cursor: `${table}:table`, failedTables: 0, unverifiedIndexes: [] });
		const visited: number[] = [];
		for (const page of pages) {
			const match = /"key":\[.*?\{"i":"(-?\d+)"\}\]/.exec(page);
			if (match && visited.at(-1) !== Number(match[1])) visited.push(Number(match[1]));
		}
		const want = handle
			.connection()
			.prepare(order)
			.all()
			.map((row) => Number(row.rowid));
		const ends = [-1, ...visited.map((rowid) => want.indexOf(rowid)), want.length];
		const gaps = ends.slice(1).map((end, i) => end - Number(ends[i]));
		expect(
			gaps.filter((gap) => gap < 1 || gap > chunk),
			`${key}: visited ${visited.join()} of ${want.join()}`,
		).toEqual([]);
	}

	it("detects telemetry index corruption that a 100,001-row table hides from the full check", () => {
		const handle = fixture();
		handle
			.connection()
			.exec(
				"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100001) INSERT INTO telemetry_events(id,event,timestamp,properties,created_at) SELECT 'bulk-'||i,'event-'||(i%17),printf('2026-12-%02dT%05d',1+i%28,i),'{}','fixed' FROM n",
			);
		corrupt(handle);
		expect(check(handle, "table", "telemetry_events").ok).toBe(false);
		const { last, failures } = sweepFrom(handle, "telemetry.reviewer", String.fromCharCode(0xfffe), {
			limits: budget,
		});
		expect(failures).toEqual([]);
		expect(last).toMatchObject({ status: "complete", hasMore: false, failedTables: 1, unverifiedIndexes: [] });
		expect(last?.messages.join(" ")).toContain("fixture_telemetry_mismatch");
		expect(last?.messages[0]).toMatch(
			/[1-9]\d* rows missing index entries, [1-9]\d* index entries without a matching row/,
		);
		expect(check(handle, "table", "telemetry_events").ok).toBe(false);
	});

	it("cross-checks expression, descending, partial and collated indexes without false findings", () => {
		const handle = fixture();
		handle
			.connection()
			.exec(
				"CREATE TABLE zzzz_shapes(a TEXT, b INTEGER, c TEXT, d TEXT NOT NULL DEFAULT (datetime('now'))); CREATE INDEX zzzz_shapes_created ON zzzz_shapes(d DESC); CREATE INDEX zzzz_shapes_expr ON zzzz_shapes(lower(a), b DESC); CREATE INDEX zzzz_shapes_partial ON zzzz_shapes(c) WHERE c IS NOT NULL; CREATE INDEX zzzz_shapes_nocase ON zzzz_shapes(a COLLATE NOCASE); CREATE UNIQUE INDEX zzzz_shapes_unique ON zzzz_shapes(b, c); CREATE INDEX \"zzzz_shapes(paren\" ON [zzzz_shapes](coalesce(a, ')x(') ASC, b); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500) INSERT INTO zzzz_shapes(a,b,c) SELECT CASE WHEN i%7=0 THEN NULL ELSE 'Name'||(i%11) END, CASE WHEN i%5=0 THEN NULL ELSE i%13 END, CASE WHEN i%3=0 THEN NULL ELSE 'c'||i END FROM n",
			);
		const { last, failures } = sweepFrom(handle, "shapes.clean", "zzzz", {
			largeTableRows: 10,
			scanChunkRows: 64,
			limits: { ...budget, maxRows: 64 },
		});
		expect(failures).toEqual([]);
		expect(last).toMatchObject({ status: "complete", hasMore: false, failedTables: 0, unverifiedIndexes: [] });
		expect(last?.checkpoint.scannedTables).toBe(1);
	});

	it("finds missing and orphaned index entries on any chunk-read table", () => {
		const handle = fixture();
		handle
			.connection()
			.exec(
				"CREATE TABLE zzzz_swap(a TEXT, b TEXT); CREATE INDEX zzzz_swap_a ON zzzz_swap(a); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<300) INSERT INTO zzzz_swap SELECT 'a'||i, 'b'||i FROM n; PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql='CREATE TABLE zzzz_swap(b TEXT, a TEXT)' WHERE name='zzzz_swap'; PRAGMA writable_schema=RESET",
			);
		const { last, failures, messages } = sweepFrom(handle, "swap.corrupt", "zzzz", {
			largeTableRows: 10,
			scanChunkRows: 64,
			limits: { ...budget, maxRows: 64 },
		});
		expect(failures).toEqual([]);
		expect(last).toMatchObject({ status: "complete", hasMore: false, failedTables: 1 });
		const cp = handle.call<IntegrityCheckpointGetResponse>("integrity.checkpointGet", {
			principal,
			checkpointKey: "swap.corrupt",
		}).checkpoint;
		expect(cp).toMatchObject({ failedTables: 1, scannedTables: 0 });
		expect(messages[0]).toContain("300 rows missing index entries, 300 index entries without a matching row");
		expect(messages.join(" ")).toContain("zzzz_swap_a");
	});

	it.each([false, true])("verifies chunked partial UNIQUE keys across pages (duplicate: %s)", (duplicate) => {
		const handle = fixture();
		const db = handle.connection();
		db.exec(
			"CREATE TABLE zzzz_unique(a TEXT, active INTEGER); CREATE INDEX zzzz_unique_a ON zzzz_unique(a COLLATE NOCASE) WHERE active = 1; WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<24) INSERT INTO zzzz_unique SELECT printf('z%03d', i),1 FROM n; INSERT INTO zzzz_unique VALUES (NULL,1),(NULL,1),('aa',1),('AA',0),('ab',1)",
		);
		if (duplicate) db.exec("UPDATE zzzz_unique SET a='AA' WHERE a='ab'");
		db.exec(
			"PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql='CREATE UNIQUE INDEX zzzz_unique_a ON zzzz_unique(a COLLATE NOCASE) WHERE active = 1' WHERE name='zzzz_unique_a'; PRAGMA writable_schema=RESET",
		);
		const { last, failures, messages } = sweepFrom(handle, "unique.keys", "zzzz", {
			largeTableRows: 4,
			scanChunkRows: 3,
			limits: { ...budget, maxRows: 64 },
		});
		expect(failures).toEqual([]);
		expect(last).toMatchObject({
			status: "complete",
			hasMore: false,
			failedTables: duplicate ? 1 : 0,
			unverifiedIndexes: [],
		});
		if (duplicate)
			expect(messages.join(" ")).toContain(
				"0 rows missing index entries, 0 index entries without a matching row, 1 duplicate index entries",
			);
	});

	it.each([
		["replace", "INSERT OR REPLACE INTO zzzz_live VALUES ('b',20)"],
		["delete and reinsert", "DELETE FROM zzzz_live WHERE k='b'; INSERT INTO zzzz_live VALUES ('b',9)"],
		["rename and reuse", "UPDATE zzzz_live SET k='zz' WHERE k='b'; INSERT INTO zzzz_live VALUES ('b',9)"],
	])("does not report duplicate UNIQUE keys after %s between pages", (_name, sql) => {
		const handle = fixture();
		const db = handle.connection();
		db.exec(
			"CREATE TABLE zzzz_live(k TEXT UNIQUE, v INTEGER); INSERT INTO zzzz_live VALUES ('a',1),('b',2),('c',3),('d',4)",
		);
		let wrote = false;
		const { last, failures, messages } = sweepFrom(
			handle,
			"unique.live",
			"zzzz",
			{
				largeTableRows: 1,
				scanChunkRows: 2,
			},
			(step) => {
				if (
					!wrote &&
					step.checkpoint.objectCursor.includes('"index":0') &&
					step.checkpoint.objectCursor.includes('{"i":"2"}]')
				) {
					db.exec(sql);
					wrote = true;
				}
			},
		);
		expect(wrote).toBe(true);
		expect(db.prepare("PRAGMA integrity_check(zzzz_live)").all()).toEqual([{ integrity_check: "ok" }]);
		expect(failures).toEqual([]);
		expect(messages).toEqual([]);
		expect(last).toMatchObject({ status: "complete", hasMore: false, failedTables: 0, unverifiedIndexes: [] });
	});

	it.each([1, 8])("verifies distinct malformed UTF-8 in UNIQUE text keys (page size %s)", (scanChunkRows) => {
		const handle = fixture();
		const db = handle.connection();
		db.exec(
			"CREATE TABLE zzzz_bytes(k TEXT UNIQUE); INSERT INTO zzzz_bytes VALUES (CAST(x'FE' AS TEXT)),(CAST(x'FF' AS TEXT)),('a'),('A'),(NULL),(NULL)",
		);
		expect(db.prepare("PRAGMA integrity_check(zzzz_bytes)").all()).toEqual([{ integrity_check: "ok" }]);
		let indexPages = 0;
		const { last, failures, messages } = sweepFrom(
			handle,
			"unique.bytes",
			"zzzz",
			{ largeTableRows: 1, scanChunkRows },
			(step) => {
				if (step.checkpoint.objectCursor.includes('"key":')) indexPages++;
			},
		);
		expect(failures).toEqual([]);
		expect(messages).toEqual([]);
		if (scanChunkRows === 1) expect(indexPages).toBe(6);
		expect(last).toMatchObject({
			status: "complete",
			failedTables: 0,
			unverifiedIndexes: [],
			checkpoint: { scannedTables: 1 },
		});
	});

	it.each(["ASC", "DESC"])("resumes one-row index pages across every SQLite key type (%s)", (order) => {
		const handle = fixture();
		const db = handle.connection();
		db.exec(`CREATE TABLE zzzz_keys(k);
				CREATE UNIQUE INDEX zzzz_keys_i ON zzzz_keys(k ${order});
				INSERT INTO zzzz_keys VALUES
					(NULL), (-1e999), (-9223372036854775808), (-5e-324), (-0.0), (5e-324),
					(9007199254740992.0), (9223372036854775807), (1.7976931348623157e308), (1e999),
					(''), (CAST(x'610062' AS TEXT)), (CAST(x'FE' AS TEXT)), (CAST(x'FF' AS TEXT)), (x'')`);
		db.prepare("INSERT INTO zzzz_keys VALUES (?)").run(Number.NaN);
		expect(db.prepare("SELECT typeof(k) AS kind FROM zzzz_keys WHERE rowid=16").get()).toEqual({ kind: "null" });
		expect(db.prepare("PRAGMA integrity_check(zzzz_keys)").all()).toEqual([{ integrity_check: "ok" }]);
		const orderBy = db.prepare(`SELECT rowid FROM zzzz_keys ORDER BY k ${order}, rowid`).all();
		const boundaries: number[] = [];
		const { last, failures, messages } = sweepFrom(
			handle,
			"unique.key-types",
			"zzzz",
			{ largeTableRows: 1, scanChunkRows: 1 },
			(step) => {
				const match = /\{"i":"(\d+)"\}\]/.exec(step.checkpoint.objectCursor);
				if (match) boundaries.push(Number(match[1]));
			},
		);
		expect(failures.slice(0, 1)).toEqual([]);
		expect(messages).toEqual([]);
		expect(boundaries.map((rowid) => ({ rowid }))).toEqual(orderBy);
		expect(last).toMatchObject({ status: "complete", hasMore: false, failedTables: 0, unverifiedIndexes: [] });
	});

	it.each([
		["legacy REAL", [{ r: null }, { i: "2" }]],
		["wrong width", [{ i: "2" }]],
	] as const)("restarts an index after a persisted %s cursor", (_kind, key) => {
		const handle = fixture();
		const db = handle.connection();
		const checkpointKey = "unique.restart";
		db.exec("CREATE TABLE zzzz_restart(k UNIQUE); INSERT INTO zzzz_restart VALUES ('a'),(1e999),('b'),('c')");
		let replaced = false;
		let nextCursor: string | undefined;
		const { last, failures, messages } = sweepFrom(
			handle,
			checkpointKey,
			"zzzz",
			{ largeTableRows: 1, scanChunkRows: 1 },
			(step) => {
				const cursor = step.checkpoint.objectCursor;
				if (replaced) {
					nextCursor ??= cursor;
					return;
				}
				if (!cursor.includes('{"i":"2"}]')) return;
				const changed = cursor.replace(/"key":\[.*?\](?=,"coverage")/, `"key":${JSON.stringify(key)}`);
				expect(changed).not.toBe(cursor);
				db.prepare("UPDATE db_integrity_checkpoints SET object_cursor=? WHERE checkpoint_key=?").run(
					`\0${JSON.stringify([changed, []])}`,
					checkpointKey,
				);
				replaced = true;
			},
		);
		expect(replaced).toBe(true);
		expect(db.prepare("PRAGMA integrity_check(zzzz_restart)").all()).toEqual([{ integrity_check: "ok" }]);
		expect(failures.at(0)).toBeUndefined();
		expect(nextCursor).toContain('{"i":"2"}]');
		expect(nextCursor).not.toContain('"r":null');
		expect(messages).toEqual([]);
		expect(last).toMatchObject({ status: "complete", hasMore: false, failedTables: 0, unverifiedIndexes: [] });
	});

	it.each([false, true])(
		"verifies the shipped native paths index in a chunked artifact sweep (legacy cursor: %s)",
		(legacy) => {
			const handle = fixture();
			const db = handle.connection();
			db.exec(`INSERT INTO memory_artifacts
		(source_path, source_sha256, source_kind, session_id, session_token, harness, captured_at, updated_at, content)
		VALUES ('/a', 'a', 'transcript', 'session-a', 'token-a', 'codex', '${now}', '${now}', 'a'),
		       ('/b', 'b', 'transcript', 'session-b', 'token-b', 'codex', '${now}', '${now}', 'b')`);
			expect(check(handle, "full").ok).toBe(true);
			let artifacts: IntegrityStepResponse | undefined;
			let restored = false;
			let restartedRows: number | undefined;
			const key = "artifacts.native-paths";
			const cursor = "memory_artifacts:table";
			const { last, failures } = sweepFrom(
				handle,
				key,
				"memory_artifact_tombstones:table",
				{ largeTableRows: 1, scanChunkRows: 64 },
				(step) => {
					if (restored) restartedRows ??= step.scannedRows;
					if (legacy && !restored && step.checkpoint.objectCursor.startsWith(`${cursor}\u001f`)) {
						db.prepare(
							"UPDATE db_integrity_checkpoints SET object_cursor=?, object_rowid='2' WHERE checkpoint_key=?",
						).run(cursor, key);
						restored = true;
					}
					if (step.cursor === cursor) artifacts = step;
				},
			);
			expect(failures).toEqual([]);
			expect(last?.checkpoint.unverifiedIndexes).toEqual([]);
			if (legacy) expect(restartedRows).toBe(2);
			expect(artifacts?.checkpoint.scannedTables).toBe(1);
			expect(last).toMatchObject({ status: "complete", phase: "complete", hasMore: false, failedTables: 0 });
		},
	);

	it("resumes 120 mixed-type partial index sweeps without missing or repeating rows", () => {
		const handle = fixture();
		const db = handle.connection();
		const values = [
			"NULL",
			"-5",
			"0",
			"7",
			"7.5",
			"'a'",
			"'A'",
			"'a '",
			"'B'",
			"''",
			"x''",
			"x'41'",
			"CAST(x'ff' AS TEXT)",
			"CAST(x'610062' AS TEXT)",
			"9e999",
			"-9e999",
			"9223372036854775807",
		];
		const types = ["", "TEXT", "INTEGER", "BLOB", "NUMERIC"];
		const collations = ["BINARY", "NOCASE", "RTRIM"];
		let seed = 1;
		const random = (max: number): number => {
			seed = (seed * 48271) % 2147483647;
			return seed % max;
		};
		const pick = (items: readonly string[]): string => {
			const value = items[random(items.length)];
			if (value === undefined) throw new Error("Empty fuzz choices");
			return value;
		};
		for (let trial = 0; trial < 120; trial++) {
			const keys = ["a", "b"].map((name) => `${name} COLLATE ${pick(collations)}${random(2) ? " DESC" : " ASC"}`);
			keys.splice(trial % 3, 0, "active");
			const order = keys.join(", ");
			db.exec(`CREATE TABLE zzzz_fuzz(a ${pick(types)}, active INTEGER, b ${pick(types)});
			CREATE INDEX zzzz_fuzz_i ON zzzz_fuzz(${order}) WHERE active=1;
			PRAGMA reverse_unordered_selects=${trial % 2 ? "ON" : "OFF"}`);
			const pool = Array.from({ length: 5 }, () => pick(values));
			const tie = `(${pick(pool)},1,${pick(pool)})`;
			const rows = Array.from({ length: 18 }, (_, i) =>
				i % 3 ? tie : `(${pick(pool)},${random(5) ? 1 : 0},${pick(pool)})`,
			);
			db.exec(`INSERT INTO zzzz_fuzz VALUES ${rows.join(",")}`);
			expectVerified(
				handle,
				`partial.fuzz-${trial}`,
				"zzzz_fuzz",
				`SELECT rowid FROM zzzz_fuzz NOT INDEXED WHERE active=1 ORDER BY ${order}, rowid`,
				1 + (Math.floor(trial / 6) % 4),
			);
			db.exec("DROP TABLE zzzz_fuzz");
		}
	});

	it("seeks past the saved duplicate count in the shipped partial index", () => {
		const handle = fixture();
		handle.connection().exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<24000)
		INSERT INTO memories_duplicate_hash_counts SELECT printf('%08d',i), i+1 FROM n`);
		const cursor = "memories_duplicate_hash_counts:table";
		const { last, failures } = sweepFrom(
			handle,
			"partial.counts",
			"memories_duplicate_hash_counts:",
			{ largeTableRows: 1, scanChunkRows: 384, limits: { ...budget, maxWorkUnits: 800 } },
			undefined,
			cursor,
		);
		expect(failures.slice(0, 1)).toEqual([]);
		expect(last).toMatchObject({ cursor, failedTables: 0, unverifiedIndexes: [], checkpoint: { scannedTables: 1 } });
	});

	it.each(["ASC", "DESC"])("bounds partial resume when the predicate also has a %s range", (order) => {
		const handle = fixture();
		const predicate = order === "ASC" ? "a > 0" : "a < 100000000";
		handle.connection().exec(`CREATE TABLE zzzz_range(a INTEGER, active INTEGER, b TEXT);
		CREATE INDEX zzzz_range_keys ON zzzz_range(a ${order}, active, b) WHERE ${predicate} AND active=1;
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<20000)
		INSERT INTO zzzz_range SELECT i,1,'v' FROM n`);
		const cursor = "zzzz_range:table";
		const { last, failures } = sweepFrom(
			handle,
			"partial.range",
			"zzzz_range:",
			{ largeTableRows: 1, scanChunkRows: 192, limits: { ...budget, maxWorkUnits: 800 } },
			undefined,
			cursor,
		);
		expect(failures.slice(0, 1)).toEqual([]);
		expect(last).toMatchObject({ cursor, failedTables: 0, unverifiedIndexes: [], checkpoint: { scannedTables: 1 } });
	});

	it("replays a saved table when a different index replaced one in its coverage", () => {
		const handle = fixture();
		handle.connection().exec(`CREATE TABLE zzzz_changed(a INTEGER); CREATE INDEX zzzz_new_keys ON zzzz_changed(a);
		INSERT INTO zzzz_changed VALUES (1),(2),(3),(4),(5),(6)`);
		const cursor = "zzzz_changed:table";
		const stored = `${cursor}\u001f${JSON.stringify({ index: 0, key: [{ i: "4" }, { i: "4" }], coverage: ["zzzz_old_keys"] })}`;
		let scanned = 0;
		const { last, failures } = sweepFrom(
			handle,
			"partial.changed",
			"zzzz_changed:",
			{ scanChunkRows: 2 },
			(step) => {
				scanned += step.scannedRows;
			},
			cursor,
			stored,
		);
		expect(failures.slice(0, 1)).toEqual([]);
		expect(scanned).toBe(6);
		expect(last).toMatchObject({ cursor, failedTables: 0, unverifiedIndexes: [], checkpoint: { scannedTables: 1 } });
	});

	it("parks only the index whose page exceeds its statement budget", () => {
		const handle = fixture();
		const predicate = Array.from({ length: 100 }, (_, i) => `c0+${i}>0`).join(" AND ");
		handle.connection().exec(`CREATE TABLE zzzz_work(c0);
		CREATE INDEX zzzz_work_a_wide ON zzzz_work(c0) WHERE ${predicate};
		CREATE INDEX zzzz_work_b_narrow ON zzzz_work(c0);
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<300)
		INSERT INTO zzzz_work SELECT i FROM n`);
		const cursor = "zzzz_work:table";
		let sibling = false;
		const { last, failures } = sweepFrom(
			handle,
			"partial.work",
			"zzzz_work:",
			{ largeTableRows: 1, scanChunkRows: 96 },
			(step) => {
				sibling ||= step.checkpoint.objectCursor.includes('"index":1,"key":');
			},
			cursor,
		);
		expect(failures.slice(0, 1)).toEqual([]);
		expect(sibling).toBe(true);
		expect(last).toMatchObject({
			cursor,
			failedTables: 0,
			status: "degraded:integrity-unverified",
			unverifiedIndexes: ["zzzz_work.zzzz_work_a_wide"],
		});
	});

	it.each([425, 500])(
		"resumes the same index frontier when only the %i-unit parent work budget runs out",
		(maxWorkUnits) => {
			const handle = fixture();
			const db = handle.connection();
			db.exec(`CREATE TABLE zzzz_parent(a INTEGER,b TEXT,c INTEGER,d TEXT);
			CREATE INDEX zzzz_parent_i ON zzzz_parent(c) WHERE length(b)=13 AND length(d)=7 AND a%4=0;
			CREATE INDEX zzzz_parent_z ON zzzz_parent(a) WHERE length(b)=13 AND a%3=0;
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<4000)
		INSERT INTO zzzz_parent SELECT i,printf('name-%08d',i),i%13,printf('group-%d',i%7) FROM n`);
			const checkpointKey = "parent.index-page";
			const coverage = ["zzzz_parent_i", "zzzz_parent_z"];
			const objectCursor = `zzzz_parent:table\u001f${JSON.stringify({ index: 0, coverage })}`;
			db.prepare(`INSERT INTO db_integrity_checkpoints(checkpoint_key,cursor,object_cursor,schema_version,updated_at)
		VALUES (?,'zzzz_parent:',?,(SELECT schema_version FROM pragma_schema_version),?)`).run(
				checkpointKey,
				objectCursor,
				now,
			);
			const payload = { checkpointKey, scope, scanChunkRows: 3000 };
			const paused = mutation<IntegrityStepResponse>(handle, "integrity.step", "parent.pause", {
				...payload,
				limits: { ...budget, maxWorkUnits },
			});
			expect(paused).toMatchObject({ phase: "timed_out", unverifiedIndexes: [] });
			const frontier = JSON.parse(paused.checkpoint.objectCursor.split("\u001f")[1] ?? "");
			expect(frontier).toMatchObject({ index: 0, coverage });
			expect(frontier.key).toBeUndefined();
			const resumed = mutation<IntegrityStepResponse>(handle, "integrity.step", "parent.resume", {
				...payload,
				limits: { ...budget, maxWorkUnits: 800 },
			});
			expect(resumed).toMatchObject({ phase: "running", unverifiedIndexes: [] });
			expect(resumed.checkpoint.objectCursor).toMatch(/"index":0,.*"key":/);
		},
	);

	it.each([
		["in", "s IN ('p','l')", "s,a", "CASE WHEN i<1152 THEN 'l' ELSE 'p' END"],
		["or", "s='p' OR s='l'", "s,a", "CASE WHEN i<1152 THEN 'l' ELSE 'p' END"],
		["between", "a BETWEEN 1 AND 20000", "a,s", "'p'"],
		["glob", "s GLOB 'p*'", "s,a", "printf('p%08d',i)"],
	] as const)("seeks through partial predicate %s across pages", (label, predicate, keys, value) => {
		const handle = fixture();
		handle
			.connection()
			.exec(`CREATE TABLE zzzz_filter(s TEXT,a INTEGER); CREATE INDEX zzzz_filter_i ON zzzz_filter(${keys}) WHERE ${predicate};
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<8000)
		INSERT INTO zzzz_filter SELECT ${value},i FROM n`);
		const cursor = "zzzz_filter:table";
		const { last, failures } = sweepFrom(
			handle,
			`filter.${label}`,
			"zzzz_filter:",
			{ largeTableRows: 1, scanChunkRows: 192 },
			undefined,
			cursor,
		);
		expect(failures.slice(0, 1)).toEqual([]);
		expect(last).toMatchObject({ cursor, failedTables: 0, unverifiedIndexes: [] });
	});

	it.each([
		[1151, 192],
		[39999, undefined],
	] as const)("verifies shipped summary jobs after %s leased jobs", (leased, scanChunkRows) => {
		const handle = fixture();
		handle.connection().exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${leased + 100})
			INSERT INTO summary_jobs(id,harness,transcript,status,created_at)
			SELECT printf('%08d',i),'codex','fixture',CASE WHEN i<=${leased} THEN 'leased' ELSE 'pending' END,'fixed' FROM n`);
		const cursor = "summary_jobs:table";
		const { last, failures } = sweepFrom(
			handle,
			"summary.pressure",
			"summary_jobs:",
			{ largeTableRows: 1, scanChunkRows },
			undefined,
			cursor,
		);
		expect(failures.slice(0, 1)).toEqual([]);
		expect(last).toMatchObject({ cursor, failedTables: 0, unverifiedIndexes: [] });
	});

	it("binds the SQLite seek register for shipped partial ranges and status segments", () => {
		const db = fixture().connection();
		const cases = [
			[
				"memories_duplicate_hash_counts",
				"idx_memories_dup_counts_active",
				"dup_count > ?1",
				"dup_count > 1",
				"dup_count",
				20,
				"SeekGT",
			],
			[
				"summary_jobs",
				"idx_summary_jobs_pressure_status",
				"status IS ?1",
				"status IN ('pending','leased')",
				"status",
				"pending",
				"SeekGE",
			],
			[
				"memory_jobs",
				"idx_memory_jobs_pressure_status",
				"status IS ?1",
				"status IN ('pending','leased') AND job_type <> 'extract'",
				"status",
				"pending",
				"SeekGE",
			],
		] as const;
		for (const [table, index, constraint, predicate, order, value, opcode] of cases) {
			const query = `SELECT rowid FROM ${table} INDEXED BY ${index} WHERE ${constraint} AND (${predicate}) ORDER BY ${order} LIMIT 16`;
			const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(value);
			expect(
				plan.some(
					(row) =>
						String(row.detail).includes(`SEARCH ${table} USING`) && String(row.detail).includes(`INDEX ${index}`),
				),
				index,
			).toBe(true);
			const program = db.prepare(`EXPLAIN ${query}`).all(value);
			const seek = program.find((row) => row.opcode === opcode);
			expect(seek, index).toBeDefined();
			expect(
				program.some(
					(row) =>
						row.opcode === "Variable" && row.p1 === 1 && row.p2 === seek?.p3 && Number(row.addr) < Number(seek?.addr),
				),
				index,
			).toBe(true);
		}
	});

	it("verifies a wide healthy index across production-size pages", () => {
		const handle = fixture();
		const columns = Array.from({ length: 24 }, (_, i) => `c${i}`).join(",");
		const values = Array.from({ length: 24 }, () => "i").join(",");
		handle.connection().exec(`CREATE TABLE zzzz_wide(${columns}); CREATE INDEX zzzz_wide_i ON zzzz_wide(${columns});
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<30000)
		INSERT INTO zzzz_wide SELECT ${values} FROM n`);
		const cursor = "zzzz_wide:table";
		const { last, failures } = sweepFrom(
			handle,
			"wide.pages",
			"zzzz_wide:",
			{ largeTableRows: 1, scanChunkRows: 20000 },
			undefined,
			cursor,
		);
		expect(failures.slice(0, 1)).toEqual([]);
		expect(last).toMatchObject({ cursor, failedTables: 0, unverifiedIndexes: [] });
	});

	it("verifies a partial key group that fills whole pages", () => {
		const handle = fixture();
		handle.connection().exec(`CREATE TABLE zzzz_tie(k TEXT); CREATE INDEX zzzz_tie_i ON zzzz_tie(k) WHERE k IS NOT NULL;
		INSERT INTO zzzz_tie(rowid,k) VALUES(-8,'same'),(0,'same'),(2,'same'),(3,'same'),(4,'same'),(5,'same'),(6,'tail');
		PRAGMA reverse_unordered_selects=ON`);
		for (const chunk of [1, 2, 3, 6]) {
			expectVerified(
				handle,
				`tie.${chunk}`,
				"zzzz_tie",
				"SELECT rowid FROM zzzz_tie NOT INDEXED ORDER BY k, rowid",
				chunk,
			);
		}
	});

	it("visits every entry of finite domains under each column affinity", () => {
		const handle = fixture();
		for (const [slot, [columns, key, domain, extra]] of [
			["(k BLOBINT)", "k", "'01','02'", ""],
			["(k blobint)", "k DESC", "'01','02'", ""],
			["(k NUMERIC)", "k DESC", "'1.0',' 2','1e2','01x','0x10',''", ""],
			["(k DECIMAL)", "k", "'1.0','10','9','x'", ""],
			["(k double)", "k", "'1.0',' 2','10','x'", ""],
			["(k FLOATCHAR)", "k", "2,10,'01'", ""],
			["(k CHARBLOB)", "k DESC", "2,10,'01'", ""],
			["(k REALBLOB)", "k", "'01',1,'1',2", ""],
			["(k)", "k DESC", "'01',1,'1',2", ""],
			["(k ANY) STRICT", "k", "'01',1,'1',2", ""],
			["(k TEXT COLLATE NOCASE)", "k", "'b','C'", ""],
			["(k TEXT COLLATE NOCASE)", "k COLLATE BINARY", "'b','C'", ",'B','c'"],
		].entries()) {
			const values = `${domain}${extra}`.split(",").map((value) => `(${value})`);
			const equalities = domain.split(",").map((value) => `k = ${value}`);
			for (const [form, predicate] of [`k IN (${domain})`, equalities.join(" OR ")].entries()) {
				const table = `zzzz_domain_${slot}_${form}`;
				handle.connection().exec(`CREATE TABLE ${table}${columns};
				INSERT INTO ${table} VALUES ${[...values, ...values, ...values].join(",")};
				CREATE INDEX ${table}_i ON ${table}(${key}) WHERE ${predicate}`);
				for (const chunk of [1, 2, 4]) {
					expectVerified(
						handle,
						`${table}.${chunk}`,
						table,
						`SELECT rowid FROM ${table} NOT INDEXED ORDER BY ${key}, rowid`,
						chunk,
					);
				}
			}
		}
	});

	it("reports an index unverified when a page cannot pass the saved position", () => {
		const handle = fixture();
		handle
			.connection()
			.exec(`CREATE TABLE zzzz_stuck(k INTEGER); CREATE INDEX zzzz_stuck_i ON zzzz_stuck(k) WHERE k IN (1,2);
		INSERT INTO zzzz_stuck VALUES (1),(1),(1),(2),(2),(2)`);
		const { last, failures } = sweepIndex(handle, "stuck", "zzzz_stuck", 1, { pending_key: [{ x: "3031" }] });
		expect(failures.slice(0, 1)).toEqual([]);
		expect(last).toMatchObject({
			cursor: "zzzz_stuck:table",
			failedTables: 0,
			unverifiedIndexes: ["zzzz_stuck.zzzz_stuck_i"],
		});
	});

	it("accepts bounded page plans for the shipped rowid indexes", () => {
		const handle = fixture();
		const db = handle.connection();
		db.exec("PRAGMA synchronous=OFF");
		const groups = db
			.prepare(`SELECT i.tbl_name AS name, count(*) AS indexes, p.wr AS withoutRowid
		FROM sqlite_schema i JOIN pragma_table_list p ON p.name=i.tbl_name AND p.schema='main'
		WHERE i.type='index' GROUP BY i.tbl_name ORDER BY i.tbl_name`)
			.all();
		const inventory = db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='index'").get();
		if (typeof inventory?.n !== "number") throw new Error("Invalid index count");
		const excluded = groups.filter(
			(group) =>
				group.withoutRowid === 1 || group.name === "db_integrity_checkpoints" || group.name === "core_request_results",
		);
		const sizes = seedIndexFixture(
			handle,
			groups.filter((group) => !excluded.includes(group)).map((group) => String(group.name)),
		);
		const rejected: string[] = [];
		const short: string[] = [];
		let planned = 0;
		let withoutRowid = 0;
		let tableMode = 0;
		for (const group of groups) {
			const { name, indexes } = group;
			if (typeof name !== "string" || typeof indexes !== "number") throw new Error("Invalid index inventory");
			if (group.withoutRowid === 1 || name === "db_integrity_checkpoints" || name === "core_request_results") {
				expect(check(handle, "table", name).ok).toBe(true);
				if (group.withoutRowid === 1) withoutRowid += indexes;
				else tableMode += indexes;
				continue;
			}
			const telemetry = name === "telemetry_events";
			const cursor = telemetry ? "\uffff:telemetry_integrity" : `${name}:table`;
			const key = `pages.${name}`;
			const seed = sizes.get(name);
			if (seed === undefined) throw new Error(`Missing seed for ${name}`);
			const { rows, indexNames } = seed;
			const object = `${cursor}\u001f${JSON.stringify({ index: 0, coverage: indexNames })}`;
			db.prepare(`INSERT INTO db_integrity_checkpoints(checkpoint_key,cursor,object_cursor,schema_version,updated_at)
			VALUES (?,?,?,(SELECT schema_version FROM pragma_schema_version),?)`).run(
				key,
				telemetry ? "\ufffe" : `${name}:`,
				object,
				now,
			);
			const seen = new Map<number, { readonly key: string; readonly pages: number }>();
			let index = 0;
			let step: IntegrityStepResponse | undefined;
			for (let i = 0; i < (indexes + 1) * (2 * rows + 4) && step?.cursor !== cursor; i++) {
				step = mutation<IntegrityStepResponse>(handle, "integrity.step", `${key}-${i}`, {
					checkpointKey: key,
					scope,
					limits: budget,
					scanChunkRows: (seen.get(index)?.pages ?? 0) >= 2 ? rows + 1 : 1,
				});
				const page = /"index":(\d+)(?:,"key":(\[[^\]]*\]))?/.exec(step.checkpoint.objectCursor);
				if (page === null) continue;
				index = Number(page[1]);
				if (page[2] !== undefined) {
					const prior = seen.get(index);
					if (prior?.key !== page[2]) seen.set(index, { key: page[2], pages: (prior?.pages ?? 0) + 1 });
				}
			}
			if (seen.size !== indexes || Array.from(seen.values()).some((entry) => entry.pages < 2))
				short.push(`${name}: ${seen.size}/${indexes}`);
			expect(step, name).toMatchObject({ cursor, failedTables: 0, checkpoint: { skippedTables: 0 } });
			if (!step) throw new Error(`No integrity result for ${name}`);
			expect(step.checkpoint.scannedTables, name).toBe(1);
			planned += indexes;
			rejected.push(...step.unverifiedIndexes);
		}
		expect(planned).toBeGreaterThan(0);
		expect(planned + withoutRowid + tableMode).toBe(inventory?.n);
		expect(rejected).toEqual([]);
		expect(short).toEqual([]);
	});

	it("verifies UNIQUE expression and descending RTRIM keys with NULL and partial exclusions", () => {
		const handle = fixture();
		const db = handle.connection();
		db.exec(
			"CREATE TABLE zzzz_collations(a TEXT, b TEXT, active INTEGER); CREATE UNIQUE INDEX zzzz_collations_expr ON zzzz_collations(lower(a) COLLATE NOCASE DESC, b COLLATE RTRIM DESC) WHERE active = 1; INSERT INTO zzzz_collations VALUES ('A','x ',1),('a','x',0),('a','y',1),('A',NULL,1),('a',NULL,1),(NULL,'z',1),(NULL,'z ',1),('b','x',1)",
		);
		expect(db.prepare("PRAGMA integrity_check(zzzz_collations)").all()).toEqual([{ integrity_check: "ok" }]);
		const { last, failures, messages } = sweepFrom(handle, "unique.collations", "zzzz", {
			largeTableRows: 1,
			scanChunkRows: 2,
		});
		expect(failures).toEqual([]);
		expect(messages).toEqual([]);
		expect(last).toMatchObject({
			status: "complete",
			failedTables: 0,
			unverifiedIndexes: [],
			checkpoint: { scannedTables: 1 },
		});
	});

	it("finds the only missing index entry at the minimum rowid", () => {
		const handle = fixture();
		handle
			.connection()
			.exec(
				"CREATE TABLE zzzz_min(a INTEGER); CREATE INDEX zzzz_min_a ON zzzz_min(a) WHERE a > 0; INSERT INTO zzzz_min(rowid,a) VALUES(-9223372036854775808,0); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<300) INSERT INTO zzzz_min SELECT i FROM n; PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql='CREATE INDEX zzzz_min_a ON zzzz_min(a) WHERE a >= 0' WHERE name='zzzz_min_a'; PRAGMA writable_schema=RESET",
			);
		const { last, failures, messages } = sweepFrom(handle, "min.corrupt", "zzzz", {
			largeTableRows: 10,
			scanChunkRows: 64,
			limits: { ...budget, maxRows: 64 },
		});
		expect(failures).toEqual([]);
		expect(last).toMatchObject({ status: "complete", hasMore: false, failedTables: 1, unverifiedIndexes: [] });
		expect(messages.join(" ")).toContain("1 rows missing index entries, 0 index entries without a matching row");
	});

	it("advances a telemetry table too large for one slice through durable rowid chunks", () => {
		const handle = fixture();
		handle
			.connection()
			.exec(
				"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<3000) INSERT INTO telemetry_events(id,event,timestamp,properties,created_at) SELECT 'event-'||i,'event-'||(i%17),printf('2026-12-%02d',1+i%28),'{}','fixed' FROM n",
			);
		const { last, failures } = sweepFrom(handle, "telemetry.large", String.fromCharCode(0xfffe), {
			largeTableRows: 100,
			scanChunkRows: 500,
			limits: { ...budget, maxRows: 500, maxWorkUnits: 1_000 },
		});
		expect(failures).toEqual([]);
		expect(last).toMatchObject({ status: "complete", hasMore: false, failedTables: 0 });
		expect(last?.checkpoint.scannedTables).toBe(1);
	});

	it("falls back to durable rowid chunks when a small table's full check exceeds the slice", () => {
		const handle = fixture();
		handle
			.connection()
			.exec(
				"CREATE TABLE zzzz_heavy(a TEXT,b TEXT,c TEXT,d TEXT); CREATE INDEX zzzz_heavy_a ON zzzz_heavy(a,b,c,d); CREATE INDEX zzzz_heavy_b ON zzzz_heavy(b,c,d,a); CREATE INDEX zzzz_heavy_c ON zzzz_heavy(c,d,a,b); CREATE INDEX zzzz_heavy_d ON zzzz_heavy(d,a,b,c); CREATE INDEX zzzz_heavy_e ON zzzz_heavy(a,c); CREATE INDEX zzzz_heavy_f ON zzzz_heavy(b,d); CREATE INDEX zzzz_heavy_g ON zzzz_heavy(c,a); CREATE INDEX zzzz_heavy_h ON zzzz_heavy(d,b); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5000) INSERT INTO zzzz_heavy SELECT 'a'||i,'b'||(i%13),'c'||(i%7),'d'||i FROM n",
			);
		const { last, failures } = sweepFrom(handle, "heavy.small", "zzzz", {
			largeTableRows: 50_000,
			scanChunkRows: 1_000,
			limits: { ...budget, maxRows: 1_000, maxWorkUnits: 4_000 },
		});
		expect(failures).toEqual([]);
		expect(last).toMatchObject({ status: "complete", hasMore: false, failedTables: 0 });
		expect(last?.checkpoint.scannedTables).toBe(1);
	});

	function overflowFixture(
		rows: number,
		bytes: number,
		journal = "DELETE",
	): { readonly handle: CoreHandle; readonly table: string; readonly unboundedMs: number } {
		const handle = fixture();
		const db = handle.connection();
		db.exec("PRAGMA synchronous=OFF; PRAGMA journal_mode=DELETE; PRAGMA page_size=512; VACUUM");
		db.exec(`PRAGMA journal_mode=${journal}; PRAGMA wal_autocheckpoint=0`);
		db.exec(`CREATE VIRTUAL TABLE zzzz_fts USING fts5(body UNINDEXED);
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${rows})
		INSERT INTO zzzz_fts SELECT hex(zeroblob(${bytes / 2})) FROM n`);
		const table = "zzzz_fts_content";
		expect(check(handle, "table", table).ok).toBe(true);
		const started = performance.now();
		expect(check(handle, "table", table).ok).toBe(true);
		return { handle, table, unboundedMs: performance.now() - started };
	}

	it.each(["DELETE", "WAL"])("stops a table check at its deadline inside %s overflow chains", (journal) => {
		const { handle, table, unboundedMs } = overflowFixture(32, 4 * 1024 * 1024, journal);
		const deadlineMs = Math.max(1, Math.floor(unboundedMs / 8));
		const started = performance.now();
		expect(() =>
			handle.call("integrity.check", { principal, mode: "table", table, budget: { ...budget, deadlineMs } }),
		).toThrow("deadline");
		expect(performance.now() - started).toBeLessThan(unboundedMs / 2);
		expect(check(handle, "table", table)).toMatchObject({ ok: true, messages: ["ok"] });
	});

	it("sweeps an overflow-heavy FTS shadow table in slices that typically end by their deadline", () => {
		const { handle, table } = overflowFixture(32, 4 * 1024 * 1024);
		const cpuMs = (since: NodeJS.CpuUsage): number => {
			const { user, system } = process.cpuUsage(since);
			return (user + system) / 1_000;
		};
		const unboundedCpuMs = Math.min(
			...Array.from({ length: 3 }, () => {
				const before = process.cpuUsage();
				expect(check(handle, "table", table).ok).toBe(true);
				return cpuMs(before);
			}),
		);
		const deadlineMs = Math.max(1, Math.floor(unboundedCpuMs / 2));
		const attempts: { readonly cpuMs: number; readonly elapsedMs: number }[] = [];
		let started: { readonly cpu: NodeJS.CpuUsage; readonly at: number } | undefined;
		const measure = (): void => {
			if (started) attempts.push({ cpuMs: cpuMs(started.cpu), elapsedMs: performance.now() - started.at });
			started = { cpu: process.cpuUsage(), at: performance.now() };
		};
		let slices = 0;
		const cursor = `${table}:table`;
		const { last, failures } = sweepFrom(
			handle,
			"overflow.deadline",
			"zzzz_fts_config:table",
			{ limits: { ...budget, deadlineMs } },
			() => {
				slices++;
			},
			cursor,
			"",
			measure,
		);
		measure();
		expect(failures.filter((failure) => !failure.includes("Core operation deadline exceeded"))).toEqual([]);
		expect(last).toMatchObject({ cursor, failedTables: 0, unverifiedIndexes: [] });
		expect(last?.checkpoint).toMatchObject({ checkedTables: 1, scannedTables: 1, skippedTables: 0 });
		expect(slices).toBeGreaterThan(2);
		expect(Math.max(...attempts.map((attempt) => attempt.cpuMs))).toBeLessThan(deadlineMs + unboundedCpuMs / 4);
		const elapsed = attempts.map((attempt) => attempt.elapsedMs).sort((a, b) => a - b);
		expect(elapsed[Math.floor(elapsed.length / 2)]).toBeLessThan(deadlineMs);
	});

	it("records a row it can never read within a slice and finishes the table", () => {
		const { handle, table, unboundedMs } = overflowFixture(1, 128 * 1024 * 1024);
		const cursor = `${table}:table`;
		const { last } = sweepFrom(
			handle,
			"overflow.stalled",
			"zzzz_fts_config:table",
			{ limits: { ...budget, deadlineMs: Math.max(1, Math.floor(unboundedMs / 6)) } },
			undefined,
			cursor,
		);
		expect(last).toMatchObject({ cursor, failedTables: 0, unverifiedIndexes: [`${table} row 1`] });
		expect(last?.checkpoint.status).toBe("degraded:integrity-unverified");
	});

	it("shrinks a row chunk whose index probes exhaust their share until it advances", () => {
		const handle = fixture();
		const db = handle.connection();
		const names = Array.from({ length: 8 }, (_, i) => `zzzz_probe_${i}`);
		db.exec(`CREATE TABLE zzzz_probe(a,b,c,d); ${names.map((name) => `CREATE INDEX ${name} ON zzzz_probe(a,b,c,d);`).join("")}
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<20000)
		INSERT INTO zzzz_probe SELECT i,i,i,i FROM n`);
		const phases = new Set<string>();
		const cursor = "zzzz_probe:table";
		const { last, failures } = sweepFrom(
			handle,
			"probe.shrink",
			"zzzz_probe:",
			{ largeTableRows: 1, scanChunkRows: 45_000, limits: { ...budget, maxWorkUnits: 4_000 } },
			(step) => phases.add(step.phase),
			cursor,
			cursor,
		);
		expect(failures).toEqual([]);
		expect(phases).toContain("timed_out");
		expect(last).toMatchObject({ cursor, failedTables: 0, unverifiedIndexes: [] });
		expect(last?.checkpoint.scannedTables).toBe(1);
	});

	function seedCheckpoint(handle: CoreHandle, key: string, table: string, state: object, rowid: number | null): void {
		handle
			.connection()
			.prepare(
				"INSERT OR REPLACE INTO db_integrity_checkpoints(checkpoint_key,cursor,object_cursor,object_rowid,schema_version,updated_at) VALUES(?,?,?,?,(SELECT schema_version FROM pragma_schema_version),'before')",
			)
			.run(key, `${table}:`, `${table}:table\u001f${JSON.stringify(state)}`, rowid);
	}

	it.each([
		{ name: "healthy", missing: 0 },
		{ name: "damaged", missing: 12 },
		{ name: "row deleted between slices", missing: 6 },
		{ name: "slice of an older build in between", missing: 12 },
	])("counts the index lookups of one row over several slices once: $name", ({ name, missing }) => {
		const handle = fixture();
		const db = handle.connection();
		const part = `(${Array.from({ length: 500 }, () => "a").join("||")})`;
		const costly = Array.from({ length: 8 }, () => part).join("||");
		const indexes = Array.from({ length: 6 }, (_, i) => `zzzz_row_${i}`);
		db.exec(`CREATE TABLE zzzz_row(a TEXT, b TEXT); INSERT INTO zzzz_row VALUES('a','b'),('c','d');
			${indexes.map((index) => `CREATE INDEX ${index} ON zzzz_row(${costly});`).join("")}`);
		if (missing > 0)
			db.exec(
				"PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql='CREATE TABLE zzzz_row(b TEXT, a TEXT)' WHERE name='zzzz_row'; PRAGMA writable_schema=RESET",
			);
		const key = "probe.row";
		seedCheckpoint(handle, key, "zzzz_row", {}, null);
		const payload = { checkpointKey: key, scope, largeTableRows: 1 };
		const messages: string[] = [];
		let resumed = 0;
		let last: IntegrityStepResponse | undefined;
		for (let i = 0; i < 400 && last?.cursor !== "zzzz_row:table"; i++) {
			const probing = !last?.checkpoint.objectCursor.includes('"index":0');
			last = mutation<IntegrityStepResponse>(handle, "integrity.step", `${key}-${i}`, {
				...payload,
				limits: probing ? { ...budget, maxWorkUnits: 1_400 } : budget,
			});
			messages.push(...last.messages);
			const [cursor = "", encoded = "{}"] = last.checkpoint.objectCursor.split("\u001f");
			const { probed, ...older } = JSON.parse(encoded);
			if (!probed) continue;
			resumed++;
			if (resumed > 1) continue;
			if (name === "row deleted between slices")
				db.exec("PRAGMA writable_schema=ON; DELETE FROM zzzz_row WHERE rowid=1; PRAGMA writable_schema=OFF");
			if (name === "slice of an older build in between")
				db.prepare("UPDATE db_integrity_checkpoints SET object_cursor=? WHERE object_cursor=?").run(
					`${cursor}\u001f${JSON.stringify(older)}`,
					last.checkpoint.objectCursor,
				);
		}
		expect(last).toMatchObject({ failedTables: missing > 0 ? 1 : 0, unverifiedIndexes: [] });
		if (missing > 0) expect(messages.join(" ")).toContain(` ${missing} rows missing index entries`);
		expect(resumed).toBeGreaterThan(1);
	});

	it("grows a shrunken row chunk back to its normal size", () => {
		const handle = fixture();
		const db = handle.connection();
		const names = Array.from({ length: 8 }, (_, i) => `zzzz_grow_${i}`);
		db.exec(`CREATE TABLE zzzz_grow(a,b,c,d); ${names.map((name) => `CREATE INDEX ${name} ON zzzz_grow(a,b,c,d);`).join("")}
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<60000)
		INSERT INTO zzzz_grow SELECT i,i,i,i FROM n`);
		const key = "probe.grow";
		const payload = { checkpointKey: key, scope, largeTableRows: 1, scanChunkRows: 45_000 };
		seedCheckpoint(handle, key, "zzzz_grow", {}, null);
		for (let i = 0; i < 2; i++)
			mutation(handle, "integrity.step", `${key}-low-${i}`, { ...payload, limits: { ...budget, maxWorkUnits: 4_000 } });
		const chunks: number[] = [];
		let last: IntegrityStepResponse | undefined;
		for (let i = 0; i < 400 && last?.cursor !== "zzzz_grow:table"; i++) {
			last = mutation<IntegrityStepResponse>(handle, "integrity.step", `${key}-${i}`, { ...payload, limits: budget });
			if (last.scannedRows > 0) chunks.push(last.scannedRows);
		}
		expect(chunks[0]).toBeLessThan(5_000);
		expect(Math.max(...chunks)).toBe(5_000);
		expect(last).toMatchObject({ cursor: "zzzz_grow:table", failedTables: 0, unverifiedIndexes: [] });
	});

	function stepUnlessCommitLate(
		handle: CoreHandle,
		requestId: string,
		payload: Readonly<Record<string, unknown>>,
		admission?: OwnerAdmission,
	): IntegrityStepResponse | undefined {
		try {
			return mutation(handle, "integrity.step", requestId, payload, admission);
		} catch (error) {
			if (!String(error).includes("deadline exceeded")) throw error;
			return undefined;
		}
	}

	it("does not count slices the owner queue shortened toward an unverified row", () => {
		const { handle, table, unboundedMs } = overflowFixture(1, 128 * 1024 * 1024);
		const key = "overflow.starved";
		seedCheckpoint(handle, key, table, {}, null);
		const payload = { checkpointKey: key, scope };
		const deadlineMs = Math.max(1, Math.floor(unboundedMs / 6));
		const admission = { grantedMs: budget.deadlineMs, waitedMs: budget.deadlineMs - deadlineMs };
		for (let i = 0; i < 40; i++) {
			const starved = stepUnlessCommitLate(handle, `${key}-starved-${i}`, { ...payload, limits: budget }, admission);
			if (starved === undefined) continue;
			expect(starved).toMatchObject({ phase: "timed_out", scannedRows: 0 });
			expect(starved.checkpoint.objectRowid ?? null).toBeNull();
		}
		let last: IntegrityStepResponse | undefined;
		for (let i = 0; i < 5 && last?.cursor !== `${table}:table`; i++)
			last = mutation<IntegrityStepResponse>(handle, "integrity.step", `${key}-${i}`, { ...payload, limits: budget });
		expect(last).toMatchObject({ cursor: `${table}:table`, status: "running", failedTables: 0, unverifiedIndexes: [] });
	});

	it("shrinks an index page that outlasts its slice instead of giving up on the index", () => {
		const handle = fixture();
		handle.connection().exec(`CREATE TABLE zzzz_page(a); CREATE INDEX zzzz_page_i ON zzzz_page(a);
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100000)
		INSERT INTO zzzz_page SELECT i FROM n`);
		const key = "page.shrink";
		const payload = { checkpointKey: key, scope, scanChunkRows: 50_000 };
		const seed = () => seedCheckpoint(handle, key, "zzzz_page", { index: 0, coverage: ["zzzz_page_i"] }, null);
		seed();
		const started = performance.now();
		const page = mutation<IntegrityStepResponse>(handle, "integrity.step", `${key}-measure`, {
			...payload,
			limits: budget,
		});
		expect(page.phase).toBe("running");
		let deadlineMs = Math.max(8, Math.floor((performance.now() - started) / 3));
		seed();
		const phases = new Set<string>();
		let last: IntegrityStepResponse | undefined;
		for (let i = 0; i < 400 && last?.cursor !== "zzzz_page:table"; i++) {
			const step = stepUnlessCommitLate(handle, `${key}-${i}`, { ...payload, limits: { ...budget, deadlineMs } });
			if (step === undefined) continue;
			last = step;
			phases.add(step.phase);
			if (!phases.has("timed_out")) {
				deadlineMs = Math.max(4, Math.floor(deadlineMs / 2));
				last = undefined;
				seed();
			}
		}
		expect(phases).toContain("timed_out");
		expect(last).toMatchObject({ cursor: "zzzz_page:table", failedTables: 0, unverifiedIndexes: [] });
	});

	it("treats a stalled read past the last row as the end of the table", () => {
		const root = fixture();
		const columns = Array.from({ length: 900 }, (_, i) => `column_${String(i).padStart(4, "0")}_${"x".repeat(100)}`);
		root.connection().exec(`CREATE TABLE zzzz_wide(${columns.join(",")}); INSERT INTO zzzz_wide DEFAULT VALUES`);
		const path = root.connection().filename;
		const errors = new Set<string>();
		let finished = 0;
		for (let deadlineMs = 1; deadlineMs <= 80; deadlineMs++) {
			const handle = open(path, { networkFilesystem: false, now, lock: "external", joinEpoch: root.epoch });
			try {
				const key = `wide.${deadlineMs}`;
				seedCheckpoint(handle, key, "zzzz_wide", { stall: { size: 1, count: 15 }, coverage: [] }, 1);
				const step = mutation<IntegrityStepResponse>(handle, "integrity.step", key, {
					checkpointKey: key,
					scope,
					limits: { ...budget, deadlineMs },
				});
				expect(step.unverifiedIndexes).toEqual([]);
				if (step.cursor === "zzzz_wide:table") finished++;
			} catch (error) {
				errors.add(error instanceof Error ? error.message : String(error));
			} finally {
				handle.close();
			}
		}
		expect([...errors].filter((message) => !message.includes("deadline"))).toEqual([]);
		expect(finished).toBeGreaterThan(0);
	});

	it("repairs a large telemetry table one index per slice when check and repair cannot share one", () => {
		const handle = fixture();
		const db = handle.connection();
		db.exec(
			"PRAGMA synchronous=OFF; WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<90000) INSERT INTO telemetry_events(id,event,timestamp,properties,created_at) SELECT 'bulk-'||i,'event-'||(i%17),printf('2026-12-%02dT%05d',1+i%28,i),'{}','fixed' FROM n",
		);
		const probe = performance.now();
		expect(check(handle, "table", "telemetry_events").ok).toBe(true);
		const deadlineMs = Math.ceil((performance.now() - probe) * 3);
		corrupt(handle);
		expect(check(handle, "table", "telemetry_events").ok).toBe(false);
		const slices: number[] = [];
		let mark = performance.now();
		const { last, failures } = sweepFrom(
			handle,
			"telemetry.sliced",
			String.fromCharCode(0xfffe),
			{ limits: { ...budget, deadlineMs } },
			() => {
				slices.push(performance.now() - mark);
				mark = performance.now();
			},
		);
		expect(failures).toEqual([]);
		expect(last).toMatchObject({ status: "complete", hasMore: false, failedTables: 0, unverifiedIndexes: [] });
		expect(last?.reindexed).toContain("fixture_telemetry_mismatch");
		expect(Math.max(...slices)).toBeLessThan(deadlineMs * 1.5);
		expect(check(handle, "table", "telemetry_events").ok).toBe(true);
	});

	it("stops retrying an index repair that never fits a slice and reports the table", () => {
		const handle = fixture();
		const db = handle.connection();
		db.exec(
			"PRAGMA synchronous=OFF; WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<90000) INSERT INTO telemetry_events(id,event,timestamp,properties,created_at) SELECT 'bulk-'||i,'event-'||(i%17),printf('2026-12-%02dT%05d',1+i%28,i),'{}','fixed' FROM n",
		);
		corrupt(handle);
		const key = "telemetry.unrepairable";
		const cursor = "\uffff:telemetry_integrity";
		db.prepare(
			"INSERT INTO db_integrity_checkpoints(checkpoint_key,cursor,object_cursor,schema_version,updated_at) VALUES(?,?,?,(SELECT schema_version FROM pragma_schema_version),'before')",
		).run(
			key,
			"\ufffe",
			`${cursor}\u001f${JSON.stringify({ repair: { messages: ["damaged"], next: "fixture_telemetry_mismatch" } })}`,
		);
		const payload = { checkpointKey: key, scope };
		const starved = { ...budget, maxWorkUnits: 2_000 };
		for (let i = 0; i < 20; i++)
			mutation(
				handle,
				"integrity.step",
				`${key}-queued-${i}`,
				{ ...payload, limits: starved },
				{ grantedMs: 30_000, waitedMs: 10_000 },
			);
		const pending = '"next":"fixture_telemetry_mismatch"';
		expect(
			db.query("SELECT object_cursor c FROM db_integrity_checkpoints WHERE checkpoint_key=?").get<{ c: string }>(key)
				?.c,
		).toContain(pending);
		let attempts = 0;
		let last: IntegrityStepResponse | undefined;
		while (attempts < 40 && (last === undefined || last.checkpoint.objectCursor.includes(pending)))
			last = mutation<IntegrityStepResponse>(handle, "integrity.step", `${key}-full-${attempts++}`, {
				...payload,
				limits: starved,
			});
		expect(attempts).toBe(16);
		for (let i = 0; i < 70 && last?.hasMore; i++)
			last = mutation<IntegrityStepResponse>(handle, "integrity.step", `${key}-rest-${i}`, {
				...payload,
				limits: budget,
			});
		expect(last).toMatchObject({ hasMore: false, failedTables: 1 });
		expect(last?.messages.join(" ")).toContain("fixture_telemetry_mismatch");
		expect(
			db
				.query(
					'SELECT count(*) n FROM audit_events WHERE detail_json LIKE \'%"indexes":["fixture_telemetry_mismatch"]%\'',
				)
				.get(),
		).toEqual({ n: 0 });
	});

	const telemetryCursor = "\uffff:telemetry_integrity";
	const recheck = "SELECT object_cursor c FROM db_integrity_checkpoints WHERE checkpoint_key=?";

	function violateTelemetryCheck(handle: CoreHandle): void {
		handle.connection().exec(`ALTER TABLE telemetry_events ADD COLUMN bounded INTEGER CHECK(bounded<5);
		PRAGMA ignore_check_constraints=ON;
		INSERT INTO telemetry_events(id,event,timestamp,properties,created_at,bounded) VALUES('bad','event','timestamp','{}','fixed',9);
		PRAGMA ignore_check_constraints=OFF`);
		expect(check(handle, "table", "telemetry_events").messages.join(" ")).toContain("CHECK constraint failed");
	}

	it("keeps a telemetry finding REINDEX cannot fix when the table grows between slices", () => {
		const handle = fixture();
		violateTelemetryCheck(handle);
		const key = "telemetry.growth";
		const { last, failures } = sweepFrom(handle, key, "\ufffe", { largeTableRows: 1 }, () => {
			handle
				.connection()
				.exec(
					"INSERT INTO telemetry_events(id,event,timestamp,properties,created_at) SELECT 'row-'||count(*),'event','timestamp','{}','fixed' FROM telemetry_events",
				);
		});
		expect(failures).toEqual([]);
		expect(last).toMatchObject({ hasMore: false, failedTables: 1 });
		expect(last?.messages.join(" ")).toContain("CHECK constraint failed");
	});

	it("reports a repaired table unverified when the check that found the damage cannot rerun", () => {
		const handle = fixture();
		violateTelemetryCheck(handle);
		const key = "telemetry.chunked";
		const finding = "CHECK constraint failed in telemetry_events";
		const { last, failures } = sweepFrom(
			handle,
			key,
			"\ufffe",
			{},
			undefined,
			undefined,
			`${telemetryCursor}\u001f${JSON.stringify({ repair: { messages: [finding], chunked: true } })}`,
		);
		expect(failures).toEqual([]);
		expect(last).toMatchObject({
			hasMore: false,
			status: "degraded:integrity-unverified",
			unverifiedIndexes: ["telemetry_events"],
			messages: [finding],
		});
	});

	it("retries the check after a repair before falling back to index probes", () => {
		const handle = fixture();
		violateTelemetryCheck(handle);
		handle
			.connection()
			.exec(
				"PRAGMA synchronous=OFF; WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<20000) INSERT INTO telemetry_events(id,event,timestamp,properties,created_at) SELECT 'bulk-'||i,'event',i,'{}','fixed' FROM n",
			);
		const key = "telemetry.recheck";
		const state = { repair: { messages: ["damaged"], reindexed: ["idx_telemetry_events_event"] } };
		handle
			.connection()
			.prepare(
				"INSERT INTO db_integrity_checkpoints(checkpoint_key,cursor,object_cursor,schema_version,updated_at) VALUES(?,?,?,(SELECT schema_version FROM pragma_schema_version),'before')",
			)
			.run(key, "\ufffe", `${telemetryCursor}\u001f${JSON.stringify(state)}`);
		const payload = { checkpointKey: key, scope };
		const paused = mutation<IntegrityStepResponse>(handle, "integrity.step", `${key}-short`, {
			...payload,
			limits: { ...budget, maxWorkUnits: 3_000 },
		});
		expect(paused.phase).toBe("timed_out");
		expect(handle.connection().query(recheck).get<{ c: string }>(key)?.c).not.toContain('"chunked":true');
		const last = mutation<IntegrityStepResponse>(handle, "integrity.step", `${key}-full`, {
			...payload,
			limits: budget,
		});
		expect(last).toMatchObject({ hasMore: false, failedTables: 1 });
		expect(last.messages.join(" ")).toContain("CHECK constraint failed");
	});

	function sweepOnce(
		handle: CoreHandle,
		key: string,
		skipTo: string,
		payload: Readonly<Record<string, unknown>>,
		afterStep?: (step: IntegrityStepResponse) => void,
	): { readonly last: IntegrityStepResponse; readonly messages: string; readonly statuses: ReadonlySet<string> } {
		const messages: string[] = [];
		const statuses = new Set<string>();
		for (let i = 0; i < 5_000; i++) {
			const last = mutation<IntegrityStepResponse>(handle, "integrity.step", crypto.randomUUID(), {
				checkpointKey: key,
				scope,
				limits: budget,
				...payload,
			});
			messages.push(...last.messages);
			statuses.add(last.status);
			afterStep?.(last);
			if (!last.hasMore) return { last, messages: messages.join(" "), statuses };
			if (i === 0)
				handle
					.connection()
					.prepare("UPDATE db_integrity_checkpoints SET cursor=? WHERE checkpoint_key=?")
					.run(skipTo, key);
		}
		throw new Error("Integrity sweep did not finish");
	}

	it("carries an uncleared telemetry finding across sweeps until the check passes", () => {
		const handle = fixture();
		const db = handle.connection();
		violateTelemetryCheck(handle);
		const key = "telemetry.rollover";
		const tight = { largeTableRows: 1_000, limits: { ...budget, maxWorkUnits: 6_000 } };
		let grown = false;
		const first = sweepOnce(handle, key, "\ufffe", tight, (step) => {
			if (grown || !step.checkpoint.objectCursor.includes('"repair"')) return;
			grown = true;
			db.exec(
				"PRAGMA synchronous=OFF; WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<60000) INSERT INTO telemetry_events(id,event,timestamp,properties,created_at) SELECT 'bulk-'||i,'event',i,'{}','fixed' FROM n",
			);
		});
		expect(grown).toBe(true);
		const unverified = {
			status: "degraded:integrity-unverified",
			failedTables: 0,
			checkpoint: { unverifiedIndexes: ["telemetry_events"] },
		};
		expect(first.last).toMatchObject(unverified);
		const second = sweepOnce(handle, key, "\ufffe", tight);
		expect(second.last).toMatchObject(unverified);
		expect(second.messages).toContain("CHECK constraint failed");
		expect([...second.statuses]).toEqual(["degraded:integrity-unverified"]);
		expect(sweepOnce(handle, key, "\ufffe", { largeTableRows: 1_000 }).last).toMatchObject({ failedTables: 1 });
		db.exec("DELETE FROM telemetry_events WHERE id='bad'");
		const healthy = { status: "complete", failedTables: 0, checkpoint: { unverifiedIndexes: [] } };
		expect(sweepOnce(handle, key, "\ufffe", { largeTableRows: 1_000 }).last).toMatchObject(healthy);
		expect(sweepOnce(handle, key, "\ufffe", tight).last).toMatchObject(healthy);
	});

	const operatorRequest = {
		actor: "operator",
		reason: "fixed the data",
		budget: { ...budget, maxWorkUnits: MAINTENANCE_CAPS.maxFullCheckWorkUnits },
	};

	function operatorCheck(handle: CoreHandle, requestId: string = crypto.randomUUID()): IntegrityFullCheckResponse {
		return mutation(handle, "integrity.fullCheck", requestId, operatorRequest);
	}

	function violateCheck(handle: CoreHandle, table: string): void {
		handle.connection().exec(`CREATE TABLE ${table}(value INTEGER CHECK(value<5));
		PRAGMA ignore_check_constraints=ON; INSERT INTO ${table} VALUES(9); PRAGMA ignore_check_constraints=OFF`);
	}

	const healthySweep = { status: "complete", failedTables: 0, checkpoint: { unverifiedIndexes: [] } };
	const lostTable = {
		status: "degraded:integrity-unverified",
		failedTables: 0,
		checkpoint: { unverifiedIndexes: ["zzzz_bounded"] },
	};

	it.each(["after a failed operator check", "without an operator check", "with a new table under the old name"])(
		"keeps a finding when its damaged table is renamed %s",
		(variant) => {
			const handle = fixture();
			const db = handle.connection();
			violateCheck(handle, "zzzz_bounded");
			const key = "table.rename";
			const payload = { largeTableRows: 10 };
			expect(sweepOnce(handle, key, "zzzz", payload).last).toMatchObject({ failedTables: 1 });
			db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50) INSERT INTO zzzz_bounded SELECT 1 FROM n;
			ALTER TABLE zzzz_bounded RENAME TO zzzz_renamed`);
			if (variant === "with a new table under the old name") db.exec("CREATE TABLE zzzz_bounded(value INTEGER)");
			if (variant !== "without an operator check")
				expect(operatorCheck(handle)).toMatchObject({ check: { ok: false }, clearedFindings: [] });
			expect(sweepOnce(handle, key, "zzzz", payload).last).toMatchObject(lostTable);
			db.exec("DELETE FROM zzzz_renamed WHERE value=9");
			expect(operatorCheck(handle)).toMatchObject({ check: { ok: true }, clearedFindings: ["zzzz_bounded"] });
			expect(sweepOnce(handle, key, "zzzz", payload).last).toMatchObject(healthySweep);
		},
	);

	interface CarriedFinding {
		readonly table: string;
		readonly rootpage: number;
		readonly messages: readonly string[];
	}

	function carriedFindings(handle: CoreHandle, key: string): readonly CarriedFinding[] {
		const stored = handle
			.connection()
			.query("SELECT object_cursor c FROM db_integrity_checkpoints WHERE checkpoint_key=?")
			.get<{ c: string }>(key)?.c;
		return stored?.startsWith("\0") ? JSON.parse(stored.slice(1)).findings : [];
	}

	const mismatchedIndex = `CREATE INDEX zzzz_probe_i ON zzzz_probe(a);
		PRAGMA writable_schema=ON;
		UPDATE sqlite_schema SET sql='CREATE INDEX zzzz_probe_i ON zzzz_probe(b)' WHERE name='zzzz_probe_i';
		PRAGMA writable_schema=RESET`;

	it("carries a failed probe of a large table until a full check passes", () => {
		const handle = fixture();
		const db = handle.connection();
		db.exec(`CREATE TABLE zzzz_probe(a, b CHECK(b<1000));
		PRAGMA ignore_check_constraints=ON;
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50) INSERT INTO zzzz_probe SELECT i,i+100 FROM n;
		UPDATE zzzz_probe SET b=5000 WHERE a=7;
		PRAGMA ignore_check_constraints=OFF;
		${mismatchedIndex}`);
		const key = "table.probe";
		const payload = { largeTableRows: 10 };
		const first = sweepOnce(handle, key, "zzzz", payload);
		expect(first.last).toMatchObject({ failedTables: 1 });
		expect(first.messages).not.toContain("CHECK constraint failed");
		expect(carriedFindings(handle, key)).toMatchObject([{ table: "zzzz_probe" }]);

		db.exec("REINDEX zzzz_probe_i");
		const second = sweepOnce(handle, key, "zzzz", payload);
		expect(second.last).toMatchObject({ failedTables: 1 });
		expect(second.messages).toContain("CHECK constraint failed in zzzz_probe");

		db.exec("UPDATE zzzz_probe SET b=1 WHERE a=7");
		expect(sweepOnce(handle, key, "zzzz", payload).last).toMatchObject(healthySweep);
		expect(carriedFindings(handle, key)).toEqual([]);
	});

	it("adds a failed probe to the finding it resumed instead of replacing it", () => {
		const handle = fixture();
		const db = handle.connection();
		db.exec(`CREATE TABLE zzzz_probe(a, b CHECK(b<1000000));
		PRAGMA ignore_check_constraints=ON; INSERT INTO zzzz_probe VALUES(0,5000000); PRAGMA ignore_check_constraints=OFF`);
		const key = "table.probe-merge";
		const tight = { largeTableRows: 1_000, limits: { ...budget, maxWorkUnits: 6_000 } };
		expect(sweepOnce(handle, key, "zzzz", tight).last).toMatchObject({ failedTables: 1 });
		const [before] = carriedFindings(handle, key);
		expect(before?.messages).toEqual(["CHECK constraint failed in zzzz_probe"]);
		db.exec(`PRAGMA synchronous=OFF;
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<240000) INSERT INTO zzzz_probe SELECT i,i FROM n;
		${mismatchedIndex}`);
		let probed = false;
		const second = sweepOnce(handle, key, "zzzz", tight, (step) => {
			probed ||= step.checkpoint.objectCursor.includes('"chunked":true');
		});
		expect(probed).toBe(true);
		expect(second.last).toMatchObject({ failedTables: 1 });
		const [after, ...others] = carriedFindings(handle, key);
		expect(others).toEqual([]);
		expect(after?.rootpage).toBe(before?.rootpage ?? 0);
		expect(after?.messages[0]).toBe("CHECK constraint failed in zzzz_probe");
		expect(after?.messages.slice(1).join(" ")).toContain("zzzz_probe_i");
	});

	it.each(["healthy", "damaged"])("sweeps a %s table whose name starts with a control character", (state) => {
		const handle = fixture();
		const db = handle.connection();
		const name = "\u0001probe";
		db.exec(`CREATE TABLE "${name}"(a, b); CREATE INDEX control_i ON "${name}"(a);
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200) INSERT INTO "${name}" SELECT i,i+1000 FROM n`);
		if (state === "damaged")
			db.exec(`PRAGMA writable_schema=ON;
			UPDATE sqlite_schema SET sql=replace(sql,'(a)','(b)') WHERE name='control_i';
			PRAGMA writable_schema=RESET`);
		const key = "table.control";
		const cursors = new Set<string>();
		const { last } = sweepOnce(handle, key, "", { largeTableRows: 10, scanChunkRows: 20 }, (step) => {
			if (step.checkpoint.objectCursor.startsWith(name)) cursors.add(step.checkpoint.objectCursor);
		});
		expect(cursors.size).toBeGreaterThan(2);
		if (state === "healthy") expect(last).toMatchObject(healthySweep);
		else {
			expect(last).toMatchObject({ failedTables: 1 });
			expect(carriedFindings(handle, key).map(({ table }) => table)).toEqual([name]);
		}
	});

	it("resets a sweep checkpoint an older build stored when a full check passes", () => {
		const handle = fixture();
		const key = "database.quick-check";
		handle
			.connection()
			.prepare(
				"INSERT INTO db_integrity_checkpoints(checkpoint_key,object_cursor,status,updated_at) VALUES(?,?,'degraded:integrity-unverified','before')",
			)
			.run(key, `\0${JSON.stringify(["", ["zzzz.old_index"]])}`);
		expect(operatorCheck(handle)).toMatchObject({ check: { ok: true }, clearedFindings: [], sweepRestarted: true });
	});

	it("keeps a finding when a new table reuses the damaged table's name and root page", () => {
		const handle = fixture();
		const db = handle.connection();
		db.exec("CREATE TABLE zzza_filler(value)");
		violateCheck(handle, "zzzz_bounded");
		const rootpage = (table: string) =>
			db.query("SELECT rootpage p FROM sqlite_schema WHERE name=?").get<{ p: number }>(table)?.p;
		const damaged = rootpage("zzzz_bounded");
		const key = "table.reused";
		const payload = { largeTableRows: 10 };
		expect(sweepOnce(handle, key, "zzzz", payload).last).toMatchObject({ failedTables: 1 });
		db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50) INSERT INTO zzzz_bounded SELECT 1 FROM n;
		ALTER TABLE zzzz_bounded RENAME TO zzzz_renamed`);
		db.exec("DROP TABLE zzza_filler");
		db.exec("CREATE TABLE zzzz_bounded(value INTEGER)");
		expect(rootpage("zzzz_bounded")).toBe(damaged);
		for (let i = 0; i < 2; i++) expect(sweepOnce(handle, key, "zzzz", payload).last).toMatchObject(lostTable);
		expect(operatorCheck(handle)).toMatchObject({ check: { ok: false }, clearedFindings: [] });
		db.exec("DELETE FROM zzzz_renamed WHERE value=9");
		expect(sweepOnce(handle, key, "zzzz", payload).last).toMatchObject(lostTable);
		expect(operatorCheck(handle).clearedFindings).toEqual(["zzzz_bounded"]);
		expect(sweepOnce(handle, key, "zzzz", payload).last).toMatchObject(healthySweep);
	});

	it.each([
		{ change: "nothing", sql: "", clears: true },
		{ change: "an unrelated table", sql: "CREATE TABLE zzzz_unrelated(value)", clears: false },
		{ change: "a vacuum", sql: "VACUUM", clears: false },
	])("lets the sweep clear a fixed table only while the schema is unchanged: $change", ({ sql, clears }) => {
		const handle = fixture();
		const db = handle.connection();
		violateCheck(handle, "zzzz_bounded");
		const key = "table.cookie";
		expect(sweepOnce(handle, key, "zzzz", {}).last).toMatchObject({ failedTables: 1 });
		if (sql !== "") db.exec(sql);
		for (let i = 0; i < 2; i++) expect(sweepOnce(handle, key, "zzzz", {}).last).toMatchObject({ failedTables: 1 });
		expect(carriedFindings(handle, key)).toHaveLength(1);
		db.exec("DELETE FROM zzzz_bounded WHERE value=9");
		expect(sweepOnce(handle, key, "zzzz", {}).last).toMatchObject(clears ? healthySweep : lostTable);
		expect(operatorCheck(handle).clearedFindings).toEqual(clears ? [] : ["zzzz_bounded"]);
		expect(sweepOnce(handle, key, "zzzz", {}).last).toMatchObject(healthySweep);
	});

	it("bounds carried findings without forgetting that more tables failed", () => {
		const handle = fixture();
		const db = handle.connection();
		const tables = Array.from({ length: 70 }, (_, i) => `zzzz_many_${String(i).padStart(2, "0")}`);
		for (const table of tables) violateCheck(handle, table);
		const key = "table.many";
		expect(sweepOnce(handle, key, "zzzz", {}).last).toMatchObject({ failedTables: 70 });
		expect(carriedFindings(handle, key).map(({ table }) => table)).toEqual([...tables.slice(0, 63), "(other tables)"]);
		for (const table of tables) db.exec(`DELETE FROM ${table} WHERE value=9`);
		expect(sweepOnce(handle, key, "zzzz", {}).last).toMatchObject({
			status: "degraded:integrity-unverified",
			failedTables: 0,
			checkpoint: { unverifiedIndexes: ["(other tables)"] },
		});
		expect(operatorCheck(handle).clearedFindings).toEqual(["(other tables)"]);
		expect(sweepOnce(handle, key, "zzzz", {}).last).toMatchObject(healthySweep);
	});

	it.each(["a listed", "an unlisted", "a healthy"])(
		"keeps the overflow entry apart from %s table with the same name",
		(state) => {
			const handle = fixture();
			const db = handle.connection();
			const key = "table.sentinel";
			const name = "(other tables)";
			const tables = Array.from({ length: 70 }, (_, i) => `zzzz_many_${String(i).padStart(2, "0")}`);
			const entries = () => carriedFindings(handle, key).map(({ table, rootpage }) => ({ table, real: rootpage > 0 }));
			const overflow = () => carriedFindings(handle, key).find(({ rootpage }) => rootpage === 0)?.messages;
			const real = (names: readonly string[]) => names.map((table) => ({ table, real: true }));
			for (const table of tables) violateCheck(handle, table);
			if (state === "a listed") violateCheck(handle, `"${name}"`);
			if (state === "a healthy") db.exec(`CREATE TABLE "${name}"(value INTEGER CHECK(value<5))`);
			const listed = state === "a listed" ? [name, ...tables.slice(0, 62)] : tables.slice(0, 63);
			const expected = [...real(listed), { table: name, real: false }];
			expect(sweepOnce(handle, key, "zzzz", {}).last).toMatchObject({ failedTables: state === "a listed" ? 71 : 70 });
			expect(entries()).toEqual(expected);
			const lost = overflow();
			expect(lost).toEqual([`CHECK constraint failed in ${tables[state === "a listed" ? 62 : 63]}`]);
			if (state === "an unlisted") violateCheck(handle, `"${name}"`);
			sweepOnce(handle, key, "zzzz", {});
			expect(entries()).toEqual(expected);
			expect(overflow()).toEqual(lost);

			for (const table of [...tables, `"${name}"`]) db.exec(`UPDATE ${table} SET value=1`);
			const { last } = sweepOnce(handle, key, "zzzz", {});
			expect(last).toMatchObject({ status: "degraded:integrity-unverified", failedTables: 0 });
			expect(last.checkpoint.unverifiedIndexes).toContain(name);
			expect(entries()).toContainEqual({ table: name, real: false });
			expect(operatorCheck(handle).clearedFindings).toContain(name);
			expect(sweepOnce(handle, key, "zzzz", {}).last).toMatchObject(healthySweep);
		},
	);

	it("restarts the sweep when an operator check clears a table it already counted as failed", () => {
		const handle = fixture();
		const db = handle.connection();
		violateCheck(handle, "zzzz_bounded");
		db.exec("CREATE TABLE zzzz_later(value)");
		const key = "operator.counted";
		let checked: IntegrityFullCheckResponse | undefined;
		const { last } = sweepOnce(handle, key, "zzzz", {}, (step) => {
			if (checked !== undefined || step.failedTables === 0) return;
			expect(step.hasMore).toBe(true);
			db.exec("DELETE FROM zzzz_bounded WHERE value=9");
			checked = operatorCheck(handle);
		});
		expect(checked?.clearedFindings).toEqual(["zzzz_bounded"]);
		expect(last).toMatchObject(healthySweep);
		expect(operatorCheck(handle)).toMatchObject({ clearedFindings: [], sweepRestarted: false });
		db.prepare("UPDATE db_integrity_checkpoints SET failed_tables=1 WHERE checkpoint_key=?").run(key);
		expect(operatorCheck(handle)).toMatchObject({ clearedFindings: [], sweepRestarted: true });
		expect(sweepOnce(handle, key, "zzzz", {}).last).toMatchObject(healthySweep);
	});

	it("keeps a finding in any table through growth, schema changes and a drop until a full check passes", () => {
		const handle = fixture();
		const db = handle.connection();
		violateCheck(handle, "zzzz_bounded");
		const key = "table.rollover";
		const payload = { largeTableRows: 10 };
		expect(sweepOnce(handle, key, "zzzz", payload).last).toMatchObject({ failedTables: 1 });
		db.exec(
			"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50) INSERT INTO zzzz_bounded SELECT 1 FROM n",
		);
		const second = sweepOnce(handle, key, "zzzz", payload);
		expect(second.last).toMatchObject({ failedTables: 1 });
		expect(second.messages).toContain("CHECK constraint failed in zzzz_bounded");
		db.exec("CREATE TABLE zzzz_unrelated(value)");
		expect(sweepOnce(handle, key, "zzzz", payload).last).toMatchObject({ failedTables: 1 });
		db.exec("DROP TABLE zzzz_bounded");
		expect(sweepOnce(handle, key, "zzzz", payload).last).toMatchObject(lostTable);
		expect(operatorCheck(handle).clearedFindings).toEqual(["zzzz_bounded"]);
		expect(sweepOnce(handle, key, "zzzz", payload).last).toMatchObject(healthySweep);
	});

	it.each(["operator check", "parked migration verification"])(
		"clears carried findings when a full %s passes",
		(path) => {
			const handle = fixture();
			const db = handle.connection();
			for (const table of ["zzzz_first", "zzzz_second"]) violateCheck(handle, table);
			const key = "operator.clear";
			const parked = "database.migration-verify:clear.db.bak-v1-1";
			const payload = { largeTableRows: 10 };
			const verify = () => {
				db.prepare(
					"INSERT OR REPLACE INTO db_integrity_checkpoints(checkpoint_key,status,attempt_count,schema_version,updated_at) VALUES(?,'degraded:integrity-unverified',8,1,'before')",
				).run(parked);
				return path === "operator check"
					? operatorCheck(handle)
					: mutation<IntegrityCheckpointResolveParkedResponse>(
							handle,
							"integrity.checkpointResolveParked",
							crypto.randomUUID(),
							{ ...operatorRequest, checkpointKey: parked },
						);
			};
			const stored = () =>
				db.query("SELECT object_cursor c FROM db_integrity_checkpoints WHERE checkpoint_key=?").get<{ c: string }>(key)
					?.c;
			const cleared: (readonly string[])[] = [];
			expect(sweepOnce(handle, key, "zzzz", payload).last).toMatchObject({ failedTables: 2 });
			cleared.push(verify().clearedFindings);
			expect(stored()).toContain("zzzz_first");
			db.exec("DELETE FROM zzzz_first WHERE value=9");
			cleared.push(verify().clearedFindings);
			expect(stored()).toContain("zzzz_second");
			db.exec("DELETE FROM zzzz_second WHERE value=9");
			cleared.push(verify().clearedFindings);
			expect(stored()).toBeUndefined();
			expect(cleared).toEqual([[], [], ["zzzz_first", "zzzz_second"]]);
			expect(sweepOnce(handle, key, "zzzz", payload).last).toMatchObject(healthySweep);
		},
	);

	it("restarts the table a sweep was rechecking when an operator check clears it", () => {
		const handle = fixture();
		violateTelemetryCheck(handle);
		const key = "operator.midsweep";
		let cleared: readonly string[] | undefined;
		const { last } = sweepOnce(handle, key, "\ufffe", {}, (step) => {
			if (cleared !== undefined || !step.checkpoint.objectCursor.includes('"repair"')) return;
			handle.connection().exec("DELETE FROM telemetry_events WHERE id='bad'");
			cleared = operatorCheck(handle, "midsweep").clearedFindings;
		});
		expect(cleared).toEqual(["telemetry_events"]);
		expect(last).toMatchObject(healthySweep);
		expect(
			handle
				.connection()
				.query("SELECT actor_user_id actor, detail_json detail FROM audit_events WHERE id='integrity:midsweep'")
				.get(),
		).toEqual({ actor: "operator", detail: expect.stringContaining('"tables":["telemetry_events"]') });
	});

	it("keeps a telemetry finding when a schema change restarts the sweep during its repair", () => {
		const handle = fixture();
		const db = handle.connection();
		violateTelemetryCheck(handle);
		const key = "telemetry.restart";
		const payload = { largeTableRows: 10 };
		let restarted = false;
		const { last, messages } = sweepOnce(handle, key, "\ufffe", payload, (step) => {
			if (restarted || !step.checkpoint.objectCursor.includes('"repair"')) return;
			restarted = true;
			db.exec(`CREATE TABLE zzzz_unrelated(value);
			WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50) INSERT INTO telemetry_events(id,event,timestamp,properties,created_at) SELECT 'bulk-'||i,'event',i,'{}','fixed' FROM n`);
		});
		expect(restarted).toBe(true);
		expect(last).toMatchObject({ failedTables: 1 });
		expect(messages).toContain("CHECK constraint failed");
	});

	function wideIndexFixture(): {
		readonly handle: CoreHandle;
		readonly attempt: (
			key: string,
			maxWorkUnits: number,
			state?: Readonly<Record<string, unknown>>,
		) => IntegrityStepResponse;
	} {
		const handle = fixture();
		const names = Array.from({ length: 8 }, (_, i) => `zzzz_work_${i}`);
		handle
			.connection()
			.exec(`CREATE TABLE zzzz_work(a,b,c,d); ${names.map((name) => `CREATE UNIQUE INDEX ${name} ON zzzz_work(a,b,c,d);`).join("")}
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000)
		INSERT INTO zzzz_work SELECT i,i,i,i FROM n`);
		let sequence = 0;
		return {
			handle,
			attempt(key, maxWorkUnits, state) {
				if (state !== undefined) seedCheckpoint(handle, key, "zzzz_work", { coverage: names, ...state }, null);
				return mutation<IntegrityStepResponse>(handle, "integrity.step", `${key}-${sequence++}`, {
					checkpointKey: key,
					scope,
					scanChunkRows: 50_000,
					limits: { ...budget, maxWorkUnits },
				});
			},
		};
	}

	function workBudgetThatPauses(
		attempt: ReturnType<typeof wideIndexFixture>["attempt"],
		state: Readonly<Record<string, unknown>>,
		candidates: readonly number[],
	): number {
		for (const candidate of candidates) {
			try {
				if (attempt("work.calibrate", candidate, state).phase === "timed_out") return candidate;
			} catch (error) {
				if (!String(error).includes("work budget")) throw error;
			}
		}
		throw new Error("No work budget pauses the index page");
	}

	const workBudgets = Array.from({ length: 80 }, (_, i) => 500 + i * 25);

	it("shrinks an index page that exhausts its work budget until the index finishes", () => {
		const { attempt } = wideIndexFixture();
		const units = workBudgetThatPauses(attempt, { index: 0 }, workBudgets.toReversed());
		const phases = new Set<string>();
		let last = attempt("work.shrink", units, { index: 0 });
		for (let i = 0; i < 1_000 && last.cursor !== "zzzz_work:table"; i++) {
			phases.add(last.phase);
			last = attempt("work.shrink", units);
		}
		expect(phases).toContain("timed_out");
		expect(last).toMatchObject({ cursor: "zzzz_work:table", failedTables: 0, unverifiedIndexes: [] });
	});

	it("records an index whose smallest page never fits the work budget", () => {
		const { attempt } = wideIndexFixture();
		const state = { index: 7, chunk: 64 };
		const units = workBudgetThatPauses(attempt, state, workBudgets);
		let last = attempt("work.stalled", units, state);
		let attempts = 1;
		for (; attempts < 40 && last.cursor !== "zzzz_work:table"; attempts++) last = attempt("work.stalled", units);
		expect(attempts).toBe(16);
		expect(last).toMatchObject({ cursor: "zzzz_work:table", unverifiedIndexes: ["zzzz_work.zzzz_work_7"] });
	});

	it("ignores stalls a legacy checkpoint counted at a larger page", () => {
		const { attempt } = wideIndexFixture();
		const smallest = { index: 7, chunk: 64 };
		const units = workBudgetThatPauses(attempt, smallest, workBudgets);
		const givenUp = { cursor: "zzzz_work:table", unverifiedIndexes: ["zzzz_work.zzzz_work_7"] };
		expect(attempt("legacy.current", units, { ...smallest, stall: { size: 64, count: 15 } })).toMatchObject(givenUp);
		const retried = { phase: "timed_out", cursor: "zzzz_work:", unverifiedIndexes: [] };
		expect(attempt("legacy.larger", units, { ...smallest, stall: { size: 128, count: 15 } })).toMatchObject(retried);
		expect(attempt("legacy.stalls", units, { ...smallest, stalls: 15 })).toMatchObject(retried);
		for (let i = 0; i < 14; i++) expect(attempt("legacy.stalls", units)).toMatchObject(retried);
		expect(attempt("legacy.stalls", units)).toMatchObject(givenUp);
	});

	it("takes admission timing outside the payload and rejects a wait that leaves no slice", () => {
		const handle = fixture();
		const step = (requestId: string, extra: object, admission?: OwnerAdmission) =>
			mutation<IntegrityStepResponse>(
				handle,
				"integrity.step",
				requestId,
				{ checkpointKey: "bounds", scope, limits: { ...budget, deadlineMs: 5_000 }, ...extra },
				admission,
			);
		for (const field of ["nominalDeadlineMs", "queueWaitMs"]) expect(() => step(field, { [field]: 1 })).toThrow(field);
		for (const waitedMs of [5_000, 30_001, 4_294_967_295])
			expect(() => step(`wait-${waitedMs}`, {}, { grantedMs: 5_000, waitedMs })).toThrow("deadline");
		for (const waitedMs of [-1, 0.5, 4_294_967_296])
			expect(() => step(`malformed-${waitedMs}`, {}, { grantedMs: 5_000, waitedMs })).toThrow();
		expect(step("wait-ok", {}, { grantedMs: 5_000, waitedMs: 2_500 }).phase).toBe("running");
	});

	it("replays a passing full check without scanning again, whatever the queue delay", () => {
		const handle = fixture();
		const db = handle.connection();
		const passed = operatorCheck(handle, "replayed");
		expect(passed.check.ok).toBe(true);
		violateCheck(handle, "zzzz_later");
		expect(operatorCheck(handle, "replayed")).toEqual(passed);
		expect(
			mutation<IntegrityFullCheckResponse>(handle, "integrity.fullCheck", "replayed", operatorRequest, {
				grantedMs: 20_000,
				waitedMs: 5_000,
			}),
		).toEqual(passed);
		expect(() => mutation(handle, "integrity.fullCheck", "replayed", { ...operatorRequest, reason: "other" })).toThrow(
			"replayed",
		);
		expect(operatorCheck(handle, "fresh")).toMatchObject({ check: { ok: false }, clearedFindings: [] });
		db.exec("DELETE FROM zzzz_later WHERE value=9");
		expect(operatorCheck(handle, "fresh").check.ok).toBe(true);
	});

	it.each(["with receipts", "empty"])("reports a corrupt receipt index from a full check (%s)", (rows) => {
		const handle = fixture();
		const db = handle.connection();
		violateCheck(handle, "zzzz_bounded");
		const key = "receipts.corrupt";
		expect(sweepOnce(handle, key, "zzzz", {}).last).toMatchObject({ failedTables: 1 });
		if (rows === "empty") db.exec("DELETE FROM core_request_results WHERE op<>''");
		const page = db
			.query("SELECT rootpage FROM sqlite_schema WHERE name='sqlite_autoindex_core_request_results_1'")
			.get<{ rootpage: number }>()?.rootpage;
		const size = db.query("PRAGMA page_size").get<{ page_size: number }>()?.page_size;
		if (page === undefined || size === undefined) throw new Error("Missing receipt index");
		db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA shrink_memory");
		const file = openSync(db.filename, "r+");
		try {
			writeSync(file, Buffer.alloc(size, 0x5a), 0, size, (page - 1) * size);
		} finally {
			closeSync(file);
		}
		const { check: report, ...outcome } = operatorCheck(handle);
		expect(report).toMatchObject({ ok: false, phase: "complete" });
		expect(report.messages.join(" ")).toContain("btreeInitPage() returns error code 11");
		expect(outcome).toEqual({ clearedFindings: [], sweepRestarted: false });
		expect(carriedFindings(handle, key)).toHaveLength(1);
	});

	it("keeps findings when a passing full check cannot write its receipt", () => {
		const handle = fixture();
		const db = handle.connection();
		violateCheck(handle, "zzzz_bounded");
		const key = "receipts.unwritable";
		expect(sweepOnce(handle, key, "zzzz", {}).last).toMatchObject({ failedTables: 1 });
		db.exec("DELETE FROM zzzz_bounded WHERE value=9");
		db.exec(
			"CREATE TEMP TRIGGER deny_receipt BEFORE INSERT ON main.core_request_results BEGIN SELECT RAISE(ABORT,'receipt unavailable'); END",
		);
		expect(() => operatorCheck(handle)).toThrow("receipt unavailable");
		expect(carriedFindings(handle, key)).toHaveLength(1);
		expect(db.query("SELECT count(*) n FROM audit_events").get()).toEqual({ n: 0 });
		db.exec("DROP TRIGGER deny_receipt");
		expect(operatorCheck(handle).clearedFindings).toEqual(["zzzz_bounded"]);
		expect(db.query("SELECT count(*) n FROM audit_events").get()).toEqual({ n: 1 });
	});

	it.each(["integrity.check", "integrity.fullCheck", "integrity.step"])(
		"counts a wait for another connection's lock against the %s deadline",
		(op) => {
			const handle = fixture();
			handle.connection().exec("PRAGMA journal_mode=DELETE");
			const holder = openConnection(handle.connection().filename, {
				repair: true,
				networkFilesystem: false,
				lock: "external",
				now,
			});
			const limits = { ...budget, deadlineMs: 200 };
			const payloads: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
				"integrity.check": { mode: "table", table: "telemetry_events", budget: limits },
				"integrity.fullCheck": { ...operatorRequest, budget: limits },
				"integrity.step": { checkpointKey: "locked", scope, limits },
			};
			try {
				holder.exec("BEGIN EXCLUSIVE");
				const started = performance.now();
				expect(() =>
					op === "integrity.check"
						? handle.call(op, { principal, ...payloads[op] })
						: mutation(handle, op, "locked", payloads[op] ?? {}),
				).toThrow("deadline");
				expect(performance.now() - started).toBeLessThan(2_500);
				expect(handle.connection().query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5_000 });
			} finally {
				holder.close();
			}
		},
	);

	it.each(["integrity.fullCheck", "integrity.checkpointResolveParked", "integrity.step", "integrity.telemetryRepair"])(
		"ends the %s commit with the admitted owner job",
		(op) => {
			const handle = fixture();
			const key = parkedCheckpoint(handle);
			const holder = openConnection(handle.connection().filename, {
				joinEpoch: handle.epoch,
				repair: false,
				networkFilesystem: false,
				lock: "external",
				now,
			});
			const manual = { actor: "operator", reason: "queued", budget: fullBudget() };
			const payloads: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
				"integrity.fullCheck": manual,
				"integrity.checkpointResolveParked": { ...manual, checkpointKey: key },
				"integrity.step": { checkpointKey: "queued", scope, limits: budget },
				"integrity.telemetryRepair": {
					actor: "operator",
					reason: "queued",
					expectedCheck: check(handle, "table", "telemetry_events"),
					expectedSchemaVersion: check(handle, "table", "telemetry_events").schemaVersion,
				},
			};
			try {
				holder.exec("BEGIN IMMEDIATE");
				const started = performance.now();
				expect(() =>
					mutation(handle, op, "queued", payloads[op] ?? {}, { grantedMs: 30_000, waitedMs: 29_000 }),
				).toThrow("deadline");
				expect(performance.now() - started).toBeLessThan(3_000);
				holder.exec("ROLLBACK");
				expect(checkpointStatus(handle, key)).toBe("degraded:integrity-unverified");
				expect(
					handle.connection().query("SELECT count(*) n FROM core_request_results WHERE request_id='queued'").get(),
				).toEqual({ n: 0 });
				expect(handle.connection().query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5_000 });
			} finally {
				holder.close();
			}
		},
	);

	it.each(["integrity.fullCheck", "integrity.checkpointResolveParked"])(
		"leaves the commit reserve when the %s scan reaches its cap",
		(op) => {
			const handle = fixture();
			const key = parkedCheckpoint(handle);
			handle.connection().exec(`CREATE TABLE zzzz_slow(value INTEGER CHECK(instr(zeroblob(100000+value),x'01')=0));
				PRAGMA ignore_check_constraints=ON;
				INSERT INTO zzzz_slow WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<200000) SELECT v FROM n;
				PRAGMA ignore_check_constraints=OFF`);
			const remainingMs = 3_200;
			const run = () =>
				mutation<{ messages: string[] }>(
					handle,
					op,
					"capped",
					{
						actor: "operator",
						reason: "queued",
						budget: fullBudget(),
						...(op.endsWith("Parked") ? { checkpointKey: key } : {}),
					},
					{ grantedMs: 30_000, waitedMs: 30_000 - remainingMs },
				);
			const started = performance.now();
			if (op.endsWith("Parked")) expect(run().messages).toEqual(["Core operation deadline exceeded"]);
			else expect(run).toThrow("deadline");
			const elapsed = performance.now() - started;
			expect(elapsed).toBeGreaterThan(remainingMs / 2);
			expect(elapsed).toBeLessThan(remainingMs);
			expect(checkpointStatus(handle, key)).toBe("degraded:integrity-unverified");
		},
	);

	function ownerFixture(options: Readonly<{ retirementPath?: string }> = {}): CoreHandle {
		const root = fixture();
		const handle = open(root.connection().filename, {
			networkFilesystem: false,
			now,
			lock: "external",
			joinEpoch: root.epoch,
			bindToParent: process.ppid,
			maintenance: true,
			...options,
		});
		resources.unshift({ root: `${root.connection().filename}.owner`, handle });
		return handle;
	}

	it("runs fenced scans on the daemon owner's file wrapper and still ends them at the deadline", () => {
		const handle = ownerFixture();
		const db = handle.connection();
		const step = mutation<IntegrityStepResponse>(handle, "integrity.step", "owner-step", {
			checkpointKey: "owner.step",
			scope,
			limits: budget,
		});
		expect(step.phase).toBe("running");
		expect(check(handle, "full").ok).toBe(true);
		expect(operatorCheck(handle).check.ok).toBe(true);
		db.exec("CREATE TABLE zzzz_overflow(body); INSERT INTO zzzz_overflow VALUES(randomblob(134217728))");
		const scan = (deadlineMs: number) =>
			handle.call<IntegrityCheckResponse>("integrity.check", {
				principal,
				mode: "table",
				table: "zzzz_overflow",
				budget: { ...budget, deadlineMs },
			});
		let started = performance.now();
		expect(scan(budget.deadlineMs).ok).toBe(true);
		const unbounded = performance.now() - started;
		started = performance.now();
		expect(() => scan(Math.max(1, Math.floor(unbounded / 8)))).toThrow("deadline");
		expect(performance.now() - started).toBeLessThan(unbounded / 2);
		db.exec("INSERT INTO zzzz_overflow VALUES(1); PRAGMA wal_checkpoint(TRUNCATE)");
		expect(db.query("SELECT count(*) n FROM zzzz_overflow").get()).toEqual({ n: 2 });
	});

	it.each(["integrity.fullCheck", "integrity.checkpointResolveParked", "integrity.step"])(
		"refuses the %s commit when the owner retires while it waits for the write lock",
		async (op) => {
			const directory = mkdtempSync(join(tmpdir(), "integrity-retire-"));
			const retirementPath = join(directory, "retired");
			const handle = ownerFixture({ retirementPath });
			const key = parkedCheckpoint(handle);
			const holder = Bun.spawn(
				[
					process.execPath,
					"-e",
					`const { Database } = require("bun:sqlite");
					const db = new Database(process.argv[1]);
					db.exec("BEGIN IMMEDIATE");
					console.log("locked");
					await Bun.sleep(1500);
					await Bun.write(process.argv[2], "");
					db.exec("ROLLBACK");`,
					handle.connection().filename,
					retirementPath,
				],
				{ stdout: "pipe", stderr: "inherit" },
			);
			try {
				expect(new TextDecoder().decode((await holder.stdout.getReader().read()).value)).toContain("locked");
				const started = performance.now();
				expect(() =>
					mutation(handle, op, "retiring", {
						...(op === "integrity.step"
							? { checkpointKey: "retiring", scope, limits: { ...budget, deadlineMs: 5_000 } }
							: { ...operatorRequest, budget: { ...operatorRequest.budget, deadlineMs: 20_000 } }),
						...(op.endsWith("Parked") ? { checkpointKey: key } : {}),
					}),
				).toThrow(expect.objectContaining({ code: "DB_OWNER_RETIRING" }));
				expect(performance.now() - started).toBeGreaterThan(500);
				expect(await holder.exited).toBe(0);
				expect(checkpointStatus(handle, key)).toBe("degraded:integrity-unverified");
				expect(handle.connection().query("SELECT count(*) n FROM audit_events").get()).toEqual({ n: 0 });
				expect(
					handle.connection().query("SELECT count(*) n FROM core_request_results WHERE request_id='retiring'").get(),
				).toEqual({ n: 0 });
			} finally {
				holder.kill();
				await holder.exited;
				rmSync(directory, { recursive: true, force: true });
			}
		},
	);

	it("never reports a deadline for a check that committed", () => {
		const handle = fixture();
		const db = handle.connection();
		db.exec("PRAGMA synchronous=FULL");
		const stored = (id: string) =>
			db.query("SELECT count(*) n FROM core_request_results WHERE request_id=?").get<{ n: number }>(id)?.n;
		operatorCheck(handle);
		const started = performance.now();
		operatorCheck(handle);
		let grantedMs = Math.max(1, Math.ceil(performance.now() - started));
		const outcomes = new Set<string>();
		for (let i = 0; i < 400; i++) {
			const id = `edge-${i}`;
			const waitedMs = 30_000 - grantedMs;
			let failure = "";
			try {
				mutation(handle, "integrity.fullCheck", id, operatorRequest, { grantedMs: 30_000, waitedMs });
			} catch (error) {
				failure = String(error);
			}
			outcomes.add(failure === "" ? "committed" : "failed");
			expect({ id, failure, stored: stored(id) }).toEqual({ id, failure, stored: failure === "" ? 1 : 0 });
			grantedMs =
				failure === "" ? Math.max(1, Math.floor(grantedMs * 0.8)) : Math.min(30_000, Math.ceil(grantedMs * 1.25) + 1);
		}
		expect([...outcomes].sort()).toEqual(["committed", "failed"]);
	});

	it("restarts a sweep that ended with only incomplete coverage when a full check passes", () => {
		const { handle, attempt } = wideIndexFixture();
		const units = workBudgetThatPauses(attempt, { index: 7, chunk: 64 }, workBudgets);
		const key = "coverage.only";
		expect(attempt(key, units, { index: 7, chunk: 64, stall: { size: 64, count: 15 } })).toMatchObject({
			unverifiedIndexes: ["zzzz_work.zzzz_work_7"],
		});
		const { last } = sweepOnce(handle, key, "\ufffe", {});
		expect(last).toMatchObject({ status: "degraded:integrity-unverified", failedTables: 0 });
		expect(carriedFindings(handle, key)).toEqual([]);
		expect(operatorCheck(handle)).toMatchObject({ check: { ok: true }, clearedFindings: [], sweepRestarted: true });
		expect(handle.connection().query("SELECT count(*) n FROM audit_events").get()).toEqual({ n: 0 });
		expect(
			handle.call<IntegrityCheckpointGetResponse>("integrity.checkpointGet", { principal, checkpointKey: key })
				.checkpoint ?? null,
		).toBeNull();
		expect(operatorCheck(handle).sweepRestarted).toBe(false);
	});

	it.skipIf(process.env.SIGNET_CORE_ASAN === "1")(
		"fences reads, a WAL first opened by the scope, writes and journal changes",
		() => {
			const root = mkdtempSync(join(tmpdir(), "integrity-fence-"));
			try {
				const run = Bun.spawnSync(
					[
						"cargo",
						"run",
						"--locked",
						"--quiet",
						"--release",
						"-p",
						"signet-core-sqlite",
						"--example",
						"read_fence",
						"--",
						join(root, "fence.db"),
					],
					{ cwd: join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
				);
				expect(run.exitCode, run.stderr.toString()).toBe(0);
				const refused = "Write statement refused inside a fenced maintenance read";
				expect(run.stdout.toString().trim().split("\n")).toEqual([
					`execute: ${refused}`,
					`query: ${refused}`,
					`batch: ${refused}`,
					`retained: ${refused}`,
					"read: ok",
					`begin immediate: ${refused}`,
					`journal mode: ${refused}`,
					"write transaction: ok",
					"stored: [[Integer(5)]]",
					"cold wal stopped at its deadline: true",
				]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
		600_000,
	);
});
