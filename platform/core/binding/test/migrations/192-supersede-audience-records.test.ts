import { SUPERSEDE_DETACHED_PREDECESSOR_SQL, createMigrationDb, migrationAt } from "./fixture.ts";
const up = migrationAt(192);
import { expect, test } from "bun:test";

test("supersede audience records are found by predecessor and window without scanning history", () => {
	const db = createMigrationDb(":memory:");
	try {
		db.migrate({ targetVersion: 191, now: new Date().toISOString() });
		db.exec(
			"INSERT INTO memories(id,type,content,agent_id,created_at,updated_at) VALUES('h','fact','history fixture','default','now','now')",
		);
		up(db);
		up(db);
		db.exec(
			"INSERT INTO memory_history(id,memory_id,event,metadata,created_at,changed_by) VALUES('a','h','supersede_detached','{\"supersedes\":\"p\"}','2026-01-01','test'),('b','h','updated','not json','2026-01-02','test')",
		);
		const plan = (sql: string) =>
			db
				.prepare(`EXPLAIN QUERY PLAN ${sql}`)
				.all("p")
				.map((row) => String(Object(row).detail));
		expect(
			plan(
				`SELECT id FROM memory_history WHERE event='supersede_detached' AND ${SUPERSEDE_DETACHED_PREDECESSOR_SQL}=? ORDER BY rowid DESC LIMIT 1`,
			),
		).toEqual(["SEARCH memory_history USING INDEX idx_memory_history_supersede_predecessor (<expr>=?)"]);
		expect(
			plan(
				"SELECT id FROM memory_history WHERE event='supersede_detached' AND created_at>=? ORDER BY created_at,rowid",
			),
		).toEqual(["SEARCH memory_history USING INDEX idx_memory_history_supersede_window (created_at>?)"]);
	} finally {
		db.close();
	}
});
