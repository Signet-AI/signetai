import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { createMcpServer } from "../mcp/tools";
import { createIdentityMiddleware } from "../../auth/identity-middleware";
import { parseAuthConfig } from "../../auth/config";
import type { MemoryRoutesDeps } from "./memory-routes";
import { loadMemoryConfig } from "../../config/memory-config";
import { embeddingProfileFingerprint } from "../../embeddings/index/profile";

const previousSignetPath = process.env.SIGNET_PATH;
const agentsDir = mkdtempSync(join(tmpdir(), "signet-memory-routes-"));
const dbPath = join(agentsDir, "memory", "memories.db");
let registerMemoryRoutes: ((app: Hono) => void) | undefined;

process.env.SIGNET_PATH = agentsDir;
mkdirSync(join(agentsDir, "memory"), { recursive: true });
mkdirSync(join(agentsDir, ".daemon"), { recursive: true });
writeFileSync(join(agentsDir, "agent.yaml"), "embedding:\n  provider: none\n");

beforeAll(async () => {
	registerMemoryRoutes = (await import("./memory-routes")).registerMemoryRoutes;
	const { reloadAuthState } = await import("./state");
	reloadAuthState(agentsDir);
});

function ensureMemorySupersessionColumns(): void {
	getDbAccessor().withWriteTx((db) => {
		const names = new Set(
			(db.prepare("PRAGMA table_info(memories)").all() as Array<{ name: unknown }>)
				.map((col) => col.name)
				.filter((name): name is string => typeof name === "string"),
		);
		if (!names.has("superseded_by")) db.exec("ALTER TABLE memories ADD COLUMN superseded_by TEXT");
		if (!names.has("superseded_at")) db.exec("ALTER TABLE memories ADD COLUMN superseded_at TEXT");
		if (!names.has("superseded_reason")) db.exec("ALTER TABLE memories ADD COLUMN superseded_reason TEXT");
	});
}

beforeEach(async () => {
	await closeDbAccessor();
	for (const file of readdirSync(join(agentsDir, "memory"))) {
		if (file.startsWith("memories.db")) rmSync(join(join(agentsDir, "memory"), file), { force: true });
	}
	await initTestDbAccessor(dbPath, { agentsDir });
	ensureMemorySupersessionColumns();
});

afterAll(async () => {
	await closeDbAccessor();
	if (previousSignetPath === undefined) {
		Reflect.deleteProperty(process.env, "SIGNET_PATH");
	} else {
		process.env.SIGNET_PATH = previousSignetPath;
	}
	rmSync(agentsDir, { recursive: true, force: true });
});

function makeApp(fetchEmbedding: MemoryRoutesDeps["fetchEmbedding"] = async () => null): Hono {
	if (!registerMemoryRoutes) throw new Error("memory routes were not loaded");
	const app = new Hono();
	app.use("*", createIdentityMiddleware(parseAuthConfig({ mode: "local" }, agentsDir), null));
	registerMemoryRoutes(app, { fetchEmbedding });
	return app;
}

function seedMemory(
	id: string,
	content: string,
	options: { readonly agentId?: string; readonly project?: string | null; readonly visibility?: string } = {},
): void {
	const now = "2026-07-06T00:00:00.000Z";
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			`INSERT INTO memories (id, type, content, confidence, importance, tags, created_at, updated_at, updated_by, agent_id, project, visibility)
			 VALUES (?, 'fact', ?, 1, 0.5, '[]', ?, ?, 'test', ?, ?, ?)`,
		).run(id, content, now, now, options.agentId ?? "default", options.project ?? null, options.visibility ?? "global");
	});
}

function seedSessionMemory(input: {
	readonly id: string;
	readonly sessionKey: string;
	readonly memoryId: string;
	readonly agentId?: string;
	readonly wasInjected?: number;
	readonly preference?: string | null;
	readonly relevanceScore?: number | null;
}): void {
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			`INSERT INTO session_memories (
				id, session_key, agent_id, memory_id, source, effective_score, final_score, rank,
				was_injected, fts_hit_count, agent_preference, agent_relevance_score, created_at
			) VALUES (?, ?, ?, ?, 'ka_traversal', 0.8, 0.8, 1, ?, 0, ?, ?, ?)`,
		).run(
			input.id,
			input.sessionKey,
			input.agentId ?? "curator",
			input.memoryId,
			input.wasInjected ?? 1,
			input.preference ?? null,
			input.relevanceScore ?? null,
			"2026-07-06T00:00:00.000Z",
		);
	});
}

describe("memory curator routes", () => {
	it("redacts a stored credential in the MCP projection without rewriting the memory row", async () => {
		const secret = "sk-proj-Abcdefghijklmnopqrstuvwxyz0123456789";
		const stored = `Deploy with ${secret} before noon.`;
		seedMemory("mem-credential", stored);
		const app = makeApp();
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : input.toString());
			return app.request(`${url.pathname}${url.search}`, init);
		}) as typeof fetch;
		try {
			const server = await createMcpServer({ daemonUrl: "http://localhost:3850" });
			const tools = (
				server as unknown as {
					readonly _registeredTools: Record<string, { handler: (args: Record<string, unknown>) => Promise<unknown> }>;
				}
			)._registeredTools;
			const result = (await tools.memory_get?.handler({ id: "mem-credential" })) as {
				content: Array<{ text: string }>;
			};
			const text = result.content[0]?.text ?? "";
			expect(text).toContain("Deploy with [redacted credential] before noon.");
			expect(text).not.toContain(secret);
		} finally {
			globalThis.fetch = originalFetch;
		}
		const row = getDbAccessor().withReadDb(
			(db) => db.prepare("SELECT content FROM memories WHERE id = ?").get("mem-credential") as { content: string },
		);
		expect(row.content).toBe(stored);
	});

	it("tombstones a memory once and reports repeat calls as idempotent", async () => {
		seedMemory("mem-delete", "delete this noisy memory");
		const app = makeApp();

		const first = await app.request("/api/memories/mem-delete/tombstone", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ reason: "noisy recall", changed_by: "curator" }),
		});
		expect(first.status).toBe(200);
		expect(await first.json()).toMatchObject({ id: "mem-delete", status: "tombstoned", idempotent: false });

		const second = await app.request("/api/memories/mem-delete/tombstone", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ reason: "noisy recall", changed_by: "curator" }),
		});
		expect(second.status).toBe(200);
		expect(await second.json()).toMatchObject({ id: "mem-delete", status: "tombstoned", idempotent: true });

		const row = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT is_deleted, version FROM memories WHERE id = ?").get("mem-delete") as {
					is_deleted: number;
					version: number;
				},
		);
		const history = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare("SELECT COUNT(*) AS count FROM memory_history WHERE memory_id = ? AND event = 'deleted'")
					.get("mem-delete") as { count: number },
		);
		expect(row).toEqual({ is_deleted: 1, version: 2 });
		expect(history.count).toBe(1);
	});

	it("supersedes a memory once and reports repeat calls as idempotent", async () => {
		seedMemory("mem-old", "old preference");
		seedMemory("mem-new", "new preference");
		const app = makeApp();

		const first = await app.request("/api/memories/mem-old/supersede", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ superseded_by: "mem-new", reason: "newer evidence", changed_by: "curator" }),
		});
		expect(first.status).toBe(200);
		expect(await first.json()).toMatchObject({
			id: "mem-old",
			status: "superseded",
			superseded_by: "mem-new",
			idempotent: false,
		});

		const second = await app.request("/api/memories/mem-old/supersede", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ superseded_by: "mem-new", reason: "newer evidence", changed_by: "curator" }),
		});
		expect(second.status).toBe(200);
		expect(await second.json()).toMatchObject({
			id: "mem-old",
			status: "superseded",
			superseded_by: "mem-new",
			idempotent: true,
		});

		const row = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT superseded_by, version FROM memories WHERE id = ?").get("mem-old") as {
					superseded_by: string | null;
					version: number;
				},
		);
		const history = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare("SELECT COUNT(*) AS count FROM memory_history WHERE memory_id = ? AND event = 'superseded'")
					.get("mem-old") as { count: number },
		);
		expect(row).toEqual({ superseded_by: "mem-new", version: 2 });
		expect(history.count).toBe(1);
	});

	it("rejects superseding across memory scopes", async () => {
		seedMemory("mem-old", "old preference", { agentId: "agent-a", project: "/repo/a" });
		seedMemory("mem-new", "new preference", { agentId: "agent-b", project: "/repo/b" });
		const app = makeApp();

		const res = await app.request("/api/memories/mem-old/supersede", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ superseded_by: "mem-new", reason: "newer evidence", changed_by: "curator" }),
		});
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ id: "mem-old", status: "scope_mismatch" });
	});

	it("returns curator slices from session feedback", async () => {
		seedMemory("mem-stale", "injected repeatedly but never used", { agentId: "curator" });
		seedMemory("mem-contradicted", "contradicted memory", { agentId: "curator" });
		seedMemory("mem-used", "useful memory", { agentId: "curator" });
		seedMemory("mem-other-agent", "another agent's private note", { agentId: "other", visibility: "private" });
		seedSessionMemory({ id: "sm-other", sessionKey: "session-e", memoryId: "mem-other-agent", preference: "USED" });
		seedSessionMemory({ id: "sm-stale-1", sessionKey: "session-a", memoryId: "mem-stale" });
		seedSessionMemory({ id: "sm-stale-2", sessionKey: "session-b", memoryId: "mem-stale", relevanceScore: 0.2 });
		seedSessionMemory({
			id: "sm-contradicted",
			sessionKey: "session-c",
			memoryId: "mem-contradicted",
			preference: "CONTRADICTED",
		});
		seedSessionMemory({ id: "sm-used", sessionKey: "session-d", memoryId: "mem-used", preference: "USED" });
		const app = makeApp();

		const res = await app.request("/api/memories/curator-slices?agentId=curator&minSessions=2&limit=5");
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			readonly agentId: string;
			readonly injectedNeverUsed: ReadonlyArray<{ readonly id: string; readonly sessions: number }>;
			readonly contradicted: ReadonlyArray<{ readonly id: string; readonly contradicted_count: number }>;
			readonly highUsed: ReadonlyArray<{ readonly id: string; readonly used_count: number }>;
		};

		expect(body.agentId).toBe("curator");
		expect(body.injectedNeverUsed).toEqual([
			{ id: "mem-stale", content: "injected repeatedly but never used", sessions: 2, authorUserId: null },
		]);
		expect(body.contradicted).toEqual([
			{ id: "mem-contradicted", content: "contradicted memory", contradicted_count: 1, authorUserId: null },
		]);
		expect(body.highUsed).toEqual([{ id: "mem-used", content: "useful memory", used_count: 1, authorUserId: null }]);
	});
	it("marks the supersedes target superseded atomically with the new memory", async () => {
		seedMemory("mem-v1", "original claim");
		const app = makeApp();

		const res = await app.request("/api/memory/remember", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				content: "replacement claim",
				supersedes: "mem-v1",
				reason: "newer evidence",
			}),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { id: string; superseded: string };
		expect(typeof body.id).toBe("string");
		expect(body.superseded).toBe("superseded");

		const oldRow = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT superseded_by, version FROM memories WHERE id = ?").get("mem-v1") as {
					superseded_by: string | null;
					version: number;
				},
		);
		expect(oldRow.superseded_by).toBe(body.id);
		expect(oldRow.version).toBe(2);
	});

	it("fails the whole remember when the supersedes target is missing", async () => {
		const app = makeApp();
		const res = await app.request("/api/memory/remember", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: "orphan claim", supersedes: "does-not-exist" }),
		});
		expect(res.status).toBe(400);
		expect((await res.json()) as { error: string }).toMatchObject({
			error: "supersedes target rejected: not_found",
		});
		const count = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT COUNT(*) AS count FROM memories WHERE content = 'orphan claim'").get() as { count: number },
		);
		expect(count.count).toBe(0);
	});

	it("rejects supersedes combined with oversized chunked content", async () => {
		seedMemory("mem-chunked", "to be superseded");
		const app = makeApp();
		const res = await app.request("/api/memory/remember", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				content: "x".repeat(2000),
				supersedes: "mem-chunked",
			}),
		});
		expect(res.status).toBe(400);
		expect((await res.json()) as { error: string }).toMatchObject({
			error: "supersedes cannot be combined with oversized content (auto-chunking)",
		});
		const chunkCount = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT COUNT(*) AS count FROM memories WHERE source_type = 'chunk'").get() as { count: number },
		);
		expect(chunkCount.count).toBe(0);
		expect(
			getDbAccessor().withReadDb(
				(db) =>
					db.prepare("SELECT superseded_by FROM memories WHERE id = ?").get("mem-chunked") as {
						superseded_by: string | null;
					},
			),
		).toEqual({ superseded_by: null });
	});

	it("walks superseded_by lineage from any row in the chain, oldest first", async () => {
		seedMemory("mem-gen1", "genesis claim");
		const app = makeApp();
		const v2 = await app.request("/api/memory/remember", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: "second claim", supersedes: "mem-gen1" }),
		});
		const v2Body = (await v2.json()) as { id: string };
		const v3 = await app.request("/api/memory/remember", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: "third claim", supersedes: v2Body.id }),
		});
		const v3Body = (await v3.json()) as { id: string };
		for (const start of ["mem-gen1", v2Body.id, v3Body.id]) {
			const res = await app.request(`/api/memory/${start}/lineage`);
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				count: number;
				lineage: Array<{ id: string; supersededBy: string | null }>;
			};
			expect(body.count).toBe(3);
			expect(body.lineage.map((row) => row.id)).toEqual(["mem-gen1", v2Body.id, v3Body.id]);
			expect(body.lineage[0]?.supersededBy).toBe(v2Body.id);
			expect(body.lineage[2]?.supersededBy).toBeNull();
		}
	});

	it("refuses to re-supersede a mid-chain memory with a different successor (no fork)", async () => {
		seedMemory("mem-a", "genesis");
		const app = makeApp();
		const r1 = await app.request("/api/memory/remember", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: "b", supersedes: "mem-a" }),
		});
		expect(r1.status).toBe(200);
		const v2Id = ((await r1.json()) as { id: string }).id;
		const r2 = await app.request("/api/memory/remember", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: "c", supersedes: "mem-a" }),
		});
		expect(r2.status).toBe(400);
		const aRow = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT superseded_by FROM memories WHERE id = ?").get("mem-a") as {
					superseded_by: string | null;
				},
		);
		expect(aRow.superseded_by).toBe(v2Id);
		const cCount = getDbAccessor().withReadDb(
			(db) => db.prepare("SELECT COUNT(*) AS c FROM memories WHERE content = 'c'").get() as { c: number },
		);
		expect(cCount.c).toBe(0);
		const v2Row = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT superseded_by FROM memories WHERE id = ?").get(v2Id) as {
					superseded_by: string | null;
				},
		);
		expect(v2Row.superseded_by).toBeNull();
	});
});

describe("legacy memory search", () => {
	it("finds saved content when the query has surrounding whitespace", async () => {
		seedMemory("mem-first", "I prefer short answers.");
		const res = await makeApp().request(`/memory/search?${new URLSearchParams({ q: "I prefer short answers. " })}`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { results: Array<{ id: string }> };
		expect(body.results.map((row) => row.id)).toEqual(["mem-first"]);
	});
});

describe("agents registered by memory writes", () => {
	async function remember(app: Hono, agentId: string, content: string): Promise<string> {
		const res = await app.request("/api/memory/remember", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content, agentId }),
		});
		expect(res.status).toBe(200);
		return ((await res.json()) as { id: string }).id;
	}

	async function recall(app: Hono, agentId: string): Promise<readonly string[]> {
		const res = await app.request("/api/memory/recall", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ query: "lighthouse", agentId, limit: 10 }),
		});
		expect(res.status).toBe(200);
		return ((await res.json()) as { results: Array<{ id: string }> }).results.map((row) => row.id);
	}

	it("keeps each agent's recall to its own memories", async () => {
		const app = makeApp();
		const fromA = await remember(app, "writer-a", "The lighthouse keeper is named Ada.");
		const fromB = await remember(app, "writer-b", "The lighthouse lamp switched to LED.");

		expect(await recall(app, "writer-b")).toEqual([fromB]);
		expect(await recall(app, "writer-a")).toEqual([fromA]);
		expect([...(await recall(app, "default"))].sort()).toEqual([fromA, fromB].sort());
	});
});

function postRemember(
	app: Hono,
	body: Record<string, unknown>,
	sessionKey?: string,
	path = "/api/memory/remember",
): Promise<Response> | Response {
	return app.request(path, {
		method: "POST",
		headers: { "content-type": "application/json", ...(sessionKey ? { "x-signet-session-key": sessionKey } : {}) },
		body: JSON.stringify(body),
	});
}

it.each([
	["hash", {}, {}, "/api/memory/remember", "session-a", "session-a"],
	[
		"source",
		{ sourceId: "evidence-1" },
		{ content: "Updated evidence" },
		"/api/memory/remember",
		"session-a",
		"session-b",
	],
	[
		"key",
		{ sourceId: "evidence-1", idempotencyKey: "once" },
		{ sourceId: "evidence-2" },
		"/api/memory/remember",
		"session-a",
		"session-b",
	],
	["save alias", {}, {}, "/api/memory/save", undefined, "session-b"],
] as const)("preserves Remember %s replay across session provenance", async (_, input, override, path, from, to) => {
	const app = makeApp();
	const body = { content: "A calibration checklist is kept by the door.", ...input };
	const first = await postRemember(app, body, from, path);
	expect(first.status).toBe(200);
	const saved = await first.json();
	const retry = await postRemember(app, { ...body, ...override }, to, path);
	expect(retry.status).toBe(200);
	expect(await retry.json()).toMatchObject({ id: saved.id, deduped: true });
	expect(await getDbAccessor().withReadDbAsync((db) => db.prepare("SELECT id FROM memories").all())).toEqual([
		{ id: saved.id },
	]);
});

for (const [key, input, replay] of [
	["content hash", {}, {}],
	["source ID", { sourceId: "source-replay" }, { sourceId: "source-replay", content: "new source body" }],
	[
		"idempotency key",
		{ idempotencyKey: "remember-2439" },
		{ idempotencyKey: "remember-2439", content: "new key body" },
	],
] as const) {
	it(`reports no vector on ${key} replay with no provider (#2439)`, async () => {
		const app = makeApp();
		const initial = await postRemember(app, { content: `original ${key} body`, ...input });
		expect(initial.status).toBe(200);
		const saved: unknown = await initial.json();
		expect(saved).toMatchObject({ embedded: false });
		const second = await postRemember(app, { content: `original ${key} body`, ...replay });
		expect(second.status).toBe(200);
		expect(await second.json()).toMatchObject({ embedded: false, deduped: true });
	});
}

it("reports a current parent vector after ignoring a sibling-agent vector (#2439)", async () => {
	const app = makeApp();
	const body = { content: "The marker is painted vermilion.", idempotencyKey: "remember-vector-ready" };
	const initial = await postRemember(app, body);
	expect(initial.status).toBe(200);
	const saved: unknown = await initial.json();
	if (typeof saved !== "object" || saved === null || !("id" in saved) || typeof saved.id !== "string") {
		throw new Error("Remember did not return a memory ID");
	}
	const id = saved.id;
	const vector = new Float32Array([1, 0, 0]);
	async function seedEmbedding(embeddingId: string, agentId: string): Promise<void> {
		await getDbAccessor().withWriteTxAsync((db) =>
			db
				.prepare(
					`INSERT INTO embeddings(id,source_type,source_id,content_hash,agent_id,compartment_id,vector,dimensions,chunk_text,created_at)
			 SELECT ?, 'memory', id,content_hash,?,compartment_id,?,3,content,created_at FROM memories WHERE id=?`,
				)
				.run(embeddingId, agentId, vector, id),
		);
	}
	await seedEmbedding("other-vector", "another-agent");
	const withoutParent = await postRemember(app, body);
	expect(await withoutParent.json()).toMatchObject({ id, embedded: false, deduped: true });
	await seedEmbedding("correct-vector", "default");
	const withParent = await postRemember(app, body);
	expect(await withParent.json()).toMatchObject({ id, embedded: true, deduped: true });
});

for (const phase of ["active", "projection rebuild", "profile rotation"] as const) {
	it(`remember settles a configured embedding only against its captured store and profile: ${phase}`, async () => {
		const yaml = join(agentsDir, "agent.yaml");
		writeFileSync(yaml, "embedding:\n  provider: ollama\n  model: fixture\n  dimensions: 3\n");
		try {
			const cfg = loadMemoryConfig(agentsDir).embedding;
			expect(cfg).toMatchObject({ provider: "ollama", model: "fixture", dimensions: 3 });
			const profile = { ...cfg, fingerprint: embeddingProfileFingerprint(cfg), projectionSlot: "active" };
			const replacement = { ...cfg, model: "replaced" };
			await getDbAccessor().withWriteTxAsync((db) => {
				db.exec(`DROP TABLE IF EXISTS vec_embeddings;
					CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)`);
				db.prepare(`INSERT OR REPLACE INTO embedding_index_state(id,active_profile_json,staging_profile_json,state,created_at,updated_at)
					VALUES(1,?,?,?,datetime('now'),datetime('now'))`).run(
					JSON.stringify(profile),
					phase === "projection rebuild" ? JSON.stringify({ ...profile, projectionRebuild: true }) : null,
					phase === "projection rebuild" ? "building" : "ready",
				);
			});
			let calls = 0;
			const witnessed: unknown[] = [];
			const app = makeApp(async (_text, requested) => {
				calls++;
				witnessed.push(requested);
				if (phase === "profile rotation") {
					await getDbAccessor().withWriteTxAsync((db) =>
						db
							.prepare("UPDATE embedding_index_state SET active_profile_json=? WHERE id=1")
							.run(JSON.stringify({ ...replacement, fingerprint: embeddingProfileFingerprint(replacement) })),
					);
				}
				return [1, 0, 0];
			});
			const response = await postRemember(app, { content: `A durable memory during ${phase}` });
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ embedded: phase === "active" });
			if (phase !== "projection rebuild") {
				expect(calls).toBe(1);
				expect(witnessed).toMatchObject([{ model: "fixture", dimensions: 3, profile: "legacy-raw" }]);
			}
			const rows = await getDbAccessor().withReadDbAsync((db) => ({
				memories: db.prepare("SELECT id FROM memories").all(),
				active: db.prepare("SELECT id FROM embeddings").all(),
				projection: db.prepare("SELECT id FROM vec_embeddings").all(),
				staging: db.prepare("SELECT id FROM embeddings_staging").all(),
			}));
			expect(rows.memories).toHaveLength(1);
			expect(rows.active).toHaveLength(phase === "active" ? 1 : 0);
			expect(rows.projection).toEqual(rows.active);
			expect(rows.staging).toEqual([]);
		} finally {
			writeFileSync(yaml, "embedding:\n  provider: none\n");
		}
	});
}

const rememberLongContent = Array.from(
	{ length: 53 },
	(_, index) => `Paragraph ${index} records the observed color of the calibration panel at the research station.`,
).join("\n\n");

it("supersedes a memory without using the request session as its source ID", async () => {
	const app = makeApp();
	const old = await postRemember(app, { content: "The calibration checklist is in the drawer." }, "request-session");
	expect(old.status).toBe(200);
	const original = await old.json();
	const next = await postRemember(
		app,
		{ content: "The calibration checklist is by the door.", supersedes: original.id },
		"request-session",
	);
	expect(next.status).toBe(200);
	const successor = await next.json();
	const stored = await getDbAccessor().withReadDbAsync((db) => ({
		previous: db.prepare("SELECT superseded_by FROM memories WHERE id=?").get(original.id),
		history: db.prepare("SELECT event FROM memory_history WHERE memory_id=? AND event='superseded'").all(original.id),
	}));
	expect(stored).toEqual({ previous: { superseded_by: successor.id }, history: [{ event: "superseded" }] });
});

it("attaches Remember evidence to its explicit source instead of the request session", async () => {
	const app = makeApp();
	const sourceId = "evidence-session";
	const response = await postRemember(
		app,
		{ content: "The calibration checklist was completed.", sourceId, transcript: "Observation: calibration finished." },
		"request-session",
	);
	expect(response.status).toBe(200);
	const saved = await response.json();
	const stored = await getDbAccessor().withReadDbAsync((db) => ({
		memory: db.prepare("SELECT source_id FROM memories WHERE id=?").get(saved.id),
		transcripts: db.prepare("SELECT session_key FROM session_transcripts ORDER BY session_key").all(),
	}));
	expect(stored).toEqual({ memory: { source_id: sourceId }, transcripts: [{ session_key: sourceId }] });
});

it("replays chunked Remember under session provenance without adding rows", async () => {
	const app = makeApp();
	const body = { content: rememberLongContent, idempotencyKey: "chunked-session-replay" };
	const first = await postRemember(app, body, "session-a");
	expect(first.status).toBe(200);
	const saved = await first.json();
	expect(saved).toMatchObject({ chunked: true });
	expect(saved.ids.length).toBeGreaterThan(1);
	for (const session of ["session-a", "session-b"]) {
		const retry = await postRemember(app, body, session);
		expect(retry.status).toBe(200);
		expect(await retry.json()).toMatchObject({ ids: saved.ids, group_id: saved.group_id, deduped: true });
	}
	const stored = await getDbAccessor().withReadDbAsync((db) => db.prepare("SELECT id FROM memories ORDER BY id").all());
	expect(stored).toEqual([...saved.ids].sort().map((id: string) => ({ id })));
});

it("retains dates and hints for every chunk and attaches one source transcript (#2440)", async () => {
	const app = makeApp();
	const body = {
		content: rememberLongContent,
		createdAt: "2026-06-01T00:00:00.000Z",
		sourceCreatedAt: "2026-06-02T00:00:00.000Z",
		observedAt: "2026-06-03T00:00:00.000Z",
		occurredAt: "2026-06-04T00:00:00.000Z",
		validFrom: "2026-06-05T00:00:00.000Z",
		validUntil: "2026-06-06T00:00:00.000Z",
		hints: ["calibration panel"],
		sourceId: "original-calibration-session",
		transcript: "Observation: panel calibration started.",
		idempotencyKey: "remember-2440",
	};
	const first = await postRemember(app, body);
	expect(first.status).toBe(200);
	expect(await first.json()).toMatchObject({ chunked: true });
	const repeat = await postRemember(app, body);
	expect(repeat.status).toBe(200);
	expect(await repeat.json()).toMatchObject({ chunked: true, deduped: true });
	const stored = await getDbAccessor().withReadDbAsync((db) => ({
		chunks: db.prepare("SELECT id,created_at FROM memories WHERE source_type='chunk' ORDER BY id").all(),
		facets: db.prepare("SELECT subject_id,facet,start_at,end_at FROM temporal_edges ORDER BY subject_id,facet").all(),
		hints: db.prepare("SELECT memory_id,hint FROM memory_hints ORDER BY memory_id").all(),
		transcripts: db.prepare("SELECT session_key FROM session_transcripts ORDER BY session_key").all(),
	}));
	expect(stored.chunks.length).toBeGreaterThan(1);
	for (const row of stored.chunks) {
		expect(row.created_at).toBe(body.createdAt);
		expect(stored.facets.filter((edge) => edge.subject_id === row.id)).toEqual([
			{ subject_id: row.id, facet: "observed", start_at: body.observedAt, end_at: body.observedAt },
			{ subject_id: row.id, facet: "occurred", start_at: body.occurredAt, end_at: body.occurredAt },
			{ subject_id: row.id, facet: "source", start_at: body.sourceCreatedAt, end_at: body.sourceCreatedAt },
			{ subject_id: row.id, facet: "valid", start_at: body.validFrom, end_at: body.validUntil },
		]);
		expect(stored.hints.filter((hint) => hint.memory_id === row.id)).toEqual([
			{ memory_id: row.id, hint: "calibration panel" },
		]);
	}
	expect(stored.transcripts).toEqual([{ session_key: body.sourceId }]);
});

it("rolls back all chunk rows, hints and facets when the one transcript write fails (#2440)", async () => {
	const app = makeApp();
	await getDbAccessor().withWriteTxAsync((db) =>
		db.exec(`CREATE TRIGGER reject_fixture_transcript
		BEFORE INSERT ON session_transcripts WHEN NEW.session_key='blocked-source-session'
		BEGIN SELECT RAISE(ABORT, 'fixture transcript failed'); END`),
	);
	const rejected = await postRemember(app, {
		content: rememberLongContent,
		sourceId: "blocked-source-session",
		transcript: "This fixture rejects the transcript write.",
		observedAt: "2026-06-03T00:00:00.000Z",
		hints: ["calibration panel"],
	});
	expect(rejected.status).toBe(500);
	expect(
		await getDbAccessor().withReadDbAsync((db) =>
			db
				.prepare(`SELECT
		(SELECT count(*) FROM memories) AS memory,
		(SELECT count(*) FROM temporal_edges) AS time,
		(SELECT count(*) FROM memory_hints) AS hints,
		(SELECT count(*) FROM session_transcripts) AS transcripts`)
				.get(),
		),
	).toEqual({
		memory: 0,
		time: 0,
		hints: 0,
		transcripts: 0,
	});
});

it("strips a leading prefix before chunking and hashes the same text as a plain save (#2452)", async () => {
	const app = makeApp();
	const body = { type: "fact", pinned: false, importance: 0.4, tags: "explicit", idempotencyKey: "remember-2452" };
	const prefixed = await postRemember(app, { content: `critical: ${rememberLongContent}`, ...body });
	expect(prefixed.status).toBe(200);
	expect(await prefixed.json()).toMatchObject({ chunked: true });
	const stored = await getDbAccessor().withReadDbAsync((db) =>
		db.prepare("SELECT content,type,tags,pinned,importance FROM memories WHERE source_type='chunk'").all(),
	);
	expect(stored.length).toBeGreaterThan(1);
	for (const row of stored) {
		expect(row).toMatchObject({ type: "fact", tags: "explicit", pinned: 0, importance: 0.4 });
		expect(row.content).not.toMatch(/^critical:/i);
	}
	const plain = await postRemember(app, { content: rememberLongContent, ...body });
	expect(plain.status).toBe(200);
	expect(await plain.json()).toMatchObject({ chunked: true, deduped: true });
});

it("strips the bracketed prefix but preserves explicit null tags (#2452)", async () => {
	const app = makeApp();
	const prefixed = await postRemember(app, { content: `[generated]: ${rememberLongContent}`, tags: null });
	expect(prefixed.status).toBe(200);
	expect(await prefixed.json()).toMatchObject({ chunked: true });
	const rows = await getDbAccessor().withReadDbAsync((db) =>
		db.prepare("SELECT content,tags FROM memories WHERE source_type='chunk'").all(),
	);
	expect(rows.length).toBeGreaterThan(1);
	for (const row of rows) {
		expect(row.content).not.toMatch(/^\[generated\]:/);
		expect(row.tags).toBeNull();
	}
});
