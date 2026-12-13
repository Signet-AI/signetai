import { expect, test } from "bun:test";
import { openConnection } from "@signet/core-binding";
import { detachHookUploadSessionBatchInTx, purgeHookUploadSessionBatchInTx } from "./owner";

test("upload detachment and byte cleanup remain bounded across metadata batches", () => {
	const db = openConnection(":memory:", { networkFilesystem: false, now: new Date().toISOString() });
	const sha = "a".repeat(64);
	try {
		for (let i = 0; i < 33; i++) {
			const id = `upload-${i}`;
			const key = i % 2 === 0 ? "x" : "session:x";
			db.prepare(
				"INSERT INTO hook_transcript_uploads (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,base_offset,storage_state) VALUES (?,'agent-a','alice','connector_key','key-a','codex',?,?,?,'consumed')",
			).run(id, key, sha, i);
			db.prepare(
				"INSERT INTO hook_transcript_receipts (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,size_bytes,result_json) VALUES (?,'agent-a','alice','connector_key','key-a','codex',?,?,1,'{}')",
			).run(id, key, sha);
			db.prepare(
				"INSERT INTO hook_transcript_chunks (agent_id,file_id,generation,byte_offset,checksum,content) VALUES ('agent-a',?,0,0,?,?)",
			).run(id, sha, Buffer.from("x"));
		}
		for (const [key, id] of [
			["x", "upload-32"],
			["session:x", "upload-31"],
		])
			db.prepare(
				"INSERT INTO hook_transcript_heads (agent_id,session_key,principal_id,harness,upload_id,size_bytes,sha256) VALUES ('agent-a',?,'alice','codex',?,1,?)",
			).run(key, id, sha);
		expect(db.transaction(() => detachHookUploadSessionBatchInTx(db, "agent-a", "session:x"))()).toMatchObject({
			pending: true,
			removed: 32,
		});
		for (const table of ["hook_transcript_uploads", "hook_transcript_receipts"])
			expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 17 });
		expect(db.prepare("SELECT session_key FROM hook_transcript_heads ORDER BY session_key").all()).toEqual([
			{ session_key: "session:x" },
			{ session_key: "x" },
		]);
		expect(db.transaction(() => detachHookUploadSessionBatchInTx(db, "agent-a", "session:x"))()).toMatchObject({
			pending: true,
			removed: 32,
		});
		expect(db.transaction(() => detachHookUploadSessionBatchInTx(db, "agent-a", "x"))()).toEqual({
			pending: false,
			removed: 4,
		});
		expect(db.prepare("SELECT session_key FROM hook_transcript_heads").all()).toEqual([]);
		expect(purgeHookUploadSessionBatchInTx(db, "agent-a", "x")).toEqual({ pending: true, removed: 16 });
		expect(db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_chunks").get()).toEqual({ count: 17 });
		for (let i = 0; i < 10; i++) {
			if (!purgeHookUploadSessionBatchInTx(db, "agent-a", "x").pending) break;
		}
		expect(db.prepare("SELECT file_id FROM hook_transcript_chunks").all()).toEqual([]);
		expect(db.prepare("SELECT id FROM session_transcript_deleted_sources").all()).toEqual([]);
	} finally {
		db.close();
	}
});
