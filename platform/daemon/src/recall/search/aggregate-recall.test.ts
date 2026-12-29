import { initTestDbAccessor as initDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compartmentForWrite } from "../../../../core/src/compartment-shards";
import { localAllReadScope, type RouteRequest } from "@signet/core";
import { ensureEmbeddingIndexState } from "../../embeddings/index/state";
import {
	type AggregateInferenceRouter,
	aggregateRecall as scopedAggregateRecall,
	InvalidAggregateRecallBudgetError,
} from "./aggregate-recall";
import { normalizeAndHashContent } from "../text/content-normalization";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { getOrCreateInferenceRouter, resetInferenceRouterForTests } from "../../inference/router/router";
import { loadMemoryConfig } from "../../config/memory-config";
import type { RecallParams, RecallResponse, RecallResult } from "./memory-search";
import { txIngestEnvelope } from "../../memory/transactions";
import { WriteProject } from "../../memory/write-project";
import { type LocalScopeHint, withLocalReadScope } from "../scope/test-support/local-read-scope";

type ScopedAggregateRecallDeps = Parameters<typeof scopedAggregateRecall>[2];
function aggregateRecall(
	params: Omit<RecallParams, "readScope"> & LocalScopeHint,
	cfg: Parameters<typeof scopedAggregateRecall>[1],
	deps: Omit<ScopedAggregateRecallDeps, "writeProject"> & Partial<Pick<ScopedAggregateRecallDeps, "writeProject">>,
): ReturnType<typeof scopedAggregateRecall> {
	return scopedAggregateRecall(withLocalReadScope(params), cfg, {
		writeProject: WriteProject.fromPrincipal(params.project),
		...deps,
	});
}

const originalFetch = globalThis.fetch;
const originalOpenAiApiKey = process.env.OPENAI_API_KEY;

function row(
	id: string,
	content: string,
	opts: { readonly visibility?: string | null; readonly scope?: string | null; readonly project?: string | null } = {},
): RecallResult {
	const now = "2026-05-20T12:00:00.000Z";
	return {
		id,
		content,
		content_length: content.length,
		truncated: false,
		score: 0.9,
		source: "hybrid",
		type: "semantic",
		tags: null,
		pinned: false,
		importance: 0.7,
		who: "test",
		project: null,
		created_at: now,
		visibility: "global",
		scope: null,
		...opts,
	};
}

function response(query: string, results: readonly RecallResult[], partial = false): RecallResponse {
	return {
		results: [...results],
		query,
		method: "hybrid",
		meta: {
			totalReturned: results.length,
			hasSupplementary: false,
			noHits: results.length === 0,
			...(partial ? { partial: true } : {}),
			timings: { totalMs: 0, stages: [] },
		},
	};
}

function aggregateKeyForTest(input: {
	readonly agentId: string;
	readonly project: string | null;
	readonly query: string;
	readonly budget: "small" | "medium" | "large";
	readonly sourceMemoryIds: readonly string[];
}): string {
	const hash = createHash("sha256")
		.update(input.agentId)
		.update("\0")
		.update(input.project ?? "")
		.update("\0")
		.update(input.query.trim().replace(/\s+/g, " ").toLowerCase())
		.update("\0")
		.update(input.budget)
		.update("\0")
		.update([...input.sourceMemoryIds].sort().join("\0"))
		.digest("hex");
	return `aggregate-recall:${hash}`;
}

class StaticRouter implements AggregateInferenceRouter {
	calls: RouteRequest[] = [];
	prompts: string[] = [];
	opts: Array<{
		readonly timeoutMs?: number;
		readonly maxTokens?: number;
		readonly refresh?: boolean;
		readonly acpxHooks?: "disabled" | "inherit";
	}> = [];

	constructor(private readonly synthesisText = "Aggregate answer from memory evidence.") {}

	async execute(
		request: RouteRequest,
		prompt: string,
		opts?: {
			readonly timeoutMs?: number;
			readonly maxTokens?: number;
			readonly refresh?: boolean;
			readonly acpxHooks?: "disabled" | "inherit";
		},
	): ReturnType<AggregateInferenceRouter["execute"]> {
		this.calls.push(request);
		this.prompts.push(prompt);
		this.opts.push(opts ?? {});
		const callNumber = this.calls.length;
		return {
			ok: true,
			value: {
				text: callNumber === 1 ? JSON.stringify({ queries: ["follow up one", "follow up two"] }) : this.synthesisText,
				usage: {
					inputTokens: callNumber * 10,
					outputTokens: callNumber,
					cacheReadTokens: callNumber,
					cacheCreationTokens: null,
					totalTokens: callNumber * 10 + callNumber + callNumber,
					totalCost: callNumber / 1000,
					totalDurationMs: callNumber * 100,
					accountingProvenance: "provider_reported",
				},
				attempts: [
					{
						targetRef: "test-router/default",
						ok: true,
						durationMs: callNumber * 100,
						usage: {
							inputTokens: callNumber * 10,
							outputTokens: callNumber,
							cacheReadTokens: callNumber,
							cacheCreationTokens: null,
							totalTokens: callNumber * 10 + callNumber + callNumber,
							totalCost: callNumber / 1000,
							totalDurationMs: callNumber * 100,
							accountingProvenance: "provider_reported",
						},
					},
				],
			},
		};
	}
}

class SynthesisFailingRouter extends StaticRouter {
	override async execute(
		request: RouteRequest,
		prompt: string,
		opts?: {
			readonly timeoutMs?: number;
			readonly maxTokens?: number;
			readonly refresh?: boolean;
			readonly acpxHooks?: "disabled" | "inherit";
		},
	): ReturnType<AggregateInferenceRouter["execute"]> {
		if (this.calls.length === 1) {
			this.calls.push(request);
			this.prompts.push(prompt);
			this.opts.push(opts ?? {});
			return { ok: false, error: new Error("synthesis unavailable") };
		}
		return super.execute(request, prompt, opts);
	}
}

function quietLogger(): { readonly warn: ReturnType<typeof mock> } {
	return {
		warn: mock((_category: string, _message: string, _data?: Record<string, unknown>) => {}),
	};
}

describe("aggregateRecall", () => {
	let dir = "";
	let prevSignetPath: string | undefined;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "signet-aggregate-recall-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		writeFileSync(join(dir, "agent.yaml"), "name: AggregateRecallTest\n");
		prevSignetPath = process.env.SIGNET_PATH;
		process.env.SIGNET_PATH = dir;
		await initDbAccessor(join(dir, "memory", "memories.db"));
		getDbAccessor().withWriteTx((db) => {
			for (const [id, agent] of [
				["mem-1", "agent-a"],
				["mem-2", "agent-a"],
				["mem-3", "agent-a"],
				["mem-api-1", "agent-a"],
				["mem-private", "agent-private"],
				["mem-legacy", "agent-legacy"],
			])
				db.prepare("INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES(?,? ,?,'now','now')").run(
					id,
					`Evidence ${id}`,
					agent,
				);
		});
	});

	afterEach(async () => {
		await closeDbAccessor();
		globalThis.fetch = originalFetch;
		if (originalOpenAiApiKey === undefined) {
			Reflect.deleteProperty(process.env, "OPENAI_API_KEY");
		} else {
			process.env.OPENAI_API_KEY = originalOpenAiApiKey;
		}
		resetInferenceRouterForTests();
		if (prevSignetPath === undefined) {
			Reflect.deleteProperty(process.env as Record<string, string | undefined>, "SIGNET_PATH");
		} else {
			process.env.SIGNET_PATH = prevSignetPath;
		}
		rmSync(dir, { recursive: true, force: true });
	});

	it("labels aggregate evidence, hints, and embeddings and keeps the initiating author", async () => {
		await getDbAccessor().withWriteTxAsync((db) => {
			db.exec(
				"INSERT INTO users(id,username,display_name,role) VALUES('alice','alice','Alice','member'); INSERT INTO classifications(id,name) VALUES('cls_hr','HR'),('cls_fin','Finance'); INSERT INTO classification_assignments VALUES('memory','mem-1','agent-a','cls_hr','alice','now'),('memory','mem-2','agent-a','cls_fin','alice','now')",
			);
			for (const id of ["mem-1", "mem-2"]) {
				db.prepare("UPDATE memories SET compartment_id=? WHERE id=?").run(
					compartmentForWrite(db, { agentId: "agent-a", memoryId: id }),
					id,
				);
			}
		});
		const cfg = loadMemoryConfig(dir);
		getDbAccessor().withWriteTx((db) => ensureEmbeddingIndexState(db, cfg.embedding, new Date().toISOString()));
		const result = await aggregateRecall({ query: "private facts", agentId: "agent-a", aggregate: true }, cfg, {
			author: { userId: "alice", credential: "session:alice" },
			router: new StaticRouter("The classified synthesis contains secludedsynthesis."),
			embedFn: async () => Array.from({ length: cfg.embedding.dimensions }, (_, index) => (index === 0 ? 1 : 0)),
			logger: quietLogger(),
			hybridRecall: async (params) =>
				response(params.query, [row("mem-1", "Private facts"), row("mem-2", "Finance facts")]),
		});
		const id = result.aggregate?.savedMemoryId;
		expect(typeof id).toBe("string");
		const persisted = await getDbAccessor().withReadDbAsync((db) => ({
			memory: db
				.prepare(
					"SELECT m.compartment_id,m.author_user_id,c.key FROM memories m JOIN compartments c ON c.id=m.compartment_id WHERE m.id=?",
				)
				.get(id),
			hint: db.prepare("SELECT compartment_id FROM memory_hints WHERE memory_id=?").get(id),
			embedding: db.prepare("SELECT compartment_id,agent_id FROM embeddings WHERE source_id=?").get(id),
			publicFts: db.prepare("SELECT count(*) n FROM memories_fts WHERE memories_fts MATCH 'secludedsynthesis'").get(),
			citations: db
				.prepare(
					"SELECT evidence_kind,evidence_id FROM evidence_citations WHERE derived_kind='memory' AND derived_id=? ORDER BY evidence_id",
				)
				.all(id),
		}));
		expect(persisted.memory).toEqual({
			compartment_id: expect.any(Number),
			author_user_id: "alice",
			key: "cls_fin,cls_hr",
		});
		expect(persisted.hint).toEqual({ compartment_id: persisted.memory?.compartment_id });
		expect(persisted.embedding).toEqual({ compartment_id: persisted.memory?.compartment_id, agent_id: "agent-a" });
		expect(persisted.publicFts).toEqual({ n: 0 });
		expect(persisted.citations).toEqual([
			{ evidence_kind: "memory", evidence_id: "mem-1" },
			{ evidence_kind: "memory", evidence_id: "mem-2" },
		]);
	});

	it("requires a resolved agent for a principal aggregate call", async () => {
		await expect(
			aggregateRecall({ query: "private facts", aggregate: true }, loadMemoryConfig(dir), {
				author: { userId: "alice", credential: "session:alice" },
				router: new StaticRouter(),
				embedFn: async () => null,
				hybridRecall: async (params) => response(params.query, [row("mem-1", "Private facts")]),
			}),
		).rejects.toThrow("agent_required");
	});

	it("rejects invalid aggregate budgets instead of falling back to small", async () => {
		await expect(
			aggregateRecall(
				{
					query: "what happened",
					aggregate: true,
					aggregateBudget: "maximum",
				} as unknown as RecallParams,
				loadMemoryConfig(dir),
				{
					author: { userId: null, credential: "system" },
					router: new StaticRouter(),
					embedFn: async () => null,
					logger: quietLogger(),
					hybridRecall: async () => response("what happened", []),
				},
			),
		).rejects.toBeInstanceOf(InvalidAggregateRecallBudgetError);
	});

	it("synthesizes, saves one normal memory, and links evidence sources", async () => {
		const router = new StaticRouter();
		const calls: string[] = [];
		const result = await aggregateRecall(
			{
				query: "what happened",
				aggregate: true,
				aggregateBudget: "small",
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router,
				embedFn: async () => null,
				logger: quietLogger(),
				now: () => new Date("2026-05-20T12:00:00.000Z"),
				idFactory: () => "aggregate-1",
				hybridRecall: async (params: RecallParams) => {
					calls.push(params.query);
					if (params.query === "follow up one") return response(params.query, [row("mem-2", "Second evidence")]);
					if (params.query === "follow up two") return response(params.query, [row("mem-3", "Third evidence")]);
					return response(params.query, [row("mem-1", "First evidence")]);
				},
			},
		);

		expect(calls).toEqual(["what happened", "follow up one", "follow up two"]);
		expect(router.calls.map((call) => call.operation)).toEqual(["aggregate_recall", "aggregate_recall"]);
		expect(router.opts.map((opts) => opts.acpxHooks)).toEqual(["disabled", "disabled"]);
		expect(router.prompts[1]).toContain("one concise atomic memory note");
		expect(router.prompts[1]).toContain("not as a direct reply");
		expect(router.prompts[1]).toContain("Restate the question's subject or relationship");
		expect(router.prompts[1]).toContain("partially answers the question");
		expect(router.prompts[1]).toContain("INSUFFICIENT_EVIDENCE");
		expect(result.results).toHaveLength(1);
		expect(result.results[0].id).toBe("aggregate-1");
		expect(result.results[0].source).toBe("aggregate-recall");
		expect(result.aggregate).toMatchObject({
			savedMemoryId: "aggregate-1",
			saved: true,
			deduped: false,
			sourceMemoryIds: ["mem-1", "mem-2", "mem-3"],
			stoppedReason: "complete",
			usage: {
				inputTokens: 30,
				outputTokens: 3,
				cacheReadTokens: 3,
				totalCost: 0.003,
				totalDurationMs: 300,
				accountingProvenance: "provider_reported",
				stages: [
					{
						name: "planning",
						targetRef: "test-router/default",
						attemptCount: 1,
						fallbackCount: 0,
						inputTokens: 10,
						accountingProvenance: "provider_reported",
					},
					{
						name: "synthesis",
						targetRef: "test-router/default",
						attemptCount: 1,
						fallbackCount: 0,
						inputTokens: 20,
						accountingProvenance: "provider_reported",
					},
				],
			},
		});
		expect(result.meta.timings.stages.map((stage) => stage.name)).toEqual([
			"aggregate_initial_recall",
			"aggregate_planning",
			"aggregate_followup_recalls",
			"aggregate_synthesis",
			"aggregate_save",
			"aggregate_embedding",
		]);

		const saved = getDbAccessor().withReadDb((db) =>
			db
				.prepare("SELECT source_type, idempotency_key, tags, who, type, extraction_status FROM memories WHERE id = ?")
				.get("aggregate-1"),
		) as Record<string, unknown>;
		expect(saved.source_type).toBe("aggregate-recall");
		expect(saved.idempotency_key).toStartWith("aggregate-recall:");
		expect(saved.tags).toBe("aggregate,recall");
		expect(saved.who).toBe("signet");
		expect(saved.type).toBe("semantic");
		expect(saved.extraction_status).toBe("none");
		const extractJobCount = getDbAccessor().withReadDb((db) =>
			db.prepare("SELECT COUNT(*) as cnt FROM memory_jobs WHERE memory_id = ?").get("aggregate-1"),
		) as { cnt: number };
		expect(extractJobCount.cnt).toBe(0);

		const links = getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					"SELECT source_id FROM derived_memory_sources WHERE derived_memory_id = ? AND source_kind = 'memory' ORDER BY source_id",
				)
				.all("aggregate-1"),
		) as Array<{ source_id: string }>;
		expect(links.map((link) => link.source_id)).toEqual(["mem-1", "mem-2", "mem-3"]);

		const hint = getDbAccessor().withReadDb(
			(db) => db.prepare("SELECT hint FROM memory_hints WHERE memory_id = ?").get("aggregate-1") as { hint: string },
		);
		expect(hint.hint).toBe("what happened");
	});

	it("never enqueues a legacy extract job — worker runtime is deleted (#946)", async () => {
		writeFileSync(
			join(dir, "agent.yaml"),
			`name: AggregateRecallTest
memory:
  dreaming:
    enabled: true
`,
		);

		const router = new StaticRouter();
		const result = await aggregateRecall(
			{
				query: "what happened",
				aggregate: true,
				aggregateBudget: "small",
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router,
				embedFn: async () => null,
				logger: quietLogger(),
				now: () => new Date("2026-05-20T12:00:00.000Z"),
				idFactory: () => "aggregate-dream",
				hybridRecall: async () => response("what happened", [row("mem-1", "First evidence")]),
			},
		);
		expect(result.aggregate).toMatchObject({ savedMemoryId: "aggregate-dream", saved: true });
		const jobCount = getDbAccessor().withReadDb((db) =>
			db
				.prepare("SELECT COUNT(*) as cnt FROM memory_jobs WHERE memory_id = ? AND job_type = 'extract'")
				.get("aggregate-dream"),
		) as { cnt: number };
		expect(jobCount.cnt).toBe(0);
	});

	it("synthesizes through a direct OpenAI-compatible API target without ACPX", async () => {
		writeFileSync(
			join(dir, "agent.yaml"),
			`inference:
  defaultPolicy: aggregate
  accounts:
    aggregate-api:
      kind: api
      providerFamily: openai-compatible
      credentialRef: OPENAI_API_KEY
  targets:
    aggregate:
      executor: openai-compatible
      account: aggregate-api
      endpoint: https://gateway.example.test/v1
      models:
        default:
          model: gpt-4o-mini
  policies:
    aggregate:
      mode: automatic
      defaultTargets:
        - aggregate/default
  workloads:
    aggregateRecall:
      target: aggregate/default
      taskClass: session_synthesis
`,
		);
		process.env.OPENAI_API_KEY = "test-openai-compatible-key";
		let chatCalls = 0;
		const seen: Array<{ readonly url: string; readonly authorization: string | null }> = [];
		globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			seen.push({ url, authorization: headers.get("authorization") });
			if (url.endsWith("/models")) {
				return Promise.resolve(new Response("not found", { status: 404 }));
			}
			chatCalls += 1;
			const content =
				chatCalls === 1
					? JSON.stringify({ queries: [] })
					: "Aggregate recall can synthesize directly through an OpenAI-compatible API target.";
			const stream = [
				`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`,
				`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
				"data: [DONE]\n\n",
			].join("");
			return Promise.resolve(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
		}) as unknown as typeof fetch;

		const directRouter = getOrCreateInferenceRouter(dir);
		const result = await aggregateRecall(
			{
				query: "can aggregate recall use direct API models",
				aggregate: true,
				aggregateBudget: "small",
				saveAggregate: false,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: directRouter,
				embedFn: async () => null,
				logger: quietLogger(),
				hybridRecall: async (params: RecallParams) =>
					response(params.query, [row("mem-api-1", "Aggregate recall should use the unified LLM provider.")]),
			},
		);

		expect(result.aggregate?.stoppedReason).toBe("complete");
		expect(result.results[0]?.content).toBe(
			"Aggregate recall can synthesize directly through an OpenAI-compatible API target.",
		);
		expect(chatCalls).toBe(2);
		expect(
			seen
				.filter((entry) => entry.url.endsWith("/chat/completions"))
				.every((entry) => entry.authorization === "Bearer test-openai-compatible-key"),
		).toBe(true);
		expect(seen.map((entry) => entry.url).filter((url) => url.startsWith("https://gateway.example.test/"))).toEqual([
			"https://gateway.example.test/v1/models",
			"https://gateway.example.test/v1/chat/completions",
			"https://gateway.example.test/v1/chat/completions",
		]);
	});

	it("returns evidence with partial aggregate metadata when the router is unavailable", async () => {
		const result = await aggregateRecall(
			{
				query: "what evidence exists",
				aggregate: true,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				embedFn: async () => null,
				logger: quietLogger(),
				hybridRecall: async (params: RecallParams) =>
					response(params.query, [row("mem-1", "First evidence"), row("mem-2", "Second evidence")]),
			},
		);

		expect(result.results.map((entry) => entry.id)).toEqual(["mem-1", "mem-2"]);
		expect(result.meta.noHits).toBe(false);
		expect(result.meta.totalReturned).toBe(2);
		expect(result.aggregate).toMatchObject({
			savedMemoryId: null,
			saved: false,
			deduped: false,
			sourceMemoryIds: ["mem-1", "mem-2"],
			stoppedReason: "router_unavailable",
			partial: true,
		});
		expect(result.aggregate?.message).toContain("router");
	});

	it("propagates partial FTS metadata through every aggregate response builder", async () => {
		const partialEvidence = (params: RecallParams, withEvidence = true): RecallResponse =>
			response(params.query, withEvidence ? [row("partial-memory", "Partial evidence")] : [], true);

		const routerUnavailable = await aggregateRecall(
			{ query: "router unavailable", aggregate: true, saveAggregate: false },
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: null,
				embedFn: async () => null,
				logger: quietLogger(),
				hybridRecall: async (params) => partialEvidence(params),
			},
		);
		expect(routerUnavailable.meta.partial).toBe(true);

		const complete = await aggregateRecall(
			{ query: "complete aggregate", aggregate: true, saveAggregate: false },
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new StaticRouter(),
				embedFn: async () => null,
				logger: quietLogger(),
				hybridRecall: async (params) => partialEvidence(params),
			},
		);
		expect(complete.meta.partial).toBe(true);

		const noEvidence = await aggregateRecall(
			{ query: "no evidence", aggregate: true, saveAggregate: false },
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new StaticRouter(),
				embedFn: async () => null,
				logger: quietLogger(),
				hybridRecall: async (params) => partialEvidence(params, false),
			},
		);
		expect(noEvidence.meta.partial).toBe(true);

		const synthesisFailed = await aggregateRecall(
			{ query: "synthesis failed", aggregate: true, saveAggregate: false },
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new SynthesisFailingRouter(),
				embedFn: async () => null,
				logger: quietLogger(),
				hybridRecall: async (params) => partialEvidence(params),
			},
		);
		expect(synthesisFailed.meta.partial).toBe(true);
	});

	it("returns evidence with partial aggregate metadata when synthesis fails", async () => {
		const result = await aggregateRecall(
			{
				query: "what evidence exists",
				aggregate: true,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new SynthesisFailingRouter(),
				embedFn: async () => null,
				logger: quietLogger(),
				hybridRecall: async (params: RecallParams) =>
					response(params.query, [row("mem-1", "First evidence"), row("mem-2", "Second evidence")]),
			},
		);

		expect(result.results.map((entry) => entry.id)).toEqual(["mem-1", "mem-2"]);
		expect(result.meta.noHits).toBe(false);
		expect(result.meta.totalReturned).toBe(2);
		expect(result.aggregate).toMatchObject({
			savedMemoryId: null,
			saved: false,
			deduped: false,
			sourceMemoryIds: ["mem-1", "mem-2"],
			stoppedReason: "synthesis_failed",
			partial: true,
		});
		expect(result.aggregate?.message).toContain("synthesis");
	});

	it("A14 aggregate writes ignore hidden key and hash matches in another compartment", async () => {
		getDbAccessor().withWriteTx((db) =>
			db.exec(
				"INSERT INTO users(id,username,display_name,role) VALUES('aggregate-user','aggregate-user','Aggregate User','member');INSERT INTO classifications(id,name) VALUES('cls_aggregate_hidden','Hidden aggregate')",
			),
		);
		for (const sameCompartment of [false]) {
			const key = sameCompartment ? "same" : "different";
			const params: RecallParams = {
				query: `aggregate hidden ${key}`,
				aggregate: true,
				agentId: "agent-a",
				readPolicy: "isolated",
				sessionKey: `aggregate-${key}`,
			};
			const deps = {
				author: { userId: "aggregate-user", credential: "session:aggregate-user" },
				router: new StaticRouter(`Durable aggregate evidence for ${key} compartment.`),
				embedFn: async () => null,
				logger: quietLogger(),
				idFactory: () => `hidden-aggregate-${key}`,
				hybridRecall: async (input: RecallParams) => response(input.query, [row("mem-1", "First evidence")]),
			};
			await aggregateRecall(params, loadMemoryConfig(dir), deps);
			getDbAccessor().withWriteTx((db) => {
				db.prepare("INSERT OR IGNORE INTO compartments(key) VALUES('cls_aggregate_hidden')").run();
				db.prepare(
					"INSERT OR IGNORE INTO compartment_members SELECT id,'cls_aggregate_hidden' FROM compartments WHERE key='cls_aggregate_hidden'",
				).run();
				db.prepare(
					"UPDATE memories SET compartment_id=(SELECT id FROM compartments WHERE key='cls_aggregate_hidden') WHERE id=?",
				).run(`hidden-aggregate-${key}`);
				if (sameCompartment)
					db.prepare(
						"INSERT INTO classification_assignments VALUES('session',?,'agent-a','cls_aggregate_hidden','aggregate-user','now')",
					).run(params.sessionKey);
			});
			const fresh = await aggregateRecall(params, loadMemoryConfig(dir), {
				...deps,
				router: new StaticRouter(`Durable aggregate evidence for ${key} compartment.`),
				idFactory: () => `fresh-aggregate-${key}`,
			});
			expect(fresh.aggregate).toMatchObject({ saved: true, deduped: false, savedMemoryId: `fresh-aggregate-${key}` });
			expect(fresh.results[0]?.id).toBe(`fresh-aggregate-${key}`);
		}
	});

	it("dedupes repeated aggregate runs for the same evidence set", async () => {
		const params: RecallParams = {
			query: "what happened",
			aggregate: true,
			agentId: "agent-a",
			readPolicy: "isolated",
		};
		const deps = {
			author: { userId: null, credential: "system" },
			router: new StaticRouter(),
			embedFn: async () => null,
			logger: quietLogger(),
			now: () => new Date("2026-05-20T12:00:00.000Z"),
			idFactory: () => "aggregate-1",
			hybridRecall: async (input: RecallParams) => response(input.query, [row("mem-1", "First evidence")]),
		};

		const first = await aggregateRecall(params, loadMemoryConfig(dir), deps);
		const second = await aggregateRecall(params, loadMemoryConfig(dir), {
			...deps,
			router: new StaticRouter(),
			idFactory: () => "aggregate-2",
		});

		expect(first.results[0].id).toBe("aggregate-1");
		expect(second.results[0].id).toBe("aggregate-1");
		expect(second.aggregate?.deduped).toBe(true);
		const hints = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT hint FROM memory_hints WHERE memory_id = ?").all("aggregate-1") as Array<{ hint: string }>,
		);
		expect(hints.map((hint) => hint.hint)).toEqual(["what happened"]);
	});

	it("rederives a stale aggregate instead of returning its superseded snapshot", async () => {
		const params: RecallParams = {
			query: "what happened",
			aggregate: true,
			agentId: "agent-a",
			readPolicy: "isolated",
		};
		const deps = {
			author: { userId: null, credential: "system" },
			embedFn: async () => null,
			logger: quietLogger(),
			now: () => new Date("2026-05-20T12:00:00.000Z"),
			idFactory: () => "aggregate-stale",
			hybridRecall: async (input: RecallParams) => response(input.query, [row("mem-1", "Corrected evidence")]),
		};

		await aggregateRecall(params, loadMemoryConfig(dir), {
			...deps,
			router: new StaticRouter("Old aggregate snapshot."),
		});
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE memories SET stale_at = ? WHERE id = ?").run("2026-05-21T00:00:00.000Z", "aggregate-stale");
		});

		const refreshed = await aggregateRecall(params, loadMemoryConfig(dir), {
			...deps,
			router: new StaticRouter("Current aggregate answer."),
		});

		expect(refreshed.results[0]).toMatchObject({ id: "aggregate-stale", content: "Current aggregate answer." });
		expect(refreshed.aggregate?.deduped).toBe(false);
		const memoryRow = getDbAccessor().withReadDb((db) =>
			db.prepare("SELECT content, stale_at FROM memories WHERE id = ?").get("aggregate-stale"),
		) as { content: string; stale_at: string | null };
		expect(memoryRow).toEqual({ content: "Current aggregate answer.", stale_at: null });
		const history = getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					"SELECT event, old_content, new_content FROM memory_history WHERE memory_id = ? ORDER BY created_at DESC",
				)
				.get("aggregate-stale"),
		) as { event: string; old_content: string; new_content: string };
		expect(history).toEqual({
			event: "rederived",
			old_content: "Old aggregate snapshot.",
			new_content: "Current aggregate answer.",
		});
	});

	it("runs planned follow-up recalls concurrently", async () => {
		let activeFollowups = 0;
		let maxActiveFollowups = 0;
		const result = await aggregateRecall(
			{
				query: "what happened",
				aggregate: true,
				saveAggregate: false,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new StaticRouter(),
				embedFn: async () => null,
				hybridRecall: async (input: RecallParams) => {
					if (input.query.startsWith("follow up")) {
						activeFollowups += 1;
						maxActiveFollowups = Math.max(maxActiveFollowups, activeFollowups);
						await new Promise((resolve) => setTimeout(resolve, 20));
						activeFollowups -= 1;
					}
					return response(input.query, [row(input.query, `${input.query} evidence`)]);
				},
			},
		);

		expect(result.results).toHaveLength(1);
		expect(maxActiveFollowups).toBe(2);
	});

	it("logs when a saved aggregate memory cannot be embedded", async () => {
		const log = quietLogger();
		const result = await aggregateRecall(
			{
				query: "what happened",
				aggregate: true,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new StaticRouter(),
				logger: log,
				embedFn: async () => {
					throw new Error("embedding provider unavailable");
				},
				now: () => new Date("2026-05-20T12:00:00.000Z"),
				idFactory: () => "aggregate-embed-fail",
				hybridRecall: async (input: RecallParams) => response(input.query, [row("mem-1", "First evidence")]),
			},
		);

		expect(result.aggregate).toMatchObject({
			savedMemoryId: "aggregate-embed-fail",
			saved: true,
			stoppedReason: "complete",
		});
		expect(log.warn).toHaveBeenCalledTimes(1);
		expect(log.warn).toHaveBeenCalledWith(
			"memory",
			"Aggregate recall memory saved without embedding",
			expect.objectContaining({
				memoryId: "aggregate-embed-fail",
				agentId: "agent-a",
				reason: "embedding_exception",
				errorMessage: "embedding provider unavailable",
			}),
		);
	});

	it("returns an unsaved aggregate answer when saving is disabled", async () => {
		const result = await aggregateRecall(
			{
				query: "what happened",
				aggregate: true,
				saveAggregate: false,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new StaticRouter(),
				embedFn: async () => null,
				hybridRecall: async (input: RecallParams) => response(input.query, [row("mem-1", "First evidence")]),
			},
		);

		expect(result.results).toHaveLength(1);
		expect(result.results[0].content).toBe("Aggregate answer from memory evidence.");
		expect(result.aggregate?.saved).toBe(false);
		expect(result.aggregate?.savedMemoryId).toBeNull();
		const count = getDbAccessor().withReadDb((db) =>
			db.prepare("SELECT COUNT(*) AS n FROM memories WHERE source_type='aggregate-recall'").get(),
		) as {
			n: number;
		};
		expect(count.n).toBe(0);
	});

	it("saves only into the resolved write project and never beyond the evidence projects", async () => {
		getDbAccessor().withWriteTx((db) => db.prepare("UPDATE memories SET project='allowed' WHERE id='mem-1'").run());
		const run = (query: string, writeProject: WriteProject | null, evidence: readonly RecallResult[]) =>
			aggregateRecall({ query, aggregate: true, agentId: "agent-a", readPolicy: "isolated" }, loadMemoryConfig(dir), {
				author: { userId: "alice", credential: "key:test" },
				writeProject,
				router: new StaticRouter("Aggregate answer about the allowed project evidence."),
				embedFn: async () => null,
				hybridRecall: async (input: RecallParams) => response(input.query, evidence),
			});
		const allowed = row("mem-1", "Allowed project evidence", { project: "allowed" });
		const unscoped = row("mem-2", "Unscoped evidence");
		const bound = await run("bound write", WriteProject.fromPrincipal("allowed"), [allowed]);
		expect(bound.aggregate?.saved).toBe(true);
		const saved = getDbAccessor().withReadDb((db) =>
			db.prepare("SELECT project, visibility FROM memories WHERE id=?").get(bound.aggregate?.savedMemoryId ?? ""),
		);
		expect(saved).toEqual({ project: "allowed", visibility: "global" });
		const mixed = await run("mixed write", WriteProject.fromPrincipal("allowed"), [allowed, unscoped]);
		expect(mixed.aggregate).toMatchObject({ saved: false, savedMemoryId: null });
		expect(mixed.results[0]?.content).toBe("Aggregate answer about the allowed project evidence.");
		const unresolved = await run("unresolved write", null, [allowed]);
		expect(unresolved.aggregate).toMatchObject({ saved: false, savedMemoryId: null });
		const unrestricted = await run("unrestricted write", WriteProject.fromPrincipal(undefined), [allowed, unscoped]);
		expect(unrestricted.aggregate?.saved).toBe(true);
		const rows = getDbAccessor().withReadDb((db) =>
			db.prepare("SELECT project FROM memories WHERE source_type='aggregate-recall' ORDER BY project").all(),
		);
		expect(rows).toEqual([{ project: null }, { project: "allowed" }]);
	});

	it("saves ontology claim evidence links without memory-only provenance links", async () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
				 VALUES ('aggregate-entity', 'ARTBAT', 'artbat', 'project', 'agent-a', 1, ?, ?)`,
			).run("2026-05-20T12:00:00.000Z", "2026-05-20T12:00:00.000Z");
			db.prepare(
				`INSERT INTO entity_aspects
				 (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
				 VALUES ('aggregate-aspect', 'aggregate-entity', 'agent-a', 'billing_context', 'billing_context', 0.8, ?, ?)`,
			).run("2026-05-20T12:00:00.000Z", "2026-05-20T12:00:00.000Z");
			db.prepare(
				`INSERT INTO entity_attributes
				 (id, aspect_id, agent_id, kind, content, normalized_content, confidence, importance, status, created_at, updated_at)
				 VALUES ('attr-artbat-invoice', 'aggregate-aspect', 'agent-a', 'attribute', ?, ?, 0.9, 0.8, 'active', ?, ?)`,
			).run(
				"Current ARTBAT invoice is €1,000 and the outstanding 2025 balance is €2,000.",
				"current artbat invoice is €1,000 and the outstanding 2025 balance is €2,000.",
				"2026-05-20T12:00:00.000Z",
				"2026-05-20T12:00:00.000Z",
			);
		});
		const ontologyRow: RecallResult = {
			id: "ontology-claim:attr-artbat-invoice",
			content:
				"[Ontology claim: ARTBAT / Arbat ForComp › billing_context]\nCurrent ARTBAT invoice is €1,000 and the outstanding 2025 balance is €2,000.",
			content_length: 134,
			truncated: false,
			score: 1,
			source: "ontology_claim",
			source_id: "attr-artbat-invoice",
			source_path: "/home/nicholai/.agents/dreaming/2026-06-29-cron-2230/dreaming-log.md:32",
			type: "ontology_claim",
			tags: "ontology,claim,source-backed",
			pinned: false,
			importance: 0.82,
			who: "signet",
			project: null,
			created_at: "2026-06-29T22:30:00.000Z",
		};
		const router = new StaticRouter(
			"ARTBAT / Arbat ForComp invoices for Maksym Getman are €1,000 current and €2,000 outstanding from 2025.",
		);
		const result = await aggregateRecall(
			{
				query: "how much were the Artbat invoices for Maksym Getman?",
				aggregate: true,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router,
				embedFn: async () => null,
				hybridRecall: async (input: RecallParams) => response(input.query, [ontologyRow]),
			},
		);

		expect(router.prompts.at(-1)).toContain("ontology-claim:attr-artbat-invoice");
		expect(router.prompts.at(-1)).toContain("€1,000");
		expect(result.results[0]?.content).toContain("€1,000");
		expect(result.aggregate).toMatchObject({
			saved: true,
			sourceMemoryIds: [],
			stoppedReason: "complete",
		});
		expect(result.aggregate?.savedMemoryId).toBeTruthy();
		const links = getDbAccessor().withReadDb((db) => {
			const saved = db.prepare("SELECT visibility FROM memories WHERE id = ?").get(result.aggregate?.savedMemoryId) as {
				visibility: string;
			};
			const evidence = db
				.prepare("SELECT source_kind, source_id, source_path FROM derived_memory_sources WHERE derived_memory_id = ?")
				.all(result.aggregate?.savedMemoryId) as Array<{
				source_kind: string;
				source_id: string;
				source_path: string | null;
			}>;
			const memory = db
				.prepare(
					"SELECT COUNT(*) AS n FROM derived_memory_sources WHERE derived_memory_id = ? AND source_kind = 'memory'",
				)
				.get(result.aggregate?.savedMemoryId) as { n: number };
			return { evidence, memory, saved };
		});
		expect(links.saved.visibility).toBe("private");
		expect(links.evidence).toEqual([
			{
				source_kind: "ontology_claim",
				source_id: "attr-artbat-invoice",
				source_path: "/home/nicholai/.agents/dreaming/2026-06-29-cron-2230/dreaming-log.md:32",
			},
		]);
		expect(links.memory.n).toBe(0);
	});

	it("returns but does not save insufficient-evidence aggregate answers", async () => {
		const result = await aggregateRecall(
			{
				query: "what is Nicholai's favorite food?",
				aggregate: true,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new StaticRouter(
					"There isn't enough evidence here to determine Nicholai's favorite food. The only explicit preference shown is earl grey tea.",
				),
				embedFn: async () => null,
				logger: quietLogger(),
				idFactory: () => "aggregate-insufficient",
				hybridRecall: async (input: RecallParams) =>
					response(input.query, [row("mem-1", "Nicholai likes earl grey tea.")]),
			},
		);

		expect(result.results).toHaveLength(1);
		expect(result.aggregate).toMatchObject({
			savedMemoryId: null,
			saved: false,
			deduped: false,
			stoppedReason: "complete",
		});
		const count = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT COUNT(*) AS n FROM memories WHERE id = ?").get("aggregate-insufficient") as { n: number },
		);
		expect(count.n).toBe(0);
		const hints = getDbAccessor().withReadDb(
			(db) => db.prepare("SELECT COUNT(*) AS n FROM memory_hints").get() as { n: number },
		);
		expect(hints.n).toBe(0);
	});

	it("returns but does not save conversational aggregate answers", async () => {
		const result = await aggregateRecall(
			{
				query: "does Nicholai like danishes?",
				aggregate: true,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new StaticRouter(
					'Yes. The evidence says Nicholai ate two gas station danishes and called them "amazing".',
				),
				embedFn: async () => null,
				logger: quietLogger(),
				idFactory: () => "aggregate-conversational",
				hybridRecall: async (input: RecallParams) =>
					response(input.query, [row("mem-1", 'Nicholai ate two gas station danishes and called them "amazing".')]),
			},
		);

		expect(result.results).toHaveLength(1);
		expect(result.aggregate).toMatchObject({
			savedMemoryId: null,
			saved: false,
			deduped: false,
			stoppedReason: "complete",
		});
		const count = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT COUNT(*) AS n FROM memories WHERE id = ?").get("aggregate-conversational") as {
					n: number;
				},
		);
		expect(count.n).toBe(0);
	});

	it("saves atomic partial answers when they restate the queried relationship", async () => {
		const result = await aggregateRecall(
			{
				query: "what are the problems going on between Amari and Nicholai?",
				aggregate: true,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new StaticRouter(
					"Nicholai and Amari broke up on March 14, 2026, were still figuring things out on May 12, and by May 20 Nicholai felt ready to move on.",
				),
				embedFn: async () => null,
				logger: quietLogger(),
				now: () => new Date("2026-05-20T12:00:00.000Z"),
				idFactory: () => "aggregate-atomic-partial",
				hybridRecall: async (input: RecallParams) =>
					response(input.query, [
						row("mem-1", "Nicholai and Amari broke up on March 14, 2026; by May 20 Nicholai felt ready to move on."),
					]),
			},
		);

		expect(result.results[0].content).toContain("Nicholai and Amari");
		expect(result.aggregate).toMatchObject({
			savedMemoryId: "aggregate-atomic-partial",
			saved: true,
			stoppedReason: "complete",
		});
	});

	it("does not save global aggregate memories from private evidence", async () => {
		const result = await aggregateRecall(
			{
				query: "private history",
				aggregate: true,
				agentId: "agent-private",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new StaticRouter(),
				embedFn: async () => null,
				logger: quietLogger(),
				idFactory: () => "aggregate-private",
				hybridRecall: async (params: RecallParams) =>
					response(params.query, [row("mem-private", "Private evidence", { visibility: "private" })]),
			},
		);

		expect(result.results[0].id).toStartWith("aggregate-recall:");
		expect(result.aggregate).toMatchObject({
			savedMemoryId: null,
			saved: false,
			deduped: false,
			stoppedReason: "complete",
		});
		const count = getDbAccessor().withReadDb(
			(db) => db.prepare("SELECT COUNT(*) AS n FROM memories WHERE id = ?").get("aggregate-private") as { n: number },
		);
		expect(count.n).toBe(0);
	});

	it("does not save aggregate memories when evidence lacks explicit global scope metadata", async () => {
		const result = await aggregateRecall(
			{
				query: "legacy history",
				aggregate: true,
				agentId: "agent-legacy",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new StaticRouter(),
				embedFn: async () => null,
				logger: quietLogger(),
				idFactory: () => "aggregate-legacy",
				hybridRecall: async (params: RecallParams) =>
					response(params.query, [
						row("mem-legacy", "Legacy evidence without scope metadata", {
							visibility: undefined,
							scope: undefined,
						}),
					]),
			},
		);

		expect(result.results[0].id).toStartWith("aggregate-recall:");
		expect(result.aggregate).toMatchObject({
			savedMemoryId: null,
			saved: false,
			deduped: false,
			stoppedReason: "complete",
		});
		const count = getDbAccessor().withReadDb(
			(db) => db.prepare("SELECT COUNT(*) AS n FROM memories WHERE id = ?").get("aggregate-legacy") as { n: number },
		);
		expect(count.n).toBe(0);
	});

	it("does not link synthesized recall rows as aggregate memory sources", async () => {
		const result = await aggregateRecall(
			{
				query: "what happened",
				aggregate: true,
				agentId: "agent-a",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new StaticRouter(),
				embedFn: async () => null,
				logger: quietLogger(),
				now: () => new Date("2026-05-20T12:00:00.000Z"),
				idFactory: () => "aggregate-sources",
				hybridRecall: async (params: RecallParams) =>
					response(params.query, [
						{
							...row("summary:abc", "Synthetic summary should not be provenance"),
							source: "llm_summary",
							supplementary: true,
						},
						row("mem-1", "Real evidence"),
					]),
			},
		);

		expect(result.aggregate?.sourceMemoryIds).toEqual(["mem-1"]);
		const links = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						"SELECT source_id FROM derived_memory_sources WHERE derived_memory_id = ? AND source_kind = 'memory' ORDER BY source_id",
					)
					.all("aggregate-sources") as Array<{ source_id: string }>,
		);
		expect(links.map((link) => link.source_id)).toEqual(["mem-1"]);
	});

	it("marks every recall during aggregate synthesis to exclude aggregate-created memories", async () => {
		const seen: Array<boolean | undefined> = [];
		await aggregateRecall(
			{
				query: "what happened",
				aggregate: true,
				agentId: "agent-a",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new StaticRouter(),
				embedFn: async () => null,
				logger: quietLogger(),
				hybridRecall: async (params: RecallParams) => {
					seen.push(params.excludeAggregateRecallMemories);
					return response(params.query, [row(`mem-${seen.length}`, "Real evidence")]);
				},
			},
		);

		expect(seen.length).toBeGreaterThan(0);
		expect(seen.every((value) => value === true)).toBe(true);
	});

	it("does not use saved aggregate recall rows as aggregate evidence", async () => {
		const router = new StaticRouter();
		const result = await aggregateRecall(
			{
				query: "what happened",
				aggregate: true,
				agentId: "agent-a",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router,
				embedFn: async () => null,
				logger: quietLogger(),
				now: () => new Date("2026-05-20T12:00:00.000Z"),
				idFactory: () => "aggregate-source-filter",
				hybridRecall: async (params: RecallParams) =>
					response(params.query, [
						{
							...row("aggregate-memory", "Stale synthesized aggregate should not be recursive evidence"),
							source_id: "aggregate-recall:old-key",
							tags: "aggregate,recall",
						},
						row("mem-1", "Real evidence"),
					]),
			},
		);

		expect(result.aggregate?.sourceMemoryIds).toEqual(["mem-1"]);
		expect(router.prompts[0]).toContain("Real evidence");
		expect(router.prompts[0]).not.toContain("Stale synthesized aggregate");
		expect(router.prompts[1]).toContain("Real evidence");
		expect(router.prompts[1]).not.toContain("Stale synthesized aggregate");
	});

	it("A18 ignores aggregate hash matches outside the destination project and visibility", async () => {
		getDbAccessor().withWriteTx((db) =>
			db.prepare("UPDATE memories SET project='current-project' WHERE id='mem-1'").run(),
		);
		const answer = "Aggregate answer from memory evidence.";
		const normalized = normalizeAndHashContent(answer);
		const now = "2026-05-20T12:00:00.000Z";
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, normalized_content, content_hash, who, project, type,
					agent_id, visibility, created_at, updated_at, updated_by
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				"private-duplicate",
				answer,
				normalized.normalizedContent || normalized.hashBasis,
				normalized.contentHash,
				"test",
				"other-project",
				"semantic",
				"agent-a",
				"private",
				now,
				now,
				"test",
			);
		});

		const result = await aggregateRecall(
			{
				query: "what happened",
				aggregate: true,
				agentId: "agent-a",
				readPolicy: "isolated",
				project: "current-project",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new StaticRouter(),
				embedFn: async () => null,
				idFactory: () => "aggregate-conflict",
				hybridRecall: async (input: RecallParams) =>
					response(input.query, [row("mem-1", "First evidence", { project: "current-project" })]),
			},
		);

		expect(result.results).toHaveLength(1);
		expect(result.results[0].id).toBe("aggregate-conflict");
		expect(result.aggregate).toMatchObject({
			savedMemoryId: "aggregate-conflict",
			saved: true,
			deduped: false,
			stoppedReason: "complete",
		});
		const aggregateRows = getDbAccessor().withReadDb((db) =>
			db.prepare("SELECT COUNT(*) AS n FROM memories WHERE id = ?").get("aggregate-conflict"),
		) as { n: number };
		expect(aggregateRows.n).toBe(1);
	});

	it("does not reuse visible ordinary memories as saved aggregate dedupes", async () => {
		getDbAccessor().withWriteTx((db) =>
			db.prepare("UPDATE memories SET project='current-project' WHERE id='mem-1'").run(),
		);
		const answer = "Aggregate answer from memory evidence.";
		const normalized = normalizeAndHashContent(answer);
		const now = "2026-05-20T12:00:00.000Z";
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, normalized_content, content_hash, who, project, type,
					agent_id, visibility, source_type, created_at, updated_at, updated_by
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				"ordinary-duplicate",
				answer,
				normalized.normalizedContent || normalized.hashBasis,
				normalized.contentHash,
				"test",
				"current-project",
				"semantic",
				"agent-a",
				"global",
				"manual",
				now,
				now,
				"test",
			);
		});

		const result = await aggregateRecall(
			{
				query: "what happened",
				aggregate: true,
				agentId: "agent-a",
				readPolicy: "isolated",
				project: "current-project",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new StaticRouter(),
				embedFn: async () => null,
				idFactory: () => "aggregate-visible-conflict",
				hybridRecall: async (input: RecallParams) =>
					response(input.query, [row("mem-1", "First evidence", { project: "current-project" })]),
			},
		);

		expect(result.results).toHaveLength(1);
		expect(result.results[0].id).toStartWith("aggregate-recall:");
		expect(result.results[0].id).not.toBe("ordinary-duplicate");
		expect(result.aggregate).toMatchObject({
			savedMemoryId: null,
			saved: false,
			deduped: true,
			stoppedReason: "complete",
		});
		const rows = getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					`SELECT
						(SELECT COUNT(*) FROM memories WHERE id = 'aggregate-visible-conflict') AS aggregate_count,
						(SELECT COUNT(*) FROM aggregate_memory_sources WHERE aggregate_memory_id = 'ordinary-duplicate') AS link_count`,
				)
				.get(),
		) as { aggregate_count: number; link_count: number };
		expect(rows.aggregate_count).toBe(0);
		expect(rows.link_count).toBe(0);
	});

	it("does not reuse ordinary memories with matching aggregate idempotency keys", async () => {
		getDbAccessor().withWriteTx((db) =>
			db.prepare("UPDATE memories SET project='current-project' WHERE id='mem-1'").run(),
		);
		const content = "Ordinary memory with caller-provided idempotency.";
		const normalized = normalizeAndHashContent(content);
		const now = "2026-05-20T12:00:00.000Z";
		const key = aggregateKeyForTest({
			agentId: "agent-a",
			project: "current-project",
			query: "what happened",
			budget: "small",
			sourceMemoryIds: ["mem-1"],
		});
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, normalized_content, content_hash, idempotency_key,
					who, project, type, agent_id, visibility, source_type,
					created_at, updated_at, updated_by
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				"ordinary-idempotency-match",
				content,
				normalized.normalizedContent || normalized.hashBasis,
				normalized.contentHash,
				key,
				"test",
				"current-project",
				"semantic",
				"agent-a",
				"global",
				"manual",
				now,
				now,
				"test",
			);
		});

		const result = await aggregateRecall(
			{
				query: "what happened",
				aggregate: true,
				agentId: "agent-a",
				readPolicy: "isolated",
				project: "current-project",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: new StaticRouter(),
				embedFn: async () => null,
				idFactory: () => "aggregate-idempotency-safe",
				hybridRecall: async (input: RecallParams) =>
					response(input.query, [row("mem-1", "First evidence", { project: "current-project" })]),
			},
		);

		expect(result.results).toHaveLength(1);
		expect(result.results[0].id).toStartWith("aggregate-recall:");
		expect(result.results[0].id).not.toBe("ordinary-idempotency-match");
		expect(result.aggregate).toMatchObject({
			savedMemoryId: null,
			saved: false,
			deduped: true,
			stoppedReason: "complete",
		});
		const rows = getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					`SELECT
						(SELECT COUNT(*) FROM aggregate_memory_sources WHERE aggregate_memory_id = 'ordinary-idempotency-match') AS ordinary_link_count,
						(SELECT COUNT(*) FROM memories WHERE id = 'aggregate-idempotency-safe') AS aggregate_count,
						(SELECT COUNT(*) FROM aggregate_memory_sources WHERE aggregate_memory_id = 'aggregate-idempotency-safe') AS aggregate_link_count`,
				)
				.get(),
		) as { ordinary_link_count: number; aggregate_count: number; aggregate_link_count: number };
		expect(rows.ordinary_link_count).toBe(0);
		expect(rows.aggregate_count).toBe(0);
		expect(rows.aggregate_link_count).toBe(0);
	});

	it("serializes concurrent aggregate retries without unique evidence keys", async () => {
		getDbAccessor().withWriteTx((db) =>
			db.prepare("UPDATE memories SET project='current-project' WHERE id='mem-1'").run(),
		);
		let nextId = 0;
		const recall = () =>
			aggregateRecall(
				{
					query: "what happened",
					aggregate: true,
					agentId: "agent-a",
					readPolicy: "isolated",
					project: "current-project",
				},
				loadMemoryConfig(dir),
				{
					author: { userId: null, credential: "system" },
					router: new StaticRouter(),
					embedFn: async () => null,
					idFactory: () => `aggregate-race-${++nextId}`,
					hybridRecall: async (input: RecallParams) =>
						response(input.query, [row("mem-1", "First evidence", { project: "current-project" })]),
				},
			);
		const results = await Promise.all([recall(), recall()]);
		const winner = results[0].results[0]?.id;
		expect(winner).toBeDefined();
		expect(results[1].results[0]?.id).toBe(winner);
		expect(results.filter((result) => result.aggregate?.deduped)).toHaveLength(1);
		expect(results.every((result) => result.aggregate?.saved)).toBe(true);
		const counts = await getDbAccessor().withReadDbAsync((db) => ({
			memories: db.prepare("SELECT count(*) n FROM memories WHERE source_type='aggregate-recall'").get()?.n,
			links: db.prepare("SELECT count(*) n FROM derived_memory_sources WHERE derived_memory_id=?").get(winner)?.n,
		}));
		expect(counts).toEqual({ memories: 1, links: 1 });
	});

	describe("read scope", () => {
		const readScope = localAllReadScope({ kind: "own", agentId: "agent-a" });
		const params: RecallParams = { query: "what happened", aggregate: true, agentId: "agent-a", readScope };
		const key = aggregateKeyForTest({
			agentId: "agent-a",
			project: null,
			query: "what happened",
			budget: "small",
			sourceMemoryIds: ["mem-1"],
		});
		function seedHiddenAggregate(content: string, staleAt: string | null): void {
			const normalized = normalizeAndHashContent(content);
			getDbAccessor().withWriteTx((db) => {
				db.prepare(
					`INSERT INTO memories (
						id, content, normalized_content, content_hash, who, type, source_type, source_id,
						idempotency_key, agent_id, visibility, compartment_id, stale_at, created_at, updated_at, updated_by
					) VALUES ('hidden-aggregate', ?, ?, ?, 'signet', 'semantic', 'aggregate-recall', ?, ?, 'agent-a', 'global', 7, ?, ?, ?, 'test')`,
				).run(
					content,
					normalized.normalizedContent || normalized.hashBasis,
					normalized.contentHash,
					key,
					key,
					staleAt,
					"2026-05-20T12:00:00.000Z",
					"2026-05-20T12:00:00.000Z",
				);
			});
		}
		function deps(seen: RecallParams[] = []) {
			return {
				author: { userId: null, credential: "system" },
				router: new StaticRouter("Visible aggregate answer for the reader."),
				embedFn: async () => null,
				logger: quietLogger(),
				now: () => new Date("2026-05-20T12:00:00.000Z"),
				idFactory: () => "visible-aggregate",
				hybridRecall: async (input: RecallParams) => {
					seen.push(input);
					return response(input.query, [row("mem-1", "First evidence")]);
				},
			};
		}

		it("does not return a hidden aggregate that shares the reader's idempotency key", async () => {
			seedHiddenAggregate("Classified aggregate content.", null);
			const result = await aggregateRecall(params, loadMemoryConfig(dir), deps());
			expect(result.results.map((entry) => entry.content)).toEqual(["Visible aggregate answer for the reader."]);
			expect(result.results[0]?.id).not.toBe("hidden-aggregate");
			expect(result.aggregate?.savedMemoryId).not.toBe("hidden-aggregate");
		});

		it("does not rederive a hidden stale aggregate", async () => {
			seedHiddenAggregate("Classified stale aggregate.", "2026-05-21T00:00:00.000Z");
			const result = await aggregateRecall(params, loadMemoryConfig(dir), deps());
			expect(result.results[0]?.id).not.toBe("hidden-aggregate");
			const stored = getDbAccessor().withReadDb((db) =>
				db.prepare("SELECT content, stale_at FROM memories WHERE id = 'hidden-aggregate'").get(),
			);
			expect(stored).toEqual({ content: "Classified stale aggregate.", stale_at: "2026-05-21T00:00:00.000Z" });
		});

		it("carries the ReadScope into the initial and every follow-up recall", async () => {
			const seen: RecallParams[] = [];
			await aggregateRecall({ ...params, saveAggregate: false }, loadMemoryConfig(dir), deps(seen));
			expect(seen.map((input) => input.query)).toEqual(["what happened", "follow up one", "follow up two"]);
			for (const input of seen) expect(input.readScope).toEqual(readScope);
		});
	});

	it("returns structured no-hit metadata when aggregate recall has no evidence", async () => {
		const result = await aggregateRecall(
			{
				query: "what happened",
				aggregate: true,
				agentId: "agent-a",
				readPolicy: "isolated",
			},
			loadMemoryConfig(dir),
			{
				author: { userId: null, credential: "system" },
				router: null,
				embedFn: async () => null,
				hybridRecall: async (input: RecallParams) => response(input.query, []),
			},
		);

		expect(result.results).toEqual([]);
		expect(result.meta.noHits).toBe(true);
		expect(result.aggregate).toMatchObject({
			saved: false,
			savedMemoryId: null,
			stoppedReason: "no_evidence",
			sourceMemoryIds: [],
		});
		expect(result.meta.timings.stages.map((stage) => stage.name)).toEqual(["aggregate_initial_recall"]);
	});
});
