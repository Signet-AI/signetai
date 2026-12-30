import "../../support/connector-safety.js";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OrgDaemon } from "./daemon";
import { request } from "./http";

test("document deletion removes exclusive linked chunks despite legacy project and author drift", async () => {
	const daemon = await OrgDaemon.create(async ({ workspace }) => {
		const config = join(workspace, "agent.yaml");
		await writeFile(config, (await readFile(config, "utf8")).replace("mode: team", "mode: local"));
		const db = new Database(join(workspace, "data/signet.db"));
		try {
			db.exec(`INSERT INTO documents(id, source_type, status, agent_id, project, author_user_id, created_at, updated_at)
				VALUES ('delete-doc','text','completed','default','alpha','document-author','2026-01-01','2026-01-01'),
				       ('other-doc','text','completed','default','alpha','document-author','2026-01-01','2026-01-01');
				INSERT INTO memories(id, content, source_type, source_id, type, agent_id, project, author_user_id, visibility, created_at, updated_at)
				VALUES ('same','same','document','delete-doc','document_chunk','default','alpha','document-author','private','2026-01-01','2026-01-01'),
				       ('nulls','nulls','document','delete-doc','document_chunk','default',NULL,NULL,'private','2026-01-01','2026-01-01'),
				       ('drift','drift','document','delete-doc','document_chunk','default','beta','other-author','private','2026-01-01','2026-01-01'),
				       ('shared','shared','document','delete-doc','document_chunk','default','alpha','document-author','private','2026-01-01','2026-01-01');
				INSERT INTO document_memories(document_id,memory_id,chunk_index) VALUES
				('delete-doc','same',0),('delete-doc','nulls',1),('delete-doc','drift',2),('delete-doc','shared',3),('other-doc','shared',0);`);
		} finally {
			db.close();
		}
	});
	try {
		const deleted = await request(daemon.origin, "/api/documents/delete-doc?reason=cleanup", {}, "DELETE");
		expect(deleted.status).toBe(200);
		await daemon.stop();
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			expect(db.query("SELECT id,is_deleted FROM memories ORDER BY id").all()).toEqual([
				{ id: "drift", is_deleted: 1 },
				{ id: "nulls", is_deleted: 1 },
				{ id: "same", is_deleted: 1 },
				{ id: "shared", is_deleted: 0 },
			]);
			expect(db.query("SELECT memory_id FROM memory_history WHERE event='deleted' ORDER BY memory_id").all()).toEqual([
				{ memory_id: "drift" },
				{ memory_id: "nulls" },
				{ memory_id: "same" },
			]);
		} finally {
			db.close();
		}
		expect(deleted.body).toEqual({ deleted: true, memoriesRemoved: 3 });
	} finally {
		await daemon.dispose();
	}
}, 60_000);
