import { expect, test } from "bun:test";
import { createMigrationDb, migrationAt } from "./fixture.ts";

const up = migrationAt(203);

function cursorColumns(db: ReturnType<typeof createMigrationDb>): unknown[] {
	return db
		.prepare(
			"SELECT name FROM pragma_table_info('embedding_index_state') WHERE name GLOB 'projection_cursor_*' ORDER BY name",
		)
		.all();
}

test("a database at artifact head freshness upgrades once to authority and cursor generations", () => {
	const db = createMigrationDb();
	const now = "2026-12-20T00:00:00.000Z";
	try {
		db.migrate({ targetVersion: 201, now });
		const freshness = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'memory_artifacts_head_freshness_au'");
		const before = freshness.get();
		expect(before).toEqual({ sql: expect.stringContaining("OLD.ended_at IS NOT NULL") });
		expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'authority_version'").get()).toBeNull();
		expect(db.migrate({ targetVersion: 204, now })).toEqual({
			fromVersion: 201,
			toVersion: 204,
			applied: [202, 203, 204],
			repairedVersions: [],
		});
		const authority = db.prepare("SELECT version FROM authority_version WHERE id = 1").get();
		expect(authority).not.toBeNull();
		expect(freshness.get()).toEqual(before);
		expect(cursorColumns(db)).toContainEqual({ name: "projection_cursor_generation" });
		expect(db.migrate({ targetVersion: 204, now })).toEqual({
			fromVersion: 204,
			toVersion: 204,
			applied: [],
			repairedVersions: [],
		});
		expect(db.prepare("SELECT version FROM authority_version WHERE id = 1").get()).toEqual(authority);
	} finally {
		db.close();
	}
});

test("the projection cursor records the generation it was written under", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ targetVersion: 202, now: "2026-12-20T00:00:00.000Z" });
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
