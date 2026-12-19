import { expect, test } from "bun:test";
import { createMigrationDb, migrationArtifacts, migrationAt } from "./fixture.ts";

const up = migrationAt(204);
const now = "2026-12-19T00:00:00.000Z";

test("204 covers the waiting capture count and preserves jobs across upgrade and repeat migration", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ targetVersion: 203, now });
		const insert = db.prepare(
			"INSERT INTO transcript_capture_jobs(id,agent_id,harness,session_id,transcript,captured_at,status,attempts,max_attempts,created_at,updated_at,source_identity) VALUES(?,?,'pi',?,?,?,?,?,5,?,?,?)",
		);
		insert.run("pending-a", "agent-a", "s1", "payload", now, "pending", 0, now, now, null);
		insert.run("failed-b", "agent-b", "s2", "payload", now, "failed", 5, now, now, "live-index:s2");
		const before = db.prepare("SELECT * FROM transcript_capture_jobs ORDER BY id").all();
		expect(migrationArtifacts(204).indexes).toEqual(["idx_transcript_capture_jobs_waiting"]);
		for (let pass = 0; pass < 2; pass++) {
			up(db);
			expect(
				db
					.prepare("PRAGMA index_info(idx_transcript_capture_jobs_waiting)")
					.all<{ name: string }>()
					.map((column) => column.name),
			).toEqual(["status", "created_at", "attempts", "max_attempts", "agent_id", "source_identity"]);
			expect(db.prepare("SELECT * FROM transcript_capture_jobs ORDER BY id").all()).toEqual(before);
			expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
		}
	} finally {
		db.close();
	}
});
