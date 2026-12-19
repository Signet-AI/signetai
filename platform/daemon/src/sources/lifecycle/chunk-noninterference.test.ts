import { ownerVectorStep } from "../../embeddings/vectors/test-support/vector-fixture.test";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { expect, test } from "bun:test";
import { compartmentFor } from "@signet/core";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor } from "../../db/owner/accessor";
import { ensureEmbeddingIndexState } from "../../embeddings/index/state";
import { loadMemoryConfig, type ResolvedMemoryConfig } from "../../config/memory-config";
import { getDbOwner } from "../../db/owner/runtime";
import { repairFtsAdmissionThroughOwner } from "../../embeddings/vectors/projection";
import { hybridRecallThroughDbOwner } from "../../db/owner/recall";
import { buildSourceChunkVectorHits } from "../../recall/search/memory-search";
import { resolveReadScope, type ReadScope } from "../../recall/scope/read-scope";
import { sessionPrincipal } from "../../../test-support/reader-scope";

async function withSourceFixture<Result>(
	hidden: number,
	classified: boolean,
	read: (query: Float32Array, config: ResolvedMemoryConfig, scope: ReadScope) => Promise<Result>,
) {
	const dir = mkdtempSync(join(tmpdir(), "source-noninterference-"));
	const previous = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = dir;
	try {
		mkdirSync(join(dir, "memory"));
		writeFileSync(join(dir, "agent.yaml"), "name: Source\nembedding:\n  provider: none\n");
		await initTestDbAccessor(join(dir, "memory", "memories.db"));
		const config = loadMemoryConfig(dir);
		const dims = config.embedding.dimensions;
		const query = new Float32Array(dims);
		query[0] = 1;
		const alice = sessionPrincipal("alice");
		getSyncDbAccessor().withWriteTx((db) => {
			ensureEmbeddingIndexState(db, config.embedding);
			db.exec(
				"INSERT INTO agents(id,name,kind,owner_user_id,created_at,updated_at) VALUES('alice-agent','Alice','personal','alice','now','now'),('bob-agent','Bob','personal',NULL,'now','now')",
			);
			db.exec("INSERT INTO classifications(id,name) VALUES('cls_private','Private')");
			const compartment = compartmentFor(db, ["cls_private"]);
			const insert = db.prepare(
				"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id,compartment_id) VALUES (?,?,?,?,'source_chunk',?,?,'2026-11-25T12:00:00.000Z',?,?)",
			);
			const projection = db.prepare("INSERT INTO vec_embeddings(id,embedding) VALUES (?,?)");
			for (let i = 0; i < hidden + 3; i++) {
				const visible = i < 3;
				const id = visible ? `vis${i}` : `hid${i}`;
				const vector = new Float32Array(dims);
				vector[0] = visible ? 0.3 : 1;
				vector[visible ? i + 1 : 1] = visible ? 1 : 0.001 * i;
				insert.run(
					id,
					id,
					vector,
					dims,
					`src-${id}`,
					`path: a.md\nbody ${id}`,
					visible || classified ? "alice-agent" : "bob-agent",
					!visible && classified ? compartment : null,
				);
				projection.run(id, vector);
			}
		});
		for (let step = 0; step < 1000; step++) {
			if ((await ownerVectorStep()).phase === "ready") break;
			if (step === 999) throw new Error("repair did not finish");
		}
		await repairFtsAdmissionThroughOwner(await getDbOwner());
		const scope = await resolveReadScope({ reach: { kind: "own", agentId: "alice-agent" }, projects: null }, alice);
		return await read(query, config, scope);
	} finally {
		await closeDbAccessor();
		if (previous === undefined) delete process.env.SIGNET_PATH;
		else process.env.SIGNET_PATH = previous;
		rmSync(dir, { recursive: true, force: true });
	}
}

async function observe(hidden: number, classified = false) {
	return await withSourceFixture(hidden, classified, (query, config, scope) =>
		buildSourceChunkVectorHits(query, new Set(), 10, "alice-agent", config.embedding, undefined, undefined, scope),
	);
}

test("source vector recall works through the recall worker's inline owner", async () => {
	const response = await withSourceFixture(100, false, async (query, config, scope) =>
		hybridRecallThroughDbOwner(
			await getDbOwner(),
			{ query: "source body", agentId: "alice-agent", readScope: scope, trackRecallAccess: false, limit: 10 },
			config,
			{ queryEmbedding: [...query] },
		),
	);
	expect(response.results.map((row) => row.source_id).sort()).toEqual(["src-vis0", "src-vis1", "src-vis2"]);
});

test("hidden source vectors cannot change hits, completeness, or admitted work", async () => {
	const baseline = await observe(0);
	expect(baseline.hits.map((hit) => hit.embeddingId)).toEqual(["vis0", "vis1", "vis2"]);
	for (const classified of [false, true])
		for (const hidden of [100, 600]) expect(await observe(hidden, classified)).toEqual(baseline);
}, 120000);
