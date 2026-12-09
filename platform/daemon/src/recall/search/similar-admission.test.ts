import { initJoinedDbAccessor as initDbAccessor } from "../../db/owner/test-support/joined-accessor";
import { expect, test } from "bun:test";
import { repairVectorAdmissionStepInTx } from "@signet/core";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor } from "../../db/owner/accessor";
import { executeContentRead } from "../scope/content-read-owner";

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
			for (let step = 0; step < 100; step++) {
				if (repairVectorAdmissionStepInTx(db, "vec_embeddings", "embeddings").phase === "ready") break;
				if (step === 99) throw new Error("repair did not finish");
			}
			db.exec("DELETE FROM vec_embeddings");
			const response = executeContentRead(db, {
				op: "similar",
				vector: [1, 0, 0],
				excludeId: "seed",
				limit: 5,
				scope: { organizationMode: true, reach: { kind: "own", agentId: "default" }, projects: null, compartments: [] },
			});
			expect(response).toEqual({ results: [{ id: "visible", score: 1 }], completeness: "complete" });
		});
	} finally {
		await closeDbAccessor();
		rmSync(root, { recursive: true, force: true });
	}
});
