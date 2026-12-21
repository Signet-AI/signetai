import { expect, test } from "bun:test";
import { createMigrationDb, hasPendingMigrations, migrationAt } from "./fixture.ts";

const up = migrationAt(201);

function triggers(db: ReturnType<typeof createMigrationDb>): unknown[] {
	return db
		.prepare(
			"SELECT name,tbl_name,sql FROM sqlite_master WHERE type='trigger' AND name GLOB 'authority_version_*' ORDER BY name",
		)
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

const authorityTables = [
	"agents",
	"api_keys",
	"auth_sessions",
	"classification_assignments",
	"classification_audience",
	"compartment_members",
	"compartments",
	"devices",
	"group_members",
	"org_jobs",
	"organization",
	"users",
] as const;

for (const table of authorityTables)
	test(`repairing ${table} restores every authority version trigger`, () => {
		const db = createMigrationDb();
		try {
			db.migrate({ now: "2026-12-20T00:00:00.000Z" });
			const installed = triggers(db);
			db.exec("PRAGMA foreign_keys=OFF");
			db.exec(`DROP TABLE ${table}`);
			expect(hasPendingMigrations(db)).toBe(true);
			const outcome = db.migrate({ now: "2026-12-20T00:00:00.000Z" });
			expect(outcome.repairedVersions).toContain(201);
			expect(triggers(db)).toEqual(installed);
			expect(hasPendingMigrations(db)).toBe(false);
		} finally {
			db.close();
		}
	});

test("a dropped authority version trigger is repaired", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ now: "2026-12-20T00:00:00.000Z" });
		const installed = triggers(db);
		db.exec("DROP TRIGGER authority_version_users_update");
		expect(hasPendingMigrations(db)).toBe(true);
		expect(db.migrate({ now: "2026-12-20T00:00:00.000Z" }).repairedVersions).toEqual([201]);
		expect(triggers(db)).toEqual(installed);
	} finally {
		db.close();
	}
});

for (const [label, replacement] of [
	["another body", "AFTER DELETE ON group_members BEGIN SELECT 1; END"],
	["another table", "AFTER DELETE ON groups BEGIN UPDATE authority_version SET version = random() WHERE id = 1; END"],
] as const)
	test(`an authority version trigger with ${label} is repaired`, () => {
		const db = createMigrationDb();
		try {
			db.migrate({ now: "2026-12-20T00:00:00.000Z" });
			const installed = triggers(db);
			db.exec("DROP TRIGGER authority_version_group_members_delete");
			db.exec(`CREATE TRIGGER authority_version_group_members_delete ${replacement}`);
			expect(hasPendingMigrations(db)).toBe(true);
			expect(db.migrate({ now: "2026-12-20T00:00:00.000Z" }).repairedVersions).toEqual([201]);
			expect(triggers(db)).toEqual(installed);
			expect(hasPendingMigrations(db)).toBe(false);
		} finally {
			db.close();
		}
	});

test("a deleted authority version row is restored with a fresh value", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ now: "2026-12-20T00:00:00.000Z" });
		const before = db.prepare("SELECT id,version FROM authority_version").all();
		db.exec("DELETE FROM authority_version WHERE id = 1");
		expect(hasPendingMigrations(db)).toBe(true);
		expect(db.migrate({ now: "2026-12-20T00:00:00.000Z" }).repairedVersions).toEqual([201]);
		const after = db.prepare("SELECT id,version FROM authority_version").all();
		expect(after).toEqual([{ id: 1, version: expect.any(Number) }]);
		expect(after).not.toEqual(before);
		expect(hasPendingMigrations(db)).toBe(false);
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
