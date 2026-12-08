import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SUPERSEDE_DETACHED_PREDECESSOR_SQL, up } from "./192-supersede-audience-records";

test("supersede audience records are found by predecessor and window without scanning history", () => {
	const db = new Database(":memory:");
	try {
		up(db);
		db.exec(
			"CREATE TABLE memory_history(id TEXT PRIMARY KEY,memory_id TEXT NOT NULL,event TEXT NOT NULL,metadata TEXT,created_at TEXT NOT NULL)",
		);
		up(db);
		up(db);
		db.exec(
			"INSERT INTO memory_history VALUES('a','h','supersede_detached','{\"supersedes\":\"p\"}','2026-01-01'),('b','h','updated','not json','2026-01-02')",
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
