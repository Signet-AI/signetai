import { createMigrationDb, migrationAt } from "./fixture.ts";
const admission = migrationAt(188);
const up = migrationAt(189);
import { expect, test } from "bun:test";

import {
	hasPendingFtsAdmissionRepair,
	repairFtsAdmissionStepInTx,
	withFtsAdmissionWrites,
} from "../../../src/compartment-shards";

for (const partial of [false, true])
	test(`partition markers tolerate legacy and partial schemas, partial=${partial}`, () => {
		const raw = createMigrationDb(":memory:");
		try {
			if (!partial) {
				admission(raw);
				raw.exec(
					"INSERT INTO memories(id,content,agent_id,visibility,project,compartment_id,created_at,updated_at) VALUES('old','alpha','alice','global',NULL,NULL,'now','now')",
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
test("a partial hint upgrade restores its parent before enrollment", () => {
	const raw = createMigrationDb(":memory:");
	try {
		raw.exec(
			"CREATE TABLE memory_hints(id TEXT,memory_id TEXT,agent_id TEXT,hint TEXT,compartment_id INTEGER);CREATE VIRTUAL TABLE memory_hints_fts USING fts5(hint,content='memory_hints',content_rowid='rowid')",
		);
		expect(() => up(raw)).not.toThrow();
		expect(() => up(raw)).not.toThrow();
		expect(raw.query("SELECT name FROM sqlite_schema WHERE type='table' AND name='memories'").get()).toEqual({
			name: "memories",
		});
		const source = raw
			.query("SELECT rootpage AS source_root FROM sqlite_schema WHERE type='table' AND name='memory_hints'")
			.get();
		expect(source).not.toBeNull();
		expect(raw.query("SELECT source_root FROM fts_shard_repairs WHERE base='memory_hints_fts'").get()).toEqual(source);
		const db = withFtsAdmissionWrites(raw);
		for (let i = 0; i < 20 && hasPendingFtsAdmissionRepair(db, "memory_hints_fts"); i++) {
			repairFtsAdmissionStepInTx(db, "memory_hints_fts");
		}
		expect(hasPendingFtsAdmissionRepair(db, "memory_hints_fts")).toBe(false);
	} finally {
		raw.close();
	}
});
test("opening a v188 writer before upgrade does not consume legacy pending rows", () => {
	const raw = createMigrationDb(":memory:");
	try {
		admission(raw);
		raw.exec(
			"INSERT INTO memories(id,content,agent_id,visibility,project,compartment_id,created_at,updated_at) VALUES('old','alpha','alice','global',NULL,NULL,'now','now')",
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
