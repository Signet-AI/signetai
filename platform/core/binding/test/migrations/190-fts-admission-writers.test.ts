import { createMigrationDb, migrationAt } from "./fixture.ts";
const admission = migrationAt(188);
const partitionRepair = migrationAt(189);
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
	test(`the classification target index tolerates ${schema} job schemas`, () => {
		const db = createMigrationDb(":memory:");
		try {
			if (schema === "legacy") db.exec("CREATE TABLE org_jobs(id TEXT PRIMARY KEY,kind TEXT,status TEXT)");
			if (schema === "malformed")
				db.exec(
					"CREATE TABLE org_jobs(id TEXT PRIMARY KEY,kind TEXT,status TEXT,params_json TEXT);CREATE TABLE classification_assignments(target_kind TEXT,target_id TEXT,agent_id TEXT,classification_id TEXT);CREATE TABLE memories(id TEXT PRIMARY KEY,agent_id TEXT,source_id TEXT);INSERT INTO memories VALUES('m1','alice','session:run');INSERT INTO org_jobs VALUES('bad','classify','pending','{not json'),('null','classify','pending',NULL),('run','classify','pending','{\"id\":\"c\",\"target\":{\"kind\":\"session\",\"id\":\"run\",\"agentId\":\"alice\"}}')",
				);
			up(db);
			up(db);
			expect(indexes(db)).toEqual(schema === "malformed" ? ["idx_org_jobs_classification_target"] : []);
			if (schema === "malformed") {
				db.exec("INSERT INTO org_jobs VALUES('later','classify','pending','[broken')");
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
			admission(db);
			db.exec(
				`CREATE TABLE memories(id TEXT PRIMARY KEY,content TEXT,agent_id TEXT,visibility TEXT,compartment_id INTEGER,project TEXT,source_id TEXT);CREATE VIRTUAL TABLE memories_fts USING fts5(content);CREATE TABLE memory_hints(id TEXT PRIMARY KEY,memory_id TEXT,agent_id TEXT,hint TEXT${schema === "partial-hints" ? "" : ",compartment_id INTEGER"});CREATE VIRTUAL TABLE memory_hints_fts USING fts5(hint);CREATE TABLE org_jobs(id TEXT PRIMARY KEY,kind TEXT,status TEXT${schema === "legacy" ? "" : ",params_json TEXT"});CREATE TABLE classification_assignments(target_kind TEXT,target_id TEXT,agent_id TEXT,classification_id TEXT)`,
			);
			partitionRepair(db);
			up(db);
			const installed = triggers(db);
			up(db);
			expect(triggers(db)).toEqual(installed);
			expect(installed.map((row) => row.name)).toEqual(
				schema === "partial-hints"
					? ["fts_admission_memories_fts_ad", "fts_admission_memories_fts_ai", "fts_admission_memories_fts_au"]
					: [
							"fts_admission_memories_fts_ad",
							"fts_admission_memories_fts_ai",
							"fts_admission_memories_fts_au",
							"fts_admission_memory_hints_fts_ad",
							"fts_admission_memory_hints_fts_ai",
							"fts_admission_memory_hints_fts_au",
							"fts_admission_memory_hints_fts_parent_ad",
							"fts_admission_memory_hints_fts_parent_ai",
							"fts_admission_memory_hints_fts_parent_au",
						],
			);
			db.exec("INSERT INTO memories(id,content,agent_id,visibility) VALUES('m1','alpha','alice','global')");
			if (schema !== "partial-hints")
				db.exec("INSERT INTO memory_hints(id,memory_id,agent_id,hint) VALUES('h1','m1','alice','alpha hint')");
			expect(db.query("SELECT base,count(*) n FROM fts_shard_dirty GROUP BY base ORDER BY base").all()).toEqual(
				schema === "partial-hints"
					? [{ base: "memories_fts", n: 1 }]
					: [
							{ base: "memories_fts", n: 1 },
							{ base: "memory_hints_fts", n: 1 },
						],
			);
			expect(db.query("SELECT base,agent_id,in_flight_jobs FROM fts_shard_pending ORDER BY base").all()).toEqual(
				(schema === "partial-hints" ? ["memories_fts"] : ["memories_fts", "memory_hints_fts"]).map((base) => ({
					base,
					agent_id: "alice",
					in_flight_jobs: "[]",
				})),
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
