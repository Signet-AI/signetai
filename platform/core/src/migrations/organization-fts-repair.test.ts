import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ftsFixture as admission } from "./__tests__/fts-fixture";
import { ftsPartitionFixture as up } from "./__tests__/fts-fixture";
import {
	hasPendingFtsAdmissionRepair,
	repairFtsAdmissionStepInTx,
	withFtsAdmissionWrites,
} from "../compartment-shards";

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
test("a partial hint schema waits for its parent before enrollment", () => {
	const raw = new Database(":memory:");
	try {
		admission(raw);
		raw.exec(
			"CREATE TABLE memory_hints(id TEXT,memory_id TEXT,agent_id TEXT,hint TEXT,compartment_id INTEGER);CREATE VIRTUAL TABLE memory_hints_fts USING fts5(hint)",
		);
		expect(() => up(raw)).not.toThrow();
		expect(() => up(raw)).not.toThrow();
		expect(raw.query("SELECT source_root FROM fts_shard_repairs WHERE base='memory_hints_fts'").get()).toEqual({
			source_root: null,
		});
		const db = withFtsAdmissionWrites(raw);
		expect(hasPendingFtsAdmissionRepair(db, "memory_hints_fts")).toBe(false);
	} finally {
		raw.close();
	}
});
test("opening a v188 writer before upgrade does not consume legacy pending rows", () => {
	const raw = new Database(":memory:");
	try {
		admission(raw);
		raw.exec(
			"CREATE TABLE memories(id TEXT PRIMARY KEY,content TEXT,agent_id TEXT,visibility TEXT,project TEXT,compartment_id INTEGER);CREATE VIRTUAL TABLE memories_fts USING fts5(content);INSERT INTO memories VALUES('old','alpha','alice','global',NULL,NULL)",
		);
		const early = withFtsAdmissionWrites(raw);
		up(early);
		const db = withFtsAdmissionWrites(early);
		let ready = false;
		for (let i = 0; i < 20 && !ready; i++) ready = repairFtsAdmissionStepInTx(db, "memories_fts", 1).phase === "ready";
		expect(ready).toBe(true);
		expect(raw.query("SELECT count(*) n FROM fts_shard_pending").get()).toEqual({ n: 0 });
		expect(raw.query("SELECT count(*) n FROM fts_shard_members").get()).toEqual({ n: 1 });
	} finally {
		raw.close();
	}
});
