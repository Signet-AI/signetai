import { createMigrationDb, migrationAt } from "./fixture.ts";
const up = migrationAt(190);
import type { Connection as Database } from "@signet/core-binding";
import { expect, test } from "bun:test";
import { inFlightClassificationJobsSql } from "../../../src/read-scope";

const indexes = (db: Database) =>
	db
		.query<{ name: string }, []>(
			"SELECT name FROM sqlite_master WHERE type='index' AND name='idx_org_jobs_classification_target'",
		)
		.all()
		.map((row) => row.name);

for (const schema of ["none", "legacy", "malformed"] as const)
	test(`the classification target index preserves ${schema} legacy job rows`, () => {
		const db = createMigrationDb(":memory:");
		try {
			db.migrate({ targetVersion: 189, now: new Date().toISOString() });
			if (schema === "legacy")
				db.exec("INSERT INTO org_jobs(id,kind,status,params_json) VALUES('legacy','classify','pending',NULL)");
			if (schema === "malformed")
				db.exec(`INSERT INTO memories(id,agent_id,source_id,content,created_at,updated_at) VALUES('m1','alice','session:run','fixture','now','now');
                    INSERT INTO org_jobs(id,kind,status,params_json) VALUES('bad','classify','pending','{not json'),('null','classify','pending',NULL),('run','classify','pending','{"id":"c","target":{"kind":"session","id":"run","agentId":"alice"}}')`);
			up(db);
			up(db);
			expect(indexes(db)).toEqual(["idx_org_jobs_classification_target"]);
			if (schema === "legacy")
				expect(db.query("SELECT params_json FROM org_jobs WHERE id='legacy'").get()).toEqual({ params_json: null });
			if (schema === "malformed") {
				db.exec("INSERT INTO org_jobs(id,kind,status,params_json) VALUES('later','classify','pending','[broken')");
				expect(
					db.query<{ jobs: string }, []>(`SELECT ${inFlightClassificationJobsSql("r")} jobs FROM memories r`).get(),
				).toEqual({ jobs: '["run"]' });
			}
		} finally {
			db.close();
		}
	});

const triggers = (db: Database) =>
	db
		.query<{ name: string; sql: string }, []>(
			"SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'fts\\_admission\\_%' ESCAPE '\\' ORDER BY name",
		)
		.all();
for (const schema of ["fresh", "legacy", "partial-hints"] as const)
	test(`unwrapped writers are journaled on ${schema} FTS schemas`, () => {
		const db = createMigrationDb(":memory:");
		try {
			if (schema === "legacy") db.migrate({ targetVersion: 175, now: new Date().toISOString() });
			if (schema === "partial-hints")
				db.exec(
					"CREATE TABLE memory_hints(id TEXT PRIMARY KEY,memory_id TEXT,agent_id TEXT,hint TEXT,created_at TEXT)",
				);
			db.migrate({ targetVersion: 189, now: new Date().toISOString() });
			up(db);
			const installed = triggers(db);
			up(db);
			expect(triggers(db)).toEqual(installed);
			expect(
				installed
					.map((row) => row.name)
					.filter(
						(name) =>
							name.startsWith("fts_admission_memories_fts_") || name.startsWith("fts_admission_memory_hints_fts_"),
					),
			).toEqual([
				"fts_admission_memories_fts_ad",
				"fts_admission_memories_fts_ai",
				"fts_admission_memories_fts_au",
				"fts_admission_memory_hints_fts_ad",
				"fts_admission_memory_hints_fts_ai",
				"fts_admission_memory_hints_fts_au",
				"fts_admission_memory_hints_fts_parent_ad",
				"fts_admission_memory_hints_fts_parent_ai",
				"fts_admission_memory_hints_fts_parent_au",
			]);
			expect(
				db
					.query<{ name: string }, []>("PRAGMA table_info(memory_hints)")
					.all()
					.some((row) => row.name === "compartment_id"),
			).toBe(true);
			db.exec(
				"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('m1','alpha','alice','global','now','now')",
			);
			db.exec(
				"INSERT INTO memory_hints(id,memory_id,agent_id,hint,created_at) VALUES('h1','m1','alice','alpha hint','now')",
			);
			expect(db.query("SELECT base,count(*) n FROM fts_shard_dirty GROUP BY base ORDER BY base").all()).toEqual([
				{ base: "memories_fts", n: 1 },
				{ base: "memory_hints_fts", n: 1 },
			]);
			expect(db.query("SELECT base,agent_id,in_flight_jobs FROM fts_shard_pending ORDER BY base").all()).toEqual(
				["memories_fts", "memory_hints_fts"].map((base) => ({ base, agent_id: "alice", in_flight_jobs: "[]" })),
			);
			db.exec(
				"DROP TRIGGER fts_admission_memories_fts_ai;CREATE TRIGGER fts_admission_memories_fts_ai AFTER INSERT ON memories BEGIN SELECT 1; END;CREATE TRIGGER fts_admission_retired_ai AFTER INSERT ON memories BEGIN SELECT 1; END",
			);
			up(db);
			expect(triggers(db)).toEqual(installed);
		} finally {
			db.close();
		}
	});
