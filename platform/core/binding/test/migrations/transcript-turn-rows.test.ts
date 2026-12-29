import { expect, test } from "bun:test";
import { migrate, open, openConnection } from "@signet/core-binding";
import { copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMigrationDb, LATEST_SCHEMA_VERSION, migrationAt } from "./fixture.ts";

const now = "2026-12-28T00:00:00.000Z";
const newer = /newer Signet wrote this session/i;

const legacyWrites = [
	[
		"content upsert",
		"INSERT INTO session_transcripts(agent_id,session_key,content,created_at) VALUES('alice','same','legacy write','now') ON CONFLICT(agent_id,session_key) DO UPDATE SET content=excluded.content,agent_id=excluded.agent_id",
		true,
	],
	["content update", "UPDATE session_transcripts SET content='legacy write' WHERE rowid=7", true],
	[
		"import ownership",
		"UPDATE session_transcripts SET content='legacy import',content_hash='import hash',completed_at='done',source_id='import' WHERE rowid=7",
		true,
	],
	["nonempty NUL content", "UPDATE session_transcripts SET content=char(0) WHERE rowid=7", true],
	["unmodified empty content", "UPDATE session_transcripts SET content='' WHERE rowid=7", false],
	[
		"empty write with new hash",
		"UPDATE session_transcripts SET content='',content_hash='empty hash' WHERE rowid=7",
		true,
	],
	[
		"hash backfill",
		"UPDATE session_transcripts SET content_hash='empty hash' WHERE rowid=7 AND content_hash IS NULL",
		true,
	],
	[
		"completion",
		"UPDATE session_transcripts SET completed_at='end',updated_at='end' WHERE rowid=7 AND completed_at IS NULL",
		false,
	],
	[
		"source reassignment",
		"UPDATE session_transcripts SET source_id='new source',source_record_id='new record',updated_at='later' WHERE rowid=7",
		false,
	],
	["author update", "UPDATE session_transcripts SET speaker_user_id=NULL WHERE rowid=7", false],
	[
		"author upsert",
		"INSERT INTO session_transcripts(agent_id,session_key,content,harness,project,created_at,speaker_user_id,compartment_id) VALUES('alice','same','','test',NULL,'now',NULL,NULL) ON CONFLICT(agent_id,session_key) DO UPDATE SET speaker_user_id=excluded.speaker_user_id,compartment_id=excluded.compartment_id",
		false,
	],
	["delete", "DELETE FROM session_transcripts WHERE rowid=7", true],
	[
		"replace key",
		"REPLACE INTO session_transcripts(agent_id,session_key,content,created_at) VALUES('alice','same','','now')",
		true,
	],
	[
		"replace rowid",
		"INSERT OR REPLACE INTO session_transcripts(rowid,agent_id,session_key,content,created_at) VALUES(7,'alice','replacement','','now')",
		true,
	],
	["rekey", "UPDATE session_transcripts SET session_key='moved' WHERE rowid=7", true],
	["replace by rekey", "UPDATE OR REPLACE session_transcripts SET session_key='same' WHERE rowid=8", true],
	["replace by rowid", "UPDATE OR REPLACE session_transcripts SET rowid=7 WHERE rowid=8", true],
] as const;

for (const storage of [0, 1, 2]) {
	test.each(legacyWrites)(`storage ${storage}: %s`, (_name, sql, guarded) => {
		const db = createMigrationDb();
		try {
			db.migrate({ now });
			db.prepare(
				"INSERT INTO session_transcripts(rowid,agent_id,session_key,content,created_at,turn_storage) VALUES(7,'alice','same',?,'now',?),(8,'alice','other','other','now',0)",
			).run(storage === 0 ? "legacy" : "", storage);
			if (storage !== 0)
				db.exec(
					"INSERT INTO session_transcript_turns(agent_id,session_key,position,revision,content) VALUES('alice','same',x'80',1,'turn')",
				);
			const snapshot = () => db.prepare("SELECT rowid,* FROM session_transcripts ORDER BY rowid").all();
			const before = snapshot();
			if (storage !== 0 && guarded) {
				expect(() => db.exec(sql)).toThrow(newer);
				expect(snapshot()).toEqual(before);
			} else {
				db.exec(sql);
			}
			expect(db.prepare("SELECT content FROM session_transcript_turns").all()).toEqual(
				storage === 0 ? [] : [{ content: "turn" }],
			);
		} finally {
			db.close();
		}
	});
}

test("empty row heads cannot be replaced, and an empty deleting head can be removed", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ now });
		db.exec(
			"INSERT INTO session_transcripts(agent_id,session_key,content,created_at,turn_storage) VALUES('alice','empty','','now',1)",
		);
		const replace = () =>
			db.exec(
				"INSERT OR REPLACE INTO session_transcripts(agent_id,session_key,content,created_at) VALUES('alice','empty','','now')",
			);
		expect(replace).toThrow(newer);
		expect(() => db.exec("DELETE FROM session_transcripts WHERE session_key='empty'")).toThrow(newer);
		db.exec("UPDATE session_transcripts SET turn_storage=2 WHERE session_key='empty'");
		expect(replace).toThrow(newer);
		db.exec("DELETE FROM session_transcripts WHERE session_key='empty'");
		expect(db.prepare("SELECT session_key FROM session_transcripts").all()).toEqual([]);
	} finally {
		db.close();
	}
});

test.each([
	["delete", "DELETE FROM session_transcripts WHERE session_key='staging'", []],
	[
		"replace",
		"REPLACE INTO session_transcripts(agent_id,session_key,content,created_at) VALUES('alice','staging','replaced','now')",
		[{ content: "replaced" }],
	],
])("a text head with staged parts remains writable, and %s takes the parts along", (_name, sql, heads) => {
	const db = createMigrationDb();
	try {
		db.migrate({ now });
		db.exec(
			"INSERT INTO session_transcripts(agent_id,session_key,content,created_at) VALUES('alice','staging','legacy','now'); INSERT INTO session_transcript_turns(agent_id,session_key,position,revision,content) VALUES('alice','staging',x'80',1,'staged')",
		);
		db.exec(
			"INSERT INTO session_transcripts(agent_id,session_key,content,created_at) VALUES('alice','staging','legacy changed','now') ON CONFLICT(agent_id,session_key) DO UPDATE SET content=excluded.content",
		);
		const texts = () => db.prepare("SELECT content FROM session_transcripts").all();
		const parts = () => db.prepare("SELECT content FROM session_transcript_turns").all();
		expect(texts()).toEqual([{ content: "legacy changed" }]);
		expect(parts()).toEqual([{ content: "staged" }]);
		db.exec(sql);
		expect(texts()).toEqual([...heads]);
		expect(parts()).toEqual([]);
	} finally {
		db.close();
	}
});

test("refuses a future schema before metadata creation, repair or journal configuration; a backup still restores", () => {
	const directory = mkdtempSync(join(tmpdir(), "signet-future-schema-"));
	const path = join(directory, "signet.db");
	const backup = join(directory, "backup.db");
	const fixture = { now, networkFilesystem: true, deferMigrations: true };
	const future = {
		code: "DB_SCHEMA_TOO_NEW",
		message: "Database schema version 206 is newer than this build supports (205). Update Signet.",
	};
	const refuses = (call: () => unknown) => {
		expect(() => {
			try {
				call();
			} catch (error) {
				expect(error).toMatchObject(future);
				throw error;
			}
		}).toThrow(future.message);
	};
	try {
		const setup = openConnection(path, fixture);
		try {
			setup.migrate({ now, targetVersion: 205 });
		} finally {
			setup.close();
		}
		copyFileSync(path, backup);
		const writer = openConnection(path, fixture);
		try {
			writer.exec("DROP TABLE schema_migrations_audit; INSERT INTO schema_migrations VALUES (206,'now','future')");
			const before = readFileSync(path);
			for (const call of [() => writer.hasPendingMigrations(), () => writer.migrate({ now, targetVersion: 204 })]) {
				refuses(call);
				expect(readFileSync(path).equals(before)).toBe(true);
			}
		} finally {
			writer.close();
		}
		const before = readFileSync(path);
		for (const call of [
			() => migrate(path, { now, networkFilesystem: false }),
			() => open(path, { ...fixture, networkFilesystem: false }).close(),
			() => open(path, { now, networkFilesystem: false, readonly: true }).close(),
			() => open(path, { now, networkFilesystem: false, repair: true, repairWrite: true }).close(),
		]) {
			refuses(call);
			expect(readFileSync(path).equals(before)).toBe(true);
		}
		renameSync(path, join(directory, "after-update.db"));
		copyFileSync(backup, path);
		const restored = openConnection(path, fixture);
		try {
			expect(restored.hasPendingMigrations()).toBe(false);
			expect(restored.migrate({ now }).applied).toEqual([]);
		} finally {
			restored.close();
		}
		expect(readFileSync(join(directory, "after-update.db")).equals(before)).toBe(true);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test.each(["fresh", "upgrade", "partial"])("turn row schema: %s", (mode) => {
	const db = createMigrationDb();
	try {
		if (mode !== "fresh") {
			db.migrate({ targetVersion: LATEST_SCHEMA_VERSION - 1, now });
			db.exec(
				"INSERT INTO session_transcripts(session_key,agent_id,content,created_at) VALUES ('same','alice','legacy','2026-12-28'),('same','bob','other','2026-12-28')",
			);
		}
		if (mode === "partial")
			db.exec("ALTER TABLE session_transcripts ADD COLUMN turn_storage INTEGER NOT NULL DEFAULT 0");
		db.migrate({ now });
		const schema = () => db.prepare("SELECT name,sql FROM sqlite_schema ORDER BY name").all();
		const before = schema();
		migrationAt(LATEST_SCHEMA_VERSION)(db);
		expect(schema()).toEqual(before);
		expect(db.migrate({ now }).applied).toEqual([]);
		expect(db.prepare("SELECT * FROM session_transcript_turns").all()).toEqual([]);
		expect(
			db
				.prepare("SELECT content,turn_storage,turn_count,content_bytes FROM session_transcripts ORDER BY agent_id")
				.all(),
		).toEqual(
			mode === "fresh"
				? []
				: [
						{ content: "legacy", turn_storage: 0, turn_count: 0, content_bytes: 0 },
						{ content: "other", turn_storage: 0, turn_count: 0, content_bytes: 0 },
					],
		);
	} finally {
		db.close();
	}
});

test("an upgrade leaves stored sessions, their index and its journal as they are", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ targetVersion: 204, now });
		db.exec(`INSERT INTO classifications(id,name) VALUES('cls_label','Label');
			INSERT INTO compartments(id,key) VALUES(42,'cls_label');
			INSERT INTO compartment_members VALUES(42,'cls_label');`);
		db.core("compartments.ensure_compartment_shards", { c: 42, dims: 0, now });
		db.exec(
			"INSERT INTO session_transcripts(session_key,agent_id,content,created_at,compartment_id) VALUES('one','alice','zephyrine text','now',NULL),('one','bob','zephyrine text','now',NULL),('two','alice','zephyrine label','now',42)",
		);
		const all = (sql: string) => db.prepare(sql).all();
		const stored = () => ({
			rows: all(
				"SELECT rowid,session_key,agent_id,content,created_at,updated_at,content_hash,compartment_id FROM session_transcripts",
			),
			index: all("SELECT id,hex(block) block FROM session_transcripts_fts_data"),
			classified: all("SELECT id,hex(block) block FROM session_transcripts_fts__c42_data"),
			journal: all("SELECT * FROM fts_shard_dirty ORDER BY base,rowid"),
			pending: all("SELECT * FROM fts_shard_pending_rows ORDER BY base,rowid"),
			repairs: all("SELECT * FROM fts_shard_repairs WHERE base<>'session_transcript_turns_fts' ORDER BY base"),
		});
		const before = stored();
		expect(db.migrate({ now }).applied).toEqual([205]);
		expect(stored()).toEqual(before);
		expect(
			all("SELECT phase,active_generation FROM fts_shard_repairs WHERE base='session_transcript_turns_fts'"),
		).toEqual([{ phase: "ready", active_generation: 1 }]);
		db.exec("UPDATE session_transcripts SET content='',turn_storage=1 WHERE agent_id='alice'");
		const found = (table: string) => all(`SELECT rowid FROM ${table} WHERE ${table} MATCH 'zephyrine'`);
		expect(found("session_transcripts_fts")).toEqual([{ rowid: 2 }]);
		expect(found("session_transcripts_fts__c42")).toEqual([]);
	} finally {
		db.close();
	}
});

test("generic FTS admission journals the head, not its private turn rows", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const base = "session_transcripts_fts";
		const call = (op: string, requestId: string) =>
			handle.call<{ phase: string } | null>(op, { base, now, requestId }, requestId);
		call("compartments.prepare_fts_admission_writer", "prepare");
		expect(
			db.prepare("SELECT tbl_name FROM sqlite_schema WHERE name='fts_admission_session_transcripts_fts_ai'").get(),
		).toEqual({ tbl_name: "session_transcripts" });
		const repair = (stage: string) => {
			for (let i = 0; i < 32; i++) {
				if (call("compartments.repair_fts_admission_step_in_tx", `${stage}-${i}`)?.phase === "ready") return;
			}
			throw new Error(`FTS repair did not finish: ${stage}`);
		};
		repair("initial");
		db.exec(
			"INSERT INTO session_transcripts(rowid,agent_id,session_key,project,created_at,content) VALUES(7,'alice','same','/project','now','zephyrine transcript')",
		);
		db.exec(
			"INSERT INTO session_transcript_turns(id,agent_id,session_key,position,revision,content) VALUES(91,'alice','same',x'80',1,'private turn')",
		);
		expect(db.prepare("SELECT rowid FROM fts_shard_dirty WHERE base=?").all(base)).toEqual([{ rowid: 7 }]);
		repair("insert");
		const members = () =>
			db
				.prepare(
					"SELECT m.rowid,k.id,k.agent_id,k.project FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base=? AND k.retired_generation IS NULL",
				)
				.all(base);
		const [member] = members();
		expect(members()).toEqual([{ rowid: 7, id: member?.id, agent_id: "alice", project: "/project" }]);
		if (typeof member?.id !== "number") throw new Error("No admitted partition");
		const shard = `${base}__admission_${member.id}`;
		expect(db.prepare(`SELECT rowid,content FROM ${shard} WHERE ${shard} MATCH 'zephyrine'`).all()).toEqual([
			{ rowid: 7, content: "zephyrine transcript" },
		]);
		db.exec("DELETE FROM session_transcript_turns WHERE id=91; DELETE FROM session_transcripts WHERE rowid=7");
		repair("delete");
		expect(members()).toEqual([]);
		expect(db.prepare(`SELECT rowid FROM ${shard} WHERE ${shard} MATCH 'zephyrine'`).all()).toEqual([]);
	} finally {
		handle.close();
	}
});
