import { afterEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
	copyFileSync,
	mkdirSync,
	utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { resolveWorkspaceLayout } from "@signet/core";
import { LATEST_SCHEMA_VERSION, migrate, openConnection } from "@signet/core-binding";
import { migrationVerifyCheckpointKey } from "../../../../platform/daemon/src/db/integrity/migration-verify";
import { createDbOwnerClient } from "../../../../platform/daemon/src/db/owner/client";
import { acquireSingleInstanceLock, releaseSingleInstanceLock } from "../../../../tests/support/legacy-startup-lock";
import { isWorkspaceInUse } from "./offline-core.js";
import { verifyParkedMigrationOffline } from "./offline-migration-verify.js";

const PARKED = "degraded:integrity-unverified";
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const pendingWorkspace = (version: number, corruptIndex = false, upgradeFinished = true) =>
	parkedWorkspace(corruptIndex, "missing", version, false, upgradeFinished);

function parkedWorkspace(
	corruptIndex = false,
	checkpoint: "parked" | "running" | "missing" = "parked",
	previousVersion = LATEST_SCHEMA_VERSION - 1,
	verdict = true,
	upgradeFinished = true,
) {
	const workspace = mkdtempSync(join(tmpdir(), "offline-migration-verify-"));
	roots.push(workspace);
	writeFileSync(join(workspace, "workspace-layout.json"), JSON.stringify({ version: 2 }));
	const { database } = resolveWorkspaceLayout(workspace);
	mkdirSync(dirname(database), { recursive: true });
	const now = new Date().toISOString();
	migrate(database, { targetVersion: previousVersion, networkFilesystem: false, now });
	const backup = `${database}.bak-v175-1797826404724`;
	const ownerTables = previousVersion >= 197;
	const db = openConnection(database, {
		networkFilesystem: false,
		now,
		...(ownerTables ? { repair: true, lock: "external" as const } : { deferMigrations: true }),
	});
	db.exec("CREATE TABLE sentinel(a TEXT,b TEXT); INSERT INTO sentinel VALUES('keep','other')");
	if (corruptIndex)
		db.exec(
			"CREATE INDEX sentinel_index ON sentinel(a); PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql='CREATE INDEX sentinel_index ON sentinel(b)' WHERE name='sentinel_index'; PRAGMA writable_schema=RESET",
		);
	if (checkpoint !== "missing")
		db.prepare(
			"INSERT INTO db_integrity_checkpoints(checkpoint_key,status,attempt_count,schema_version,updated_at) VALUES(?,?,8,(SELECT schema_version FROM pragma_schema_version),?)",
		).run(migrationVerifyCheckpointKey(backup), checkpoint === "parked" ? PARKED : checkpoint, now);
	db.close();
	copyFileSync(database, backup);
	const { size, mtimeMs } = statSync(database);
	writeFileSync(
		`${backup}.cursor.json`,
		JSON.stringify({
			sourcePath: database,
			sourceSize: size,
			sourceMtimeMs: mtimeMs - 1,
			destination: backup,
			offset: size,
			...(upgradeFinished ? { upgradeFinished } : {}),
		}),
	);
	if (verdict) writeFileSync(`${backup}.verdict.json`, JSON.stringify({ status: PARKED }));
	const read = (sql: string) => {
		const reader = openConnection(database, {
			repair: true,
			readonly: true,
			networkFilesystem: false,
			lock: "external",
			now,
		});
		try {
			return reader.prepare(sql).all();
		} finally {
			reader.close();
		}
	};
	return { workspace, database, backup, previousVersion, read };
}

async function startOwner(database: string, workspace: string): Promise<unknown> {
	const owner = createDbOwnerClient({ dbPath: database });
	return await owner
		.initialize(workspace)
		.then(
			() => null,
			(error: unknown) => error,
		)
		.finally(() => owner.close());
}

test("releases a parked backup so a refused upgrade can start", async () => {
	const { workspace, database, backup, previousVersion, read } = parkedWorkspace();
	expect(String(await startOwner(database, workspace))).toContain("run `signet repair migration-verify`");

	const result = await verifyParkedMigrationOffline(workspace, { actor: "operator", reason: "refused upgrade" });

	expect(result).toMatchObject({ status: "pass", migrationBackupPending: false });
	expect(readdirSync(dirname(backup)).filter((name) => name.includes(".bak-"))).toEqual([]);
	expect(read("SELECT MAX(version) AS version FROM schema_migrations")).toEqual([{ version: previousVersion }]);
	expect(read("SELECT action,actor_user_id FROM audit_events WHERE target_kind='database'")).toEqual([
		{ action: "database.migration_verify.resolve_parked", actor_user_id: "operator" },
	]);
	expect(await startOwner(database, workspace)).toBeNull();
	expect(read("SELECT MAX(version) AS version FROM schema_migrations")).toEqual([{ version: LATEST_SCHEMA_VERSION }]);
	expect(read("SELECT a FROM sentinel")).toEqual([{ a: "keep" }]);
}, 60_000);

test.each(["running", "missing"] as const)(
	"finishes an interrupted park (%s checkpoint)",
	async (checkpoint) => {
		const { workspace, database, read } = parkedWorkspace(false, checkpoint);
		expect(String(await startOwner(database, workspace))).toContain("run `signet repair migration-verify`");
		const result = await verifyParkedMigrationOffline(workspace, { actor: "operator", reason: "interrupted park" });
		expect(result).toMatchObject({ success: true, status: "pass", outcome: { status: "completed" } });
		expect(read("SELECT count(*) AS count FROM audit_events WHERE target_kind='database'")).toEqual([{ count: 1 }]);
		expect(await startOwner(database, workspace)).toBeNull();
	},
	60_000,
);

test("checks the backup that startup names, not the newest one", async () => {
	const { workspace, database, backup } = parkedWorkspace();
	const newer = `${database}.bak-v176-1797826409999`;
	copyFileSync(database, newer);
	const { size, mtimeMs } = statSync(database);
	writeFileSync(
		`${newer}.cursor.json`,
		JSON.stringify({
			sourcePath: database,
			sourceSize: size,
			sourceMtimeMs: mtimeMs,
			destination: newer,
			offset: size,
		}),
	);
	utimesSync(backup, new Date(1_000), new Date(1_000));
	expect(String(await startOwner(database, workspace))).toContain(basename(backup));
	const result = await verifyParkedMigrationOffline(workspace, { actor: "operator", reason: "older blocker" });
	expect(result).toMatchObject({
		status: "pass",
		backup: basename(backup),
		releasedBackups: [basename(backup)],
		keptBackups: [basename(newer)],
		migrationBackupPending: true,
	});
	expect(existsSync(backup)).toBe(false);
	expect(existsSync(newer)).toBe(true);
	expect(String(await startOwner(database, workspace))).not.toContain("admission refused");
}, 60_000);

test("answers refusals and invalid reasons like the daemon route", async () => {
	const { workspace, backup } = parkedWorkspace();
	expect(await verifyParkedMigrationOffline(workspace, { actor: "operator", reason: "x".repeat(2001) })).toMatchObject({
		success: false,
		outcome: { status: "invalid", field: "reason" },
	});
	writeFileSync(`${backup}.verdict.json`, JSON.stringify({ status: "failed:integrity-unverified" }));
	expect(await verifyParkedMigrationOffline(workspace, { actor: "operator", reason: "failed" })).toMatchObject({
		success: false,
		reason: "failed_terminal",
		outcome: { status: "refused", kind: "conflict" },
	});
	expect(existsSync(backup)).toBe(true);
}, 60_000);

test("keeps the backup and the refusal when the database is damaged", async () => {
	const { workspace, database, backup } = parkedWorkspace(true);
	const result = await verifyParkedMigrationOffline(workspace, { actor: "operator", reason: "refused upgrade" });
	expect(result).toMatchObject({
		success: false,
		status: "failed",
		outcome: { status: "failed", code: "integrity_failed" },
	});
	expect(existsSync(backup)).toBe(true);
	expect(String(await startOwner(database, workspace))).toContain("failed integrity verification");
}, 60_000);

test.each([171, LATEST_SCHEMA_VERSION - 1])(
	"finishes a pending check on schema %d and releases every copy without writing to the database",
	async (version) => {
		const { workspace, database, backup, read } = pendingWorkspace(version);
		const older = `${database}.bak-v100-1797826400000`;
		copyFileSync(database, older);
		copyFileSync(`${backup}.cursor.json`, `${older}.cursor.json`);
		const before = read("SELECT count(*) AS changes FROM sqlite_schema");
		const result = await verifyParkedMigrationOffline(workspace, { actor: "operator", reason: "no room" });
		expect(result).toMatchObject({ success: true, status: "pass", auditId: null, migrationBackupPending: false });
		expect([...(result.releasedBackups ?? [])].sort()).toEqual([basename(older), basename(backup)].sort());
		expect(readdirSync(dirname(backup)).filter((name) => name.includes(".bak-"))).toEqual([]);
		expect(read("SELECT count(*) AS changes FROM sqlite_schema")).toEqual(before);
		expect(read("SELECT MAX(version) AS version FROM schema_migrations")).toEqual([{ version }]);
		expect(await startOwner(database, workspace)).toBeNull();
	},
	60_000,
);

function run(database: string, sql: string, ...params: string[]): void {
	const db = openConnection(database, {
		deferMigrations: true,
		networkFilesystem: false,
		now: new Date().toISOString(),
	});
	try {
		db.prepare(sql).run(...params);
	} finally {
		db.close();
	}
}

test("keeps the copy from before an upgrade that never finished", async () => {
	const { workspace, database, backup } = pendingWorkspace(171);
	for (const suffix of ["", ".cursor.json"]) rmSync(`${backup}${suffix}`);
	const copies = (): (string | undefined)[] =>
		readdirSync(dirname(database))
			.filter((name) => /\.bak-v\d+-\d+$/.test(name))
			.map((name) => /\.bak-(v\d+)-/.exec(name)?.[1])
			.sort();
	run(database, "CREATE VIEW org_job_events AS SELECT 1 AS seq, 'x' AS job_id");
	expect(String(await startOwner(database, workspace))).toContain("204");
	expect(String(await startOwner(database, workspace))).toContain("204");
	expect(copies()).toEqual(["v171", "v203"]);
	const result = await verifyParkedMigrationOffline(workspace, { actor: "operator", reason: "no room" });
	expect(copies()).toEqual(["v171", "v203"]);
	expect(result).toMatchObject({ success: true, status: "pass", releasedBackups: [], migrationBackupPending: true });
	expect(result.keptBackups).toHaveLength(2);
	expect(isWorkspaceInUse(workspace)).toBe(false);
	run(database, "DROP VIEW org_job_events");
	expect(await startOwner(database, workspace)).toBeNull();
	expect(copies()).toEqual(["v171", "v203"]);
}, 60_000);

test("a check attempt by a daemon proves that the upgrade finished", async () => {
	const { workspace, database, backup } = pendingWorkspace(LATEST_SCHEMA_VERSION - 1, false, false);
	const older = `${database}.bak-v100-1797826400000`;
	copyFileSync(database, older);
	run(
		database,
		"INSERT INTO db_integrity_checkpoints(checkpoint_key,status,attempt_count,schema_version,updated_at) VALUES(?,'running',1,(SELECT schema_version FROM pragma_schema_version),?)",
		migrationVerifyCheckpointKey(backup),
		new Date().toISOString(),
	);
	const result = await verifyParkedMigrationOffline(workspace, { actor: "operator", reason: "no room" });
	expect(result).toMatchObject({ releasedBackups: [basename(backup)], keptBackups: [basename(older)] });
	expect(existsSync(older)).toBe(true);
}, 60_000);

test("says when a failed result could not be stored", async () => {
	const { workspace, backup } = pendingWorkspace(LATEST_SCHEMA_VERSION - 1, true);
	mkdirSync(`${backup}.verdict.json.tmp-${process.pid}`);
	const result = await verifyParkedMigrationOffline(workspace, { actor: "operator", reason: "no room" });
	expect(result).toMatchObject({ success: false, status: "failed", resultStored: false });
	expect(existsSync(backup)).toBe(true);
}, 60_000);

test("a pending check that finds damage keeps the copies and refuses the next start", async () => {
	const { workspace, database, backup } = pendingWorkspace(LATEST_SCHEMA_VERSION - 1, true);
	const result = await verifyParkedMigrationOffline(workspace, { actor: "operator", reason: "no room" });
	expect(result).toMatchObject({ success: false, status: "failed", releasedBackups: [] });
	expect(existsSync(backup)).toBe(true);
	expect(String(await startOwner(database, workspace))).toContain("failed integrity verification");
}, 60_000);

test.each([171, LATEST_SCHEMA_VERSION - 1])(
	"finds a CHECK violation that a read-only check misses on schema %d and keeps the copies",
	async (version) => {
		const { workspace, database, backup } = pendingWorkspace(version);
		const db = openConnection(database, {
			deferMigrations: true,
			networkFilesystem: false,
			now: new Date().toISOString(),
		});
		db.exec(
			"CREATE TABLE limited(a INTEGER CHECK(a<5)); PRAGMA ignore_check_constraints=ON; INSERT INTO limited VALUES(9); PRAGMA ignore_check_constraints=OFF",
		);
		db.close();
		const result = await verifyParkedMigrationOffline(workspace, { actor: "operator", reason: "no room" });
		expect(result).toMatchObject({ success: false, status: "failed", releasedBackups: [] });
		expect(existsSync(backup)).toBe(true);
	},
	60_000,
);

test("repeats a parked check on a schema without owner tables", async () => {
	const { workspace, database, backup } = pendingWorkspace(171);
	writeFileSync(`${backup}.verdict.json`, JSON.stringify({ status: PARKED }));
	expect(String(await startOwner(database, workspace))).toContain("run `signet repair migration-verify`");
	const result = await verifyParkedMigrationOffline(workspace, { actor: "operator", reason: "old schema" });
	expect(result).toMatchObject({ success: true, releasedBackups: [basename(backup)] });
	expect(await startOwner(database, workspace)).toBeNull();
}, 60_000);

test("refuses while a daemon owns the workspace", async () => {
	const { workspace, backup, read } = parkedWorkspace();
	const lockPath = join(resolveWorkspaceLayout(workspace).runtime, "daemon.lock");
	mkdirSync(dirname(lockPath), { recursive: true });
	const lock = acquireSingleInstanceLock(lockPath, { writeMetadata: false });
	if (lock === null) throw new Error("Expected the fixture to take the daemon lock");
	try {
		await expect(verifyParkedMigrationOffline(workspace, { actor: "operator", reason: "held" })).rejects.toThrow(
			"Another Signet process is using this workspace",
		);
	} finally {
		releaseSingleInstanceLock(lock);
	}
	expect(existsSync(backup)).toBe(true);
	expect(read(`SELECT status FROM db_integrity_checkpoints WHERE status='${PARKED}'`)).toHaveLength(1);
}, 60_000);
