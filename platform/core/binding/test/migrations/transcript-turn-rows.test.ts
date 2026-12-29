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

test("a staging head remains writable but cannot be removed while children exist", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ now });
		db.exec(
			"INSERT INTO session_transcripts(agent_id,session_key,content,created_at) VALUES('alice','staging','legacy','now'); INSERT INTO session_transcript_turns(agent_id,session_key,position,revision,content) VALUES('alice','staging',x'80',1,'staged')",
		);
		db.exec(
			"INSERT INTO session_transcripts(agent_id,session_key,content,created_at) VALUES('alice','staging','legacy changed','now') ON CONFLICT(agent_id,session_key) DO UPDATE SET content=excluded.content",
		);
		expect(() => db.exec("DELETE FROM session_transcripts WHERE session_key='staging'")).toThrow(newer);
		expect(() =>
			db.exec(
				"REPLACE INTO session_transcripts(agent_id,session_key,content,created_at) VALUES('alice','staging','legacy changed','now')",
			),
		).toThrow(newer);
		expect(db.prepare("SELECT content FROM session_transcripts WHERE session_key='staging'").get()).toEqual({
			content: "legacy changed",
		});
		expect(db.prepare("SELECT content FROM session_transcript_turns WHERE session_key='staging'").get()).toEqual({
			content: "staged",
		});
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

test.each([null, 42])("two FTS bases return one copy through conversion in compartment %s", (compartment) => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const legacy = compartment === null ? "session_transcripts_fts" : "session_transcripts_fts__c42";
		if (compartment !== null) {
			db.exec(`INSERT INTO classifications(id,name) VALUES('label','Label');
				INSERT INTO compartments(id,key) VALUES(42,'test');
				INSERT INTO compartment_members VALUES(42,'label');
				INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) VALUES('session','session','alice','label');`);
			db.core("compartments.ensure_compartment_shards", { c: compartment, dims: 0, now });
		}
		db.prepare(
			"INSERT INTO session_transcripts(agent_id,session_key,content,created_at,compartment_id) VALUES('alice','session','zephyrine transcript',?,?)",
		).run(now, compartment);
		db.exec(`CREATE VIRTUAL TABLE session_transcript_turns_fts USING fts5(content, content='session_transcript_turns', content_rowid='id');
			CREATE TRIGGER turn_fts_test_insert AFTER INSERT ON session_transcript_turns BEGIN
			INSERT INTO session_transcript_turns_fts(rowid,content) VALUES(new.id,new.content); END;
			CREATE TRIGGER turn_fts_test_delete AFTER DELETE ON session_transcript_turns BEGIN
			INSERT INTO session_transcript_turns_fts(session_transcript_turns_fts,rowid,content) VALUES('delete',old.id,old.content); END;`);
		const hits = (audience: number | null) =>
			db
				.prepare(`
			SELECT h.session_key FROM ${legacy}
			JOIN session_transcripts h ON h.rowid=${legacy}.rowid
			WHERE ${legacy} MATCH 'zephyrine' AND h.turn_storage=0 AND h.agent_id='alice' AND h.compartment_id IS ?
			UNION ALL
			SELECT t.content as session_key FROM session_transcript_turns_fts
			JOIN session_transcript_turns t ON t.id=session_transcript_turns_fts.rowid
			JOIN session_transcripts h ON h.agent_id=t.agent_id AND h.session_key=t.session_key
			WHERE session_transcript_turns_fts MATCH 'zephyrine' AND h.turn_storage=1 AND h.agent_id='alice' AND h.compartment_id IS ? AND t.revision<=h.turn_revision AND t.revision<>h.turn_canceled AND (t.retired IS NULL OR t.retired>h.turn_revision OR t.retired=h.turn_canceled)
		`)
				.all(audience, audience);
		const check = (visible = "session") => {
			expect(hits(compartment)).toEqual([{ session_key: visible }]);
			expect(hits(compartment === null ? 42 : null)).toEqual([]);
		};
		check();
		db.exec(
			"INSERT INTO session_transcript_turns(agent_id,session_key,position,revision,content) VALUES('alice','session',x'80',1,'zephyrine transcript')",
		);
		check();
		db.exec(
			"UPDATE session_transcripts SET turn_storage=1,turn_revision=1,content='' WHERE agent_id='alice' AND session_key='session'",
		);
		check("zephyrine transcript");
		db.exec(`INSERT INTO session_transcript_turns(agent_id,session_key,position,revision,content)
			VALUES('alice','session',x'81',2,'zephyrine staged')`);
		db.exec("UPDATE session_transcript_turns SET retired=2 WHERE position=x'80'");
		check("zephyrine transcript");
		db.exec("UPDATE session_transcripts SET turn_revision=3,turn_canceled=2 WHERE session_key='session'");
		check("zephyrine transcript");
		db.exec(`DELETE FROM session_transcript_turns WHERE position=x'81';
			UPDATE session_transcript_turns SET retired=NULL WHERE position=x'80';
			UPDATE session_transcripts SET turn_canceled=0 WHERE session_key='session';`);
		check("zephyrine transcript");
		db.exec(`INSERT INTO session_transcript_turns(agent_id,session_key,position,revision,content)
			VALUES('alice','session',x'82',4,'zephyrine published')`);
		db.exec(`UPDATE session_transcript_turns SET retired=4 WHERE position=x'80';
			UPDATE session_transcripts SET turn_revision=4 WHERE session_key='session';`);
		check("zephyrine published");
		expect(db.prepare(`SELECT rowid FROM ${legacy} WHERE ${legacy} MATCH 'zephyrine'`).all()).toEqual([]);
	} finally {
		handle.close();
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
