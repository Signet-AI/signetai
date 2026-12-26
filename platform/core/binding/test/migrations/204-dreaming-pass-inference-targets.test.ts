import { expect, test } from "bun:test";
import { createMigrationDb, migrationAt } from "./fixture.ts";

const up = migrationAt(204);
const NOW = "2026-12-20T00:00:00.000Z";

test("pass inference targets upgrade keeps historic passes unattributed", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ targetVersion: 203, now: NOW });
		db.exec(
			"INSERT INTO dreaming_passes(id,agent_id,mode,status,started_at,tokens_cost,summary) VALUES ('old','default','incremental-content','completed','2026-12-01',0.0908,'Dreaming agent completed through chatgpt-dreaming/default')",
		);
		up(db);
		const row = db.prepare("SELECT tokens_cost, inference_targets_json FROM dreaming_passes WHERE id = 'old'").get();
		expect(row).toEqual({ tokens_cost: 0.0908, inference_targets_json: null });
		up(db);
		expect(
			db.prepare("SELECT tokens_cost, inference_targets_json FROM dreaming_passes WHERE id = 'old'").get(),
		).toEqual(row);
	} finally {
		db.close();
	}
});

test("fresh databases record pass inference targets", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ now: NOW });
		expect(
			db.prepare("SELECT name FROM pragma_table_info('dreaming_passes') WHERE name = 'inference_targets_json'").get(),
		).toEqual({ name: "inference_targets_json" });
		up(db);
	} finally {
		db.close();
	}
});
