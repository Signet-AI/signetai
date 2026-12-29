import { expect, test } from "bun:test";
import { open } from "@signet/core-binding";
import { createMigrationDb, LATEST_SCHEMA_VERSION, migrationAt } from "./fixture.ts";

const now = "2026-12-28T00:00:00.000Z";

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
			WHERE session_transcript_turns_fts MATCH 'zephyrine' AND h.turn_storage=1 AND h.agent_id='alice' AND h.compartment_id IS ? AND t.compartment_id IS h.compartment_id AND t.revision<=h.turn_revision AND t.revision<>h.turn_canceled AND (t.retired IS NULL OR t.retired>h.turn_revision OR t.retired=h.turn_canceled)
		`)
				.all(audience, audience);
		const check = (visible = "session") => {
			expect(hits(compartment)).toEqual([{ session_key: visible }]);
			expect(hits(compartment === null ? 42 : null)).toEqual([]);
		};
		check();
		db.prepare(
			"INSERT INTO session_transcript_turns(agent_id,session_key,compartment_id,position,revision,content) VALUES('alice','session',?,x'80',1,'zephyrine transcript')",
		).run(compartment);
		check();
		db.exec(
			"UPDATE session_transcripts SET turn_storage=1,turn_revision=1,content='' WHERE agent_id='alice' AND session_key='session'",
		);
		check("zephyrine transcript");
		db.prepare(`INSERT INTO session_transcript_turns(agent_id,session_key,compartment_id,position,revision,content)
			VALUES('alice','session',?,x'81',2,'zephyrine staged')`).run(compartment);
		db.exec("UPDATE session_transcript_turns SET retired=2 WHERE position=x'80'");
		check("zephyrine transcript");
		db.exec("UPDATE session_transcripts SET turn_revision=3,turn_canceled=2 WHERE session_key='session'");
		check("zephyrine transcript");
		db.exec(`DELETE FROM session_transcript_turns WHERE position=x'81';
			UPDATE session_transcript_turns SET retired=NULL WHERE position=x'80';
			UPDATE session_transcripts SET turn_canceled=0 WHERE session_key='session';`);
		check("zephyrine transcript");
		db.prepare(`INSERT INTO session_transcript_turns(agent_id,session_key,compartment_id,position,revision,content)
			VALUES('alice','session',?,x'82',4,'zephyrine published')`).run(compartment);
		db.exec(`UPDATE session_transcript_turns SET retired=4 WHERE position=x'80';
			UPDATE session_transcripts SET turn_revision=4 WHERE session_key='session';`);
		check("zephyrine published");
		expect(db.prepare(`SELECT rowid FROM ${legacy} WHERE ${legacy} MATCH 'zephyrine'`).all()).toEqual([]);
	} finally {
		handle.close();
	}
});

test("the generic FTS trigger journals turn changes and repairs their shard membership", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const base = "session_transcripts_fts";
		const call = (op: string, requestId: string) =>
			handle.call<{ phase: string } | null>(op, { base, now, requestId }, requestId);
		db.exec(`
			INSERT INTO session_transcripts(agent_id,session_key,content,created_at,project)
			VALUES ('alice','same','','2026-12-28','/project');
			ALTER TABLE session_transcripts RENAME TO transcript_heads;
			ALTER TABLE session_transcript_turns RENAME TO session_transcripts;
			DROP TABLE session_transcripts_fts;
			CREATE VIRTUAL TABLE session_transcripts_fts USING fts5(content, content='session_transcripts', content_rowid='id');
		`);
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
			"INSERT INTO session_transcripts(id,agent_id,session_key,position,revision,project,content) VALUES(7,'alice','same',x'80',0,'/project','zephyrine transcript')",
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
		db.exec("DELETE FROM session_transcripts WHERE id=7");
		repair("delete");
		expect(members()).toEqual([]);
		expect(db.prepare(`SELECT rowid FROM ${shard} WHERE ${shard} MATCH 'zephyrine'`).all()).toEqual([]);
	} finally {
		handle.close();
	}
});
