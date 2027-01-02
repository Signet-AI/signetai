import { prepareVectorFixtureFile } from "../../embeddings/vectors/test-support/vector-fixture.test";
import { afterAll, beforeAll, afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { isolationCall, isolationCommand, maintenanceCall, migrate, open } from "@signet/core-binding";
import { syncEmbeddingCompartment } from "@signet/core";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor, getDbAccessor, initDbAccessor, initDbAccessorLite } from "./accessor";
import { createDbOwnerClient } from "./client";
import { ownerReadAll, ownerRun } from "./sql";
import { vectorSearchThroughDbOwner, hybridRecallThroughDbOwner } from "./recall";
import { getDbRecallOwner, registerDbOwnerClient, registerInlineIsolationCommand } from "./runtime";
import { type ResolvedMemoryConfig, loadMemoryConfig } from "../../config/memory-config";
import { hybridRecall, type RecallResponse } from "../../recall/search/memory-search";
import { localTestReadScope } from "../../recall/scope/test-support/local-read-scope";
import { scopeReader } from "../../recall/scope/read-scope";
import { localReaderScope } from "../../../test-support/reader-scope";
import { setActiveTelemetry } from "../../telemetry/usage/telemetry";
import { z } from "zod";

const ownerVectorFixture = new Float32Array(768);
ownerVectorFixture[0] = 1;

const templateDirectory = mkdtempSync(join(tmpdir(), "recall-owner-schema-"));
const templateDatabase = join(templateDirectory, "schema.db");
beforeAll(() => {
	migrate(templateDatabase, { networkFilesystem: false, now: new Date().toISOString() });
});
afterAll(() => {
	rmSync(templateDirectory, { recursive: true, force: true });
});

let directory: string | null = null;
let previousSignetPath: string | undefined;
let stopInferenceServer: (() => void | Promise<void>) | null = null;

function testConfig(path: string, ollamaPort?: number): ResolvedMemoryConfig {
	if (ollamaPort !== undefined) {
		writeFileSync(
			join(path, "agent.yaml"),
			`embedding:\n  provider: ollama\n  model: fake\n  dimensions: 3\n  base_url: http://127.0.0.1:${ollamaPort}\n`,
		);
	}
	const raw = loadMemoryConfig(path);
	return {
		...raw,
		embedding: ollamaPort === undefined ? { ...raw.embedding, provider: "none" } : raw.embedding,
		search: { ...raw.search, rehearsal_enabled: false, min_score: 0 },
		pipelineV2: {
			...raw.pipelineV2,
			graph: { ...raw.pipelineV2.graph, enabled: false },
			reranker: { ...raw.pipelineV2.reranker, enabled: false },
		},
	};
}

function seedFacts(): void {
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			`INSERT INTO memories (
				id, content, type, agent_id, visibility, created_at, updated_at, updated_by
			) VALUES (?, ?, 'fact', 'agent-a', 'global', datetime('now'), datetime('now'), 'test')`,
		).run("owner-fact-a", "owner recall fixture alpha");
		db.prepare(
			`INSERT INTO memories (
				id, content, type, agent_id, visibility, created_at, updated_at, updated_by
			) VALUES (?, ?, 'fact', 'agent-b', 'global', datetime('now'), datetime('now'), 'test')`,
		).run("owner-fact-other-agent", "owner recall fixture alpha");
		db.prepare(
			`INSERT INTO memories (
				id, content, type, agent_id, visibility, created_at, updated_at, updated_by
			) VALUES (?, ?, 'fact', 'agent-a', 'global', datetime('now'), datetime('now'), 'test')`,
		).run("owner-fact-a-second", "owner recall fixture beta");
	});
}

function comparable(response: RecallResponse): unknown {
	return {
		results: response.results,
		query: response.query,
		method: response.method,
		meta: {
			totalReturned: response.meta.totalReturned,
			hasSupplementary: response.meta.hasSupplementary,
			noHits: response.meta.noHits,
		},
	};
}

const scopeCallLogEntry = z.union([
	z.object({ connection: z.number(), reader: z.unknown(), slots: z.array(z.unknown()) }),
	z.object({ connection: z.number(), tx: z.enum(["BEGIN", "COMMIT", "ROLLBACK"]) }),
	z.object({
		content: z.object({ op: z.string(), base: z.string().optional(), shards: z.string().optional() }),
	}),
]);

function readScopeCallLog(log: string): {
	readonly calls: number;
	readonly connections: number;
	readonly tokens: readonly string[];
	readonly phases: readonly (readonly string[])[];
	readonly reads: readonly string[];
} {
	const entries = readFileSync(log, "utf8")
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => scopeCallLogEntry.parse(JSON.parse(line)));
	const calls = entries.flatMap((entry) => ("slots" in entry ? [entry] : []));
	const tokenOf = (call: (typeof calls)[number]) => call.slots.map((slot) => JSON.stringify([call.reader, slot]));
	const sessions = new Set(calls.map((call) => call.connection));
	const phases: string[][] = [];
	let open: string[] | null = null;
	for (const entry of entries) {
		if ("tx" in entry && sessions.has(entry.connection)) {
			open = entry.tx === "BEGIN" ? [] : null;
			if (open !== null) phases.push(open);
		} else if ("slots" in entry) {
			if (open === null) phases.push(tokenOf(entry));
			else open.push(...tokenOf(entry));
		}
	}
	return {
		calls: calls.length,
		connections: sessions.size,
		tokens: calls.flatMap(tokenOf),
		phases: phases.filter((phase) => phase.length > 0),
		reads: entries.flatMap((entry) =>
			"content" in entry ? [[entry.content.op, entry.content.base ?? entry.content.shards].join(":")] : [],
		),
	};
}

afterEach(async () => {
	await stopInferenceServer?.();
	stopInferenceServer = null;
	await closeDbAccessor();
	Bun.gc(true);
	if (directory !== null) rmSync(directory, { recursive: true, force: true });
	directory = null;
	if (previousSignetPath === undefined) delete process.env.SIGNET_PATH;
	else process.env.SIGNET_PATH = previousSignetPath;
	previousSignetPath = undefined;
});

describe("DB owner recall lane", () => {
	test("computes the query embedding inside the recall ledger instead of before it starts", async () => {
		directory = mkdtempSync(join(tmpdir(), "signet-db-owner-recall-embedding-"));
		previousSignetPath = process.env.SIGNET_PATH;
		mkdirSync(join(directory, "memory"), { recursive: true });
		process.env.SIGNET_PATH = directory;
		const embedDelayMs = 250;
		let requests = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				if (request.method !== "POST" || new URL(request.url).pathname !== "/api/embeddings") {
					return new Response(null, { status: 404 });
				}
				requests++;
				await Bun.sleep(embedDelayMs);
				return Response.json({ embedding: [1, 0, 0] });
			},
		});
		stopInferenceServer = () => server.stop(true);
		const cfg = testConfig(directory, server.port);
		const databasePath = join(directory, "memory", "memories.db");
		copyFileSync(templateDatabase, databasePath);
		initDbAccessor(databasePath);
		seedFacts();
		await closeDbAccessor();

		const client = createDbOwnerClient({ dbPath: databasePath, workerRole: "recall" });
		try {
			await client.initialize(directory ?? undefined);
			const routed = await hybridRecallThroughDbOwner(
				client,
				{
					query: "owner recall fixture",
					keywordQuery: "owner recall fixture",
					limit: 5,
					agentId: "agent-a",
					readScope: localTestReadScope("agent-a"),
					readPolicy: "isolated",
					trackRecallAccess: false,
					claimRecallResults: false,
				},
				cfg,
			);
			expect(requests).toBe(1);
			const stages = new Map(routed.meta.timings.stages.map((stage) => [stage.name, stage.durationMs]));
			expect(stages.get("query_embedding_total") ?? 0).toBeGreaterThanOrEqual(embedDelayMs * 0.75);
			expect(routed.meta.timings.totalMs).toBeGreaterThanOrEqual(embedDelayMs * 0.75);
			expect(routed.results.map((row) => row.id)).toContain("owner-fact-a");
		} finally {
			await client.close();
		}
	}, 30_000);
	test("returns the same scoped recall result as the direct pipeline", async () => {
		directory = mkdtempSync(join(tmpdir(), "signet-db-owner-recall-"));
		previousSignetPath = process.env.SIGNET_PATH;
		mkdirSync(join(directory, "memory"), { recursive: true });
		writeFileSync(join(directory, "agent.yaml"), "name: DbOwnerRecallTest\n");
		process.env.SIGNET_PATH = directory;
		const databasePath = join(directory, "memory", "memories.db");
		copyFileSync(templateDatabase, databasePath);
		initDbAccessor(databasePath);
		seedFacts();
		const cfg = testConfig(directory);
		const params = {
			query: "owner recall fixture",
			keywordQuery: "owner recall fixture",
			limit: 5,
			agentId: "agent-a",
			readScope: localTestReadScope("agent-a"),
			readPolicy: "isolated" as const,
			trackRecallAccess: false,
			claimRecallResults: false,
		};
		await closeDbAccessor();
		const client = createDbOwnerClient({ dbPath: databasePath, workerRole: "recall" });
		try {
			await client.initialize(directory ?? undefined);
			await registerDbOwnerClient(databasePath, client);
			initDbAccessorLite(
				databasePath,
				"builtin:sqlite-vec",
				() => client.health(),
				() => client.retireWrites(),
			);
			const direct = await hybridRecall(params, cfg, async () => null);
			const routed = await hybridRecallThroughDbOwner(client, { ...params, trackRecallAccess: true }, cfg, {
				queryEmbedding: null,
			});
			expect(comparable(routed)).toEqual(comparable(direct));
			expect(routed.results.map((result) => result.id)).not.toContain("owner-fact-other-agent");
			expect(
				await ownerReadAll(
					client,
					"SELECT id,access_count FROM memories WHERE id IN ('owner-fact-a','owner-fact-other-agent') ORDER BY id",
					[],
					{ operation: "verify recall access" },
				),
			).toEqual([
				{ id: "owner-fact-a", access_count: 1 },
				{ id: "owner-fact-other-agent", access_count: 0 },
			]);
		} finally {
			await client.close();
		}
	});

	test("an owner recall resolves each scope token and entity shard list once per job", async () => {
		directory = mkdtempSync(join(tmpdir(), "signet-db-owner-recall-scope-calls-"));
		previousSignetPath = process.env.SIGNET_PATH;
		mkdirSync(join(directory, "memory"), { recursive: true });
		writeFileSync(join(directory, "agent.yaml"), "name: DbOwnerRecallScopeCallTest\n");
		process.env.SIGNET_PATH = directory;
		const databasePath = join(directory, "memory", "memories.db");
		copyFileSync(templateDatabase, databasePath);
		initDbAccessor(databasePath);
		seedFacts();
		const base = testConfig(directory);
		const raw = loadMemoryConfig(directory);
		const cfg: ResolvedMemoryConfig = { ...base, pipelineV2: { ...base.pipelineV2, graph: raw.pipelineV2.graph } };
		await closeDbAccessor();
		const log = join(directory, "scope-calls.jsonl");
		writeFileSync(log, "");
		const previousLog = process.env.SIGNET_TEST_SCOPE_CALL_LOG;
		process.env.SIGNET_TEST_SCOPE_CALL_LOG = log;
		const client = createDbOwnerClient({
			dbPath: databasePath,
			workerRole: "recall",
			workerPath: join(import.meta.dir, "..", "..", "..", "test-support", "scope-call-log-worker.ts"),
		});
		const recall = async (agentId: string) => {
			writeFileSync(log, "");
			const response = await hybridRecallThroughDbOwner(
				client,
				{
					query: "owner recall fixture",
					keywordQuery: "owner recall fixture",
					limit: 5,
					agentId,
					readScope: localTestReadScope(agentId),
					readPolicy: "isolated",
					trackRecallAccess: false,
					claimRecallResults: false,
				},
				cfg,
				{ queryEmbedding: null },
			);
			return { ids: response.results.map((row) => row.id).sort(), ...readScopeCallLog(log) };
		};
		try {
			await client.initialize(directory ?? undefined);
			const first = await recall("agent-a");
			expect(first.ids).toEqual(["owner-fact-a", "owner-fact-a-second"]);
			expect(first.tokens.length).toBeGreaterThan(1);
			expect(first.tokens.length).toBe(new Set(first.tokens).size);
			expect(first.calls).toBeLessThanOrEqual(first.tokens.length);
			expect(first.connections).toBe(1);
			expect(first.phases).toEqual([first.tokens]);
			expect(first.reads).toContain("fts_candidates:entities_fts");
			expect(first.reads).not.toContain("shards:entities_fts");
			const other = await recall("agent-b");
			expect(other.ids).toEqual(["owner-fact-other-agent"]);
			expect(other.tokens.length).toBe(new Set(other.tokens).size);
			const again = await recall("agent-a");
			expect(again.ids).toEqual(first.ids);
			expect(again.tokens.length).toBe(first.tokens.length);
			expect(again.tokens.length).toBe(new Set(again.tokens).size);
			expect(again.reads).toEqual(first.reads);
		} finally {
			if (previousLog === undefined) delete process.env.SIGNET_TEST_SCOPE_CALL_LOG;
			else process.env.SIGNET_TEST_SCOPE_CALL_LOG = previousLog;
			await client.close();
		}
	});

	test("an owner recall ends its read snapshot before it waits on the embedding provider", async () => {
		directory = mkdtempSync(join(tmpdir(), "signet-db-owner-recall-snapshot-"));
		previousSignetPath = process.env.SIGNET_PATH;
		mkdirSync(join(directory, "memory"), { recursive: true });
		process.env.SIGNET_PATH = directory;
		const requested = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 0,
			fetch: async (request) => {
				if (request.method !== "POST" || new URL(request.url).pathname !== "/api/embeddings") {
					return new Response(null, { status: 404 });
				}
				requested.resolve();
				await release.promise;
				return Response.json({ embedding: [1, 0, 0] });
			},
		});
		stopInferenceServer = () => {
			release.resolve();
			return server.stop(true);
		};
		const cfg = testConfig(directory, server.port);
		const databasePath = join(directory, "memory", "memories.db");
		copyFileSync(templateDatabase, databasePath);
		initDbAccessor(databasePath);
		seedFacts();
		getDbAccessor().withWriteTx((db) => db.exec("CREATE TABLE checkpoint_probe (value TEXT)"));
		await closeDbAccessor();
		const log = join(directory, "scope-calls.jsonl");
		writeFileSync(log, "");
		const previousLog = process.env.SIGNET_TEST_SCOPE_CALL_LOG;
		const client = createDbOwnerClient({
			dbPath: databasePath,
			workerRole: "recall",
			workerPath: join(import.meta.dir, "..", "..", "..", "test-support", "scope-call-log-worker.ts"),
		});
		const params = {
			query: "owner recall fixture",
			keywordQuery: "owner recall fixture",
			limit: 5,
			agentId: "agent-a",
			readScope: localTestReadScope("agent-a"),
			readPolicy: "isolated" as const,
			trackRecallAccess: false,
			claimRecallResults: false,
		};
		try {
			process.env.SIGNET_TEST_SCOPE_CALL_LOG = log;
			await client.initialize(directory ?? undefined);
			await hybridRecallThroughDbOwner(client, params, cfg, { queryEmbedding: null });
			writeFileSync(log, "");
			const pending = hybridRecallThroughDbOwner(client, params, cfg);
			const deadline = Promise.withResolvers<never>();
			const timer = setTimeout(() => deadline.reject(new Error("Fixture embedding request did not arrive")), 10_000);
			try {
				await Promise.race([
					requested.promise,
					deadline.promise,
					pending.then(() => {
						throw new Error("Recall completed without requesting the fixture embedding");
					}),
				]);
			} finally {
				clearTimeout(timer);
			}
			await Bun.sleep(1_000);
			{
				using outside = new Database(databasePath);
				outside.exec("PRAGMA busy_timeout = 5000");
				outside.exec("INSERT INTO checkpoint_probe VALUES ('committed while recall waits')");
				outside.exec("PRAGMA busy_timeout = 0");
				const checkpoint = outside.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
				expect(checkpoint).toEqual(expect.objectContaining({ busy: 0 }));
			}
			release.resolve();
			const response = await pending;
			expect(response.results.map((row) => row.id)).toContain("owner-fact-a");
			const job = readScopeCallLog(log);
			expect(job.connections).toBe(1);
			expect(job.phases.length).toBeGreaterThan(0);
			for (const phase of job.phases) expect(phase.length).toBe(new Set(phase).size);
		} finally {
			release.resolve();
			if (previousLog === undefined) delete process.env.SIGNET_TEST_SCOPE_CALL_LOG;
			else process.env.SIGNET_TEST_SCOPE_CALL_LOG = previousLog;
			await client.close();
		}
	}, 30_000);

	test("admission-sharded recall inside the recall owner reads content natively", async () => {
		directory = mkdtempSync(join(tmpdir(), "signet-db-owner-recall-admission-"));
		previousSignetPath = process.env.SIGNET_PATH;
		mkdirSync(join(directory, "memory"), { recursive: true });
		writeFileSync(join(directory, "agent.yaml"), "name: DbOwnerRecallAdmissionTest\n");
		process.env.SIGNET_PATH = directory;
		const databasePath = join(directory, "memory", "memories.db");
		copyFileSync(templateDatabase, databasePath);
		initDbAccessor(databasePath);
		seedFacts();
		const cfg = testConfig(directory);
		await closeDbAccessor();
		const client = createDbOwnerClient({ dbPath: databasePath, workerRole: "recall" });
		try {
			await client.initialize(directory ?? undefined);
			const scope = localTestReadScope("agent-a");
			const routed = await hybridRecallThroughDbOwner(
				client,
				{
					query: "owner recall fixture",
					keywordQuery: "owner recall fixture",
					limit: 5,
					agentId: "agent-a",
					readScope: { ...scope, inFlightUserId: "outsider" },
					readPolicy: "isolated",
					trackRecallAccess: false,
					claimRecallResults: false,
				},
				cfg,
				{ queryEmbedding: null },
			);
			expect(routed.results.map((row) => row.id)).not.toContain("owner-fact-other-agent");
		} finally {
			await client.close();
		}
	});

	test.each([5, 1])("records recall.performed in the daemon for owner recalls with limit %i", async (limit) => {
		directory = mkdtempSync(join(tmpdir(), "signet-db-owner-recall-telemetry-"));
		previousSignetPath = process.env.SIGNET_PATH;
		mkdirSync(join(directory, "memory"), { recursive: true });
		writeFileSync(join(directory, "agent.yaml"), "name: DbOwnerRecallTest\n");
		process.env.SIGNET_PATH = directory;
		const databasePath = join(directory, "memory", "memories.db");
		copyFileSync(templateDatabase, databasePath);
		initDbAccessor(databasePath);
		seedFacts();
		const cfg = testConfig(directory);
		await closeDbAccessor();
		const events: Array<{ event: string; properties: Record<string, unknown> }> = [];
		setActiveTelemetry({
			record: (event: string, properties: Readonly<Record<string, string | number | boolean | null>>) =>
				events.push({ event, properties: { ...properties } }),
		} as never);
		const client = createDbOwnerClient({ dbPath: databasePath, workerRole: "recall" });
		await client.initialize(directory ?? undefined);
		try {
			const routed = await hybridRecallThroughDbOwner(
				client,
				{
					query: "owner recall fixture",
					keywordQuery: "owner recall fixture",
					limit,
					agentId: "agent-a",
					readScope: localTestReadScope("agent-a"),
					readPolicy: "isolated",
					trackRecallAccess: false,
					claimRecallResults: false,
					telemetrySurface: "explicit_api",
				},
				cfg,
				{ queryEmbedding: null },
			);
			const performed = events.filter((entry) => entry.event === "recall.performed");
			expect(performed).toHaveLength(1);
			expect(performed[0]?.properties).toMatchObject({
				type: "keyword",
				surface: "explicit_api",
				results: routed.results.length,
				latencyMs: routed.meta.timings.totalMs,
				partial: routed.meta.partial === true,
				truncated: limit === 1,
			});
			expect(routed.results).toHaveLength(Math.min(limit, 2));
			expect(routed.meta.timings.totalMs).toBeGreaterThan(0);
		} finally {
			setActiveTelemetry(undefined);
			await client.close();
		}
	});

	test("returns a completed owner recall when the telemetry collector throws", async () => {
		directory = mkdtempSync(join(tmpdir(), "signet-db-owner-recall-telemetry-failure-"));
		previousSignetPath = process.env.SIGNET_PATH;
		mkdirSync(join(directory, "memory"), { recursive: true });
		writeFileSync(join(directory, "agent.yaml"), "name: DbOwnerRecallTest\n");
		process.env.SIGNET_PATH = directory;
		const databasePath = join(directory, "memory", "memories.db");
		copyFileSync(templateDatabase, databasePath);
		initDbAccessor(databasePath);
		seedFacts();
		const cfg = testConfig(directory);
		await closeDbAccessor();
		let attempts = 0;
		setActiveTelemetry({
			record: () => {
				attempts++;
				throw new Error("collector unavailable");
			},
		} as never);
		const client = createDbOwnerClient({ dbPath: databasePath, workerRole: "recall" });
		await client.initialize(directory ?? undefined);
		try {
			const response = await hybridRecallThroughDbOwner(
				client,
				{
					query: "owner recall fixture",
					limit: 5,
					agentId: "agent-a",
					readScope: localTestReadScope("agent-a"),
					readPolicy: "isolated",
					trackRecallAccess: false,
					claimRecallResults: false,
				},
				cfg,
				{ queryEmbedding: null },
			);
			expect(response.results.map((row) => row.id).sort()).toEqual(["owner-fact-a", "owner-fact-a-second"]);
			expect(attempts).toBe(1);
		} finally {
			setActiveTelemetry(undefined);
			await client.close();
		}
	});

	test("reuses a shared owner accessor after initialization before recall", async () => {
		directory = mkdtempSync(join(tmpdir(), "signet-db-owner-shared-init-recall-"));
		previousSignetPath = process.env.SIGNET_PATH;
		mkdirSync(join(directory, "memory"), { recursive: true });
		writeFileSync(join(directory, "agent.yaml"), "name: DbOwnerSharedInitRecallTest\n");
		process.env.SIGNET_PATH = directory;
		const databasePath = join(directory, "memory", "memories.db");
		copyFileSync(templateDatabase, databasePath);
		initDbAccessor(databasePath);
		seedFacts();
		await closeDbAccessor();

		const client = createDbOwnerClient({ dbPath: databasePath });
		try {
			await client.initialize(directory ?? undefined);
			const cfg = testConfig(directory);
			const result = await hybridRecallThroughDbOwner(
				client,
				{
					query: "owner recall fixture",
					keywordQuery: "owner recall fixture",
					limit: 5,
					agentId: "agent-a",
					readScope: localTestReadScope("agent-a"),
					readPolicy: "isolated",
					trackRecallAccess: false,
					claimRecallResults: false,
				},
				cfg,
				{ queryEmbedding: null },
			);
			expect(result.results.map((row) => row.id)).toContain("owner-fact-a");
		} finally {
			await client.close();
		}
	});

	test("executes vector scoring in the recall owner lane", async () => {
		directory = mkdtempSync(join(tmpdir(), "signet-db-owner-vector-search-"));
		previousSignetPath = process.env.SIGNET_PATH;
		mkdirSync(join(directory, "memory"), { recursive: true });
		writeFileSync(join(directory, "agent.yaml"), "name: DbOwnerVectorSearchTest\n");
		process.env.SIGNET_PATH = directory;
		const databasePath = join(directory, "memory", "memories.db");
		copyFileSync(templateDatabase, databasePath);
		expect(prepareVectorFixtureFile(databasePath).phase).toBe("ready");
		initDbAccessor(databasePath);
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (id, content, type, agent_id, visibility, created_at, updated_at, updated_by)
				 VALUES (?, ?, 'fact', 'agent-a', 'global', datetime('now'), datetime('now'), 'test')`,
			).run("owner-vector-fact", "owner vector fixture");
			db.prepare(
				"INSERT INTO embeddings (id, content_hash, source_id, source_type, vector, dimensions, chunk_text, agent_id, created_at) VALUES (?, ?, ?, 'memory', ?, ?, '', 'agent-a', datetime('now'))",
			).run("owner-vector-embedding", "owner-vector-hash", "owner-vector-fact", ownerVectorFixture, 768);
			expect(syncEmbeddingCompartment(db, "embeddings", "owner-vector-embedding")).toBe(1);
		});
		await closeDbAccessor();

		const client = createDbOwnerClient({ dbPath: databasePath, workerRole: "recall" });
		await client.initialize(directory ?? undefined);
		try {
			const result = await vectorSearchThroughDbOwner(client, {
				reader: scopeReader(localTestReadScope("agent-a")),
				queryEmbedding: Array.from(ownerVectorFixture),
				filters: {},
				currentOnly: true,
				limit: 1,
				maxScanRows: 10,
			});
			expect(result.results).toEqual([{ id: "owner-vector-fact", score: 1 }]);
			expect(["complete", "recent-window"]).toContain(result.completeness);
		} finally {
			await client.close();
		}
	});

	test.each(["worker", "inline"] as const)(
		"applies the request ReadScope inside the %s owner vector search",
		async (lane) => {
			directory = mkdtempSync(join(tmpdir(), `signet-db-owner-vector-scope-${lane}-`));
			previousSignetPath = process.env.SIGNET_PATH;
			mkdirSync(join(directory, "memory"), { recursive: true });
			writeFileSync(join(directory, "agent.yaml"), "name: DbOwnerVectorScopeTest\n");
			process.env.SIGNET_PATH = directory;
			const databasePath = join(directory, "memory", "memories.db");
			copyFileSync(templateDatabase, databasePath);
			expect(prepareVectorFixtureFile(databasePath).phase).toBe("ready");
			initDbAccessor(databasePath);
			getDbAccessor().withWriteTx((db) => {
				db.exec(
					"INSERT INTO classifications(id,name) VALUES('cls_scope_hidden','Hidden'); INSERT INTO compartments(id,key) VALUES(7,'cls_scope_hidden'); INSERT INTO compartment_members(compartment_id,classification_id) VALUES(7,'cls_scope_hidden')",
				);
				const memory = db.prepare(
					`INSERT INTO memories (id, content, type, agent_id, visibility, compartment_id, created_at, updated_at, updated_by)
					 VALUES (?, ?, 'fact', ?, 'global', ?, datetime('now'), datetime('now'), 'test')`,
				);
				const embedding = db.prepare(
					"INSERT INTO embeddings (id, content_hash, source_id, source_type, vector, dimensions, chunk_text, compartment_id, agent_id, created_at) VALUES (?, ?, ?, 'memory', ?, 768, '', ?, ?, datetime('now'))",
				);
				for (const [id, agent, compartment] of [
					["scope-own", "agent-a", null],
					["scope-peer", "agent-b", null],
					["scope-hidden", "agent-a", 7],
				] as const) {
					memory.run(id, `vector scope ${id}`, agent, compartment);
					embedding.run(`embedding-${id}`, `hash-${id}`, id, ownerVectorFixture, compartment, agent);
					expect(syncEmbeddingCompartment(db, "embeddings", `embedding-${id}`)).toBe(1);
				}
			});
			const readScope = { reach: { kind: "own" as const, agentId: "agent-a" }, compartments: [], projects: null };
			const search = async () => {
				if (lane === "inline") {
					const previousOwnerWorker = process.env.SIGNET_DB_OWNER_WORKER;
					process.env.SIGNET_DB_OWNER_WORKER = "1";
					try {
						const owner = await getDbRecallOwner(databasePath);
						const handle = open(databasePath, {
							networkFilesystem: false,
							readonly: true,
							now: new Date().toISOString(),
						});
						registerInlineIsolationCommand((command) => isolationCommand(handle, command));
						try {
							return await vectorSearchThroughDbOwner(owner, {
								reader: scopeReader(localReaderScope(readScope)),
								queryEmbedding: Array.from(ownerVectorFixture),
								filters: {},
								currentOnly: true,
								limit: 5,
								maxScanRows: 10,
							});
						} finally {
							registerInlineIsolationCommand(null);
							handle.close();
						}
					} finally {
						if (previousOwnerWorker === undefined) delete process.env.SIGNET_DB_OWNER_WORKER;
						else process.env.SIGNET_DB_OWNER_WORKER = previousOwnerWorker;
					}
				}
				await closeDbAccessor();
				const client = createDbOwnerClient({ dbPath: databasePath, workerRole: "recall" });
				await client.initialize(directory ?? undefined);
				try {
					return await vectorSearchThroughDbOwner(client, {
						reader: scopeReader(localReaderScope(readScope)),
						queryEmbedding: Array.from(ownerVectorFixture),
						filters: {},
						currentOnly: true,
						limit: 5,
						maxScanRows: 10,
					});
				} finally {
					await client.close();
				}
			};
			const result = await search();
			expect(result.results.map((row) => row.id)).toEqual(["scope-own"]);
		},
	);

	test("an owner write before any vector maintenance keeps vector admission current", async () => {
		directory = mkdtempSync(join(tmpdir(), "signet-db-owner-vector-writer-"));
		previousSignetPath = process.env.SIGNET_PATH;
		mkdirSync(join(directory, "memory"), { recursive: true });
		writeFileSync(join(directory, "agent.yaml"), "name: DbOwnerVectorWriterTest\n");
		process.env.SIGNET_PATH = directory;
		const databasePath = join(directory, "memory", "memories.db");
		copyFileSync(templateDatabase, databasePath);
		expect(prepareVectorFixtureFile(databasePath).phase).toBe("ready");
		initDbAccessor(databasePath);
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (id, content, type, agent_id, visibility, project, created_at, updated_at, updated_by)
				 VALUES ('moved', 'moved fixture', 'fact', 'agent-a', 'global', 'alpha', datetime('now'), datetime('now'), 'test')`,
			).run();
			db.prepare(
				"INSERT INTO embeddings (id, content_hash, source_id, source_type, vector, dimensions, chunk_text, agent_id, created_at) VALUES ('moved-embedding', 'moved-hash', 'moved', 'memory', ?, 768, '', 'agent-a', datetime('now'))",
			).run(ownerVectorFixture);
			expect(syncEmbeddingCompartment(db, "embeddings", "moved-embedding")).toBe(1);
		});
		await closeDbAccessor();
		const client = createDbOwnerClient({ dbPath: databasePath });
		await client.initialize(directory ?? undefined);
		try {
			const search = (project: string) =>
				vectorSearchThroughDbOwner(client, {
					reader: scopeReader(
						localReaderScope({ reach: { kind: "own", agentId: "agent-a" }, compartments: [], projects: [project] }),
					),
					queryEmbedding: Array.from(ownerVectorFixture),
					filters: {},
					currentOnly: true,
					limit: 5,
					maxScanRows: 10,
				});
			expect((await search("alpha")).results.map((row) => row.id)).toEqual(["moved"]);
			await ownerRun(client, "UPDATE memories SET project='beta' WHERE id='moved'", [], {
				operation: "test.move-project",
				lane: "write",
			});
			expect((await search("beta")).results.map((row) => row.id)).toEqual(["moved"]);
			expect((await search("alpha")).results).toEqual([]);
		} finally {
			await client.close();
		}
	});

	describe("main-thread joined writers write through the current vector admission", () => {
		const officer = {
			kind: "user",
			userId: "officer",
			credential: { kind: "session", id: "officer-session" },
			role: "admin",
			permissions: ["remember", "recall", "modify", "forget", "recover", "admin", "classify", "audit"],
			compliance: true,
			sessionId: "officer-session",
			sourceKeyId: null,
			boundAgentId: null,
			allowedProjects: null,
		} as const;
		function ownerFixture() {
			directory = mkdtempSync(join(tmpdir(), "signet-joined-vector-writer-"));
			const databasePath = join(directory, "memories.db");
			copyFileSync(templateDatabase, databasePath);
			const handle = open(databasePath, { networkFilesystem: false, now: new Date().toISOString(), lock: "file" });
			const db = handle.connection();
			db.exec(
				"UPDATE organization SET claimed_at='2020-01-01T00:00:00.000Z' WHERE id=1;INSERT INTO users(id,username,display_name,role,compliance,status) VALUES('officer','officer','officer','admin',1,'active');INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES('officer-session','officer','browser','h','2099-01-01T00:00:00.000Z');INSERT INTO classifications(id,name) VALUES('cls_hidden','Hidden');DELETE FROM embedding_index_state;DROP TABLE vec_embeddings;CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[768] distance_metric=cosine)",
			);
			const seed = () => {
				db.exec("BEGIN IMMEDIATE");
				for (const [id, offset] of [
					["a", 0.1],
					["b", 0.2],
					["c", 0.3],
					...Array.from({ length: 260 }, (_, i) => [`bulk-${i}`, 0.5 + i / 1000] as const),
				] as const) {
					const vector = new Float32Array(768);
					vector[0] = 1;
					vector[1] = offset;
					db.prepare(
						"INSERT INTO memories(id,content,type,agent_id,visibility,project,created_at,updated_at,updated_by) VALUES(?,?,'fact','default','global','alpha','2020','2020','test')",
					).run(id, id);
					db.prepare(
						"INSERT INTO embeddings(id,content_hash,source_id,source_type,agent_id,vector,dimensions,chunk_text,created_at) VALUES(?,?,?,'memory','default',?,768,'','2020')",
					).run(id, id, id, vector);
					syncEmbeddingCompartment(db, "embeddings", id);
				}
				db.exec("COMMIT");
			};
			const repair = () => {
				let phase = "";
				for (let turn = 0; turn < 100 && phase !== "ready"; turn++)
					phase = maintenanceCall(handle, "index.admissionRepairStep", {
						requestId: crypto.randomUUID(),
						now: new Date().toISOString(),
						scope: {
							kind: "workspaceBackup",
							principal: { kind: "workspaceMaintenance", operatorId: "joined-writer-test", local: true },
						},
						projection: "vec_embeddings",
						store: "embeddings",
						budget: { maxRows: 1000, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 },
					}).phase;
				expect(phase).toBe("ready");
			};
			const publish = () => {
				const queued = isolationCall(handle, "classification.mutate", {
					op: "enqueue",
					requestId: crypto.randomUUID(),
					now: new Date().toISOString(),
					principal: officer,
					id: "cls_hidden",
					target: { kind: "memory", id: "a", agentId: "default" },
					remove: false,
				});
				if (queued.op !== "enqueue") throw new Error(`unexpected ${queued.op}`);
				const jobId = queued.result.jobId;
				const position = () =>
					JSON.stringify(
						db
							.prepare(
								"SELECT kind,status,progress_json FROM org_jobs WHERE id=? UNION ALL SELECT projection,phase,cursor FROM vector_shard_repairs UNION ALL SELECT base,phase,partition_cursor||':'||cursor FROM fts_shard_repairs UNION ALL SELECT (SELECT count(*) FROM fts_shard_dirty),(SELECT count(*) FROM vector_shard_dirty),(SELECT count(*) FROM fts_shard_members)",
							)
							.all(jobId),
					);
				let seen = position();
				for (let stalled = 0; stalled < 5; ) {
					isolationCall(handle, "classification.mutate", {
						op: "execute",
						requestId: crypto.randomUUID(),
						now: new Date().toISOString(),
						principal: { kind: "systemJob", jobId, agentId: "default" },
						jobId,
					});
					if (db.prepare("SELECT 1 FROM org_jobs WHERE id=? AND status='complete'").get(jobId)) return;
					const next = position();
					stalled = next === seen ? stalled + 1 : 0;
					seen = next;
				}
				throw new Error("classification did not publish");
			};
			const search = (project: string) => {
				const query = new Float32Array(768);
				query[0] = 1;
				return isolationCall(handle, "search.vector", {
					reader: {
						principal: { kind: "local" },
						requestedReach: { kind: "own", agentId: "default" },
						projects: [project],
						now: new Date().toISOString(),
					},
					queryEmbedding: Array.from(query),
					filters: {},
					currentOnly: true,
					limit: 2,
					maxScanRows: 10_000,
				}).results.map((row) => row.id);
			};
			const joinWriter = () =>
				initDbAccessorLite(
					databasePath,
					"",
					() => ({ state: "ready", databaseReady: true, coreEpoch: db.epoch }),
					() => {
						throw new Error("Fixture writer unexpectedly retired");
					},
				);
			const move = () =>
				getDbAccessor().withWriteTxAsync((writer) =>
					writer.prepare("UPDATE memories SET project='beta' WHERE id='b'").run(),
				);
			const touch = () =>
				getDbAccessor().withWriteTxAsync((writer) =>
					writer.prepare("UPDATE memories SET content='touched' WHERE id='c'").run(),
				);
			return { db, seed, repair, publish, search, joinWriter, move, touch };
		}

		test("a publication on the owner connection rebinds the joined writer", async () => {
			const owner = ownerFixture();
			try {
				owner.seed();
				owner.repair();
				owner.joinWriter();
				owner.publish();
				await owner.move();
				expect(owner.search("beta")).toEqual(["b"]);
				expect(owner.search("alpha")).toEqual(["a", "c"]);
			} finally {
				await closeDbAccessor();
				owner.db.close();
			}
		});

		test("a writer joined before the admission table existed rebinds once it is ready", async () => {
			const owner = ownerFixture();
			try {
				owner.joinWriter();
				owner.seed();
				owner.repair();
				await owner.move();
				expect(owner.search("beta")).toEqual(["b"]);
				expect(owner.search("alpha")).toEqual(["a", "c"]);
			} finally {
				await closeDbAccessor();
				owner.db.close();
			}
		});

		test("a writer that wrote before a publication rebinds after it", async () => {
			const owner = ownerFixture();
			try {
				owner.seed();
				owner.repair();
				owner.joinWriter();
				await owner.touch();
				owner.publish();
				await owner.move();
				expect(owner.search("beta")).toEqual(["b"]);
				expect(owner.search("alpha")).toEqual(["a", "c"]);
			} finally {
				await closeDbAccessor();
				owner.db.close();
			}
		});

		test("a rolled-back transaction does not keep the rebind it undid", async () => {
			const owner = ownerFixture();
			try {
				owner.seed();
				owner.repair();
				owner.joinWriter();
				await owner.touch();
				owner.publish();
				await expect(
					getDbAccessor().withWriteTxAsync((writer) => {
						writer.prepare("UPDATE memories SET content='discarded' WHERE id='c'").run();
						throw new Error("discard the transaction");
					}),
				).rejects.toThrow("discard the transaction");
				await owner.move();
				expect(owner.search("beta")).toEqual(["b"]);
				expect(owner.search("alpha")).toEqual(["a", "c"]);
			} finally {
				await closeDbAccessor();
				owner.db.close();
			}
		});

		test("a failed statement does not keep the rebind its savepoint undid", async () => {
			const owner = ownerFixture();
			try {
				owner.seed();
				owner.repair();
				owner.joinWriter();
				await owner.touch();
				owner.publish();
				await getDbAccessor().withWriteTxAsync((writer) => {
					expect(() =>
						writer.prepare("INSERT INTO classifications(id,name) VALUES('cls_hidden','again')").run(),
					).toThrow("UNIQUE");
				});
				await owner.move();
				expect(owner.search("beta")).toEqual(["b"]);
				expect(owner.search("alpha")).toEqual(["a", "c"]);
			} finally {
				await closeDbAccessor();
				owner.db.close();
			}
		});
	});

	test("nested recall-owner vector search does not reject its own isolated request", async () => {
		directory = mkdtempSync(join(tmpdir(), "signet-db-owner-nested-vector-search-"));
		previousSignetPath = process.env.SIGNET_PATH;
		mkdirSync(join(directory, "memory"), { recursive: true });
		writeFileSync(join(directory, "agent.yaml"), "name: DbOwnerNestedVectorSearchTest\n");
		process.env.SIGNET_PATH = directory;
		const databasePath = join(directory, "memory", "memories.db");
		copyFileSync(templateDatabase, databasePath);
		expect(prepareVectorFixtureFile(databasePath).phase).toBe("ready");
		initDbAccessor(databasePath);
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (id, content, type, agent_id, visibility, created_at, updated_at, updated_by)
				 VALUES (?, ?, 'fact', 'agent-a', 'global', datetime('now'), datetime('now'), 'test')`,
			).run("nested-owner-vector-fact", "nested owner vector fixture");
			db.prepare(
				"INSERT INTO embeddings (id, content_hash, source_id, source_type, vector, dimensions, chunk_text, agent_id, created_at) VALUES (?, ?, ?, 'memory', ?, ?, '', 'agent-a', datetime('now'))",
			).run(
				"nested-owner-vector-embedding",
				"nested-owner-vector-hash",
				"nested-owner-vector-fact",
				ownerVectorFixture,
				768,
			);
			expect(syncEmbeddingCompartment(db, "embeddings", "nested-owner-vector-embedding")).toBe(1);
		});

		const previousOwnerWorker = process.env.SIGNET_DB_OWNER_WORKER;
		process.env.SIGNET_DB_OWNER_WORKER = "1";
		try {
			const owner = await getDbRecallOwner(databasePath);
			const handle = open(databasePath, { networkFilesystem: false, readonly: true, now: new Date().toISOString() });
			registerInlineIsolationCommand((command) => isolationCommand(handle, command));
			const result = await vectorSearchThroughDbOwner(owner, {
				reader: scopeReader(localTestReadScope("agent-a")),
				queryEmbedding: Array.from(ownerVectorFixture),
				filters: {},
				currentOnly: true,
				limit: 1,
				maxScanRows: 10,
			});
			registerInlineIsolationCommand(null);
			handle.close();
			expect(result.results).toEqual([{ id: "nested-owner-vector-fact", score: 1 }]);
		} finally {
			if (previousOwnerWorker === undefined) delete process.env.SIGNET_DB_OWNER_WORKER;
			else process.env.SIGNET_DB_OWNER_WORKER = previousOwnerWorker;
		}
	});

	test("keeps one recall owner across slow extraction reranking", async () => {
		directory = mkdtempSync(join(tmpdir(), "signet-db-owner-reranker-"));
		previousSignetPath = process.env.SIGNET_PATH;
		mkdirSync(join(directory, "memory"), { recursive: true });
		const server = Bun.serve({
			port: 0,
			async fetch(request) {
				if (request.method === "HEAD") return new Response(null);
				if (new URL(request.url).pathname.endsWith("/models")) {
					return new Response(JSON.stringify({ data: [] }), { headers: { "content-type": "application/json" } });
				}
				const body = await request.json();
				const messages = Array.isArray(body.messages) ? body.messages : [];
				const prompt = messages.at(-1)?.content;
				if (typeof prompt !== "string" || !prompt.includes("You are a reranker.")) {
					return new Response(JSON.stringify({ error: "unexpected prompt" }), { status: 400 });
				}
				await Bun.sleep(1_100);
				const scores = [
					{ id: "owner-fact-a", score: 0.1 },
					{ id: "owner-fact-a-second", score: 0.9 },
				];
				const chunks = [
					`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify({ scores }) } }] })}\n\n`,
					`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
					"data: [DONE]\n\n",
				];
				return new Response(chunks.join(""), { headers: { "content-type": "text/event-stream" } });
			},
		});
		stopInferenceServer = () => server.stop();
		writeFileSync(
			join(directory, "agent.yaml"),
			`memory:
  pipelineV2:
    reranker:
      enabled: true
      useExtractionModel: true
      topN: 2
      timeoutMs: 2000
inference:
  defaultPolicy: recall
  targets:
    local:
      executor: openai-compatible
      endpoint: http://127.0.0.1:${server.port}/v1
      models:
        default:
          model: test-model
  policies:
    recall:
      mode: strict
      defaultTargets:
        - local/default
  workloads:
    memoryExtraction:
      policy: recall
`,
		);
		process.env.SIGNET_PATH = directory;
		const databasePath = join(directory, "memory", "memories.db");
		copyFileSync(templateDatabase, databasePath);
		initDbAccessor(databasePath);
		seedFacts();
		const cfg = testConfig(directory);
		const reranker = {
			...cfg.pipelineV2.reranker,
			enabled: true,
			useExtractionModel: true,
			topN: 2,
			timeoutMs: 2000,
		};
		const params = {
			query: "owner recall fixture",
			keywordQuery: "owner recall fixture",
			limit: 2,
			agentId: "agent-a",
			readScope: localTestReadScope("agent-a"),
			readPolicy: "isolated" as const,
			trackRecallAccess: false,
			claimRecallResults: false,
		};
		await closeDbAccessor();
		const client = createDbOwnerClient({ dbPath: databasePath, workerRole: "recall" });
		await client.initialize(directory ?? undefined);
		try {
			const routed = await hybridRecallThroughDbOwner(
				client,
				params,
				{ ...cfg, pipelineV2: { ...cfg.pipelineV2, reranker } },
				{ queryEmbedding: null },
			);
			expect(routed.results.map((result) => result.id)).toEqual(["owner-fact-a-second", "owner-fact-a"]);
			const first = client.health();
			await hybridRecallThroughDbOwner(
				client,
				params,
				{ ...cfg, pipelineV2: { ...cfg.pipelineV2, reranker } },
				{ queryEmbedding: null },
			);
			expect(client.health()).toMatchObject({ state: "ready", generation: first.generation, pid: first.pid });
		} finally {
			await client.close();
		}
	});

	test("fails loudly instead of returning unreranked results when extraction reranking provider fails", async () => {
		directory = mkdtempSync(join(tmpdir(), "signet-db-owner-reranker-failure-"));
		previousSignetPath = process.env.SIGNET_PATH;
		mkdirSync(join(directory, "memory"), { recursive: true });
		const server = Bun.serve({
			port: 0,
			fetch(request) {
				if (new URL(request.url).pathname.endsWith("/models")) {
					return new Response(JSON.stringify({ data: [] }), { headers: { "content-type": "application/json" } });
				}
				return new Response(JSON.stringify({ error: "provider unavailable" }), {
					status: 503,
					headers: { "content-type": "application/json" },
				});
			},
		});
		stopInferenceServer = () => server.stop();
		writeFileSync(
			join(directory, "agent.yaml"),
			`memory:
  pipelineV2:
    reranker:
      enabled: true
      useExtractionModel: true
      topN: 2
      timeoutMs: 2000
inference:
  defaultPolicy: recall
  targets:
    local:
      executor: openai-compatible
      endpoint: http://127.0.0.1:${server.port}/v1
      models:
        default:
          model: test-model
  policies:
    recall:
      mode: strict
      defaultTargets:
        - local/default
  workloads:
    memoryExtraction:
      policy: recall
`,
		);
		process.env.SIGNET_PATH = directory;
		const databasePath = join(directory, "memory", "memories.db");
		copyFileSync(templateDatabase, databasePath);
		initDbAccessor(databasePath);
		seedFacts();
		const cfg = testConfig(directory);
		const reranker = {
			...cfg.pipelineV2.reranker,
			enabled: true,
			useExtractionModel: true,
			topN: 2,
			timeoutMs: 2000,
		};
		const params = {
			query: "owner recall fixture",
			keywordQuery: "owner recall fixture",
			limit: 2,
			agentId: "agent-a",
			readScope: localTestReadScope("agent-a"),
			readPolicy: "isolated" as const,
			trackRecallAccess: false,
			claimRecallResults: false,
		};
		await closeDbAccessor();
		const client = createDbOwnerClient({ dbPath: databasePath, workerRole: "recall" });
		await client.initialize(directory ?? undefined);
		try {
			let failure: unknown;
			try {
				await hybridRecallThroughDbOwner(
					client,
					params,
					{ ...cfg, pipelineV2: { ...cfg.pipelineV2, reranker } },
					{ queryEmbedding: null },
				);
			} catch (error) {
				failure = error;
			}
			expect(failure).toMatchObject({ causeFamily: "provider_unavailable" });
		} finally {
			await client.close();
		}
	});
});
