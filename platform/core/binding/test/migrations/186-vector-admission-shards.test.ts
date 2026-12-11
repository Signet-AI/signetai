import { createMigrationDb, migrationAt } from "./fixture.ts";
const up = migrationAt(186);
import { expect, test } from "bun:test";

test("vector admission migration declares only metadata on fresh and repeated runs", () => {
	const db = createMigrationDb(":memory:");
	try {
		db.migrate({ targetVersion: 185, now: new Date().toISOString() });
		const vectors = db.query("SELECT name,sql FROM sqlite_master WHERE sql LIKE '%USING vec0%' ORDER BY name").all();
		up(db);
		up(db);
		expect(db.query("SELECT phase FROM vector_shard_repairs ORDER BY projection").all()).toEqual([
			{ phase: "ready" },
			{ phase: "ready" },
		]);
		expect(db.query("SELECT name,sql FROM sqlite_master WHERE sql LIKE '%USING vec0%' ORDER BY name").all()).toEqual(
			vectors,
		);
	} finally {
		db.close();
	}
});

test("legacy admission metadata schedules bounded recall-flag repair", () => {
	const db = createMigrationDb(":memory:");
	try {
		db.migrate({ targetVersion: 185, now: new Date().toISOString() });
		db.exec(
			"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at) VALUES('legacy','legacy',X'01020304',1,'memory','missing','fixture','now')",
		);
		up(db);
		db.exec(
			"INSERT INTO vector_shard_keys(id,projection,generation,fingerprint,agent_id,visibility,in_flight_jobs) VALUES(1,'vec_embeddings',1,'legacy','default','global','[]');INSERT INTO vector_shard_members VALUES('vec_embeddings',1,'legacy',1);UPDATE vector_shard_repairs SET phase='ready',cursor='checkpoint';DROP TABLE vector_shard_recall_rows",
		);
		up(db);
		up(db);
		expect(db.query("SELECT phase,cursor FROM vector_shard_repairs WHERE projection='vec_embeddings'").get()).toEqual({
			phase: "pending",
			cursor: "checkpoint",
		});
		expect(db.query("SELECT COUNT(*) n FROM vector_shard_recall_rows").get()).toEqual({ n: 0 });
		expect(db.query("SELECT hex(vector) payload FROM embeddings").get()).toEqual({ payload: "01020304" });
	} finally {
		db.close();
	}
});

test("partial legacy stores keep their payload and repair progress", () => {
	const db = createMigrationDb(":memory:");
	try {
		db.migrate({ targetVersion: 185, now: new Date().toISOString() });
		db.exec(
			"INSERT INTO embeddings_staging(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at) VALUES('partial','partial',X'01020304',1,'memory','missing','fixture','now')",
		);
		up(db);
		db.exec(
			"UPDATE vector_shard_repairs SET cursor='saved-page' WHERE projection='vec_embeddings_staging';ALTER TABLE vector_shard_keys DROP COLUMN recall_kind;ALTER TABLE vector_shard_repairs DROP COLUMN last_generation",
		);
		up(db);
		const schema = db.query("SELECT name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
		up(db);
		expect(db.query("SELECT name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()).toEqual(
			schema,
		);
		expect(
			db.query("SELECT phase,cursor FROM vector_shard_repairs WHERE projection='vec_embeddings_staging'").get(),
		).toEqual({ phase: "pending", cursor: "saved-page" });
		expect(db.query("SELECT hex(vector) payload FROM embeddings_staging").get()).toEqual({ payload: "01020304" });
	} finally {
		db.close();
	}
});

test("legacy vector payloads remain untouched with a resumable repair marker", () => {
	const db = createMigrationDb(":memory:");
	try {
		db.migrate({ targetVersion: 185, now: new Date().toISOString() });
		db.exec(
			"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at) VALUES('legacy','legacy',X'01020304',1,'memory','missing','fixture','now')",
		);
		up(db);
		expect(db.query("SELECT phase FROM vector_shard_repairs WHERE projection='vec_embeddings'").get()).toEqual({
			phase: "pending",
		});
		db.exec("UPDATE vector_shard_repairs SET cursor='checkpoint' WHERE projection='vec_embeddings'");
		up(db);
		expect(db.query("SELECT cursor FROM vector_shard_repairs WHERE projection='vec_embeddings'").get()).toEqual({
			cursor: "checkpoint",
		});
		expect(db.query("SELECT hex(vector) payload FROM embeddings").get()).toEqual({ payload: "01020304" });
		expect(db.query("SELECT COUNT(*) n FROM vector_shard_members").get()).toEqual({ n: 0 });
	} finally {
		db.close();
	}
});
