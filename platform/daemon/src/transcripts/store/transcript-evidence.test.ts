import { expect, test } from "bun:test";
import { createMigrationDb } from "../../../../core/binding/test/migrations/fixture.ts";
import {
	assertTranscriptInShard,
	indexTranscripts,
	storedTranscript,
	storedTranscripts,
	transcriptPlaces,
} from "../../../test-support/transcript-evidence";

const FTS = "session_transcript_turns_fts";

test("transcript evidence shows only published turns, and its negative check finds every other place", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ now: "2026-01-01T00:00:00.000Z" });
		db.exec(`INSERT INTO classifications(id,name) VALUES('cls_label','Label');
			INSERT INTO compartments(id,key) VALUES(42,'cls_label');
			INSERT INTO compartment_members VALUES(42,'cls_label');`);
		db.core("compartments.ensure_compartment_shards", { c: 42, dims: 0, now: "2026-01-01T00:00:00.000Z" });
		db.exec(`INSERT INTO session_transcripts(agent_id,session_key,content,created_at,compartment_id,turn_storage,turn_canceled,turn_count,content_bytes)
				VALUES('a','rows','','now',42,1,3,2,35),('a','text','User: wholeword','now',42,0,0,0,0),('a','purged','','now',NULL,1,0,1,16);
			INSERT INTO session_transcript_turns(agent_id,session_key,position,revision,retired,role,content) VALUES
				('a','rows',x'10',1,NULL,'user',char(10)||'User: visibleword'),
				('a','rows',x'20',1,3,'assistant',char(10)||'User: canceledret'),
				('a','rows',x'30',1,2,'user',char(10)||'User: retiredword'),
				('a','rows',x'40',3,NULL,'user',char(10)||'User: canceledword'),
				('a','rows',x'50',5,NULL,'user',char(10)||'User: stagedword'),
				('a','purged',x'10',1,NULL,'user',char(10)||'User: purgedword');
			UPDATE session_transcripts SET turn_revision=4 WHERE session_key='rows';
			UPDATE session_transcripts SET turn_revision=1 WHERE session_key='purged';`);
		indexTranscripts(db);
		expect(storedTranscript(db, "session_key='rows'")).toBe("User: visibleword\nUser: canceledret");
		expect(storedTranscript(db, "session_key='text'")).toBe("User: wholeword");
		const heads = storedTranscripts(db, "compartment_id=42");
		for (const [index, term] of ["visibleword", "wholeword"].entries()) {
			assertTranscriptInShard(db, heads[index] ?? {}, term);
			expect(transcriptPlaces(db, term, (compartment) => compartment === 42)).toEqual([]);
			expect(transcriptPlaces(db, term).some((place) => /_fts\w*:42$/.test(place))).toBe(true);
		}
		for (const term of ["retiredword", "canceledword", "stagedword"])
			expect(transcriptPlaces(db, term)).toEqual(["session_transcript_turns:42"]);

		db.exec("UPDATE session_transcripts SET turn_storage=2 WHERE session_key='purged'");
		expect(storedTranscript(db, "session_key='purged'")).toBeUndefined();
		expect(transcriptPlaces(db, "purgedword")).toContain("session_transcript_turns:null");

		const [member] = db
			.prepare<{ rowid: number; partition_id: number }, []>(
				`SELECT m.rowid,m.partition_id FROM fts_shard_members m JOIN session_transcript_turns t ON t.id=m.rowid WHERE m.base='${FTS}' AND t.content LIKE '%visibleword%'`,
			)
			.all();
		if (!member) throw new Error("No index member");
		db.exec(`INSERT INTO ${FTS}(rowid,content) VALUES(${member.rowid},'visibleword')`);
		expect(transcriptPlaces(db, "visibleword", (compartment) => compartment === 42)).toEqual([`${FTS}:null`]);
		expect(() => assertTranscriptInShard(db, heads[0] ?? {}, "visibleword")).toThrow("base FTS");
		db.exec(`DELETE FROM ${FTS} WHERE rowid=${member.rowid};
			DELETE FROM ${FTS}__admission_${member.partition_id} WHERE rowid=${member.rowid}`);
		expect(() => assertTranscriptInShard(db, heads[0] ?? {}, "visibleword")).toThrow("missing from shard");
		db.exec(`INSERT INTO fts_shard_dirty(base,rowid) VALUES('${FTS}',999);
			INSERT INTO fts_shard_members(base,generation,rowid,partition_id) VALUES('${FTS}',1,998,${member.partition_id})`);
		expect(transcriptPlaces(db, "nothing")).toEqual([
			`fts_shard_dirty:${FTS}:999`,
			`fts_shard_members without row:${FTS}:998`,
		]);
	} finally {
		db.close();
	}
});
