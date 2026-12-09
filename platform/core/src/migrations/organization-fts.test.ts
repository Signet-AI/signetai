import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ftsFixture as up } from "./__tests__/fts-fixture";

for (const shape of ["legacy", "partial"] as const) {
	test(`FTS admission migration preserves ${shape} evidence and authoritative indexes`, () => {
		const db = new Database(":memory:");
		try {
			db.exec(
				"CREATE TABLE memories(id TEXT PRIMARY KEY,content TEXT);INSERT INTO memories VALUES('legacy','alpha alpha status report');CREATE VIRTUAL TABLE memories_fts USING fts5(content,content='memories');INSERT INTO memories_fts(rowid,content) SELECT rowid,content FROM memories",
			);
			if (shape === "partial")
				db.exec(
					"CREATE TABLE embeddings_staging(id TEXT PRIMARY KEY,vector BLOB);INSERT INTO embeddings_staging VALUES('partial',X'01020304')",
				);
			const before = db
				.query("SELECT rowid,bm25(memories_fts) rank FROM memories_fts WHERE memories_fts MATCH 'alpha'")
				.all();
			up(db);
			expect(
				db.query("SELECT rowid,bm25(memories_fts) rank FROM memories_fts WHERE memories_fts MATCH 'alpha'").all(),
			).toEqual(before);
			expect(db.query("SELECT content FROM memories").all()).toEqual([{ content: "alpha alpha status report" }]);
			expect(db.query("SELECT phase,active_generation FROM fts_shard_repairs ORDER BY base").all()).toEqual(
				Array.from({ length: 5 }, () => ({ phase: "pending", active_generation: 0 })),
			);
			expect(db.query("SELECT name FROM sqlite_master WHERE name GLOB '*__admission_*'").all()).toEqual([]);
			db.exec(
				"UPDATE fts_shard_repairs SET phase='copying',cursor=42,last_generation=1,building_generation=1 WHERE base='memories_fts'",
			);
			up(db);
			expect(db.query("SELECT phase,cursor FROM fts_shard_repairs WHERE base='memories_fts'").get()).toEqual({
				phase: "copying",
				cursor: 42,
			});
			if (shape === "partial")
				expect(db.query("SELECT hex(vector) payload FROM embeddings_staging").get()).toEqual({ payload: "01020304" });
		} finally {
			db.close();
		}
	});
}
