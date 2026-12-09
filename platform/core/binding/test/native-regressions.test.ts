import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { afterEach, test } from "node:test";
import { chmodSync, existsSync, linkSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pack } from "msgpackr";
import { open, openConnection, migrate, LATEST_SCHEMA_VERSION, type Status } from "../index.ts";
import { native } from "../native.ts";

const NOW = "2026-12-09T00:00:00.000Z";
const OPTIONS = { networkFilesystem: false, now: NOW } as const;
const directories: string[] = [];
const handles: ReturnType<typeof open>[] = [];
function path(): string {
	const directory = mkdtempSync(join(tmpdir(), "core-native-regression-"));
	directories.push(directory);
	return join(directory, "signet.db");
}
function owner(file: string, options = OPTIONS) {
	const handle = open(file, options);
	handles.push(handle);
	return handle;
}
afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.close();
	for (const directory of directories.splice(0)) {
		chmodSync(directory, 0o700);
		rmSync(directory, { recursive: true, force: true });
	}
});

test("fresh migration and open use runtime time and report the applied version", () => {
	const file = path();
	const result = migrate(file, OPTIONS);
	assert.equal(result.toVersion, LATEST_SCHEMA_VERSION);
	assert.equal(result.applied.length, LATEST_SCHEMA_VERSION);
	const handle = owner(file);
	assert.equal(handle.call<Status>("status", {}).schemaVersion, LATEST_SCHEMA_VERSION);
	assert.deepEqual(handle.connection().query("SELECT created_at FROM groups WHERE id='everyone'").get(), {
		created_at: NOW,
	});
	assert.throws(
		() => new native.NativeHandle(pack({ path: path(), options: { networkFilesystem: false } })),
		/missing field `now`/,
	);
	assert.throws(() => open(path(), { ...OPTIONS, targetVersion: 196 }), { code: "TARGET_VERSION_UNSUPPORTED" });
});

test("typed failures survive dispatch and auto-rollback preserves the SQLite cause", () => {
	const file = path();
	const first = open(file, { ...OPTIONS, lock: "external" });
	handles.push(first);
	const db = first.connection();
	db.exec("CREATE TABLE rollback_probe(value TEXT UNIQUE); INSERT INTO rollback_probe VALUES('duplicate')");
	assert.throws(() => db.query("INSERT OR ROLLBACK INTO rollback_probe VALUES('duplicate')").run(), {
		code: "SQLITE_CONSTRAINT_UNIQUE",
		errno: 2067,
	});
	assert.equal(db.inTransaction, false);
	assert.deepEqual(db.query("SELECT value FROM rollback_probe").get(), { value: "duplicate" });
	const second = open(file, { ...OPTIONS, lock: "external" });
	handles.push(second);
	assert.throws(() => db.exec("INSERT INTO rollback_probe VALUES('stale')"), { code: "STALE_EPOCH" });
	assert.throws(
		() =>
			first.call(
				"queue.admit",
				{
					op: "queue.admit",
					requestId: "stale",
					generation: String(first.epoch),
					now: 1000,
					job: {
						id: "stale",
						lane: "write",
						workloadClass: "foreground",
						enqueuedAt: 0,
						deadlineAt: 60000,
						estimatedWorkUnits: 1,
						metadataRead: false,
					},
				},
				"stale",
			),
		{ code: "STALE_EPOCH" },
	);
	const invalid = path();
	const seed = openConnection(invalid, { ...OPTIONS, repair: true });
	seed.exec("CREATE TABLE memories(id TEXT PRIMARY KEY, content TEXT)");
	seed.close();
	assert.throws(() => migrate(invalid, OPTIONS), { code: "MIGRATION_FAILED" });
});

test("extended SQLite codes include ROWID, NOTNULL, CHECK and FULL", () => {
	const handle = owner(path());
	const db = handle.connection();
	db.exec(
		"CREATE TABLE codes(value TEXT NOT NULL CHECK(length(value)>0)); INSERT INTO codes(rowid,value) VALUES(1,'value')",
	);
	assert.throws(() => db.query("INSERT INTO codes(rowid,value) VALUES(1,'again')").run(), {
		code: "SQLITE_CONSTRAINT_ROWID",
		errno: 2579,
	});
	assert.throws(() => db.query("INSERT INTO codes VALUES(NULL)").run(), {
		code: "SQLITE_CONSTRAINT_NOTNULL",
		errno: 1299,
	});
	assert.throws(() => db.query("INSERT INTO codes VALUES('')").run(), { code: "SQLITE_CONSTRAINT_CHECK", errno: 275 });
	assert.throws(
		() => db.query("SELECT ?").get(1, 2),
		(error: unknown) =>
			error instanceof Error && error.message === "SQLite query expected 1 values, received 2" && !("code" in error),
	);
	db.pragma("max_page_count=1");
	assert.throws(() => db.exec("INSERT INTO codes VALUES(zeroblob(16000000))"), { code: "SQLITE_FULL", errno: 13 });
});

test("readonly snapshots coexist with the owner and need no writable lock directory", () => {
	const file = path();
	const handle = owner(file);
	const reader = openConnection(file, { ...OPTIONS, readonly: true });
	try {
		assert.deepEqual(reader.query("PRAGMA query_only").get(), { query_only: 1 });
		assert.throws(() => reader.exec("CREATE TABLE forbidden(x)"), { code: "SQLITE_READONLY" });
	} finally {
		reader.close();
	}
	handle.close();
	const snapshotWriter = openConnection(file, { ...OPTIONS, networkFilesystem: true });
	snapshotWriter.close();
	rmSync(`${file}.core.lock`);
	const directory = directories[directories.length - 1];
	if (directory === undefined) throw new Error("fixture directory missing");
	chmodSync(directory, 0o500);
	const snapshot = openConnection(file, { ...OPTIONS, readonly: true });
	try {
		assert.deepEqual(snapshot.query("SELECT max(version) n FROM schema_migrations").get(), {
			n: LATEST_SCHEMA_VERSION,
		});
		assert.equal(existsSync(`${file}.core.lock`), false);
	} finally {
		snapshot.close();
		chmodSync(directory, 0o700);
	}
});

test("numeric affinity and byte windows match Bun values", async () => {
	const handle = owner(path());
	const db = handle.connection();
	const values = [-0, 2 ** 51 - 1, 2 ** 51, 2 ** 52, 2 ** 53, 2 ** 62, 1.5];
	const query = db.query("SELECT typeof(?) kind, ? value");
	for (const value of values) {
		const row = query.get(value, value);
		assert.equal(
			row?.kind,
			Object.is(value, -0) || Math.abs(value) >= 2 ** 51 || !Number.isInteger(value) ? "real" : "integer",
		);
		if (typeof Bun !== "undefined") {
			const { Database } = await import("bun:sqlite");
			const reference = new Database(":memory:");
			try {
				assert.deepEqual(row, reference.query("SELECT typeof(?) kind, ? value").get(value, value));
			} finally {
				reference.close();
			}
		}
	}
	const buffer = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
	for (const value of [
		buffer,
		new Int8Array(buffer, 1, 3),
		new Uint16Array(buffer, 2, 2),
		new Float32Array(buffer),
		new DataView(buffer, 3, 2),
		Buffer.from([0, 255]),
	]) {
		const bytes = ArrayBuffer.isView(value)
			? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
			: new Uint8Array(value);
		assert.deepEqual(db.query("SELECT typeof(?) kind,hex(?) bytes").get(value, value), {
			kind: "blob",
			bytes: Buffer.from(bytes).toString("hex").toUpperCase(),
		});
	}
});

test("dangling aliases share the canonical target lock", () => {
	const file = path();
	const left = `${file}.left`;
	const right = `${file}.right`;
	symlinkSync("signet.db", left);
	symlinkSync("signet.db", right);
	const first = owner(left);
	assert.throws(() => open(right, OPTIONS), { code: "WORKSPACE_LOCK" });
	assert.throws(() => open(file, OPTIONS), { code: "WORKSPACE_LOCK" });
	first.close();
	owner(right);
	linkSync(file, `${file}.hard`);
	assert.throws(() => open(`${file}.hard`, OPTIONS), { code: "WORKSPACE_LOCK" });
});

test("external repair is epoch fenced and maintenance requires authorization", () => {
	const file = path();
	const first = owner(file);
	assert.throws(() => open(file, { ...OPTIONS, repair: true }), { code: "WORKSPACE_LOCK" });
	first.close();
	const repair = open(file, { ...OPTIONS, repair: true, lock: "external" });
	handles.push(repair);
	const next = open(file, { ...OPTIONS, lock: "external" });
	handles.push(next);
	assert.throws(() => repair.connection().exec("CREATE TABLE forbidden(x)"), { code: "STALE_EPOCH" });
	for (const statement of ["VACUUM", "PRAGMA wal_checkpoint(TRUNCATE)", 'PRAGMA "main"."journal_mode"=DELETE'])
		assert.throws(() => next.connection().exec(statement), /explicit maintenance/);
	next.close();
	repair.close();
	const authorized = open(file, { ...OPTIONS, lock: "external", maintenance: true });
	handles.push(authorized);
	authorized.connection().exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE)");
	const newer = open(file, { ...OPTIONS, lock: "external" });
	handles.push(newer);
	assert.throws(() => authorized.connection().exec("VACUUM"), { code: "STALE_EPOCH" });
});

test("PRAGMA shim rejects SQL injection and scripts preserve trigger boundaries", () => {
	const handle = owner(path());
	const db = handle.connection();
	for (const argument of [
		"user_version=1; CREATE TABLE injected(x)",
		"journal_mode; --",
		"user_version/**/=1",
		"user_version) VALUES(1)",
	])
		assert.throws(() => db.pragma(argument), /Invalid PRAGMA/);
	assert.deepEqual(db.query("SELECT name FROM sqlite_schema WHERE name='injected'").get(), null);
	db.exec(
		"BEGIN IMMEDIATE; CREATE TABLE script_values(x); CREATE TABLE script_copies(x); CREATE TRIGGER script_copy AFTER INSERT ON script_values BEGIN INSERT INTO script_copies VALUES(new.x); INSERT INTO script_copies VALUES(new.x+1); END;" +
			Array.from({ length: 1000 }, (_, i) => `INSERT INTO script_values VALUES(${i});`).join("") +
			"COMMIT;",
	);
	assert.deepEqual(db.query("SELECT count(*) n FROM script_copies").get(), { n: 2000 });
	for (let i = 0; i < 1000; i++) {
		const statement = db.prepare("SELECT ? value");
		assert.deepEqual(statement.get(i), { value: i });
		statement.finalize();
	}
});

test("open rejects targetVersion instead of constructing a partial owner", () => {
	assert.throws(() => open(path(), { ...OPTIONS, targetVersion: 196 }), { code: "TARGET_VERSION_UNSUPPORTED" });
});

test("finalized statement leases remain usable across counter advancement", () => {
	const db = openConnection(":memory:", { ...OPTIONS, repair: true });
	try {
		for (let index = 0; index < 1000; index++) {
			const statement = db.prepare("SELECT ? value");
			assert.deepEqual(statement.get(index), { value: index });
			statement.finalize();
		}
	} finally {
		db.close();
	}
});

test("large script preparation scales with script length", () => {
	const script = `import {openConnection} from ${JSON.stringify(new URL("../index.ts", import.meta.url).href)};
const db=openConnection(":memory:",{networkFilesystem:false,now:"2026-12-09T00:00:00.000Z",repair:true});
const times=[];
for(const n of [10000,40000]) {const sql="SELECT 1;".repeat(n);const samples=[];for(let i=0;i<3;i++){const start=performance.now();db.exec(sql);samples.push(performance.now()-start);}samples.sort((a,b)=>a-b);times.push(samples[1]);}
db.close();console.log(JSON.stringify(times));`;
	const child = spawnSync(process.execPath, ["--eval", script], { encoding: "utf8", timeout: 15000 });
	assert.equal(child.status, 0, child.stderr);
	const samples: unknown = JSON.parse(child.stdout);
	assert.ok(Array.isArray(samples) && samples.length === 2 && samples.every((value) => typeof value === "number"));
	const small: unknown = samples[0];
	const large: unknown = samples[1];
	assert.ok(typeof small === "number" && typeof large === "number" && small > 0 && large < small * 6, child.stdout);
});
