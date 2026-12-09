import { installCompartmentFts } from "../compartment-shards";
import type { MigrationDb } from "./contract";
import { createHash } from "node:crypto";
import legacyRows from "./__tests__/organization-rows.json";
import freshRows from "./__tests__/organization-fresh.json";
import { seedOrganizationUpgrade } from "./__tests__/organization-fixture";
import { organizationRows } from "./__tests__/organization-snapshot";
import { organizationSchemaMatches } from "./organization-compatibility";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, hasPendingMigrations, runMigrations } from "./index";

function developmentDatabase(): Database {
	const db = new Database(":memory:");
	runMigrations(db);
	db.exec("UPDATE schema_migrations SET checksum='-3721c512' WHERE version=176");
	for (let version = 177; version <= 196; version++)
		db.prepare("INSERT OR REPLACE INTO schema_migrations VALUES (?, 'development', 'legacy')").run(version);
	return db;
}

test("completed unreleased organization databases collapse their migration history", () => {
	const db = developmentDatabase();
	try {
		expect(LATEST_SCHEMA_VERSION).toBe(176);
		expect(hasPendingMigrations(db)).toBe(true);
		runMigrations(db);
		expect(db.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({ version: 176 });
		expect(hasPendingMigrations(db)).toBe(false);
		runMigrations(db);
	} finally {
		db.close();
	}
});

test("partial development organization histories fail without changing history", () => {
	const db = developmentDatabase();
	try {
		db.exec("DELETE FROM schema_migrations WHERE version=190");
		const before = db.query("SELECT * FROM schema_migrations ORDER BY version").all();
		expect(() => runMigrations(db)).toThrow("Restore a database backup from migration 175");
		expect(db.query("SELECT * FROM schema_migrations ORDER BY version").all()).toEqual(before);
	} finally {
		db.close();
	}
});

test("completed development histories with mismatching schema fail closed", () => {
	const db = developmentDatabase();
	try {
		db.exec("DROP TRIGGER users_everyone_insert");
		const before = db.query("SELECT * FROM schema_migrations ORDER BY version").all();
		expect(() => runMigrations(db)).toThrow("Restore a database backup from migration 175");
		expect(db.query("SELECT * FROM schema_migrations ORDER BY version").all()).toEqual(before);
	} finally {
		db.close();
	}
});
test("fresh organization schema matches the unreleased chain byte for byte", () => {
	const db = new Database(":memory:");
	try {
		runMigrations(db);
		expect(organizationSchemaMatches(db)).toBe(true);
		expect(organizationRows(db)).toEqual(freshRows);
		const metadata = db
			.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
			.all()
			.map(({ name }) => ({
				name,
				columns: db.query(`PRAGMA table_info("${name}")`).all(),
				indexes: db
					.query<{ seq: number; name: string; unique: number; origin: string; partial: number }, []>(
						`PRAGMA index_list("${name}")`,
					)
					.all()
					.map(({ seq, ...index }) => index)
					.sort((a, b) => a.name.localeCompare(b.name)),
			}));
		expect(createHash("sha256").update(JSON.stringify(metadata)).digest("hex")).toBe(
			"f66f770cf11540569fb3574dee752b645ca32055aa02f12a1d334613ae3bf2f9",
		);
		expect(db.query("SELECT id,name,managed_by FROM groups").all()).toEqual([
			{ id: "everyone", name: "Everyone", managed_by: "signet" },
		]);
	} finally {
		db.close();
	}
});

test("a populated migration 175 database retains the old chain's rows and repairs", () => {
	const db = new Database(":memory:");
	try {
		for (const migration of MIGRATIONS.filter((m) => m.version <= 175)) migration.up(db);
		seedOrganizationUpgrade(db);
		const migration = MIGRATIONS.find((m) => m.version === 176);
		if (!migration) throw new Error("Organization migration missing");
		migration.up(db);
		expect(organizationRows(db)).toEqual(legacyRows);
		const before = organizationRows(db);
		migration.up(db);
		expect(organizationRows(db)).toEqual(before);
		expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
	} finally {
		db.close();
	}
});
for (const missing of [176, 177, 196])
	test(`development history missing ${missing} is refused before repair`, () => {
		const db = developmentDatabase();
		try {
			db.prepare("DELETE FROM schema_migrations WHERE version=?").run(missing);
			expect(() => hasPendingMigrations(db)).toThrow("Restore a database backup from migration 175");
			expect(() => runMigrations(db)).toThrow("Restore a database backup from migration 175");
		} finally {
			db.close();
		}
	});

test("a development database containing only the old 176 is refused", () => {
	const db = developmentDatabase();
	try {
		db.exec("DELETE FROM schema_migrations WHERE version>176");
		expect(() => runMigrations(db)).toThrow("Restore a database backup from migration 175");
	} finally {
		db.close();
	}
});

test("development adoption rolls back its checksum when history cleanup fails", () => {
	const db = developmentDatabase();
	try {
		const before = db.query("SELECT * FROM schema_migrations ORDER BY version").all();
		const database: MigrationDb = db;
		expect(() =>
			runMigrations({
				prepare: (sql) => database.prepare(sql),
				exec: (sql) => {
					if (sql === "DELETE FROM schema_migrations WHERE version BETWEEN 177 AND 196")
						throw new Error("cleanup failed");
					database.exec(sql);
				},
			}),
		).toThrow("cleanup failed");
		expect(db.query("SELECT * FROM schema_migrations ORDER BY version").all()).toEqual(before);
		runMigrations(db);
		expect(hasPendingMigrations(db)).toBe(false);
	} finally {
		db.close();
	}
});

test("organization artifacts repair missing triggers without replaying legacy history", () => {
	const db = new Database(":memory:");
	try {
		runMigrations(db);
		db.exec("DROP TRIGGER users_everyone_insert");
		expect(hasPendingMigrations(db)).toBe(true);
		runMigrations(db);
		expect(hasPendingMigrations(db)).toBe(false);
		expect(organizationSchemaMatches(db)).toBe(true);
	} finally {
		db.close();
	}
});
test("populated development organizations retain users, labels and physical projections", () => {
	const db = developmentDatabase();
	try {
		db.exec(
			"INSERT INTO users(id,username,display_name,role) VALUES('member','member','Member','member'); INSERT INTO classifications(id,name) VALUES('private','Private'); INSERT INTO compartments(id,key) VALUES(7,'private'); INSERT INTO compartment_members VALUES(7,'private'); INSERT INTO memories(id,agent_id,author_user_id,compartment_id,content,created_at,updated_at) VALUES('private-memory','default','member',7,'Private evidence','then','then'); CREATE TABLE vec_embeddings(id TEXT PRIMARY KEY,embedding BLOB); INSERT INTO vec_embeddings VALUES('vector',X'01020304')",
		);
		installCompartmentFts(db, "memories_fts", 7);
		db.exec("INSERT INTO memories_fts__c7(rowid,content) SELECT rowid,content FROM memories WHERE compartment_id=7");
		const before = organizationRows(db);
		runMigrations(db);
		expect(organizationRows(db)).toEqual(before);
		expect(db.query("SELECT count(*) n FROM memories_fts__c7 WHERE memories_fts__c7 MATCH 'Private'").get()).toEqual({
			n: 1,
		});
		expect(hasPendingMigrations(db)).toBe(false);
	} finally {
		db.close();
	}
});
test("deferred FTS projection rebuilds do not replay organization migrations", () => {
	const db = new Database(":memory:");
	try {
		runMigrations(db);
		db.exec("DROP TRIGGER memories_ai");
		expect(hasPendingMigrations(db)).toBe(true);
		runMigrations(db);
		db.exec("DROP TRIGGER memories_ai; DROP TRIGGER memories_ad; DROP TRIGGER memories_au; DROP TABLE memories_fts");
		expect(hasPendingMigrations(db)).toBe(false);
	} finally {
		db.close();
	}
});

test("organization artifacts repair a missing identity view", () => {
	const db = new Database(":memory:");
	try {
		runMigrations(db);
		db.exec("DROP VIEW person_identity_grants");
		expect(hasPendingMigrations(db)).toBe(true);
		runMigrations(db);
		expect(organizationSchemaMatches(db)).toBe(true);
	} finally {
		db.close();
	}
});
