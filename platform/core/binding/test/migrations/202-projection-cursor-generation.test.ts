import { expect, test } from "bun:test";
import { createMigrationDb, migrationAt } from "./fixture.ts";

const up = migrationAt(202);

function cursorColumns(db: ReturnType<typeof createMigrationDb>): unknown[] {
	return db
		.prepare(
			"SELECT name FROM pragma_table_info('embedding_index_state') WHERE name GLOB 'projection_cursor_*' ORDER BY name",
		)
		.all();
}

test("the projection cursor records the generation it was written under", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ targetVersion: 201, now: "2026-12-20T00:00:00.000Z" });
		up(db);
		up(db);
		expect(cursorColumns(db)).toEqual([
			{ name: "projection_cursor_generation" },
			{ name: "projection_cursor_last_id" },
			{ name: "projection_cursor_slot" },
		]);
	} finally {
		db.close();
	}
});
