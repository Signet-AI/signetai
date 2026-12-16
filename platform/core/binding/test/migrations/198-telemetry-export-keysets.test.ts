import { expect, test } from "bun:test";
import { createMigrationDb, migrationAt } from "./fixture.ts";

const up = migrationAt(198);

test("telemetry export indexes preserve records across upgrade and repeat migration", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ targetVersion: 197, now: "2026-12-11T00:00:00.000Z" });
		db.exec(
			"INSERT INTO memory_search_telemetry(id,created_at,route,agent_id,query,filters_json,method,result_count,no_hits,duration_ms,timings_json,results_json) VALUES('retained','2026','export-test','default','retained evidence','{}','hybrid',0,1,1,'{}','[]')",
		);
		const before = db.prepare("SELECT * FROM memory_search_telemetry").all();
		for (let pass = 0; pass < 2; pass++) {
			up(db);
			expect(db.prepare("SELECT * FROM memory_search_telemetry").all()).toEqual(before);
			expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
		}
		db.prepare("DELETE FROM memory_search_telemetry WHERE id=?").run("retained");
		expect(db.prepare("SELECT COUNT(*) AS count FROM memory_search_telemetry").get()).toEqual({ count: 0 });
	} finally {
		db.close();
	}
});
