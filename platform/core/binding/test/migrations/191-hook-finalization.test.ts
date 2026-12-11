import { createMigrationDb, migrationAt } from "./fixture.ts";
const up = migrationAt(191);
import { test, expect } from "bun:test";

for (const transcriptState of ["missing", "open", "completed"]) {
	test(`finalization survives legacy upgrade, reopen and rerun: ${transcriptState}`, () => {
		const db = createMigrationDb(":memory:");
		try {
			db.migrate({ targetVersion: 190, now: new Date().toISOString() });
			db.exec(
				"INSERT INTO hook_transcript_heads(agent_id,session_key,principal_id,harness,upload_id,size_bytes,sha256,closed) VALUES ('a','closed','fixture','test','old',0,printf('%064d',0),1),('a','open','fixture','test','new',0,printf('%064d',0),0)",
			);
			if (transcriptState !== "missing")
				db.prepare(
					"INSERT INTO session_transcripts(agent_id,session_key,content,created_at,completed_at) VALUES('a','open','fixture','now',?)",
				).run(transcriptState === "completed" ? "2026-01-01" : null);
			up(db);
			db.exec("UPDATE hook_transcript_heads SET closed = 0 WHERE session_key = 'closed'");
			up(db);
			expect(db.prepare("SELECT ever_finalized FROM hook_transcript_heads WHERE session_key = 'closed'").get()).toEqual(
				{ ever_finalized: 1 },
			);
			expect(db.prepare("SELECT ever_finalized FROM hook_transcript_heads WHERE session_key = 'open'").get()).toEqual({
				ever_finalized: transcriptState === "completed" ? 1 : 0,
			});
			db.exec(
				"UPDATE hook_transcript_heads SET closed = 1 WHERE session_key = 'open'; UPDATE hook_transcript_heads SET closed = 0,ever_finalized = 0 WHERE session_key = 'open'",
			);
			expect(db.prepare("SELECT ever_finalized FROM hook_transcript_heads WHERE session_key = 'open'").get()).toEqual({
				ever_finalized: 1,
			});
		} finally {
			db.close();
		}
	});
}

test("finalization migration accepts a partial schema without capture heads", () => {
	const db = createMigrationDb(":memory:");
	try {
		up(db);
		up(db);
	} finally {
		db.close();
	}
});
