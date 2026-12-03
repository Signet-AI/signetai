import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vectorAdmissionProjectionReady } from "@signet/core";
import { closeDbAccessor, initDbAccessor } from "../../db/owner/accessor";
import { getDbOwner } from "../../db/owner/runtime";
import { ensureEmbeddingIndexState } from "../index/state";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { loadMemoryConfig } from "../../config/memory-config";
import { startVectorProjectionMaintenance } from "./projection-maintenance";

test("owner maintenance builds a missing vector projection without any classification", async () => {
	const dir = mkdtempSync(join(tmpdir(), "signet-vector-maintenance-"));
	const previous = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = dir;
	try {
		mkdirSync(join(dir, "memory"));
		writeFileSync(join(dir, "agent.yaml"), "name: Maintenance\nembedding:\n  provider: none\n");
		initDbAccessor(join(dir, "memory", "memories.db"));
		const config = loadMemoryConfig(dir);
		const vector = new Float32Array(Array.from({ length: config.embedding.dimensions }, (_, i) => (i === 0 ? 1 : 0)));
		getSyncDbAccessor().withWriteTx((db) => {
			ensureEmbeddingIndexState(db, config.embedding);
			db.prepare(
				"INSERT INTO memories(id,content,type,agent_id,created_at,updated_at,updated_by,importance) VALUES ('m','fixture','fact','default','now','now','test',0.5)",
			).run();
			db.prepare(
				"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id) VALUES ('e','hash',?,?,'memory','m','fixture','now','default')",
			).run(vector, vector.length);
			db.prepare("INSERT INTO vec_embeddings(id,embedding) VALUES ('e',?)").run(vector);
		});
		const ready = () =>
			getSyncDbAccessor().withReadDb((db) => vectorAdmissionProjectionReady(db, "vec_embeddings", "embeddings"));
		expect(ready()).toBe(false);
		const handle = startVectorProjectionMaintenance(await getDbOwner(), 20);
		try {
			const deadline = Date.now() + 20_000;
			while (!ready() && Date.now() < deadline) await Bun.sleep(20);
			expect(ready()).toBe(true);
			expect(
				getSyncDbAccessor().withReadDb((db) =>
					db.prepare("SELECT COUNT(*) AS n FROM org_jobs WHERE kind LIKE 'classify%'").get(),
				),
			).toEqual({ n: 0 });
		} finally {
			await handle.stop();
		}
	} finally {
		await closeDbAccessor();
		if (previous === undefined) delete process.env.SIGNET_PATH;
		else process.env.SIGNET_PATH = previous;
		rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);
