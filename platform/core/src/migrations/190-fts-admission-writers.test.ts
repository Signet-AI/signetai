import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { inFlightClassificationJobsSql } from "../read-scope";
import { up } from "./190-fts-admission-writers";

const indexes = (db: Database) =>
	db
		.query<{ name: string }, []>(
			"SELECT name FROM sqlite_master WHERE type='index' AND name='idx_org_jobs_classification_target'",
		)
		.all()
		.map((row) => row.name);

for (const schema of ["none", "legacy", "malformed"] as const)
	test(`the classification target index tolerates ${schema} job schemas`, () => {
		const db = new Database(":memory:");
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
