import { ownerVectorStep } from "../../embeddings/vectors/test-support/vector-fixture.test";
import { initTestDbAccessor as initDbAccessor } from "../../../test-support/joined-accessor";
import { expect, test } from "bun:test";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor } from "../../db/owner/accessor";
import { getDbOwner } from "../../db/owner/runtime";
import { ownerContentRead } from "../scope/content-read";
import { legacyReader } from "../../../test-support/reader-scope";

test("similar reads the admission projection even when the legacy projection is empty", async () => {
	const root = mkdtempSync(join(tmpdir(), "similar-admission-"));
	try {
		mkdirSync(join(root, "memory"));
		await initDbAccessor(join(root, "memory", "memories.db"));
		getSyncDbAccessor().withWriteTx((db) => {
			db.exec(
				"DELETE FROM embedding_index_state;DROP TABLE vec_embeddings;CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
			);
			db.exec(
				"INSERT INTO memories(id,content,agent_id,type,created_at,updated_at) VALUES('visible','visible','default','fact','2026','2026')",
			);
			db.prepare(
				"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id) VALUES('visible','visible',?,3,'memory','visible','visible','2026','default')",
			).run(new Float32Array([1, 0, 0]));
			db.prepare("INSERT INTO vec_embeddings(id,embedding) VALUES('visible',?)").run(new Float32Array([1, 0, 0]));
		});
		for (let step = 0; step < 100; step++) {
			if ((await ownerVectorStep()).phase === "ready") break;
			if (step === 99) throw new Error("repair did not finish");
		}
		getSyncDbAccessor().withWriteTx((db) => {
			db.exec("DELETE FROM vec_embeddings");
		});
		const response = await ownerContentRead(
			await getDbOwner(),
			legacyReader({ kind: "own", agentId: "default" }),
			{ op: "similar", vector: [1, 0, 0], excludeId: "seed", limit: 5, type: null },
			{ operation: "test.similar-admission", lane: "read", deadlineMs: 5000 },
		);
		expect(response.result).toEqual({ results: [{ id: "visible", score: 1 }], completeness: "complete" });
	} finally {
		await closeDbAccessor();
		rmSync(root, { recursive: true, force: true });
	}
});
