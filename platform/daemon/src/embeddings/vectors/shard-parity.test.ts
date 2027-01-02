import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compartmentForWrite, syncEmbeddingCompartment } from "@signet/core-binding";
import { vectorParity, type VectorParity } from "../../../../core/binding/test/vector-parity";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { type EmbeddingConfig, loadMemoryConfig } from "../../config/memory-config";
import {
	closeDbAccessor,
	getDbAccessor,
	VEC_EMBEDDING_POST_READY_BUDGET_MS,
	type WriteDb,
} from "../../db/owner/accessor";
import {
	closeDbOwner,
	dbOwnerSourceNativeMemoryIndex,
	dbOwnerSourcePurge,
	getDbOwner,
	startDbOwner,
} from "../../db/owner/runtime";
import { resetEmbeddingCircuitBreakers } from "../../inference/embeddings/circuit-breaker";
import {
	indexObsidianSourceEmbeddingsViaOwner,
	purgeObsidianSourceEmbeddingsViaOwner,
	purgeObsidianSourceFileEmbeddingsViaOwner,
} from "../../sources/providers/obsidian/embeddings";
import { installSkillNode, uninstallSkillNode } from "../../workers/skills/graph";
import { startEmbeddingIndexMigration } from "../index/migration";
import { ensureEmbeddingIndexState } from "../index/state";

const AGENT = "classified-agent";
const SOURCE = "obsidian:parity";
const ROOT = "/vault";
const FILE = "/vault/note.md";
const vector = Array.from({ length: 768 }, (_, index) => (index === 0 ? 1 : 0));
let directory = "";
let provider: ReturnType<typeof Bun.serve>;
let config: EmbeddingConfig;

async function write<T>(run: (db: WriteDb) => T): Promise<T> {
	return await getDbAccessor().withWriteTxAsync(run);
}

async function parity(): Promise<VectorParity> {
	return await getDbAccessor().withReadDbAsync((db) => vectorParity(db));
}

const intact = (rows: number): VectorParity => ({ rows, classified: rows, missing: [], orphaned: [] });

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "shard-parity-"));
	mkdirSync(join(directory, "data"), { recursive: true });
	provider = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => Response.json({ data: [{ embedding: vector }] }),
	});
	config = {
		provider: "openai",
		model: "parity",
		dimensions: 768,
		base_url: `http://127.0.0.1:${provider.port}/v1`,
		api_key: "test",
	};
	await initTestDbAccessor(join(directory, "data", "signet.db"));
	await write((db) => {
		db.exec("DELETE FROM embedding_index_state");
		ensureEmbeddingIndexState(db, config);
		db.exec("INSERT INTO classifications(id,name) VALUES('cls_parity','Parity')");
		db.prepare("INSERT INTO classification_assignments VALUES('agent',?,?,'cls_parity',NULL,'now')").run(AGENT, AGENT);
	});
});

afterEach(async () => {
	resetEmbeddingCircuitBreakers();
	await closeDbAccessor();
	provider.stop(true);
	rmSync(directory, { recursive: true, force: true });
});

function fileChunks(file: string, ...entries: readonly (readonly [name: string, text: string])[]) {
	return entries.map(([name, text]) => ({ id: `${SOURCE}:${file}#${name}`, chunkText: text }));
}

function chunks(...entries: readonly (readonly [name: string, text: string])[]) {
	return fileChunks("note.md", ...entries);
}

async function workerIndex(entries: ReturnType<typeof chunks>, file = "note.md"): Promise<void> {
	const content = entries.map((entry) => entry.chunkText).join("\n");
	const result = await dbOwnerSourceNativeMemoryIndex(
		{
			agentId: AGENT,
			sourcePath: `${ROOT}/${file}`,
			sourceHash: Bun.hash(content).toString(16),
			sourceKind: "source_obsidian_markdown",
			harness: "obsidian",
			content,
			sourceMtimeMs: 1,
			sourceId: SOURCE,
			sourceRoot: ROOT,
			sourceExternalId: file,
			sourceParentPath: "",
			sourceMetaJson: null,
			displayName: "Parity",
			embedding: { config, chunks: entries },
		},
		{ operation: "test.worker-index" },
	);
	expect(result.embeddingProviderUnavailable).toBe(false);
}

async function ownerIndex(entries: ReturnType<typeof chunks>): Promise<void> {
	const result = await indexObsidianSourceEmbeddingsViaOwner({
		agentId: AGENT,
		sourceId: SOURCE,
		root: ROOT,
		filePath: FILE,
		content: "",
		chunks: entries.map((entry) => ({
			...entry,
			text: entry.chunkText,
			heading: "",
			headingPath: "",
			startLine: 1,
			endLine: 1,
		})),
		embeddingConfig: config,
		fetchEmbedding: async () => [...vector],
	});
	expect(result.providerUnavailable).toBe(false);
}

for (const [name, index] of [
	["worker-owned", workerIndex],
	["daemon-owned", ownerIndex],
] as const)
	test(`${name} source indexing inserts, replaces and drops chunks with their shard entries`, async () => {
		await index(chunks(["a", "first"], ["b", "second"]));
		expect(await parity()).toEqual(intact(2));
		await index(chunks(["a", "first edited"], ["b", "second"]));
		expect(await parity()).toEqual(intact(2));
		await index(chunks(["a", "first edited"]));
		expect(await parity()).toEqual(intact(1));
	}, 30_000);

test("worker reindex prunes only chunks of the exact file", async () => {
	await workerIndex(fileChunks("aXb.md", ["a", "wildcard neighbor"]), "aXb.md");
	await workerIndex(fileChunks("A_b.md", ["a", "case neighbor"]), "A_b.md");
	await workerIndex(fileChunks("a_b.md", ["a", "current"], ["b", "obsolete"]), "a_b.md");
	await workerIndex(fileChunks("a_b.md", ["a", "current"]), "a_b.md");
	expect(
		await getDbAccessor().withReadDbAsync((db) =>
			db.prepare("SELECT source_id FROM embeddings WHERE source_type = 'source_chunk' ORDER BY source_id").all(),
		),
	).toEqual([
		{ source_id: `${SOURCE}:A_b.md#a` },
		{ source_id: `${SOURCE}:aXb.md#a` },
		{ source_id: `${SOURCE}:a_b.md#a` },
	]);
	expect(await parity()).toEqual(intact(3));
}, 30_000);

test("worker rolls back the vector removal when deleting a stale chunk fails", async () => {
	await workerIndex(chunks(["a", "current"], ["b", "obsolete"]));
	await write((db) => {
		db.exec(`CREATE TRIGGER reject_test_chunk DELETE ON embeddings
		 WHEN OLD.source_id LIKE '%#b' BEGIN SELECT RAISE(ABORT, 'test stale chunk refusal'); END`);
	});
	await expect(workerIndex(chunks(["a", "current"]))).rejects.toThrow("test stale chunk refusal");
	expect(await parity()).toEqual(intact(2));
	await write((db) => db.exec("DROP TRIGGER reject_test_chunk"));
	await workerIndex(chunks(["a", "current"]));
	expect(await parity()).toEqual(intact(1));
}, 30_000);

for (const [name, purge] of [
	[
		"file",
		() => purgeObsidianSourceFileEmbeddingsViaOwner({ sourceId: SOURCE, agentId: AGENT, root: ROOT, filePath: FILE }),
	],
	["source", () => purgeObsidianSourceEmbeddingsViaOwner({ sourceId: SOURCE, agentId: AGENT })],
	["owned rows", () => dbOwnerSourcePurge({ sourceId: SOURCE, agentId: AGENT }, { operation: "test.source-purge" })],
] as const)
	test(`${name} purge removes chunks with their shard entries`, async () => {
		await ownerIndex(chunks(["a", "first"], ["b", "second"]));
		expect(await parity()).toEqual(intact(2));
		await purge();
		expect(await parity()).toEqual(intact(0));
	}, 30_000);

test("skill install, reinstall and uninstall keep the skill vector in its shard", async () => {
	const pipeline = loadMemoryConfig(directory).pipelineV2;
	const install = (description: string) =>
		installSkillNode(
			{
				agentId: AGENT,
				frontmatter: { name: "parity-skill", description },
				body: "",
				source: "reconciler",
				fsPath: "/skills/parity.md",
			},
			getDbAccessor(),
			pipeline,
			config,
			async () => [...vector],
		);
	expect((await install("first")).embeddingCreated).toBe(true);
	expect(await parity()).toEqual(intact(1));
	expect((await install("second")).embeddingCreated).toBe(true);
	expect(await parity()).toEqual(intact(1));
	await uninstallSkillNode({ agentId: AGENT, skillName: "parity-skill" }, getDbAccessor());
	expect(await parity()).toEqual(intact(0));
}, 30_000);

async function seedMemory(id: string, deleted: boolean): Promise<void> {
	await write((db) => {
		const compartment = compartmentForWrite(db, { agentId: AGENT });
		db.prepare(
			"INSERT INTO memories(id,content,content_hash,agent_id,compartment_id,is_deleted,created_at,updated_at) VALUES(?1,?1,?1,?2,?3,?4,'now','now')",
		).run(id, AGENT, compartment, deleted ? 1 : 0);
		db.prepare(
			"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id,compartment_id) VALUES(?1,?1,?2,768,'memory',?1,?1,'now',?3,?4)",
		).run(id, new Float32Array(vector), AGENT, compartment);
		syncEmbeddingCompartment(db, "embeddings", id, "vec_embeddings");
	});
}

test("orphan repair removes a dead memory vector from its shard", async () => {
	await seedMemory("live", false);
	await seedMemory("dead", true);
	expect(await parity()).toEqual(intact(2));
	const owner = await getDbOwner();
	await owner.submit(
		{
			kind: "vector_repair",
			input: {
				operation: "clean-orphans",
				agentId: AGENT,
				checkpointId: "parity",
				batchSize: 10,
				maxVectorBytes: 1_000_000,
				audit: { action: "clean", actor: "test", reason: "test", actorType: "operator", requestId: "parity" },
			},
		},
		{ operation: "test.clean-orphans", lane: "maintenance", deadlineMs: 5_000 },
	).result;
	expect(await parity()).toEqual(intact(1));
}, 30_000);

test("abandoning a staged index drops its vectors with its rows", async () => {
	await seedMemory("live", false);
	const owner = await getDbOwner();
	const start = (configured: EmbeddingConfig) =>
		startEmbeddingIndexMigration({
			accessor: getDbAccessor(),
			owner,
			configured,
			fetchEmbedding: async () => null,
			checkProvider: async () => ({ available: false }),
			pollMs: 60_000,
			batchSize: 10,
		});
	const migration = await start({ ...config, model: "next" });
	expect(migration).not.toBeNull();
	await migration?.stop();
	await write((db) => {
		db.exec(
			"INSERT INTO embeddings_staging(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id,compartment_id) SELECT id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id,compartment_id FROM embeddings",
		);
		syncEmbeddingCompartment(db, "embeddings_staging", "live", "vec_embeddings_staging");
	});
	expect(await parity()).toEqual(intact(2));
	expect(await start(config)).toBeNull();
	expect(await parity()).toEqual(intact(1));
}, 30_000);

test("startup clears shard entries whose embedding row is already gone", async () => {
	await seedMemory("live", false);
	await seedMemory("gone", false);
	await write((db) => db.prepare("DELETE FROM embeddings WHERE id='gone'").run());
	expect((await parity()).orphaned).toHaveLength(1);
	await closeDbAccessor();
	await closeDbOwner();
	const path = join(directory, "data", "signet.db");
	const owner = await startDbOwner(path);
	expect((await owner.initialize(directory)).pendingVecBackfill).toBe(true);
	await owner.submit(
		{ kind: "vector_backfill", expectedDimensions: 768, maxBatches: 1, batchSize: 10, afterId: "", budgetMs: 500 },
		{ operation: "test.vector-backfill", lane: "maintenance", deadlineMs: VEC_EMBEDDING_POST_READY_BUDGET_MS },
	).result;
	await initTestDbAccessor(path);
	expect(await parity()).toEqual(intact(1));
}, 30_000);
