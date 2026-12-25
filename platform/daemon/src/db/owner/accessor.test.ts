import { Database, type SQLQueryBindings } from "bun:sqlite";
import {
	migrate,
	open,
	maintenanceCall,
	openConnection,
	type Connection as CoreConnection,
} from "@signet/core-binding";
import classificationOracle from "../../../../core/binding/test/fixtures/classification-write-oracle.json";

class FixtureDatabase extends Database {
	readonly statements = new Set<{ finalize(): void; readonly isFinalized?: boolean }>();
	override prepare<Row, Params extends SQLQueryBindings | SQLQueryBindings[]>(sql: string, params?: Params) {
		const statement = super.prepare<Row, Params>(sql, params);
		this.statements.add(statement);
		return statement;
	}
	override close(strict?: boolean): void {
		for (const statement of this.statements) if (!statement.isFinalized) statement.finalize();
		this.statements.clear();
		super.close(strict);
	}
}

import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	statfsSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import {
	backfillVecEmbeddings,
	backupBeforeMigration,
	backupBeforeMigrationAsync,
	closeDbAccessor,
	copyMigrationBackupChunks,
	DbReadAdmissionCancelledError,
	DbReadAdmissionRejectedError,
	DbSpacePreflightError,
	DbWriteQueueFullError,
	getDbAccessor,
	hasPendingMigrationBackup,
	initDbAccessor,
	initDbAccessorAsync,
	initDbAccessorLite,
	isGeneratedMigrationBackupName,
	MAX_READ_CONNECTIONS,
	MAX_WRITE_QUEUE,
	MIGRATION_BACKUP_CHUNK_BYTES,
	MigrationBackupAdmissionError,
	pruneMigrationBackupsAfterIntegrity,
	readVecEmbeddingDimensions,
	resolveSqliteAgentsDir,
	runWriteTxAsync,
	VEC_EMBEDDING_POST_READY_BUDGET_MS,
	vecEmbeddingsSchemaNeedsRepair,
	withScopedReadSession,
	withoutReadSnapshot,
} from "./accessor";
import {
	establishEventLoopHeartbeatBaseline,
	getEventLoopLiveness,
	recordEventLoopHeartbeat,
	resetDbObservability,
} from "../observability/observability";
import { classificationsForWrite, withFtsAdmissionWrites, withWritePrincipal } from "@signet/core";
import { createDbOwnerClient } from "./client";
import { isFtsIndexIncomplete } from "../integrity/fts-index-state";

function joinedFixture(path: string): CoreConnection {
	const inspector = new Database(path, { readonly: true });
	const state = inspector.prepare("SELECT epoch FROM core_owner WHERE id=1").get();
	inspector.close(true);
	if (state === null || typeof state.epoch !== "number") throw new Error("Fixture owner epoch required");
	return openConnection(path, {
		networkFilesystem: false,
		now: new Date().toISOString(),
		lock: "external",
		joinEpoch: state.epoch,
	});
}

function tmpDbPath(): string {
	const dir = join(tmpdir(), `signet-accessor-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	return join(dir, "test.db");
}

describe("DbAccessor", () => {
	const cleanupDirs: string[] = [];
	test("read leases finalize statements before returning their connection to the pool", async () => {
		const path = tmpDbPath();
		cleanupDirs.push(join(path, ".."));
		initDbAccessor(path);
		const statement = await getDbAccessor().withReadDbAsync((db) => {
			const query = db.prepare("SELECT 1 AS value");
			query.get();
			return query;
		});
		expect(() => statement.get()).toThrow();
		expect(await getDbAccessor().withReadDbAsync((db) => db.prepare("SELECT 2 AS value").get())).toEqual({ value: 2 });
	});
	test("a scoped read session pins one snapshot until a write or its end and then releases its connection", async () => {
		const path = tmpDbPath();
		cleanupDirs.push(join(path, ".."));
		initDbAccessor(path);
		const accessor = getDbAccessor();
		await accessor.withWriteTxAsync((db) => db.exec("CREATE TABLE session_probe (value INTEGER)"));
		const count = (db: import("./accessor").ReadDb): unknown => {
			const row = db.prepare("SELECT count(*) AS n FROM session_probe").get();
			return typeof row === "object" && row !== null && "n" in row ? row.n : null;
		};
		const seen = await withScopedReadSession(async () => {
			const first = await accessor.withReadDbAsync(count);
			const outside = new Database(path);
			outside.exec("INSERT INTO session_probe VALUES (1)");
			outside.close();
			const second = await accessor.withReadDbAsync(count);
			await accessor.withWriteTxAsync((db) => db.exec("INSERT INTO session_probe VALUES (2)"));
			const third = await accessor.withReadDbAsync(count);
			await expect(withScopedReadSession(async () => undefined)).rejects.toThrow("already open");
			return [first, second, third];
		});
		expect(seen).toEqual([0, 0, 2]);
		expect(await accessor.withReadDbAsync(count)).toBe(2);
		await expect(
			withScopedReadSession(async () => {
				await accessor.withReadDbAsync(count);
				throw new Error("job failed");
			}),
		).rejects.toThrow("job failed");
		await accessor.withWriteTxAsync((db) => db.exec("INSERT INTO session_probe VALUES (3)"));
		expect(await accessor.withReadDbAsync(count)).toBe(3);
		expect(await withScopedReadSession(async () => await accessor.withReadDbAsync(count))).toBe(3);
	});
	test("a scoped read session ends its snapshot for an external wait and reopens it on the next read", async () => {
		const path = tmpDbPath();
		cleanupDirs.push(join(path, ".."));
		initDbAccessor(path);
		const accessor = getDbAccessor();
		await accessor.withWriteTxAsync((db) => db.exec("CREATE TABLE session_probe (value INTEGER)"));
		await accessor.withWriteTxAsync((db) => db.exec("INSERT INTO session_probe VALUES (0)"));
		const count = (db: import("./accessor").ReadDb): unknown => {
			const row = db.prepare("SELECT count(*) AS n FROM session_probe").get();
			return typeof row === "object" && row !== null && "n" in row ? row.n : null;
		};
		const commitAndCheckpoint = (): unknown => {
			const outside = Bun.spawnSync([
				process.execPath,
				"-e",
				[
					'const db = new (require("bun:sqlite").Database)(process.argv[1]);',
					'db.exec("INSERT INTO session_probe VALUES (1)");',
					'db.exec("PRAGMA busy_timeout = 0");',
					'console.log(JSON.stringify(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()));',
				].join("\n"),
				path,
			]);
			const row: unknown = JSON.parse(outside.stdout.toString());
			return typeof row === "object" && row !== null && "busy" in row ? row.busy : null;
		};
		const seen = await withScopedReadSession(async () => {
			const first = await accessor.withReadDbAsync(count);
			const pinned = commitAndCheckpoint();
			const waiting = await withoutReadSnapshot(async () => {
				const released = commitAndCheckpoint();
				const read = await accessor.withReadDbAsync(count);
				return { released, read, afterRead: commitAndCheckpoint() };
			});
			const reopened = await accessor.withReadDbAsync(count);
			commitAndCheckpoint();
			const sameSnapshot = await accessor.withReadDbAsync(count);
			return { first, pinned, waiting, reopened, sameSnapshot };
		});
		expect(seen).toEqual({
			first: 1,
			pinned: 1,
			waiting: { released: 0, read: 3, afterRead: 0 },
			reopened: 4,
			sameSnapshot: 4,
		});
		expect(await withoutReadSnapshot(async () => await accessor.withReadDbAsync(count))).toBe(5);
	});
	test("a failed external-wait commit does not unpin subsequent reads in the session", async () => {
		const path = tmpDbPath();
		cleanupDirs.push(join(path, ".."));
		initDbAccessor(path);
		const accessor = getDbAccessor();
		await accessor.withWriteTxAsync((db) => db.exec("CREATE TABLE session_probe (value INTEGER)"));
		const count = (db: import("./accessor").ReadDb) => db.prepare("SELECT count(*) AS n FROM session_probe").get();
		await withScopedReadSession(async () => {
			const restore = await accessor.withReadDbAsync((db) => {
				if (!("exec" in db) || typeof db.exec !== "function") throw new Error("Expected a SQLite connection");
				const exec = db.exec;
				Object.assign(db, {
					exec(sql: string) {
						if (sql === "COMMIT") {
							Reflect.apply(exec, db, ["ROLLBACK"]);
							throw new Error("injected COMMIT failure");
						}
						Reflect.apply(exec, db, [sql]);
					},
				});
				return () => Object.assign(db, { exec });
			});
			try {
				await expect(withoutReadSnapshot(async () => undefined)).rejects.toThrow("injected COMMIT failure");
			} finally {
				restore();
			}
			expect(await accessor.withReadDbAsync(count)).toEqual({ n: 0 });
			const outside = Bun.spawnSync([
				process.execPath,
				"-e",
				'new (require("bun:sqlite").Database)(process.argv[1]).exec("INSERT INTO session_probe VALUES (1)")',
				path,
			]);
			expect(outside.exitCode).toBe(0);
			expect(await accessor.withReadDbAsync(count)).toEqual({ n: 0 });
		});
		expect(await accessor.withReadDbAsync(count)).toEqual({ n: 1 });
	});
	test("does not pool a failed scoped read or replace its original error", async () => {
		const path = tmpDbPath();
		cleanupDirs.push(join(path, ".."));
		initDbAccessor(path);
		const accessor = getDbAccessor();
		const original = new Error("original read failure");
		await expect(
			withScopedReadSession(async () => {
				await accessor.withReadDbAsync((db) => {
					if (!("exec" in db) || typeof db.exec !== "function") throw new Error("Expected a SQLite connection");
					const exec = db.exec;
					Object.assign(db, {
						exec(sql: string) {
							if (sql === "COMMIT" || sql === "ROLLBACK") throw new Error("injected read cleanup failure");
							Reflect.apply(exec, db, [sql]);
						},
					});
				});
				throw original;
			}),
		).rejects.toMatchObject({ message: original.message, original });
		expect(
			await withScopedReadSession(() => accessor.withReadDbAsync((db) => db.prepare("SELECT 1 AS n").get())),
		).toEqual({ n: 1 });
	});
	test("rolled-back writes release statements and leave the writer reusable", () => {
		const path = tmpDbPath();
		cleanupDirs.push(join(path, ".."));
		initDbAccessor(path);
		let statement: import("./accessor").SqliteStatement | undefined;
		expect(() =>
			getSyncDbAccessor().withWriteTx((db) => {
				statement = db.prepare("SELECT 1");
				statement.get();
				throw new Error("rollback fixture");
			}),
		).toThrow("rollback fixture");
		expect(() => statement?.get()).toThrow();
		expect(getSyncDbAccessor().withWriteTx((db) => db.prepare("SELECT 2 AS value").get())).toEqual({ value: 2 });
	});

	test("strict close finalizes an uncached statement retained after its borrowing callback", async () => {
		const path = tmpDbPath();
		cleanupDirs.push(join(path, ".."));
		initDbAccessor(path);
		const borrowed = getSyncDbAccessor().withWriteTx((db) => {
			const query = db.prepare("SELECT 1 AS value");
			query.get();
			return query;
		});
		await closeDbAccessor();
		expect(() => borrowed.get()).toThrow();
	});

	test("a reused keyword write statement still ends with its borrowing callback", () => {
		const path = tmpDbPath();
		cleanupDirs.push(join(path, ".."));
		initDbAccessor(path);
		const insert =
			"INSERT INTO memories (id, content, type, agent_id, visibility, created_at, updated_at, updated_by) VALUES (?, ?, 'fact', 'default', 'global', 'now', 'now', 'test')";
		const borrowed = getSyncDbAccessor().withWriteTx((db) => {
			const statement = db.prepare(insert);
			statement.run("borrowed-one", "alpha borrowed one");
			db.prepare(insert).run("borrowed-two", "alpha borrowed two");
			return statement;
		});
		expect(() => borrowed.run("after-borrow", "alpha after borrow")).toThrow();
		getSyncDbAccessor().withWriteTx((db) => db.prepare(insert).run("next-borrow", "alpha next borrow"));
		expect(getSyncDbAccessor().withWriteTx((db) => db.prepare("SELECT id FROM memories ORDER BY id").all())).toEqual([
			{ id: "borrowed-one" },
			{ id: "borrowed-two" },
			{ id: "next-borrow" },
		]);
	});

	const keywordInsert =
		"INSERT INTO memories (id, content, type, agent_id, visibility, created_at, updated_at, updated_by) VALUES (?, ?, 'fact', 'default', 'global', 'now', 'now', 'test')";
	const _admissionMember = "INSERT INTO fts_shard_members(base,generation,rowid,partition_id) VALUES(?,?,?,?)";

	test("cached classification lookups always match an uncached read across writers and transactions", async () => {
		const path = tmpDbPath();
		cleanupDirs.push(join(path, ".."));
		let owner: CoreConnection | undefined;
		try {
			initDbAccessor(path);
			owner = joinedFixture(path);
			owner.exec("PRAGMA busy_timeout = 5000");
			const ownerDb = withFtsAdmissionWrites(owner as never);
			let seed = 0x5eed;
			const next = (n: number) => {
				seed = (seed * 1103515245 + 12345) & 0x7fffffff;
				return seed % n;
			};
			const pick = <T>(values: readonly T[]): T => values[next(values.length)] as T;
			const classes = ["cls_a", "cls_b", "cls_c"] as const;
			const agents = ["agent-a", "agent-b"] as const;
			getSyncDbAccessor().withWriteTx((db) => {
				for (const id of classes)
					db.prepare("INSERT INTO classifications(id,name,created_at) VALUES (?,?,'now')").run(id, id);
				for (const key of ["cls_a", "cls_b", "cls_a,cls_c"])
					db.prepare("INSERT INTO compartments(key,created_at) VALUES (?,'now')").run(key);
				for (const agent of agents)
					db.prepare(
						"INSERT INTO memories (id, content, type, agent_id, visibility, created_at, updated_at, updated_by, source_id) VALUES (?, 'parent', 'fact', ?, 'global', 'now', 'now', 'test', 'vault:notes:one')",
					).run(`m-${agent}`, agent);
			});
			const scopes = agents.flatMap((agentId) => [
				{ agentId, sessionKey: "s1" },
				{ agentId, sourceId: "vault:notes:one" },
				{ agentId, memoryId: `m-${agentId}` },
				{ agentId, sessionKey: "s2", parentCompartment: 3 },
			]);
			const principals = [undefined, { userId: "user-1" }, { userId: "user-2" }];
			const classify = (db: object, scope: (typeof scopes)[number], principal?: { userId: string }) => {
				try {
					return withWritePrincipal(principal, () => classificationsForWrite(db, scope).join(","));
				} catch (error) {
					return error instanceof Error ? error.name : String(error);
				}
			};
			let oracleIndex = 0;
			const nextExpected = (): string => {
				const result = classificationOracle.results[oracleIndex++];
				if (result === undefined) throw new Error("Frozen classification oracle exhausted");
				return result;
			};
			const mutations: readonly ((db: { prepare: Database["prepare"]; exec(sql: string): void }) => void)[] = [
				(db) =>
					db
						.prepare(
							"INSERT OR IGNORE INTO classification_assignments(target_kind,target_id,agent_id,classification_id,applied_at) VALUES (?,?,?,?,'now')",
						)
						.run(
							...pick([
								["agent", pick(agents)],
								["session", "s1"],
								["session", "session:s2"],
								["source", "vault:notes"],
								["memory", "m-agent-a"],
							]),
							pick(agents),
							pick(classes),
						),
				(db) => db.prepare("DELETE FROM classification_assignments WHERE classification_id = ?").run(pick(classes)),
				(db) =>
					db
						.prepare("INSERT OR IGNORE INTO compartment_members(compartment_id,classification_id) VALUES (?,?)")
						.run(next(3) + 1, pick(classes)),
				(db) => db.prepare("DELETE FROM compartment_members WHERE compartment_id = ?").run(next(3) + 1),
				(db) =>
					db
						.prepare("UPDATE memories SET compartment_id = ? WHERE id = ?")
						.run(pick([null, 1, 2, 3]), `m-${pick(agents)}`),
				(db) =>
					db
						.prepare(
							"INSERT OR REPLACE INTO org_jobs(id,kind,status,params_json,created_at) VALUES (?,'classify',?,?,'now')",
						)
						.run(
							`job-${next(4)}`,
							pick(["pending", "running", "complete", "cancelled", "failed"]),
							JSON.stringify({
								id: pick(classes),
								target: {
									kind: pick(["agent", "session", "source", "memory"]),
									id: pick(["s1", "vault:notes", "m-agent-b"]),
									agentId: pick(agents),
								},
							}),
						),
				(db) =>
					db
						.prepare("UPDATE org_jobs SET status = ? WHERE id = ?")
						.run(pick(["complete", "cancelled", "running"]), `job-${next(4)}`),
				(db) =>
					db
						.prepare(
							"INSERT OR IGNORE INTO classification_audience(classification_id,principal_kind,principal_id) VALUES (?,?,?)",
						)
						.run(
							pick(classes),
							...pick([
								["user", "user-1"],
								["user", "user-2"],
								["group", "group-1"],
							]),
						),
				(db) =>
					db
						.prepare("DELETE FROM classification_audience WHERE principal_id = ?")
						.run(pick(["user-1", "user-2", "group-1"])),
				(db) =>
					db
						.prepare("INSERT OR IGNORE INTO group_members(group_id,user_id,role) VALUES ('group-1',?,'member')")
						.run(pick(["user-1", "user-2"])),
				(db) => db.prepare("DELETE FROM group_members WHERE user_id = ?").run(pick(["user-1", "user-2"])),
			];
			let schemaChanges = 0;
			for (let step = 0; step < 400; step++) {
				const mutate = pick(mutations);
				const scope = pick(scopes);
				const principal = pick(principals);
				if (step % 97 === 50) owner.exec(`ALTER TABLE memories ADD COLUMN fixture_${schemaChanges++} INTEGER`);
				if (next(2) === 0) {
					const [cached, fresh] = getSyncDbAccessor().withWriteTx((db) => {
						mutate(db as never);
						return [classify(db, scope, principal), nextExpected()];
					});
					expect(cached).toBe(fresh);
				} else {
					owner.exec("BEGIN IMMEDIATE");
					mutate(ownerDb as never);
					expect(classify(ownerDb, scope, principal)).toBe(nextExpected());
					owner.exec("COMMIT");
				}
				const reference = openConnection(path, {
					readonly: true,
					networkFilesystem: false,
					now: new Date().toISOString(),
				});
				try {
					const expected = nextExpected();
					expect(classify(reference, scope, principal)).toBe(expected);
					expect(getSyncDbAccessor().withWriteTx((db) => classify(db, scope, principal))).toBe(expected);
					expect(classify(ownerDb, scope, principal)).toBe(expected);
				} finally {
					reference.close();
				}
			}
			expect(schemaChanges).toBeGreaterThan(2);
			expect(oracleIndex).toBe(classificationOracle.results.length);
		} finally {
			owner?.close();
			await closeDbAccessor();
		}
	}, 60_000);

	test("statements kept across borrows do not keep a large binding", async () => {
		const path = tmpDbPath();
		cleanupDirs.push(join(path, ".."));
		const prepare = spyOn(Database.prototype, "prepare");
		const retained = () =>
			prepare.mock.results.flatMap((result) =>
				result.type === "return" && !result.value.isFinalized ? [result.value.toString().length] : [],
			);
		try {
			initDbAccessor(path);
			const large = `alpha large ${"transcript words ".repeat(20_000)}`;
			getSyncDbAccessor().withWriteTx((db) => db.prepare(keywordInsert).run("large-binding", large));
			getSyncDbAccessor().withWriteTx((db) =>
				db.prepare("UPDATE memories SET access_count = access_count + 1 WHERE id = ?").run("large-binding"),
			);
			expect(Math.max(...retained())).toBeLessThan(64 * 1024);
			getSyncDbAccessor().withWriteTx((db) => db.prepare(keywordInsert).run("small-binding", "alpha small"));
			expect(
				getSyncDbAccessor().withReadDb((db) =>
					db
						.prepare(
							"SELECT (SELECT count(*) FROM memories WHERE id IN ('large-binding','small-binding')) AS rows, (SELECT count(*) FROM fts_shard_members WHERE base='memories_fts') AS members",
						)
						.get(),
				),
			).toEqual({ rows: 2, members: 2 });
		} finally {
			await closeDbAccessor();
			prepare.mockRestore();
		}
	});

	test("statements kept across borrows stay bounded and hold no lock or cursor", async () => {
		const path = tmpDbPath();
		cleanupDirs.push(join(path, ".."));
		const prepare = spyOn(Database.prototype, "prepare");
		const live = () =>
			prepare.mock.results.filter((result) => result.type === "return" && !result.value.isFinalized).length;
		let other: Database | undefined;
		try {
			initDbAccessor(path);
			other = new Database(path);
			other.exec("PRAGMA busy_timeout = 0");
			const checkpoint = other.query("PRAGMA wal_checkpoint(TRUNCATE)");
			let peak = 0;
			for (let i = 0; i < 3000; i++) {
				getSyncDbAccessor().withWriteTx((db) => {
					db.prepare(keywordInsert).run(`bounded-${i}`, `alpha bounded ${i}`);
					db.prepare(`UPDATE memories SET access_count = access_count + ${i % 300} WHERE id = ?`).run(`bounded-${i}`);
				});
				peak = Math.max(peak, live());
				if (i % 250 === 0) {
					other.exec("BEGIN IMMEDIATE");
					other.exec("COMMIT");
					expect(checkpoint.get()).toMatchObject({ busy: 0 });
				}
			}
			expect(peak).toBeLessThanOrEqual(260);
			await closeDbAccessor();
			expect(live()).toBe(0);
		} finally {
			other?.close();
			await closeDbAccessor();
			prepare.mockRestore();
		}
	}, 60_000);

	test("a statement kept across borrows writes correctly after another connection adds a column", async () => {
		const path = tmpDbPath();
		cleanupDirs.push(join(path, ".."));
		const prepare = spyOn(Database.prototype, "prepare");
		let migrator: CoreConnection | undefined;
		try {
			initDbAccessor(path);
			migrator = joinedFixture(path);
			const _before = prepare.mock.calls.length;
			getSyncDbAccessor().withWriteTx((db) => db.prepare(keywordInsert).run("before-column", "alpha schema before"));
			migrator.exec("ALTER TABLE memories ADD COLUMN fixture_added INTEGER");
			getSyncDbAccessor().withWriteTx((db) => db.prepare(keywordInsert).run("after-column", "alpha schema after"));
			expect(
				getSyncDbAccessor().withWriteTx((db) => ({
					added: db.prepare("SELECT id, fixture_added FROM memories ORDER BY id").all(),
					members: db.prepare("SELECT count(*) AS n FROM fts_shard_members WHERE base='memories_fts'").get(),
					matched: db
						.prepare(
							"SELECT m.id FROM memories_fts f JOIN memories m ON m.rowid = f.rowid WHERE memories_fts MATCH 'schema' ORDER BY m.id",
						)
						.all(),
				})),
			).toEqual({
				added: [
					{ id: "after-column", fixture_added: null },
					{ id: "before-column", fixture_added: null },
				],
				members: { n: 2 },
				matched: [{ id: "after-column" }, { id: "before-column" }],
			});
		} finally {
			migrator?.close();
			await closeDbAccessor();
			prepare.mockRestore();
		}
	});

	afterEach(async () => {
		await closeDbAccessor();
		for (const dir of cleanupDirs) {
			if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
		}
		cleanupDirs.length = 0;
	});

	test("initializes without error", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));

		initDbAccessor(dbPath);
		const acc = getDbAccessor();
		expect(acc).toBeTruthy();
		expect(
			readdirSync(join(dbPath, "..")).filter((name) => name.includes(".bak-v") && !name.endsWith(".cursor.json")),
		).toHaveLength(1);
	});

	describe("pending-migration initialization", () => {
		let fixturePath: string | undefined;
		let sourceSizeBeforeInit = 0;
		beforeAll(async () => {
			fixturePath = tmpDbPath();
			const dbPath = fixturePath;
			cleanupDirs.push(join(dbPath, ".."));

			initDbAccessor(dbPath);
			await closeDbAccessor();
			for (const name of readdirSync(join(dbPath, ".."))) {
				if (name.startsWith("test.db.bak-v") && !name.endsWith(".cursor.json")) rmSync(join(dbPath, "..", name));
			}
			const fixture = new FixtureDatabase(dbPath);
			fixture.exec("CREATE TABLE migration_large_fixture (payload BLOB NOT NULL)");
			fixture
				.prepare("INSERT INTO migration_large_fixture (payload) VALUES (zeroblob(?))")
				.run(3 * MIGRATION_BACKUP_CHUNK_BYTES + 1);
			fixture.exec("DELETE FROM schema_migrations WHERE version = 128");
			fixture.close(true);
			sourceSizeBeforeInit = statSync(dbPath).size;
		});
		test("initializes a multi-chunk pending-migration database without inline global verification", async () => {
			if (!fixturePath) throw new Error("Pending-migration fixture was not initialized");
			const dbPath = fixturePath;
			const owner = createDbOwnerClient({ dbPath });
			const started = performance.now();
			try {
				await owner.start();
				await owner.initialize(join(dbPath, ".."));
			} finally {
				await owner.close();
			}
			expect(performance.now() - started).toBeLessThan(45_000);

			const backupsAfterInit = readdirSync(join(dbPath, ".."))
				.filter((name) => name.startsWith("test.db.bak-v") && !name.endsWith(".cursor.json"))
				.sort();
			expect(backupsAfterInit).toHaveLength(1);
			const backupPath = join(dbPath, "..", backupsAfterInit[0]);
			const backupStat = statSync(backupPath);
			expect(backupStat.size).toBe(sourceSizeBeforeInit);
			const cursor = JSON.parse(readFileSync(`${backupPath}.cursor.json`, "utf8")) as { offset: number };
			expect(cursor.offset).toBe(sourceSizeBeforeInit);

			closeDbAccessor();
			const backupBeforeRestart = statSync(backupPath);
			await initDbAccessorAsync(dbPath, { deadlineAt: Date.now() + 60_000 });
			expect(statSync(backupPath)).toMatchObject({
				size: backupBeforeRestart.size,
				mtimeMs: backupBeforeRestart.mtimeMs,
			});
		});
	});

	test("keeps large deferred FTS backfills off the initialization path", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);
		await closeDbAccessor();

		const db = new FixtureDatabase(dbPath);
		const insert = db.prepare(
			`INSERT INTO memories (
				id, content, type, agent_id, visibility, created_at, updated_at, updated_by
			) VALUES (?, ?, 'fact', 'default', 'global', datetime('now'), datetime('now'), 'test')`,
		);
		db.transaction(() => {
			for (let index = 0; index < 10_000; index += 1) {
				insert.run(`large-fts-memory-${index}`, `large deferred FTS corpus memory ${index}`);
			}
		})();
		db.exec("DROP TRIGGER memories_ai");
		db.exec("DROP TRIGGER memories_ad");
		db.exec("DROP TRIGGER memories_au");
		db.exec("DROP TABLE memories_fts");
		db.close(true);

		const started = performance.now();
		initDbAccessor(dbPath);
		const elapsedMs = performance.now() - started;
		const indexed = getDbAccessor().withReadDb(
			(readDb) =>
				(readDb.prepare("SELECT COUNT(*) AS count FROM memories_fts_docsize").get() as { count: number }).count,
		);

		expect(indexed).toBe(0);
		expect(elapsedMs).toBeLessThan(2_000);
	});

	test("does not cache FTS completeness when a previously complete index is emptied", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', 'global', datetime('now'), datetime('now'), 'test')`,
			).run("empty-index-memory", "memory for the empty-index restart regression");
			db.exec(
				"UPDATE memories_fts_state SET memory_count = (SELECT COUNT(*) FROM memories), indexed_count = (SELECT COUNT(*) FROM memories_fts_docsize)",
			);
		});
		closeDbAccessor();

		const db = new FixtureDatabase(dbPath);
		db.exec("DELETE FROM memories_fts");
		db.close(true);

		initDbAccessor(dbPath);
		expect(isFtsIndexIncomplete()).toBe(true);
	});
	test("writers opened before an ADD COLUMN upgrade still compile their write triggers", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const migrator = openConnection(dbPath, { networkFilesystem: false, now: new Date().toISOString() });
		migrator.exec(
			"DROP TRIGGER hook_head_finalized_insert;DROP TRIGGER hook_head_finalized_update;ALTER TABLE hook_transcript_heads DROP COLUMN ever_finalized;DELETE FROM schema_migrations WHERE version=191",
		);
		const ownerConnection = joinedFixture(dbPath);
		const insertMemory = (id: string) =>
			`INSERT INTO memories (id, content, type, agent_id, visibility, created_at, updated_at, updated_by) VALUES ('${id}', '${id}', 'fact', 'default', 'global', datetime('now'), datetime('now'), 'test')`;
		try {
			const owner = withFtsAdmissionWrites(ownerConnection);
			migrator.migrate({ targetVersion: 191, now: new Date().toISOString() });
			initDbAccessorLite(
				dbPath,
				"",
				() => ({ state: "ready", databaseReady: true, coreEpoch: migrator.epoch }),
				() => {
					throw new Error("Fixture writer unexpectedly retired");
				},
			);
			expect(migrator.prepare("SELECT 1 AS present FROM schema_migrations WHERE version = 191").get()).toEqual({
				present: 1,
			});
			owner.prepare("DELETE FROM session_transcripts WHERE session_key = 'missing'").run();
			owner.prepare(insertMemory("owner-after-upgrade")).run();
			const futureMigration = {
				version: 10_000,
				up: (db: CoreConnection) => db.exec("ALTER TABLE memory_history ADD COLUMN future_fixture INTEGER"),
			};
			futureMigration.up(migrator);
			await getDbAccessor().withWriteTxAsync((db) => {
				db.prepare(insertMemory("accessor-after-future")).run();
				db.prepare("DELETE FROM session_transcripts WHERE session_key = 'missing'").run();
			});
			owner.prepare(insertMemory("owner-after-future")).run();
			expect(
				await getDbAccessor().withReadDbAsync((db) =>
					db.prepare("SELECT id FROM memories WHERE id LIKE '%-after-%' ORDER BY id").all(),
				),
			).toEqual([{ id: "accessor-after-future" }, { id: "owner-after-future" }, { id: "owner-after-upgrade" }]);
		} finally {
			await closeDbAccessor();
			migrator.close(true);
			ownerConnection.close(true);
		}
	});
	test("defers migration when a retained rollback backup is unverified", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));

		initDbAccessor(dbPath);
		closeDbAccessor();

		const db = new FixtureDatabase(dbPath);
		try {
			db.exec("DELETE FROM schema_migrations WHERE version = 128");
			db.exec("DROP INDEX IF EXISTS idx_memory_jobs_diagnostics_status_created_at");
			db.exec("DROP INDEX IF EXISTS idx_memory_jobs_diagnostics_error_updated_at");
			db.exec("ALTER TABLE memory_jobs RENAME TO memory_jobs_original");
			db.exec("CREATE TABLE memory_jobs (id TEXT PRIMARY KEY)");
			db.exec("DROP TABLE memory_jobs_original");
		} finally {
			db.close(true);
		}

		expect(() => initDbAccessor(dbPath)).not.toThrow();

		const backupNames = readdirSync(join(dbPath, "..")).filter(
			(name) => name.includes(".bak-v") && !name.endsWith(".cursor.json"),
		);
		expect(backupNames).toHaveLength(1);
		expect(existsSync(join(dbPath, "..", backupNames[0]))).toBe(true);
	});

	test("defers migration when a matching rollback cursor is still at byte zero", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));

		initDbAccessor(dbPath);
		closeDbAccessor();
		const initialBackup = readdirSync(join(dbPath, "..")).find(
			(name) => name.includes(".bak-v") && !name.endsWith(".cursor.json"),
		);
		if (!initialBackup) throw new Error("initial migration backup was not created");

		const db = new FixtureDatabase(dbPath);
		try {
			db.exec("DELETE FROM schema_migrations WHERE version = 128");
			db.exec("DROP INDEX IF EXISTS idx_memory_jobs_diagnostics_status_created_at");
			db.exec("DROP INDEX IF EXISTS idx_memory_jobs_diagnostics_error_updated_at");
			db.exec("ALTER TABLE memory_jobs RENAME TO memory_jobs_original");
			db.exec("CREATE TABLE memory_jobs (id TEXT PRIMARY KEY)");
			db.exec("DROP TABLE memory_jobs_original");
		} finally {
			db.close(true);
		}

		const backupPath = join(dbPath, "..", initialBackup);
		const source = statSync(dbPath);
		writeFileSync(backupPath, Buffer.alloc(0));
		writeFileSync(
			`${backupPath}.cursor.json`,
			JSON.stringify({
				sourcePath: dbPath,
				sourceSize: source.size,
				sourceMtimeMs: source.mtimeMs,
				destination: backupPath,
				offset: 0,
			}),
		);

		const result = await initDbAccessorAsync(dbPath);
		expect(result.deferredMigrationVerification).toBe(true);
	});

	test("withWriteTx provides working write access", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);
		const acc = getDbAccessor();

		acc.withWriteTx((db) => {
			db.exec("CREATE TABLE test_table (id INTEGER PRIMARY KEY, val TEXT)");
			db.prepare("INSERT INTO test_table (id, val) VALUES (?, ?)").run(1, "hello");
		});

		const result = acc.withReadDb((db) => {
			return db.prepare("SELECT val FROM test_table WHERE id = ?").get(1) as Record<string, unknown> | undefined;
		});
		expect(result).toBeTruthy();
		expect(result?.val).toBe("hello");
	});

	test("withWriteDbAsync admits autocommit writes without a nested transaction", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);
		const acc = getDbAccessor();

		await acc.withWriteTxAsync((db) => {
			db.exec("CREATE TABLE autocommit_test (id TEXT PRIMARY KEY)");
		});

		await acc.withWriteDbAsync(
			(db) => {
				db.exec("BEGIN");
				db.prepare("INSERT INTO autocommit_test (id) VALUES (?)").run("autocommit");
				db.exec("COMMIT");
			},
			{ operation: "test.vec-backfill-autocommit" },
		);

		const result = await acc.withReadDbAsync(
			(db) =>
				db.prepare("SELECT COUNT(*) AS count FROM autocommit_test WHERE id = ?").get("autocommit") as { count: number },
		);
		expect(result.count).toBe(1);
	});

	test("attributes a wedged parent sync call with its file and line", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);

		const realNow = Date.now;
		let now = 1_000;
		Date.now = () => now;
		try {
			resetDbObservability();
			establishEventLoopHeartbeatBaseline(1_000, 2_000);
			getDbAccessor().withWriteTx((db) => {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
				now = 5_000;
				db.prepare("SELECT 1").get();
			});

			recordEventLoopHeartbeat(5_000, 2_000);
			const liveness = getEventLoopLiveness(5_000);
			expect(liveness.status).toBe("wedged");
			expect(liveness.syncDbCallSites.some((site) => site.includes("db/owner/accessor.test.ts:"))).toBe(true);
		} finally {
			Date.now = realNow;
		}
	});

	test("attributes an in-flight async-named read callback at latch time", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);

		const realNow = Date.now;
		let now = 1_000;
		const state: { latched: ReturnType<typeof getEventLoopLiveness> | null } = { latched: null };
		Date.now = () => now;
		try {
			resetDbObservability();
			establishEventLoopHeartbeatBaseline(1_000, 2_000);
			await getDbAccessor().withReadDbAsync(
				(db) => {
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
					now = 5_000;
					recordEventLoopHeartbeat(5_000, 2_000);
					state.latched = getEventLoopLiveness(5_000);
					db.prepare("SELECT 1").get();
				},
				{ siteToken: "db/owner/accessor.test.ts:908" },
			);
		} finally {
			Date.now = realNow;
		}

		if (state.latched === null) throw new Error("in-flight latch did not produce liveness data");
		expect(state.latched.status).toBe("wedged");
		expect(state.latched.syncDbCallSites).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/^withReadDbAsync@platform\/daemon\/src\/db\/owner\/accessor\.test\.ts:\d+$/),
			]),
		);
	});

	test("attributes an in-flight parent sync call at latch time", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);

		const realNow = Date.now;
		let now = 1_000;
		const state: { latched: ReturnType<typeof getEventLoopLiveness> | null } = { latched: null };
		Date.now = () => now;
		try {
			resetDbObservability();
			establishEventLoopHeartbeatBaseline(1_000, 2_000);
			getSyncDbAccessor().withWriteTx((db) => {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
				now = 5_000;
				recordEventLoopHeartbeat(5_000, 2_000);
				state.latched = getEventLoopLiveness(5_000);
				db.prepare("SELECT 1").get();
			}, "db/owner/accessor.test.ts:943");
		} finally {
			Date.now = realNow;
		}

		if (state.latched === null) throw new Error("in-flight latch did not produce liveness data");
		expect(state.latched.status).toBe("wedged");
		expect(state.latched.syncDbCallSites).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/^withWriteTx@platform\/daemon\/src\/db\/owner\/accessor\.test\.ts:\d+$/),
			]),
		);
	});

	test("attributes an in-flight queued async write callback at latch time", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);

		const realNow = Date.now;
		let now = 1_000;
		const state: { latched: ReturnType<typeof getEventLoopLiveness> | null } = { latched: null };
		Date.now = () => now;
		try {
			resetDbObservability();
			establishEventLoopHeartbeatBaseline(1_000, 2_000);
			await getDbAccessor().withWriteTxAsync(
				(db) => {
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
					now = 5_000;
					recordEventLoopHeartbeat(5_000, 2_000);
					state.latched = getEventLoopLiveness(5_000);
					db.prepare("SELECT 1").get();
				},
				{ siteToken: "db/owner/accessor.test.ts:975" },
			);
		} finally {
			Date.now = realNow;
		}

		if (state.latched === null) throw new Error("in-flight latch did not produce liveness data");
		expect(state.latched.status).toBe("wedged");
		expect(state.latched.syncDbCallSites).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/^withWriteTxAsync@platform\/daemon\/src\/db\/owner\/accessor\.test\.ts:\d+$/),
			]),
		);
	});

	test("attributes the actual caller through runWriteTxAsync", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);

		const realNow = Date.now;
		let now = 1_000;
		const state: { latched: ReturnType<typeof getEventLoopLiveness> | null } = { latched: null };
		Date.now = () => now;
		try {
			resetDbObservability();
			establishEventLoopHeartbeatBaseline(1_000, 2_000);
			await runWriteTxAsync(getDbAccessor(), (db) => {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
				now = 5_000;
				recordEventLoopHeartbeat(5_000, 2_000);
				state.latched = getEventLoopLiveness(5_000);
				db.prepare("SELECT 1").get();
			});
		} finally {
			Date.now = realNow;
		}

		if (state.latched === null) throw new Error("in-flight latch did not produce liveness data");
		expect(state.latched.status).toBe("wedged");
		expect(state.latched.syncDbCallSites).toContainEqual(
			expect.stringMatching(/^withWriteTxAsync@platform\/daemon\/src\/db\/owner\/accessor\.test\.ts:\d+$/),
		);
	});

	test("write statements expose the number of affected rows", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);

		const changes = getDbAccessor().withWriteTx((db) => {
			db.exec("CREATE TABLE write_result_test (id INTEGER PRIMARY KEY, val TEXT)");
			return db.prepare("INSERT INTO write_result_test (id, val) VALUES (?, ?)").run(1, "written").changes;
		});

		expect(changes).toBe(1);
	});

	test("withReadDb provides working read access", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);
		const acc = getDbAccessor();

		acc.withWriteTx((db) => {
			db.exec("CREATE TABLE read_test (id INTEGER PRIMARY KEY, name TEXT)");
			db.prepare("INSERT INTO read_test (id, name) VALUES (?, ?)").run(1, "alice");
			db.prepare("INSERT INTO read_test (id, name) VALUES (?, ?)").run(2, "bob");
		});

		const rows = acc.withReadDb((db) => {
			return db.prepare("SELECT name FROM read_test ORDER BY id").all() as Array<Record<string, unknown>>;
		});
		expect(rows).toHaveLength(2);
		expect(rows[0].name).toBe("alice");
		expect(rows[1].name).toBe("bob");
	});

	test("write transaction rolls back on error", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);
		const acc = getDbAccessor();

		acc.withWriteTx((db) => {
			db.exec("CREATE TABLE rollback_test (id INTEGER PRIMARY KEY, val TEXT)");
			db.prepare("INSERT INTO rollback_test (id, val) VALUES (?, ?)").run(1, "original");
		});

		try {
			acc.withWriteTx((db) => {
				db.prepare("INSERT INTO rollback_test (id, val) VALUES (?, ?)").run(2, "should-rollback");
				throw new Error("intentional failure");
			});
		} catch {}

		const rows = acc.withReadDb((db) => {
			return db.prepare("SELECT id FROM rollback_test ORDER BY id").all() as Array<Record<string, unknown>>;
		});
		expect(rows).toHaveLength(1);
		expect(rows[0].id).toBe(1);
	});

	test("async writes are admitted in order and yield between transactions", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);
		const acc = getDbAccessor();
		const enqueue = acc.withWriteTxAsync;
		if (!enqueue) throw new Error("async write API is unavailable");

		acc.withWriteTx((db) => {
			db.exec("CREATE TABLE async_write_test (id INTEGER PRIMARY KEY)");
		});

		const writes = Array.from({ length: 4 }, (_, id) =>
			enqueue((db) => {
				db.prepare("INSERT INTO async_write_test (id) VALUES (?)").run(id);
				return id;
			}),
		);
		expect(acc.getWritePressure?.().queued).toBe(4);
		expect(await Promise.all(writes)).toEqual([0, 1, 2, 3]);
		expect(acc.getWritePressure?.().queued).toBe(0);
		expect(acc.getWritePressure?.().lastDurationMs).toBeNumber();

		const count = acc.withReadDb(
			(db) => (db.prepare("SELECT COUNT(*) AS n FROM async_write_test").get() as { n: number }).n,
		);
		expect(count).toBe(4);
	});

	test("checkpoint reports a pinned export reader without stalling the writer queue", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);
		const acc = getDbAccessor();
		const reader = open(dbPath, { readonly: true, networkFilesystem: false, now: new Date().toISOString() });
		const scope = {
			kind: "workspaceBackup",
			principal: { kind: "workspaceMaintenance", operatorId: "checkpoint-test", local: true },
		} as const;
		const warn = spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			const resource = maintenanceCall(reader, "offline.exportOpen", {
				scope,
				now: new Date().toISOString(),
				budget: { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 },
			});
			await acc.withWriteTxAsync((db) =>
				db.exec(
					"CREATE TABLE checkpoint_export_test(id INTEGER PRIMARY KEY); INSERT INTO checkpoint_export_test VALUES(1)",
				),
			);
			await acc.checkpointWalAsync?.();
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining("WAL checkpoint deferred"),
				expect.objectContaining({ busy: 0 }),
			);
			await acc.withWriteTxAsync((db) => db.exec("INSERT INTO checkpoint_export_test VALUES(2)"));
			maintenanceCall(reader, "offline.exportClose", { scope, snapshotId: resource.snapshotId });
			warn.mockClear();
			await acc.checkpointWalAsync?.();
			expect(warn).not.toHaveBeenCalled();
			expect(
				await acc.withReadDbAsync((db) => db.prepare("SELECT count(*) n FROM checkpoint_export_test").get()),
			).toMatchObject({ n: 2 });
		} finally {
			warn.mockRestore();
			reader.close();
		}
	});

	test("async maintenance writes use the bounded writer queue", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);
		const acc = getDbAccessor();
		const checkpoint = acc.checkpointWalAsync;
		const vacuum = acc.incrementalVacuumAsync;
		if (!checkpoint || !vacuum) throw new Error("async maintenance API is unavailable");

		await checkpoint();
		expect(await vacuum()).toBeNumber();
		expect(acc.getWritePressure?.().lastDurationMs).toBeNumber();
	});

	test("async write admission rejects work beyond the bounded queue", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);
		const acc = getDbAccessor();
		const enqueue = acc.withWriteTxAsync;
		if (!enqueue) throw new Error("async write API is unavailable");

		const pending = Array.from({ length: MAX_WRITE_QUEUE }, () => enqueue(() => undefined));
		const rejected = enqueue(() => undefined);
		await expect(rejected).rejects.toBeInstanceOf(DbWriteQueueFullError);
		await Promise.all(pending);
	});

	test("releases the read lease before an async callback continuation", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);
		const acc = getDbAccessor();
		let callbackStarted = () => undefined;
		const started = new Promise<void>((resolve) => {
			callbackStarted = resolve;
		});
		let continueCallback = () => undefined;
		const continuation = new Promise<void>((resolve) => {
			continueCallback = resolve;
		});

		const pending = acc.withReadDbAsync(
			async (db) => {
				db.prepare("SELECT 1").get();
				callbackStarted();
				await continuation;
				return true;
			},
			{ operation: "test.async-release" },
		);

		await started;
		expect(acc.getReadPressure?.().activeLeases).toBe(0);
		continueCallback();
		await expect(pending).resolves.toBe(true);
	});

	test("read admission rejects pre-cancelled requests without acquiring a lease", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);
		const acc = getDbAccessor();
		const controller = new AbortController();
		controller.abort();

		await expect(
			acc.withReadDbAsync(() => undefined, {
				signal: controller.signal,
				operation: "test.cancel",
			}),
		).rejects.toBeInstanceOf(DbReadAdmissionCancelledError);
		expect(acc.getReadPressure?.().cancelled).toBe(1);
	});

	test("synchronous legacy reads expose structured admission rejection at the cap", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);
		const acc = getDbAccessor();
		const sync = acc as unknown as {
			withReadDb<T>(fn: (db: import("./accessor").ReadDb) => T): T;
		};
		const acquireNestedReads = (remaining: number): void => {
			if (remaining === 0) return;
			sync.withReadDb(() => acquireNestedReads(remaining - 1));
		};

		expect(() => sync.withReadDb(() => acquireNestedReads(MAX_READ_CONNECTIONS))).toThrow(DbReadAdmissionRejectedError);
		expect(acc.getReadPressure?.()).toMatchObject({ rejected: 1, syncRejected: 1, activeLeases: 0 });
	});

	test("close rejects queued async writes", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);
		const acc = getDbAccessor();
		const enqueue = acc.withWriteTxAsync;
		if (!enqueue) throw new Error("async write API is unavailable");

		const pending = enqueue(() => undefined);
		closeDbAccessor();
		await expect(pending).rejects.toThrow("DbAccessor is closed");
	});

	test("close works without error", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		initDbAccessor(dbPath);
		closeDbAccessor();
	});

	test("preserves cursorless legacy migration backups during pruning", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const dbDir = join(dbPath, "..");
		writeFileSync(dbPath, "database");

		const files = new Map<string, number>([
			["test.db.bak-v58-1000", 1000],
			["test.db.bak-v59-2000", 2000],
			["test.db.bak-v60-3000", 3000],
			["test.db.bak-v61-4000", 4000],
			["test.db.bak-v62-5000", 5000],
		]);
		const operations: string[] = [];

		backupBeforeMigration({ exec: () => {} }, dbPath, 62, {
			copyFileSync: (source, dest) => {
				operations.push(`copy:${source}->${dest}`);
				files.set(String(dest).slice(dbDir.length + 1), 6000);
			},
			readdirSync: () => Array.from(files.keys()),
			statSync: (path) => ({ mtimeMs: files.get(String(path).slice(dbDir.length + 1)) ?? 0 }),
			unlinkSync: (path) => {
				const name = String(path).slice(dbDir.length + 1);
				operations.push(`unlink:${name}`);
				files.delete(name);
			},
			now: () => 6000,
			log: () => {},
		});
		expect(operations).toEqual([operations[0]]);
		expect(Array.from(files.keys()).sort()).toEqual([
			"test.db.bak-v58-1000",
			"test.db.bak-v59-2000",
			"test.db.bak-v60-3000",
			"test.db.bak-v61-4000",
			"test.db.bak-v62-5000",
			"test.db.bak-v62-6000",
		]);
		expect(files.size).toBe(6);
	});

	test("excludes non-regular migration backups from integrity pruning", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		writeFileSync(dbPath, "database");
		const regularBackupPath = `${dbPath}.bak-v90-1000`;
		const directoryBackupPath = `${dbPath}.bak-v91-2000`;
		const operatorBackupPath = `${dbPath}.bak-vmanual`;
		writeFileSync(regularBackupPath, "backup");
		mkdirSync(directoryBackupPath);
		writeFileSync(operatorBackupPath, "operator backup");

		pruneMigrationBackupsAfterIntegrity(dbPath);

		expect(existsSync(regularBackupPath)).toBe(true);
		expect(existsSync(directoryBackupPath)).toBe(true);
		expect(existsSync(operatorBackupPath)).toBe(true);
	});

	test("protects a cursorless legacy backup until its verification pass", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		writeFileSync(dbPath, "database");
		const legacyBackupPath = `${dbPath}.bak-v89-1000`;
		writeFileSync(legacyBackupPath, "legacy rollback");

		pruneMigrationBackupsAfterIntegrity(dbPath);
		expect(existsSync(legacyBackupPath)).toBe(true);

		pruneMigrationBackupsAfterIntegrity(dbPath, undefined, legacyBackupPath);
		expect(existsSync(legacyBackupPath)).toBe(false);
	});

	test("shares the exact generated backup-name predicate", () => {
		expect(isGeneratedMigrationBackupName("memories.db", "memories.db.bak-v151-1234")).toBe(true);
		expect(isGeneratedMigrationBackupName("memories.db", "memories.db.bak-vmanual")).toBe(false);
		expect(isGeneratedMigrationBackupName("memories.db", "memories.db.bak-v151-1234.cursor.json")).toBe(false);
	});

	test("blocks a migration backup before deleting retained backups when headroom is insufficient", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const dbDir = join(dbPath, "..");
		writeFileSync(dbPath, "database");

		const files = new Map<string, { readonly mtimeMs: number; readonly size: number }>([
			["test.db.bak-v62-5000", { mtimeMs: 5000, size: 8 }],
		]);
		const operations: string[] = [];

		expect(() =>
			backupBeforeMigration({ exec: () => {} }, dbPath, 63, {
				copyFileSync: () => {
					operations.push("copy");
				},
				readdirSync: () => Array.from(files.keys()),
				statSync: (path) => {
					const name = String(path).slice(dbDir.length + 1);
					return files.get(name) ?? { mtimeMs: 0, size: 8 };
				},
				statfsSync: () => ({ bavail: 4, bsize: 1 }),
				unlinkSync: (path) => {
					operations.push(`unlink:${String(path).slice(dbDir.length + 1)}`);
					const name = String(path).slice(dbDir.length + 1);
					files.delete(name);
				},
				now: () => 6000,
				log: () => {},
				readVerificationCheckpoint: () => "complete",
			}),
		).toThrow(DbSpacePreflightError);
		expect(operations).toEqual([]);
		expect(Array.from(files.keys())).toEqual(["test.db.bak-v62-5000"]);
	});

	test("reclaims stale-generation backups before admission", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const dbDir = join(dbPath, "..");
		writeFileSync(dbPath, "database");

		const staleName = "test.db.bak-v61-4000";
		const stalePath = join(dbDir, staleName);
		writeFileSync(
			`${stalePath}.cursor.json`,
			JSON.stringify({
				sourcePath: dbPath,
				sourceSize: 7,
				sourceMtimeMs: 100,
				destination: stalePath,
				offset: 7,
			}),
		);
		const files = new Map<string, { readonly mtimeMs: number; readonly size: number }>([
			[staleName, { mtimeMs: 4000, size: 8 }],
		]);
		const operations: string[] = [];
		const requiredBytes = 8 + MIGRATION_BACKUP_CHUNK_BYTES * 2;

		backupBeforeMigration({ exec: () => {} }, dbPath, 62, {
			copyFileSync: (_source, destination) => {
				const name = String(destination).slice(dbDir.length + 1);
				operations.push(`copy:${name}`);
				files.set(name, { mtimeMs: 6000, size: 8 });
			},
			readdirSync: () => Array.from(files.keys()),
			statSync: (path) => {
				const name = String(path).slice(dbDir.length + 1);
				return name === "test.db" ? { mtimeMs: 200, size: 8 } : (files.get(name) ?? { mtimeMs: 0, size: 8 });
			},
			statfsSync: () => ({ bavail: files.has(staleName) ? requiredBytes - 1 : requiredBytes, bsize: 1 }),
			unlinkSync: (path) => {
				const name = String(path).slice(dbDir.length + 1);
				operations.push(`unlink:${name}`);
				files.delete(name);
			},
			now: () => 6000,
			log: () => {},
			readVerificationCheckpoint: () => "complete",
		});

		expect(operations.slice(0, 3)).toEqual([
			`unlink:${staleName}`,
			`unlink:${staleName}.verdict.json`,
			`unlink:${staleName}.cursor.json`,
		]);
		expect(operations[3]).toContain("copy:test.db.bak-v62-6000");
	});

	test("preserves and refuses a stale rollback point with a failed checkpoint", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const dbDir = join(dbPath, "..");
		writeFileSync(dbPath, "database");
		const staleName = "test.db.bak-v61-4000";
		const stalePath = join(dbDir, staleName);
		writeFileSync(stalePath, "rollback");
		writeFileSync(
			`${stalePath}.cursor.json`,
			JSON.stringify({ sourcePath: dbPath, sourceSize: 7, sourceMtimeMs: 100, destination: stalePath, offset: 7 }),
		);
		const operations: string[] = [];

		expect(() =>
			backupBeforeMigration({ exec: () => {} }, dbPath, 62, {
				copyFileSync: () => operations.push("copy"),
				readdirSync: () => [staleName],
				statSync: (path) => (String(path).endsWith("test.db") ? { mtimeMs: 200, size: 8 } : { mtimeMs: 4000, size: 8 }),
				statfsSync: () => ({ bavail: MIGRATION_BACKUP_CHUNK_BYTES * 4, bsize: 1 }),
				unlinkSync: (path) => operations.push(`unlink:${path}`),
				now: () => 6000,
				log: () => {},
				readVerificationCheckpoint: () => "failed:integrity-unverified",
			}),
		).toThrow(MigrationBackupAdmissionError);
		expect(operations).toEqual([]);
		expect(existsSync(stalePath)).toBe(true);
		expect(existsSync(`${stalePath}.cursor.json`)).toBe(true);
	});

	test.each(["cursorless", "zero offset", "source mismatch"])(
		"refuses a parked backup without changing the database (%s)",
		async (shape) => {
			const dbPath = tmpDbPath();
			const dir = dirname(dbPath);
			cleanupDirs.push(dir);
			const now = new Date().toISOString();
			migrate(dbPath, { targetVersion: 128, networkFilesystem: false, now });
			const backupPath = `${dbPath}.bak-v128-4000`;
			copyFileSync(dbPath, backupPath);
			const seed = open(dbPath, { networkFilesystem: false, deferMigrations: true, now });
			try {
				seed
					.connection()
					.exec("CREATE TABLE refusal_sentinel (value TEXT); INSERT INTO refusal_sentinel VALUES ('keep')");
			} finally {
				seed.close();
			}
			writeFileSync(`${backupPath}.verdict.json`, JSON.stringify({ status: "degraded:integrity-unverified" }));
			if (shape !== "cursorless") {
				const source = statSync(dbPath);
				writeFileSync(
					`${backupPath}.cursor.json`,
					JSON.stringify({
						sourcePath: dbPath,
						sourceSize: source.size,
						sourceMtimeMs: source.mtimeMs - 1,
						destination: backupPath,
						offset: shape === "zero offset" ? 0 : source.size,
					}),
				);
			}
			const owner = createDbOwnerClient({ dbPath });
			const refusal: unknown = await owner
				.initialize(dir)
				.then(
					() => undefined,
					(error: unknown) => error,
				)
				.finally(() => owner.close());
			const db = openConnection(dbPath, { readonly: true, networkFilesystem: false, now });
			try {
				expect(db.prepare("SELECT value FROM refusal_sentinel").all()).toEqual([{ value: "keep" }]);
				expect(db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({ version: 128 });
			} finally {
				db.close();
			}
			expect(existsSync(backupPath)).toBe(true);
			if (!(refusal instanceof Error)) throw new Error("Expected startup refusal");
			expect(refusal.message).toContain("test.db.bak-v128-4000 from an earlier upgrade was never verified");
			expect(refusal.message).toContain("The database was not changed");
			expect(refusal.message).toContain(
				"startup cannot continue because pending migrations require a verified rollback point",
			);
			expect(refusal.message).toContain(
				"Leave the daemon stopped, run `signet repair migration-verify`, then start it again.",
			);
			expect(refusal.message).not.toMatch(/\b(?:restore|copy)\b/i);
		},
	);

	test("reclaims stale migration probes before the free-space admission check", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const dbDir = join(dbPath, "..");
		writeFileSync(dbPath, "database");
		const staleName = "test.db.bak-v62-5000.probe-1";
		const currentName = `test.db.bak-v62-5000.probe-${process.pid}`;
		const files = new Set([staleName, currentName]);
		const operations: string[] = [];

		backupBeforeMigration({ exec: () => {} }, dbPath, 63, {
			copyFileSync: (_source, destination) => {
				operations.push(`copy:${String(destination).slice(dbDir.length + 1)}`);
			},
			readdirSync: () => [...files],
			statSync: (path) => ({
				mtimeMs: 1,
				size: String(path).endsWith("test.db") ? 8 : 0,
			}),
			statfsSync: () => ({ bavail: 200_000_000, bsize: 1 }),
			unlinkSync: (path) => {
				const name = String(path).slice(dbDir.length + 1);
				operations.push(`unlink:${name}`);
				files.delete(name);
			},
			now: () => 6000,
			log: () => {},
		});

		expect(operations).toContain(`unlink:${staleName}`);
		expect(operations).not.toContain(`unlink:${currentName}`);
	});
	test("proceeds when statfs reports zero-sized blocks", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const dbDir = join(dbPath, "..");
		writeFileSync(dbPath, "database");

		const files = new Map<string, number>();
		const operations: string[] = [];

		const backupPath = backupBeforeMigration({ exec: () => {} }, dbPath, 64, {
			copyFileSync: (_source, destination) => {
				operations.push("copy");
				files.set(String(destination).slice(dbDir.length + 1), 1);
			},
			readdirSync: () => Array.from(files.keys()),
			statSync: (path) => ({ mtimeMs: files.get(String(path).slice(dbDir.length + 1)) ?? 0, size: 8 }),
			statfsSync: () => ({ bavail: 0, bsize: 0 }),
			unlinkSync: (path) => {
				operations.push("unlink");
				files.delete(String(path).slice(dbDir.length + 1));
			},
			now: () => 6000,
			log: () => {},
		});
		expect(backupPath).toBe(`${dbPath}.bak-v64-6000`);
		expect(operations).toEqual(["copy"]);
		expect(files.has("test.db.bak-v64-6000")).toBe(true);
	});

	test("proceeds when statfs returns a degenerate block size", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		writeFileSync(dbPath, "database");
		const operations: string[] = [];

		const backupPath = backupBeforeMigration({ exec: () => {} }, dbPath, 65, {
			copyFileSync: () => {
				operations.push("copy");
			},
			readdirSync: () => [],
			statSync: () => ({ mtimeMs: 0, size: 1024 * 1024 + 1 }),
			statfsSync: () => ({ bavail: 244199454, bsize: 0 }),
			unlinkSync: () => {
				operations.push("unlink");
			},
			now: () => 7000,
			log: () => {},
		});
		expect(backupPath).toBe(`${dbPath}.bak-v65-7000`);
		expect(operations).toEqual(["copy"]);
	});

	test("proceeds with a warning when statfs free space is unknown", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const dbDir = join(dbPath, "..");
		writeFileSync(dbPath, "database");
		const files = new Map<string, number>();
		const warnings: string[] = [];

		const backupPath = backupBeforeMigration({ exec: () => {} }, dbPath, 65, {
			copyFileSync: (_source, destination) => {
				files.set(String(destination).slice(dbDir.length + 1), 1);
			},
			readdirSync: () => Array.from(files.keys()),
			statSync: (path) => ({ mtimeMs: 0, size: files.get(String(path).slice(dbDir.length + 1)) ?? 8 }),
			statfsSync: () => ({ bavail: 0, bsize: 0 }),
			unlinkSync: (path) => {
				files.delete(String(path).slice(dbDir.length + 1));
			},
			now: () => 7000,
			log: (message) => warnings.push(message),
		});

		expect(backupPath).toBe(`${dbPath}.bak-v65-7000`);
		expect(files.has("test.db.bak-v65-7000")).toBe(true);
		expect(warnings.some((message) => message.includes("free space is unknown"))).toBe(true);
	});

	test("still blocks a genuinely verified-full migration backup", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		writeFileSync(dbPath, "database");
		const operations: string[] = [];

		expect(() =>
			backupBeforeMigration({ exec: () => {} }, dbPath, 66, {
				copyFileSync: () => operations.push("copy"),
				readdirSync: () => [],
				statSync: () => ({ mtimeMs: 0, size: 1024 * 1024 + 1 }),
				statfsSync: () => ({ bavail: 0, bsize: 4096 }),
				unlinkSync: () => operations.push("unlink"),
				now: () => 7000,
				log: () => {},
			}),
		).toThrow(DbSpacePreflightError);
		expect(operations).toEqual([]);
	});

	test("ignores migration backups removed during metadata collection", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const dbDir = join(dbPath, "..");
		writeFileSync(dbPath, "database");

		const files = new Map<string, number>([
			["test.db.bak-v60-3000", 3000],
			["test.db.bak-v61-4000", 4000],
			["test.db.bak-v62-5000", 5000],
		]);
		const missing = Object.assign(new Error("ENOENT: no such file or directory, stat"), { code: "ENOENT" });

		backupBeforeMigration({ exec: () => {} }, dbPath, 63, {
			copyFileSync: (_source, dest) => {
				files.set(String(dest).slice(dbDir.length + 1), 6000);
			},
			readdirSync: () => ["test.db.bak-v59-2000", ...Array.from(files.keys())],
			statSync: (path) => {
				const name = String(path).slice(dbDir.length + 1);
				const mtime = files.get(name);
				if (mtime === undefined) throw missing;
				return { mtimeMs: mtime };
			},
			unlinkSync: (path) => {
				files.delete(String(path).slice(dbDir.length + 1));
			},
			now: () => 6000,
			log: () => {},
		});

		expect(files.has("test.db.bak-v63-6000")).toBe(true);
	});

	test("cleans partial migration backup when copy fails", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const dbDir = join(dbPath, "..");
		const files = new Map<string, number>();
		const operations: string[] = [];

		expect(() =>
			backupBeforeMigration({ exec: () => {} }, dbPath, 65, {
				copyFileSync: (_source, dest) => {
					const name = String(dest).slice(dbDir.length + 1);
					files.set(name, 1);
					throw new Error("ENOSPC: no space left on device, copyfile");
				},
				readdirSync: () => Array.from(files.keys()),
				statSync: (path) => ({ mtimeMs: files.get(String(path).slice(dbDir.length + 1)) ?? 0 }),
				unlinkSync: (path) => {
					const name = String(path).slice(dbDir.length + 1);
					operations.push(`unlink:${name}`);
					files.delete(name);
				},
				now: () => 7000,
				log: () => {},
			}),
		).toThrow(/Free disk space and retry/);

		expect(operations).toContain("unlink:test.db.bak-v65-7000");
		expect(files.has("test.db.bak-v65-7000")).toBe(false);
	});
	test("creates streamed migration backups with the source file mode", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		writeFileSync(dbPath, "secured database contents");
		chmodSync(dbPath, 0o600);

		const backupPath = await backupBeforeMigrationAsync({ exec: () => {} }, dbPath, 72);

		expect(statSync(backupPath).mode & 0o7777).toBe(0o600);
	});
	test("uses the absolute admission window when copy outlasts the remaining budget", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		writeFileSync(dbPath, Buffer.alloc(MIGRATION_BACKUP_CHUNK_BYTES + 1));
		const realNow = Date.now;
		const baseNow = realNow();
		let fakeNow = baseNow;
		let nowCalls = 0;
		Date.now = () => {
			nowCalls += 1;
			return nowCalls >= 4 ? baseNow + 60_000 : fakeNow;
		};
		try {
			await expect(
				backupBeforeMigrationAsync(
					{
						exec: () => {
							fakeNow = baseNow + 54_000;
						},
					},
					dbPath,
					73,
					undefined,
					baseNow + 60_000,
				),
			).rejects.toMatchObject({
				name: "MigrationBackupAdmissionError",
				reason: "throughput",
			});
		} finally {
			Date.now = realNow;
		}
	});
	test("slow backup chunks report durable progress within the stall window", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		writeFileSync(dbPath, "slow disk fixture");
		const sourceStat = statSync(dbPath);
		const backupPath = `${dbPath}.bak-v74-9001`;
		const realNow = Date.now;
		let now = realNow();
		const start = now;
		const progress: { offset: number; at: number }[] = [];
		Date.now = () => now;
		try {
			await copyMigrationBackupChunks(
				dbPath,
				backupPath,
				sourceStat.size,
				sourceStat.mtimeMs,
				sourceStat.mode & 0o7777,
				0,
				Number.POSITIVE_INFINITY,
				async (buffer, length) => {
					await new Promise<void>((resolve) => setTimeout(resolve, 5));
					now += 20_000;
					const bytesRead = Math.min(4, length);
					buffer.fill(1, 0, bytesRead);
					return { bytesRead };
				},
				(offset) => {
					const cursor = JSON.parse(readFileSync(`${backupPath}.cursor.json`, "utf8"));
					expect(cursor.offset).toBe(offset);
					progress.push({ offset, at: now });
				},
			);
			expect(now - start).toBeGreaterThan(60_000);
			expect(progress.map((p) => p.offset)).toEqual([4, 8, 12, 16, 17]);
			for (let i = 1; i < progress.length; i++) expect(progress[i].at - progress[i - 1].at).toBeLessThan(30_000);
		} finally {
			Date.now = realNow;
		}
	});

	test("retains the cursor when the final chunk crosses the absolute deadline", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const source = Buffer.from("slow final chunk fixture");
		writeFileSync(dbPath, source);
		const sourceStat = statSync(dbPath);
		const backupPath = `${dbPath}.bak-v74-9000`;
		const realNow = Date.now;
		const baseNow = realNow();
		let fakeNow = baseNow;
		Date.now = () => fakeNow;
		try {
			await expect(
				copyMigrationBackupChunks(
					dbPath,
					backupPath,
					source.length,
					sourceStat.mtimeMs,
					sourceStat.mode & 0o7777,
					0,
					baseNow + 6_000,
					async (buffer, length) => {
						buffer.fill(1, 0, length);
						fakeNow = baseNow + 6_001;
						return { bytesRead: length };
					},
				),
			).rejects.toMatchObject({
				name: "MigrationBackupAdmissionError",
				reason: "throughput",
			});
			const cursor = JSON.parse(readFileSync(`${backupPath}.cursor.json`, "utf8")) as { offset: number };
			expect(cursor.offset).toBe(source.length);
			expect(existsSync(`${backupPath}.cursor.json`)).toBe(true);
		} finally {
			Date.now = realNow;
		}
	});
	test("rejects a final chunk that consumes the migration startup reserve", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const source = Buffer.from("final chunk reserve fixture");
		writeFileSync(dbPath, source);
		const sourceStat = statSync(dbPath);
		const backupPath = `${dbPath}.bak-v75-9000`;
		const realNow = Date.now;
		const baseNow = realNow();
		let fakeNow = baseNow;
		Date.now = () => fakeNow;
		try {
			await expect(
				copyMigrationBackupChunks(
					dbPath,
					backupPath,
					source.length,
					sourceStat.mtimeMs,
					sourceStat.mode & 0o7777,
					0,
					baseNow + 60_000,
					async (buffer, length) => {
						buffer.fill(2, 0, length);
						fakeNow = baseNow + 57_000;
						return { bytesRead: length };
					},
				),
			).rejects.toMatchObject({
				name: "MigrationBackupAdmissionError",
				reason: "throughput",
			});
			const cursor = JSON.parse(readFileSync(`${backupPath}.cursor.json`, "utf8")) as { offset: number };
			expect(cursor.offset).toBe(source.length);
			expect(statSync(backupPath).size).toBe(source.length);
		} finally {
			Date.now = realNow;
		}
	});

	test("persists a zero-offset cursor before the first migration backup chunk", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		writeFileSync(dbPath, "first chunk fixture");
		const sourceStat = statSync(dbPath);
		const backupPath = `${dbPath}.bak-v73-9000`;

		await expect(
			copyMigrationBackupChunks(
				dbPath,
				backupPath,
				sourceStat.size,
				sourceStat.mtimeMs,
				sourceStat.mode & 0o7777,
				0,
				Date.now() + 60_000,
				async () => {
					throw new Error("simulated first-chunk interruption");
				},
			),
		).rejects.toThrow("simulated first-chunk interruption");

		const cursor = JSON.parse(readFileSync(`${backupPath}.cursor.json`, "utf8")) as {
			destination: string;
			offset: number;
		};
		expect(cursor.offset).toBe(0);
		expect(statSync(cursor.destination).size).toBe(0);
	});

	test("rejects a cursor whose destination is shorter than its claimed offset", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const source = Buffer.from("truncated migration backup resume fixture");
		writeFileSync(dbPath, source);
		const sourceStat = statSync(dbPath);
		const staleBackupPath = `${dbPath}.bak-v75-9000`;
		const offset = 20;
		writeFileSync(staleBackupPath, source.subarray(0, offset - 3));
		writeFileSync(
			`${staleBackupPath}.cursor.json`,
			JSON.stringify({
				sourcePath: dbPath,
				sourceSize: source.length,
				sourceMtimeMs: sourceStat.mtimeMs,
				destination: staleBackupPath,
				offset,
			}),
		);

		const backupPath = await backupBeforeMigrationAsync({ exec: () => {} }, dbPath, 76);

		expect(backupPath).not.toBe(staleBackupPath);
		expect(readFileSync(backupPath)).toEqual(source);
		expect(existsSync(staleBackupPath)).toBe(false);
		expect(existsSync(`${staleBackupPath}.cursor.json`)).toBe(false);
	});

	test("rejects a cursor whose offset exceeds the source size", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const source = Buffer.from("migration backup cursor bounds fixture");
		writeFileSync(dbPath, source);
		const sourceStat = statSync(dbPath);
		const staleBackupPath = `${dbPath}.bak-v74-9000`;
		writeFileSync(staleBackupPath, source);
		writeFileSync(
			`${staleBackupPath}.cursor.json`,
			JSON.stringify({
				sourcePath: dbPath,
				sourceSize: source.length,
				sourceMtimeMs: sourceStat.mtimeMs,
				destination: staleBackupPath,
				offset: source.length + 1,
			}),
		);

		const backupPath = await backupBeforeMigrationAsync({ exec: () => {} }, dbPath, 75);

		expect(backupPath).not.toBe(staleBackupPath);
		expect(readFileSync(backupPath)).toEqual(source);
		expect(existsSync(staleBackupPath)).toBe(false);
		expect(existsSync(`${staleBackupPath}.cursor.json`)).toBe(false);
	});

	test("rejects a cursor whose destination is a symlink without truncating its target", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const source = Buffer.from("symlink migration backup resume fixture");
		writeFileSync(dbPath, source);
		const sourceStat = statSync(dbPath);
		const targetPath = `${dbPath}.target`;
		const symlinkPath = `${dbPath}.bak-v76-9000`;
		writeFileSync(targetPath, Buffer.from("target must remain intact"));
		symlinkSync(targetPath, symlinkPath);
		writeFileSync(
			`${symlinkPath}.cursor.json`,
			JSON.stringify({
				sourcePath: dbPath,
				sourceSize: source.length,
				sourceMtimeMs: sourceStat.mtimeMs,
				destination: symlinkPath,
				offset: 8,
			}),
		);

		const backupPath = await backupBeforeMigrationAsync({ exec: () => {} }, dbPath, 77);

		expect(backupPath).not.toBe(symlinkPath);
		expect(readFileSync(backupPath)).toEqual(source);
		expect(readFileSync(targetPath)).toEqual(Buffer.from("target must remain intact"));
		expect(existsSync(symlinkPath)).toBe(false);
	});

	test("rejects a cursor whose destination is a directory without deleting it", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const source = Buffer.from("directory migration backup resume fixture");
		writeFileSync(dbPath, source);
		const sourceStat = statSync(dbPath);
		const directoryPath = `${dbPath}.bak-v78-9000`;
		mkdirSync(directoryPath);
		writeFileSync(
			`${directoryPath}.cursor.json`,
			JSON.stringify({
				sourcePath: dbPath,
				sourceSize: source.length,
				sourceMtimeMs: sourceStat.mtimeMs,
				destination: directoryPath,
				offset: 8,
			}),
		);

		const backupPath = await backupBeforeMigrationAsync({ exec: () => {} }, dbPath, 79);

		expect(backupPath).not.toBe(directoryPath);
		expect(readFileSync(backupPath)).toEqual(source);
		expect(statSync(directoryPath).isDirectory()).toBe(true);
	});

	test("truncates an oversized destination to the durable cursor before resuming", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const source = Buffer.from("oversized migration backup resume fixture with a valid prefix");
		writeFileSync(dbPath, source);
		const sourceStat = statSync(dbPath);
		const backupPath = `${dbPath}.bak-v77-9000`;
		const offset = 20;
		writeFileSync(backupPath, Buffer.concat([source.subarray(0, offset), Buffer.from("torn suffix")]));
		writeFileSync(
			`${backupPath}.cursor.json`,
			JSON.stringify({
				sourcePath: dbPath,
				sourceSize: source.length,
				sourceMtimeMs: sourceStat.mtimeMs,
				destination: backupPath,
				offset,
			}),
		);

		await expect(backupBeforeMigrationAsync({ exec: () => {} }, dbPath, 77)).resolves.toBe(backupPath);
		expect(readFileSync(backupPath)).toEqual(source);
	});

	test("resumes a chunked migration backup from its durable cursor", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const source = Buffer.from("chunked migration backup resume fixture");
		writeFileSync(dbPath, source);
		const sourceStat = statSync(dbPath);
		const backupPath = `${dbPath}.bak-v71-8000`;
		const offset = 12;
		writeFileSync(backupPath, source.subarray(0, offset));
		writeFileSync(
			`${backupPath}.cursor.json`,
			JSON.stringify({
				sourcePath: dbPath,
				sourceSize: source.length,
				sourceMtimeMs: sourceStat.mtimeMs,
				destination: backupPath,
				offset,
			}),
		);

		await expect(backupBeforeMigrationAsync({ exec: () => {} }, dbPath, 71)).resolves.toBe(backupPath);
		expect(readFileSync(backupPath)).toEqual(source);
		expect(existsSync(`${backupPath}.cursor.json`)).toBe(true);
	});
	test("resume admission does not prune the only completed-unverified backup", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const source = Buffer.from("resume admission fixture");
		writeFileSync(dbPath, source);
		const oldBackupPath = `${dbPath}.bak-v70-7000`;
		writeFileSync(oldBackupPath, source);
		const sourceStat = statSync(dbPath);
		writeFileSync(
			`${oldBackupPath}.cursor.json`,
			JSON.stringify({
				sourcePath: dbPath,
				sourceSize: source.length - 1,
				sourceMtimeMs: sourceStat.mtimeMs - 1,
				destination: oldBackupPath,
				offset: source.length,
			}),
		);
		writeFileSync(`${oldBackupPath}.verdict.json`, JSON.stringify({ status: "complete" }));
		const resumablePath = `${dbPath}.bak-v71-8000`;
		mkdirSync(resumablePath);
		const offset = 4;
		writeFileSync(
			`${resumablePath}.cursor.json`,
			JSON.stringify({
				sourcePath: dbPath,
				sourceSize: source.length,
				sourceMtimeMs: sourceStat.mtimeMs,
				destination: resumablePath,
				offset,
			}),
		);

		const backupPath = await backupBeforeMigrationAsync({ exec: () => {} }, dbPath, 71);
		expect(backupPath).not.toBe(resumablePath);
		expect(readFileSync(backupPath)).toEqual(source);
		expect(existsSync(oldBackupPath)).toBe(false);
	});
	test("keeps the newest backup when backup mtimes tie", async () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		const source = Buffer.from("same tick fixture");
		writeFileSync(dbPath, source);
		const sourceStat = statSync(dbPath);
		const oldBackupPath = `${dbPath}.bak-v70-7000`;
		writeFileSync(oldBackupPath, source);
		writeFileSync(
			`${oldBackupPath}.cursor.json`,
			JSON.stringify({
				sourcePath: dbPath,
				sourceSize: sourceStat.size,
				sourceMtimeMs: sourceStat.mtimeMs,
				destination: oldBackupPath,
				offset: source.length,
			}),
		);
		writeFileSync(`${oldBackupPath}.verdict.json`, JSON.stringify({ status: "complete" }));
		const deps = {
			copyFileSync,
			readdirSync: (path: string) => readdirSync(path).sort(),
			statSync,
			lstatSync: (path: string) => {
				const stat = lstatSync(path);
				return { mtimeMs: 1, size: stat.size, isFile: () => stat.isFile() };
			},
			statfsSync,
			unlinkSync,
			now: () => 9000,
			log: () => {},
		};

		const backupPath = await backupBeforeMigrationAsync({ exec: () => {} }, dbPath, 71, deps);
		expect(backupPath).toBe(`${dbPath}.bak-v71-9000`);
		expect(existsSync(backupPath)).toBe(true);
		expect(existsSync(oldBackupPath)).toBe(false);
	});
	test("prunes the retained migration backup only after integrity passes", () => {
		const dbPath = tmpDbPath();
		cleanupDirs.push(join(dbPath, ".."));
		writeFileSync(dbPath, "database");
		const backupPath = `${dbPath}.bak-v72-9000`;
		writeFileSync(backupPath, "database");
		writeFileSync(`${backupPath}.cursor.json`, "stale cursor");

		expect(hasPendingMigrationBackup(dbPath)).toBe(true);
		pruneMigrationBackupsAfterIntegrity(dbPath);
		expect(hasPendingMigrationBackup(dbPath)).toBe(false);
		expect(existsSync(backupPath)).toBe(false);
		expect(existsSync(`${backupPath}.cursor.json`)).toBe(false);
	});

	test("propagates a failed rollback backup deletion after integrity passes", () => {
		const dbPath = "/tmp/migration-prune-failure/test.db";
		const deps = {
			copyFileSync: () => {},
			readdirSync: () => ["test.db.bak-v72-9000"],
			statSync: () => ({ mtimeMs: 1, size: 10 }),
			statfsSync: () => ({ bavail: 1, bsize: 1 }),
			unlinkSync: () => {
				throw new Error("unlink denied");
			},
			now: () => 0,
			log: () => {},
			readVerificationCheckpoint: () => "complete",
		};

		expect(() => pruneMigrationBackupsAfterIntegrity(dbPath, deps)).toThrow("unlink denied");
	});
});

describe("resolveSqliteAgentsDir", () => {
	test("defaults workspace discovery to the home-scoped agents dir when SIGNET_PATH is unset", () => {
		const dir = resolveSqliteAgentsDir({
			env: {},
			home: () => "/tmp/home",
		});

		expect(dir).toBe("/tmp/home/.agents");
	});

	test("uses persisted workspace config when SIGNET_PATH is unset", () => {
		const root = join(tmpdir(), `signet-workspace-config-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const cfgDir = join(root, "xdg", "signet");
		mkdirSync(cfgDir, { recursive: true });
		writeFileSync(
			join(cfgDir, "workspace.json"),
			JSON.stringify({
				version: 1,
				workspace: "/tmp/custom-workspace",
				updatedAt: new Date().toISOString(),
			}),
		);

		try {
			const dir = resolveSqliteAgentsDir({
				env: { XDG_CONFIG_HOME: join(root, "xdg") },
				home: () => "/tmp/home",
			});

			expect(dir).toBe("/tmp/custom-workspace");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("vec_embeddings schema repair", () => {
	const currentSql = `CREATE VIRTUAL TABLE vec_embeddings USING vec0(
		id TEXT PRIMARY KEY,
		embedding FLOAT[1536] distance_metric=cosine
	)`;

	test("reads vec0 embedding dimensions from the virtual table SQL", () => {
		expect(readVecEmbeddingDimensions(currentSql)).toBe(1536);
		expect(
			readVecEmbeddingDimensions("CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY)"),
		).toBeNull();
	});

	test("repairs stale vector dimensions instead of keeping a wrong FLOAT size", () => {
		expect(vecEmbeddingsSchemaNeedsRepair(currentSql, 1536)).toBe(false);
		expect(vecEmbeddingsSchemaNeedsRepair(currentSql.replace("FLOAT[1536]", "FLOAT[768]"), 1536)).toBe(true);
		expect(vecEmbeddingsSchemaNeedsRepair(currentSql.replace("id TEXT PRIMARY KEY,", ""), 1536)).toBe(true);
	});

	test("does not run vector backfill during accessor initialization", () => {
		const source = readFileSync(join(import.meta.dir, "accessor.ts"), "utf8");
		const initStart = source.indexOf("function finishDbAccessorInit(");
		const initEnd = source.indexOf("export function initDbAccessorLite", initStart);
		const initSource = source.slice(initStart, initEnd);

		expect(initSource).not.toContain("backfillVecEmbeddings(");
		expect(initSource).toContain("pendingVecBackfill");
		expect(initSource).toContain("hasMissingVecEmbeddings");
	});

	test("post-ready backfill budget leaves room for a real batch", () => {
		const db = openConnection(":memory:", {
			networkFilesystem: false,
			now: new Date().toISOString(),
			deferMigrations: true,
		});
		db.exec(
			"CREATE TABLE embeddings (id TEXT PRIMARY KEY, dimensions INTEGER NOT NULL, vector BLOB NOT NULL); CREATE TABLE vec_embeddings (id TEXT PRIMARY KEY, embedding BLOB NOT NULL); CREATE TABLE vec_embeddings_rowids (id TEXT PRIMARY KEY);",
		);
		const vector = Buffer.from(new Float32Array([1, 2]).buffer);
		db.prepare("INSERT INTO embeddings (id, dimensions, vector) VALUES (?, ?, ?)").run("post-ready", 2, vector);

		backfillVecEmbeddings(
			{
				core: db.core.bind(db),
				exec: (sql: string) => db.exec(sql),
				prepare: (sql: string) => db.prepare(sql),
			} as never,
			2,
			Date.now() + VEC_EMBEDDING_POST_READY_BUDGET_MS,
			{ maxBatches: 1 },
		);

		expect((db.prepare("SELECT COUNT(*) AS n FROM vec_embeddings").get() as { n: number }).n).toBe(1);
		db.close(true);
	});

	test("backfills missing embeddings in bounded keyset batches", () => {
		const db = openConnection(":memory:", {
			networkFilesystem: false,
			now: new Date().toISOString(),
			deferMigrations: true,
		});
		db.exec(
			"CREATE TABLE embeddings (id TEXT PRIMARY KEY, dimensions INTEGER NOT NULL, vector BLOB NOT NULL); CREATE TABLE vec_embeddings (id TEXT PRIMARY KEY, embedding BLOB NOT NULL); CREATE TABLE vec_embeddings_rowids (id TEXT PRIMARY KEY);",
		);
		const vector = Buffer.from(new Float32Array([1, 2]).buffer);
		const insert = db.prepare("INSERT INTO embeddings (id, dimensions, vector) VALUES (?, ?, ?)");
		db.exec("BEGIN");
		for (let index = 0; index < 10_001; index++) {
			insert.run(`embedding-${String(index).padStart(5, "0")}`, 2, vector);
		}
		db.exec("COMMIT");
		let batchQueries = 0;
		const trackedDb = {
			core: db.core.bind(db),
			exec: (sql: string) => db.exec(sql),
			prepare: (sql: string) => {
				if (sql.includes("ORDER BY e.id LIMIT")) batchQueries++;
				return db.prepare(sql);
			},
		};

		backfillVecEmbeddings(trackedDb as never, 2);

		expect(batchQueries).toBeGreaterThan(1);
		expect((db.prepare("SELECT COUNT(*) AS n FROM vec_embeddings").get() as { n: number }).n).toBe(10_001);
		db.close(true);
	});

	test("quarantines malformed rows and continues backfill around them", () => {
		const db = openConnection(":memory:", {
			networkFilesystem: false,
			now: new Date().toISOString(),
			deferMigrations: true,
		});
		db.exec(
			"CREATE TABLE embeddings (id TEXT PRIMARY KEY, dimensions INTEGER NOT NULL, vector BLOB NOT NULL); CREATE TABLE vec_embeddings (id TEXT PRIMARY KEY, embedding BLOB NOT NULL); CREATE TABLE vec_embeddings_rowids (id TEXT PRIMARY KEY);",
		);
		const vector = Buffer.from(new Float32Array([1, 2]).buffer);
		const insert = db.prepare("INSERT INTO embeddings (id, dimensions, vector) VALUES (?, ?, ?)");
		insert.run("good-1", 2, vector);
		insert.run("bad-row", 2, Buffer.from([1, 2, 3]));
		insert.run("good-2", 2, vector);

		backfillVecEmbeddings(
			{
				core: db.core.bind(db),
				exec: (sql: string) => db.exec(sql),
				prepare: (sql: string) => db.prepare(sql),
			} as never,
			2,
		);

		expect((db.prepare("SELECT COUNT(*) AS n FROM vec_embeddings").get() as { n: number }).n).toBe(2);
		expect(
			db.prepare("SELECT rowid, dimensions, reason, quarantinedAt FROM vec_embeddings_quarantine").all(),
		).toMatchObject([
			{
				rowid: "bad-row",
				dimensions: 2,
				reason: "embedding blob has 3 bytes; expected 8 for 2 dimensions",
			},
		]);
		backfillVecEmbeddings(
			{
				core: db.core.bind(db),
				exec: (sql: string) => db.exec(sql),
				prepare: (sql: string) => db.prepare(sql),
			} as never,
			2,
		);
		expect((db.prepare("SELECT COUNT(*) AS n FROM vec_embeddings").get() as { n: number }).n).toBe(2);
		db.close(true);
	});

	test("a time-sliced backfill commits at least one row per slice and resumes from its cursor", () => {
		const db = openConnection(":memory:", {
			networkFilesystem: false,
			now: new Date().toISOString(),
			deferMigrations: true,
		});
		db.exec(
			"CREATE TABLE embeddings (id TEXT PRIMARY KEY, dimensions INTEGER NOT NULL, vector BLOB NOT NULL); CREATE TABLE vec_embeddings (id TEXT PRIMARY KEY, embedding BLOB NOT NULL); CREATE TABLE vec_embeddings_rowids (id TEXT PRIMARY KEY);",
		);
		const vector = Buffer.from(new Float32Array([1, 2]).buffer);
		const insert = db.prepare("INSERT INTO embeddings (id, dimensions, vector) VALUES (?, ?, ?)");
		for (let i = 0; i < 5; i++) insert.run(`row-${i}`, 2, vector);
		const surface = {
			core: db.core.bind(db),
			exec: (sql: string) => db.exec(sql),
			prepare: (sql: string) => db.prepare(sql),
		} as never;
		let cursor = "";
		const slices: number[] = [];
		let clock = 0;
		const now = spyOn(performance, "now").mockImplementation(() => clock++);
		for (let attempt = 0; attempt < 20; attempt++) {
			const slice = backfillVecEmbeddings(surface, 2, undefined, {
				maxBatches: 1,
				batchSize: 500,
				afterId: cursor,
				budgetMs: 1,
				log: () => undefined,
				warn: () => undefined,
			});
			if (slice.processed === 0) break;
			slices.push(slice.processed);
			cursor = slice.lastId;
		}
		now.mockRestore();
		expect(slices).toEqual([1, 1, 1, 1, 1]);
		expect((db.prepare("SELECT COUNT(*) AS n FROM vec_embeddings").get() as { n: number }).n).toBe(5);
		db.close(true);
	});

	test("quarantines NULL and non-blob legacy vectors and continues backfill", () => {
		const db = openConnection(":memory:", {
			networkFilesystem: false,
			now: new Date().toISOString(),
			deferMigrations: true,
		});
		db.exec(
			"CREATE TABLE embeddings (id TEXT PRIMARY KEY, dimensions INTEGER NOT NULL, vector BLOB); CREATE TABLE vec_embeddings (id TEXT PRIMARY KEY, embedding BLOB NOT NULL); CREATE TABLE vec_embeddings_rowids (id TEXT PRIMARY KEY);",
		);
		const vector = Buffer.from(new Float32Array([1, 2]).buffer);
		const insert = db.prepare("INSERT INTO embeddings (id, dimensions, vector) VALUES (?, ?, ?)");
		insert.run("good-row", 2, vector);
		insert.run("null-row", 2, null);
		insert.run("text-row", 2, "not-a-vector");

		backfillVecEmbeddings(
			{
				core: db.core.bind(db),
				exec: (sql: string) => db.exec(sql),
				prepare: (sql: string) => db.prepare(sql),
			} as never,
			2,
		);

		expect((db.prepare("SELECT COUNT(*) AS n FROM vec_embeddings").get() as { n: number }).n).toBe(1);
		expect(db.prepare("SELECT rowid, dimensions, reason FROM vec_embeddings_quarantine ORDER BY rowid").all()).toEqual([
			{ rowid: "null-row", dimensions: 2, reason: "embedding blob is NULL" },
			{ rowid: "text-row", dimensions: 2, reason: "embedding blob is not a binary buffer" },
		]);
		db.close(true);
	});

	test("rethrows operational vector insert failures instead of quarantining rows", () => {
		const db = openConnection(":memory:", {
			networkFilesystem: false,
			now: new Date().toISOString(),
			deferMigrations: true,
		});
		db.exec(
			"CREATE TABLE embeddings (id TEXT PRIMARY KEY, dimensions INTEGER NOT NULL, vector BLOB NOT NULL); CREATE TABLE vec_embeddings (id TEXT PRIMARY KEY, embedding BLOB NOT NULL); CREATE TABLE vec_embeddings_rowids (id TEXT PRIMARY KEY);",
		);
		db.exec(
			"CREATE TRIGGER reject_locked_vec BEFORE INSERT ON vec_embeddings WHEN NEW.id = 'locked-row' BEGIN SELECT RAISE(ABORT, 'database is locked'); END",
		);
		const vector = Buffer.from(new Float32Array([1, 2]).buffer);
		const insert = db.prepare("INSERT INTO embeddings (id, dimensions, vector) VALUES (?, ?, ?)");
		insert.run("good-row", 2, vector);
		insert.run("locked-row", 2, vector);

		expect(() =>
			backfillVecEmbeddings(
				{
					core: db.core.bind(db),
					exec: (sql: string) => db.exec(sql),
					prepare: (sql: string) => db.prepare(sql),
				} as never,
				2,
			),
		).toThrow("database is locked");

		expect((db.prepare("SELECT COUNT(*) AS n FROM vec_embeddings").get() as { n: number }).n).toBe(0);
		expect((db.prepare("SELECT COUNT(*) AS n FROM vec_embeddings_quarantine").get() as { n: number }).n).toBe(0);
		db.close(true);
	});
});

describe("DbAccessor write deadlines", () => {
	let dir = "";

	afterEach(async () => {
		await closeDbAccessor();
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	describe("write lock admission", () => {
		let dbPath = "";
		beforeAll(() => {
			dbPath = tmpDbPath();
			dir = join(dbPath, "..");
			initDbAccessor(dbPath);
		});

		test("bounds the write lock wait by the admission deadline", async () => {
			const holder = Bun.spawn(
				[
					process.execPath,
					"-e",
					`const { Database } = require("bun:sqlite");
const db = new Database(${JSON.stringify(dbPath)});
db.exec("BEGIN IMMEDIATE");
console.log("locked");
Bun.sleepSync(2500);
db.exec("COMMIT");`,
				],
				{ stdout: "pipe", stderr: "inherit" },
			);
			await holder.stdout.getReader().read();
			const started = performance.now();
			const write = getDbAccessor().withWriteTxAsync((db) => db.prepare("SELECT 1").get(), { deadlineMs: 200 });

			await expect(write).rejects.toThrow();
			expect(performance.now() - started).toBeLessThan(1500);
			await holder.exited;
			expect(await getDbAccessor().withWriteTxAsync((db) => db.prepare("PRAGMA busy_timeout").get())).toEqual({
				timeout: 5000,
			});
		}, 10_000);
	});

	test("waits for an exclusive writer before configuring initialization pragmas", async () => {
		const dbPath = tmpDbPath();
		dir = join(dbPath, "..");
		const releasePath = join(dir, "release-lock");
		const seed = new FixtureDatabase(dbPath);
		seed.exec("PRAGMA journal_mode = WAL");
		seed.exec("CREATE TABLE probe (value INTEGER)");
		seed.close();

		const holder = Bun.spawn(
			[
				process.execPath,
				"-e",
				`const { Database } = require("bun:sqlite");
const { existsSync } = require("node:fs");
const db = new Database(${JSON.stringify(dbPath)});
db.exec("PRAGMA locking_mode = EXCLUSIVE");
db.exec("BEGIN IMMEDIATE");
console.log("locked");
while (!existsSync(${JSON.stringify(releasePath)})) Bun.sleepSync(5);
db.exec("COMMIT");
db.close();`,
			],
			{ stdout: "pipe", stderr: "inherit" },
		);
		let initializer: ReturnType<typeof Bun.spawn> | null = null;
		try {
			await holder.stdout.getReader().read();

			initializer = Bun.spawn(
				[
					process.execPath,
					"-e",
					`const { pathToFileURL } = require("node:url");
const { initDbAccessorLite, closeDbAccessor } = await import(
  pathToFileURL(${JSON.stringify(join(import.meta.dir, "accessor.ts"))}).href
);
console.log("started");
const { openConnection } = await import(pathToFileURL(${JSON.stringify(join(import.meta.dir, "../../../../core/binding/dist/index.js"))}).href);
const owner = openConnection(${JSON.stringify(dbPath)}, { networkFilesystem: false, now: new Date().toISOString() });
initDbAccessorLite(${JSON.stringify(dbPath)}, "", () => ({ state: "ready", databaseReady: true, coreEpoch: owner.epoch }), () => { throw new Error("Unexpected fixture retirement"); });
await closeDbAccessor();
owner.close();
console.log("initialized");
process.exit(0);`,
				],
				{ stdout: "pipe", stderr: "inherit" },
			);
			const started = await initializer.stdout.getReader().read();
			expect(new TextDecoder().decode(started.value)).toContain("started");
			await Bun.sleep(100);
			expect(initializer.exitCode).toBeNull();

			writeFileSync(releasePath, "release\n");
			expect(await initializer.exited).toBe(0);
			expect(await holder.exited).toBe(0);
		} finally {
			writeFileSync(releasePath, "release\n");
			holder.kill();
			await holder.exited;
			if (initializer !== null) {
				initializer.kill();
				await initializer.exited;
			}
		}
	}, 10_000);
});
