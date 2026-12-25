import { initTestDbAccessor as initDbAccessor } from "../../../test-support/joined-accessor";
import { localAllReadScope, syncEmbeddingCompartment } from "@signet/core";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { normalizeAndHashContent } from "../text/content-normalization";
import { closeDbAccessor, getDbAccessor, getDbAccessorPath } from "../../db/owner/accessor";
import {
	type DbOwnerJobHandle,
	type DbOwnerRequest,
	type DbOwnerSubmitOptions,
	MAX_DB_OWNER_RESULT_BYTES,
} from "../../db/owner/client";
import { getDbOwner } from "../../db/owner/runtime";
import { repairVectorAdmissionThroughOwner } from "../../embeddings/vectors/projection";
import { ensureEmbeddingIndexState } from "../../embeddings/index/state";
import { type ResolvedMemoryConfig, loadMemoryConfig } from "../../config/memory-config";
import { isFtsIndexIncomplete, setFtsIndexIncomplete } from "../../db/integrity/fts-index-state";
import { indexExternalMemoryArtifact } from "../../sources/lifecycle/memory-lineage";
import { buildMemorySearchFilterClause } from "./filters";
import { expandScopeSlots } from "../../db/owner/statement-scope";
import { openConnection, runMigrations } from "@signet/core-binding";
import {
	classifyRecallTelemetry,
	hybridRecall as scopedHybridRecall,
	placeTranscriptEvidence,
	MAX_LEXICAL_FALLBACK_SCAN_ROWS,
	ownerVectorPageRows,
	readOwnerVectorsBySource,
	TRANSCRIPT_EVIDENCE_MAX_PAGES,
	TRANSCRIPT_PAGE_BYTES,
	transcriptExcerpt,
} from "./memory-search";
import { ownerBytesFromHex, ownerReadAll } from "../../db/owner/sql";
import type { RecallResult } from "./memory-search";
import { HINT_ONLY_SCORE_CAP } from "../graph/structured-evidence";
import { setActiveTelemetry } from "../../telemetry/usage/telemetry";
import { type LocalScopeHint, localTestReadScope, withLocalReadScope } from "../scope/test-support/local-read-scope";
import type { RecallParams } from "./memory-search";

type ScopedHybridRecallRest = Parameters<typeof scopedHybridRecall> extends [unknown, ...infer Rest] ? Rest : never;
function hybridRecall(
	params: Omit<RecallParams, "readScope"> & LocalScopeHint,
	...rest: ScopedHybridRecallRest
): ReturnType<typeof scopedHybridRecall> {
	return scopedHybridRecall(withLocalReadScope(params), ...rest);
}

describe("hybridRecall", () => {
	let dir = "";
	let prevSignetPath: string | undefined;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "signet-memory-search-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		writeFileSync(join(dir, "agent.yaml"), "name: SearchTest\n");
		prevSignetPath = process.env.SIGNET_PATH;
		process.env.SIGNET_PATH = dir;
		await initDbAccessor(join(dir, "memory", "memories.db"));
	});

	afterEach(async () => {
		setActiveTelemetry(undefined);
		await closeDbAccessor();
		if (prevSignetPath === undefined) {
			delete process.env.SIGNET_PATH;
		} else {
			process.env.SIGNET_PATH = prevSignetPath;
		}
		rmSync(dir, { recursive: true, force: true });
	});

	function testCfg(
		opts: {
			graph?: boolean;
			traversal?: boolean;
			traversalPrimary?: boolean;
			reranker?: boolean;
			rerankerTopN?: number;
		} = {},
	): ResolvedMemoryConfig {
		const raw = loadMemoryConfig(dir);
		const trav = raw.pipelineV2.traversal;
		return {
			...raw,
			search: { ...raw.search, rehearsal_enabled: false, min_score: 0 },
			pipelineV2: {
				...raw.pipelineV2,
				graph: { ...raw.pipelineV2.graph, enabled: opts.graph ?? false },
				traversal: trav
					? {
							...trav,
							enabled: opts.traversal ?? false,
							primary: opts.traversalPrimary ?? trav.primary,
						}
					: undefined,
				reranker: {
					...raw.pipelineV2.reranker,
					enabled: opts.reranker ?? false,
					topN: opts.rerankerTopN ?? raw.pipelineV2.reranker.topN,
				},
			},
		};
	}

	function vectorBlob(values: readonly number[]): Buffer {
		return Buffer.from(new Float32Array(values).buffer);
	}
	function seedSourceChunkVectorFixture(
		db: import("../../db/owner/accessor").WriteDb,
		input: {
			readonly id: string;
			readonly hash: string;
			readonly vector: Buffer;
			readonly sourceId: string;
			readonly chunkText: string;
			readonly now: string;
			readonly sourceType?: string;
		},
	): void {
		db.prepare(
			`INSERT INTO embeddings (
				id, content_hash, vector, dimensions, source_type, source_id,
				chunk_text, created_at, agent_id
			) VALUES (?, ?, ?, 768, ?, ?, ?, ?, 'default')`,
		).run(
			input.id,
			input.hash,
			input.vector,
			input.sourceType ?? "source_chunk",
			input.sourceId,
			input.chunkText,
			input.now,
		);
		syncEmbeddingCompartment(db, "embeddings", input.id, "vec_embeddings");
	}

	function unitVector(): number[] {
		return Array.from({ length: 768 }, (_, index) => (index === 0 ? 1 : 0));
	}

	async function markActiveEmbeddingProfileKnown(): Promise<void> {
		const embedding = loadMemoryConfig(dir).embedding;
		await getDbAccessor().withWriteTxAsync((db) => ensureEmbeddingIndexState(db, embedding));
	}

	function telemetryResponse(source: string): Parameters<typeof classifyRecallTelemetry>[0] {
		const result: RecallResult = {
			id: "memory-1",
			content: "",
			content_length: 0,
			truncated: false,
			score: 0.5,
			source,
			type: "fact",
			tags: null,
			pinned: false,
			importance: 0.5,
			who: "",
			project: null,
			created_at: "2026-01-01T00:00:00.000Z",
		};
		return { results: [result], method: "hybrid", meta: {} };
	}

	it("redacts credentials in recalled memory content without rewriting the stored row", async () => {
		const now = new Date().toISOString();
		const stored = "deploy key note OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwx1234 for staging";
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (id, content, type, agent_id, visibility, created_at, updated_at, updated_by)
				 VALUES (?, ?, 'fact', ?, 'global', ?, ?, 'test')`,
			).run("credential-memory", stored, "agent-a", now, now);
		});

		const response = await hybridRecall(
			{
				query: "deploy key note",
				keywordQuery: "deploy key note",
				limit: 10,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			testCfg(),
			async () => null,
		);

		const recalled = response.results.find((result) => result.id === "credential-memory");
		expect(recalled?.content).toContain("[redacted credential]");
		expect(recalled?.content).not.toContain("sk-proj-");
		expect(
			(
				getDbAccessor().withReadDb((db) =>
					db.prepare("SELECT content FROM memories WHERE id = ?").get("credential-memory"),
				) as {
					content: string;
				}
			).content,
		).toBe(stored);
	});

	it("classifies graph result sources as graph telemetry", async () => {
		expect(classifyRecallTelemetry(telemetryResponse("graph"))).toBe("graph");
		expect(classifyRecallTelemetry(telemetryResponse("ka_traversal"))).toBe("graph");
	});

	it("keeps both recall traversal branches on the owner boundary", async () => {
		const source = readFileSync(join(import.meta.dir, "memory-search.ts"), "utf-8");
		expect(source).not.toMatch(/\btraverseKnowledgeGraph\b/);
		expect(source.match(/traverseKnowledgeGraphViaOwner\(/g) ?? []).toHaveLength(2);
	});

	it("does not classify post-traversal parent reads as graph failures", async () => {
		const source = readFileSync(join(import.meta.dir, "memory-search.ts"), "utf-8");
		const embeddingStart = source.indexOf("let embRows:");
		const embeddingEnd = source.indexOf("const cosineWeight = 0.7", embeddingStart);
		const embeddingBlock = source.slice(embeddingStart, embeddingEnd);
		expect(embeddingBlock).toContain("Traversal embedding re-scoring failed");
		expect(embeddingBlock).not.toContain("recordGraphResult");

		const hydrationStart = source.indexOf("let baseRows:");
		const hydrationEnd = source.indexOf("for (const row of baseRows)", hydrationStart);
		const hydrationBlock = source.slice(hydrationStart, hydrationEnd);
		expect(hydrationBlock).toContain("KA traversal candidate hydration failed");
		expect(hydrationBlock).not.toContain("recordGraphResult");
	});

	it("keeps graph-associated recall reads off parent SQLite", async () => {
		const now = new Date().toISOString();
		await getDbAccessor().withWriteTxAsync(async (db) => {
			db.prepare(
				`INSERT INTO memories (id, content, type, agent_id, created_at, updated_at, updated_by)
				 VALUES ('graph-owner-memory', 'Signet owner-bound graph memory', 'fact', 'default', ?, ?, 'test')`,
			).run(now, now);
			db.prepare(
				`INSERT INTO entities (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
				 VALUES ('graph-owner-entity', 'Signet', 'signet', 'project', 'default', 10, ?, ?)`,
			).run(now, now);
			db.prepare(
				`INSERT INTO entity_aspects (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
				 VALUES ('graph-owner-aspect', 'graph-owner-entity', 'default', 'context', 'context', 0.9, ?, ?)`,
			).run(now, now);
			db.prepare(
				`INSERT INTO entity_attributes (
					id, aspect_id, agent_id, memory_id, kind, content, normalized_content,
					confidence, importance, status, created_at, updated_at
				) VALUES ('graph-owner-attribute', 'graph-owner-aspect', 'default', 'graph-owner-memory',
					'attribute', 'Signet owner-bound graph memory', 'signet owner-bound graph memory', 1, 0.9, 'active', ?, ?)`,
			).run(now, now);
		});

		const accessor = getDbAccessor();
		const originalWithReadDbAsync = accessor.withReadDbAsync;
		const parentGraphReads: string[] = [];
		accessor.withReadDbAsync = async (fn, options) => {
			const source = String(fn);
			if (
				/(memory_entity_mentions|entity_attributes|entity_aspects|entity_dependencies|FROM entities|FROM relations)/.test(
					source,
				)
			) {
				parentGraphReads.push(source);
			}
			return await originalWithReadDbAsync(fn, options);
		};

		try {
			const result = await hybridRecall(
				{
					query: "Signet",
					keywordQuery: "Signet",
					limit: 5,
					agentId: "default",
					readPolicy: "isolated",
					trackRecallAccess: false,
				},
				testCfg({ graph: true, traversal: true }),
				async () => null,
			);
			expect(result.results.map((row) => row.id)).toContain("graph-owner-memory");
		} finally {
			accessor.withReadDbAsync = originalWithReadDbAsync;
		}

		expect(parentGraphReads).toEqual([]);
	});

	it("does not report an owner post-traversal read failure as graph degradation", async () => {
		const now = new Date().toISOString();
		await getDbAccessor().withWriteTxAsync(async (db) => {
			db.prepare(
				`INSERT INTO memories (id, content, type, agent_id, created_at, updated_at, updated_by)
				 VALUES ('graph-owner-failure-memory', 'Signet graph owner failure memory', 'fact', 'default', ?, ?, 'test')`,
			).run(now, now);
			db.prepare(
				`INSERT INTO entities (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
				 VALUES ('graph-owner-failure-entity', 'Signet', 'signet', 'project', 'default', 10, ?, ?)`,
			).run(now, now);
			db.prepare(
				`INSERT INTO entity_aspects (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
				 VALUES ('graph-owner-failure-aspect', 'graph-owner-failure-entity', 'default', 'context', 'context', 0.9, ?, ?)`,
			).run(now, now);
			db.prepare(
				`INSERT INTO entity_attributes (
					id, aspect_id, agent_id, memory_id, kind, content, normalized_content,
					confidence, importance, status, created_at, updated_at
				) VALUES ('graph-owner-failure-attribute', 'graph-owner-failure-aspect', 'default',
					'graph-owner-failure-memory', 'attribute', 'Signet graph owner failure memory',
					'signet graph owner failure memory', 1, 0.9, 'active', ?, ?)`,
			).run(now, now);
		});

		const owner = await getDbOwner();
		const originalSubmit = owner.submit.bind(owner);
		let injected = false;
		owner.submit = <Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions): DbOwnerJobHandle<Result> => {
			if (options.operation === "memory-search.traversal.embedding-rescore") {
				injected = true;
				throw new Error("injected owner embedding read failure");
			}
			return originalSubmit<Result>(request, options);
		};

		try {
			const recall = async () =>
				await hybridRecall(
					{
						query: "Signet",
						keywordQuery: "Signet",
						limit: 5,
						agentId: "default",
						readPolicy: "isolated",
						trackRecallAccess: false,
					},
					testCfg({ graph: true, traversal: true }),
					async () => unitVector(),
				);
			getDbAccessor().withWriteTx((db) => {
				db.prepare("DELETE FROM embedding_index_state").run();
			});
			await recall();
			expect(injected).toBe(false);

			await markActiveEmbeddingProfileKnown();
			const result = await recall();
			expect(result.results.map((row) => row.id)).toContain("graph-owner-failure-memory");
			expect(injected).toBe(true);
			expect(result.meta.graphPartial).toBeUndefined();
			expect(result.meta.graphError).toBeUndefined();
		} finally {
			owner.submit = originalSubmit;
		}
	});

	it("surfaces traversal owner failures as partial recall metadata", async () => {
		const now = new Date().toISOString();
		await getDbAccessor().withWriteTxAsync(async (db) => {
			db.prepare(
				`INSERT INTO memories (id, content, type, agent_id, created_at, updated_at, updated_by)
				 VALUES ('graph-owner-error-memory', 'Signet graph owner error memory', 'fact', 'default', ?, ?, 'test')`,
			).run(now, now);
			db.prepare(
				`INSERT INTO entities (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
				 VALUES ('graph-owner-error-entity', 'Signet', 'signet', 'project', 'default', 10, ?, ?)`,
			).run(now, now);
			db.prepare(
				`INSERT INTO entity_aspects (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
				 VALUES ('graph-owner-error-aspect', 'graph-owner-error-entity', 'default', 'context', 'context', 0.9, ?, ?)`,
			).run(now, now);
			db.prepare(
				`INSERT INTO entity_attributes (
					id, aspect_id, agent_id, memory_id, kind, content, normalized_content,
					confidence, importance, status, created_at, updated_at
				) VALUES ('graph-owner-error-attribute', 'graph-owner-error-aspect', 'default',
					'graph-owner-error-memory', 'attribute', 'Signet graph owner error memory',
					'signet graph owner error memory', 1, 0.9, 'active', ?, ?)`,
			).run(now, now);
		});

		const owner = await getDbOwner();
		const originalSubmit = owner.submit.bind(owner);
		let injected = false;
		owner.submit = (request, options) => {
			if (options.operation === "session-start.graph-traversal.table-check") {
				injected = true;
				const error = Object.assign(new Error("injected graph owner admission failure"), {
					code: "DB_OWNER_QUEUE_FULL",
				});
				throw error;
			}
			return originalSubmit(request, options);
		};

		try {
			const result = await hybridRecall(
				{
					query: "Signet",
					keywordQuery: "Signet",
					limit: 5,
					agentId: "default",
					readPolicy: "isolated",
					trackRecallAccess: false,
				},
				testCfg({ graph: true, traversal: true }),
				async () => null,
			);
			expect(injected).toBe(true);
			expect(result.results.map((row) => row.id)).toContain("graph-owner-error-memory");
			expect(result.meta.partial).toBe(true);
			expect(result.meta.graphPartial).toBe(true);
			expect(result.meta.degradation).toBe("graph_traversal_failed");
			expect(result.meta.graphError).toEqual({
				channel: "graph_traversal",
				code: "graph_traversal_failed",
				message: "Knowledge graph traversal was unavailable.",
			});
		} finally {
			owner.submit = originalSubmit;
		}
	});

	function seedUnbackedOntologyClaim(opts: {
		readonly id: string;
		readonly agentId?: string;
		readonly entity: string;
		readonly aspect: string;
		readonly group: string;
		readonly claim: string;
		readonly content: string;
		readonly evidencePath: string;
	}): void {
		const now = new Date().toISOString();
		const agentId = opts.agentId ?? "default";
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO entities (
					id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at
				) VALUES (?, ?, ?, 'project', ?, 1, ?, ?)`,
			).run(`ent-${opts.id}`, opts.entity, opts.entity.toLowerCase(), agentId, now, now);
			db.prepare(
				`INSERT INTO entity_aspects (
					id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, 0.9, ?, ?)`,
			).run(`asp-${opts.id}`, `ent-${opts.id}`, agentId, opts.aspect, opts.aspect, now, now);
			db.prepare(
				`INSERT INTO entity_attributes (
					id, aspect_id, agent_id, memory_id, kind, content, normalized_content,
					confidence, importance, status, group_key, claim_key, proposal_evidence, created_at, updated_at
				) VALUES (?, ?, ?, NULL, 'attribute', ?, ?, 0.96, 0.82, 'active', ?, ?, ?, ?, ?)`,
			).run(
				opts.id,
				`asp-${opts.id}`,
				agentId,
				opts.content,
				opts.content.toLowerCase(),
				opts.group,
				opts.claim,
				JSON.stringify([{ source_kind: "transcript", source_path: opts.evidencePath, quote: opts.content }]),
				now,
				now,
			);
		});
	}

	it("keeps aggregate-created memories out of aggregate recall only", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, source_type, source_id, agent_id, visibility, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', ?, ?, ?, 'global', ?, ?, 'test')`,
			).run(
				"aggregate-created-memory",
				"alpha aggregate-created stale summary",
				"aggregate-recall",
				"aggregate-recall:old-key",
				"agent-a",
				now,
				now,
			);
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', ?, 'global', ?, ?, 'test')`,
			).run("ordinary-memory", "alpha ordinary source evidence", "agent-a", now, now);
		});

		const normal = await hybridRecall(
			{
				query: "alpha",
				keywordQuery: "alpha",
				limit: 5,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			async () => null,
		);
		expect(normal.results.map((row) => row.id)).toContain("aggregate-created-memory");

		const aggregate = await hybridRecall(
			{
				query: "alpha",
				keywordQuery: "alpha",
				limit: 5,
				aggregate: true,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			async () => null,
		);
		expect(aggregate.results.map((row) => row.id)).not.toContain("aggregate-created-memory");
		expect(aggregate.results.map((row) => row.id)).toContain("ordinary-memory");
	});

	it("keeps recall memory-only even when legacy expand is requested", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, source_id, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', ?, ?, ?, ?, 'test')`,
			).run("mem-a", "alpha retrieval context", "sess-shared", "agent-a", now, now);

			db.prepare(
				`INSERT INTO session_transcripts (
					session_key, content, harness, project, agent_id, created_at, updated_at
				) VALUES (?, ?, 'codex', ?, ?, ?, ?)`,
			).run("sess-shared", "agent-a transcript context", "proj-a", "agent-a", now, now);

			db.prepare(
				`INSERT INTO session_transcripts (
					session_key, content, harness, project, agent_id, created_at, updated_at
				) VALUES (?, ?, 'codex', ?, ?, ?, ?)`,
			).run("sess-shared", "agent-b transcript context", "proj-b", "agent-b", now, now);
		});

		const result = await hybridRecall(
			{
				query: "alpha retrieval context",
				keywordQuery: "alpha retrieval context",
				limit: 5,
				agentId: "agent-a",
				readPolicy: "isolated",
				expand: true,
			},
			loadMemoryConfig(dir),
			async () => null,
		);

		expect(result.results.map((row) => row.id)).toContain("mem-a");
		expect(result.results.find((row) => row.id === "mem-a")?.content).not.toContain("[Transcript excerpt]");
		expect(result).not.toHaveProperty("sources");
		expect(JSON.stringify(result)).not.toContain("agent-a transcript context");
		expect(JSON.stringify(result)).not.toContain("agent-b transcript context");
		expect(result.meta.totalReturned).toBe(result.results.length);
		expect(result.meta.noHits).toBe(false);
	});

	it("returns no-hit metadata when recall finds nothing", async () => {
		const result = await hybridRecall(
			{
				query: "nothing to see here",
				keywordQuery: "nothing to see here",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			async () => null,
		);

		expect(result.results).toEqual([]);
		expect(result.meta).toMatchObject({
			totalReturned: 0,
			hasSupplementary: false,
			noHits: true,
		});
		expect(result.meta.timings.totalMs).toBeGreaterThanOrEqual(0);
		expect(result.meta.timings.stages.map((stage) => stage.name)).toEqual(
			expect.arrayContaining([
				"memory_fts",
				"hints_fts",
				"query_embedding_wait",
				"flat_score_merge",
				"final_rank",
				"source_chunk_vector_fallback",
				"native_artifact_fallback",
			]),
		);
		for (const stage of result.meta.timings.stages) {
			expect(stage.durationMs).toBeGreaterThanOrEqual(0);
		}
	});

	it("returns lexical hits through the LIKE bridge while FTS backfill is deferred", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', 'global', ?, ?, 'test')`,
			).run("deferred-fts-memory", "deferred startup lexical bridge", now, now);
			db.exec("DELETE FROM memories_fts");
		});
		setFtsIndexIncomplete(true);

		const result = await hybridRecall(
			{
				query: "deferred startup lexical bridge",
				keywordQuery: "deferred startup lexical bridge",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			testCfg(),
			async () => null,
		);

		expect(result.results.map((row) => row.id)).toContain("deferred-fts-memory");
		expect(result.meta.partial).toBe(true);
		expect(
			getDbAccessor().withReadDb(
				(db) => (db.prepare("SELECT COUNT(*) AS count FROM memories_fts_docsize").get() as { count: number }).count,
			),
		).toBe(0);
	});

	it("supplements partial FTS results and reports degraded lexical coverage", async () => {
		const events: Array<{ event: string; properties: Record<string, unknown> }> = [];
		setActiveTelemetry({
			record: (event: string, properties: Readonly<Record<string, string | number | boolean | null>>) =>
				events.push({ event, properties: { ...properties } }),
		} as never);
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', 'global', ?, ?, 'test')`,
			).run("indexed-fts-memory", "partial indexing probe alpha", now, now);
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', 'global', ?, ?, 'test')`,
			).run("deferred-fts-memory-2", "partial indexing probe beta", now, now);
			db.exec("DELETE FROM memories_fts");
			db.prepare(
				`INSERT INTO memories_fts(rowid, content)
				 SELECT rowid, content FROM memories WHERE id = ?`,
			).run("indexed-fts-memory");
		});
		setFtsIndexIncomplete(true);

		const result = await hybridRecall(
			{
				query: "partial indexing probe",
				keywordQuery: "partial indexing probe",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			testCfg(),
			async () => null,
		);

		expect(result.results.map((row) => row.id)).toEqual(
			expect.arrayContaining(["indexed-fts-memory", "deferred-fts-memory-2"]),
		);
		expect(result.meta.partial).toBe(true);
		expect(events).toContainEqual({
			event: "recall.performed",
			properties: expect.objectContaining({ partial: true, degradation: "fts_incomplete" }),
		});
	});

	it("caps the synchronous lexical fallback scan at the DB-owner work budget", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', 'global', ?, ?, 'test')`,
			).run("old-fallback-target", "bounded fallback target only", now, now);
			db.prepare(
				`WITH RECURSIVE filler(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM filler WHERE n<?)
				INSERT INTO memories(id,content,type,agent_id,visibility,created_at,updated_at,updated_by)
				SELECT 'fallback-filler-'||n,'unrelated filler row','fact','default','global',?,?,'test' FROM filler ORDER BY n`,
			).run(MAX_LEXICAL_FALLBACK_SCAN_ROWS, now, now);
			db.exec("DELETE FROM memories_fts");
		});
		setFtsIndexIncomplete(true);

		const result = await hybridRecall(
			{
				query: "bounded fallback target only",
				keywordQuery: "bounded fallback target only",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			testCfg(),
			async () => null,
		);

		expect(result.meta.partial).toBe(true);
		expect(result.results.map((row) => row.id)).not.toContain("old-fallback-target");
	});

	it("reads FTS completeness from cached state without per-recall count queries", async () => {
		setFtsIndexIncomplete(true);
		for (let index = 0; index < 100; index++) {
			expect(isFtsIndexIncomplete()).toBe(true);
		}

		setFtsIndexIncomplete(false);
		for (let index = 0; index < 100; index++) {
			expect(isFtsIndexIncomplete()).toBe(false);
		}
	});

	it("returns source-provenanced ontology claims as first-class recall results", async () => {
		seedUnbackedOntologyClaim({
			id: "attr-artbat-invoice",
			entity: "ARTBAT / Arbat ForComp",
			aspect: "billing_context",
			group: "invoice_followup",
			claim: "maksym_request_2026_06_29",
			content:
				"Updated invoice context: current ARTBAT / Arbat ForComp invoice is €1,000, and separate outstanding 2025 ARTBAT balance is €2,000 for Maksym Getman.",
			evidencePath: "/home/nicholai/.agents/dreaming/2026-06-29-cron-2230/dreaming-log.md:32",
		});

		const result = await hybridRecall(
			{
				query: "how much were the Artbat invoices for Maksym Getman?",
				keywordQuery: "how much were the Artbat invoices for Maksym Getman?",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			testCfg({ graph: true }),
			async () => null,
		);

		expect(result.results[0]).toMatchObject({
			id: "ontology-claim:attr-artbat-invoice",
			source: "ontology_claim",
			type: "ontology_claim",
			source_id: "attr-artbat-invoice",
			source_path: "/home/nicholai/.agents/dreaming/2026-06-29-cron-2230/dreaming-log.md:32",
		});
		expect(result.results[0]?.content).toContain("€1,000");
		expect(result.results[0]?.content).toContain("€2,000");
		expect(result.meta.noHits).toBe(false);
	});

	it("does not use ontology-only claims under memory project filters", async () => {
		seedUnbackedOntologyClaim({
			id: "attr-project-filtered",
			entity: "ARTBAT / Arbat ForComp",
			aspect: "billing_context",
			group: "invoice_followup",
			claim: "maksym_request_2026_06_29",
			content: "Current ARTBAT invoice is €1,000 for Maksym Getman.",
			evidencePath: "dreaming-log.md:1",
		});

		const result = await hybridRecall(
			{
				query: "how much was the Artbat invoice for Maksym Getman?",
				keywordQuery: "how much was the Artbat invoice for Maksym Getman?",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
				project: "some-project",
			},
			testCfg({ graph: true }),
			async () => null,
		);

		expect(result.results.find((row) => row.id.startsWith("ontology-claim:"))).toBeUndefined();
	});

	it("returns provider-generic source chunk vector fallback hits", async () => {
		await markActiveEmbeddingProfileKnown();
		await repairVectorAdmissionThroughOwner(await getDbOwner());
		const now = new Date().toISOString();
		const vec = unitVector();
		getDbAccessor().withWriteTx((db) => {
			seedSourceChunkVectorFixture(db, {
				id: "emb-generic-source",
				hash: "hash-generic-source",
				vector: vectorBlob(vec),
				sourceId: "obsidian:vault:generic.md#overview:1-1:0",
				chunkText:
					"source_id: obsidian:vault\nsource_provider: obsidian\nsource_path: /vault/generic.md\nGeneric source chunk fallback marker.",
				now,
			});
		});

		const result = await hybridRecall(
			{
				query: "Generic source chunk fallback marker",
				keywordQuery: "Generic source chunk fallback marker",
				limit: 3,
				agentId: "default",
				readPolicy: "isolated",
			},
			testCfg(),
			async () => vec,
		);

		expect(result.results[0]).toMatchObject({
			source: "source_obsidian",
			type: "source_chunk",
			source_path: "/vault/generic.md",
			supplementary: true,
		});
	});

	it("can restrict recall to source-backed artifacts", async () => {
		await markActiveEmbeddingProfileKnown();
		await repairVectorAdmissionThroughOwner(await getDbOwner());
		const now = new Date().toISOString();
		const vec = unitVector();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, source_id, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'decision', ?, 'default', ?, ?, 'test')`,
			).run("mem-source-only-regular", "source only marker regular memory", "sess-source-only", now, now);
			seedSourceChunkVectorFixture(db, {
				id: "emb-source-only",
				hash: "hash-source-only",
				vector: vectorBlob(vec),
				sourceId: "obsidian:vault:source-only.md#overview:1-1:0",
				chunkText:
					"source_id: obsidian:vault\nsource_provider: obsidian\nsource_path: /vault/source-only.md\nsource only marker source artifact.",
				now,
			});
		});

		const result = await hybridRecall(
			{
				query: "source only marker",
				keywordQuery: "source only marker",
				limit: 3,
				agentId: "default",
				readPolicy: "isolated",
				sourceOnly: true,
			},
			testCfg(),
			async () => vec,
		);

		expect(result.results.map((row) => row.id)).not.toContain("mem-source-only-regular");
		expect(result.results[0]).toMatchObject({
			source: "source_obsidian",
			type: "source_chunk",
			source_path: "/vault/source-only.md",
			supplementary: true,
		});
	});

	it("refills capped recall responses after suppressing repeated session rows", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			const stmt = db.prepare(
				`INSERT INTO memories (
					id, content, type, source_id, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', ?, 'default', ?, ?, 'test')`,
			);
			for (let index = 1; index <= 4; index++) {
				stmt.run(
					`mem-refill-${index}`,
					`dedupe refill marker shared context ${index}`,
					`sess-refill-${index}`,
					now,
					now,
				);
			}
		});

		const params = {
			query: "dedupe refill marker shared context",
			keywordQuery: "dedupe refill marker shared context",
			sessionKey: "sess-refill",
		} as const;

		const first = await hybridRecall({ ...params, limit: 1 }, testCfg(), async () => null);
		expect(first.results).toHaveLength(1);

		const second = await hybridRecall({ ...params, limit: 2 }, testCfg(), async () => null);
		expect(second.results).toHaveLength(2);
		expect(second.results.map((row) => row.id)).not.toContain(first.results[0]?.id);
		expect(second.meta.dedupe).toMatchObject({
			enabled: true,
			suppressed: 1,
		});
	});

	it("recalls imported source artifacts through the source-backed fallback", async () => {
		await indexExternalMemoryArtifact({
			agentId: "default",
			sourcePath: "imports/source-csv/contacts.csv#rows-1-1",
			sourceKind: "source_import_csv_chunk",
			harness: "dashboard-import",
			content: "name,email\nAda,ada@example.com\n",
			sourceMtimeMs: Date.now(),
			sourceId: "source-csv",
			sourceRoot: "contacts.csv",
			sourceExternalId: "csv-hash",
			sourceMeta: { representation: "table-row-range", rowStart: 1, rowEnd: 1 },
		});

		const result = await hybridRecall(
			{
				query: "ada@example.com",
				keywordQuery: "ada@example.com",
				limit: 3,
				agentId: "default",
				readPolicy: "isolated",
				sourceOnly: true,
			},
			testCfg(),
			async () => null,
		);

		expect(result.results[0]).toMatchObject({
			source: "source_import",
			type: "source_import_csv_chunk",
			source_id: "source-csv",
			source_path: "imports/source-csv/contacts.csv#rows-1-1",
		});
		expect(result.results[0]?.content).toContain("Ada");
	});

	it("adds bounded transcript evidence from the requesting agent's own transcripts", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			const memory = db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by, is_deleted
				) VALUES (?, ?, 'fact', ?, 'global', ?, ?, 'test', 0)`,
			);
			for (let index = 0; index < 4; index++) {
				memory.run(`mem-speyer-${index}`, `The user is planning a Speyer trip, note ${index}.`, "agent-a", now, now);
			}
			const transcript = db.prepare(
				`INSERT INTO memory_artifacts (
					agent_id, source_path, source_sha256, source_kind, session_id, session_token,
					harness, captured_at, content, updated_at, is_deleted
				) VALUES (?, ?, ?, 'transcript', ?, ?, 'claude-code', ?, ?, ?, ?)`,
			);
			const add = (agent: string, session: string, content: string, deleted = 0): void => {
				transcript.run(
					agent,
					`transcripts/${session}.jsonl`,
					createHash("sha256").update(session).digest("hex"),
					session,
					`token-${session}`,
					now,
					content,
					now,
					deleted,
				);
			};
			add("agent-a", "own-speyer", "user: What is the Speyer tourism board phone number? assistant: +49 6232 142.");
			add("agent-a", "own-deleted", "user: Speyer tourism board phone number again? assistant: deleted copy.", 1);
			add("agent-b", "other-speyer", "user: Speyer tourism board phone number for agent b.");
			db.prepare(
				`INSERT INTO memory_artifacts (
					agent_id, source_path, source_sha256, source_kind, session_id, session_token,
					harness, started_at, captured_at, content, updated_at, is_deleted
				) VALUES ('agent-a', ?, ?, 'transcript', ?, ?, 'claude-code', ?, ?, ?, ?, 0)`,
			).run(
				"transcripts/long-ferry.jsonl",
				createHash("sha256").update("long-ferry").digest("hex"),
				"long-ferry",
				"token-long-ferry",
				new Date(Date.now() - 3 * 86_400_000).toISOString(),
				now,
				"user: When does the Mannheim harbor ferry leave? assistant: Hourly from 08:00.",
				now,
			);
		});

		const recall = async (overrides: Partial<Parameters<typeof hybridRecall>[0]> = {}, limit = 3) =>
			await hybridRecall(
				{
					query: "Speyer tourism board phone number",
					limit,
					agentId: "agent-a",
					readPolicy: "isolated",
					trackRecallAccess: false,
					...overrides,
				},
				testCfg(),
				async () => null,
			);

		const result = await recall();
		expect(result.results).toHaveLength(3);
		const transcripts = result.results.filter((row) => row.id.startsWith("transcript:"));
		expect(transcripts.map((row) => row.session_id)).toEqual(["own-speyer"]);
		expect(transcripts[0]?.content).toContain("+49 6232 142");
		expect(transcripts[0]?.supplementary).toBe(true);
		expect(result.results.at(-1)?.id).toBe("transcript:own-speyer");
		expect(result.meta.transcriptEvidence).toEqual({ returned: 1, ranking: "keyword" });

		const filtered = await recall({ type: "fact" });
		expect(filtered.results.some((row) => row.id.startsWith("transcript:"))).toBe(false);

		const yesterday = new Date(Date.now() - 86_400_000).toISOString();
		const since = await recall({ since: yesterday });
		expect(since.results.filter((row) => row.id.startsWith("transcript:")).map((row) => row.id)).toEqual([
			"transcript:own-speyer",
		]);
		const until = await recall({ until: yesterday });
		expect(until.results.some((row) => row.id.startsWith("transcript:"))).toBe(false);
		const ferry = { query: "Mannheim harbor ferry" };
		const ferrySince = await recall({ ...ferry, since: yesterday });
		expect(ferrySince.results.some((row) => row.id === "transcript:long-ferry")).toBe(false);
		const ferryUntil = await recall({ ...ferry, until: yesterday });
		expect(ferryUntil.results.map((row) => row.id)).toContain("transcript:long-ferry");

		const disabledCfg = testCfg();
		const disabled = await hybridRecall(
			{ query: "Speyer tourism board phone number", limit: 3, agentId: "agent-a", readPolicy: "isolated" },
			{ ...disabledCfg, search: { ...disabledCfg.search, transcript_evidence_limit: 0 } },
			async () => null,
		);
		expect(disabled.results.some((row) => row.id.startsWith("transcript:"))).toBe(false);
	});

	it("returns transcript evidence from a transcript larger than one DB owner result", async () => {
		const now = new Date().toISOString();
		const filler = "user: unrelated planning chatter about other cities and trains. ".repeat(25_000);
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts (
					agent_id, source_path, source_sha256, source_kind, session_id, session_token,
					harness, captured_at, content, updated_at, is_deleted
				) VALUES ('agent-a', ?, ?, 'transcript', ?, ?, 'claude-code', ?, ?, ?, 0)`,
			).run(
				"transcripts/large-speyer.jsonl",
				createHash("sha256").update("large-speyer").digest("hex"),
				"large-speyer",
				"token-large-speyer",
				now,
				`${filler}user: What is the Speyer tourism board phone number? assistant: +49 6232 142.`,
				now,
			);
		});

		const result = await hybridRecall(
			{
				query: "Speyer tourism board phone number",
				limit: 3,
				agentId: "agent-a",
				readPolicy: "isolated",
				trackRecallAccess: false,
			},
			testCfg(),
			async () => null,
		);

		expect(filler.length).toBeGreaterThan(MAX_DB_OWNER_RESULT_BYTES);
		expect(result.meta.transcriptEvidence).toEqual({ returned: 1, ranking: "keyword" });
		const transcript = result.results.find((row) => row.id === "transcript:large-speyer");
		expect(transcript?.content).toContain("+49 6232 142");
		expect(transcript?.truncated).toBe(true);
	});

	it("drops transcript evidence whose row leaves the agent scope between reads", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts (
					agent_id, source_path, source_sha256, source_kind, session_id, session_token,
					harness, captured_at, content, updated_at, is_deleted
				) VALUES ('agent-a', ?, ?, 'transcript', ?, ?, 'claude-code', ?, ?, ?, 0)`,
			).run(
				"transcripts/moved-speyer.jsonl",
				createHash("sha256").update("moved-speyer").digest("hex"),
				"moved-speyer",
				"token-moved-speyer",
				now,
				"user: What is the Speyer tourism board phone number? assistant: +49 6232 142.",
				now,
			);
		});
		const owner = await getDbOwner();
		const originalSubmit = owner.submit.bind(owner);
		let contentReads = 0;
		owner.submit = <Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions): DbOwnerJobHandle<Result> => {
			if (options.operation === "memory-search.transcript-evidence.content" && contentReads++ === 0) {
				getDbAccessor().withWriteTx((db) => {
					db.prepare("UPDATE memory_artifacts SET agent_id = 'agent-b' WHERE session_id = 'moved-speyer'").run();
				});
			}
			return originalSubmit<Result>(request, options);
		};

		try {
			const result = await hybridRecall(
				{
					query: "Speyer tourism board phone number",
					limit: 3,
					agentId: "agent-a",
					readPolicy: "isolated",
					trackRecallAccess: false,
				},
				testCfg(),
				async () => null,
			);
			expect(contentReads).toBeGreaterThan(0);
			expect(result.results.some((row) => row.id === "transcript:moved-speyer")).toBe(false);
			expect(result.meta.transcriptEvidence).toEqual({ returned: 0, ranking: "keyword" });
		} finally {
			owner.submit = originalSubmit;
		}
	});

	it("reads transcript content past a NUL character", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts (
					agent_id, source_path, source_sha256, source_kind, session_id, session_token,
					harness, captured_at, content, updated_at, is_deleted
				) VALUES ('agent-a', ?, ?, 'transcript', ?, ?, 'claude-code', ?, ?, ?, 0)`,
			).run(
				"transcripts/nul-speyer.jsonl",
				createHash("sha256").update("nul-speyer").digest("hex"),
				"nul-speyer",
				"token-nul-speyer",
				now,
				"user: What is the Speyer tourism board phone number?\u0000 assistant: +49 6232 142, café hours 9 to 5.",
				now,
			);
		});

		const result = await hybridRecall(
			{
				query: "Speyer tourism board phone number",
				limit: 3,
				agentId: "agent-a",
				readPolicy: "isolated",
				trackRecallAccess: false,
			},
			testCfg(),
			async () => null,
		);

		const transcript = result.results.find((row) => row.id === "transcript:nul-speyer");
		expect(transcript?.content).toContain("+49 6232 142, café hours");
		expect(transcript?.truncated).toBe(false);
	});

	it("keeps a multibyte character split across transcript pages whole", async () => {
		const now = new Date().toISOString();
		const lead = " user: What is the Speyer tourism board phone number? assistant: +49 6232 142, caf";
		const content = `${"x".repeat(TRANSCRIPT_PAGE_BYTES - 1 - lead.length)}${lead}é hours 9 to 5.`;
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts (
					agent_id, source_path, source_sha256, source_kind, session_id, session_token,
					harness, captured_at, content, updated_at, is_deleted
				) VALUES ('agent-a', ?, ?, 'transcript', ?, ?, 'claude-code', ?, ?, ?, 0)`,
			).run(
				"transcripts/split-speyer.jsonl",
				createHash("sha256").update("split-speyer").digest("hex"),
				"split-speyer",
				"token-split-speyer",
				now,
				content,
				now,
			);
		});

		const result = await hybridRecall(
			{
				query: "Speyer tourism board phone number",
				limit: 3,
				agentId: "agent-a",
				readPolicy: "isolated",
				trackRecallAccess: false,
			},
			testCfg(),
			async () => null,
		);

		expect(Buffer.byteLength(content.slice(0, content.indexOf("é")))).toBe(TRANSCRIPT_PAGE_BYTES - 1);
		const transcript = result.results.find((row) => row.id === "transcript:split-speyer");
		expect(transcript?.content).toContain("+49 6232 142, café hours");
	});

	it("caps the transcript pages one recall reads", async () => {
		const now = new Date().toISOString();
		const filler = " user: unrelated planning chatter about other cities and trains.".repeat(140_000);
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts (
					agent_id, source_path, source_sha256, source_kind, session_id, session_token,
					harness, captured_at, content, updated_at, is_deleted
				) VALUES ('agent-a', ?, ?, 'transcript', ?, ?, 'claude-code', ?, ?, ?, 0)`,
			).run(
				"transcripts/huge-speyer.jsonl",
				createHash("sha256").update("huge-speyer").digest("hex"),
				"huge-speyer",
				"token-huge-speyer",
				now,
				`user: What is the Speyer tourism board phone number? assistant: +49 6232 142.${filler}`,
				now,
			);
		});
		const owner = await getDbOwner();
		const originalSubmit = owner.submit.bind(owner);
		let contentReads = 0;
		owner.submit = <Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions): DbOwnerJobHandle<Result> => {
			if (options.operation === "memory-search.transcript-evidence.content") contentReads++;
			return originalSubmit<Result>(request, options);
		};

		try {
			const result = await hybridRecall(
				{
					query: "Speyer tourism board phone number",
					limit: 3,
					agentId: "agent-a",
					readPolicy: "isolated",
					trackRecallAccess: false,
				},
				testCfg(),
				async () => null,
			);
			expect(filler.length).toBeGreaterThan(TRANSCRIPT_PAGE_BYTES * TRANSCRIPT_EVIDENCE_MAX_PAGES);
			expect(contentReads).toBe(TRANSCRIPT_EVIDENCE_MAX_PAGES);
			const transcript = result.results.find((row) => row.id === "transcript:huge-speyer");
			expect(transcript?.content).toContain("+49 6232 142");
			expect(transcript?.truncated).toBe(true);
		} finally {
			owner.submit = originalSubmit;
		}
	});

	it("reads more vectors than one DB owner result holds, decoded", async () => {
		const now = new Date().toISOString();
		const vectorFor = (index: number) =>
			Array.from({ length: 768 }, (_, dim) => (dim === index % 768 ? 1 : dim === 767 ? 0.5 : 0));
		const sourceIds = Array.from({ length: 400 }, (_, index) => `mem-vector-${index}`);
		getDbAccessor().withWriteTx((db) => {
			const insert = db.prepare(
				`INSERT INTO embeddings (
					id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id
				) VALUES (?, ?, ?, 768, 'memory', ?, '', ?, 'default')`,
			);
			sourceIds.forEach((sourceId, index) => {
				insert.run(`emb-${index}`, `hash-${index}`, vectorBlob(vectorFor(index)), sourceId, now);
			});
			insert.run("emb-0-chunk-2", "hash-0-chunk-2", vectorBlob(vectorFor(1)), "mem-vector-0", now);
			db.prepare(
				`INSERT INTO embeddings (
					id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id
				) VALUES (?, ?, ?, ?, ?, ?, '', ?, 'default')`,
			).run(
				"emb-1-old-profile",
				"hash-1-old-profile",
				vectorBlob(Array(384).fill(1)),
				384,
				"memory",
				"mem-vector-1",
				now,
			);
			db.prepare(
				`INSERT INTO embeddings (
					id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id
				) VALUES (?, ?, ?, 768, 'transcript', ?, '', ?, 'default')`,
			).run("emb-2-transcript", "hash-2-transcript", vectorBlob(vectorFor(5)), "mem-vector-2", now);
			db.prepare(
				`WITH RECURSIVE corpus(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM corpus WHERE n<6020)
				 INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id)
				 SELECT 'unrelated-'||n,'unrelated-hash-'||n,?,768,'memory','unrelated-memory-'||n,'',?,'default' FROM corpus`,
			).run(vectorBlob(vectorFor(0)), now);
			db.exec("ANALYZE");
		});
		const owner = await getDbOwner(getDbAccessorPath());
		const pages: number[] = [];

		const vectors = await readOwnerVectorsBySource(
			sourceIds,
			768,
			async (sql, params, pageRows) => {
				const bindings = params.map((param) => {
					if (typeof param === "string" || typeof param === "number") return param;
					throw new Error("unexpected vector page binding");
				});
				const plan = getDbAccessor().withReadDb((db) => {
					const explained = expandScopeSlots(db, `EXPLAIN QUERY PLAN ${sql}`, bindings);
					return db
						.prepare(explained.sql)
						.all(...explained.params)
						.flatMap((row) => (typeof row === "object" && row !== null && "detail" in row ? [String(row.detail)] : []));
				});
				expect(plan.filter((detail) => /(?:SCAN e\b|SEARCH e USING INTEGER PRIMARY KEY)/.test(detail))).toEqual([]);
				expect(plan.some((detail) => /SEARCH e USING INDEX .*source_id=/.test(detail))).toBe(true);
				const rows = await ownerReadAll<{ rowid: number; source_id: string; vector_hex: string | null }>(
					owner,
					sql,
					params,
					{
						operation: "test.vector-pages",
						workloadClass: "foreground",
						estimatedWorkUnits: pageRows,
						deadlineMs: 30_000,
					},
				);
				pages.push(rows.length);
				return rows;
			},
			localAllReadScope({ kind: "all" }),
		);

		expect(400 * 768 * 4).toBeGreaterThan(MAX_DB_OWNER_RESULT_BYTES);
		expect(vectors).toHaveLength(401);
		expect(Math.max(...pages)).toBeLessThanOrEqual(ownerVectorPageRows(768));
		const byId = new Map(vectors.map((row) => [row.source_id, row.vector]));
		expect(byId.get("mem-vector-399")?.length).toBe(768);
		expect(byId.get("mem-vector-399")?.[399]).toBe(1);
		expect(byId.get("mem-vector-399")?.[767]).toBe(0.5);
		expect(vectors.filter((row) => row.source_id === "mem-vector-0")).toHaveLength(2);
		expect(vectors.filter((row) => row.source_id === "mem-vector-1")).toHaveLength(1);
		expect(vectors.filter((row) => row.source_id === "mem-vector-2")).toHaveLength(1);
		expect(vectors.every((row) => row.vector.length === 768)).toBe(true);
	});

	it("decodes DB owner hex and rejects malformed hex", async () => {
		const bytes = Uint8Array.from([0, 1, 127, 128, 255]);
		expect(ownerBytesFromHex(Buffer.from(bytes).toString("hex").toUpperCase())).toEqual(bytes);
		expect(ownerBytesFromHex("")).toEqual(new Uint8Array(0));
		expect(() => ownerBytesFromHex("00zz")).toThrow("invalid hex blob");
		expect(() => ownerBytesFromHex("abc")).toThrow("invalid hex blob");
	});

	it("skips vector blobs whose size disagrees with their declared dimensions", async () => {
		const now = new Date().toISOString();
		const sourceIds = Array.from({ length: 200 }, (_, index) => `mem-oversized-${index}`);
		getDbAccessor().withWriteTx((db) => {
			const insert = db.prepare(
				`INSERT INTO embeddings (
					id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id
				) VALUES (?, ?, ?, 768, 'memory', ?, '', ?, 'default')`,
			);
			sourceIds.forEach((sourceId, index) => {
				insert.run(`emb-oversized-${index}`, `hash-oversized-${index}`, vectorBlob(Array(3072).fill(1)), sourceId, now);
			});
			insert.run("emb-oversized-valid", "hash-oversized-valid", vectorBlob(Array(768).fill(1)), "mem-oversized-0", now);
		});
		const owner = await getDbOwner(getDbAccessorPath());

		const vectors = await readOwnerVectorsBySource(
			sourceIds,
			768,
			async (sql, params, pageRows) =>
				ownerReadAll<{ rowid: number; source_id: string; vector_hex: string | null }>(owner, sql, params, {
					operation: "test.vector-pages",
					workloadClass: "foreground",
					estimatedWorkUnits: pageRows,
					deadlineMs: 30_000,
				}),
			localAllReadScope({ kind: "all" }),
		);

		expect(ownerVectorPageRows(768) * 3072 * 4 * 2).toBeGreaterThan(MAX_DB_OWNER_RESULT_BYTES);
		expect(vectors).toHaveLength(1);
		expect(vectors[0]?.source_id).toBe("mem-oversized-0");
		expect(vectors[0]?.vector.length).toBe(768);
	});

	it("places transcript excerpts by cross-encoder relevance against the bottom results", async () => {
		const row = (id: string, content: string): RecallResult => ({
			id,
			content,
			content_length: content.length,
			truncated: false,
			score: 0.5,
			source: id.startsWith("transcript:") ? "transcript" : "sec",
			type: id.startsWith("transcript:") ? "transcript" : "fact",
			tags: null,
			pinned: false,
			importance: 0.5,
			who: "test",
			project: null,
			created_at: "2026-01-01T00:00:00.000Z",
		});
		const memories = ["m1", "m2", "m3", "m4"].map((id) => row(id, `memory ${id}`));
		const relevant = row("transcript:relevant", "relevant excerpt");
		const noise = row("transcript:noise", "noise excerpt");
		const extra = row("transcript:extra", "relevant extra excerpt");
		const byContent = (weights: Record<string, number>) => async (_query: string, documents: readonly string[]) =>
			documents.map((document) => weights[document] ?? 0);

		const placed = await placeTranscriptEvidence(
			memories,
			[relevant, noise],
			2,
			4,
			"query",
			byContent({ "relevant excerpt": 9, "memory m3": 5, "memory m4": 1, "noise excerpt": -3 }),
		);
		expect(placed.results.map((r) => r.id)).toEqual(["m1", "m2", "transcript:relevant", "m3"]);
		expect(placed).toMatchObject({ returned: 1, ranking: "cross-encoder" });

		const capped = await placeTranscriptEvidence(
			memories,
			[relevant, extra, noise],
			2,
			4,
			"query",
			byContent({ "relevant excerpt": 9, "relevant extra excerpt": 8, "noise excerpt": 7 }),
		);
		expect(capped.results.filter((r) => r.id.startsWith("transcript:")).map((r) => r.id)).toEqual([
			"transcript:relevant",
			"transcript:extra",
		]);
		expect(capped.results).toHaveLength(4);

		const fallback = await placeTranscriptEvidence(memories, [relevant, noise], 2, 4, "query", async () => {
			throw new Error("cross-encoder loading");
		});
		expect(fallback.results.map((r) => r.id)).toEqual(["m1", "m2", "transcript:relevant", "transcript:noise"]);
		expect(fallback.ranking).toBe("keyword");
	});

	it("skips source chunk vector fallback for project-scoped recall", async () => {
		const now = new Date().toISOString();
		const vec = unitVector();
		getDbAccessor().withWriteTx((db) => {
			const artifact = db.prepare(
				`INSERT INTO memory_artifacts (
					agent_id, source_path, source_sha256, source_kind, session_id,
					session_token, project, harness, captured_at, content, updated_at
				) VALUES (
					'default', ?, ?, 'source_obsidian_markdown', ?, ?, ?, 'obsidian', ?, ?, ?
				)`,
			);
			artifact.run(
				"/workspace/project-a/source-a.md",
				createHash("sha256").update("project-a").digest("hex"),
				"source-a",
				"token-a",
				"/workspace/project-a",
				now,
				"project-a source artifact",
				now,
			);
			artifact.run(
				"/workspace/project-b/source-b.md",
				createHash("sha256").update("project-b").digest("hex"),
				"source-b",
				"token-b",
				"/workspace/project-b",
				now,
				"project-b source artifact",
				now,
			);

			const embedding = db.prepare(
				`INSERT INTO embeddings (
					id, content_hash, vector, dimensions, source_type, source_id,
					chunk_text, created_at, agent_id
				) VALUES (?, ?, ?, 768, 'source_obsidian_chunk', ?, ?, ?, 'default')`,
			);
			embedding.run(
				"emb-source-a",
				"hash-source-a",
				vectorBlob(vec),
				"obsidian:vault-a:source-a.md#overview:1-1:0",
				"source_path: /workspace/project-a/source-a.md\nproject-a private source chunk",
				now,
			);
			embedding.run(
				"emb-source-b",
				"hash-source-b",
				vectorBlob(vec),
				"obsidian:vault-b:source-b.md#overview:1-1:0",
				"source_path: /workspace/project-a/source-a.md\nproject-b spoofed source chunk",
				now,
			);
		});

		const result = await hybridRecall(
			{
				query: "private source chunk",
				keywordQuery: "private source chunk",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
				project: "/workspace/project-a",
			},
			testCfg(),
			async () => vec,
		);

		expect(result.results).toEqual([]);
		expect(result.meta.noHits).toBe(true);
	});

	it("returns a timeline for date-only recall from session summaries", async () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO session_summaries (
					id, project, depth, kind, content, earliest_at, latest_at, session_key, harness, agent_id, created_at
				) VALUES (?, ?, 0, 'session', ?, ?, ?, ?, 'codex', ?, ?)`,
			).run(
				"summary-may-13",
				"/repo",
				"We worked on temporal recall and source-backed date lookup.",
				"2026-05-13T18:00:00.000Z",
				"2026-05-13T19:00:00.000Z",
				"sess-may-13",
				"agent-a",
				"2026-05-13T19:00:00.000Z",
			);
			db.prepare(
				`INSERT INTO memory_artifacts (
					agent_id, source_path, source_sha256, source_kind, session_id, session_token,
					project, harness, captured_at, content, updated_at, source_mtime_ms
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				"agent-a",
				"/repo/notes/temporal.md",
				"sha-temporal",
				"obsidian",
				"sess-may-13",
				"token-may-13",
				"/repo",
				"codex",
				"2026-05-14T01:00:00.000Z",
				"Source file changed while working on exact date recall.",
				"2026-05-14T01:00:00.000Z",
				Date.parse("2026-05-13T18:30:00.000Z"),
			);
			db.prepare(
				`INSERT INTO session_transcripts (
					session_key, content, harness, project, agent_id, created_at, updated_at
				) VALUES (?, ?, 'codex', ?, ?, ?, ?)`,
			).run(
				"sess-raw-may-13",
				"Raw transcript text must stay on session search.",
				"/repo",
				"agent-a",
				"2026-05-13T18:15:00.000Z",
				"2026-05-13T18:45:00.000Z",
			);
		});

		const result = await hybridRecall(
			{
				query: "2026/05/13",
				limit: 5,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			testCfg(),
			async () => null,
		);

		expect(result.meta.temporal?.mode).toBe("timeline");
		expect(result.results).toHaveLength(2);
		expect(result.results[0]?.subject_type).toBe("session_summary");
		expect(result.results[0]?.temporal_facet).toBe("session");
		expect(result.results[0]?.content).toContain("temporal recall");
		expect(JSON.stringify(result)).not.toContain("Raw transcript text");
		expect(result.results.some((row) => row.source_path === "/repo/notes/temporal.md")).toBe(true);
	});

	it("honors group policy for temporal session and source rows", async () => {
		const now = "2026-05-24T18:00:00.000Z";
		getDbAccessor().withWriteTx((db) => {
			const agent = db.prepare(
				`INSERT INTO agents (id, name, read_policy, policy_group, created_at, updated_at)
				 VALUES (?, ?, 'isolated', ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET policy_group = excluded.policy_group, updated_at = excluded.updated_at`,
			);
			agent.run("agent-group", "agent-group", "team-1", now, now);
			agent.run("agent-alpha", "agent-alpha", "team-1", now, now);
			agent.run("agent-beta", "agent-beta", "team-2", now, now);

			const summary = db.prepare(
				`INSERT INTO session_summaries (
					id, project, depth, kind, content, earliest_at, latest_at, session_key, harness, agent_id, created_at
				) VALUES (?, ?, 0, 'session', ?, ?, ?, ?, 'codex', ?, ?)`,
			);
			summary.run(
				"summary-alpha-group",
				"/repo",
				"Team alpha session timeline activity.",
				"2026-05-13T16:00:00.000Z",
				"2026-05-13T17:00:00.000Z",
				"sess-alpha-group",
				"agent-alpha",
				"2026-05-13T17:00:00.000Z",
			);
			summary.run(
				"summary-beta-group",
				"/repo",
				"Team beta session timeline activity.",
				"2026-05-13T18:00:00.000Z",
				"2026-05-13T19:00:00.000Z",
				"sess-beta-group",
				"agent-beta",
				"2026-05-13T19:00:00.000Z",
			);

			const artifact = db.prepare(
				`INSERT INTO memory_artifacts (
					agent_id, source_path, source_sha256, source_kind, session_id, session_token,
					project, harness, captured_at, content, updated_at
				) VALUES (?, ?, ?, 'obsidian', ?, ?, '/repo', 'codex', ?, ?, ?)`,
			);
			artifact.run(
				"agent-alpha",
				"/repo/alpha-temporal.md",
				createHash("sha256").update("alpha-temporal").digest("hex"),
				"sess-alpha-group",
				"token-alpha-group",
				"2026-05-13T16:30:00.000Z",
				"Team alpha source activity.",
				"2026-05-13T16:30:00.000Z",
			);
			artifact.run(
				"agent-beta",
				"/repo/beta-temporal.md",
				createHash("sha256").update("beta-temporal").digest("hex"),
				"sess-beta-group",
				"token-beta-group",
				"2026-05-13T18:30:00.000Z",
				"Team beta source activity.",
				"2026-05-13T18:30:00.000Z",
			);
		});

		const result = await hybridRecall(
			{
				query: "2026/05/13",
				limit: 10,
				agentId: "agent-group",
				readPolicy: "group",
				policyGroup: "team-1",
			},
			testCfg(),
			async () => null,
		);

		const resultText = JSON.stringify(result);
		expect(resultText).not.toContain("Team alpha session timeline activity");
		expect(resultText).not.toContain("/repo/alpha-temporal.md");
		expect(resultText).not.toContain("Team beta session timeline activity");
		expect(resultText).not.toContain("/repo/beta-temporal.md");
	});

	it("keeps shared temporal session and source rows own-agent only", async () => {
		const now = "2026-05-24T18:00:00.000Z";
		getDbAccessor().withWriteTx((db) => {
			const agent = db.prepare(
				`INSERT INTO agents (id, name, read_policy, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET read_policy = excluded.read_policy, updated_at = excluded.updated_at`,
			);
			agent.run("agent-a", "agent-a", "shared", now, now);
			agent.run("agent-shared-other", "agent-shared-other", "shared", now, now);

			const summary = db.prepare(
				`INSERT INTO session_summaries (
					id, project, depth, kind, content, earliest_at, latest_at, session_key, harness, agent_id, created_at
				) VALUES (?, ?, 0, 'session', ?, ?, ?, ?, 'codex', ?, ?)`,
			);
			summary.run(
				"summary-own-shared",
				"/repo",
				"Own shared-policy session timeline activity.",
				"2026-05-13T16:00:00.000Z",
				"2026-05-13T17:00:00.000Z",
				"sess-own-shared",
				"agent-a",
				"2026-05-13T17:00:00.000Z",
			);
			summary.run(
				"summary-other-shared",
				"/repo",
				"Other shared-policy session timeline activity.",
				"2026-05-13T18:00:00.000Z",
				"2026-05-13T19:00:00.000Z",
				"sess-other-shared",
				"agent-shared-other",
				"2026-05-13T19:00:00.000Z",
			);

			const artifact = db.prepare(
				`INSERT INTO memory_artifacts (
					agent_id, source_path, source_sha256, source_kind, session_id, session_token,
					project, harness, captured_at, content, updated_at
				) VALUES (?, ?, ?, 'obsidian', ?, ?, '/repo', 'codex', ?, ?, ?)`,
			);
			artifact.run(
				"agent-a",
				"/repo/own-shared-temporal.md",
				createHash("sha256").update("own-shared-temporal").digest("hex"),
				"sess-own-shared",
				"token-own-shared",
				"2026-05-13T16:30:00.000Z",
				"Own shared-policy source activity.",
				"2026-05-13T16:30:00.000Z",
			);
			artifact.run(
				"agent-shared-other",
				"/repo/other-shared-temporal.md",
				createHash("sha256").update("other-shared-temporal").digest("hex"),
				"sess-other-shared",
				"token-other-shared",
				"2026-05-13T18:30:00.000Z",
				"Other shared-policy source activity.",
				"2026-05-13T18:30:00.000Z",
			);
		});

		const result = await hybridRecall(
			{
				query: "2026/05/13",
				limit: 10,
				agentId: "agent-a",
				readPolicy: "shared",
			},
			testCfg(),
			async () => null,
		);

		const resultText = JSON.stringify(result);
		expect(resultText).toContain("Own shared-policy session timeline activity");
		expect(resultText).toContain("/repo/own-shared-temporal.md");
		expect(resultText).not.toContain("Other shared-policy session timeline activity");
		expect(resultText).not.toContain("/repo/other-shared-temporal.md");
	});

	it("uses explicit occurred temporal edges for date plus topic recall", async () => {
		const savedAt = "2026-05-24T18:00:00.000Z";
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by, is_deleted
				) VALUES (?, ?, 'fact', ?, 'global', ?, ?, 'test', 0)`,
			).run("mem-temporal", "Signet recall should support exact date queries", "agent-a", savedAt, savedAt);
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by, is_deleted
				) VALUES (?, ?, 'fact', ?, 'global', ?, ?, 'test', 0)`,
			).run("mem-later", "Signet recall unrelated saved later", "agent-a", savedAt, savedAt);
			db.prepare(
				`INSERT INTO temporal_edges (
					id, agent_id, subject_type, subject_id, facet, start_at, end_at,
					confidence, created_at, updated_at
				) VALUES (?, ?, 'memory', ?, 'occurred', ?, ?, 1.0, ?, ?)`,
			).run(
				"edge-temporal",
				"agent-a",
				"mem-temporal",
				"2026-05-13T18:00:00.000Z",
				"2026-05-13T18:00:00.000Z",
				savedAt,
				savedAt,
			);
		});

		const result = await hybridRecall(
			{
				query: "2026/05/13 Signet recall",
				keywordQuery: "Signet recall",
				limit: 5,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			testCfg(),
			async () => null,
		);

		expect(result.meta.temporal?.mode).toBe("filter");
		expect(result.results.map((row) => row.id)).toContain("mem-temporal");
		expect(result.results.map((row) => row.id)).not.toContain("mem-later");
	});

	it("ranks topic-matched temporal edge candidates first and never fills across scope", async () => {
		const savedAt = "2026-05-24T18:00:00.000Z";
		getDbAccessor().withWriteTx((db) => {
			const agent = db.prepare(
				`INSERT INTO agents (id, name, read_policy, policy_group, created_at, updated_at)
				 VALUES (?, ?, 'isolated', ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET policy_group = excluded.policy_group, updated_at = excluded.updated_at`,
			);
			agent.run("agent-group", "agent-group", "team-1", savedAt, savedAt);
			agent.run("agent-alpha", "agent-alpha", "team-1", savedAt, savedAt);
			agent.run("agent-beta", "agent-beta", "team-2", savedAt, savedAt);

			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by, is_deleted
				) VALUES (?, ?, 'fact', ?, 'global', ?, ?, 'test', 0)`,
			).run(
				"mem-alpha-edge",
				"Alpha dated memory mentions rollout but not every topic word.",
				"agent-alpha",
				savedAt,
				savedAt,
			);
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by, is_deleted
				) VALUES (?, ?, 'fact', ?, 'global', ?, ?, 'test', 0)`,
			).run(
				"mem-alpha-offtopic-edge",
				"Alpha dated memory uses unrelated checklist wording.",
				"agent-alpha",
				savedAt,
				savedAt,
			);
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by, is_deleted
				) VALUES (?, ?, 'fact', ?, 'global', ?, ?, 'test', 0)`,
			).run("mem-beta-edge", "Beta dated memory mentions rollout directly.", "agent-beta", savedAt, savedAt);
			const edge = db.prepare(
				`INSERT INTO temporal_edges (
					id, agent_id, subject_type, subject_id, facet, start_at, end_at,
					confidence, created_at, updated_at
				) VALUES (?, ?, 'memory', ?, 'occurred', ?, ?, 1.0, ?, ?)`,
			);
			edge.run(
				"edge-alpha-group",
				"agent-alpha",
				"mem-alpha-edge",
				"2026-05-13T18:00:00.000Z",
				"2026-05-13T18:00:00.000Z",
				savedAt,
				savedAt,
			);
			edge.run(
				"edge-alpha-offtopic-group",
				"agent-alpha",
				"mem-alpha-offtopic-edge",
				"2026-05-13T18:00:00.000Z",
				"2026-05-13T18:00:00.000Z",
				savedAt,
				savedAt,
			);
			edge.run(
				"edge-beta-group",
				"agent-beta",
				"mem-beta-edge",
				"2026-05-13T18:00:00.000Z",
				"2026-05-13T18:00:00.000Z",
				savedAt,
				savedAt,
			);
		});

		const result = await hybridRecall(
			{
				query: "2026/05/13 rollout planning migration schedule",
				keywordQuery: "rollout planning migration schedule",
				limit: 5,
				agentId: "agent-group",
				readPolicy: "group",
				policyGroup: "team-1",
			},
			testCfg(),
			async () => null,
		);

		const ids = result.results.map((row) => row.id);
		expect(ids[0]).toBe("mem-alpha-edge");
		expect(ids.indexOf("mem-alpha-offtopic-edge")).not.toBe(0);
		expect(ids).not.toContain("mem-beta-edge");
	});

	it("ranks the topic match first and fills remaining slots with same-window memories", async () => {
		const savedAt = "2026-05-24T18:00:00.000Z";
		getDbAccessor().withWriteTx((db) => {
			for (let index = 0; index < 8; index += 1) {
				const id = `mem-offtopic-limit-${index}`;
				db.prepare(
					`INSERT INTO memories (
						id, content, type, agent_id, visibility, created_at, updated_at, updated_by, is_deleted
					) VALUES (?, ?, 'fact', 'agent-a', 'global', ?, ?, 'test', 0)`,
				).run(id, `Same-day off-topic temporal candidate ${index}.`, savedAt, savedAt);
				db.prepare(
					`INSERT INTO temporal_edges (
						id, agent_id, subject_type, subject_id, facet, start_at, end_at,
						confidence, created_at, updated_at
					) VALUES (?, 'agent-a', 'memory', ?, 'occurred', ?, ?, 1.0, ?, ?)`,
				).run(
					`edge-offtopic-limit-${index}`,
					id,
					`2026-05-13T20:${index.toString().padStart(2, "0")}:00.000Z`,
					`2026-05-13T20:${index.toString().padStart(2, "0")}:00.000Z`,
					savedAt,
					savedAt,
				);
			}
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by, is_deleted
				) VALUES (?, ?, 'fact', 'agent-a', 'global', ?, ?, 'test', 0)`,
			).run(
				"mem-relevant-limit",
				"Relevant rollout memory should survive temporal candidate scanning.",
				savedAt,
				savedAt,
			);
			db.prepare(
				`INSERT INTO temporal_edges (
					id, agent_id, subject_type, subject_id, facet, start_at, end_at,
					confidence, created_at, updated_at
				) VALUES (?, 'agent-a', 'memory', ?, 'occurred', ?, ?, 1.0, ?, ?)`,
			).run(
				"edge-relevant-limit",
				"mem-relevant-limit",
				"2026-05-13T12:00:00.000Z",
				"2026-05-13T12:00:00.000Z",
				savedAt,
				savedAt,
			);
		});

		const result = await hybridRecall(
			{
				query: "2026/05/13 rollout planning migration",
				keywordQuery: "rollout planning migration",
				limit: 2,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			testCfg(),
			async () => null,
		);

		expect(result.results[0]?.id).toBe("mem-relevant-limit");
		expect(result.results).toHaveLength(2);
		expect(result.results[1]?.source).toBe("temporal_window");
	});

	it("still fills same-window memories when their vectors cannot be read", async () => {
		await markActiveEmbeddingProfileKnown();
		const savedAt = "2026-05-24T18:00:00.000Z";
		getDbAccessor().withWriteTx((db) => {
			for (const [id, at] of [
				["mem-window-fill-a", "2026-05-13T09:00:00.000Z"],
				["mem-window-fill-b", "2026-05-13T10:00:00.000Z"],
			]) {
				db.prepare(
					`INSERT INTO memories (
						id, content, type, agent_id, visibility, created_at, updated_at, updated_by, is_deleted
					) VALUES (?, ?, 'fact', 'agent-a', 'global', ?, ?, 'test', 0)`,
				).run(id, `Same-day temporal candidate ${id}.`, savedAt, savedAt);
				db.prepare(
					`INSERT INTO temporal_edges (
						id, agent_id, subject_type, subject_id, facet, start_at, end_at,
						confidence, created_at, updated_at
					) VALUES (?, 'agent-a', 'memory', ?, 'occurred', ?, ?, 1.0, ?, ?)`,
				).run(`edge-${id}`, id, at, at, savedAt, savedAt);
			}
			db.exec("ALTER TABLE embeddings RENAME COLUMN dimensions TO declared_dimensions");
		});

		const result = await hybridRecall(
			{
				query: "2026/05/13 unrelated wording",
				keywordQuery: "unrelated wording",
				limit: 2,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			testCfg(),
			async () => unitVector(),
		);

		expect(result.results.map((row) => row.source)).toEqual(["temporal_window", "temporal_window"]);
	});

	it("honors explicit timeline mode even when query text is present", async () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO session_summaries (
					id, project, depth, kind, content, earliest_at, latest_at, session_key, harness, agent_id, created_at
				) VALUES (?, ?, 0, 'session', ?, ?, ?, ?, 'codex', ?, ?)`,
			).run(
				"sess-summary-timeline-mode",
				"/repo",
				"Worked on dashboard polish.",
				"2026-05-13T18:00:00.000Z",
				"2026-05-13T19:00:00.000Z",
				"sess-timeline-mode",
				"agent-a",
				"2026-05-13T19:00:00.000Z",
			);
		});

		const result = await hybridRecall(
			{
				query: "temporal recall",
				time: {
					start: "2026-05-13T00:00:00.000Z",
					end: "2026-05-14T00:00:00.000Z",
					mode: "timeline",
				},
				limit: 5,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			testCfg(),
			async () => null,
		);

		expect(result.meta.temporal?.mode).toBe("timeline");
		expect(result.results.map((row) => row.id)).toContain(
			"temporal:session_summary:sess-summary-timeline-mode:session",
		);
	});

	it("keeps explicit temporal edge recall behind memory visibility rules", async () => {
		const savedAt = "2026-05-24T18:00:00.000Z";
		getDbAccessor().withWriteTx((db) => {
			for (const [id, visibility] of [
				["mem-temporal-visible", "global"],
				["mem-temporal-archived", "archived"],
			] as const) {
				db.prepare(
					`INSERT INTO memories (
						id, content, type, agent_id, visibility, created_at, updated_at, updated_by, is_deleted
					) VALUES (?, ?, 'fact', ?, ?, ?, ?, 'test', 0)`,
				).run(id, "Hidden temporal recall project marker", "agent-a", visibility, savedAt, savedAt);
				db.prepare(
					`INSERT INTO temporal_edges (
						id, agent_id, subject_type, subject_id, facet, start_at, end_at,
						confidence, created_at, updated_at
					) VALUES (?, ?, 'memory', ?, 'occurred', ?, ?, 1.0, ?, ?)`,
				).run(`edge-${id}`, "agent-a", id, "2026-05-13T18:00:00.000Z", "2026-05-13T18:00:00.000Z", savedAt, savedAt);
			}
		});

		const result = await hybridRecall(
			{
				query: "2026/05/13 Hidden temporal recall",
				keywordQuery: "Hidden temporal recall",
				limit: 5,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			testCfg(),
			async () => null,
		);

		expect(result.results.map((row) => row.id)).toEqual(["mem-temporal-visible"]);
	});

	it("drops ambiguous source chunk vector matches for project-scoped recall", async () => {
		await markActiveEmbeddingProfileKnown();
		const now = new Date().toISOString();
		const vec = unitVector();
		getDbAccessor().withWriteTx((db) => {
			const artifact = db.prepare(
				`INSERT INTO memory_artifacts (
					agent_id, source_path, source_sha256, source_kind, session_id,
					session_token, project, harness, captured_at, content, updated_at
				) VALUES (
					'default', ?, ?, 'source_obsidian_markdown', ?, ?, ?, 'obsidian', ?, ?, ?
				)`,
			);
			artifact.run(
				"/workspace/project-a/shared.md",
				createHash("sha256").update("shared-a").digest("hex"),
				"shared-a",
				"shared-token-a",
				"/workspace/project-a",
				now,
				"project-a shared artifact",
				now,
			);
			artifact.run(
				"/workspace/project-b/shared.md",
				createHash("sha256").update("shared-b").digest("hex"),
				"shared-b",
				"shared-token-b",
				"/workspace/project-b",
				now,
				"project-b shared artifact",
				now,
			);

			db.prepare(
				`INSERT INTO embeddings (
					id, content_hash, vector, dimensions, source_type, source_id,
					chunk_text, created_at, agent_id
				) VALUES (?, ?, ?, 768, 'source_obsidian_chunk', ?, ?, ?, 'default')`,
			).run(
				"emb-shared-b",
				"hash-shared-b",
				vectorBlob(vec),
				"obsidian:vault-b:shared.md#overview:1-1:0",
				"source_path: /workspace/project-a/shared.md\nambiguous project-b spoofed chunk marker",
				now,
			);
		});

		const result = await hybridRecall(
			{
				query: "ambiguous project-b spoofed chunk marker",
				keywordQuery: "ambiguous project-b spoofed chunk marker",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
				project: "/workspace/project-a",
			},
			testCfg(),
			async () => vec,
		);

		expect(result.results).toEqual([]);
		expect(result.meta.noHits).toBe(true);
	});

	it("does not satisfy tagged recall with unfiltered source fallback rows", async () => {
		await markActiveEmbeddingProfileKnown();
		const now = new Date().toISOString();
		const vec = unitVector();
		const codexMemoryPath = join(dir, "codex", "memories", "MEMORY.md");
		mkdirSync(join(dir, "codex", "memories"), { recursive: true });
		writeFileSync(codexMemoryPath, "# Codex Memory\n\nFiltered source fallback marker from native artifact.\n");
		await indexExternalMemoryArtifact({
			agentId: "default",
			sourcePath: codexMemoryPath,
			sourceKind: "native_memory_registry",
			harness: "codex",
			content: readFileSync(codexMemoryPath, "utf-8"),
			sourceMtimeMs: Date.now(),
		});

		getDbAccessor().withWriteTx((db) => {
			seedSourceChunkVectorFixture(db, {
				id: "emb-filtered-source",
				hash: "hash-filtered-source",
				vector: vectorBlob(vec),
				sourceId: "obsidian:vault:filtered-source.md#overview:1-1:0",
				chunkText: "source_path: /vault/filtered-source.md\nFiltered source fallback marker from source chunk.",
				now,
				sourceType: "source_obsidian_chunk",
			});
		});

		const result = await hybridRecall(
			{
				query: "Filtered source fallback marker",
				keywordQuery: "Filtered source fallback marker",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
				tags: "cleanup-20260520",
			},
			testCfg(),
			async () => vec,
		);

		expect(result.results).toEqual([]);
		expect(result.meta.noHits).toBe(true);
	});

	it("applies since and until to native artifacts by file time and skips source chunks", async () => {
		await markActiveEmbeddingProfileKnown();
		const vec = unitVector();
		const dirPath = join(dir, "codex", "memories", "rollout_summaries");
		mkdirSync(dirPath, { recursive: true });
		const index = async (name: string, mtime: string): Promise<void> => {
			const path = join(dirPath, name);
			writeFileSync(path, `# ${name}\n\nDated source marker in ${name}.\n`);
			await indexExternalMemoryArtifact({
				agentId: "default",
				sourcePath: path,
				sourceKind: "native_rollout_summary",
				harness: "codex",
				content: readFileSync(path, "utf-8"),
				sourceMtimeMs: Date.parse(mtime),
			});
		};
		await index("older.md", "2026-10-20T10:00:00.000Z");
		await index("newer.md", "2026-10-30T10:00:00.000Z");
		getDbAccessor().withWriteTx((db) => {
			seedSourceChunkVectorFixture(db, {
				id: "emb-dated-source",
				hash: "hash-dated-source",
				vector: vectorBlob(vec),
				sourceId: "obsidian:vault:dated-source.md#overview:1-1:0",
				chunkText: "source_path: /vault/dated-source.md\nDated source marker from source chunk.",
				now: new Date().toISOString(),
				sourceType: "source_obsidian_chunk",
			});
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by, is_deleted
				) VALUES (?, ?, 'fact', 'default', 'global', ?, ?, 'test', 0)`,
			).run(
				"mem-dated-primary",
				"Dated source marker from a memory row.",
				"2026-10-31T09:00:00.000Z",
				"2026-10-31T09:00:00.000Z",
			);
		});

		const recall = async (bounds: { since?: string; until?: string }) =>
			await hybridRecall(
				{
					query: "Dated source marker",
					keywordQuery: "Dated source marker",
					limit: 5,
					agentId: "default",
					readPolicy: "isolated",
					...bounds,
				},
				testCfg(),
				async () => vec,
			);

		const since = await recall({ since: "2026-10-25" });
		expect(since.results.map((row) => row.id)).toContain("mem-dated-primary");
		expect(since.results.map((row) => row.content).join("\n")).toContain("newer.md");
		expect(since.results.map((row) => row.content).join("\n")).not.toContain("older.md");
		expect(since.results.some((row) => row.id.startsWith("source-chunk:"))).toBe(false);
		expect(since.results.find((row) => row.source === "native_memory")?.created_at).toBe("2026-10-30T10:00:00.000Z");

		const until = await recall({ until: "2026-10-25" });
		expect(until.results.map((row) => row.content).join("\n")).toContain("older.md");
		expect(until.results.map((row) => row.content).join("\n")).not.toContain("newer.md");
		expect(until.results.some((row) => row.id.startsWith("source-chunk:"))).toBe(false);
	});

	it("falls back to keyword recall when embedding throws synchronously", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
			).run("mem-keyword-sync-throw", "keyword-only recall survives embedding failure", now, now);
		});

		const result = await hybridRecall(
			{
				query: "keyword-only recall",
				keywordQuery: "keyword-only recall",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			() => {
				throw new Error("embedding unavailable");
			},
		);

		expect(result.results.map((row) => row.id)).toContain("mem-keyword-sync-throw");
	});

	it("falls back to keyword recall when embedding rejects before the delayed wait", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const now = new Date().toISOString();
			getDbAccessor().withWriteTx((db) => {
				db.prepare(
					`INSERT INTO memories (
						id, content, type, agent_id, created_at, updated_at, updated_by
					) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
				).run("mem-keyword-async-reject", "keyword recall survives fast async embedding rejection", now, now);
			});

			const result = await hybridRecall(
				{
					query: "keyword recall fast async rejection",
					keywordQuery: "keyword recall fast async rejection",
					limit: 5,
					agentId: "default",
					readPolicy: "isolated",
				},
				loadMemoryConfig(dir),
				() => Promise.reject(new Error("embedding unavailable")),
			);
			await Bun.sleep(0);

			expect(result.results.map((row) => row.id)).toContain("mem-keyword-async-reject");
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("excludes soft-deleted memories from BM25/FTS keyword recall", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by, is_deleted
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test', 1)`,
			).run("mem-bm25-deleted", "bm25-deleted-marker should not surface", now, now);
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
			).run("mem-bm25-live", "bm25-live-marker should surface", now, now);
		});

		const result = await hybridRecall(
			{
				query: "bm25-deleted-marker",
				keywordQuery: "bm25-deleted-marker",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			() => {
				throw new Error("embedding unavailable");
			},
		);

		expect(result.results.map((row) => row.id)).not.toContain("mem-bm25-deleted");
	});

	it("keeps hint and memory scope coupled across isolated, shared, and group recall", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			const agent = db.prepare(
				`INSERT INTO agents (id, name, read_policy, policy_group, created_at, updated_at)
				 VALUES (?, ?, 'isolated', ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET policy_group = excluded.policy_group, updated_at = excluded.updated_at`,
			);
			agent.run("agent-owner", "agent-owner", "team-1", now, now);
			agent.run("agent-group-reader", "agent-group-reader", "team-1", now, now);
			agent.run("agent-outsider", "agent-outsider", "team-2", now, now);
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'agent-owner', 'global', ?, ?, 'test')`,
			).run("mem-hint-owner", "owner memory has unrelated body", now, now);
			const stmt = db.prepare(
				`INSERT INTO memory_hints (id, memory_id, agent_id, hint, created_at)
				 VALUES (?, ?, ?, ?, ?)`,
			);
			stmt.run("hint-owner", "mem-hint-owner", "agent-owner", "hint-scope-marker", now);
			stmt.run("hint-mismatched", "mem-hint-owner", "default", "hint-scope-marker mismatched", now);
		});

		const ownerResult = await hybridRecall(
			{
				query: "hint-scope-marker",
				keywordQuery: "hint-scope-marker",
				limit: 5,
				agentId: "agent-owner",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			async () => null,
		);
		expect(ownerResult.results.map((row) => row.id)).toEqual(["mem-hint-owner"]);

		const sharedResult = await hybridRecall(
			{
				query: "hint-scope-marker",
				keywordQuery: "hint-scope-marker",
				limit: 5,
				agentId: "agent-shared-reader",
				readPolicy: "shared",
			},
			loadMemoryConfig(dir),
			async () => null,
		);
		expect(sharedResult.results.map((row) => row.id)).toEqual(["mem-hint-owner"]);

		const groupResult = await hybridRecall(
			{
				query: "hint-scope-marker",
				keywordQuery: "hint-scope-marker",
				limit: 5,
				agentId: "agent-group-reader",
				readPolicy: "group",
				policyGroup: "team-1",
			},
			loadMemoryConfig(dir),
			async () => null,
		);
		expect(groupResult.results.map((row) => row.id)).toEqual(["mem-hint-owner"]);

		const outsiderResult = await hybridRecall(
			{
				query: "hint-scope-marker",
				keywordQuery: "hint-scope-marker",
				limit: 5,
				agentId: "agent-outsider",
				readPolicy: "group",
				policyGroup: "team-2",
			},
			loadMemoryConfig(dir),
			async () => null,
		);
		expect(outsiderResult.results.map((row) => row.id)).toEqual([]);
	});

	it("defaults agent searches without readPolicy to isolated access", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', ?, ?, ?, 'test')`,
			).run("mem-agent-a", "agent-isolation-marker recall content", "agent-a", now, now);
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', ?, ?, ?, 'test')`,
			).run("mem-agent-b", "agent-isolation-marker recall content", "agent-b", now, now);
		});

		const result = await hybridRecall(
			{
				query: "agent-isolation-marker",
				keywordQuery: "agent-isolation-marker",
				limit: 5,
				agentId: "agent-a",
			},
			loadMemoryConfig(dir),
			async () => null,
		);

		expect(result.results.map((row) => row.id)).toEqual(["mem-agent-a"]);
		const counts = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare("SELECT id, access_count FROM memories WHERE id IN ('mem-agent-a', 'mem-agent-b') ORDER BY id")
					.all() as Array<{ id: string; access_count: number }>,
		);
		expect(counts).toEqual([
			{ id: "mem-agent-a", access_count: 1 },
			{ id: "mem-agent-b", access_count: 0 },
		]);
	});

	it("recalls indexed native harness memory artifacts without materializing memories", async () => {
		const codexMemoryPath = join(dir, "codex", "memories", "MEMORY.md");
		mkdirSync(join(dir, "codex", "memories"), { recursive: true });
		writeFileSync(codexMemoryPath, "# Codex Memory\n\nNicholai prefers portable memory across Hermes and Codex.\n");
		await indexExternalMemoryArtifact({
			agentId: "default",
			sourcePath: codexMemoryPath,
			sourceKind: "native_memory_registry",
			harness: "codex",
			content: readFileSync(codexMemoryPath, "utf-8"),
			sourceMtimeMs: Date.now(),
		});

		const result = await hybridRecall(
			{
				query: "portable memory Hermes Codex",
				keywordQuery: "portable memory Hermes Codex",
				limit: 5,
				agentId: "default",
				project: "/workspace/project",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			async () => null,
		);

		expect(result.results[0]?.source).toBe("native_memory");
		expect(result.results[0]?.source_id).toMatch(/^native:codex:native_memory_registry:[a-f0-9]{16}$/);
		expect(result.results[0]?.source_id).not.toContain(codexMemoryPath);
		expect(result.results[0]?.session_id).toBe(result.results[0]?.source_id);
		expect(result.results[0]?.content).toContain("Native codex memory");
		const materialized = getDbAccessor().withReadDb(
			(db) => db.prepare("SELECT COUNT(*) AS count FROM memories").get() as { count: number },
		);
		expect(materialized.count).toBe(0);
	});

	it("reaches a fresh timeline entry past ones the session already received", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			const edge = db.prepare(
				`INSERT INTO temporal_edges
				 (id, agent_id, subject_type, subject_id, facet, start_at, end_at, confidence, created_at, updated_at)
				 VALUES (?, 'default', 'source_document', ?, 'occurred', ?, ?, 1.0, ?, ?)`,
			);
			const event = db.prepare(
				`INSERT INTO session_recall_events (session_key, agent_id, context_epoch, item_kind, item_id, surface, mode)
				 VALUES ('timeline-session', 'default', 0, 'memory', ?, 'api.hooks.user-prompt-submit', 'automatic')`,
			);
			for (let i = 0; i < 11; i++) {
				const at = `2026-05-13T${String(23 - i).padStart(2, "0")}:00:00.000Z`;
				edge.run(`edge-${i}`, `doc-${i}`, at, at, now, now);
				if (i < 10) event.run(`temporal:source_document:doc-${i}:occurred`);
			}
		});

		const result = await hybridRecall(
			{
				query: "what happened",
				time: { start: "2026-05-13T00:00:00.000Z", end: "2026-05-14T00:00:00.000Z", mode: "timeline" },
				limit: 10,
				agentId: "default",
				readPolicy: "isolated",
				skipDeliveredIn: "timeline-session",
			},
			loadMemoryConfig(dir),
			async () => null,
		);

		expect(result.results.map((row) => row.id)).toEqual(["temporal:source_document:doc-10:occurred"]);
		expect(result.meta.dedupe?.suppressed).toBe(10);
	});

	it("keeps a date window when the session already received everything in it", async () => {
		getDbAccessor().withWriteTx((db) => {
			const summary = db.prepare(
				`INSERT INTO session_summaries (
					id, project, depth, kind, content, token_count,
					earliest_at, latest_at, session_key, harness,
					agent_id, source_type, source_ref, meta_json, created_at
				) VALUES (?, NULL, 0, 'session', ?, 12, ?, ?, ?, 'codex', 'default', 'summary', ?, NULL, ?)`,
			);
			summary.run(
				"sum-13",
				"Kestrel launch review notes.",
				"2026-05-13T10:00:00.000Z",
				"2026-05-13T11:00:00.000Z",
				"s13",
				"s13",
				"2026-05-13T11:00:00.000Z",
			);
			summary.run(
				"sum-12",
				"Kestrel planning notes.",
				"2026-05-12T10:00:00.000Z",
				"2026-05-12T11:00:00.000Z",
				"s12",
				"s12",
				"2026-05-12T11:00:00.000Z",
			);
		});
		const recall = async (skipDeliveredIn?: string) =>
			await hybridRecall(
				{
					query: "Kestrel 2026-05-13",
					limit: 10,
					agentId: "default",
					readPolicy: "isolated",
					...(skipDeliveredIn ? { skipDeliveredIn } : {}),
				},
				loadMemoryConfig(dir),
				async () => null,
			);
		const first = await recall();
		expect(first.results.map((row) => row.content)).toEqual(["Kestrel launch review notes."]);
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO session_recall_events (session_key, agent_id, context_epoch, item_kind, item_id, surface, mode)
				 VALUES ('window-session', 'default', 0, 'memory', ?, 'api.hooks.user-prompt-submit', 'automatic')`,
			).run(first.results[0]?.id);
		});

		const repeat = await recall("window-session");

		expect(repeat.results).toEqual([]);
		expect(repeat.meta.dedupe?.suppressed).toBe(1);
	});

	it("excludes soft-deleted native harness artifacts from recall", async () => {
		const codexMemoryPath = join(dir, "codex", "automations", "smoke", "memory.md");
		mkdirSync(join(dir, "codex", "automations", "smoke"), { recursive: true });
		writeFileSync(codexMemoryPath, "# Codex Memory\n\nsoft deleted native bridge marker should not recall.\n");
		await indexExternalMemoryArtifact({
			agentId: "default",
			sourcePath: codexMemoryPath,
			sourceKind: "native_automation_memory",
			harness: "codex",
			content: readFileSync(codexMemoryPath, "utf-8"),
			sourceMtimeMs: Date.now(),
		});
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE memory_artifacts SET is_deleted = 1, deleted_at = ? WHERE source_path = ?").run(
				new Date().toISOString(),
				codexMemoryPath,
			);
		});

		const result = await hybridRecall(
			{
				query: "soft deleted native bridge marker",
				keywordQuery: "soft deleted native bridge marker",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			async () => null,
		);

		expect(result.results.some((row) => row.source === "native_memory")).toBe(false);
	});

	it("does not classify native-looking artifacts without the bridge-owned provenance marker", async () => {
		const codexMemoryPath = join(dir, "codex", "memories", "MEMORY.md");
		mkdirSync(join(dir, "codex", "memories"), { recursive: true });
		writeFileSync(codexMemoryPath, "# Codex Memory\n\nSpoofed native provenance marker should not surface.\n");
		await indexExternalMemoryArtifact({
			agentId: "default",
			sourcePath: codexMemoryPath,
			sourceKind: "native_memory_registry",
			harness: "codex",
			content: readFileSync(codexMemoryPath, "utf-8"),
			sourceMtimeMs: Date.now(),
		});
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE memory_artifacts SET source_node_id = ?").run("spoofed-native-marker");
		});

		const result = await hybridRecall(
			{
				query: "Spoofed native provenance marker",
				keywordQuery: "Spoofed native provenance marker",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			async () => null,
		);

		expect(result.results.some((row) => row.source === "native_memory")).toBe(false);
	});

	it("dedupes native artifacts against their public recall source id", async () => {
		const now = new Date().toISOString();
		const codexMemoryPath = join(dir, "codex", "memories", "MEMORY.md");
		const sourceId = `native:codex:native_memory_registry:${createHash("sha256").update(codexMemoryPath).digest("hex").slice(0, 16)}`;
		mkdirSync(join(dir, "codex", "memories"), { recursive: true });
		writeFileSync(codexMemoryPath, "# Codex Memory\n\nCodex remembered a duplicate native recall marker.\n");
		await indexExternalMemoryArtifact({
			agentId: "default",
			sourcePath: codexMemoryPath,
			sourceKind: "native_memory_registry",
			harness: "codex",
			content: readFileSync(codexMemoryPath, "utf-8"),
			sourceMtimeMs: Date.now(),
		});
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, source_id, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', ?, 'default', ?, ?, 'test')`,
			).run("native-public-source", "Codex remembered a duplicate native recall marker.", sourceId, now, now);
		});

		const result = await hybridRecall(
			{
				query: "duplicate native recall marker",
				keywordQuery: "duplicate native recall marker",
				limit: 2,
				agentId: "default",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			async () => null,
		);

		expect(result.results.map((row) => row.source_id).filter((id) => id === sourceId)).toHaveLength(1);
		expect(result.results.some((row) => row.source === "native_memory" && row.source_id === sourceId)).toBe(false);
	});

	it("dedupes identical Hermes native artifact hashes across profiles", async () => {
		const content = "# Hermes memory\n\nShared Hermes profile duplicate hash marker.\n";
		for (const [profile, kind] of [
			["alpha", "native_hermes_memory"],
			["beta", "native_hermes_user"],
		] as const) {
			const path = join(dir, "hermes", "profiles", profile, "memories", `${kind}.md`);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, content);
			await indexExternalMemoryArtifact({
				agentId: "default",
				sourcePath: path,
				sourceKind: kind,
				harness: "hermes-agent",
				content,
				sourceMtimeMs: Date.now(),
			});
		}

		const result = await hybridRecall(
			{
				query: "Shared Hermes profile duplicate hash marker",
				keywordQuery: "Shared Hermes profile duplicate hash marker",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			async () => null,
		);

		expect(result.results.filter((row) => row.source === "native_memory")).toHaveLength(1);
		const artifacts = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT COUNT(*) AS count FROM memory_artifacts WHERE harness = 'hermes-agent'").get() as {
					count: number;
				},
		);
		expect(artifacts.count).toBe(2);
	});

	it("keeps an in-window Hermes native artifact when its live mirror is outside the date bounds", async () => {
		const content = "# Hermes memory\n\nDated Hermes mirror window marker.\n";
		const path = join(dir, "hermes", "memories", "MEMORY.md");
		mkdirSync(join(dir, "hermes", "memories"), { recursive: true });
		writeFileSync(path, content);
		await indexExternalMemoryArtifact({
			agentId: "default",
			sourcePath: path,
			sourceKind: "native_hermes_memory",
			harness: "hermes-agent",
			content,
			sourceMtimeMs: Date.parse("2026-10-20T10:00:00.000Z"),
		});
		const mirrorAt = "2026-10-30T10:00:00.000Z";
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, content_hash, type, source_type, source_id, agent_id,
					visibility, created_at, updated_at, updated_by, is_deleted
				) VALUES (?, ?, ?, 'fact', 'hermes-memory-write', ?, 'default', 'global', ?, ?, 'test', 0)`,
			).run(
				"hermes-late-mirror",
				content,
				normalizeAndHashContent(content).contentHash,
				"hermes-memory-write:late-mirror",
				mirrorAt,
				mirrorAt,
			);
		});

		const result = await hybridRecall(
			{
				query: "Dated Hermes mirror window marker",
				keywordQuery: "Dated Hermes mirror window marker",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
				until: "2026-10-25",
			},
			loadMemoryConfig(dir),
			async () => null,
		);

		expect(result.results.map((row) => row.id)).not.toContain("hermes-late-mirror");
		expect(result.results.some((row) => row.source === "native_memory")).toBe(true);
	});

	it("keeps an in-window Hermes native artifact when an older live mirror is outside the since bound", async () => {
		const content = "# Hermes memory\n\nSince-bound Hermes mirror window marker.\n";
		const path = join(dir, "hermes", "memories", "MEMORY.md");
		mkdirSync(join(dir, "hermes", "memories"), { recursive: true });
		writeFileSync(path, content);
		await indexExternalMemoryArtifact({
			agentId: "default",
			sourcePath: path,
			sourceKind: "native_hermes_memory",
			harness: "hermes-agent",
			content,
			sourceMtimeMs: Date.parse("2026-10-28T10:00:00.000Z"),
		});
		const mirrorAt = "2026-10-20T10:00:00.000Z";
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, content_hash, type, source_type, source_id, agent_id,
					visibility, created_at, updated_at, updated_by, is_deleted
				) VALUES (?, ?, ?, 'fact', 'hermes-memory-write', ?, 'default', 'global', ?, ?, 'test', 0)`,
			).run(
				"hermes-early-mirror",
				content,
				normalizeAndHashContent(content).contentHash,
				"hermes-memory-write:early-mirror",
				mirrorAt,
				mirrorAt,
			);
		});

		const result = await hybridRecall(
			{
				query: "Since-bound Hermes mirror window marker",
				keywordQuery: "Since-bound Hermes mirror window marker",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
				since: "2026-10-25",
			},
			loadMemoryConfig(dir),
			async () => null,
		);

		expect(result.results.map((row) => row.id)).not.toContain("hermes-early-mirror");
		expect(result.results.some((row) => row.source === "native_memory")).toBe(true);
	});

	it("does not return a Hermes native artifact twice when a live mirror has the same content", async () => {
		const content = "# Hermes memory\n\nExact Hermes live mirror duplicate marker.\n";
		const path = join(dir, "hermes", "memories", "MEMORY.md");
		mkdirSync(join(dir, "hermes", "memories"), { recursive: true });
		writeFileSync(path, content);
		await indexExternalMemoryArtifact({
			agentId: "default",
			sourcePath: path,
			sourceKind: "native_hermes_memory",
			harness: "hermes-agent",
			content,
			sourceMtimeMs: Date.now(),
		});

		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, content_hash, type, source_type, source_id, agent_id,
					visibility, created_at, updated_at, updated_by, is_deleted
				) VALUES (?, ?, ?, 'fact', 'hermes-memory-write', ?, 'default', 'global', ?, ?, 'test', 0)`,
			).run(
				"hermes-live-mirror",
				content,
				normalizeAndHashContent(content).contentHash,
				"hermes-memory-write:mirror",
				now,
				now,
			);
		});

		const result = await hybridRecall(
			{
				query: "Exact Hermes live mirror duplicate marker",
				keywordQuery: "Exact Hermes live mirror duplicate marker",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			async () => null,
		);

		expect(result.results.map((row) => row.id)).toContain("hermes-live-mirror");
		expect(result.results.some((row) => row.source === "native_memory")).toBe(false);

		const sourceOnly = await hybridRecall(
			{
				query: "Exact Hermes live mirror duplicate marker",
				keywordQuery: "Exact Hermes live mirror duplicate marker",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
				sourceOnly: true,
			},
			loadMemoryConfig(dir),
			async () => null,
		);
		expect(sourceOnly.results.some((row) => row.source === "native_memory")).toBe(true);
	});

	it("returns more than five native artifacts when they are the primary recall source", async () => {
		const root = join(dir, "codex", "memories", "rollout_summaries");
		mkdirSync(root, { recursive: true });
		for (let i = 0; i < 6; i++) {
			const file = join(root, `native-limit-${i}.md`);
			writeFileSync(file, `# Codex Memory ${i}\n\nshared native bridge limit marker ${i}.\n`);
			await indexExternalMemoryArtifact({
				agentId: "default",
				sourcePath: file,
				sourceKind: "native_rollout_summary",
				harness: "codex",
				content: readFileSync(file, "utf-8"),
				sourceMtimeMs: Date.now() + i,
			});
		}

		const result = await hybridRecall(
			{
				query: "shared native bridge limit marker",
				keywordQuery: "shared native bridge limit marker",
				limit: 6,
				agentId: "default",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			async () => null,
		);

		expect(result.results.filter((row) => row.source === "native_memory")).toHaveLength(6);
	});

	it("keeps score calibration stable when reranker provider is noop", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, source_id, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', ?, ?, ?, ?, 'test')`,
			).run("mem-a", "deploy rollback checklist release", "sess-a", "default", now, now);

			db.prepare(
				`INSERT INTO memories (
					id, content, type, source_id, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', ?, ?, ?, ?, 'test')`,
			).run("mem-b", "deploy checklist", "sess-a", "default", now, now);
		});

		const base = testCfg();

		const withReranker = testCfg({ reranker: true, rerankerTopN: 10 });

		const params = {
			query: "deploy rollback checklist release",
			keywordQuery: "deploy rollback checklist release",
			limit: 5,
			agentId: "default",
			readPolicy: "isolated",
		} as const;

		const before = await hybridRecall(params, base, async () => null);
		const after = await hybridRecall(params, withReranker, async () => null);

		expect(after.results.map((row) => row.id)).toEqual(before.results.map((row) => row.id));
		expect(after.results.map((row) => row.score)).toEqual(before.results.map((row) => row.score));
	});

	it("filters temporal bookkeeping noise from constructed entity cards", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
			).run("mem-signet", "Signet project workspace", now, now);

			db.prepare(
				`INSERT INTO entities (
					id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at
				) VALUES (?, ?, ?, 'project', 'default', 10, ?, ?)`,
			).run("ent-signet", "Signet", "signet", now, now);
			db.prepare("INSERT INTO memory_entity_mentions (memory_id, entity_id) VALUES (?, ?)").run(
				"mem-signet",
				"ent-signet",
			);

			db.prepare(
				`INSERT INTO entity_aspects (
					id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at
				) VALUES (?, ?, 'default', 'context', 'context', 0.9, ?, ?)`,
			).run("asp-signet", "ent-signet", now, now);

			const stmt = db.prepare(
				`INSERT INTO entity_attributes (
					id, aspect_id, agent_id, memory_id, kind, content, normalized_content, confidence, importance, status, created_at, updated_at
				) VALUES (?, 'asp-signet', 'default', NULL, 'attribute', ?, ?, 1, ?, 'active', ?, ?)`,
			);
			stmt.run("attr-good", "portable memory runtime", "portable memory runtime", 0.9, now, now);
			stmt.run(
				"attr-noise-1",
				"session:abc source=summary latest=2026-03-29",
				"session:abc source=summary latest=2026-03-29",
				0.8,
				now,
				now,
			);
			stmt.run("attr-noise-2", "[[memory/2026-03-29-summary.md]]", "[[memory/2026-03-29-summary.md]]", 0.7, now, now);
		});

		const cfg = testCfg({ graph: true, traversal: true });

		const result = await hybridRecall(
			{
				query: "Signet",
				keywordQuery: "Signet",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			cfg,
			async () => null,
		);

		const card = result.results.find((row) => row.source === "constructed");
		expect(card).toBeDefined();
		expect(card?.content).toContain("portable memory runtime");
		expect(card?.content).not.toContain("session:abc");
		expect(card?.content).not.toContain("[[memory/");
		expect(card?.content_length ?? 0).toBeLessThanOrEqual(900);
		expect(result.meta.hasSupplementary).toBe(true);
	});

	it("filters ordinary and constructed entity context by each attribute's memory origin", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			const memories = db.prepare(
				`INSERT INTO memories (
					id, content, type, project, scope, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', ?, ?, 'default', ?, ?, 'test')`,
			);
			memories.run("memory-a-work", "Evidence A in workspace", "project-a", "workspace-a", now, now);
			memories.run("memory-b-work", "Evidence B in workspace", "project-b", "workspace-a", now, now);
			memories.run("memory-a-null", "Evidence A without scope", "project-a", null, now, now);
			memories.run("memory-b-null", "Evidence B without scope", "project-b", null, now, now);
			db.prepare(
				`INSERT INTO entities (
					id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at
				) VALUES ('shared-project-entity', 'SharedProjectArtifact', 'sharedprojectartifact', 'project', 'default', 10, ?, ?)`,
			).run(now, now);
			db.prepare("INSERT INTO memory_entity_mentions (memory_id, entity_id) VALUES (?, ?)").run(
				"memory-a-work",
				"shared-project-entity",
			);
			db.prepare("INSERT INTO memory_entity_mentions (memory_id, entity_id) VALUES (?, ?)").run(
				"memory-b-work",
				"shared-project-entity",
			);
			db.prepare("INSERT INTO memory_entity_mentions (memory_id, entity_id) VALUES (?, ?)").run(
				"memory-a-null",
				"shared-project-entity",
			);
			db.prepare("INSERT INTO memory_entity_mentions (memory_id, entity_id) VALUES (?, ?)").run(
				"memory-b-null",
				"shared-project-entity",
			);
			db.prepare(
				`INSERT INTO entity_aspects (
					id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at
				) VALUES ('shared-project-aspect', 'shared-project-entity', 'default', 'facts', 'facts', 1, ?, ?)`,
			).run(now, now);
			const attributes = db.prepare(
				`INSERT INTO entity_attributes (
					id, aspect_id, agent_id, memory_id, kind, content, normalized_content,
					confidence, importance, status, created_at, updated_at
				) VALUES (?, 'shared-project-aspect', 'default', ?, 'attribute', ?, ?, 1, ?, 'active', ?, ?)`,
			);
			attributes.run("attribute-a-work", "memory-a-work", "PROJECT_A_WORK_ONLY", "project a work only", 0.9, now, now);
			attributes.run(
				"attribute-b-work",
				"memory-b-work",
				"PROJECT_B_WORK_SECRET",
				"project b work secret",
				0.8,
				now,
				now,
			);
			attributes.run(
				"attribute-a-null",
				"memory-a-null",
				"PROJECT_A_NULL_SCOPE_ONLY",
				"project a null scope only",
				0.7,
				now,
				now,
			);
			attributes.run(
				"attribute-b-null",
				"memory-b-null",
				"PROJECT_B_NULL_SCOPE_SECRET",
				"project b null scope secret",
				0.6,
				now,
				now,
			);
			attributes.run("attribute-unlinked", null, "UNLINKED_ATTRIBUTE_SECRET", "unlinked attribute secret", 1, now, now);
		});

		const cfg = testCfg({ graph: true, traversal: true });
		const base = {
			query: "SharedProjectArtifact",
			keywordQuery: "SharedProjectArtifact",
			limit: 10,
			agentId: "default",
			readPolicy: "isolated" as const,
			project: "project-a",
		};
		for (const testCase of [
			{
				scope: "workspace-a",
				expected: "PROJECT_A_WORK_ONLY",
				forbidden: ["PROJECT_B_WORK_SECRET", "PROJECT_A_NULL_SCOPE_ONLY", "PROJECT_B_NULL_SCOPE_SECRET"],
			},
			{
				scope: null,
				expected: "PROJECT_A_NULL_SCOPE_ONLY",
				forbidden: ["PROJECT_A_WORK_ONLY", "PROJECT_B_WORK_SECRET", "PROJECT_B_NULL_SCOPE_SECRET"],
			},
		]) {
			const result = await hybridRecall({ ...base, scope: testCase.scope }, cfg, async () => null);
			const context = JSON.stringify({ entities: result.entities, results: result.results });
			expect(context).toContain(testCase.expected);
			expect(context).not.toContain("UNLINKED_ATTRIBUTE_SECRET");
			for (const forbidden of testCase.forbidden) expect(context).not.toContain(forbidden);
			expect(
				result.results.some((row) => row.source === "constructed" && row.content.includes(testCase.expected)),
			).toBe(true);
		}
	});

	it("skips null embedding vectors in traversal cosine scoring without crashing", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.exec(`
				DROP TABLE IF EXISTS embeddings;
				CREATE TABLE embeddings (
					id TEXT PRIMARY KEY,
					content_hash TEXT NOT NULL UNIQUE,
					vector BLOB,
					dimensions INTEGER NOT NULL,
					source_type TEXT NOT NULL,
					source_id TEXT NOT NULL,
					chunk_text TEXT NOT NULL,
					created_at TEXT NOT NULL
				);
			`);

			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
			).run("mem-null-vec", "Signet traversal memory", now, now);

			db.prepare(
				`INSERT INTO entities (
					id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at
				) VALUES (?, ?, ?, 'project', 'default', 5, ?, ?)`,
			).run("ent-null-vec", "Signet", "signet", now, now);

			db.prepare(
				`INSERT INTO entity_aspects (
					id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at
				) VALUES (?, ?, 'default', 'context', 'context', 0.9, ?, ?)`,
			).run("asp-null-vec", "ent-null-vec", now, now);

			db.prepare(
				`INSERT INTO entity_attributes (
					id, aspect_id, agent_id, memory_id, kind, content, normalized_content, confidence, importance, status, created_at, updated_at
				) VALUES (?, ?, 'default', ?, 'attribute', ?, ?, 1, 0.9, 'active', ?, ?)`,
			).run(
				"attr-null-vec",
				"asp-null-vec",
				"mem-null-vec",
				"Signet traversal memory",
				"signet traversal memory",
				now,
				now,
			);

			db.prepare(
				`INSERT INTO embeddings (
					id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at
				) VALUES (?, ?, NULL, 3, 'memory', ?, ?, ?)`,
			).run("emb-null-vec", "hash-null-vec", "mem-null-vec", "Signet traversal memory", now);
		});

		const cfg = testCfg({ graph: true, traversal: true });

		const result = await hybridRecall(
			{
				query: "Signet",
				keywordQuery: "Signet",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			cfg,
			async () => [0.1, 0.2, 0.3],
		);

		expect(result.results.length).toBeGreaterThan(0);
		expect(result.results.map((row) => row.id)).toContain("mem-null-vec");
	});

	it("keeps traversal-only evidence below directly anchored recall hits", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
			).run("mem-direct-commute", "daily commute to work takes thirty minutes", now, now);

			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
			).run("mem-traversal-food", "favorite food is swordfish at the corner restaurant", now, now);

			db.prepare(
				`INSERT INTO entities (
					id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at
				) VALUES (?, ?, ?, 'concept', 'default', 5, ?, ?)`,
			).run("ent-commute", "commute", "commute", now, now);

			db.prepare(
				`INSERT INTO entity_aspects (
					id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at
				) VALUES (?, ?, 'default', 'context', 'context', 0.9, ?, ?)`,
			).run("asp-commute", "ent-commute", now, now);

			db.prepare(
				`INSERT INTO entity_attributes (
					id, aspect_id, agent_id, memory_id, kind, content, normalized_content, confidence, importance, status, created_at, updated_at
				) VALUES (?, ?, 'default', ?, 'attribute', ?, ?, 1, 1, 'active', ?, ?)`,
			).run(
				"attr-commute-food",
				"asp-commute",
				"mem-traversal-food",
				"favorite food is swordfish at the corner restaurant",
				"favorite food is swordfish at the corner restaurant",
				now,
				now,
			);
		});

		const cfg = loadMemoryConfig(dir);
		cfg.search.rehearsal_enabled = false;
		cfg.search.min_score = 0;
		cfg.pipelineV2.graph.enabled = true;
		cfg.pipelineV2.traversal.enabled = true;
		cfg.pipelineV2.traversal.primary = true;
		cfg.pipelineV2.reranker.enabled = false;

		const result = await hybridRecall(
			{
				query: "commute to work",
				keywordQuery: "commute to work",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			cfg,
			async () => null,
		);

		const ids = result.results.map((row) => row.id);
		expect(ids).toContain("mem-direct-commute");
		expect(ids).toContain("mem-traversal-food");
		expect(ids.indexOf("mem-direct-commute")).toBeLessThan(ids.indexOf("mem-traversal-food"));
	});

	it("uses prospective hints as their own evidence channel", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
			).run("mem-spotify", "The user listens on Spotify during the workday.", now, now);

			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
			).run("mem-netflix", "Netflix is a video streaming service for movies.", now, now);

			db.prepare(
				`INSERT INTO memory_hints (id, memory_id, agent_id, hint, created_at)
				 VALUES (?, ?, 'default', ?, ?)`,
			).run("hint-spotify", "mem-spotify", "What music streaming service has the user been using lately?", now);
		});

		const cfg = loadMemoryConfig(dir);
		cfg.search.rehearsal_enabled = false;
		cfg.search.min_score = 0;
		cfg.pipelineV2.graph.enabled = false;
		cfg.pipelineV2.traversal.enabled = false;
		cfg.pipelineV2.reranker.enabled = false;
		cfg.pipelineV2.hints.enabled = true;

		const result = await hybridRecall(
			{
				query: "What music streaming service have I been using lately?",
				keywordQuery: "What music streaming service have I been using lately?",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			cfg,
			async () => null,
		);

		expect(result.results[0]?.id).toBe("mem-spotify");
		expect(result.results[0]?.source).toBe("hint");
		expect(result.results[0]?.score).toBeLessThan(0.8);
	});

	it("scales a hint by how much of it the query shares", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
			).run("mem-report-rule", "Verify every number before presenting a report.", now, now);

			db.prepare(
				`INSERT INTO memory_hints (id, memory_id, agent_id, hint, created_at)
				 VALUES (?, ?, 'default', ?, ?)`,
			).run("hint-report-rule", "mem-report-rule", "check data before summary", now);
		});

		const cfg = loadMemoryConfig(dir);
		cfg.search.rehearsal_enabled = false;
		cfg.search.min_score = 0;
		cfg.pipelineV2.graph.enabled = false;
		cfg.pipelineV2.traversal.enabled = false;
		cfg.pipelineV2.reranker.enabled = false;
		cfg.pipelineV2.hints.enabled = true;

		const result = await hybridRecall(
			{
				query: "undoing a completion event lost its guard check",
				keywordQuery: "undoing a completion event lost its guard check",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			cfg,
			async () => null,
		);

		const hit = result.results.find((row) => row.id === "mem-report-rule");
		expect(hit?.source).toBe("hint");
		expect(hit?.score).toBeLessThan(0.3);
	});

	it("does not let rehearsal lift a hint-only row past the hint cap", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by, access_count, last_accessed
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test', 1000, ?)`,
			).run("mem-hot-hint", "favorite food is swordfish at the corner restaurant", now, now, now);

			db.prepare(
				`INSERT INTO memory_hints (id, memory_id, agent_id, hint, created_at)
				 VALUES (?, ?, 'default', ?, ?)`,
			).run("hint-hot-hint", "mem-hot-hint", "commute to work", now);
		});

		const recallHint = async (rehearsal: boolean) => {
			const cfg = loadMemoryConfig(dir);
			cfg.search.rehearsal_enabled = rehearsal;
			cfg.search.rehearsal_weight = 0.5;
			cfg.search.min_score = 0;
			cfg.pipelineV2.graph.enabled = false;
			cfg.pipelineV2.traversal.enabled = false;
			cfg.pipelineV2.reranker.enabled = false;
			cfg.pipelineV2.hints.enabled = true;
			const result = await hybridRecall(
				{
					query: "commute to work",
					keywordQuery: "commute to work",
					limit: 5,
					agentId: "default",
					readPolicy: "isolated",
				},
				cfg,
				async () => null,
			);
			return result.results.find((row) => row.id === "mem-hot-hint");
		};

		const plain = await recallHint(false);
		const boosted = await recallHint(true);
		expect(plain?.score).toBe(HINT_ONLY_SCORE_CAP);
		expect(boosted?.score).toBe(HINT_ONLY_SCORE_CAP);
	});

	it("scores hint coverage against the sanitized FTS query", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
			).run("mem-joined-hint", "favorite food is swordfish at the corner restaurant", now, now);

			db.prepare(
				`INSERT INTO memory_hints (id, memory_id, agent_id, hint, created_at)
				 VALUES (?, ?, 'default', ?, ?)`,
			).run("hint-joined", "mem-joined-hint", "foobar", now);
		});

		const cfg = loadMemoryConfig(dir);
		cfg.search.rehearsal_enabled = false;
		cfg.search.min_score = 0;
		cfg.pipelineV2.graph.enabled = false;
		cfg.pipelineV2.traversal.enabled = false;
		cfg.pipelineV2.reranker.enabled = false;
		cfg.pipelineV2.hints.enabled = true;
		const result = await hybridRecall(
			{
				query: "foo(bar)",
				keywordQuery: "foo(bar)",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			cfg,
			async () => null,
		);

		const row = result.results.find((candidate) => candidate.id === "mem-joined-hint");
		expect(row?.score ?? 0).toBeGreaterThan(0);
	});

	it("uses structured path candidates when lexical recall misses a music platform", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
			).run("mem-spotify-structured", "Speaker A has been listening to songs on Spotify lately.", now, now);

			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
			).run(
				"mem-netflix-distractor",
				"Netflix is a video streaming service with documentary recommendations.",
				now,
				now,
			);

			db.prepare(
				`INSERT INTO entities (
					id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at
				) VALUES (?, ?, ?, 'person', 'default', 1, ?, ?)`,
			).run("ent-music-user", "MemoryBench User music", "memorybench user music", now, now);

			db.prepare(
				`INSERT INTO entity_aspects (
					id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at
				) VALUES (?, ?, 'default', 'music_preferences', 'music_preferences', 0.9, ?, ?)`,
			).run("asp-music-user", "ent-music-user", now, now);

			db.prepare(
				`INSERT INTO entity_attributes (
					id, aspect_id, agent_id, memory_id, kind, group_key, claim_key, content, normalized_content,
					confidence, importance, status, created_at, updated_at
				) VALUES (?, ?, 'default', ?, 'attribute', ?, ?, ?, ?, 1, 0.95, 'active', ?, ?)`,
			).run(
				"attr-music-user",
				"asp-music-user",
				"mem-spotify-structured",
				"listening_habits",
				"recent_platform",
				"Speaker A has been listening to songs on Spotify lately.",
				"speaker a has been listening to songs on spotify lately",
				now,
				now,
			);

			db.prepare(
				`INSERT INTO memory_hints (id, memory_id, agent_id, hint, created_at)
				 VALUES (?, ?, 'default', ?, ?)`,
			).run(
				"hint-spotify-structured",
				"mem-spotify-structured",
				"What music streaming service has the user been using lately?",
				now,
			);
		});

		const cfg = loadMemoryConfig(dir);
		cfg.search.rehearsal_enabled = false;
		cfg.search.min_score = 0;
		cfg.pipelineV2.graph.enabled = true;
		cfg.pipelineV2.traversal.enabled = false;
		cfg.pipelineV2.reranker.enabled = false;

		const result = await hybridRecall(
			{
				query: "What music streaming service has the user been using lately?",
				keywordQuery: "What music streaming service has the user been using lately?",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			cfg,
			async () => null,
		);

		const hit = result.results.find((row) => row.id === "mem-spotify-structured");
		expect(hit).toBeDefined();
		expect(["structured", "sec"]).toContain(hit?.source);
		expect(hit?.score).toBeGreaterThan(0.75);
	});

	it("does not use transcript fallback when extracted memory compressed away media details", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO session_transcripts (
					session_key, content, harness, project, agent_id, created_at, updated_at
				) VALUES (?, ?, 'memorybench-session', ?, ?, ?, ?)`,
			).run(
				"bench-scope:answer_0250ae1c",
				`user: Can you recommend some stand-up comedy specials on Netflix with strong storytelling abilities?
assistant: John Mulaney's Kid Gorgeous is an excellent example. Hasan Minhaj: Homecoming King and Mike Birbiglia: My Girlfriend's Boyfriend are strong storytelling specials.`,
				"memorybench",
				"default",
				now,
				now,
			);
		});

		const cfg = loadMemoryConfig(dir);
		cfg.search.rehearsal_enabled = false;
		cfg.search.min_score = 0;
		cfg.pipelineV2.graph.enabled = false;
		cfg.pipelineV2.traversal.enabled = false;
		cfg.pipelineV2.reranker.enabled = false;

		const result = await hybridRecall(
			{
				query: "Can you recommend a show or movie for me to watch tonight?",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
				project: "memorybench",
				scope: "bench-scope",
				expand: true,
			},
			cfg,
			async () => null,
		);

		expect(result.results).toEqual([]);
		expect(JSON.stringify(result)).not.toContain("stand-up comedy specials on Netflix");
	});

	it("dampens stale structured memories and annotates current replacements", async () => {
		const oldDate = "2023-05-01T12:00:00.000Z";
		const newDate = "2023-06-01T12:00:00.000Z";
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
			).run("mem-old-restaurants", "The user had tried three Korean restaurants.", oldDate, oldDate);

			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
			).run("mem-new-restaurants", "The user has now tried four Korean restaurants.", newDate, newDate);

			db.prepare(
				`INSERT INTO entities (
					id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at
				) VALUES (?, ?, ?, 'person', 'default', 2, ?, ?)`,
			).run("ent-restaurants", "MemoryBench User restaurants", "memorybench user restaurants", oldDate, newDate);

			db.prepare(
				`INSERT INTO entity_aspects (
					id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at
				) VALUES (?, ?, 'default', 'dining history', 'dining history', 0.9, ?, ?)`,
			).run("asp-restaurants", "ent-restaurants", oldDate, newDate);

			db.prepare(
				`INSERT INTO entity_attributes (
					id, aspect_id, agent_id, memory_id, kind, content, normalized_content,
					confidence, importance, status, superseded_by, created_at, updated_at
				) VALUES (?, 'asp-restaurants', 'default', ?, 'attribute', ?, ?, 1, 0.9, ?, ?, ?, ?)`,
			).run(
				"attr-old-restaurants",
				"mem-old-restaurants",
				"MemoryBench User restaurants has tried three Korean restaurants.",
				"memorybench user restaurants has tried three korean restaurants",
				"superseded",
				"attr-new-restaurants",
				oldDate,
				newDate,
			);
			db.prepare(
				`INSERT INTO entity_attributes (
					id, aspect_id, agent_id, memory_id, kind, content, normalized_content,
					confidence, importance, status, created_at, updated_at
				) VALUES (?, 'asp-restaurants', 'default', ?, 'attribute', ?, ?, 1, 0.9, 'active', ?, ?)`,
			).run(
				"attr-new-restaurants",
				"mem-new-restaurants",
				"MemoryBench User restaurants has now tried four Korean restaurants.",
				"memorybench user restaurants has now tried four korean restaurants",
				newDate,
				newDate,
			);
		});

		const cfg = loadMemoryConfig(dir);
		cfg.search.rehearsal_enabled = false;
		cfg.search.min_score = 0;
		cfg.pipelineV2.graph.enabled = false;
		cfg.pipelineV2.traversal.enabled = false;
		cfg.pipelineV2.reranker.enabled = false;

		const result = await hybridRecall(
			{
				query: "How many Korean restaurants has the user tried?",
				keywordQuery: "How many Korean restaurants has the user tried?",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			cfg,
			async () => null,
		);

		const ids = result.results.map((row) => row.id);
		expect(ids.indexOf("mem-new-restaurants")).toBeLessThan(ids.indexOf("mem-old-restaurants"));
		const stale = result.results.find((row) => row.id === "mem-old-restaurants");
		expect(stale?.content).toContain("[Signet currentness]");
		expect(stale?.content).toContain("Superseded structured facts");
		expect(stale?.content).toContain(
			"Current replacement: MemoryBench User restaurants has now tried four Korean restaurants.",
		);
	});

	it("reapplies project filtering during hydration for traversal results", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, project, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, ?, 'test')`,
			).run("mem-project", "Signet project memory for Nicholai", "/home/nicholai", now, now);

			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, project, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', NULL, ?, ?, 'test')`,
			).run("mem-null-project", "Signet global traversal memory", now, now);

			db.prepare(
				`INSERT INTO entities (
					id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at
				) VALUES (?, ?, ?, 'project', 'default', 5, ?, ?)`,
			).run("ent-project-filter", "Signet", "signet", now, now);

			db.prepare(
				`INSERT INTO entity_aspects (
					id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at
				) VALUES (?, ?, 'default', 'context', 'context', 0.9, ?, ?)`,
			).run("asp-project-filter", "ent-project-filter", now, now);

			const attr = db.prepare(
				`INSERT INTO entity_attributes (
					id, aspect_id, agent_id, memory_id, kind, content, normalized_content, confidence, importance, status, created_at, updated_at
				) VALUES (?, 'asp-project-filter', 'default', ?, 'attribute', ?, ?, 1, 0.9, 'active', ?, ?)`,
			);
			attr.run(
				"attr-project-filter",
				"mem-project",
				"Signet project memory for Nicholai",
				"signet project memory for nicholai",
				now,
				now,
			);
			attr.run(
				"attr-null-project-filter",
				"mem-null-project",
				"Signet global traversal memory",
				"signet global traversal memory",
				now,
				now,
			);
		});

		const cfg = testCfg({ graph: true, traversal: true, traversalPrimary: true });

		const result = await hybridRecall(
			{
				query: "Signet",
				keywordQuery: "Signet",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
				project: "/home/nicholai",
			},
			cfg,
			async () => null,
		);

		expect(result.results.map((row) => row.id)).toContain("mem-project");
		expect(result.results.map((row) => row.id)).not.toContain("mem-null-project");
	});

	it("assembles scoped over-fetch results after unauthorized candidates are removed", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, project, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, ?, 'test')`,
			).run("mem-authorized-project", "Signet authorized project recall marker", "/home/nicholai", now, now);

			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, project, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', NULL, ?, ?, 'test')`,
			).run("mem-unauthorized-project", "Signet unauthorized traversal recall marker", now, now);

			db.prepare(
				`INSERT INTO entities (
					id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at
				) VALUES (?, ?, ?, 'project', 'default', 5, ?, ?)`,
			).run("ent-overfetch", "Signet", "signet", now, now);

			db.prepare(
				`INSERT INTO entity_aspects (
					id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at
				) VALUES (?, ?, 'default', 'context', 'context', 0.9, ?, ?)`,
			).run("asp-overfetch", "ent-overfetch", now, now);

			const attr = db.prepare(
				`INSERT INTO entity_attributes (
					id, aspect_id, agent_id, memory_id, kind, content, normalized_content, confidence, importance, status, created_at, updated_at
				) VALUES (?, 'asp-overfetch', 'default', ?, 'attribute', ?, ?, 1, ?, 'active', ?, ?)`,
			);
			attr.run(
				"attr-unauthorized-overfetch",
				"mem-unauthorized-project",
				"Signet unauthorized traversal recall marker",
				"signet unauthorized traversal recall marker",
				1,
				now,
				now,
			);
			attr.run(
				"attr-authorized-overfetch",
				"mem-authorized-project",
				"Signet authorized project recall marker",
				"signet authorized project recall marker",
				0.5,
				now,
				now,
			);
		});

		const cfg = testCfg({ graph: true, traversal: true, traversalPrimary: true });

		const result = await hybridRecall(
			{
				query: "Signet",
				keywordQuery: "Signet",
				limit: 1,
				agentId: "default",
				readPolicy: "isolated",
				project: "/home/nicholai",
			},
			cfg,
			async () => null,
		);

		expect(result.results.map((row) => row.id)).toEqual(["mem-authorized-project"]);
	});

	it("does not use pinned entities as implicit traversal ballast for recall queries", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, 'test')`,
			).run("mem-pinned-only", "Nicholai general pinned traversal memory", now, now);

			db.prepare(
				`INSERT INTO entities (
					id, name, canonical_name, entity_type, agent_id, mentions, pinned, pinned_at, created_at, updated_at
				) VALUES (?, ?, ?, 'person', 'default', 10, 1, ?, ?, ?)`,
			).run("ent-pinned-only", "Nicholai", "nicholai", now, now, now);

			db.prepare(
				`INSERT INTO entity_aspects (
					id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at
				) VALUES (?, ?, 'default', 'context', 'context', 0.9, ?, ?)`,
			).run("asp-pinned-only", "ent-pinned-only", now, now);

			db.prepare(
				`INSERT INTO entity_attributes (
					id, aspect_id, agent_id, memory_id, kind, content, normalized_content, confidence, importance, status, created_at, updated_at
				) VALUES (?, ?, 'default', ?, 'attribute', ?, ?, 1, 0.9, 'active', ?, ?)`,
			).run(
				"attr-pinned-only",
				"asp-pinned-only",
				"mem-pinned-only",
				"Nicholai general pinned traversal memory",
				"nicholai general pinned traversal memory",
				now,
				now,
			);
		});

		const cfg = testCfg({ graph: true, traversal: true, traversalPrimary: true });

		const result = await hybridRecall(
			{
				query: "proud",
				keywordQuery: "proud",
				limit: 5,
				agentId: "default",
				readPolicy: "isolated",
			},
			cfg,
			async () => null,
		);

		expect(result.results.map((row) => row.id)).not.toContain("mem-pinned-only");
	});

	it("escapes LIKE metacharacters in tag filter values", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, tags, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, ?, 'test')`,
			).run("mem-like-escape", "tagged memory", "important,work", now, now);

			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, tags, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'default', ?, ?, ?, 'test')`,
			).run("mem-like-other", "percent memory", "other", now, now);
		});

		const cfg = testCfg();

		const result = await hybridRecall(
			{
				query: "tagged",
				keywordQuery: "tagged",
				limit: 10,
				agentId: "default",
				readPolicy: "isolated",
				tags: "%",
			},
			cfg,
			async () => null,
		);

		const ids = result.results.map((row) => row.id);
		expect(ids).not.toContain("mem-like-escape");
		expect(ids).not.toContain("mem-like-other");
	});
});

describe("transcriptExcerpt", () => {
	it("chooses the densest query window instead of the first weak term match", async () => {
		const transcript = [
			"assistant: Worsted weight yarn works for many amigurumi projects if you adjust hook size.",
			"assistant: Here is a long filler answer about gauge, density, fabric, toys, and hooks.".repeat(8),
			"user: I have a stash of 17 skeins of worsted weight yarn that I found recently.",
		].join(" ");

		const excerpt = transcriptExcerpt(transcript, "How many skeins of worsted weight yarn did I find in my stash?");

		expect(excerpt).toContain("17 skeins");
		expect(excerpt).toContain("stash");
	});

	it("uses meeting and temporal variants when choosing an excerpt", async () => {
		const transcript = [
			"assistant: Questions to ask Mark and Sarah about the local history include festivals and museums.",
			"assistant: Here is filler about travel, hometowns, and restaurant planning.".repeat(8),
			"user: I met Mark and Sarah on a beach trip about a month ago.",
		].join(" ");

		const excerpt = transcriptExcerpt(transcript, "Who did I meet first, Mark and Sarah or Tom?");

		expect(excerpt).toContain("met Mark and Sarah");
		expect(excerpt).toContain("about a month ago");
	});
});

describe("local agent fallback scope regression tests", () => {
	const localScope = (readPolicy: "group" | "shared", policyGroup: string | null) => {
		const filter = buildMemorySearchFilterClause({
			scope: null,
			agentId: "agent-x",
			readScope: localTestReadScope("agent-x", readPolicy, policyGroup),
		});
		const db = openConnection(":memory:", { networkFilesystem: false, now: new Date().toISOString() });
		try {
			runMigrations(db);
			db.prepare(
				"INSERT INTO agents(id, name, read_policy, policy_group, created_at, updated_at) VALUES ('agent-x', 'agent-x', ?, ?, '2026-01-01', '2026-01-01')",
			).run(readPolicy, policyGroup);
			const expanded = expandScopeSlots(db, filter.sql, filter.args);
			return { sql: expanded.sql, args: expanded.params };
		} finally {
			db.close();
		}
	};

	it("falls back to isolated scope when policy is 'group' but policyGroup is null", async () => {
		const result = localScope("group", null);
		expect(result.sql).toBe(
			" AND m.scope IS NULL AND m.agent_id = ? AND COALESCE(m.visibility,'global') != 'archived' AND (m.superseded_by IS NULL OR NOT EXISTS(SELECT 1 FROM memories _readable_superseder WHERE _readable_superseder.id=m.superseded_by AND _readable_superseder.agent_id = ? AND COALESCE(_readable_superseder.visibility,'global') != 'archived'))",
		);
		expect(result.args).toEqual(["agent-x", "agent-x"]);
	});

	it("uses group scope when both readPolicy and policyGroup are provided", async () => {
		const result = localScope("group", "team-a");
		expect(result.sql).toContain("policy_group = ?");
		expect(result.args).toEqual(["team-a", "agent-x", "team-a", "agent-x"]);
	});

	it("uses shared scope for readPolicy 'shared'", async () => {
		const result = localScope("shared", null);
		expect(result.sql).toContain("m.visibility = 'global'");
		expect(result.args).toEqual(["agent-x", "agent-x"]);
	});
});
