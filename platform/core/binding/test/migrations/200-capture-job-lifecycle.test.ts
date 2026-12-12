import { expect, test } from "bun:test";
import { createMigrationDb, migrationAt } from "./fixture.ts";

const up = migrationAt(200);

test("capture lifecycle backfills unique tokens and preserves them on repeat", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ targetVersion: 198, now: "2026-12-12T00:00:00.000Z" });
		db.exec(
			"INSERT INTO transcript_capture_jobs(id,agent_id,harness,session_id,transcript,captured_at,created_at,updated_at) VALUES ('a','default','claude-code','s','','2026','2026','2026'),('b','default','claude-code','s','','2026','2026','2026')",
		);
		up(db);
		const rows = db.prepare("SELECT id,lifecycle_token FROM transcript_capture_jobs ORDER BY id").all();
		expect(rows).toHaveLength(2);
		expect(rows[0]?.lifecycle_token).toMatch(/^[a-f0-9]{32}$/);
		expect(rows[1]?.lifecycle_token).toMatch(/^[a-f0-9]{32}$/);
		expect(rows[0]?.lifecycle_token).not.toBe(rows[1]?.lifecycle_token);
		up(db);
		expect(db.prepare("SELECT id,lifecycle_token FROM transcript_capture_jobs ORDER BY id").all()).toEqual(rows);
	} finally {
		db.close();
	}
});

test("fresh databases include capture lifecycle tokens", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ now: "2026-12-12T00:00:00.000Z" });
		expect(
			db.prepare("SELECT name FROM pragma_table_info('transcript_capture_jobs') WHERE name = 'lifecycle_token'").get(),
		).toEqual({ name: "lifecycle_token" });
		up(db);
	} finally {
		db.close();
	}
});
