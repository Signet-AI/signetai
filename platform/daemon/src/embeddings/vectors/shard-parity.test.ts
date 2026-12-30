import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vectorParity, type VectorParity } from "../../../../core/binding/test/vector-parity";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { type EmbeddingConfig, loadMemoryConfig } from "../../config/memory-config";
import { closeDbAccessor, getDbAccessor, type WriteDb } from "../../db/owner/accessor";
import { dbOwnerSourceNativeMemoryIndex, dbOwnerSourcePurge } from "../../db/owner/runtime";
import { resetEmbeddingCircuitBreakers } from "../../inference/embeddings/circuit-breaker";
import {
	indexObsidianSourceEmbeddingsViaOwner,
	purgeObsidianSourceEmbeddingsViaOwner,
	purgeObsidianSourceFileEmbeddingsViaOwner,
} from "../../sources/providers/obsidian/embeddings";
import { installSkillNode, uninstallSkillNode } from "../../workers/skills/graph";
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

function chunks(...entries: readonly (readonly [name: string, text: string])[]) {
	return entries.map(([name, text]) => ({ id: `${SOURCE}:note.md#${name}`, chunkText: text }));
}

async function workerIndex(entries: ReturnType<typeof chunks>): Promise<void> {
	const content = entries.map((entry) => entry.chunkText).join("\n");
	const result = await dbOwnerSourceNativeMemoryIndex(
		{
			agentId: AGENT,
			sourcePath: FILE,
			sourceHash: Bun.hash(content).toString(16),
			sourceKind: "source_obsidian_markdown",
			harness: "obsidian",
			content,
			sourceMtimeMs: 1,
			sourceId: SOURCE,
			sourceRoot: ROOT,
			sourceExternalId: "note.md",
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
