import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import type { Permission, TokenRole, TokenScope } from "../../auth";
import { bindPrincipalAccess } from "../../auth/agent-access";
import { legacyAuthor, legacyPrincipal, localPrincipal } from "../../auth/principal";
import { localTestReadScope } from "../../recall/scope/test-support/local-read-scope";

let transcriptTextSql: typeof import("../../transcripts/store/transcript-reader").transcriptTextSql;

const previousSignetPath = process.env.SIGNET_PATH;
let agentsDir: string;
let appFactory: typeof import("hono").Hono;
let createAuthMiddleware: typeof import("../../auth").createAuthMiddleware;
let createToken: typeof import("../../auth").createToken;
let registerSessionRoutes: typeof import("./session-routes").registerSessionRoutes;
let registerHooksRoutes: typeof import("./hooks-routes").registerHooksRoutes;

let getDbAccessor: typeof import("../../db/owner/accessor").getDbAccessor;
let closeDbAccessor: typeof import("../../db/owner/accessor").closeDbAccessor;
let presence: typeof import("../../agents/cross-agent/messages");
let tracker: typeof import("../../sessions/tracker");
let transcripts: typeof import("../../transcripts/store/session-transcripts");
let state: typeof import("./state.js");

function writeAuthConfig(mode: "local" | "team" | "hybrid"): void {
	writeFileSync(
		join(agentsDir, "agent.yaml"),
		`embedding:\n  provider: none\nmemory:\n  pipelineV2:\n    reranker:\n      enabled: false\nauth:\n  mode: ${mode}\n  rateLimits:\n    forget:\n      windowMs: 60000\n      max: 30\n    modify:\n      windowMs: 60000\n      max: 60\n    batchForget:\n      windowMs: 60000\n      max: 5\n    admin:\n      windowMs: 60000\n      max: 10\n    recallLlm:\n      windowMs: 60000\n      max: 60\n`,
	);
}

function teamApp(): Hono {
	if (!state.authSecret) throw new Error("expected auth secret in team mode");
	const app = new appFactory();
	app.use("*", createAuthMiddleware(state.authConfig, state.authSecret));
	app.use("*", async (c, next) => {
		const claims = c.get("auth")?.claims;
		if (claims) {
			c.set("principal", legacyPrincipal(claims));
			c.set("author", { userId: claims.scope.user ?? null, credential: `token:${claims.sub}` });
		}
		await next();
	});
	registerSessionRoutes(app, {
		gitConfig: {
			enabled: false,
			autoCommit: false,
			autoSync: false,
			syncInterval: 300,
			remote: "origin",
			branch: "main",
		},
		stopGitSyncTimer: async () => {},
		startGitSyncTimer: () => {},
		getGitStatus: async () => ({}),
		gitPull: async () => ({}),
		gitPush: async () => ({}),
		gitSync: async () => ({}),
	});
	registerHooksRoutes(app);
	return app;
}

function bearer(
	role: TokenRole,
	options: { readonly scope?: TokenScope; readonly permissions?: readonly Permission[] } = {},
): Record<string, string> {
	if (!state.authSecret) throw new Error("expected auth secret");
	const token = createToken(
		state.authSecret,
		{
			sub: `session-control-${role}`,
			role,
			scope: options.scope ?? { agent: "agent-a" },
			...(options.permissions ? { permissions: options.permissions } : {}),
		},
		60,
	);
	return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

function sessionFixture(sessionKey: string): {
	readonly agentId: string;
	readonly harness: string;
	readonly project: string;
	readonly sessionKey: string;
} {
	return { agentId: "agent-a", harness: "codex", project: "proj-a", sessionKey };
}

function seed(key: string, content: string, capturedAt?: string): Promise<boolean> {
	return transcripts.upsertSessionTranscriptAsync(key, content, "codex", "proj-a", "agent-a", capturedAt);
}

function removeTranscript(key: string): Promise<Response> {
	return Promise.resolve(
		teamApp().request(`http://localhost/api/sessions/${encodeURIComponent(key)}/transcript?agent_id=agent-a`, {
			method: "DELETE",
			headers: bearer("agent"),
		}),
	);
}

function hook(app: Hono, name: string, body: unknown, headers: Record<string, string>): Promise<Response> {
	return Promise.resolve(
		app.request(`http://localhost/api/hooks/${name}`, { method: "POST", headers, body: JSON.stringify(body) }),
	);
}

function readOne(sql: string, ...params: readonly unknown[]): Promise<Record<string, unknown> | null> {
	return getDbAccessor().withReadDbAsync((db) => db.prepare(sql).get(...params) ?? null);
}

function readAll(sql: string, ...params: readonly unknown[]): Promise<readonly Record<string, unknown>[]> {
	return getDbAccessor().withReadDbAsync((db) => db.prepare(sql).all(...params));
}

it("denies project-bound retry of a projectless capture", async () => {
	const jobId = "projectless-retry";
	const now = new Date().toISOString();
	await getDbAccessor().withWriteTxAsync((db) => {
		db.prepare(`INSERT INTO transcript_capture_jobs (
			id,agent_id,harness,session_id,session_key,transcript,status,attempts,max_attempts,error,captured_at,created_at,updated_at
		) VALUES (?, 'agent-a','codex','projectless','projectless','evidence','dead',3,3,'processor refused',?,?,?)`).run(
			jobId,
			now,
			now,
			now,
		);
	});
	const app = teamApp();
	const retry = (scope: TokenScope, project?: null) =>
		hook(
			app,
			`transcript-capture/${jobId}/retry-dead`,
			{
				agentId: "agent-a",
				sessionKey: "projectless",
				expectedReason: "processor refused",
				project,
			},
			bearer("admin", { scope }),
		);
	try {
		for (const project of [undefined, null]) {
			expect((await retry({ project: "proj-a" }, project)).status).toBe(403);
			expect(await readOne("SELECT status, attempts FROM transcript_capture_jobs WHERE id=?", jobId)).toEqual({
				status: "dead",
				attempts: 3,
			});
		}
		expect((await retry({ agent: "agent-a" })).status).toBe(200);
		expect(await readOne("SELECT status, attempts FROM transcript_capture_jobs WHERE id=?", jobId)).toEqual({
			status: "pending",
			attempts: 0,
		});
	} finally {
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare("DELETE FROM transcript_capture_jobs WHERE id=? AND agent_id='agent-a'").run(jobId);
		});
	}
});

it("retries only a dead capture in the requested scope and with the exact reason", async () => {
	const jobId = "operator-retry";
	const now = new Date().toISOString();
	await getDbAccessor().withWriteTxAsync((db) => {
		db.prepare(`INSERT INTO transcript_capture_jobs (
			id, agent_id, harness, project, session_id, session_key, transcript, source_identity,
			status, attempts, max_attempts, error, captured_at, created_at, updated_at
		) VALUES (?, 'agent-a', 'codex', 'proj-a', 'retry-session', 'retry-session', 'evidence', 'retry-source',
			'dead', 3, 3, 'processor refused', ?, ?, ?)`).run(jobId, now, now, now);
	});
	const app = teamApp();
	const retry = (expectedReason: string, project: string, headers: Record<string, string>) =>
		hook(
			app,
			`transcript-capture/${jobId}/retry-dead`,
			{
				agentId: "agent-a",
				sessionKey: "retry-session",
				project,
				expectedReason,
			},
			headers,
		);
	try {
		const admin = bearer("admin", { scope: { agent: "agent-a", project: "proj-a" } });
		expect((await retry("processor refused", "proj-a", bearer("agent"))).status).toBe(403);
		expect((await retry("processor refused", "proj-b", admin)).status).toBe(403);
		expect((await retry("processor refused ", "proj-a", admin)).status).toBe(409);
		expect(await readOne("SELECT status, attempts FROM transcript_capture_jobs WHERE id = ?", jobId)).toEqual({
			status: "dead",
			attempts: 3,
		});
		const response = await retry("processor refused", "proj-a", admin);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ jobId, status: "pending", reason: null, nextAttemptAt: null });
		expect(await readOne("SELECT status, attempts FROM transcript_capture_jobs WHERE id = ?", jobId)).toEqual({
			status: "pending",
			attempts: 0,
		});
	} finally {
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare("DELETE FROM transcript_capture_jobs WHERE id = ? AND agent_id = 'agent-a'").run(jobId);
		});
	}
});

beforeAll(async () => {
	agentsDir = mkdtempSync(join(tmpdir(), "signet-session-control-"));
	mkdirSync(join(agentsDir, "memory"), { recursive: true });
	mkdirSync(join(agentsDir, ".daemon"), { recursive: true });
	writeFileSync(join(agentsDir, ".daemon", "auth-secret"), "test-secret-key-32-bytes-min!!!!");
	process.env.SIGNET_PATH = agentsDir;
	appFactory = (await import("hono")).Hono;
	({ createAuthMiddleware, createToken } = await import("../../auth"));
	({ registerSessionRoutes } = await import("./session-routes"));
	({ transcriptTextSql } = await import("../../transcripts/store/transcript-reader"));
	({ registerHooksRoutes } = await import("./hooks-routes"));
	({ closeDbAccessor, getDbAccessor } = await import("../../db/owner/accessor"));
	presence = await import("../../agents/cross-agent/messages");
	tracker = await import("../../sessions/tracker");
	transcripts = await import("../../transcripts/store/session-transcripts");
	state = await import("./state.js");
	await initTestDbAccessor(join(agentsDir, "memory", "memories.db"));
	writeAuthConfig("team");
	state.reloadAuthState(agentsDir);
});

beforeEach(() => {
	state.authForgetLimiter.reset();
	state.authAdminLimiter.reset();
	presence.clearAllPresence();
	tracker.unbypassSession("sess-a", "agent-a");
	tracker.releaseSession("sess-a", "agent-a");
	tracker.releaseSession("sess-b", "agent-b");
	presence.upsertAgentPresence({ ...sessionFixture("sess-a"), runtimePath: "plugin", provider: "codex" });
});

afterAll(async () => {
	presence.clearAllPresence();
	tracker.unbypassSession("sess-a", "agent-a");
	writeAuthConfig("local");
	state.reloadAuthState(agentsDir);
	await closeDbAccessor();
	if (previousSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousSignetPath;
	rmSync(agentsDir, { recursive: true, force: true });
});

describe("session control permissions in team mode", () => {
	it("forgets only attributable memories and retains mixed and pinned evidence", async () => {
		await seed("delete-lineage", "User: lineage");
		await seed("unrelated-session", "User: retained independent evidence");
		await getDbAccessor().withWriteTxAsync((db) => {
			for (const [id, pinned] of [
				["delete-single", 0],
				["delete-mixed", 0],
				["delete-pinned", 1],
				["delete-pinned-descendant", 1],
				["delete-descendant", 0],
			] as const) {
				db.prepare(
					"INSERT INTO memories (id, content, type, agent_id, pinned, created_at, updated_at) VALUES (?, ?, 'fact', 'agent-a', ?, datetime('now'), datetime('now'))",
				).run(id, id, pinned);
				db.prepare(
					"INSERT INTO derived_memory_sources (derived_memory_id, source_kind, source_id, agent_id, created_at) VALUES (?, ?, ?, 'agent-a', datetime('now'))",
				).run(
					id,
					id.endsWith("descendant") ? "memory" : "transcript",
					id.endsWith("descendant") ? "delete-single" : "delete-lineage",
				);
			}
			db.prepare(
				"UPDATE memories SET source_type = 'transcript', source_id = 'delete-lineage' WHERE id = 'delete-mixed'",
			).run();
			db.prepare(
				"INSERT INTO derived_memory_sources (derived_memory_id, source_kind, source_id, agent_id, created_at) VALUES ('delete-mixed', 'transcript', 'unrelated-session', 'agent-a', datetime('now'))",
			).run();
		});
		const res = await removeTranscript("delete-lineage");
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			status: "complete",
			retainedPinned: 2,
			counts: { memories: 2, retainedMixed: 1 },
		});
		const rows = await readAll("SELECT id,is_deleted,stale_at FROM memories WHERE id LIKE 'delete-%' ORDER BY id");
		expect(rows).toEqual([
			{ id: "delete-descendant", is_deleted: 1, stale_at: expect.anything() },
			{ id: "delete-mixed", is_deleted: 0, stale_at: expect.any(String) },
			{ id: "delete-pinned", is_deleted: 0, stale_at: null },
			{ id: "delete-pinned-descendant", is_deleted: 0, stale_at: null },
			{ id: "delete-single", is_deleted: 1, stale_at: null },
		]);
		const edges = await readAll(
			"SELECT source_id FROM derived_memory_sources WHERE derived_memory_id = 'delete-mixed'",
		);
		expect(edges).toEqual([{ source_id: "unrelated-session" }]);
		expect(await readOne("SELECT source_type,source_id FROM memories WHERE id = 'delete-mixed'")).toEqual({
			source_type: null,
			source_id: null,
		});
		const review = await getDbAccessor().withReadDbAsync((db) =>
			db
				.prepare(
					"SELECT kind FROM dreaming_attention WHERE agent_id = 'agent-a' AND subject_ref = 'memory:delete-mixed' AND resolved_at IS NULL",
				)
				.get(),
		);
		expect(review).toEqual({ kind: "evidence_requeue" });
		const { hybridRecall } = await import("../../recall/search/memory-search");
		const { loadMemoryConfig } = await import("../../config/memory-config");
		const cfg = loadMemoryConfig(agentsDir);
		const recalled = await hybridRecall(
			{
				query: "delete-pinned",
				agentId: "agent-a",
				readScope: localTestReadScope("agent-a"),
				pinned: true,
				limit: 10,
			},
			{ ...cfg, search: { ...cfg.search, min_score: 0 } },
			async () => null,
		);
		expect(recalled.results.map((row) => row.id).sort()).toEqual(["delete-pinned", "delete-pinned-descendant"]);
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare(
						"SELECT subject_ref FROM dreaming_attention WHERE subject_ref IN ('memory:delete-pinned','memory:delete-pinned-descendant')",
					)
					.all(),
			),
		).toEqual([]);
	});

	it("retains a memory whose explicit non-session source shares the deleted key", async () => {
		await seed("source-collision", "User: session");
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				"INSERT INTO memories (id,content,type,source_type,source_id,agent_id,created_at,updated_at) VALUES ('collision-memory','document-backed','fact','document','source-collision','agent-a',datetime('now'),datetime('now'))",
			).run();
			db.prepare(
				"INSERT INTO derived_memory_sources (derived_memory_id,source_kind,source_id,agent_id,created_at) VALUES ('collision-memory','transcript','source-collision','agent-a',datetime('now'))",
			).run();
		});
		const res = await teamApp().request(
			"http://localhost/api/sessions/source-collision/transcript?agent_id=agent-a&purge=hard",
			{ method: "DELETE", headers: bearer("admin") },
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ status: "complete", counts: { retainedMixed: 1 } });
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare("SELECT is_deleted,stale_at,source_type,source_id FROM memories WHERE id = 'collision-memory'")
					.get(),
			),
		).toEqual({ is_deleted: 0, stale_at: expect.any(String), source_type: "document", source_id: "source-collision" });
	});

	it("indexes new-generation end snapshots and artifacts without replaying deleted evidence", async () => {
		const { updateTranscriptLifecycle } = await import("../../transcripts/store/lifecycle");
		const { writeCanonicalTranscriptFromSnapshot } = await import("../../transcripts/capture/capture");
		const { enqueueTranscriptCaptureJob, runTranscriptCaptureOnce } = await import("../../transcripts/capture/worker");
		const { writeSummaryArtifact, writeCompactionArtifact } = await import("../../sources/lifecycle/memory-lineage");
		const { hybridRecall } = await import("../../recall/search/memory-search");
		const { loadMemoryConfig } = await import("../../config/memory-config");
		const identity = { ...sessionFixture("snapshot-reuse"), basePath: agentsDir, sessionId: "snapshot-reuse" };
		const before = new Date().toISOString();
		await seed(identity.sessionKey, "User: deleted quokka", before);
		const deleted = await removeTranscript("snapshot-reuse");
		expect(await deleted.json()).toMatchObject({ status: "complete", generation: 1 });
		await Bun.sleep(2);
		expect(await updateTranscriptLifecycle({ ...identity, action: "start" })).toMatchObject({ generation: 2 });
		const capturedAt = new Date().toISOString();
		const job = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			...identity,
			workspaceRoots: [agentsDir],
			transcript: "User: quokka telescope new evidence",
			capturedAt,
			endedAt: capturedAt,
		});
		expect(job).not.toBeNull();
		await updateTranscriptLifecycle({ ...identity, action: "end" });
		expect(await runTranscriptCaptureOnce(getDbAccessor(), agentsDir)).toBe(true);
		const summary = await writeSummaryArtifact({
			...identity,
			capturedAt,
			startedAt: capturedAt,
			endedAt: capturedAt,
			summary: "quokka telescope summary",
		});
		await writeCompactionArtifact({
			...identity,
			capturedAt,
			startedAt: capturedAt,
			endedAt: capturedAt,
			summary: "quokka telescope compaction",
		});
		const kinds = await getDbAccessor().withReadDbAsync((db) =>
			db
				.prepare(
					"SELECT source_kind FROM memory_artifacts WHERE agent_id = 'agent-a' AND session_key = 'snapshot-reuse' ORDER BY source_kind",
				)
				.all(),
		);
		expect(kinds).toEqual(["compaction", "manifest", "summary", "transcript"].map((source_kind) => ({ source_kind })));
		expect(await transcripts.getStoredSessionTranscriptInfoAsync(identity.sessionKey, identity.agentId)).toMatchObject({
			content: "User: quokka telescope new evidence",
		});
		const cfg = loadMemoryConfig(agentsDir);
		const recalled = await hybridRecall(
			{
				query: "quokka telescope",
				agentId: identity.agentId,
				readScope: localTestReadScope(identity.agentId),
				limit: 20,
			},
			{ ...cfg, search: { ...cfg.search, min_score: 0 } },
			async () => null,
		);
		expect(recalled.results.some((row) => row.content.includes("quokka telescope"))).toBe(true);
		expect(
			await writeCanonicalTranscriptFromSnapshot({
				...identity,
				rawTranscript: "User: undated replay",
				transcript: "User: undated replay",
			}),
		).toBeNull();
		expect(
			await writeCanonicalTranscriptFromSnapshot({
				...identity,
				rawTranscript: "User: deleted quokka",
				transcript: "User: deleted quokka",
				capturedAt: before,
			}),
		).toBeNull();
		expect(await seed(identity.sessionKey, "User: deleted quokka", before)).toBe(false);
		const { readFileSync } = await import("node:fs");
		const { reindexMemoryArtifacts } = await import("../../sources/lifecycle/memory-lineage");
		const path = join(agentsDir, summary.summaryPath);
		writeFileSync(path, readFileSync(path, "utf8").replace(/^captured_at:[^\n]*\n/m, ""));
		await getDbAccessor().withWriteTxAsync((db) =>
			db
				.prepare("DELETE FROM memory_artifacts WHERE source_path = ? AND agent_id = 'agent-a'")
				.run(summary.summaryPath),
		);
		await reindexMemoryArtifacts("agent-a");
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare("SELECT source_path FROM memory_artifacts WHERE source_path = ? AND agent_id = 'agent-a'")
					.get(summary.summaryPath),
			),
		).toBeNull();
	});

	it("deletes prefixed compaction evidence only in the owning agent", async () => {
		const { writeCompactionArtifact } = await import("../../sources/lifecycle/memory-lineage");
		const key = "prefixed-compaction";
		await seed(key, "User: compaction evidence");
		for (const agentId of ["agent-a", "agent-b"])
			await writeCompactionArtifact({
				agentId,
				sessionId: `session:${key}`,
				sessionKey: `session:${key}`,
				project: "proj-a",
				harness: "codex",
				capturedAt: new Date().toISOString(),
				startedAt: null,
				endedAt: null,
				summary: "prefixed summary evidence",
			});
		const url = `http://localhost/api/sessions/${key}/transcript?agent_id=agent-a`;
		await teamApp().request(url, { method: "DELETE", headers: bearer("agent") });
		const res = await teamApp().request(url, { method: "DELETE", headers: bearer("agent") });
		expect(await res.json()).toMatchObject({ status: "complete", counts: { artifacts: 2 } });
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare("SELECT agent_id,source_kind FROM memory_artifacts WHERE session_key IN (?,?) ORDER BY source_kind")
					.all(key, `session:${key}`),
			),
		).toEqual([
			{ agent_id: "agent-b", source_kind: "compaction" },
			{ agent_id: "agent-b", source_kind: "manifest" },
		]);
	});

	it("does not restore a deleted transcript from a delayed Dreaming finalization", async () => {
		const { finalizeDreamingPassInDb } = await import("../../dreaming/passes/dreaming");
		const key = "late-dreaming";
		const capturedAt = new Date().toISOString();
		await seed(key, "User: delayed source", capturedAt);
		await removeTranscript(key);
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				"INSERT INTO dreaming_passes (id,agent_id,mode,status) VALUES ('late-pass','agent-a','full','running')",
			).run();
			finalizeDreamingPassInDb(db, {
				passId: "late-pass",
				agentId: "agent-a",
				mode: "full",
				scopes: ["agent-a"],
				transcriptManifestEntries: [
					{
						scope: "agent-a",
						content: "User: delayed source",
						source: { id: key, completed: true, project: "proj-a", harness: "codex", capturedAt },
					},
				],
				tokensConsumed: 0,
				inputTokens: null,
				outputTokens: null,
				cacheReadTokens: null,
				cacheCreationTokens: null,
				peakContextTokens: null,
				totalCost: null,
				applied: 0,
				failed: 0,
				summary: "fixture",
				rejectedEvidence: [],
				memoryHeadCommitInput: null,
				hasBacklogByScope: [],
				nextWatermarkByScope: [],
			});
		});
		expect(
			await readAll("SELECT id FROM session_summaries WHERE session_key = ? AND agent_id = 'agent-a'", key),
		).toEqual([]);
	});

	it.each([false, true])("keeps start and end hooks advisory on owner timeout (deleted: %s)", async (deleted) => {
		const runtime = await import("../../db/owner/runtime");
		const { DbOwnerDeadlineError } = await import("../../db/owner/client");
		const { appendCanonicalLiveTranscriptTurns } = await import("../../transcripts/capture/capture");
		const key = `advisory-hook-${deleted}`;
		await seed(key, "User: deleted evidence");
		if (deleted) await removeTranscript(key);
		const original = runtime.dbOwnerTranscriptOperation;
		const unavailable = spyOn(runtime, "dbOwnerTranscriptOperation").mockImplementation(
			async <Result>(...args: Parameters<typeof original>): Promise<Result> => {
				if (args[1].kind === "session_transcript_lifecycle") throw new DbOwnerDeadlineError("advisory-test");
				return await original<Result>(...args);
			},
		);
		try {
			const headers = bearer("agent");
			const app = teamApp();
			const body = { ...sessionFixture(key), runtimePath: "plugin", claimOnly: true };
			const start = await hook(app, "session-start", body, headers);
			expect(start.status).toBe(200);
			expect(
				await appendCanonicalLiveTranscriptTurns({ basePath: agentsDir, ...body, userMessage: "must stay private" }),
			).toBe(!deleted);
			const end = await hook(
				app,
				"session-end",
				{
					...body,
					claimOnly: undefined,
					reason: "session_shutdown",
					transcript: "User: must stay private",
				},
				headers,
			);
			expect(end.status).toBe(200);
			expect(Boolean(await transcripts.getStoredSessionTranscriptInfoAsync(key, "agent-a"))).toBe(!deleted);
		} finally {
			unavailable.mockRestore();
		}
	});

	it("rejects stale generation DELETE retries without touching the reused key", async () => {
		const { updateTranscriptLifecycle } = await import("../../transcripts/store/lifecycle");
		const path = "http://localhost/api/sessions/generation-retry/transcript?agent_id=agent-a";
		const app = teamApp();
		const headers = bearer("agent");
		await seed("generation-retry", "User: old generation");
		const first = await app.request(`${path}&generation=1`, { method: "DELETE", headers });
		expect(await first.json()).toMatchObject({ status: "complete", generation: 1 });
		await new Promise((resolve) => setTimeout(resolve, 2));
		await updateTranscriptLifecycle({ agentId: "agent-a", sessionKey: "generation-retry", action: "start" });
		const { captureTranscriptOwned } = await import("../../transcripts/store/lifecycle");
		expect(
			await captureTranscriptOwned({
				kind: "turns",
				input: {
					...sessionFixture("generation-retry"),
					basePath: agentsDir,
					capturedAt: new Date().toISOString(),
					sourceFormat: "live",
					turns: [{ role: "user", content: "current generation" }],
					projection: {
						author: { userId: null, credential: "local" },
						principal: { kind: "local" },
						transcript: "User: current generation",
					},
				},
			}),
		).toBe(true);
		const before = await readOne("SELECT * FROM session_transcript_deletions WHERE session_key = 'generation-retry'");
		const stale = await app.request(`${path}&generation=1`, { method: "DELETE", headers });
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ generation: 2 });
		expect(await transcripts.getStoredSessionTranscriptInfoAsync("generation-retry", "agent-a")).toMatchObject({
			content: "User: current generation",
		});
		expect(await readOne("SELECT * FROM session_transcript_deletions WHERE session_key = 'generation-retry'")).toEqual(
			before,
		);
		for (const generation of ["", "0", "-1", "1.5", "2junk", "9007199254740992"]) {
			expect((await app.request(`${path}&generation=${generation}`, { method: "DELETE", headers })).status).toBe(400);
		}
		const current = await app.request(path, { method: "DELETE", headers });
		expect(await current.json()).toMatchObject({ status: "complete", generation: 2 });
		expect(await transcripts.getStoredSessionTranscriptInfoAsync("generation-retry", "agent-a")).toBeUndefined();
	});

	it("reopens a deleted live key after canonical TTL finalization", async () => {
		const { createTtlEvictionHandler } = await import("../../sessions/ttl-finalizer");
		const { updateTranscriptLifecycle } = await import("../../transcripts/store/lifecycle");
		await seed("ttl-delete", "User: expired evidence");
		presence.upsertAgentPresence({ ...sessionFixture("ttl-delete"), runtimePath: "plugin", provider: "codex" });
		const res = await removeTranscript("ttl-delete");
		expect(await res.json()).toMatchObject({ status: "complete", bypassed: true });
		await createTtlEvictionHandler({ accessor: getDbAccessor(), maxCheckpointsPerSession: 3 })({
			sessionKey: "ttl-delete",
			agentId: "agent-a",
			runtimePath: "plugin",
			harness: "codex",
			claimedAt: new Date().toISOString(),
		});
		expect(await updateTranscriptLifecycle({ agentId: "agent-a", sessionKey: "ttl-delete", action: "start" })).toEqual({
			generation: 2,
			bypassed: false,
			lifecycleIntentSeq: expect.any(Number),
		});
	});

	it("keeps a live session unbypassed when its project does not match", async () => {
		const key = "rejected-live";
		await seed(key, "User: project evidence");
		presence.upsertAgentPresence({ ...sessionFixture(key), runtimePath: "plugin", provider: "codex" });
		const res = await teamApp().request(
			`http://localhost/api/sessions/${key}/transcript?agent_id=agent-a&project=proj-b`,
			{ method: "DELETE", headers: bearer("agent") },
		);
		expect(res.status).toBe(404);
		expect(tracker.isSessionBypassed(key, "agent-a")).toBe(false);
		expect(await readOne("SELECT 1 FROM session_transcript_deletions WHERE session_key = ?", key)).toBeNull();
		expect(await transcripts.getStoredSessionTranscriptInfoAsync(key, "agent-a")).toMatchObject({
			content: "User: project evidence",
		});
	});

	it("tracks already-forgotten summary-only memories before removing their summary", async () => {
		const key = "summary-only-delete";
		await seed(key, "User: summary evidence");
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				"INSERT INTO session_summaries (id,kind,session_key,agent_id,content,earliest_at,latest_at,created_at) VALUES ('only-summary','session',?,'agent-a','private summary',datetime('now'),datetime('now'),datetime('now'))",
			).run(key);
			db.prepare(
				"INSERT INTO memories (id,content,agent_id,is_deleted,created_at,updated_at) VALUES ('already-forgotten','private memory','agent-a',1,datetime('now'),datetime('now'))",
			).run();
			db.prepare(
				"INSERT INTO derived_memory_sources (derived_memory_id,source_kind,source_id,agent_id,created_at) VALUES ('already-forgotten','summary','only-summary','agent-a',datetime('now'))",
			).run();
		});
		const url = `http://localhost/api/sessions/${key}/transcript?agent_id=agent-a`;
		expect(await (await teamApp().request(url, { method: "DELETE", headers: bearer("agent") })).json()).toMatchObject({
			status: "complete",
			counts: { memories: 1, summaries: 1 },
		});
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare(
						"SELECT outcome FROM session_transcript_deleted_sources WHERE kind = 'memory' AND id = 'already-forgotten'",
					)
					.get(),
			),
		).toEqual({ outcome: "deleted" });
		expect(
			await (await teamApp().request(`${url}&purge=hard`, { method: "DELETE", headers: bearer("admin") })).json(),
		).toMatchObject({ status: "complete" });
		expect(await readOne("SELECT 1 FROM memories WHERE id = 'already-forgotten'")).toBeNull();
	});

	it("keeps deletion admission fail closed without revealing another scope", async () => {
		await seed("scope-delete", "User: protected");
		for (const [suffix, headers, status] of [
			["?agent_id=agent-b", bearer("agent"), 404],
			["?agent_id=agent-a", bearer("agent", { scope: { agent: "agent-a", project: "proj-b" } }), 404],
			["", bearer("agent", { scope: {} }), 400],
			["", bearer("agent", { scope: { agent: " " } }), 400],
			["?agent_id=%20", bearer("agent"), 400],
			["?agent_id=agent-a&agentId=agent-b", bearer("agent"), 400],
			["?agent_id=agent-a&purge=hard", bearer("agent"), 403],
			["?agent_id=agent-a", bearer("readonly"), 403],
		] as const) {
			const res = await teamApp().request(`http://localhost/api/sessions/scope-delete/transcript${suffix}`, {
				method: "DELETE",
				headers,
			});
			expect({ suffix, status: res.status }).toEqual({ suffix, status });
		}
		expect(await transcripts.getStoredSessionTranscriptInfoAsync("scope-delete", "agent-a")).toMatchObject({
			content: "User: protected",
		});
		expect(tracker.isSessionBypassed("scope-delete", "agent-a")).toBe(false);
		expect(await readOne("SELECT 1 FROM session_transcript_deletions WHERE session_key = 'scope-delete'")).toBeNull();
	});

	it.each(["team", "hybrid"] as const)("honors explicit delete and hard-purge permissions in %s mode", async (mode) => {
		writeAuthConfig(mode);
		state.reloadAuthState(agentsDir);
		try {
			const app = teamApp();
			for (const [index, permissions, hard, status] of [
				[0, ["admin"], false, 403],
				[1, ["admin"], true, 200],
				[2, ["forget"], false, 200],
				[3, ["forget"], true, 403],
				[4, ["forget", "admin"], true, 200],
			] as const) {
				const key = `explicit-${mode}-${index}`;
				await seed(key, "User: permission evidence");
				const res = await app.request(
					`http://localhost/api/sessions/${key}/transcript?agent_id=agent-a${hard ? "&purge=hard" : ""}`,
					{ method: "DELETE", headers: bearer("admin", { permissions }) },
				);
				expect({ permissions, hard, status: res.status }).toEqual({ permissions, hard, status });
				expect(Boolean(await transcripts.getStoredSessionTranscriptInfoAsync(key, "agent-a"))).toBe(status !== 200);
			}
		} finally {
			writeAuthConfig("team");
			state.reloadAuthState(agentsDir);
		}
	});

	it("requires explicit identity and an admin hard-purge credential in hybrid mode", async () => {
		await seed("hybrid-delete", "User: hybrid evidence");
		writeAuthConfig("hybrid");
		state.reloadAuthState(agentsDir);
		try {
			const app = teamApp();
			const url = "http://localhost/api/sessions/hybrid-delete/transcript";
			const local = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
			expect((await app.request(url, { method: "DELETE" }, local)).status).toBe(400);
			expect((await app.request(`${url}?agent_id=agent-a&purge=hard`, { method: "DELETE" }, local)).status).toBe(403);
			expect((await app.request(`${url}?agent_id=agent-a`, { method: "DELETE" })).status).toBe(401);
			expect(
				(await app.request(`${url}?agent_id=agent-a&purge=hard`, { method: "DELETE", headers: bearer("agent") }, local))
					.status,
			).toBe(403);
			expect(
				(await app.request(`${url}?agent_id=agent-b`, { method: "DELETE", headers: bearer("agent") }, local)).status,
			).toBe(404);
			expect(await transcripts.getStoredSessionTranscriptInfoAsync("hybrid-delete", "agent-a")).toMatchObject({
				content: "User: hybrid evidence",
			});
			const allowed = await app.request(
				`${url}?agent_id=agent-a&purge=hard`,
				{ method: "DELETE", headers: bearer("admin") },
				local,
			);
			expect(allowed.status).toBe(200);
			expect(await allowed.json()).toMatchObject({ status: "complete", counts: { transcripts: 1 } });
		} finally {
			writeAuthConfig("team");
			state.reloadAuthState(agentsDir);
		}
	});

	it("upgrades soft deletion to an admin purge against the migrated schema without deleting pinned memories", async () => {
		await seed("purge-delete", "User: purge");
		await getDbAccessor().withWriteTxAsync((db) => {
			for (const [id, pinned] of [
				["purge-single", 0],
				["purge-pinned", 1],
			] as const) {
				db.prepare(
					"INSERT INTO memories (id,content,type,agent_id,pinned,created_at,updated_at) VALUES (?,?,'fact','agent-a',?,datetime('now'),datetime('now'))",
				).run(id, id, pinned);
				db.prepare(
					"INSERT INTO derived_memory_sources (derived_memory_id,source_kind,source_id,agent_id,created_at) VALUES (?,'transcript','purge-delete','agent-a',datetime('now'))",
				).run(id);
			}
			for (const table of ["embeddings", "embeddings_staging"]) {
				db.prepare(
					`INSERT INTO ${table} (id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id) VALUES (?,?,?,1,'memory','purge-single','private embedding',datetime('now'),'agent-a')`,
				).run(`${table}-purge`, `${table}-purge-hash`, new Uint8Array(new Float32Array([1]).buffer));
			}
			db.exec("CREATE TABLE future_memory_projection (memory_id TEXT NOT NULL REFERENCES memories(id), content TEXT)");
			db.prepare("INSERT INTO future_memory_projection VALUES ('purge-single','private future projection')").run();
		});
		const path = "http://localhost/api/sessions/purge-delete/transcript?agent_id=agent-a";
		const soft = await teamApp().request(path, { method: "DELETE", headers: bearer("agent") });
		expect(soft.status).toBe(200);
		expect(await soft.json()).toMatchObject({ status: "complete", retainedPinned: 1, counts: { memories: 1 } });
		const hard = await teamApp().request(`${path}&purge=hard`, { method: "DELETE", headers: bearer("admin") });
		expect(hard.status).toBe(200);
		expect(await hard.json()).toMatchObject({ status: "complete", retainedPinned: 1 });
		const found = await getDbAccessor().withReadDbAsync((db) => ({
			memory: db.prepare("SELECT 1 FROM memories WHERE id = 'purge-single'").get(),
			history: db.prepare("SELECT 1 FROM memory_history WHERE memory_id = 'purge-single'").get(),
			projection: db.prepare("SELECT 1 FROM future_memory_projection").get(),
			embeddings: db
				.prepare("SELECT id FROM embeddings WHERE source_type = 'memory' AND source_id = 'purge-single'")
				.all(),
			staging: db
				.prepare("SELECT id FROM embeddings_staging WHERE source_type = 'memory' AND source_id = 'purge-single'")
				.all(),
			pinned: db.prepare("SELECT pinned,is_deleted FROM memories WHERE id = 'purge-pinned'").get(),
			fts: db.prepare("SELECT content FROM memories_fts WHERE memories_fts MATCH ?").all('"purge-single"'),
		}));
		expect(found).toMatchObject({
			memory: null,
			history: null,
			projection: null,
			embeddings: [],
			staging: [],
			pinned: { pinned: 1, is_deleted: 0 },
			fts: [],
		});
	});

	it.skipIf(process.platform === "win32")(
		"returns pending for a FIFO cleanup target without blocking the owner",
		async () => {
			const { canonicalTranscriptPath } = await import("../../transcripts/store/jsonl");
			const { constants, openSync, closeSync, unlinkSync } = await import("node:fs");
			const path = canonicalTranscriptPath(agentsDir, "fifo-harness");
			mkdirSync(join(path, ".."), { recursive: true });
			expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
			await transcripts.upsertSessionTranscriptAsync(
				"fifo-delete",
				"User: FIFO evidence",
				"fifo-harness",
				"proj-a",
				"agent-a",
			);
			let settled = false;
			const request = Promise.resolve(removeTranscript("fifo-delete")).then((res) => {
				settled = true;
				return res;
			});
			try {
				await new Promise((resolve) => setTimeout(resolve, 800));
				expect(settled).toBe(true);
				expect(await (await request).json()).toMatchObject({
					status: "pending",
					pendingReason: expect.stringContaining("regular file"),
				});
			} finally {
				const fd = openSync(path, constants.O_RDWR | constants.O_NONBLOCK);
				await request;
				closeSync(fd);
				unlinkSync(path);
			}
		},
	);

	it("releases the database owner promptly when capture contends on a transcript lock", async () => {
		const { appendCanonicalLiveTranscriptTurns } = await import("../../transcripts/capture/capture");
		const { withTranscriptFileLock, canonicalTranscriptPath } = await import("../../transcripts/store/jsonl");
		const identity = {
			basePath: agentsDir,
			agentId: "agent-a",
			sessionKey: "capture-lock",
			harness: "capture-lock",
			project: "proj-a",
			userMessage: "retry this new turn",
		};
		await transcripts.upsertSessionTranscriptAsync(
			identity.sessionKey,
			"User: before lock",
			identity.harness,
			identity.project,
			identity.agentId,
		);
		let release = (): void => {};
		let acquired = (): void => {};
		const ready = new Promise<void>((resolve) => {
			acquired = resolve;
		});
		const held = withTranscriptFileLock(canonicalTranscriptPath(agentsDir, identity.harness), async () => {
			acquired();
			await new Promise<void>((resolve) => {
				release = resolve;
			});
		});
		await ready;
		let settled = false;
		const capture = appendCanonicalLiveTranscriptTurns(identity).then(
			() => {
				settled = true;
				return "written";
			},
			(error: unknown) => {
				settled = true;
				return error;
			},
		);
		try {
			await new Promise((resolve) => setTimeout(resolve, 800));
			expect(settled).toBe(true);
			expect(await capture).toMatchObject({
				name: "TranscriptCapturePendingError",
				status: "pending",
				message: "Timed out waiting for transcript lock",
			});
			expect(await readOne("SELECT 1 AS ready")).toEqual({
				ready: 1,
			});
		} finally {
			release();
			await held;
			await capture;
		}
		expect(await appendCanonicalLiveTranscriptTurns(identity)).toBe(true);
	});

	it("resumes bounded deletion and returns the same receipt after completion", async () => {
		await seed("batch-delete", "User: batch");
		await getDbAccessor().withWriteTxAsync((db) => {
			for (let i = 0; i < 130; i++) {
				const id = `batch-derived-${i}`;
				db.prepare(
					"INSERT INTO memories (id,content,type,agent_id,created_at,updated_at) VALUES (?,?,'fact','agent-a',datetime('now'),datetime('now'))",
				).run(id, id);
				db.prepare(
					"INSERT INTO derived_memory_sources (derived_memory_id,source_kind,source_id,agent_id,created_at) VALUES (?,'transcript','batch-delete','agent-a',datetime('now'))",
				).run(id);
			}
		});
		const request = () => removeTranscript("batch-delete");
		const first = await request();
		expect(await first.json()).toMatchObject({ status: "pending", counts: { memories: 64 } });
		expect(await (await request()).json()).toMatchObject({ status: "pending", counts: { memories: 128 } });
		const complete = await (await request()).json();
		expect(complete).toMatchObject({ status: "complete", counts: { memories: 130 } });
		expect(await (await request()).json()).toEqual(complete);
	});

	it("rejects completed transcript reimports in the owner after deletion and key reuse", async () => {
		const { signetExportV1Adapter } = await import("../../transcripts/import/adapter");
		const { buildCompletedTranscriptCommit, commitCompletedTranscriptBatchInTx } = await import(
			"../../transcripts/import/commit"
		);
		const record = signetExportV1Adapter.parse({
			source: "signet",
			id: "reimport-deleted",
			harness: "codex",
			agent_id: "agent-a",
			session_key: "deleted-reimport",
			project: "proj-a",
			timestamp: "2026-11-01T00:00:00.000Z",
			message_count: 1,
			messages: [{ role: "user", content: "private imported evidence" }],
		});
		const commit = buildCompletedTranscriptCommit(record, {
			author: { userId: null, credential: "system" },
			agentId: "agent-a",
			sourceId: "import-source",
			sourceRecordId: "first-record",
		});
		const imported = await getDbAccessor().withWriteTxAsync((db) => commitCompletedTranscriptBatchInTx(db, [commit]));
		expect(imported[0]?.outcome).toBe("imported");
		const deleted = await removeTranscript(commit.canonicalKey);
		expect(deleted.status).toBe(200);
		const retry = await getDbAccessor().withWriteTxAsync((db) =>
			commitCompletedTranscriptBatchInTx(db, [{ ...commit, sourceRecordId: "retry-record" }]),
		);
		expect(retry[0]?.outcome).toBe("session_transcript_deleted");
		const start = await hook(
			teamApp(),
			"session-start",
			{ ...sessionFixture(commit.canonicalKey), runtimePath: "plugin", claimOnly: true },
			bearer("agent"),
		);
		expect(start.status).toBe(200);
		const reused = await getDbAccessor().withWriteTxAsync((db) =>
			commitCompletedTranscriptBatchInTx(db, [{ ...commit, sourceRecordId: "third-record" }]),
		);
		expect(reused[0]?.outcome).toBe("session_transcript_deleted");
		expect(await transcripts.getStoredSessionTranscriptInfoAsync(commit.canonicalKey, "agent-a")).toBeUndefined();
	});

	it("rejects historical snapshot and import aliases of a deleted local key", async () => {
		const { writeCanonicalTranscriptFromSnapshot } = await import("../../transcripts/capture/capture");
		const { signetExportV1Adapter } = await import("../../transcripts/import/adapter");
		const { buildCompletedTranscriptCommit, commitCompletedTranscriptBatchInTx } = await import(
			"../../transcripts/import/commit"
		);
		const { appendCanonicalTranscriptTurns, canonicalTranscriptPath } = await import("../../transcripts/store/jsonl");
		const { readFile } = await import("node:fs/promises");
		await seed("alias-delete", "User: private alias");
		await appendCanonicalTranscriptTurns({
			basePath: agentsDir,
			agentId: "agent-a",
			harness: "codex",
			sessionKey: "session:alias-delete",
			sessionId: "session:alias-delete",
			sourceFormat: "live",
			turns: [{ role: "user", content: "private canonical alias" }],
		});
		const deleted = await removeTranscript("alias-delete");
		expect(deleted.status).toBe(200);
		expect(
			await writeCanonicalTranscriptFromSnapshot({
				basePath: agentsDir,
				agentId: "agent-a",
				harness: "codex",
				sessionKey: null,
				sessionId: "session:alias-delete",
				rawTranscript: "User: private alias",
				transcript: "User: private alias",
				capturedAt: "2026-01-01T00:00:00.000Z",
			}),
		).toBeNull();
		const record = signetExportV1Adapter.parse({
			source: "signet",
			id: "alias-export",
			harness: "codex",
			agent_id: "agent-a",
			session_key: "session:alias-delete",
			project: "proj-a",
			timestamp: "2026-01-01T00:00:00.000Z",
			message_count: 1,
			messages: [{ role: "user", content: "private alias" }],
		});
		const commit = buildCompletedTranscriptCommit(record, {
			author: { userId: null, credential: "system" },
			agentId: "agent-a",
			sourceId: "alias-source",
			sourceRecordId: "alias-record",
		});
		const imported = await getDbAccessor().withWriteTxAsync((db) => commitCompletedTranscriptBatchInTx(db, [commit]));
		expect(imported[0]?.outcome).toBe("session_transcript_deleted");
		expect(await transcripts.getStoredSessionTranscriptInfoAsync(commit.canonicalKey, "agent-a")).toBeUndefined();
		expect(await readFile(canonicalTranscriptPath(agentsDir, "codex"), "utf8")).not.toContain(
			"private canonical alias",
		);
	});

	it("redacts only the deleted conversation range in a shared uploaded file", async () => {
		const { createHash } = await import("node:crypto");
		const removed = `${JSON.stringify({ session_key: "raw-delete", messages: ["private raw evidence"] })}\n`;
		const kept = `${JSON.stringify({ session_key: "raw-keep", messages: ["retained raw evidence"] })}\n`;
		const bytes = Buffer.from(removed + kept);
		await seed("raw-delete", "User: private raw evidence");
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				"INSERT INTO source_import_jobs (id,kind,agent_id,schema_id,adapter_version,state,total,imported) VALUES ('raw-job','import','agent-a','signet-export-v1',1,'completed',2,2)",
			).run();
			db.prepare(
				"INSERT INTO source_import_files (id,job_id,source_id,agent_id,ordinal,name,managed_path,state,storage_state) VALUES ('raw-file','raw-job','raw-source','agent-a',0,'raw.jsonl','raw.jsonl','completed','sealed')",
			).run();
			for (const [id, ordinal, offset, length, key] of [
				["raw-first", 0, 0, Buffer.byteLength(removed), "raw-delete"],
				["raw-second", 1, Buffer.byteLength(removed), Buffer.byteLength(kept), "raw-keep"],
			] as const) {
				db.prepare(
					"INSERT INTO source_import_records (id,job_id,file_id,source_id,agent_id,ordinal,line_number,byte_offset,byte_length,raw_hash,status,canonical_key) VALUES (?,'raw-job','raw-file','raw-source','agent-a',?,?,?,?,?,'imported',?)",
				).run(id, ordinal, ordinal + 1, offset, length, "fixture-hash", key);
			}
			db.prepare(
				"INSERT INTO source_import_chunks (file_id,agent_id,generation,byte_offset,checksum,content) VALUES ('raw-file','agent-a',0,0,?,?)",
			).run(createHash("sha256").update(bytes).digest("hex"), bytes);
		});
		const request = () => removeTranscript("raw-delete");
		expect(await (await request()).json()).toMatchObject({
			status: "pending",
			counts: { uploadedBytes: Buffer.byteLength(removed) },
		});
		expect(await (await request()).json()).toMatchObject({ status: "complete" });
		const chunk = await readOne("SELECT content,checksum FROM source_import_chunks WHERE file_id = 'raw-file'");
		if (!(chunk?.content instanceof Uint8Array)) throw new Error("Missing uploaded bytes");
		const content = Buffer.from(chunk.content);
		expect(content.toString()).not.toContain("private raw evidence");
		expect(content.toString()).toContain(kept);
		expect(content.length).toBe(bytes.length);
		expect(chunk.checksum).toBe(createHash("sha256").update(content).digest("hex"));
	});

	it("resumes canonical byte cleanup after restart and preserves an append between batches", async () => {
		const { canonicalTranscriptPath, appendCanonicalTranscriptTurns } = await import("../../transcripts/store/jsonl");
		const { writeFile, readFile, mkdir } = await import("node:fs/promises");
		const { dirname } = await import("node:path");
		const harness = "delete-batch";
		const path = canonicalTranscriptPath(agentsDir, harness);
		await mkdir(dirname(path), { recursive: true });
		const rows = Array.from({ length: 300 }, (_, index) => ({
			schema: "signet.transcript.v1",
			id: `fixture-${index}`,
			captured_at: "2026-11-17T00:00:00.000Z",
			agent_id: "agent-a",
			harness,
			session_id: index % 100 === 0 ? "bytes-delete" : "bytes-keep",
			session_key: index % 100 === 0 ? "bytes-delete" : "bytes-keep",
			project: "proj-a",
			role: "user",
			source_format: "live",
			source_sha256: "fixture",
			content: "x".repeat(65_000),
			seq: index + 1,
		}));
		await writeFile(
			path,
			rows
				.map((row) => JSON.stringify(row))
				.join("\n")
				.concat("\n"),
		);
		await transcripts.upsertSessionTranscriptAsync("bytes-delete", "User: large", harness, "proj-a", "agent-a");
		const request = () => removeTranscript("bytes-delete");
		const [first] = await Promise.all([
			request(),
			appendCanonicalTranscriptTurns({
				basePath: agentsDir,
				agentId: "agent-a",
				harness,
				sessionKey: "bytes-keep",
				sourceFormat: "live",
				turns: [{ role: "assistant", content: "concurrent append" }],
			}),
		]);
		expect(await first.json()).toMatchObject({ status: "pending" });
		await closeDbAccessor();
		await initTestDbAccessor(join(agentsDir, "memory", "memories.db"));
		await appendCanonicalTranscriptTurns({
			basePath: agentsDir,
			agentId: "agent-a",
			harness,
			sessionKey: "bytes-keep",
			sourceFormat: "live",
			turns: [{ role: "assistant", content: "appended between cleanup batches" }],
		});
		let result: unknown;
		for (let i = 0; i < 10; i++) {
			result = await (await request()).json();
			if (typeof result === "object" && result !== null && "status" in result && result.status === "complete") break;
		}
		expect(result).toMatchObject({
			status: "complete",
			counts: { records: rows.filter((row) => row.session_key === "bytes-delete").length },
		});
		const content = await readFile(path, "utf8");
		expect(content).not.toContain('"session_key":"bytes-delete"');
		expect(content).toContain("appended between cleanup batches");
		expect(content).toContain("concurrent append");
		expect(content.trim().split("\n").length).toBe(rows.filter((row) => row.session_key === "bytes-keep").length + 2);
	});

	it("denies bypass and renew to read-only credentials", async () => {
		const bypass = await teamApp().request("http://localhost/api/sessions/sess-a/bypass?agent_id=agent-a", {
			method: "POST",
			headers: bearer("readonly"),
			body: JSON.stringify({ enabled: true }),
		});
		expect(bypass.status).toBe(403);
		expect(tracker.isSessionBypassed("sess-a", "agent-a")).toBe(false);

		const renew = await teamApp().request("http://localhost/api/sessions/sess-a/renew?agent_id=agent-a", {
			method: "POST",
			headers: bearer("readonly"),
		});
		expect(renew.status).toBe(403);
	});

	it("lets a write-capable credential manage its scoped session", async () => {
		const bypass = await teamApp().request("http://localhost/api/sessions/sess-a/bypass?agent_id=agent-a", {
			method: "POST",
			headers: bearer("agent"),
			body: JSON.stringify({ enabled: true }),
		});
		expect(bypass.status).toBe(200);
		expect(tracker.isSessionBypassed("sess-a", "agent-a")).toBe(true);

		const renew = await teamApp().request("http://localhost/api/sessions/sess-a/renew?agent_id=agent-a", {
			method: "POST",
			headers: bearer("agent"),
		});
		expect(renew.status).toBe(200);
	});

	it("lets a default connector key manage its scoped session", async () => {
		const connector = bearer("agent", { permissions: ["recall", "remember", "documents"] });
		const bypass = await teamApp().request("http://localhost/api/sessions/sess-a/bypass?agent_id=agent-a", {
			method: "POST",
			headers: connector,
			body: JSON.stringify({ enabled: true }),
		});
		expect(bypass.status).toBe(200);
		expect(tracker.isSessionBypassed("sess-a", "agent-a")).toBe(true);

		const renew = await teamApp().request("http://localhost/api/sessions/sess-a/renew?agent_id=agent-a", {
			method: "POST",
			headers: connector,
		});
		expect(renew.status).toBe(200);
	});

	it("denies session controls outside the credential's project", async () => {
		const otherProject = bearer("agent", { scope: { agent: "agent-a", project: "proj-b" } });
		const bypass = await teamApp().request("http://localhost/api/sessions/sess-a/bypass?agent_id=agent-a", {
			method: "POST",
			headers: otherProject,
			body: JSON.stringify({ enabled: true }),
		});
		expect(bypass.status).toBe(403);
		expect(tracker.isSessionBypassed("sess-a", "agent-a")).toBe(false);

		const renew = await teamApp().request("http://localhost/api/sessions/sess-a/renew?agent_id=agent-a", {
			method: "POST",
			headers: otherProject,
		});
		expect(renew.status).toBe(403);

		const sameProject = bearer("agent", { scope: { agent: "agent-a", project: "proj-a" } });
		const allowed = await teamApp().request("http://localhost/api/sessions/sess-a/renew?agent_id=agent-a", {
			method: "POST",
			headers: sameProject,
		});
		expect(allowed.status).toBe(200);
	});

	it("fails closed on project-bound entity context and scopes explicit recall", async () => {
		const now = new Date().toISOString();
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				`INSERT INTO entities (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
				 VALUES ('entity-heron', 'Heron', 'heron', 'project', 'agent-a', 10, ?, ?)`,
			).run(now, now);
			const memory = db.prepare(
				`INSERT INTO memories (id, content, type, agent_id, project, updated_by, created_at, updated_at)
				 VALUES (?, ?, 'fact', 'agent-a', ?, 'test', ?, ?)`,
			);
			memory.run("heron-a", "Heron deploys through the alpha pipeline.", "proj-a", now, now);
			memory.run("heron-b", "Heron deploys through the beta pipeline.", "proj-b", now, now);
			db.prepare("DELETE FROM embedding_index_state").run();
		});
		const { repairFtsAdmissionThroughOwner } = await import("../../embeddings/vectors/projection");
		const { getDbOwnerForAccessor } = await import("../../db/owner/runtime");
		await repairFtsAdmissionThroughOwner(await getDbOwnerForAccessor(getDbAccessor()));
		writeFileSync(
			join(agentsDir, "agent.yaml"),
			"embedding:\n  provider: none\n  promptSubmitTimeoutMs: 10000\nhooks:\n  userPromptSubmit:\n    minScore: 0\nmemory:\n  pipelineV2:\n    reranker:\n      enabled: false\nauth:\n  mode: team\n",
		);
		presence.upsertAgentPresence({ ...sessionFixture("sess-scope"), runtimePath: "plugin", provider: "codex" });
		try {
			const res = await hook(
				teamApp(),
				"user-prompt-submit",
				{
					harness: "codex",
					sessionKey: "sess-scope",
					agentId: "agent-a",
					project: "proj-a",
					runtimePath: "plugin",
					userPrompt: "How does Heron deploy its pipeline?",
				},
				bearer("agent", { scope: { agent: "agent-a", project: "proj-a" } }),
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as { readonly inject: string; readonly engine?: string };
			expect(body.engine).toBe("no-entity");
			expect(body.inject).toBe("");
			const direct = await hook(
				teamApp(),
				"recall",
				{ harness: "codex", query: "Heron pipeline", agentId: "agent-a", project: "proj-a" },
				bearer("agent", { scope: { agent: "agent-a", project: "proj-a" } }),
			);
			expect(direct.status).toBe(200);
			const recalled = await direct.text();
			expect(recalled).toContain("alpha pipeline");
			expect(recalled).not.toContain("beta pipeline");
		} finally {
			writeAuthConfig("team");
		}
	}, 20_000);

	it("denies session lifecycle hooks to read-only credentials", async () => {
		expect(tracker.claimSession("sess-a", "plugin", "agent-a", "codex").ok).toBe(true);
		const readonly = bearer("readonly");
		const hooks = [
			["/api/hooks/session-end", { harness: "codex", sessionKey: "sess-a", agentId: "agent-a", runtimePath: "legacy" }],
			[
				"/api/hooks/session-start",
				{ harness: "codex", sessionKey: "sess-a", agentId: "agent-a", runtimePath: "legacy", claimOnly: true },
			],
			[
				"/api/hooks/user-prompt-submit",
				{ harness: "codex", sessionKey: "sess-a", agentId: "agent-a", runtimePath: "legacy", userPrompt: "hi" },
			],
			["/api/hooks/session-checkpoint-extract", { harness: "codex", sessionKey: "sess-a", runtimePath: "legacy" }],
			["/api/hooks/pre-compaction", { harness: "codex", sessionKey: "sess-a", runtimePath: "legacy" }],
			[
				"/api/hooks/compaction-complete",
				{ harness: "codex", sessionKey: "sess-a", runtimePath: "legacy", summary: "s" },
			],
		] as const;
		for (const [path, body] of hooks) {
			const res = await teamApp().request(`http://localhost${path}`, {
				method: "POST",
				headers: readonly,
				body: JSON.stringify(body),
			});
			expect({ path, status: res.status }).toEqual({ path, status: 403 });
		}
		expect(tracker.claimSession("sess-a", "plugin", "agent-a", "codex").ok).toBe(true);
	});

	it("does not let a hook claim another agent's session", async () => {
		expect(tracker.claimSession("sess-b", "plugin", "agent-b", "codex").ok).toBe(true);
		for (const [path, body] of [
			["/api/hooks/session-checkpoint-extract", { harness: "codex", sessionKey: "sess-b", agentId: "agent-b" }],
			["/api/hooks/pre-compaction", { harness: "codex", sessionKey: "sess-b", agentId: "agent-b" }],
			["/api/hooks/compaction-complete", { harness: "codex", sessionKey: "sess-b", agentId: "agent-b", summary: "s" }],
		] as const) {
			const res = await teamApp().request(`http://localhost${path}`, {
				method: "POST",
				headers: { ...bearer("agent"), "x-signet-runtime-path": "legacy" },
				body: JSON.stringify({ ...body, runtimePath: "legacy" }),
			});
			expect({ path, status: res.status }).toEqual({ path, status: 403 });
		}
		expect(tracker.claimSession("sess-b", "plugin", "agent-b", "codex").ok).toBe(true);
	});

	it("keeps another agent's live session invisible behind a shared key", async () => {
		presence.upsertAgentPresence({
			sessionKey: "sess-b",
			agentId: "agent-b",
			harness: "codex",
			project: "proj-a",
			runtimePath: "plugin",
			provider: "codex",
		});
		expect(tracker.claimSession("sess-b", "plugin", "agent-b", "codex").ok).toBe(true);
		const agentA = bearer("agent");
		const attempts = [
			["/api/hooks/session-start", { claimOnly: true, project: "proj-a" }],
			["/api/hooks/session-checkpoint-extract", { project: "proj-a" }],
			["/api/hooks/compaction-complete", { summary: "s", project: "proj-a" }],
			["/api/cross-agent/presence", { project: "proj-a" }],
		] as const;
		const run = async (sessionKey: string) => {
			const statuses: unknown[] = [];
			for (const [path, body] of attempts) {
				const res = await teamApp().request(`http://localhost${path}`, {
					method: "POST",
					headers: agentA,
					body: JSON.stringify({ harness: "codex", sessionKey, agentId: "agent-a", runtimePath: "legacy", ...body }),
				});
				statuses.push({ path, status: res.status });
			}
			return statuses;
		};
		try {
			expect(await run("sess-b")).toEqual(await run("sess-unknown"));
			expect(presence.getAgentPresenceForSessionAgent("sess-b", "agent-b")).toMatchObject({
				agentId: "agent-b",
				project: "proj-a",
				runtimePath: "plugin",
			});
			expect(tracker.getSessionPath("sess-b", "agent-b")).toBe("plugin");
			expect(presence.getAgentPresenceForSessionAgent("sess-b", "agent-a")?.agentId).toBe("agent-a");
		} finally {
			tracker.releaseSession("sess-b", "agent-a");
			tracker.releaseSession("sess-unknown", "agent-a");
		}
	});

	it("attributes a compaction summary to cwd only when no project is given", async () => {
		const unrestricted = bearer("agent");
		const projectA = bearer("agent", { scope: { agent: "agent-a", project: "proj-a" } });
		await seed("cwd-stored", "User: scoped evidence");
		await seed("cwd-elsewhere", "User: scoped evidence");
		await transcripts.upsertSessionTranscriptAsync("cwd-unassigned", "User: evidence", "codex", null, "agent-a");
		const cases = [
			{ key: "cwd-only", body: { cwd: "/work/repo" }, headers: unrestricted, status: 200, project: "/work/repo" },
			{
				key: "cwd-and-project",
				body: { cwd: "/work/repo", project: "/work/named" },
				headers: unrestricted,
				status: 200,
				project: "/work/named",
			},
			{ key: "cwd-stored", body: { cwd: "proj-a/sub" }, headers: unrestricted, status: 200, project: "proj-a" },
			{ key: "cwd-allowed", body: { cwd: "proj-a" }, headers: projectA, status: 200, project: "proj-a" },
			{ key: "cwd-elsewhere", body: { cwd: "/work/other" }, headers: unrestricted, status: 200, project: "proj-a" },
			{ key: "cwd-unassigned", body: { cwd: "/work/repo" }, headers: unrestricted, status: 200, project: "/work/repo" },
			{ key: "cwd-outside", body: { cwd: "proj-b" }, headers: projectA, status: 200, project: "proj-a" },
			{ key: "cwd-temporary", body: { cwd: "/tmp/checkout" }, headers: unrestricted, status: 200, project: null },
			{
				key: "cwd-through-temporary",
				body: { cwd: "/tmp/../work/repo" },
				headers: unrestricted,
				status: 200,
				project: "/work/repo",
			},
			{ key: "cwd-temporary-root", body: { cwd: "/tmp" }, headers: unrestricted, status: 200, project: null },
			{
				key: "cwd-temporary-indirect",
				body: { cwd: "/var/../tmp/checkout" },
				headers: unrestricted,
				status: 200,
				project: null,
			},
			{ key: "project-denied", body: { project: "proj-b" }, headers: projectA, status: 403, project: null },
		] as const;
		for (const { key, body, headers, status, project } of cases) {
			const response = await hook(
				teamApp(),
				"compaction-complete",
				{ harness: "codex", sessionKey: key, agentId: "agent-a", runtimePath: "legacy", summary: `s ${key}`, ...body },
				headers,
			);
			expect({ key, status: response.status }).toEqual({ key, status });
			const saved = await readAll("SELECT DISTINCT project FROM session_summaries WHERE session_key = ?", key);
			expect({ key, saved }).toEqual({ key, saved: status === 200 ? [{ project }] : [] });
			const artifacts = await readAll(
				"SELECT DISTINCT project FROM memory_artifacts WHERE session_key = ? AND source_kind = 'compaction'",
				key,
			);
			expect({ key, artifacts }).toEqual({ key, artifacts: status === 200 ? [{ project }] : [] });
			tracker.releaseSession(key, "agent-a");
		}
	});

	it("prefers the live session project over cwd in local mode", async () => {
		writeAuthConfig("local");
		state.reloadAuthState(agentsDir);
		try {
			const app = new appFactory();
			app.use("*", async (c, next) => {
				c.set("principal", localPrincipal());
				c.set("author", { userId: null, credential: "local" });
				await next();
			});
			registerHooksRoutes(app);
			const cases = [
				{ key: "local-live", live: "/work/a", project: "/work/a" },
				{ key: "local-live-temporary", live: "/tmp/checkout", project: null },
				{ key: "local-no-session", live: null, project: "/work/b" },
				{ key: "12345678-1234:1234:1234-123456789abc", live: "/work/c", project: "/work/a" },
			];
			const canonicalKey = "12345678-1234-1234-1234-123456789abc";
			await transcripts.upsertSessionTranscriptAsync(canonicalKey, "User: evidence", "codex", "/work/a", "agent-a");
			for (const { key, live, project } of cases) {
				if (live) presence.upsertAgentPresence({ ...sessionFixture(key), project: live, runtimePath: "legacy" });
				const body = {
					harness: "codex",
					sessionKey: key,
					agentId: "agent-a",
					runtimePath: "legacy",
					cwd: "/work/b",
					summary: `s ${key}`,
				};
				const response = await hook(app, "compaction-complete", body, { "content-type": "application/json" });
				expect({ key, status: response.status }).toEqual({ key, status: 200 });
				const saved = await readAll("SELECT project FROM memories WHERE content = ?", body.summary);
				expect({ key, saved }).toEqual({ key, saved: [{ project }] });
				tracker.releaseSession(key, "agent-a");
			}
		} finally {
			writeAuthConfig("team");
			state.reloadAuthState(agentsDir);
		}
	});

	it("keeps the only project of an organization credential over cwd", async () => {
		const claims = { sub: "api-key:test", scope: { agent: "agent-a" }, role: "agent" as const, iat: 0, exp: 9_000 };
		const principal = { ...legacyPrincipal(claims), allowedProjects: ["proj-a"] };
		bindPrincipalAccess(principal, {
			agentModel: "single",
			personalAgentsSelfService: false,
			organizationAgentId: "agent-a",
			personalAgentId: null,
			defaultReadAgentId: "agent-a",
			agents: [{ id: "agent-a", kind: "legacy", owner_user_id: null, owner_group_id: null, archived_at: null }],
		});
		await getDbAccessor().withWriteTxAsync((db) =>
			db
				.prepare(
					"INSERT INTO api_keys(id,prefix,name,key_hash,created_at,legacy,agent_id,role) VALUES(?1,?1,?1,'hash','2026-01-01T00:00:00.000Z',1,'agent-a','agent')",
				)
				.run(principal.credential.id),
		);
		const app = new appFactory();
		app.use("*", async (c, next) => {
			c.set("principal", principal);
			c.set("organization", true);
			c.set("author", legacyAuthor(principal));
			c.set("auth", { authenticated: true, claims });
			await next();
		});
		registerHooksRoutes(app);
		const body = {
			harness: "codex",
			agentId: "agent-a",
			cwd: "/work/outside",
			summary: "keyless organization summary",
		};
		const response = await hook(app, "compaction-complete", body, { "content-type": "application/json" });
		expect(response.status).toBe(200);
		expect(await readAll("SELECT project FROM memories WHERE content = ?", body.summary)).toEqual([
			{ project: "proj-a" },
		]);
	});

	it("does not let a credential move a session into its project", async () => {
		const otherProject = bearer("agent", { scope: { agent: "agent-a", project: "proj-b" } });
		const attempts = [
			["/api/hooks/session-start", { claimOnly: true, project: "proj-b" }],
			["/api/hooks/compaction-complete", { summary: "s", project: "proj-b" }],
			["/api/cross-agent/presence", { project: "proj-b" }],
		] as const;
		for (const [path, body] of attempts) {
			const res = await teamApp().request(`http://localhost${path}`, {
				method: "POST",
				headers: otherProject,
				body: JSON.stringify({
					harness: "codex",
					sessionKey: "sess-a",
					agentId: "agent-a",
					runtimePath: "legacy",
					...body,
				}),
			});
			expect({ path, status: res.status }).toEqual({ path, status: 403 });
		}
		expect(presence.getAgentPresenceForSessionAgent("sess-a", "agent-a")?.project).toBe("proj-a");
		const bypass = await teamApp().request("http://localhost/api/sessions/sess-a/bypass?agent_id=agent-a", {
			method: "POST",
			headers: otherProject,
			body: JSON.stringify({ enabled: true }),
		});
		expect(bypass.status).toBe(403);
		expect(tracker.claimSession("sess-a", "plugin", "agent-a", "codex").ok).toBe(true);
	});

	it("does not let transcript hooks move a transcript out of the credential's project", async () => {
		await seed("sess-a", "User: scoped evidence");
		const projectA = bearer("agent", { scope: { agent: "agent-a", project: "proj-a" } });
		for (const [name, body] of [
			["session-end", { cwd: "proj-b", lastAssistantMessage: "moved reply" }],
			["stop", { cwd: "proj-b", lastAssistantMessage: "moved reply" }],
			["user-prompt-submit", { project: "proj-b", userPrompt: "moved reply" }],
		] as const) {
			const res = await hook(
				teamApp(),
				name,
				{ harness: "codex", sessionKey: "sess-a", agentId: "agent-a", runtimePath: "plugin", ...body },
				projectA,
			);
			expect({ name, status: res.status }).toEqual({ name, status: 403 });
		}
		const row = await readOne(
			`SELECT project, ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE session_key = ? AND agent_id = ?`,
			"sess-a",
			"agent-a",
		);
		expect(row).toEqual({ project: "proj-a", content: "User: scoped evidence" });
	});

	it("does not let transcript hooks retag a stored transcript from another project", async () => {
		await transcripts.upsertSessionTranscriptAsync("sess-a", "User: other project", "codex", "proj-b", "agent-a");
		const projectA = bearer("agent", { scope: { agent: "agent-a", project: "proj-a" } });
		for (const [name, body] of [
			["session-end", { lastAssistantMessage: "retag reply" }],
			["session-end", { cwd: "proj-a", lastAssistantMessage: "retag reply" }],
			["stop", { cwd: "proj-a", lastAssistantMessage: "retag reply" }],
			["user-prompt-submit", { project: "proj-a", userPrompt: "retag reply" }],
		] as const) {
			const res = await hook(
				teamApp(),
				name,
				{ harness: "codex", sessionKey: "sess-a", agentId: "agent-a", runtimePath: "plugin", ...body },
				projectA,
			);
			expect({ name, body, status: res.status }).toEqual({ name, body, status: 403 });
		}
		const row = await readOne(
			`SELECT project, ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE session_key = ? AND agent_id = ?`,
			"sess-a",
			"agent-a",
		);
		expect(row).toEqual({ project: "proj-b", content: "User: other project" });
	});

	it("rejects a project-scoped session end when the stored transcript cannot be read", async () => {
		await seed("sess-a", "User: scoped evidence");
		const failedRead = spyOn(transcripts, "readStoredSessionScopesAsync").mockRejectedValueOnce(
			new Error("transcript read failed"),
		);
		try {
			const res = await hook(
				teamApp(),
				"session-end",
				{
					harness: "codex",
					sessionKey: "sess-a",
					agentId: "agent-a",
					runtimePath: "plugin",
					lastAssistantMessage: "unchecked reply",
				},
				bearer("agent", { scope: { agent: "agent-a", project: "proj-a" } }),
			);
			expect(res.status).toBe(500);
			expect(failedRead).toHaveBeenCalledTimes(1);
		} finally {
			failedRead.mockRestore();
		}
		const row = await readOne(
			`SELECT project, ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE session_key = ? AND agent_id = ?`,
			"sess-a",
			"agent-a",
		);
		expect(row).toEqual({ project: "proj-a", content: "User: scoped evidence" });
	});

	it("requires a recorded project before a project-limited credential controls a claim-only session", async () => {
		const projectB = bearer("agent", { scope: { agent: "agent-a", project: "proj-b" } });
		const projectA = bearer("agent", { scope: { agent: "agent-a", project: "proj-a" } });
		expect(tracker.claimSession("orphan", "plugin", "agent-a", "codex").ok).toBe(true);
		expect(tracker.claimSession("recorded", "plugin", "agent-a", "codex").ok).toBe(true);
		await seed("recorded", "user: hi");
		try {
			const request = (path: string, headers: Record<string, string>, body: unknown) =>
				teamApp().request(`http://localhost${path}`, { method: "POST", headers, body: JSON.stringify(body) });

			for (const key of ["orphan", "recorded"]) {
				expect(
					(await request(`/api/sessions/${key}/bypass?agent_id=agent-a`, projectB, { enabled: true })).status,
				).toBe(403);
				expect((await request(`/api/sessions/${key}/renew?agent_id=agent-a`, projectB, {})).status).toBe(403);
				const start = await request("/api/hooks/session-start", projectB, {
					harness: "codex",
					sessionKey: key,
					agentId: "agent-a",
					runtimePath: "plugin",
					claimOnly: true,
					project: "proj-b",
				});
				expect(start.status).toBe(403);
				expect(presence.getAgentPresenceForSessionAgent(key, "agent-a")).toBeNull();
			}

			expect((await request("/api/sessions/recorded/renew?agent_id=agent-a", projectA, {})).status).toBe(200);
		} finally {
			tracker.releaseSession("orphan", "agent-a");
			tracker.releaseSession("recorded", "agent-a");
		}
	});

	it("keeps an expired session in its recorded project", async () => {
		await seed("expired", "user: hi");
		const res = await hook(
			teamApp(),
			"session-start",
			{
				harness: "codex",
				sessionKey: "expired",
				agentId: "agent-a",
				runtimePath: "plugin",
				claimOnly: true,
				project: "proj-b",
			},
			bearer("agent", { scope: { agent: "agent-a", project: "proj-b" } }),
		);
		expect(res.status).toBe(403);
		expect(presence.getAgentPresenceForSessionAgent("expired", "agent-a")).toBeNull();
		expect(tracker.hasSession("expired", "agent-a")).toBe(false);
	});

	it("lets each agent use its own claim on a shared session key", async () => {
		expect(tracker.claimSession("shared", "plugin", "agent-a", "codex").ok).toBe(true);
		expect(tracker.claimSession("shared", "plugin", "agent-b", "codex").ok).toBe(true);
		try {
			const res = await teamApp().request("http://localhost/api/sessions/shared/renew?agent_id=agent-a", {
				method: "POST",
				headers: bearer("agent"),
				body: "{}",
			});
			expect(res.status).toBe(200);
		} finally {
			tracker.releaseSession("shared", "agent-a");
			tracker.releaseSession("shared", "agent-b");
		}
	});

	it("keeps local-mode hook project handling unchanged", async () => {
		await seed("golden-local", "User: golden evidence");
		writeAuthConfig("local");
		state.reloadAuthState(agentsDir);
		try {
			const app = new appFactory();
			app.use("*", createAuthMiddleware(state.authConfig, state.authSecret));
			app.use("*", async (c, next) => {
				c.set("author", { userId: null, credential: "local" });
				await next();
			});
			registerHooksRoutes(app);
			const local = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
			const replies: unknown[] = [];
			for (const [name, body] of [
				["stop", { cwd: "proj-b", lastAssistantMessage: "golden other" }],
				["stop", { cwd: "proj-a/sub", lastAssistantMessage: "golden sub" }],
				["skill-invocation", { cwd: "proj-b", skillName: "golden" }],
				["pre-compaction", { project: "proj-b" }],
			] as const) {
				const res = await app.request(
					`http://localhost/api/hooks/${name}`,
					{
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							harness: "codex",
							sessionKey: "golden-local",
							agentId: "agent-a",
							runtimePath: "plugin",
							...body,
						}),
					},
					local,
				);
				const json = await res.json();
				replies.push({ name, status: res.status, recorded: json.recorded });
			}
			expect(replies).toEqual([
				{ name: "stop", status: 200, recorded: true },
				{ name: "stop", status: 200, recorded: true },
				{ name: "skill-invocation", status: 200, recorded: true },
				{ name: "pre-compaction", status: 200, recorded: undefined },
			]);
			expect(
				await readOne(
					`SELECT project, ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE session_key = ? AND agent_id = ?`,
					"golden-local",
					"agent-a",
				),
			).toEqual({
				project: "proj-a/sub",
				content: "User: golden evidence\nAssistant: golden other\nAssistant: golden sub",
			});
		} finally {
			writeAuthConfig("team");
			state.reloadAuthState(agentsDir);
		}
	});

	for (const hook of ["session-checkpoint-extract", "pre-compaction"]) {
		for (const inline of [false, true]) {
			it(`${hook} captures every uploaded UTF-8 byte (${inline ? "inline" : "file"}) without ending the session`, async () => {
				const { NodeTransport, resolveTarget } = await import("../../../../../libs/sdk/src/node");
				const { runTranscriptCaptureOnce } = await import("../../transcripts/capture/worker");
				const sessionKey = `upload-${hook}-${inline}`;
				const transcript = `User: ${"é".repeat(2 * 1024 * 1024)}\nAssistant: complete\n`;
				const file = join(agentsDir, `${sessionKey}.txt`);
				writeFileSync(file, transcript);
				const app = teamApp();
				const server = Bun.serve({
					hostname: "127.0.0.1",
					port: 0,
					fetch: (req) => (req.method === "HEAD" ? new Response(null) : app.fetch(req)),
				});
				try {
					await fetch(server.url, { method: "HEAD" });
					const target = await resolveTarget({
						flagUrl: server.url.origin,
						flagKey: bearer("agent").authorization.slice(7),
						env: { HOME: agentsDir },
					});
					const transport = new NodeTransport(target, { env: { HOME: agentsDir }, retries: 0, timeoutMs: 60_000 });
					const result = await transport.request<Record<string, unknown>>("POST", `/api/hooks/${hook}`, {
						body: {
							harness: "openclaw",
							agentId: "agent-a",
							sessionKey,
							project: "proj-a",
							runtimePath: "plugin",
							...(inline ? { transcript } : { transcriptPath: file }),
						},
					});
					expect(result.transcriptCaptureJobId).toBeString();
					const { readHookUploadTranscript } = await import("../../transcripts/capture/hook-uploads");
					const admitted = await readOne(
						"SELECT id FROM hook_transcript_uploads WHERE agent_id = 'agent-a' AND session_key = ?",
						[sessionKey],
					);
					if (typeof admitted?.id !== "string" || typeof result.transcriptCaptureJobId !== "string")
						throw new Error("Missing upload capture identity");
					const uploaded = await readHookUploadTranscript("agent-a", result.transcriptCaptureJobId, admitted.id);
					expect(uploaded.sizeBytes).toBe(Buffer.byteLength(transcript, "utf8"));
					expect(createHash("sha256").update(uploaded.raw).digest("hex")).toBe(
						createHash("sha256").update(transcript).digest("hex"),
					);
					for (let i = 0; i < 10; i++) {
						if (!(await runTranscriptCaptureOnce(getDbAccessor(), agentsDir))) break;
					}
					const stored = await transcripts.getStoredSessionTranscriptInfoAsync(sessionKey, "agent-a");
					expect(stored).toBeDefined();
					expect(
						createHash("sha256")
							.update(stored?.content ?? "")
							.digest("hex"),
					).toBe(createHash("sha256").update(transcript.trim()).digest("hex"));
					expect(stored?.completedAt).toBeNull();
					expect(stored?.project).toBe("proj-a");
					expect(await transcripts.getStoredSessionTranscriptInfoAsync(sessionKey, "agent-b")).toBeUndefined();
					const rows = await readAll(
						"SELECT id FROM hook_transcript_receipts WHERE agent_id = 'agent-a' AND session_key = ?",
						[sessionKey],
					);
					const uploadId = rows[0]?.id;
					expect(uploadId).toBeString();
					const replay = await app.request(`http://localhost/api/hooks/${hook}`, {
						method: "POST",
						headers: bearer("agent"),
						body: JSON.stringify({
							harness: "openclaw",
							agentId: "agent-a",
							sessionKey,
							transcriptUpload: { uploadId },
						}),
					});
					expect(replay.status).toBe(200);
					expect(await replay.json()).toMatchObject({
						transcriptCaptureJobId: result.transcriptCaptureJobId,
					});
					const mixed = await app.request(`http://localhost/api/hooks/${hook}`, {
						method: "POST",
						headers: bearer("agent"),
						body: JSON.stringify({
							harness: "openclaw",
							agentId: "agent-a",
							sessionKey,
							transcriptUpload: { uploadId },
							transcript: "ambiguous",
						}),
					});
					expect(mixed.status).toBe(400);
					for (const scope of [
						{ agentId: "agent-b", sessionKey },
						{ agentId: "agent-a", sessionKey: "wrong-session" },
						{ agentId: "agent-a", sessionKey, harness: "codex" },
					]) {
						const denied = await app.request(`http://localhost/api/hooks/${hook}`, {
							method: "POST",
							headers: bearer("agent"),
							body: JSON.stringify({ harness: "openclaw", ...scope, transcriptUpload: { uploadId } }),
						});
						expect([403, 404]).toContain(denied.status);
					}
				} finally {
					await server.stop();
				}
			}, 60_000);
		}
	}

	const uploadOperations: readonly (readonly [
		string,
		"handleSessionEnd" | "handleCheckpointExtract" | "handlePreCompaction",
	])[] = [
		["session-end", "handleSessionEnd"],
		["session-checkpoint-extract", "handleCheckpointExtract"],
		["pre-compaction", "handlePreCompaction"],
	];
	for (const [hook, operation] of uploadOperations) {
		it(`${hook} distinguishes invalid upload input from an internal TypeError`, async () => {
			const hooks = await import("../hooks/hooks");
			const failure = spyOn(hooks, operation).mockRejectedValue(new TypeError("private internal failure"));
			try {
				const app = teamApp();
				const body = { harness: "openclaw", agentId: "agent-a", sessionKey: `internal-${hook}` };
				const invalid = await app.request(`http://localhost/api/hooks/${hook}`, {
					method: "POST",
					headers: bearer("agent"),
					body: JSON.stringify({ ...body, transcriptUpload: "invalid" }),
				});
				expect(invalid.status).toBe(400);
				const internal = await app.request(`http://localhost/api/hooks/${hook}`, {
					method: "POST",
					headers: bearer("agent"),
					body: JSON.stringify(body),
				});
				expect(internal.status).toBe(500);
				expect(await internal.json()).toEqual({ error: "Hook execution failed" });
			} finally {
				failure.mockRestore();
			}
		});
	}

	it("still reads the session list with a read-only credential", async () => {
		const list = await teamApp().request("http://localhost/api/sessions?agent_id=agent-a", {
			headers: bearer("readonly"),
		});
		expect(list.status).toBe(200);
	});
});
