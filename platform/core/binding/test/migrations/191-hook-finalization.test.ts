import { createMigrationDb, migrationAt } from "./fixture.ts";
const up = migrationAt(191);
import { test, expect } from "bun:test";

for (const transcriptSchema of [
	"",
	"CREATE TABLE session_transcripts(agent_id TEXT,session_key TEXT)",
	"CREATE TABLE session_transcripts(agent_id TEXT,session_key TEXT,completed_at TEXT)",
]) {
	test(`finalization survives legacy upgrade, reopen and rerun: ${transcriptSchema}`, () => {
		const db = createMigrationDb(":memory:");
		try {
			db.exec(
				"CREATE TABLE hook_transcript_heads(agent_id TEXT,session_key TEXT,closed INTEGER,PRIMARY KEY(agent_id,session_key)); INSERT INTO hook_transcript_heads VALUES ('a','closed',1),('a','open',0)",
			);
			if (transcriptSchema) db.exec(transcriptSchema);
			if (transcriptSchema.includes("completed_at"))
				db.exec("INSERT INTO session_transcripts VALUES ('a','open','2026-01-01')");
			up(db);
			db.exec("UPDATE hook_transcript_heads SET closed = 0 WHERE session_key = 'closed'");
			up(db);
			expect(db.prepare("SELECT ever_finalized FROM hook_transcript_heads WHERE session_key = 'closed'").get()).toEqual(
				{ ever_finalized: 1 },
			);
			expect(db.prepare("SELECT ever_finalized FROM hook_transcript_heads WHERE session_key = 'open'").get()).toEqual({
				ever_finalized: transcriptSchema.includes("completed_at") ? 1 : 0,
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
