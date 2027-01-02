import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import { createConcurrencyAdmission } from "../../runtime/concurrency/admission";
import { legacyPrincipal } from "../../auth/principal";
import { setFtsIndexIncomplete } from "../../db/integrity/fts-index-state";
import {
	__setPromptSubmitAdmissionForTests,
	__setStopAdmissionForTests,
	createPromptSubmitAdmission,
	preferHookRecallCause,
} from "../routes/hooks-routes";
import { claimRecallItemsAsync } from "../../recall/context/session-recall-dedupe";
import { localTestReadScope } from "../../recall/scope/test-support/local-read-scope";
import {
	clearSessionStartDedupe,
	hasSessionStartDedupe,
	markSessionStartDedupe,
	recallSessionKey,
} from "../../sessions/start-state";
import * as contentClient from "../../transcripts/content/client";
import type { ContentComputeRequest, ContentComputeResult } from "../../transcripts/content/compute";
import * as capture from "../../transcripts/capture/worker";
import { TranscriptCapturePressureError } from "../../transcripts/capture/queue";
import { transcriptTextSql } from "../../transcripts/store/transcript-reader";
import { logger } from "../../runtime/logging/logger";
import * as skillScans from "../../transcripts/capture/skill-transcript-scan";
import { listAgentPresenceForSession, upsertAgentPresence } from "../../agents/cross-agent/messages";
import { runTranscriptCaptureOnce } from "../../transcripts/capture/worker";
import { resetSessionEndTelemetry } from "../../sessions/end-state";
import { createTelemetryCollector, setActiveTelemetry } from "../../telemetry/usage/telemetry";

let app: Hono;
let captureWorker: import("../../transcripts/capture/worker").TranscriptCaptureWorkerHandle | undefined;
let dir = "";
let sources = "";
let prev: string | undefined;
let closeDbAccessor: (() => Promise<void>) | undefined;
let getDbAccessor: (() => import("../../db/owner/accessor").DbAccessor) | undefined;
let bypassSession: ((sessionKey: string, opts?: { readonly allowUnknown?: boolean }) => boolean) | undefined;
let releaseSession: ((sessionKey: string) => void) | undefined;
let getSessionPath: ((sessionKey: string) => "plugin" | "legacy" | undefined) | undefined;
let getEndedSession: ((sessionKey: string) => { readonly runtimePath?: "plugin" | "legacy" } | undefined) | undefined;

function skillTranscript(sessionId: string, toolUseId: string, skillName: string): string {
	return [
		JSON.stringify({
			sessionId,
			timestamp: "2024-01-01T00:00:00.000Z",
			cwd: "/tmp/project",
			message: { content: [{ type: "tool_use", name: "Skill", id: toolUseId, input: { skill: skillName } }] },
		}),
		JSON.stringify({
			sessionId,
			timestamp: "2024-01-01T00:00:01.000Z",
			cwd: "/tmp/project",
			message: { content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: false }] },
		}),
	].join("\n");
}

function readSkillInvocation(toolUseId: string): { agent_id: string } | undefined {
	return (
		getSyncDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT agent_id FROM skill_invocations WHERE tool_use_id = ?").get(toolUseId) as {
					agent_id: string;
				} | null,
		) ?? undefined
	);
}

async function waitForSkillInvocation(toolUseId: string): Promise<{ agent_id: string } | undefined> {
	const until = Date.now() + 5_000;
	while (Date.now() < until) {
		const row = readSkillInvocation(toolUseId);
		if (row) return row;
		await Bun.sleep(10);
	}
	return readSkillInvocation(toolUseId);
}

describe("/api/hooks/recall", () => {
	beforeAll(async () => {
		prev = process.env.SIGNET_PATH;
		dir = mkdtempSync(join(tmpdir(), "signet-hooks-recall-"));
		sources = mkdtempSync(join(tmpdir(), "signet-hooks-recall-sources-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		writeFileSync(
			join(dir, "agent.yaml"),
			`embedding:
  provider: none
search:
  rehearsal_enabled: false
memory:
  pipelineV2:
    enabled: false
`,
		);
		process.env.SIGNET_PATH = dir;

		const dbAccessor = await import("../../db/owner/accessor");
		await initTestDbAccessor(join(dir, "memory", "memories.db"));
		closeDbAccessor = dbAccessor.closeDbAccessor;
		getDbAccessor = () => dbAccessor.getDbAccessor();
		captureWorker = await (await import("../../transcripts/capture/worker")).startTranscriptCaptureWorker(
			dbAccessor.getDbAccessor(),
			dir,
			() => [dir],
		);
		const tracker = await import("../../sessions/tracker");
		bypassSession = tracker.bypassSession;
		releaseSession = tracker.releaseSession;
		getSessionPath = tracker.getSessionPath;
		getEndedSession = tracker.getEndedSession;

		const daemon = await import("../../daemon");
		app = daemon.app;
	});

	afterAll(async () => {
		await new Promise((resolve) => setTimeout(resolve, 50));
		if (prev === undefined) {
			Reflect.deleteProperty(process.env as Record<string, string | undefined>, "SIGNET_PATH");
		} else {
			process.env.SIGNET_PATH = prev;
		}
		await captureWorker?.stop();
		await closeDbAccessor?.();
		await (await import("../../inference/embeddings/native")).shutdownNativeProvider();
		await (await import("../../inference/rerank/native")).shutdownNativeReranker();
		try {
			rmSync(dir, { recursive: true, force: true });
			rmSync(sources, { recursive: true, force: true });
		} catch {}
	});

	it("returns 200 on valid recall request", async () => {
		bypassSession?.("valid-recall-fast", { allowUnknown: true });
		const resp = await app.request("/api/hooks/recall", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				harness: "openclaw",
				query: "test query",
				limit: 5,
				sessionKey: "valid-recall-fast",
			}),
		});
		expect(resp.status).toBe(200);
		const body = await resp.json();
		expect(body.error).not.toBe("Hook execution failed");
		expect(body.meta?.noHits).toBeTrue();
		expect(body.memories).toEqual(body.results);
		expect(body.count).toBe(body.results.length);
		expect(body.message).toBe("No matching memories found.");
	});

	it("advances the session-start recall epoch after compaction", async () => {
		const sessionKey = `compaction-recall-${crypto.randomUUID()}`;
		const harness = "openclaw";
		const cwd = "/tmp/project";
		const sessionRecallKey = recallSessionKey({ harness, sessionKey });
		if (sessionRecallKey === null) throw new Error("expected a durable recall key");
		markSessionStartDedupe({ harness, cwd, sessionKey, agentId: "default" });
		expect(hasSessionStartDedupe({ harness, cwd, sessionKey, agentId: "default" })).toBeTrue();

		try {
			const first = await claimRecallItemsAsync({
				sessionKey: sessionRecallKey,
				agentId: "default",
				readScope: localTestReadScope("default"),
				surface: "test",
				mode: "automatic",
				items: [{ id: "compaction-recall-memory" }],
			});
			expect(first.items).toHaveLength(1);

			const response = await app.request("/api/hooks/compaction-complete", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-signet-runtime-path": "plugin",
				},
				body: JSON.stringify({ harness, cwd, sessionKey, summary: "compaction summary" }),
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ success: true, contextEpoch: 1, dedupeDegraded: false });
			expect(hasSessionStartDedupe({ harness, cwd, sessionKey, agentId: "default" })).toBeFalse();

			const second = await claimRecallItemsAsync({
				sessionKey: sessionRecallKey,
				agentId: "default",
				readScope: localTestReadScope("default"),
				surface: "test",
				mode: "automatic",
				items: [{ id: "compaction-recall-memory" }],
			});
			expect(second.items).toHaveLength(1);
		} finally {
			clearSessionStartDedupe({ harness, cwd, sessionKey, agentId: "default" });
			releaseSession?.(sessionKey);
		}
	});

	it("delivers prompt recall again after compaction", async () => {
		const sessionKey = `compaction-prompt-${crypto.randomUUID()}`;
		const harness = "openclaw";
		const now = new Date().toISOString();
		const config = readFileSync(join(dir, "agent.yaml"), "utf8");
		await getDbAccessor?.().withWriteTxAsync((db) => {
			db.prepare(
				`INSERT INTO entities (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES ('entity-kestrel', 'Kestrel', 'kestrel', 'project', 'default', 10, 1, ?, ?)`,
			).run(now, now);
			db.prepare(
				`INSERT INTO memories (id, content, type, agent_id, updated_by, created_at, updated_at)
				 VALUES ('kestrel-deploy', 'Kestrel deploys through the canary pipeline.', 'fact', 'default', 'test', ?, ?)`,
			).run(now, now);
		});
		writeFileSync(
			join(dir, "agent.yaml"),
			`${config}hooks:\n  userPromptSubmit:\n    minScore: 0\n`.replace(
				"embedding:\n  provider: none\n",
				"embedding:\n  provider: none\n  promptSubmitTimeoutMs: 10000\n",
			),
		);
		const hook = async (route: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
			const response = await app.request(`/api/hooks/${route}`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "x-signet-runtime-path": "plugin" },
				body: JSON.stringify({ harness, sessionKey, ...body }),
			});
			expect(response.status).toBe(200);
			return (await response.json()) as Record<string, unknown>;
		};
		const prompt = { userPrompt: "How does Kestrel deploy its pipeline?" };
		try {
			expect(await hook("user-prompt-submit", prompt)).toMatchObject({ engine: "entity-recall", memoryCount: 1 });
			expect(await hook("user-prompt-submit", prompt)).toMatchObject({ engine: "deduped", memoryCount: 0 });
			expect(await hook("compaction-complete", { summary: "compaction summary" })).toMatchObject({
				success: true,
				contextEpoch: 1,
			});
			expect(await hook("user-prompt-submit", prompt)).toMatchObject({ engine: "entity-recall", memoryCount: 1 });
		} finally {
			writeFileSync(join(dir, "agent.yaml"), config);
			releaseSession?.(sessionKey);
		}
	}, 30_000);

	it("shares one delivery ledger between hook recall and prompt recall", async () => {
		const sessionKey = `shared-ledger-${crypto.randomUUID()}`;
		const harness = "openclaw";
		const now = new Date().toISOString();
		const config = readFileSync(join(dir, "agent.yaml"), "utf8");
		await getDbAccessor?.().withWriteTxAsync((db) => {
			db.prepare(
				`INSERT OR IGNORE INTO entities (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES ('entity-osprey', 'Osprey', 'osprey', 'project', 'default', 10, 1, ?, ?)`,
			).run(now, now);
			db.prepare(
				`INSERT OR IGNORE INTO memories (id, content, type, agent_id, updated_by, created_at, updated_at)
				 VALUES ('osprey-deploy', 'Osprey deploys through the blue pipeline.', 'fact', 'default', 'test', ?, ?)`,
			).run(now, now);
		});
		writeFileSync(
			join(dir, "agent.yaml"),
			`${config}hooks:\n  userPromptSubmit:\n    minScore: 0\n`.replace(
				"embedding:\n  provider: none\n",
				"embedding:\n  provider: none\n  promptSubmitTimeoutMs: 10000\n",
			),
		);
		const hook = async (route: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
			const response = await app.request(`/api/hooks/${route}`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "x-signet-runtime-path": "plugin" },
				body: JSON.stringify({ harness, sessionKey, ...body }),
			});
			expect(response.status).toBe(200);
			return (await response.json()) as Record<string, unknown>;
		};
		try {
			const recalled = await hook("recall", { query: "Osprey deploys pipeline", limit: 5 });
			expect(JSON.stringify(recalled.results)).toContain("osprey-deploy");
			expect(await hook("user-prompt-submit", { userPrompt: "How does Osprey deploy its pipeline?" })).toMatchObject({
				engine: "deduped",
				memoryCount: 0,
			});
		} finally {
			writeFileSync(join(dir, "agent.yaml"), config);
			releaseSession?.(sessionKey);
		}
	}, 30_000);

	it("delivers a fresh memory ranked below ones the session already received", async () => {
		const sessionKey = `falcon-${crypto.randomUUID()}`;
		const now = new Date().toISOString();
		const config = readFileSync(join(dir, "agent.yaml"), "utf8");
		await getDbAccessor?.().withWriteTxAsync((db) => {
			db.prepare(
				`INSERT OR IGNORE INTO entities (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES ('entity-falcon', 'Falcon', 'falcon', 'project', 'default', 10, 1, ?, ?)`,
			).run(now, now);
			const memory = db.prepare(
				`INSERT OR IGNORE INTO memories (id, content, type, agent_id, updated_by, created_at, updated_at)
				 VALUES (?, ?, 'fact', 'default', 'test', ?, ?)`,
			);
			const event = db.prepare(
				`INSERT INTO session_recall_events (session_key, agent_id, context_epoch, item_kind, item_id, surface, mode)
				 VALUES (?, 'default', 0, 'memory', ?, 'api.hooks.user-prompt-submit', 'automatic')`,
			);
			for (let i = 0; i < 15; i++) {
				memory.run(
					`falcon-${i}`,
					`Falcon deploy pipeline step ${i}: Falcon deploys its pipeline in stage ${i}.`,
					now,
					now,
				);
				event.run(`${sessionKey}\0openclaw`, `falcon-${i}`);
			}
			for (let i = 0; i < 250; i++) event.run(`${sessionKey}\0openclaw`, `unrelated-${i}`);
			db.prepare(
				"UPDATE session_recall_events SET created_at = datetime('now', '+1 hour') WHERE item_id LIKE 'unrelated-%'",
			).run();
			memory.run(
				"falcon-fresh",
				"A long note about lunch, weather, and travel plans also says the Falcon deploy pipeline exists.",
				now,
				now,
			);
		});
		writeFileSync(
			join(dir, "agent.yaml"),
			`${config}hooks:\n  userPromptSubmit:\n    minScore: 0\n    recallLimit: 10\n`.replace(
				"embedding:\n  provider: none\n",
				"embedding:\n  provider: none\n  promptSubmitTimeoutMs: 10000\n",
			),
		);
		try {
			const response = await app.request("/api/hooks/user-prompt-submit", {
				method: "POST",
				headers: { "Content-Type": "application/json", "x-signet-runtime-path": "plugin" },
				body: JSON.stringify({ harness: "openclaw", sessionKey, userPrompt: "How does Falcon deploy its pipeline?" }),
			});
			expect(response.status).toBe(200);
			const body = (await response.json()) as { engine?: string; inject?: string };
			expect(body.engine).toBe("entity-recall");
			expect(body.inject).toContain("(falcon-fresh)");
		} finally {
			writeFileSync(join(dir, "agent.yaml"), config);
			releaseSession?.(sessionKey);
		}
	}, 30_000);

	it("labels partial FTS recall separately from provider outages", async () => {
		setFtsIndexIncomplete(true);
		try {
			const resp = await app.request("/api/hooks/recall", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ harness: "openclaw", query: "partial index", limit: 5 }),
			});

			expect(resp.status).toBe(200);
			expect(resp.headers.get("x-signet-operation-degraded")).toBe("1");
			expect(resp.headers.get("x-signet-operation-cause")).toBe("fts_index_incomplete");
		} finally {
			setFtsIndexIncomplete(false);
		}
	});

	it("keeps provider_unavailable when FTS and provider degradation coexist", () => {
		expect(preferHookRecallCause("fts_index_incomplete", "provider_unavailable")).toBe("provider_unavailable");
		expect(preferHookRecallCause("provider_unavailable", "fts_index_incomplete")).toBe("provider_unavailable");
	});

	it("records recall attempt and outcome telemetry at the hook boundary", async () => {
		if (!getDbAccessor) throw new Error("db accessor unavailable");
		const collector = createTelemetryCollector(
			getDbAccessor(),
			{
				posthogHost: "",
				posthogApiKey: "",
				flushIntervalMs: 60000,
				flushBatchSize: 50,
				retentionDays: 90,
				memorySearchQaEnabled: false,
			},
			"0.0.0-test",
		);
		setActiveTelemetry(collector);
		try {
			const resp = await app.request("/api/hooks/recall", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					harness: "openclaw",
					query: "telemetry boundary",
					limit: 5,
				}),
			});
			expect(resp.status).toBe(200);

			await collector.flush();
			const events = await collector.query();
			expect(
				events.some((event) => event.event === "recall.attempted" && event.properties.surface === "tool_call"),
			).toBeTrue();
			expect(
				events.some((event) => event.event === "recall.outcome" && event.properties.surface === "tool_call"),
			).toBeTrue();
		} finally {
			setActiveTelemetry(undefined);
		}
	});

	it("keeps explicit recall independent of the prompt-submit low-signal gate", async () => {
		if (!getDbAccessor) throw new Error("db accessor unavailable");
		const collector = createTelemetryCollector(
			getDbAccessor(),
			{
				posthogHost: "",
				posthogApiKey: "",
				flushIntervalMs: 60000,
				flushBatchSize: 50,
				retentionDays: 90,
				memorySearchQaEnabled: false,
			},
			"0.0.0-test",
		);
		setActiveTelemetry(collector);
		try {
			const resp = await app.request("/api/hooks/recall", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ harness: "openclaw", query: "okay", limit: 5 }),
			});

			expect(resp.status).toBe(200);
			const body = await resp.json();
			expect(body.error).not.toBe("Hook execution failed");
			expect(body.meta).toBeDefined();

			await collector.flush();
			const events = await collector.query();
			expect(
				events.some((event) => event.event === "recall.attempted" && event.properties.surface === "tool_call"),
			).toBeTrue();
			const outcome = events.find(
				(event) => event.event === "recall.outcome" && event.properties.surface === "tool_call",
			);
			expect(outcome).toBeDefined();
			expect(outcome?.properties.reason).toBeUndefined();
		} finally {
			setActiveTelemetry(undefined);
		}
	});

	it("records session.deleted as one real session.end at the route boundary", async () => {
		if (!getDbAccessor) throw new Error("db accessor unavailable");
		const collector = createTelemetryCollector(
			getDbAccessor(),
			{
				posthogHost: "",
				posthogApiKey: "test-key",
				flushIntervalMs: 60000,
				flushBatchSize: 50,
				retentionDays: 90,
				memorySearchQaEnabled: false,
			},
			"0.0.0-test",
		);
		setActiveTelemetry(collector);
		resetSessionEndTelemetry();
		try {
			const sessionKey = "opencode-route-boundary";
			const headers = { "Content-Type": "application/json" };
			const start = await app.request("/api/hooks/session-start", {
				method: "POST",
				headers,
				body: JSON.stringify({ harness: "opencode", sessionKey }),
			});
			expect(start.status).toBe(200);

			const end = await app.request("/api/hooks/session-end", {
				method: "POST",
				headers,
				body: JSON.stringify({ harness: "opencode", sessionKey, reason: "session.deleted" }),
			});
			expect(end.status).toBe(200);

			const duplicate = await app.request("/api/hooks/session-end", {
				method: "POST",
				headers,
				body: JSON.stringify({ harness: "opencode", sessionKey, reason: "session.deleted" }),
			});
			expect(duplicate.status).toBe(200);

			await collector.flush();
			const events = await collector.query();
			const ends = events.filter((event) => event.event === "session.end");
			expect(ends).toHaveLength(1);
			expect(ends[0]?.properties.reason).toBe("session.deleted");
			expect(
				events.some((event) => event.event === "recall.attempted" && event.properties.surface === "prompt_injection"),
			).toBeTrue();
			expect(
				events.some((event) => event.event === "recall.outcome" && event.properties.surface === "prompt_injection"),
			).toBeTrue();
		} finally {
			setActiveTelemetry(undefined);
			resetSessionEndTelemetry();
		}
	});

	it("treats a non-string session-end reason as a non-boundary call", async () => {
		const resp = await app.request("/api/hooks/session-end", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ harness: "opencode", sessionKey: "malformed-reason", reason: 123 }),
		});

		expect(resp.status).toBe(200);
	});

	it("rejects requests missing harness", async () => {
		const resp = await app.request("/api/hooks/recall", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ query: "test" }),
		});

		expect(resp.status).toBe(400);
	});

	it("rejects requests missing query", async () => {
		const resp = await app.request("/api/hooks/recall", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ harness: "openclaw" }),
		});

		expect(resp.status).toBe(400);
	});

	it("rejects invalid aggregate budgets", async () => {
		const resp = await app.request("/api/hooks/recall", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				harness: "openclaw",
				query: "project history",
				aggregate: true,
				aggregate_budget: "maximum",
				saveAggregate: false,
			}),
		});

		expect(resp.status).toBe(400);
		const body = (await resp.json()) as { error?: string };
		expect(body.error).toContain("aggregateBudget");
	});

	it("returns the normalized no-op shape for internal calls", async () => {
		const resp = await app.request("/api/hooks/recall", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-signet-no-hooks": "1",
			},
			body: JSON.stringify({
				harness: "openclaw",
				query: "test query",
			}),
		});

		expect(resp.status).toBe(200);
		const body = await resp.json();
		expect(body).toMatchObject({
			results: [],
			memories: [],
			count: 0,
			query: "",
			method: "hybrid",
			meta: {
				totalReturned: 0,
				hasSupplementary: false,
				noHits: true,
			},
			message: "No matching memories found.",
			internal: true,
		});
	});

	it("returns the normalized no-op shape for bypassed sessions", async () => {
		bypassSession?.("session-bypass", { allowUnknown: true });

		const resp = await app.request("/api/hooks/recall", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				harness: "openclaw",
				query: "test query",
				sessionKey: "session-bypass",
			}),
		});

		expect(resp.status).toBe(200);
		const body = await resp.json();
		expect(body).toMatchObject({
			results: [],
			memories: [],
			count: 0,
			query: "test query",
			method: "hybrid",
			meta: {
				totalReturned: 0,
				hasSupplementary: false,
				noHits: true,
			},
			message: "No matching memories found.",
			bypassed: true,
		});
	});

	it("reclaims a restarted session without rebuilding startup context (#1243)", async () => {
		const sessionKey = "claim-only-recovery";
		try {
			const resp = await app.request("/api/hooks/session-start", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-signet-runtime-path": "plugin",
				},
				body: JSON.stringify({ harness: "hermes-agent", sessionKey, claimOnly: true }),
			});

			expect(resp.status).toBe(200);
			expect(await resp.json()).toEqual({ sessionKnown: true });
			expect(getSessionPath?.(sessionKey)).toBe("plugin");
		} finally {
			releaseSession?.(sessionKey);
		}
	});

	it("rejects claim-only recovery without a runtime path (#1243)", async () => {
		const sessionKey = "claim-only-missing-runtime-path";
		const resp = await app.request("/api/hooks/session-start", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ harness: "hermes-agent", sessionKey, claimOnly: true }),
		});

		expect(resp.status).toBe(400);
		expect(await resp.json()).toEqual({ error: "claimOnly requires a runtime path" });
		expect(getSessionPath?.(sessionKey)).toBeUndefined();
	});

	it("skips duplicate user-prompt-submit calls from a conflicting runtime path", async () => {
		const sessionKey = "duplicate-runtime-session";
		try {
			const first = await app.request("/api/hooks/user-prompt-submit", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-signet-runtime-path": "plugin",
				},
				body: JSON.stringify({
					harness: "opencode",
					userMessage: "deploy checklist",
					sessionKey,
				}),
			});

			expect(first.status).toBe(200);
			const firstBody = await first.json();
			expect(firstBody.duplicateRuntimePath).not.toBe(true);

			const duplicate = await app.request("/api/hooks/user-prompt-submit", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-signet-runtime-path": "legacy",
				},
				body: JSON.stringify({
					harness: "claude-code",
					userMessage: "deploy checklist",
					sessionKey,
				}),
			});

			expect(duplicate.status).toBe(200);
			const duplicateBody = await duplicate.json();
			expect(duplicateBody).toMatchObject({
				inject: "",
				memoryCount: 0,
				skipped: true,
				duplicateRuntimePath: true,
				claimedBy: "plugin",
				sessionKnown: true,
			});
		} finally {
			releaseSession?.(sessionKey);
		}
	});

	it("does not let a duplicate session-end release the owning runtime claim", async () => {
		const sessionKey = "duplicate-session-end";
		try {
			const first = await app.request("/api/hooks/user-prompt-submit", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-signet-runtime-path": "plugin",
				},
				body: JSON.stringify({
					harness: "opencode",
					userMessage: "deploy checklist",
					sessionKey,
				}),
			});

			expect(first.status).toBe(200);
			expect(getSessionPath?.(sessionKey)).toBe("plugin");

			const duplicateEnd = await app.request("/api/hooks/session-end", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-signet-runtime-path": "legacy",
				},
				body: JSON.stringify({
					harness: "claude-code",
					sessionKey,
					transcript: "user: deploy checklist",
				}),
			});

			expect(duplicateEnd.status).toBe(200);
			expect(await duplicateEnd.json()).toMatchObject({
				memoriesSaved: 0,
				skipped: true,
				duplicateRuntimePath: true,
				claimedBy: "plugin",
			});
			expect(getSessionPath?.(sessionKey)).toBe("plugin");
		} finally {
			releaseSession?.(sessionKey);
		}
	});

	it("rejects skill invocation posts from a conflicting runtime path", async () => {
		const sessionKey = "duplicate-skill-invocation-runtime";
		try {
			const first = await app.request("/api/hooks/user-prompt-submit", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-signet-runtime-path": "plugin",
				},
				body: JSON.stringify({
					harness: "opencode",
					userMessage: "deploy checklist",
					sessionKey,
				}),
			});
			expect(first.status).toBe(200);

			const duplicate = await app.request("/api/hooks/skill-invocation", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-signet-runtime-path": "legacy",
				},
				body: JSON.stringify({
					harness: "claude-code",
					skillName: "web-search",
					sessionKey,
					toolUseId: "toolu_conflict",
				}),
			});

			expect(duplicate.status).toBe(409);
		} finally {
			releaseSession?.(sessionKey);
		}
	});

	it("rejects malformed skill invocation timestamps", async () => {
		const resp = await app.request("/api/hooks/skill-invocation", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				harness: "claude-code",
				skillName: "web-search",
				createdAt: "not-a-date",
			}),
		});

		expect(resp.status).toBe(400);
		expect(await resp.json()).toMatchObject({ error: "createdAt must be an ISO timestamp" });
	});

	it("rejects malformed skill invocation latency", async () => {
		const resp = await app.request("/api/hooks/skill-invocation", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				harness: "claude-code",
				skillName: "web-search",
				latencyMs: "123abc",
			}),
		});

		expect(resp.status).toBe(400);
		expect(await resp.json()).toMatchObject({ error: "latencyMs must be a non-negative integer" });
	});

	it.each([
		["session-end", "session.idle"],
		["session-end", "clear"],
		["session-end", undefined],
		["pre-compaction", undefined],
	] as const)(
		"%s %s refreshes skills without capturing the transcript",
		async (hook: string, reason: string | undefined) => {
			const sessionKey = `usage-only-${hook}-${reason ?? "missing"}`;
			const tool = `tool-${sessionKey}`;
			const path = join(sources, `${sessionKey}.jsonl`);
			writeFileSync(path, skillTranscript(sessionKey, tool, "web-search"));
			upsertAgentPresence({ sessionKey, agentId: "default", harness: "opencode" });
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const compute = contentClient.computeContent;
			const gate = spyOn(contentClient, "computeContent").mockImplementation(
				async <Request extends ContentComputeRequest>(
					request: Request,
					signal?: AbortSignal,
				): Promise<ContentComputeResult<Request>> => {
					if (request.op === "skills") {
						entered.resolve();
						await release.promise;
					}
					return compute(request, signal);
				},
			);
			const accessor = getDbAccessor?.();
			if (!accessor) throw new Error("Missing DB accessor");
			const evidence = async (): Promise<unknown[]> =>
				accessor.withReadDbAsync((db) => [
					db
						.prepare("SELECT session_key FROM session_transcripts WHERE agent_id = 'default' AND session_key = ?")
						.all(sessionKey),
					db
						.prepare("SELECT id FROM transcript_capture_jobs WHERE agent_id = 'default' AND session_key = ?")
						.all(sessionKey),
					db
						.prepare("SELECT source_path FROM memory_artifacts WHERE agent_id = 'default' AND session_key = ?")
						.all(sessionKey),
				]);
			try {
				const response = await app.request(`/api/hooks/${hook}`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ harness: "opencode", sessionKey, transcriptPath: path, reason }),
				});
				expect(response.status).toBe(200);
				expect(await evidence()).toEqual([[], [], []]);
				const ends = hook === "session-end";
				expect(getEndedSession?.(sessionKey) !== undefined).toBe(ends);
				expect(listAgentPresenceForSession(sessionKey)).toHaveLength(ends ? 0 : 1);
				await entered.promise;
				expect(readSkillInvocation(tool)).toBeUndefined();
				release.resolve();
				expect((await waitForSkillInvocation(tool))?.agent_id).toBe("default");
				expect(await evidence()).toEqual([[], [], []]);
				expect(getEndedSession?.(sessionKey) !== undefined).toBe(ends);
			} finally {
				release.resolve();
				gate.mockRestore();
				releaseSession?.(sessionKey);
			}
		},
	);

	it("warns once on background scan failure and rescans on the next hook", async () => {
		const sessionKey = "background-scan-failure";
		const tool = "tool-background-failure";
		const path = join(sources, `${sessionKey}.jsonl`);
		writeFileSync(path, skillTranscript(sessionKey, tool, "web-search"));
		const accessor = getDbAccessor?.();
		if (!accessor) throw new Error("Missing DB accessor");
		await accessor.withWriteTxAsync((db) =>
			db.exec(
				"CREATE TRIGGER fail_background BEFORE INSERT ON skill_invocations WHEN NEW.tool_use_id = 'tool-background-failure' BEGIN SELECT RAISE(ABORT, 'background write failure'); END",
			),
		);
		const warn = spyOn(logger, "warn");
		const request = async (): Promise<Response> =>
			app.request("/api/hooks/session-end", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ harness: "claude-code", sessionKey, transcriptPath: path, reason: "session.idle" }),
			});
		try {
			expect((await request()).status).toBe(200);
			const until = Date.now() + 5_000;
			while (
				Date.now() < until &&
				!warn.mock.calls.some(
					(call: readonly unknown[]): boolean => call[1] === "Background transcript skill scan failed",
				)
			)
				await Bun.sleep(10);
			expect(warn.mock.calls).toContainEqual([
				"skills",
				"Background transcript skill scan failed",
				{ agentId: "default", sessionKey, reason: "background write failure" },
			]);
			expect(readSkillInvocation(tool)).toBeUndefined();
			await accessor.withWriteTxAsync((db) => db.exec("DROP TRIGGER fail_background"));
			expect((await request()).status).toBe(200);
			expect((await waitForSkillInvocation(tool))?.agent_id).toBe("default");
			expect(
				await accessor.withReadDbAsync((db) =>
					db.prepare("SELECT id FROM transcript_capture_jobs WHERE session_key = ?").all(sessionKey),
				),
			).toEqual([]);
			expect(
				warn.mock.calls.filter(
					(call: readonly unknown[]): boolean => call[1] === "Background transcript skill scan failed",
				),
			).toHaveLength(1);
		} finally {
			await accessor.withWriteTxAsync((db) => db.exec("DROP TRIGGER IF EXISTS fail_background"));
			warn.mockRestore();
			releaseSession?.(sessionKey);
		}
	});

	it("keeps an idle session-end assistant reply", async () => {
		const sessionKey = "idle-assistant-no-capture";
		const response = await app.request("/api/hooks/session-end", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				harness: "muse-code",
				sessionKey,
				reason: "session.idle",
				lastAssistantMessage: "This is not a final session boundary.",
			}),
		});
		expect(response.status).toBe(200);
		expect(
			await getDbAccessor?.().withReadDbAsync((db) =>
				db
					.prepare(`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE session_key = ?`)
					.all(sessionKey),
			),
		).toEqual([{ content: "Assistant: This is not a final session boundary." }]);
		releaseSession?.(sessionKey);
	});

	it.each(["pressure", "ordinary"])(
		"preserves main's queued session-end enqueue failure response for %s",
		async (kind: string) => {
			const sessionKey = `capture-enqueue-failure-${kind}`;
			const path = join(sources, `${sessionKey}.jsonl`);
			writeFileSync(path, skillTranscript(sessionKey, sessionKey, "web-search"));
			upsertAgentPresence({ sessionKey, agentId: "default", harness: "claude-code" });
			const fault = spyOn(capture, "enqueueTranscriptCaptureJob").mockRejectedValueOnce(
				kind === "pressure"
					? new TranscriptCapturePressureError("transcript_capture_queue_full")
					: new Error("ordinary enqueue failure"),
			);
			try {
				const response = await app.request("/api/hooks/session-end", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						harness: "claude-code",
						sessionKey,
						transcriptPath: path,
						reason: "session_shutdown",
					}),
				});
				expect(response.status).toBe(kind === "pressure" ? 503 : 200);
				if (kind === "pressure")
					expect(await response.json()).toMatchObject({
						error: "Write pressure; retry the session end",
						retryable: true,
					});
				if (kind === "ordinary") {
					expect(await response.json()).toEqual({ memoriesSaved: 0, queued: false });
					expect(getEndedSession?.(sessionKey)).toBeDefined();
					expect(listAgentPresenceForSession(sessionKey)).toEqual([]);
				}
				expect(
					await getDbAccessor?.().withReadDbAsync((db) =>
						db.prepare("SELECT id FROM transcript_capture_jobs WHERE session_key = ?").all(sessionKey),
					),
				).toEqual([]);
			} finally {
				fault.mockRestore();
				releaseSession?.(sessionKey);
			}
		},
	);

	it("acknowledges skill duplicates while surfacing database failures", async () => {
		const sessionKey = "skill-response-contract";
		const request = async (toolUseId: string): Promise<Response> =>
			app.request("/api/hooks/skill-invocation", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					harness: "claude-code",
					agentId: "default",
					sessionKey,
					skillName: "web-search",
					toolUseId,
				}),
			});
		const accessor = getDbAccessor?.();
		if (!accessor) throw new Error("Missing DB accessor");
		try {
			for (let i = 0; i < 2; i++) {
				const response = await request("duplicate-skill-response");
				expect(response.status).toBe(200);
				expect(await response.json()).toEqual({ recorded: true });
			}
			expect(
				await accessor.withReadDbAsync((db) =>
					db
						.prepare("SELECT COUNT(*) AS n FROM skill_invocations WHERE tool_use_id = 'duplicate-skill-response'")
						.get(),
				),
			).toEqual({ n: 1 });
			await accessor.withWriteTxAsync((db) =>
				db.exec(
					"CREATE TRIGGER fail_reported_skill BEFORE INSERT ON skill_invocations WHEN NEW.tool_use_id = 'fault-skill-response' BEGIN SELECT RAISE(ABORT, 'reported skill fault'); END",
				),
			);
			expect((await request("fault-skill-response")).status).toBe(500);
			await accessor.withWriteTxAsync((db) =>
				db.exec(
					"CREATE TRIGGER ignore_reported_skill BEFORE INSERT ON skill_invocations WHEN NEW.tool_use_id = 'ignored-skill-response' BEGIN SELECT RAISE(IGNORE); END",
				),
			);
			expect((await request("ignored-skill-response")).status).toBe(500);
		} finally {
			await accessor.withWriteTxAsync((db) =>
				db.exec("DROP TRIGGER IF EXISTS fail_reported_skill; DROP TRIGGER IF EXISTS ignore_reported_skill"),
			);
			releaseSession?.(sessionKey);
		}
	});

	it.each(["session-end", "pre-compaction"])("%s scans skills without a request session key", async (hook: string) => {
		const tool = `sessionless-${hook}`;
		const path = join(sources, `${tool}.jsonl`);
		writeFileSync(path, skillTranscript("parsed-session", tool, "web-search"));
		const response = await app.request(`/api/hooks/${hook}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ harness: "claude-code", transcriptPath: path, reason: "session.idle" }),
		});
		expect(response.status).toBe(200);
		expect((await waitForSkillInvocation(tool))?.agent_id).toBe("default");
		expect(
			await getDbAccessor?.().withReadDbAsync((db) =>
				db.prepare("SELECT session_id FROM skill_invocations WHERE tool_use_id = ?").get(tool),
			),
		).toEqual({ session_id: "parsed-session" });
	});

	it("ties background hook scans to the daemon shutdown signal", async () => {
		const { bindAbort } = await import("../routes/state");
		const schedule = spyOn(skillScans, "scheduleTranscriptSkillScan").mockImplementation(() => {});
		const sessionKey = "shutdown-scan-hook";
		try {
			const response = await app.request("/api/hooks/session-end", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					harness: "claude-code",
					sessionKey,
					reason: "session.idle",
					transcriptPath: "/missing",
				}),
			});
			expect(response.status).toBe(200);
			expect(schedule.mock.calls).toContainEqual([
				{
					transcriptPath: "/missing",
					agentsDir: expect.any(Array),
					harness: "claude-code",
					agentId: "default",
					expectedSessionId: sessionKey,
					signal: bindAbort.signal,
				},
			]);
		} finally {
			schedule.mockRestore();
			releaseSession?.(sessionKey);
		}
	});

	it("ends a bypassed session without capturing", async () => {
		const sessionKey = "bypassed-session-end";
		bypassSession?.(sessionKey, { allowUnknown: true });
		upsertAgentPresence({ sessionKey, agentId: "default", harness: "claude-code" });
		try {
			const response = await app.request("/api/hooks/session-end", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ harness: "claude-code", sessionKey, reason: "session_shutdown" }),
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ memoriesSaved: 0, bypassed: true });
			expect(getEndedSession?.(sessionKey)).toBeDefined();
			expect(listAgentPresenceForSession(sessionKey)).toEqual([]);
			expect(
				await getDbAccessor?.().withReadDbAsync((db) =>
					db.prepare("SELECT id FROM transcript_capture_jobs WHERE session_key = ?").all(sessionKey),
				),
			).toEqual([]);
		} finally {
			releaseSession?.(sessionKey);
		}
	});

	it.each([undefined, "session_shutdown"])("records a sessionless %s capture once", async (reason) => {
		const sessionId = `sessionless-${reason ?? "absent"}`;
		const tool = `tool-${sessionId}`;
		const path = join(sources, `${sessionId}.jsonl`);
		writeFileSync(path, skillTranscript(sessionId, tool, "web-search"));
		const response = await app.request("/api/hooks/session-end", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ harness: "claude-code", transcriptPath: path, reason }),
		});
		expect(response.status).toBe(200);
		const result = await response.json();
		expect(result.queued).toBe(reason === "session_shutdown");
		const accessor = getDbAccessor?.();
		if (!accessor) throw new Error("DB accessor missing");
		let status: Awaited<ReturnType<typeof capture.getTranscriptCaptureJobStatus>> = null;
		for (let i = 0; result.queued && i < 200; i++) {
			status = await capture.getTranscriptCaptureJobStatus(accessor, "default", result.transcriptCaptureJobId);
			if (status?.status === "completed") break;
			await Bun.sleep(10);
		}
		if (result.queued) expect(status?.status).toBe("completed");
		expect((await waitForSkillInvocation(tool))?.agent_id).toBe("default");
		expect(
			await accessor.withReadDbAsync((db) =>
				db.prepare("SELECT session_id FROM skill_invocations WHERE tool_use_id = ?").all(tool),
			),
		).toEqual([{ session_id: sessionId }]);
	});

	it("scans a shutdown transcript when capture admission fails", async () => {
		const sessionKey = "failed-admission-scan";
		const tool = "failed-admission-tool";
		const path = join(sources, `${sessionKey}.jsonl`);
		writeFileSync(path, skillTranscript(sessionKey, tool, "web-search"));
		const enqueue = spyOn(capture, "enqueueTranscriptCaptureJob").mockRejectedValue(new Error("admission failed"));
		try {
			const response = await app.request("/api/hooks/session-end", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ harness: "claude-code", sessionKey, transcriptPath: path, reason: "session_shutdown" }),
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ queued: false });
			expect((await waitForSkillInvocation(tool))?.agent_id).toBe("default");
		} finally {
			enqueue.mockRestore();
			releaseSession?.(sessionKey);
		}
	});

	it("queued session-end returns before a slow failing scan and the job retries", async () => {
		const hook = "session-end";
		const sessionKey = `scan-latency-${hook}`;
		const tool = `tool-${hook}`;
		const path = join(sources, `${sessionKey}.jsonl`);
		writeFileSync(path, skillTranscript(sessionKey, tool, "web-search"));
		upsertAgentPresence({ sessionKey, agentId: "default", harness: "claude-code" });
		const release = Promise.withResolvers<void>();
		const fail = async (): Promise<void> => {
			await release.promise;
			throw new Error("retry this skill scan");
		};
		const contentScan = spyOn(skillScans, "recordSkillsFromContent").mockImplementation(fail);
		const pending = app.request(`/api/hooks/${hook}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ harness: "claude-code", sessionKey, transcriptPath: path, reason: "session_shutdown" }),
		});
		try {
			const response = await Promise.race([pending, Bun.sleep(2_000).then(() => undefined)]);
			expect(response?.status).toBe(200);
			if (hook === "session-end") {
				expect(getEndedSession?.(sessionKey)).toBeDefined();
				expect(listAgentPresenceForSession(sessionKey)).toEqual([]);
				expect(await response?.json()).toMatchObject({ memoriesSaved: 0, queued: true });
			}
			release.resolve();
			const accessor = getDbAccessor?.();
			if (!accessor) throw new Error("DB accessor missing");
			let failed = false;
			for (let i = 0; i < 200 && !failed; i++) {
				failed = await accessor.withReadDbAsync(
					(db) =>
						db
							.prepare("SELECT status FROM transcript_capture_jobs WHERE agent_id = 'default' AND session_key = ?")
							.get(sessionKey)?.status === "failed",
				);
				if (!failed) await Bun.sleep(10);
			}
			expect(failed).toBe(true);
			await captureWorker?.stop();
			await (await import("./hooks")).flushDeferredSessionEndWorkForTests();
			contentScan.mockRestore();
			await accessor.withWriteTxAsync((db) => {
				db.prepare(
					"UPDATE transcript_capture_jobs SET next_attempt_at = '2020-01-01' WHERE agent_id = 'default' AND session_key = ?",
				).run(sessionKey);
			});
			expect(await runTranscriptCaptureOnce(accessor, dir)).toBe(true);
			expect(
				await accessor.withReadDbAsync((db) =>
					db
						.prepare(
							"SELECT status, attempts FROM transcript_capture_jobs WHERE agent_id = 'default' AND session_key = ?",
						)
						.get(sessionKey),
				),
			).toEqual({ status: "completed", attempts: 2 });
			expect((await waitForSkillInvocation(tool))?.agent_id).toBe("default");
		} finally {
			release.resolve();
			await Promise.allSettled([pending]);
			contentScan.mockRestore();
			const accessor = getDbAccessor?.();
			await captureWorker?.stop();
			if (accessor)
				captureWorker = await (await import("../../transcripts/capture/worker")).startTranscriptCaptureWorker(
					accessor,
					dir,
				);
			releaseSession?.(sessionKey);
		}
	}, 15_000);

	it.each(["missing", "archived"])("does not acknowledge an invocation for a %s agent", async (state) => {
		const agentId = `unavailable-${state}`;
		if (state === "archived")
			getSyncDbAccessor().withWriteTx((db) =>
				db
					.prepare("INSERT INTO agents(id,name,created_at,updated_at,archived_at) VALUES (?1,?1,'2026','2026','2026')")
					.run(agentId),
			);
		const response = await app.request("/api/hooks/skill-invocation", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ harness: "claude-code", agentId, skillName: "web-search", toolUseId: `tool-${agentId}` }),
		});
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({ code: "AGENT_UNAVAILABLE" });
		expect(
			getSyncDbAccessor().withReadDb((db) =>
				db.prepare("SELECT id FROM skill_invocations WHERE agent_id = ?").all(agentId),
			),
		).toEqual([]);
	});

	it("rejects scanner provenance on a caller-reported skill invocation", async () => {
		const response = await app.request("/api/hooks/skill-invocation", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				harness: "claude-code",
				skillName: "web-search",
				origin: "scan",
				toolUseId: "forged-scan",
			}),
		});
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "origin scan is reserved for transcript scans" });
		expect(
			await getDbAccessor?.().withReadDbAsync((db) =>
				db.prepare("SELECT id FROM skill_invocations WHERE tool_use_id = 'forged-scan'").all(),
			),
		).toEqual([]);
	});

	it("records session-end transcript skill scans under the session agent scope", async () => {
		const sessionKey = "agent:scan-agent:end";
		const toolUseId = `toolu_session_end_${crypto.randomUUID()}`;
		const transcriptPath = join(sources, "session-end-skills.jsonl");
		writeFileSync(transcriptPath, skillTranscript(sessionKey, toolUseId, "web-search"));
		try {
			const resp = await app.request("/api/hooks/session-end", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					harness: "claude-code",
					sessionKey,
					transcriptPath,
				}),
			});

			expect(resp.status).toBe(200);
			const row = await waitForSkillInvocation(toolUseId);
			expect(row?.agent_id).toBe("scan-agent");
		} finally {
			releaseSession?.(sessionKey);
		}
	});

	it("requires remember permission before recording a session-end assistant reply", async () => {
		const { authConfig } = await import("../routes/state");
		const { registerHooksRoutes } = await import("../routes/hooks-routes");
		const { Hono } = await import("hono");
		const routes = new Hono();
		routes.use("*", async (c, next) => {
			const claims = c.get("auth")?.claims;
			if (claims) {
				c.set("principal", legacyPrincipal(claims));
				c.set("author", { userId: claims.scope.user ?? null, credential: `token:${claims.sub}` });
			}
			await next();
		});
		registerHooksRoutes(routes);
		const sessionKey = `muse-unauthorized-${crypto.randomUUID()}`;
		const previousMode = authConfig.mode;
		Object.assign(authConfig, { mode: "team" });
		try {
			const resp = await routes.request("/api/hooks/session-end", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					harness: "muse-code",
					sessionKey,
					agentId: "someone-else",
					lastAssistantMessage: "forged assistant turn",
				}),
			});

			expect(resp.status).toBe(401);
			const row = getSyncDbAccessor().withReadDb((db) =>
				db.prepare("SELECT COUNT(*) AS count FROM session_transcripts WHERE session_key = ?").get(sessionKey),
			);
			expect(row).toEqual({ count: 0 });
		} finally {
			Object.assign(authConfig, { mode: previousMode });
			releaseSession?.(sessionKey);
		}
	});

	async function postStop(body: Record<string, unknown>, routes: Pick<Hono, "request"> = app): Promise<Response> {
		return routes.request("/api/hooks/stop", {
			method: "POST",
			headers: { "Content-Type": "application/json", "x-signet-runtime-path": "legacy" },
			body: JSON.stringify(body),
		});
	}

	function stopRecords(sessionKey: string): Record<string, unknown>[] {
		const path = join(dir, "memory", "claude-code", "transcripts", "transcript.jsonl");
		if (!existsSync(path)) return [];
		return readFileSync(path, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>)
			.filter((record) => record.session_key === sessionKey);
	}

	function storedTranscript(sessionKey: string): unknown {
		return getSyncDbAccessor().withReadDb((db) =>
			db
				.prepare(`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE session_key = ?`)
				.get(sessionKey),
		);
	}

	it("records a stop hook reply even when the harness has a transcript source", async () => {
		const sessionKey = `claude-stop-route-${crypto.randomUUID()}`;
		const resp = await postStop({
			harness: "claude-code",
			sessionKey,
			transcriptPath: join(dir, "stop-route-source.jsonl"),
			lastAssistantMessage: "route reply",
		});

		expect(resp.status).toBe(200);
		expect(await resp.json()).toEqual({ recorded: true });
		expect(storedTranscript(sessionKey)).toEqual({ content: "Assistant: route reply" });
		expect(stopRecords(sessionKey)).toMatchObject([
			{ role: "assistant", content: "route reply", source_format: "live" },
		]);
		expect(getSessionPath?.(sessionKey)).toBeUndefined();
		expect(getEndedSession?.(sessionKey)).toBeUndefined();
	});

	it("validates the stop hook request and treats a missing reply as nothing to record", async () => {
		const badBody = await app.request("/api/hooks/stop", {
			method: "POST",
			headers: { "Content-Type": "application/json", "x-signet-runtime-path": "legacy" },
			body: "{",
		});
		expect(badBody.status).toBe(400);
		expect(await badBody.json()).toEqual({ error: "invalid_request", reason: "invalid_request" });

		const sessionKey = `claude-stop-rejected-${crypto.randomUUID()}`;
		const rejected = [
			{ body: { sessionKey, lastAssistantMessage: "reply" }, status: 400, error: "harness is required" },
			{ body: { harness: "claude-code", lastAssistantMessage: "reply" }, status: 400, error: "sessionKey is required" },
			{
				body: { harness: "claude-code", sessionKey, lastAssistantMessage: 42 },
				status: 400,
				error: "lastAssistantMessage must be a string",
			},
			{
				body: { harness: "claude-code", sessionKey, lastAssistantMessage: null },
				status: 400,
				error: "lastAssistantMessage must be a string",
			},
			{
				body: { harness: "claude-code", sessionKey, lastAssistantMessage: "x".repeat(262_145) },
				status: 413,
				error: "lastAssistantMessage exceeds 262144 characters",
			},
		];
		for (const { body, status, error } of rejected) {
			const resp = await postStop(body);
			expect(resp.status).toBe(status);
			expect(await resp.json()).toEqual({ error });
		}
		expect(stopRecords(sessionKey)).toEqual([]);

		const noReply = await postStop({ harness: "claude-code", sessionKey });
		expect(noReply.status).toBe(200);
		expect(await noReply.json()).toEqual({ recorded: false });
		expect(stopRecords(sessionKey)).toEqual([]);

		const aliasKey = `claude-stop-alias-${crypto.randomUUID()}`;
		const alias = await postStop({ harness: "claude-code", sessionId: aliasKey, lastAssistantMessage: "alias reply" });
		expect(alias.status).toBe(200);
		expect(stopRecords(aliasKey)).toMatchObject([{ role: "assistant", content: "alias reply" }]);
	});

	it("records a retried stop hook reply at the size limit once", async () => {
		const sessionKey = `claude-stop-limit-${crypto.randomUUID()}`;
		const lastAssistantMessage = "x".repeat(262_144);
		for (let attempt = 0; attempt < 2; attempt++) {
			const resp = await postStop({ harness: "claude-code", sessionKey, lastAssistantMessage });
			expect(resp.status).toBe(200);
		}

		expect(stopRecords(sessionKey)).toHaveLength(1);
	});

	it("rejects a stop hook reply from a caller without remember permission or outside its agent scope", async () => {
		const { authConfig } = await import("../routes/state");
		const { registerHooksRoutes } = await import("../routes/hooks-routes");
		const { Hono } = await import("hono");
		const now = Math.floor(Date.now() / 1000);
		const cases = [
			{
				agent: "stop-reader",
				role: "readonly",
				agentId: "stop-reader",
				error: "credential lacks 'remember' permission",
			},
			{
				agent: "stop-writer",
				role: "agent",
				agentId: "someone-else",
				error: "scope restricted to agent 'stop-writer'",
			},
		] as const;
		const previousMode = authConfig.mode;
		Object.assign(authConfig, { mode: "team" });
		try {
			for (const { agent, role, agentId, error } of cases) {
				const routes = new Hono();
				routes.use("*", async (c, next) => {
					c.set("auth", {
						authenticated: true,
						claims: { sub: agent, scope: { agent }, role, iat: now, exp: now + 3600 },
					});
					await next();
				});
				routes.use("*", async (c, next) => {
					const claims = c.get("auth")?.claims;
					if (claims) {
						c.set("principal", legacyPrincipal(claims));
						c.set("author", { userId: claims.scope.user ?? null, credential: `token:${claims.sub}` });
					}
					await next();
				});
				registerHooksRoutes(routes);
				const sessionKey = `claude-stop-denied-${crypto.randomUUID()}`;
				const resp = await postStop(
					{ harness: "claude-code", sessionKey, agentId, lastAssistantMessage: "forged assistant turn" },
					routes,
				);

				expect(resp.status).toBe(403);
				expect(await resp.json()).toEqual(
					role === "readonly" ? { error, reason: "permission", required: "remember" } : { error },
				);
				expect(storedTranscript(sessionKey)).toBeNull();
				expect(stopRecords(sessionKey)).toEqual([]);
			}
		} finally {
			Object.assign(authConfig, { mode: previousMode });
		}
	});

	it.each([undefined, "default", "stop-admin-agent"])(
		"fences prompt and stop capture for a bound admin targeting %s",
		async (agentId) => {
			const { authConfig } = await import("../routes/state");
			const { registerHooksRoutes } = await import("../routes/hooks-routes");
			const { Hono } = await import("hono");
			const now = Math.floor(Date.now() / 1000);
			const routes = new Hono();
			routes.use("*", async (c, next) => {
				c.set("auth", {
					authenticated: true,
					claims: { sub: "stop-admin", scope: { agent: "stop-admin-agent" }, role: "admin", iat: now, exp: now + 3600 },
				});
				await next();
			});
			routes.use("*", async (c, next) => {
				const claims = c.get("auth")?.claims;
				if (claims) {
					c.set("principal", legacyPrincipal(claims));
					c.set("author", { userId: claims.scope.user ?? null, credential: `token:${claims.sub}` });
				}
				await next();
			});
			registerHooksRoutes(routes);
			const sessionKey = `claude-stop-admin-${crypto.randomUUID()}`;
			const { ensureAgentRegistered } = await import("../../agents/identity/agent-id");
			const { releaseSession: releaseScopedSession } = await import("../../sessions/tracker");
			await ensureAgentRegistered("stop-admin-agent");
			const previousMode = authConfig.mode;
			Object.assign(authConfig, { mode: "team" });
			try {
				const prompt = await routes.request("/api/hooks/user-prompt-submit", {
					method: "POST",
					headers: { "Content-Type": "application/json", "x-signet-runtime-path": "legacy" },
					body: JSON.stringify({ harness: "claude-code", sessionKey, agentId, userMessage: "admin prompt" }),
				});
				const resp = await postStop(
					{ harness: "claude-code", sessionKey, agentId, lastAssistantMessage: "admin reply" },
					routes,
				);
				const row = getSyncDbAccessor().withReadDb((db) =>
					db
						.prepare(
							`SELECT agent_id, ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE session_key = ?`,
						)
						.all(sessionKey),
				);
				if (agentId === "stop-admin-agent") {
					expect(prompt.status).toBe(200);
					expect(resp.status).toBe(200);
					expect(await resp.json()).toEqual({ recorded: true });
					expect(row).toEqual([{ agent_id: agentId, content: "User: admin prompt\nAssistant: admin reply" }]);
				} else {
					for (const denied of [prompt, resp]) {
						expect(denied.status).toBe(403);
						expect(await denied.json()).toMatchObject({ code: "agent_binding_conflict" });
					}
					expect(row).toEqual([]);
					const jobs = getSyncDbAccessor().withReadDb((db) =>
						db.prepare("SELECT id FROM transcript_capture_jobs WHERE session_key = ?").all(sessionKey),
					);
					expect(jobs).toEqual([]);
				}
			} finally {
				Object.assign(authConfig, { mode: previousMode });
				releaseScopedSession(sessionKey, agentId ?? "default");
			}
		},
	);

	async function withFailingTranscriptWrites<T>(failure: Error, run: () => Promise<T>): Promise<T> {
		const owner = await import("../../db/owner/runtime");
		const transition = owner.dbOwnerCaptureTransition;
		const write = spyOn(owner, "dbOwnerCaptureTransition").mockImplementation((client, input, options) =>
			input.action === "commit-turn" ? Promise.reject(failure) : transition(client, input, options),
		);
		try {
			return await run();
		} finally {
			write.mockRestore();
		}
	}

	it("does not commit a stop projection until evidence sync succeeds, including retries", async () => {
		const sessionKey = crypto.randomUUID();
		const body = { harness: "claude-code", sessionKey, lastAssistantMessage: "durable reply" };
		const originalOpen = fsPromises.open;
		const opening = spyOn(fsPromises, "open").mockImplementation(async (...args) => {
			const file = await originalOpen(...args);
			if (String(args[0]).endsWith("transcript.jsonl")) {
				file.sync = async () => {
					throw new Error("forced evidence sync failure");
				};
			}
			return file;
		});
		try {
			for (let attempt = 0; attempt < 2; attempt++) {
				const response = await postStop(body);
				expect(response.status).toBe(500);
				expect(storedTranscript(sessionKey)).toBeNull();
			}
		} finally {
			opening.mockRestore();
		}
		const response = await postStop(body);
		expect(response.status).toBe(200);
		expect(stopRecords(sessionKey)).toHaveLength(1);
		expect(storedTranscript(sessionKey)).toEqual({ content: "Assistant: durable reply" });
	});

	async function waitForStored(sessionKey: string, content: string): Promise<unknown> {
		const until = Date.now() + 10_000;
		while (Date.now() < until) {
			const stored = storedTranscript(sessionKey);
			if (stored && typeof stored === "object" && "content" in stored && stored.content === content) return stored;
			await Bun.sleep(25);
		}
		return storedTranscript(sessionKey);
	}

	it("accepts a stop as pending when write pressure fails its commit after the evidence append", async () => {
		const { DbOwnerAdmissionError } = await import("../../db/owner/client");
		const sessionKey = `claude-stop-pressure-${crypto.randomUUID()}`;
		const body = { harness: "claude-code", sessionKey, lastAssistantMessage: "pressured reply" };
		const blocked = await withFailingTranscriptWrites(
			new DbOwnerAdmissionError("DB_OWNER_QUEUE_FULL", "owner queue is full"),
			() => postStop(body),
		);
		expect(blocked.status).toBe(202);
		expect(await blocked.json()).toEqual({ recorded: true, captured: "pending" });
		const evidence = stopRecords(sessionKey);
		expect(evidence).toMatchObject([{ role: "assistant", content: "pressured reply" }]);
		expect(await waitForStored(sessionKey, "Assistant: pressured reply")).toEqual({
			content: "Assistant: pressured reply",
		});
		expect(stopRecords(sessionKey)).toEqual(evidence);
	});

	it("answers a prompt and a stop past the capture byte budget as dropped and keeps their place with gaps", async () => {
		const sessionKey = `claude-backlog-${crypto.randomUUID()}`;
		const post = async (userMessage: string) => {
			const response = await app.request("/api/hooks/user-prompt-submit", {
				method: "POST",
				headers: { "Content-Type": "application/json", "x-signet-runtime-path": "legacy" },
				body: JSON.stringify({ harness: "claude-code", sessionKey, userMessage }),
			});
			expect(response.status).toBe(200);
			return (await response.json()) as Record<string, unknown>;
		};
		expect(await post("Prompt before the backlog.")).not.toHaveProperty("captured");
		await waitForStored(sessionKey, "User: Prompt before the backlog.");
		const filler = `tcj_${crypto.randomUUID().replaceAll("-", "")}`;
		const now = new Date().toISOString();
		getSyncDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO transcript_capture_jobs (id, agent_id, harness, session_key, session_id, transcript, source_identity, source_sha256, captured_at, summary_status, status, attempts, max_attempts, created_at, updated_at)
				 VALUES (?, 'default', 'claude-code', ?, ?, ?, ?, 'filler', ?, 'not_requested', 'processing', 1, 5, ?, ?)`,
			).run(
				filler,
				`${sessionKey}-filler`,
				`${sessionKey}-filler`,
				"x".repeat(64 * 1024 * 1024),
				`live-turns:${filler}`,
				now,
				now,
				now,
			);
		});
		try {
			expect(await post("Prompt past the budget.")).toMatchObject({
				captured: "dropped",
				captureReason: "backlog_full",
				warnings: [expect.stringContaining("capture backlog is full")],
			});
			const stop = await postStop({
				harness: "claude-code",
				sessionKey,
				lastAssistantMessage: "Reply past the budget.",
			});
			expect(stop.status).toBe(200);
			expect(await stop.json()).toEqual({ recorded: false, captured: "dropped", captureReason: "backlog_full" });
		} finally {
			getSyncDbAccessor().withWriteTx((db) => {
				db.prepare("DELETE FROM transcript_capture_jobs WHERE id = ?").run(filler);
			});
		}
		expect(await post("Prompt after the backlog drained.")).not.toHaveProperty("captured");
		expect(
			await waitForStored(sessionKey, "User: Prompt before the backlog.\nUser: Prompt after the backlog drained."),
		).toEqual({
			content: "User: Prompt before the backlog.\nUser: Prompt after the backlog drained.",
		});
		const gap = "[signet: turn not captured (backlog full)]";
		expect(stopRecords(sessionKey).map((record) => [record.role, record.content, record.synthetic ?? null])).toEqual([
			["user", "Prompt before the backlog.", null],
			["user", gap, "capture_gap"],
			["assistant", gap, "capture_gap"],
			["user", "Prompt after the backlog drained.", null],
		]);
	});

	it("keeps a stop whose transcript row write fails pending for the capture worker", async () => {
		const sessionKey = `claude-stop-row-failed-${crypto.randomUUID()}`;

		const resp = await withFailingTranscriptWrites(new Error("forced row failure"), () =>
			postStop({ harness: "claude-code", sessionKey, lastAssistantMessage: "queued reply" }),
		);

		expect(resp.status).toBe(202);
		expect(await resp.json()).toEqual({ recorded: true, captured: "pending" });
		expect(await waitForStored(sessionKey, "Assistant: queued reply")).toEqual({ content: "Assistant: queued reply" });
		expect(stopRecords(sessionKey)).toMatchObject([{ role: "assistant", content: "queued reply" }]);
	});

	it("releases the stop cap after a recorded reply and after a failed one", async () => {
		writeFileSync(join(dir, "memory", "stop-blocked"), "not a directory");
		__setStopAdmissionForTests(createConcurrencyAdmission(1));
		try {
			const recorded = await postStop({
				harness: "claude-code",
				sessionKey: `claude-stop-release-${crypto.randomUUID()}`,
				lastAssistantMessage: "first reply",
			});
			expect(recorded.status).toBe(200);

			const failed = await postStop({
				harness: "stop-blocked",
				sessionKey: `claude-stop-release-${crypto.randomUUID()}`,
				lastAssistantMessage: "blocked reply",
			});
			expect(failed.status).toBe(500);
			expect(await failed.json()).toEqual({ error: "Hook execution failed" });

			const sessionKey = `claude-stop-release-${crypto.randomUUID()}`;
			const after = await postStop({ harness: "claude-code", sessionKey, lastAssistantMessage: "later reply" });
			expect(after.status).toBe(200);
			expect(stopRecords(sessionKey)).toHaveLength(1);
		} finally {
			__setStopAdmissionForTests(null);
		}
	});

	it("rejects a stop hook reply with 503 while the stop cap is saturated", async () => {
		const sessionKey = `claude-stop-saturated-${crypto.randomUUID()}`;
		__setStopAdmissionForTests(createConcurrencyAdmission(0));
		try {
			const resp = await postStop({ harness: "claude-code", sessionKey, lastAssistantMessage: "busy reply" });

			expect(resp.status).toBe(503);
			expect(resp.headers.get("Retry-After")).toBe("1");
			expect(stopRecords(sessionKey)).toEqual([]);
		} finally {
			__setStopAdmissionForTests(null);
		}
	});

	it("rejects saturated stop requests before reading chunked bodies", async () => {
		let reads = 0;
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					reads++;
					controller.enqueue(new TextEncoder().encode("{}"));
					controller.close();
				},
			},
			{ highWaterMark: 0 },
		);
		__setStopAdmissionForTests(createConcurrencyAdmission(0));
		try {
			const response = await app.request(new Request("http://localhost/api/hooks/stop", { method: "POST", body }));
			expect(response.status).toBe(503);
			expect(reads).toBe(0);
		} finally {
			__setStopAdmissionForTests(null);
			await body.cancel();
		}
	});

	it("bounds admitted stop bodies and releases admission after a body rejection", async () => {
		__setStopAdmissionForTests(createConcurrencyAdmission(1));
		try {
			const response = await app.request("/api/hooks/stop", { method: "POST", body: "x".repeat(2 * 1_048_576 + 1) });
			expect(response.status).toBe(413);
			const next = await postStop({ harness: "claude-code", sessionKey: crypto.randomUUID() });
			expect(next.status).toBe(200);
		} finally {
			__setStopAdmissionForTests(null);
		}
	});

	it("skips pathless and invalid-runtime stop replies for claimed sessions", async () => {
		const tracker = await import("../../sessions/tracker");
		const sessionKey = crypto.randomUUID();
		tracker.claimSession(sessionKey, "plugin");
		try {
			for (const runtimePath of [undefined, "unknown"]) {
				const response = await app.request("/api/hooks/stop", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ harness: "claude-code", sessionKey, runtimePath, lastAssistantMessage: "foreign" }),
				});
				expect(await response.json()).toMatchObject({ recorded: false, skipped: true, claimedBy: "plugin" });
			}
			expect(stopRecords(sessionKey)).toEqual([]);
			expect(storedTranscript(sessionKey)).toBeNull();
		} finally {
			tracker.releaseSession(sessionKey);
		}
	});

	it("enforces requested and stored project scope before writing stop evidence", async () => {
		const { authConfig } = await import("../routes/state");
		const { registerHooksRoutes } = await import("../routes/hooks-routes");
		const { upsertSessionTranscriptAsync } = await import("../../transcripts/store/session-transcripts");
		const { Hono } = await import("hono");
		const routes = new Hono();
		const now = Math.floor(Date.now() / 1000);
		routes.use("*", async (c, next) => {
			c.set("auth", {
				authenticated: true,
				claims: {
					sub: "project-agent",
					role: "agent",
					scope: { agent: "project-agent", project: "/allowed" },
					iat: now,
					exp: now + 3600,
				},
			});
			await next();
		});
		routes.use("*", async (c, next) => {
			const claims = c.get("auth")?.claims;
			if (claims) {
				c.set("principal", legacyPrincipal(claims));
				c.set("author", { userId: claims.scope.user ?? null, credential: `token:${claims.sub}` });
			}
			await next();
		});
		registerHooksRoutes(routes);
		const previousMode = authConfig.mode;
		Object.assign(authConfig, { mode: "team" });
		try {
			for (const existingProject of [undefined, "/outside", null]) {
				const sessionKey = crypto.randomUUID();
				if (existingProject !== undefined)
					await upsertSessionTranscriptAsync(
						sessionKey,
						"User: original",
						"claude-code",
						existingProject,
						"project-agent",
					);
				const response = await postStop(
					{
						harness: "claude-code",
						sessionKey,
						agentId: "project-agent",
						cwd: existingProject === undefined ? "/outside" : "/allowed",
						lastAssistantMessage: "scoped reply",
					},
					routes,
				);
				expect(response.status).toBe(403);
				expect(stopRecords(sessionKey)).toEqual([]);
			}
			const sessionKey = crypto.randomUUID();
			const response = await postStop(
				{ harness: "claude-code", sessionKey, agentId: "project-agent", lastAssistantMessage: "allowed reply" },
				routes,
			);
			expect(response.status).toBe(200);
			expect(stopRecords(sessionKey)).toMatchObject([{ project: "/allowed", agent_id: "project-agent" }]);
		} finally {
			Object.assign(authConfig, { mode: previousMode });
		}
	});

	it("skips a stop hook reply without claiming a foreign, ended or bypassed session", async () => {
		const tracker = await import("../../sessions/tracker");
		const cases = [
			{
				setup: (key: string) => tracker.claimSession(key, "plugin"),
				body: { recorded: false, skipped: true, duplicateRuntimePath: true, claimedBy: "plugin" },
				owner: "plugin" as const,
			},
			{
				setup: (key: string) => tracker.markSessionEnded(key, "legacy"),
				body: { recorded: false, skipped: true, sessionEnded: true },
				owner: undefined,
			},
			{
				setup: (key: string) => tracker.bypassSession(key, { allowUnknown: true }),
				body: { recorded: false, bypassed: true },
				owner: undefined,
			},
		];
		for (const { setup, body, owner } of cases) {
			const sessionKey = `claude-stop-skip-${crypto.randomUUID()}`;
			setup(sessionKey);
			try {
				const resp = await postStop({ harness: "claude-code", sessionKey, lastAssistantMessage: "skipped reply" });

				expect(resp.status).toBe(200);
				expect(await resp.json()).toEqual(body);
				expect(stopRecords(sessionKey)).toEqual([]);
				expect(getSessionPath?.(sessionKey)).toBe(owner);
				expect(Boolean(getEndedSession?.(sessionKey))).toBe("sessionEnded" in body);
			} finally {
				releaseSession?.(sessionKey);
			}
		}
	});

	it("records pre-compaction transcript skill scans under the explicit agent scope", async () => {
		const sessionKey = "pre-compaction-scan-agent";
		const toolUseId = `toolu_precompact_${crypto.randomUUID()}`;
		const transcriptPath = join(sources, "pre-compaction-skills.jsonl");
		writeFileSync(transcriptPath, skillTranscript(sessionKey, toolUseId, "web-search"));

		try {
			const resp = await app.request("/api/hooks/pre-compaction", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					harness: "claude-code",
					sessionKey,
					agentId: "explicit-scan-agent",
					transcriptPath,
				}),
			});

			expect(resp.status).toBe(200);
			const row = await waitForSkillInvocation(toolUseId);
			expect(row?.agent_id).toBe("explicit-scan-agent");
		} finally {
			releaseSession?.(sessionKey);
		}
	});

	it("scans inline pre-compaction transcripts only for the request session of a registered agent", async () => {
		const sessionKey = "pre-compaction-inline-agent";
		const toolUseId = `toolu_inline_${crypto.randomUUID()}`;
		const schedule = spyOn(skillScans, "scheduleTranscriptSkillScan");
		try {
			const sessionless = await app.request("/api/hooks/pre-compaction", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					harness: "claude-code",
					agentId: "inline-scan-agent",
					transcript: skillTranscript("other-project-session", `${toolUseId}-other`, "web-search"),
				}),
			});
			expect(sessionless.status).toBe(200);
			expect(schedule).not.toHaveBeenCalled();

			const resp = await app.request("/api/hooks/pre-compaction", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					harness: "claude-code",
					sessionKey,
					agentId: "inline-scan-agent",
					transcript: skillTranscript(sessionKey, toolUseId, "web-search"),
				}),
			});
			expect(resp.status).toBe(200);
			expect((await waitForSkillInvocation(toolUseId))?.agent_id).toBe("inline-scan-agent");
		} finally {
			schedule.mockRestore();
			releaseSession?.(sessionKey);
		}
	});

	it("skips conflicting automatic lifecycle hooks without surfacing harness errors", async () => {
		const sessionKey = "duplicate-lifecycle-hook";
		try {
			const first = await app.request("/api/hooks/user-prompt-submit", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-signet-runtime-path": "plugin",
				},
				body: JSON.stringify({
					harness: "opencode",
					userMessage: "deploy checklist",
					sessionKey,
				}),
			});
			expect(first.status).toBe(200);

			const duplicate = await app.request("/api/hooks/pre-compaction", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-signet-runtime-path": "legacy",
				},
				body: JSON.stringify({
					harness: "claude-code",
					sessionKey,
				}),
			});

			expect(duplicate.status).toBe(200);
			expect(await duplicate.json()).toMatchObject({
				guidelines: "",
				instructions: "",
				summaryPrompt: "",
				skipped: true,
				duplicateRuntimePath: true,
				claimedBy: "plugin",
			});
		} finally {
			releaseSession?.(sessionKey);
		}
	});

	it("keeps unmarked session-end calls compatible after a marked runtime ended", async () => {
		const sessionKey = "unmarked-session-end-after-owner";
		try {
			const first = await app.request("/api/hooks/user-prompt-submit", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-signet-runtime-path": "plugin",
				},
				body: JSON.stringify({
					harness: "opencode",
					userMessage: "deploy checklist",
					sessionKey,
				}),
			});
			expect(first.status).toBe(200);

			const ownerEnd = await app.request("/api/hooks/session-end", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-signet-runtime-path": "plugin",
				},
				body: JSON.stringify({
					harness: "opencode",
					sessionKey,
					transcript: "user: deploy checklist",
					reason: "session_shutdown",
				}),
			});
			expect(ownerEnd.status).toBe(200);
			expect(getEndedSession?.(sessionKey)?.runtimePath).toBe("plugin");

			const unmarkedEnd = await app.request("/api/hooks/session-end", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					harness: "unknown-client",
					sessionKey,
					transcript: "user: deploy checklist",
				}),
			});

			expect(unmarkedEnd.status).toBe(200);
			expect(await unmarkedEnd.json()).toMatchObject({
				memoriesSaved: 0,
			});
			expect(getEndedSession?.(sessionKey)?.runtimePath).toBeUndefined();
		} finally {
			releaseSession?.(sessionKey);
		}
	});

	it("skips duplicate session-end calls after the owning runtime already ended", async () => {
		const sessionKey = "duplicate-session-end-after-owner";
		try {
			const first = await app.request("/api/hooks/user-prompt-submit", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-signet-runtime-path": "plugin",
				},
				body: JSON.stringify({
					harness: "opencode",
					userMessage: "deploy checklist",
					sessionKey,
				}),
			});
			expect(first.status).toBe(200);

			const ownerEnd = await app.request("/api/hooks/session-end", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-signet-runtime-path": "plugin",
				},
				body: JSON.stringify({
					harness: "opencode",
					sessionKey,
					transcript: "user: deploy checklist",
					reason: "session_shutdown",
				}),
			});
			expect(ownerEnd.status).toBe(200);
			expect(getSessionPath?.(sessionKey)).toBeUndefined();
			expect(getEndedSession?.(sessionKey)?.runtimePath).toBe("plugin");

			const duplicateEnd = await app.request("/api/hooks/session-end", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-signet-runtime-path": "legacy",
				},
				body: JSON.stringify({
					harness: "claude-code",
					sessionKey,
					transcript: "user: deploy checklist",
				}),
			});

			expect(duplicateEnd.status).toBe(200);
			expect(await duplicateEnd.json()).toMatchObject({
				memoriesSaved: 0,
				skipped: true,
				duplicateSessionEnd: true,
				endedBy: "plugin",
			});
		} finally {
			releaseSession?.(sessionKey);
		}
	});

	it("treats project as project filtering instead of scope filtering", async () => {
		const now = new Date().toISOString();
		getSyncDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, source_id, agent_id, project, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', ?, ?, ?, ?, ?, 'test')`,
			).run("mem-proj-a", "deploy checklist for alpha", "sess-a", "default", "proj-a", now, now);
			db.prepare(
				`INSERT INTO memories (
					id, content, type, source_id, agent_id, project, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', ?, ?, ?, ?, ?, 'test')`,
			).run("mem-proj-b", "deploy checklist for beta", "sess-b", "default", "proj-b", now, now);
		});

		const resp = await app.request("/api/hooks/recall", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				harness: "openclaw",
				query: "deploy checklist",
				project: "proj-a",
				limit: 5,
			}),
		});

		expect(resp.status).toBe(200);
		const body = await resp.json();
		expect(Array.isArray(body.results)).toBeTrue();
		expect(body.results.map((row: { id: string }) => row.id)).toContain("mem-proj-a");
		expect(body.results.map((row: { id: string }) => row.id)).not.toContain("mem-proj-b");
		expect(body.memories).toEqual(body.results);
		expect(body.count).toBe(body.results.length);
		expect(body.query).toBe("deploy checklist");
		expect(body.meta?.noHits).toBeFalse();
	}, 10_000);

	it("forwards type filtering through to hybrid recall", async () => {
		const now = new Date().toISOString();
		getSyncDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, source_id, agent_id, project, created_at, updated_at, updated_by
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'test')`,
			).run("mem-type-fact", "deploy release checklist", "fact", "sess-type-a", "default", "proj-type", now, now);
			db.prepare(
				`INSERT INTO memories (
					id, content, type, source_id, agent_id, project, created_at, updated_at, updated_by
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'test')`,
			).run(
				"mem-type-decision",
				"deploy release checklist",
				"decision",
				"sess-type-b",
				"default",
				"proj-type",
				now,
				now,
			);
		});

		const resp = await app.request("/api/hooks/recall", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				harness: "openclaw",
				query: "deploy release checklist",
				project: "proj-type",
				type: "decision",
				limit: 5,
			}),
		});

		expect(resp.status).toBe(200);
		const body = await resp.json();
		expect(Array.isArray(body.results)).toBeTrue();
		expect(body.results.map((row: { id: string }) => row.id)).toContain("mem-type-decision");
		expect(body.results.map((row: { id: string }) => row.id)).not.toContain("mem-type-fact");
		expect(body.memories).toEqual(body.results);
		expect(body.count).toBe(body.results.length);
	});

	describe("/api/hooks/user-prompt-submit admission cap (#1059)", () => {
		it("waits for remember capacity then durably captures the memory", async () => {
			const { Hono } = await import("hono");
			const { registerMemoryRoutes } = await import("../routes/memory-routes");
			const admission = createConcurrencyAdmission(1);
			const release = await admission.acquire("local");
			if (typeof release !== "function") throw new Error("expected grant");
			const routes = new Hono();
			(await import("../server/middleware")).registerGlobalMiddleware(routes);
			registerMemoryRoutes(routes, { memoryCaptureAdmission: admission, fetchEmbedding: async () => null });
			let settled = false;
			const content = `Remember admission durable receipt ${crypto.randomUUID()}`;
			const request = Promise.resolve(
				routes.request("/api/memory/remember", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ content, type: "fact" }),
				}),
			).then((response) => {
				settled = true;
				return response;
			});
			try {
				await new Promise((resolve) => setTimeout(resolve, 25));
				expect(settled).toBe(false);
				release();
				const response = await request;
				expect(response.status).toBe(200);
				const row = await getDbAccessor?.().withReadDbAsync((db) =>
					db.prepare("SELECT content FROM memories WHERE content = ?").get(content),
				);
				expect(row).toEqual({ content });
				expect(admission.inFlight()).toBe(0);
			} finally {
				release();
			}
		});

		it("skips prompt and stop work when cancellation races a queued grant", async () => {
			for (const [path, body, setAdmission] of [
				[
					"/api/hooks/user-prompt-submit",
					{ harness: "codex", userMessage: "hello" },
					__setPromptSubmitAdmissionForTests,
				],
				["/api/hooks/stop", { harness: "codex", sessionKey: crypto.randomUUID() }, __setStopAdmissionForTests],
			] as const) {
				const admission = createConcurrencyAdmission(1);
				const release = await admission.acquire("local");
				if (typeof release !== "function") throw new Error("expected grant");
				setAdmission(admission);
				const controller = new AbortController();
				try {
					const request = app.request(path, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(body),
						signal: controller.signal,
					});
					await new Promise((resolve) => setTimeout(resolve, 25));
					release();
					controller.abort();
					const response = await request;
					expect(response.status).toBe(503);
					expect(await response.json()).toMatchObject({ reason: "admission" });
					expect(admission.inFlight()).toBe(0);
				} finally {
					release();
					setAdmission(null);
				}
			}
		});

		it("waits for prompt capacity then succeeds", async () => {
			const admission = createPromptSubmitAdmission(1);
			const release = await admission.acquire("local");
			if (typeof release !== "function") throw new Error("expected grant");
			__setPromptSubmitAdmissionForTests(admission);
			try {
				let settled = false;
				const request = Promise.resolve(
					app.request("/api/hooks/user-prompt-submit", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ harness: "codex", userMessage: "hello" }),
					}),
				).then((response) => {
					settled = true;
					return response;
				});
				await new Promise((resolve) => setTimeout(resolve, 25));
				expect(settled).toBe(false);
				release();
				expect((await request).status).toBe(200);
				expect(admission.inFlight()).toBe(0);
			} finally {
				release();
				__setPromptSubmitAdmissionForTests(null);
			}
		});

		it("rejects with 503 while the cap is saturated and recovers after release", async () => {
			__setPromptSubmitAdmissionForTests(createPromptSubmitAdmission(0));
			try {
				const resp = await app.request("/api/hooks/user-prompt-submit", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ harness: "codex", userMessage: "hello" }),
				});
				expect(resp.status).toBe(503);
				const body = (await resp.json()) as { error?: string };
				expect(body.error).toContain("concurrent prompt submissions");
				expect(resp.headers.get("Retry-After")).toBe("1");
				expect(body).toMatchObject({ reason: "admission" });
			} finally {
				__setPromptSubmitAdmissionForTests(null);
			}
		});
	});
});
