import { createMigrationDb, migrationAt } from "./fixture.ts";
const up = migrationAt(193);
import { expect, test } from "bun:test";

test("organization agent column keeps existing instances on default and is idempotent", () => {
	const db = createMigrationDb(":memory:");
	try {
		db.migrate({ targetVersion: 192, now: new Date().toISOString() });
		db.exec(
			"UPDATE organization SET claimed_at='2026-01-01' WHERE id=1;INSERT INTO classifications(id,name) VALUES('cls_a','A')",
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

test("fresh migration runner establishes an unclaimed organization before its agent", () => {
	const db = createMigrationDb(":memory:");
	try {
		up(db);
		expect(db.prepare("SELECT claimed_at,claimed_by,organization_agent_id FROM organization WHERE id=1").get()).toEqual(
			{ claimed_at: null, claimed_by: null, organization_agent_id: "default" },
		);
	} finally {
		db.close();
	}
});
