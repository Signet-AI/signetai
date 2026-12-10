import { expect, test } from "bun:test";
import { createMigrationDb } from "./fixture.ts";

const guidance =
	"\n\nYour data is safe — the failed migration was rolled back.\nPlease report this at https://github.com/Signet-AI/signetai/issues\nwith the error message above and your signetai version.";

for (const fixture of [
	{
		version: 180,
		name: "hook-transcript-uploads",
		detail: "no such column: updated_at",
		seed: "CREATE TABLE hook_transcript_uploads(block INTEGER)",
	},
	{
		version: 183,
		name: "legacy-child-scope",
		detail: "no such column: id",
		seed: `DROP TABLE IF EXISTS vec_embeddings; CREATE TABLE vec_embeddings(rowid INTEGER PRIMARY KEY,embedding BLOB);
			INSERT INTO classifications(id,name) VALUES('cls_private','Private');
			INSERT INTO compartments(id,key) VALUES(7,'cls_private');
			INSERT INTO compartment_members VALUES(7,'cls_private');
			INSERT INTO memories(id,content,agent_id,compartment_id,created_at,updated_at) VALUES('parent','Evidence','default',7,'now','now');
			INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at) VALUES('child','hash',X'0000803f',1,'memory','parent','Evidence','now');`,
	},
] as const) {
	test(`migration ${fixture.version} preserves the exact TypeScript failure message`, () => {
		const db = createMigrationDb();
		try {
			db.migrate({ targetVersion: fixture.version - 1, now: "now" });
			if (fixture.version === 183) {
				for (const row of db
					.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name='embeddings'")
					.all())
					db.exec(`DROP TRIGGER "${row.name.replaceAll('"', '""')}"`);
			}
			db.exec(fixture.seed);
			expect(() => db.migrate({ targetVersion: fixture.version, now: "now" })).toThrow(
				new Error(`Migration ${fixture.version} (${fixture.name}) failed: ${fixture.detail}${guidance}`),
			);
			expect(db.prepare("SELECT version FROM schema_migrations WHERE version=?").get(fixture.version)).toBeNull();
		} finally {
			db.close();
		}
	});
}
