import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { MIGRATIONS, runMigrations } from "./index";
import { up } from "./176-organization";

test("hook upload migration is self-contained, repeatable and preserves scoped chunks", () => {
	const migration = MIGRATIONS.find((entry) => entry.version === 176);
	expect(migration).toBeDefined();
	if (!migration) throw new Error("Hook upload migration is not registered");
	const db = new Database(":memory:");
	try {
		db.exec("PRAGMA foreign_keys = ON; CREATE TABLE preserved (value TEXT); INSERT INTO preserved VALUES ('evidence')");
		runMigrations(db);
		db.exec("UPDATE source_import_capacity SET reserved_bytes = 99 WHERE id = 1");
		const insert = db.prepare(
			"INSERT INTO hook_transcript_uploads (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256) VALUES (?,?,?,'api_key',?,'codex','session',?)",
		);
		const sha256 = "a".repeat(64);
		insert.run("first", "agent-a", "alice", "key-a", sha256);
		insert.run("second", "agent-b", "bob", "key-b", sha256);
		expect(() => insert.run("duplicate", "agent-a", "alice", "key-a", sha256)).toThrow();
		db.prepare(
			"INSERT INTO hook_transcript_chunks (agent_id,file_id,generation,byte_offset,checksum,content) VALUES ('agent-a','first',0,0,?,?)",
		).run(sha256, new Uint8Array([1, 2, 3]));
		runMigrations(db);
		expect(db.prepare("SELECT reserved_bytes FROM source_import_capacity WHERE id = 1").get()).toEqual({
			reserved_bytes: 99,
		});
		expect(db.prepare("SELECT value FROM preserved").get()).toEqual({ value: "evidence" });
		expect(
			db.prepare("SELECT hex(content) AS content FROM hook_transcript_chunks WHERE file_id = 'first'").get(),
		).toEqual({ content: "010203" });
		expect(() =>
			db
				.prepare(
					"INSERT INTO hook_transcript_chunks (agent_id,file_id,generation,byte_offset,checksum,content) VALUES ('agent-b','first',0,65536,?,?)",
				)
				.run(sha256, new Uint8Array([4])),
		).toThrow();
		db.prepare("DELETE FROM hook_transcript_uploads WHERE id = 'first'").run();
		expect(db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_chunks").get()).toEqual({ count: 0 });
		expect(db.prepare("SELECT id FROM hook_transcript_uploads").all()).toEqual([{ id: "second" }]);
	} finally {
		db.close();
	}
});

test("hook uploads upgrade a legacy workspace without changing its evidence", () => {
	const db = new Database(":memory:");
	try {
		for (const migration of MIGRATIONS.filter((entry) => entry.version <= 175)) migration.up(db);
		db.exec(
			"INSERT INTO session_transcripts(agent_id,session_key,content,harness,created_at) VALUES('legacy','session','legacy evidence','codex','2026')",
		);
		const before = db.prepare("SELECT agent_id,session_key,content,harness,created_at FROM session_transcripts").all();
		const migration = MIGRATIONS.find((entry) => entry.version === 176);
		if (!migration) throw new Error("Organization migration missing");
		runMigrations(db);
		runMigrations(db);
		expect(db.prepare("SELECT agent_id,session_key,content,harness,created_at FROM session_transcripts").all()).toEqual(
			before,
		);
		expect(db.prepare("SELECT COUNT(*) AS n FROM hook_transcript_uploads").get()).toEqual({ n: 0 });
	} finally {
		db.close();
	}
});

function schema(db: Database) {
	return db
		.query("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name")
		.all();
}

test("A21 snapshot schema is identical on a fresh install, a v175 upgrade, and reapplication", () => {
	const fresh = new Database(":memory:"),
		upgrade = new Database(":memory:");
	try {
		runMigrations(fresh);
		for (const migration of MIGRATIONS.filter((entry) => entry.version <= 175)) migration.up(upgrade);
		const ledger = fresh
			.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = 'schema_migrations'")
			.get();
		expect(ledger).toBeDefined();
		if (!ledger) throw new Error("Missing migration ledger schema");

		for (const row of fresh
			.query<{ version: number; applied_at: string; checksum: string }, []>(
				"SELECT version,applied_at,checksum FROM schema_migrations WHERE version <= 175 ORDER BY version",
			)
			.all()) {
			upgrade
				.prepare("INSERT INTO schema_migrations(version,applied_at,checksum) VALUES (?,?,?)")
				.run(row.version, row.applied_at, row.checksum);
		}
		expect(upgrade.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({ version: 175 });
		runMigrations(upgrade);
		expect(schema(upgrade)).toEqual(schema(fresh));
		const before = schema(upgrade);
		up(upgrade);
		up(upgrade);
		expect(schema(upgrade)).toEqual(before);
		expect(upgrade.query("PRAGMA foreign_key_check").all()).toEqual([]);
	} finally {
		fresh.close();
		upgrade.close();
	}
});
test("finalized hook history survives reopen and repeated organization migration", () => {
	const db = new Database(":memory:");
	try {
		runMigrations(db);
		db.prepare(
			"INSERT INTO hook_transcript_uploads(id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256) VALUES('upload','a','u','api_key','key','test','session',?)",
		).run("a".repeat(64));
		db.prepare(
			"INSERT INTO hook_transcript_heads(agent_id,session_key,principal_id,harness,upload_id,size_bytes,sha256,closed) VALUES('a','session','u','test','upload',1,?,1)",
		).run("a".repeat(64));
		db.exec("UPDATE hook_transcript_heads SET closed=0,ever_finalized=0");
		up(db);
		up(db);
		expect(db.query("SELECT closed,ever_finalized FROM hook_transcript_heads").get()).toEqual({
			closed: 0,
			ever_finalized: 1,
		});
	} finally {
		db.close();
	}
});
test("phantom finalization repair preserves WITHOUT ROWID capture heads", () => {
	const db = new Database(":memory:");
	try {
		runMigrations(db);
		db.prepare(
			"INSERT INTO hook_transcript_uploads(id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256) VALUES('upload','a','u','api_key','key','test','session',?)",
		).run("a".repeat(64));
		db.prepare(
			"INSERT INTO hook_transcript_heads(agent_id,session_key,principal_id,harness,upload_id,size_bytes,sha256,closed) VALUES('a','session','u','test','upload',1,?,1)",
		).run("a".repeat(64));
		db.exec(
			"DROP TRIGGER hook_head_finalized_insert;DROP TRIGGER hook_head_finalized_update;ALTER TABLE hook_transcript_heads DROP COLUMN ever_finalized;DELETE FROM schema_migrations WHERE version=176",
		);
		runMigrations(db);
		expect(db.query("SELECT agent_id,session_key,closed,ever_finalized FROM hook_transcript_heads").get()).toEqual({
			agent_id: "a",
			session_key: "session",
			closed: 1,
			ever_finalized: 1,
		});
	} finally {
		db.close();
	}
});
