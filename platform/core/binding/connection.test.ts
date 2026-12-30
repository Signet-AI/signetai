import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import {
	open,
	openConnection,
	migrate,
	LATEST_SCHEMA_VERSION,
	type Status,
	SQLiteError,
	ClassifiedDestinationError,
} from "./index.ts";

interface StatementLike {
	run(...args: readonly unknown[]): { readonly changes: number; readonly lastInsertRowid: number | bigint };
	get(...args: readonly unknown[]): unknown;
	all(...args: readonly unknown[]): unknown[];
	values(...args: readonly unknown[]): unknown[][];
	iterate(...args: readonly unknown[]): IterableIterator<unknown>;
	safeIntegers(enabled?: boolean): StatementLike;
	finalize(): void;
	readonly isFinalized: boolean;
	readonly paramsCount: number;
	readonly columnNames: readonly string[];
}
interface TransactionLike {
	(): unknown;
	deferred(): unknown;
	immediate(): unknown;
	exclusive(): unknown;
}
interface DatabaseLike {
	prepare(sql: string, ...args: readonly unknown[]): StatementLike;
	query(sql: string): StatementLike;
	exec(sql: string): unknown;
	transaction(fn: () => unknown): TransactionLike;
	readonly inTransaction: boolean;
	close(): void;
}
function isDatabase(value: unknown): value is DatabaseLike {
	return (
		typeof value === "object" &&
		value !== null &&
		"prepare" in value &&
		typeof value.prepare === "function" &&
		"query" in value &&
		typeof value.query === "function" &&
		"exec" in value &&
		typeof value.exec === "function" &&
		"transaction" in value &&
		typeof value.transaction === "function" &&
		"close" in value &&
		typeof value.close === "function"
	);
}
interface Options {
	readonly strict?: boolean;
	readonly safeIntegers?: boolean;
}
const core = {
	name: "core",
	create: (options: Options): DatabaseLike =>
		openConnection(":memory:", { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z", ...options }),
};
const factories: { readonly name: string; readonly create: (options: Options) => DatabaseLike }[] = [core];
if (typeof Bun !== "undefined") {
	const { Database } = await import("bun:sqlite");
	factories.push({
		name: "bun:sqlite",
		create: (options) => {
			const db: unknown = new Database(":memory:", { create: true, readwrite: true, ...options });
			assert.ok(isDatabase(db));
			return db;
		},
	});
}
for (const factory of factories) {
	describe(`${factory.name} SQL contract`, () => {
		it("preserves values, named prefixes, bindings, safe integers and cached statements", () => {
			const db = factory.create({});
			try {
				db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, value TEXT, bytes BLOB)");
				const insert = db.prepare("INSERT INTO t(value,bytes) VALUES(?,?)");
				assert.deepEqual(insert.run("hello", new Uint8Array([0, 255])), { changes: 1, lastInsertRowid: 1 });
				assert.deepEqual(insert.run(["world", null]), { changes: 1, lastInsertRowid: 2 });
				const row = db.query("SELECT id,value,bytes FROM t ORDER BY id");
				assert.equal(row, db.query("SELECT id,value,bytes FROM t ORDER BY id"));
				assert.deepEqual(row.columnNames, ["id", "value", "bytes"]);
				assert.deepEqual(row.get(), { id: 1, value: "hello", bytes: new Uint8Array([0, 255]) });
				assert.deepEqual(row.values(), [
					[1, "hello", new Uint8Array([0, 255])],
					[2, "world", null],
				]);
				assert.deepEqual([...row.iterate()], row.all());
				assert.equal(db.query("SELECT 1 WHERE 0").get(), null);
				assert.deepEqual(db.query("SELECT 1").run(), { changes: 0, lastInsertRowid: 2 });
				const named = db.prepare("SELECT $a a,:b b,@c c");
				assert.equal(named.paramsCount, 3);
				assert.deepEqual(named.get({ $a: 1, ":b": true, "@c": "z" }), { a: 1, b: 1, c: "z" });
				assert.deepEqual(named.get(), { a: 1, b: 1, c: "z" });
				named.get({ $a: 2 });
				assert.deepEqual(named.get(), { a: 2, b: null, c: null });
				assert.throws(() => named.get(1, 2));
				const integer = db.prepare("SELECT ? value").safeIntegers(true);
				assert.deepEqual(integer.get(9007199254740993n), { value: 9007199254740993n });
				assert.deepEqual(integer.safeIntegers(false).get(), { value: 9007199254740992 });
				assert.equal(typeof insert.safeIntegers(true).run("big", null).lastInsertRowid, "bigint");
				const initial = db.prepare("SELECT ? value", [42]);
				assert.deepEqual(initial.get(), { value: 42 });
				initial.finalize();
				assert.equal(initial.isFinalized, true);
				assert.throws(() => initial.get());
				assert.throws(() => db.prepare("SELECT no_such_column"));
			} finally {
				db.close();
			}
		});
		it("streams reads and releases a cursor on early return or error", () => {
			const db = factory.create({});
			try {
				const cursor = db
					.query(
						"WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<4) SELECT CASE WHEN x=3 THEN json('invalid') ELSE x END x FROM n",
					)
					.iterate();
				assert.deepEqual(cursor.next(), { done: false, value: { x: 1 } });
				assert.deepEqual(cursor.next(), { done: false, value: { x: 2 } });
				assert.throws(() => cursor.next(), /malformed JSON/);
				cursor.return?.();
				assert.deepEqual(db.query("SELECT 9 x").get(), { x: 9 });
				const finite = db.query("SELECT 1 x UNION ALL SELECT 2").iterate();
				assert.deepEqual(finite.next().value, { x: 1 });
				finite.return?.();
				db.exec("CREATE TABLE after_cursor(x)");
				assert.equal(db.inTransaction, false);
			} finally {
				db.close();
			}
		});
		it("commits transaction variants, rolls back exceptions and contains nested rollback", () => {
			const db = factory.create({});
			try {
				db.exec("CREATE TABLE t(x)");
				const insert = db.prepare("INSERT INTO t VALUES(?)");
				const tx = db.transaction(() => {
					assert.equal(db.inTransaction, true);
					insert.run(1);
					return 9;
				});
				for (const run of [tx, tx.deferred, tx.immediate, tx.exclusive]) assert.equal(run(), 9);
				const fail = db.transaction(() => {
					insert.run(2);
					throw new Error("rollback");
				});
				assert.throws(fail, /rollback/);
				db.transaction(() => {
					assert.throws(fail, /rollback/);
					insert.run(3);
				})();
				assert.equal(db.inTransaction, false);
				assert.deepEqual(db.query("SELECT x FROM t").values(), [[1], [1], [1], [1], [3]]);
				db.exec("BEGIN IMMEDIATE; INSERT INTO t VALUES(4); ROLLBACK; -- trailing comment");
				assert.deepEqual(db.query("SELECT count(*) n FROM t").get(), { n: 5 });
			} finally {
				db.close();
			}
		});
	});
}

describe("core SQL contract beyond bun:sqlite", () => {
	const factory = core;
	it("keeps sibling CTE references separate from nesting depth", () => {
		const db = factory.create({});
		try {
			const columns = Array.from({ length: 1100 }, (_, i) => `(SELECT value FROM reference) AS c${i}`);
			assert.deepEqual(db.prepare(`WITH reference AS (SELECT 7 value) SELECT ${columns.join(",")}`).values(), [
				Array.from({ length: 1100 }, () => 7),
			]);
		} finally {
			db.close();
		}
	});
	it("preserves cached row shape and safe column names", () => {
		const db = factory.create({});
		try {
			db.exec("CREATE TABLE t(x); INSERT INTO t VALUES(1)");
			const statement = db.query("SELECT * FROM t");
			assert.deepEqual(statement.get(), { x: 1 });
			db.exec("ALTER TABLE t ADD COLUMN y TEXT DEFAULT 'added'");
			assert.deepEqual(statement.get(), { x: 1 });
			assert.deepEqual(db.prepare("SELECT * FROM t").get(), { x: 1, y: "added" });
			const row = db.query("SELECT 3 AS '__proto__'").get();
			assert.equal(Object.hasOwn(Object(row), "__proto__"), true);
		} finally {
			db.close();
		}
	});
	it("matches strict named keys, constructor safe integers and SQLite error properties", () => {
		const db = factory.create({ strict: true, safeIntegers: true });
		try {
			const statement = db.prepare("SELECT $x x");
			assert.deepEqual(statement.get({ x: 7 }), { x: 7n });
			assert.throws(() => statement.get({ $x: 7 }));
			db.exec("CREATE TABLE u(x TEXT UNIQUE); INSERT INTO u VALUES('same')");
			assert.throws(
				() => db.prepare("INSERT INTO u VALUES(?)").run("same"),
				(error: unknown) =>
					error instanceof Error &&
					"code" in error &&
					error.code === "SQLITE_CONSTRAINT_UNIQUE" &&
					"errno" in error &&
					error.errno === 2067 &&
					error.message === "UNIQUE constraint failed: u.x",
			);
		} finally {
			db.close();
		}
	});
});

function fixture(run: (path: string) => void): void {
	const directory = mkdtempSync(join(tmpdir(), "signet-core-binding-"));
	try {
		run(join(directory, "signet.db"));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

describe("core workspace lifecycle", () => {
	it("locks across processes and releases on close including surviving statements", () =>
		fixture((path) => {
			const owner = open(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z" });
			const statement = owner.connection().prepare("SELECT 1");
			try {
				assert.throws(
					() => open(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z" }),
					/WORKSPACE_LOCK/,
				);
				const child = spawnSync(
					process.execPath,
					[
						"--eval",
						`import {open} from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)}; try {open(${JSON.stringify(path)}, {networkFilesystem:false,now:"2026-12-09T00:00:00.000Z"});process.exit(2)} catch(error) {if(!String(error).includes("WORKSPACE_LOCK")) throw error}`,
					],
					{ encoding: "utf8" },
				);
				assert.equal(child.status, 0, child.stderr);
			} finally {
				owner.close();
			}
			assert.throws(() => statement.get(), /closed/);
			const successor = open(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z" });
			successor.close();
		}));
	it("fences stale autocommit and explicit transaction writes but still serves reads", () =>
		fixture((path) => {
			const first = open(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z", lock: "external" });
			const db = first.connection();
			db.exec("CREATE TABLE t(x)");
			const next = open(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z", lock: "external" });
			try {
				assert.equal(next.epoch, first.epoch + 1);
				for (const write of [
					() => db.query("INSERT INTO t VALUES(?)").run(1),
					() => db.exec("INSERT INTO t VALUES(2)"),
					() => db.query("INSERT INTO t VALUES(3) RETURNING x").all(),
					() => db.transaction(() => db.query("INSERT INTO t VALUES(4)").run())(),
				]) {
					assert.throws(
						write,
						(error: unknown) => error instanceof Error && "code" in error && error.code === "STALE_EPOCH",
					);
				}
				assert.deepEqual(db.query("SELECT count(*) n FROM t").get(), { n: 0 });
				next.connection().query("INSERT INTO t VALUES(5)").run();
				assert.deepEqual(db.query("SELECT x FROM t").get(), { x: 5 });
			} finally {
				next.close();
				first.close();
			}
		}));
	it("opens damaged storage for repair without migrations and still holds the lock", () =>
		fixture((path) => {
			writeFileSync(path, Buffer.alloc(8192, 17));
			assert.throws(() => open(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z" }));
			const repair = open(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z", repair: true });
			try {
				assert.throws(
					() => open(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z", repair: true }),
					/WORKSPACE_LOCK/,
				);
				assert.throws(() => repair.connection().query("SELECT * FROM sqlite_schema").all());
			} finally {
				repair.close();
			}
		}));
	it("opens a database whose version table is damaged, as far as the damage allows", () =>
		fixture((path) => {
			const now = "2026-12-09T00:00:00.000Z";
			const owner = open(path, { networkFilesystem: true, now });
			const page = owner
				.connection()
				.query(
					"SELECT rootpage AS root, (SELECT page_size FROM pragma_page_size) AS size FROM sqlite_schema WHERE name='schema_migrations'",
				)
				.get();
			owner.close();
			assert.ok(page && typeof page === "object" && "root" in page && "size" in page);
			const size = Number(page.size);
			const bytes = readFileSync(path);
			bytes.fill(0xff, (Number(page.root) - 1) * size, Number(page.root) * size);
			writeFileSync(path, bytes);
			for (const mode of [
				{ readonly: true },
				{ repair: true },
				{ repair: true, repairWrite: true },
				{ deferMigrations: true },
			]) {
				const handle = open(path, { networkFilesystem: true, now, ...mode });
				try {
					assert.deepEqual(handle.connection().query("SELECT count(*) n FROM session_transcripts").get(), { n: 0 });
				} finally {
					handle.close();
				}
			}
		}));
	it("reports why a damaged database does not open", () =>
		fixture((path) => {
			writeFileSync(path, Buffer.alloc(8192, 17));
			assert.throws(
				() => open(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z" }),
				/file is not a database/,
			);
		}));
	it("runs migration entrypoints, reports status, and fails closed on unknown operations", () =>
		fixture((path) => {
			const result = migrate(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z", targetVersion: 0 });
			assert.deepEqual(result, { fromVersion: 0, toVersion: 0, applied: [] });
			const probe = openConnection(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z", readonly: true });
			try {
				assert.equal(probe.query("SELECT name FROM sqlite_schema WHERE name='core_owner'").get(), null);
			} finally {
				probe.close();
			}
			const owner = open(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z" });
			try {
				const status = owner.call<Status>("status", {});
				assert.equal(status.latestVersion, LATEST_SCHEMA_VERSION);
				assert.equal(status.epoch, owner.epoch);
				assert.ok(status.sqliteVersion >= "3.53.2");
				assert.throws(() => owner.call("not-an-operation", {}), /Unknown core operation/);
			} finally {
				owner.close();
			}
		}));
	it("keeps read-only handles read-only and applies filesystem policy", () =>
		fixture((path) => {
			const writer = openConnection(path, { networkFilesystem: true, now: "2026-12-09T00:00:00.000Z" });
			assert.deepEqual(writer.query("PRAGMA journal_mode").get(), { journal_mode: "delete" });
			assert.deepEqual(writer.query("PRAGMA recursive_triggers").get(), { recursive_triggers: 1 });
			assert.deepEqual(writer.pragma("synchronous"), [{ synchronous: 2 }]);
			assert.deepEqual(writer.query("PRAGMA busy_timeout").get(), { timeout: 5000 });
			assert.deepEqual(writer.query("PRAGMA temp_store").get(), { temp_store: 2 });
			writer.exec(
				"CREATE TABLE t(x); CREATE TABLE snapshot_evidence(v); INSERT INTO snapshot_evidence VALUES('preserved')",
			);
			writer.close();
			for (const repair of [false, true]) {
				const reader = openConnection(path, {
					networkFilesystem: false,
					now: "2026-12-09T00:00:00.000Z",
					readonly: true,
					repair,
				});
				const copyPath = `${path}.${repair ? "repair" : "normal"}.snapshot`;
				try {
					reader.prepare("VACUUM INTO ?").run(copyPath);
					assert.deepEqual(reader.query("PRAGMA query_only").get(), { query_only: 1 });
					assert.throws(() => reader.prepare("VACUUM INTO ?").run(copyPath), /exists/);
					assert.deepEqual(reader.query("PRAGMA query_only").get(), { query_only: 1 });
					assert.throws(() => reader.exec("CREATE TEMP TABLE forbidden_snapshot_write(x)"), /readonly/);
					assert.throws(() => reader.query("INSERT INTO t VALUES(1)").run(), /readonly/);
					assert.deepEqual(reader.query("SELECT count(*) n FROM t").get(), { n: 0 });
				} finally {
					reader.close();
				}
				const snapshot = openConnection(copyPath, {
					networkFilesystem: false,
					now: "2026-12-09T00:00:00.000Z",
					readonly: true,
				});
				try {
					assert.deepEqual(snapshot.query("SELECT count(*) n FROM t").get(), { n: 0 });
					assert.deepEqual(snapshot.query("SELECT v FROM snapshot_evidence").all(), [{ v: "preserved" }]);
				} finally {
					snapshot.close();
				}
			}
		}));
	it("installs authority epoch triggers and excludes observational updates", () =>
		fixture((path) => {
			const db = openConnection(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z" });
			try {
				const epoch = () => db.query("SELECT epoch FROM temp.signet_authority_epoch").get();
				assert.deepEqual(epoch(), { epoch: 0 });
				db.exec("INSERT INTO api_keys(id,prefix,name,key_hash,created_at) VALUES('u','prefix','one','hash','fixed')");
				assert.deepEqual(epoch(), { epoch: 1 });
				db.exec("UPDATE api_keys SET last_used_at='observed'; UPDATE agents SET updated_at='observed'");
				assert.deepEqual(epoch(), { epoch: 1 });
				db.exec("UPDATE api_keys SET name='two'");
				assert.deepEqual(epoch(), { epoch: 2 });
				db.exec("DELETE FROM api_keys");
				assert.deepEqual(epoch(), { epoch: 3 });
			} finally {
				db.close();
			}
		}));
	it("enforces create:false without creating a database", () =>
		fixture((path) => {
			assert.throws(
				() => openConnection(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z", create: false }),
				(error: unknown) => error instanceof Error && "code" in error && error.code === "SQLITE_CANTOPEN",
			);
			assert.equal(existsSync(path), false);
		}));
	it("statically registers vec0 and FTS5, JSON, math and required compiled features", () => {
		const db = openConnection(":memory:", { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z" });
		try {
			db.exec(
				"CREATE VIRTUAL TABLE v USING vec0(embedding float[2]); CREATE VIRTUAL TABLE f USING fts5(content, tokenize='porter unicode61')",
			);
			db.query("INSERT INTO v(rowid,embedding) VALUES(?,?)").run(1, "[1,2]");
			db.query("INSERT INTO v(rowid,embedding) VALUES(?,?)").run(2, "[4,5]");
			assert.deepEqual(db.query("SELECT rowid FROM v WHERE embedding MATCH ? AND k=1 ORDER BY distance").all("[1,2]"), [
				{ rowid: 1 },
			]);
			db.query("INSERT INTO f(content) VALUES(?)").run("running café");
			assert.equal(db.query("SELECT rowid FROM f WHERE f MATCH 'run cafe'").all().length, 1);
			assert.deepEqual(db.query(`SELECT json_extract('{"v":4}','$.v') value,sqrt(9) root`).get(), {
				value: 4,
				root: 3,
			});
			const options = db
				.query("PRAGMA compile_options")
				.all<{ readonly compile_options: string }>()
				.map((row) => row.compile_options);
			for (const feature of [
				"ENABLE_FTS5",
				"ENABLE_MATH_FUNCTIONS",
				"ENABLE_DBSTAT_VTAB",
				"ENABLE_RTREE",
				"ENABLE_COLUMN_METADATA",
				"MAX_VARIABLE_NUMBER=250000",
			])
				assert.ok(options.includes(feature), feature);
		} finally {
			db.close();
		}
	});
});
it("stages migration without releasing ownership or skipping connection policy", () => {
	const directory = mkdtempSync(join(tmpdir(), "signet-staged-migration-"));
	const path = join(directory, "memory.db");
	const now = "2026-12-09T00:00:00.000Z";
	const db = openConnection(path, { networkFilesystem: false, now, deferMigrations: true });
	try {
		assert.equal(db.epoch, 0);
		assert.throws(() => {
			const invalid = openConnection(path, { networkFilesystem: false, now, deferMigrations: true, lock: "external" });
			invalid.close();
		}, /file lock/i);
		assert.equal(db.query("SELECT name FROM sqlite_schema WHERE name='schema_migrations'").get(), null);
		assert.deepEqual(db.query("PRAGMA journal_mode").get(), { journal_mode: "wal" });
		assert.deepEqual(db.query("PRAGMA auto_vacuum").get(), { auto_vacuum: 2 });
		assert.deepEqual(db.query("PRAGMA recursive_triggers").get(), { recursive_triggers: 1 });
		const locked = () => openConnection(path, { networkFilesystem: false, now, repair: true });
		assert.throws(locked, /lock/i);
		const completed: number[] = [];
		const result = db.migrate({ now }, (event) => {
			if (event.phase === "complete") completed.push(event.version);
		});
		assert.equal(result.fromVersion, 0);
		assert.equal(result.toVersion, LATEST_SCHEMA_VERSION);
		assert.deepEqual(completed, result.applied);
		assert.ok(db.epoch > 0);
		assert.throws(locked, /lock/i);
		const epoch = db.epoch;
		assert.deepEqual(db.migrate({ now }).applied, []);
		assert.equal(db.epoch, epoch);
		const reader = openConnection(path, { networkFilesystem: false, now, readonly: true });
		try {
			assert.deepEqual(reader.query("PRAGMA query_only").get(), { query_only: 1 });
			assert.throws(() => reader.migrate({ now }), /readonly/i);
		} finally {
			reader.close();
		}
	} finally {
		db.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("core helpers preserve safe integers across MessagePack numeric encodings", () => {
	const db = openConnection(":memory:", { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z" });
	try {
		for (const id of [2 ** 32, 2 ** 53 - 1]) {
			const classification = `cls_large_${id}`;
			db.prepare("INSERT INTO classifications(id,name) VALUES(?,?)").run(classification, classification);
			db.prepare("INSERT INTO compartments(id,key) VALUES(?,?)").run(id, classification);
			db.prepare("INSERT INTO compartment_members(compartment_id,classification_id) VALUES(?,?)").run(
				id,
				classification,
			);
			assert.equal(db.core("compartments.validate_compartment", { c: id }), id);
			assert.deepEqual(
				db.core("compartments.classifications_for_write", { input: { agentId: "default", parentCompartment: id } }),
				[classification],
			);
		}
		for (const id of [1.5, 2 ** 53, Infinity, NaN]) {
			assert.throws(() => db.core("compartments.validate_compartment", { c: id }));
			assert.throws(() =>
				db.core("compartments.classifications_for_write", { input: { agentId: "default", parentCompartment: id } }),
			);
		}
	} finally {
		db.close();
	}
});

it("retired helper operations are not exposed", () => {
	const db = openConnection(":memory:", { repair: true, networkFilesystem: false, now: "2026-12-09T00:00:00.000Z" });
	try {
		for (const op of ["vector_recall_rows_sql", "vector_admission_remove_sql", "fts_source_ready"]) {
			assert.throws(() =>
				db.core(`compartments.${op}`, {
					base: "vec_embeddings",
					store: "embeddings",
					condition: "e.id=?",
					ids: "SELECT ?",
				}),
			);
		}
	} finally {
		db.close();
	}
});

it("core vector SQL builders reject untrusted identifiers", () => {
	const db = openConnection(":memory:", { repair: true, networkFilesystem: false, now: "2026-12-09T00:00:00.000Z" });
	try {
		const requests = [
			{
				op: "compartments.vector_admission_rows_sql",
				payload: { store: "embeddings", wanted: "?", preparingBase: "vec_embeddings" },
				fields: ["store", "preparingBase"],
			},
			{
				op: "compartments.vector_admission_move_sql",
				payload: {
					base: "vec_embeddings",
					store: "embeddings",
					table: "vec_embeddings__admission0",
					wanted: "?",
					generation: 1,
					fallbackTable: "vec_embeddings",
				},
				fields: ["base", "store", "table", "fallbackTable"],
			},
		];
		for (const { op, payload, fields } of requests) {
			assert.equal(typeof db.core(op, payload), "string");
			for (const field of fields) {
				for (const value of ["x;DROP TABLE memories", "1invalid", "a.b", "é", ""]) {
					assert.throws(() => db.core(op, { ...payload, [field]: value }));
				}
			}
		}
	} finally {
		db.close();
	}
});

it("keeps compartment metadata work independent of unrelated table count", () => {
	const columns = ["compartments.columns", { table: "probe_0" }] as const;
	const pending = ["shards.fts_has_pending", { base: "memories_fts", agentId: null }] as const;
	const catalogRead = ["shards.bind_vector_writers", {}] as const;
	const boundaries = {
		savepoint: ["SAVEPOINT probe", "RELEASE probe", [columns]],
		transaction: ["BEGIN IMMEDIATE", "COMMIT", [columns]],
		deferred: ["begin transaction;", "end;", [columns]],
		read: [undefined, undefined, [pending]],
		catalogRead: ["BEGIN IMMEDIATE", "COMMIT", [catalogRead, columns]],
	} as const;
	const measure = (size: number, [open, close, calls]: (typeof boundaries)[keyof typeof boundaries]): number => {
		const db = openConnection(":memory:", {
			networkFilesystem: false,
			repair: true,
			now: "2026-12-09T00:00:00.000Z",
		});
		try {
			db.exec(Array.from({ length: size }, (_, i) => `CREATE TABLE probe_${i}(value TEXT);`).join(""));
			const savepoint = open?.startsWith("SAVEPOINT") === true;
			if (savepoint) db.exec("BEGIN IMMEDIATE");
			assert.deepEqual(db.core("compartments.columns", { table: "probe_0" }), ["value"]);
			const samples: number[] = [];
			for (let trial = 0; trial < 5; trial++) {
				const started = performance.now();
				for (let i = 0; i < 500; i++) {
					if (open !== undefined) db.exec(open);
					for (const [op, payload] of calls) db.core(op, payload);
					if (close !== undefined) db.exec(close);
				}
				samples.push(performance.now() - started);
			}
			if (savepoint) db.exec("ROLLBACK");
			const median = samples.sort((a, b) => a - b)[2];
			assert.ok(median !== undefined);
			return median;
		} finally {
			db.close();
		}
	};
	for (const [name, boundary] of Object.entries(boundaries)) {
		const small = measure(1, boundary);
		const large = measure(1000, boundary);
		assert.ok(large / small < 3, `${name}: stable schema metadata scaled with table count: ${large / small}`);
	}
});

it("sees schema changes across retained transaction boundaries", () => {
	const directory = mkdtempSync(join(tmpdir(), "signet-schema-cache-"));
	const now = "2026-12-20T00:00:00.000Z";
	const path = join(directory, "signet.db");
	const db = openConnection(path, { networkFilesystem: false, repair: true, now });
	try {
		db.exec("CREATE TABLE probe(a)");
		const reader = openConnection(path, { networkFilesystem: false, now, readonly: true });
		try {
			reader.exec("BEGIN");
			assert.deepEqual(reader.core("compartments.columns", { table: "probe" }), ["a"]);
			reader.exec("COMMIT");
			db.exec("ALTER TABLE probe ADD COLUMN b");
			reader.exec("BEGIN");
			assert.deepEqual(reader.core("compartments.columns", { table: "probe" }), ["a", "b"]);
			reader.exec("COMMIT");
		} finally {
			reader.close();
		}
		db.exec("BEGIN IMMEDIATE; ALTER TABLE probe ADD COLUMN c");
		assert.deepEqual(db.core("compartments.columns", { table: "probe" }), ["a", "b", "c"]);
		db.exec("ROLLBACK");
		db.exec("BEGIN");
		assert.deepEqual(db.core("compartments.columns", { table: "probe" }), ["a", "b"]);
		db.exec("COMMIT");
		db.exec("BEGIN IMMEDIATE");
		db.exec("ALTER TABLE probe ADD COLUMN d");
		assert.deepEqual(db.core("compartments.columns", { table: "probe" }), ["a", "b", "d"]);
		db.exec("COMMIT");
		db.exec("BEGIN");
		assert.deepEqual(db.core("compartments.columns", { table: "probe" }), ["a", "b", "d"]);
		db.exec("COMMIT");
	} finally {
		db.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("core helpers share SQL transactions and nested rollback", () => {
	const db = openConnection(":memory:", { networkFilesystem: false, repair: true, now: new Date().toISOString() });
	try {
		assert.deepEqual(db.prepare("PRAGMA foreign_keys").get(), { foreign_keys: 0 });
		db.exec(
			"CREATE TABLE compartments(id INTEGER PRIMARY KEY,key TEXT UNIQUE,created_at TEXT); CREATE TABLE compartment_members(compartment_id INTEGER,classification_id TEXT)",
		);
		db.exec("BEGIN IMMEDIATE");
		const payload = { ids: ["cls_a"], now: "2026-12-09T00:00:00.000Z" };
		const first = db.core<number>("compartments.compartment_for", payload);
		assert.deepEqual(db.prepare("SELECT key,created_at FROM compartments WHERE id=?").get(first), {
			key: "cls_a",
			created_at: payload.now,
		});
		db.exec("SAVEPOINT nested");
		db.core("compartments.compartment_for", { ...payload, ids: ["cls_b"] });
		db.exec("ROLLBACK TO nested; RELEASE nested");
		assert.deepEqual(db.prepare("SELECT key FROM compartments").all(), [{ key: "cls_a" }]);
		db.exec("ROLLBACK");
		assert.deepEqual(db.prepare("SELECT * FROM compartments").all(), []);
		db.exec("BEGIN IMMEDIATE");
		db.core("compartments.compartment_for", payload);
		db.exec("COMMIT");
		assert.deepEqual(db.prepare("SELECT key FROM compartments").all(), [{ key: "cls_a" }]);
		db.exec("CREATE TABLE columns_probe(a)");
		assert.deepEqual(db.core("compartments.columns", { table: "columns_probe" }), ["a"]);
		db.exec("SAVEPOINT schema_change; ALTER TABLE columns_probe ADD COLUMN b");
		assert.deepEqual(db.core("compartments.columns", { table: "columns_probe" }), ["a", "b"]);
		db.exec("ROLLBACK TO schema_change; RELEASE schema_change");
		assert.deepEqual(db.core("compartments.columns", { table: "columns_probe" }), ["a"]);
		db.exec("savepoint retained_schema;");
		db.exec("ALTER TABLE columns_probe ADD COLUMN c");
		assert.deepEqual(db.core("compartments.columns", { table: "columns_probe" }), ["a", "c"]);
		db.exec("release retained_schema;");
		assert.deepEqual(db.core("compartments.columns", { table: "columns_probe" }), ["a", "c"]);
		assert.throws(
			() => db.core("compartments.classifications_for_write", { input: { agentId: "alice" } }),
			(error: unknown) =>
				error instanceof SQLiteError &&
				error.code === "SQLITE_ERROR" &&
				error.errno === 1 &&
				error.message.includes("classification_assignments"),
		);
		db.exec(
			"CREATE TABLE classification_assignments(classification_id,target_kind,target_id,agent_id); CREATE TABLE classification_audience(classification_id,principal_kind,principal_id); CREATE TABLE group_members(group_id,user_id)",
		);
		const destination = { input: { agentId: "alice", parentCompartment: first } };
		assert.deepEqual(db.core("compartments.classifications_for_write", destination), ["cls_a"]);
		assert.throws(
			() => db.core("compartments.classifications_for_write", { ...destination, principal: { userId: "alice" } }),
			ClassifiedDestinationError,
		);
	} finally {
		db.close();
	}
});
