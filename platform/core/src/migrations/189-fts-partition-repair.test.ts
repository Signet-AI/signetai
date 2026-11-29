import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { up as admission } from "./188-fts-admission-shards";
import { up } from "./189-fts-partition-repair";
import { repairFtsAdmissionStepInTx, withFtsAdmissionWrites } from "../compartment-shards";

for (const partial of [false, true])
	test(`partition markers tolerate legacy and partial schemas, partial=${partial}`, () => {
		const raw = new Database(":memory:");
		try {
			if (!partial) {
				admission(raw);
				raw.exec(
					"CREATE TABLE memories(id TEXT PRIMARY KEY,content TEXT,agent_id TEXT,visibility TEXT,project TEXT,compartment_id INTEGER);CREATE VIRTUAL TABLE memories_fts USING fts5(content);INSERT INTO memories VALUES('old','alpha','alice','global',NULL,NULL)",
				);
			}
			up(raw);
			up(raw);
			expect(raw.query("SELECT count(*) n FROM fts_shard_pending").get()).toEqual({ n: partial ? 0 : 1 });
			if (!partial) {
				expect(raw.query("SELECT active_generation FROM fts_shard_repairs WHERE base='memories_fts'").get()).toEqual({
					active_generation: 1,
				});
				withFtsAdmissionWrites(raw);
				let ready = false;
				for (let i = 0; i < 20 && !ready; i++)
					ready = repairFtsAdmissionStepInTx(raw, "memories_fts", 1).phase === "ready";
				expect(ready).toBe(true);
				expect(raw.query("SELECT count(*) n FROM fts_shard_pending").get()).toEqual({ n: 0 });
				expect(raw.query("SELECT count(*) n FROM fts_shard_members").get()).toEqual({ n: 1 });
				up(raw);
				expect(raw.query("SELECT count(*) n FROM fts_shard_pending").get()).toEqual({ n: 0 });
			}
		} finally {
			raw.close();
		}
	});
