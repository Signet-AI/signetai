import { expect, test } from "bun:test";
import { createMigrationDb, migrationAt } from "./fixture.ts";

const now = "2026-12-20T00:00:00.000Z";

function triggers(db: ReturnType<typeof createMigrationDb>): { name: string; sql: string }[] {
	return db
		.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name GLOB 'fts_admission_*' ORDER BY name")
		.all() as { name: string; sql: string }[];
}

function unsettledIndex(db: ReturnType<typeof createMigrationDb>): unknown {
	return db.prepare("SELECT name FROM sqlite_schema WHERE name = 'idx_org_jobs_unsettled'").get();
}

function databaseBeforeUpgrade(): ReturnType<typeof createMigrationDb> {
	const db = createMigrationDb();
	db.migrate({ targetVersion: 203, now });
	db.exec(
		"DROP TRIGGER fts_admission_memories_fts_au; CREATE TRIGGER fts_admission_memories_fts_au AFTER UPDATE ON memories BEGIN SELECT 1; END",
	);
	return db;
}

test("an upgraded database replaces its keyword-index triggers and matches a fresh one", () => {
	const upgraded = databaseBeforeUpgrade();
	const fresh = createMigrationDb();
	try {
		expect(unsettledIndex(upgraded)).toBeNull();
		expect(upgraded.migrate({ targetVersion: 204, now }).applied).toEqual([204]);
		fresh.migrate({ targetVersion: 204, now });
		expect(unsettledIndex(upgraded)).not.toBeNull();
		expect(triggers(upgraded)).toEqual(triggers(fresh));
		for (const db of [upgraded, fresh]) {
			db.prepare("INSERT INTO memories (id, content, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
				"upgraded-row",
				"zephyrine evidence",
				now,
				now,
			);
			expect(db.prepare("SELECT content FROM memories_fts WHERE memories_fts MATCH 'zephyrine'").all()).toEqual([
				{ content: "zephyrine evidence" },
			]);
		}
	} finally {
		upgraded.close();
		fresh.close();
	}
});

test("a removal still running at upgrade keeps its rows matched by the new triggers", () => {
	const db = databaseBeforeUpgrade();
	try {
		db.prepare(
			"INSERT INTO org_jobs (id, kind, status, params_json, created_at, started_at) VALUES ('removal', 'unclassify', 'running', ?, ?, ?)",
		).run(
			JSON.stringify({ id: "cls", previousAssignment: true, target: { kind: "agent", id: "a", agentId: "a" } }),
			now,
			now,
		);
		db.migrate({ now });
		expect(triggers(db).find((trigger) => trigger.name === "fts_admission_memories_fts_au")?.sql).toContain(
			"classify-cancelling",
		);
	} finally {
		db.close();
	}
});

test("scoped rows of two agents survive the upgrade and running it twice changes nothing", () => {
	const db = databaseBeforeUpgrade();
	const up = migrationAt(204);
	const rows = () => db.prepare("SELECT id, agent_id, visibility, project, content FROM memories ORDER BY id").all();
	const schema = () => db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name").all();
	try {
		const insert = db.prepare(
			"INSERT INTO memories (id, content, agent_id, visibility, project, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		);
		insert.run("alice-row", "alice evidence", "alice", "private", "/alice", now, now);
		insert.run("bob-row", "bob evidence", "bob", "global", "/bob", now, now);
		const before = rows();
		expect(before).toHaveLength(2);
		up(db);
		const once = schema();
		up(db);
		expect(rows()).toEqual(before);
		expect(schema()).toEqual(once);
	} finally {
		db.close();
	}
});
