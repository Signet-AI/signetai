import { expect, test } from "bun:test";
import { createMigrationDb, migrationAt } from "./fixture.ts";

const up = migrationAt(201);

function triggers(db: ReturnType<typeof createMigrationDb>): unknown[] {
	return db
		.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'authority_version_*' ORDER BY name")
		.all();
}

test("authority version starts once and its triggers survive a repeat", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ targetVersion: 200, now: "2026-12-20T00:00:00.000Z" });
		up(db);
		const first = db.prepare("SELECT id,version FROM authority_version").all();
		expect(first).toHaveLength(1);
		const installed = triggers(db);
		expect(installed).toHaveLength(36);
		up(db);
		expect(db.prepare("SELECT id,version FROM authority_version").all()).toEqual(first);
		expect(triggers(db)).toEqual(installed);
		db.exec("UPDATE users SET status=status");
		expect(db.prepare("SELECT id,version FROM authority_version").all()).toEqual(first);
		db.exec("INSERT INTO groups(id,name) VALUES('g9','g9')");
		expect(db.prepare("SELECT id,version FROM authority_version").all()).toEqual(first);
		db.exec(
			"INSERT INTO users(id,username,display_name,role,compliance,status) VALUES('u9','u9','u9','member',0,'active')",
		);
		expect(db.prepare("SELECT id,version FROM authority_version").all()).not.toEqual(first);
	} finally {
		db.close();
	}
});

test("fresh databases include the authority version", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ now: "2026-12-20T00:00:00.000Z" });
		expect(db.prepare("SELECT id FROM authority_version").all()).toEqual([{ id: 1 }]);
		expect(triggers(db)).toHaveLength(36);
		up(db);
	} finally {
		db.close();
	}
});
