import { initTestDbAccessor as initDbAccessor } from "../../../test-support/joined-accessor";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor } from "../../db/owner/accessor";
import { getDbOwner } from "../../db/owner/runtime";
import { vectorSearchThroughDbOwner } from "../../db/owner/recall";
import { ensureEmbeddingIndexState } from "../index/state";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { loadMemoryConfig } from "../../config/memory-config";
import { startVectorProjectionMaintenance, VECTOR_PROJECTION_MAINTENANCE_INTERVAL_MS } from "./projection-maintenance";
import { repairVectorAdmissionThroughOwner } from "./projection";

async function withMissingProjection(run: (ready: () => Promise<boolean>) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "signet-vector-maintenance-"));
	const previous = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = dir;
	try {
		mkdirSync(join(dir, "memory"));
		writeFileSync(join(dir, "agent.yaml"), "name: Maintenance\nembedding:\n  provider: none\n");
		await initDbAccessor(join(dir, "memory", "memories.db"));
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
		const ready = async () => {
			const response = await vectorSearchThroughDbOwner(await getDbOwner(), {
				reader: {
					principal: { kind: "local" },
					requestedReach: { kind: "own", agentId: "default" },
					projects: null,
					now: new Date().toISOString(),
				},
				queryEmbedding: [...vector],
				filters: {},
				currentOnly: true,
				limit: 1,
				maxScanRows: 10,
			});
			return response.completeness === "complete" && response.results.map((row) => row.id).join() === "m";
		};
		expect(await ready()).toBe(false);
		await run(ready);
	} finally {
		await closeDbAccessor();
		if (previous === undefined) delete process.env.SIGNET_PATH;
		else process.env.SIGNET_PATH = previous;
		rmSync(dir, { recursive: true, force: true });
	}
}

async function waitReady(ready: () => Promise<boolean>, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (!(await ready()) && Date.now() < deadline) await Bun.sleep(20);
	return await ready();
}

test("owner maintenance builds a missing vector projection without any classification", async () => {
	await withMissingProjection(async (ready) => {
		const handle = startVectorProjectionMaintenance(await getDbOwner(), 20);
		try {
			expect(await waitReady(ready, 20_000)).toBe(true);
			expect(
				getSyncDbAccessor().withReadDb((db) =>
					db.prepare("SELECT COUNT(*) AS n FROM org_jobs WHERE kind LIKE 'classify%'").get(),
				),
			).toEqual({ n: 0 });
		} finally {
			await handle.stop();
		}
	});
}, 60_000);

test("a ready projection pass leaves receipts unchanged, but projection work records its result", async () => {
	await withMissingProjection(async (ready) => {
		getSyncDbAccessor().withWriteTx((db) => {
			db.exec(
				"CREATE VIRTUAL TABLE IF NOT EXISTS vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[768] distance_metric=cosine)",
			);
		});
		const receipts = () =>
			getSyncDbAccessor().withReadDb((db) =>
				db.prepare("SELECT request_id FROM core_request_results WHERE op='index.project' ORDER BY request_id").all(),
			);
		const owner = await getDbOwner();
		const before = receipts();
		await repairVectorAdmissionThroughOwner(owner);
		expect(await ready()).toBe(true);
		expect(
			getSyncDbAccessor().withReadDb((db) =>
				db.prepare("SELECT projection,phase FROM vector_shard_repairs ORDER BY projection").all(),
			),
		).toEqual([
			{ projection: "vec_embeddings", phase: "ready" },
			{ projection: "vec_embeddings_staging", phase: "ready" },
		]);
		const afterWork = receipts();
		expect(afterWork.length).toBeGreaterThan(before.length);
		await repairVectorAdmissionThroughOwner(owner);
		expect(receipts()).toEqual(afterWork);
		getSyncDbAccessor().withWriteTx((db) => {
			const shard = db.prepare("SELECT active_slot FROM vector_shard_repairs WHERE projection='vec_embeddings'").get();
			if (shard?.active_slot !== 0 && shard?.active_slot !== 1) throw new Error("Missing active projection slot");
			db.exec(`DROP TABLE vec_embeddings__admission_${shard.active_slot}`);
		});
		await repairVectorAdmissionThroughOwner(owner);
		expect(await ready()).toBe(true);
		expect(receipts().length).toBeGreaterThan(afterWork.length);
	});
}, 60_000);

test("owner maintenance runs its first pass as soon as it starts, not after the interval", async () => {
	await withMissingProjection(async (ready) => {
		const handle = startVectorProjectionMaintenance(await getDbOwner(), VECTOR_PROJECTION_MAINTENANCE_INTERVAL_MS);
		try {
			expect(await waitReady(ready, VECTOR_PROJECTION_MAINTENANCE_INTERVAL_MS / 2)).toBe(true);
		} finally {
			await handle.stop();
		}
	});
}, 60_000);
