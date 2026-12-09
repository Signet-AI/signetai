import { createMigrationDb, migrationAt } from "./fixture.ts";
const up = migrationAt(193);
import { expect, test } from "bun:test";

test("organization agent column keeps existing instances on default and is idempotent", () => {
	const db = createMigrationDb(":memory:");
	try {
		db.exec(
			"CREATE TABLE organization(id INTEGER PRIMARY KEY,claimed_at TEXT);INSERT INTO organization(id,claimed_at) VALUES(1,'2026-01-01');CREATE TABLE classifications(id TEXT PRIMARY KEY,name TEXT);INSERT INTO classifications VALUES('cls_a','A')",
		);
		up(db);
		up(db);
		expect(db.prepare("SELECT organization_agent_id,conversion_job_id FROM organization").get()).toEqual({
			organization_agent_id: "default",
			conversion_job_id: null,
		});
		expect(db.prepare("SELECT owner_user_id FROM classifications").get()).toEqual({ owner_user_id: null });
	} finally {
		db.close();
	}
});

test("organization agent migration refuses a schema without the organization tables", () => {
	const db = createMigrationDb(":memory:");
	try {
		expect(() => up(db)).toThrow("organization");
	} finally {
		db.close();
	}
});
