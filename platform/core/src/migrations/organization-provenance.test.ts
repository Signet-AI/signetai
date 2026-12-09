import { backfillColdProvenance } from "./organization-backfill";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { MIGRATIONS } from "./index";

test("cold copies inherit provenance on upgrade and remain restart safe", () => {
	const db = new Database(":memory:");
	try {
		for (const migration of MIGRATIONS.filter((entry) => entry.version <= 176)) migration.up(db);
		db.exec(
			"INSERT INTO memories(id,agent_id,author_user_id,content,created_at,updated_at) VALUES('memory','owner','departed','secret','now','now')",
		);
		db.prepare(
			"INSERT INTO memories_cold(archive_id,memory_id,agent_id,content,original_created_at,archived_at,original_row_json) VALUES('copy','memory','owner','secret','now','now',?)",
		).run(JSON.stringify({ id: "memory", agent_id: "owner", author_user_id: "departed", compartment_id: null }));
		backfillColdProvenance(db);
		expect(db.query("SELECT agent_id,author_user_id,compartment_id FROM memories_cold").get()).toEqual({
			agent_id: "owner",
			author_user_id: "departed",
			compartment_id: null,
		});
		const migration = MIGRATIONS.find((entry) => entry.version === 176);
		if (!migration) throw new Error("Organization migration missing");
		backfillColdProvenance(db);
		expect(db.query("SELECT COUNT(*) AS n FROM memories_cold").get()).toEqual({ n: 1 });
	} finally {
		db.close();
	}
});
