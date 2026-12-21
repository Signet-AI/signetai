import { expect, test } from "bun:test";
import { createMigrationDb, migrationAt } from "./fixture.ts";

const up = migrationAt(205);

test("dreaming attention write identity preserves existing attention and repeats safely", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ targetVersion: 204, now: "2026-12-21T00:00:00.000Z" });
		db.exec(
			"INSERT INTO dreaming_attention(id,agent_id,kind,subject_ref,details_json,priority) VALUES ('a','default','hygiene','entity:e','{}',1)",
		);
		up(db);
		const rows = db.prepare("SELECT id,agent_id,kind,subject_ref,priority,write_id FROM dreaming_attention").all();
		expect(rows).toEqual([
			{ id: "a", agent_id: "default", kind: "hygiene", subject_ref: "entity:e", priority: 1, write_id: null },
		]);
		up(db);
		expect(db.prepare("SELECT id,agent_id,kind,subject_ref,priority,write_id FROM dreaming_attention").all()).toEqual(
			rows,
		);
		expect(
			db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_dreaming_attention_write'").get(),
		).toEqual({ name: "idx_dreaming_attention_write" });
	} finally {
		db.close();
	}
});

test("fresh databases record dreaming attention write identities", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ now: "2026-12-21T00:00:00.000Z" });
		expect(
			db.prepare("SELECT name FROM pragma_table_info('dreaming_attention') WHERE name = 'write_id'").get(),
		).toEqual({ name: "write_id" });
		up(db);
	} finally {
		db.close();
	}
});
