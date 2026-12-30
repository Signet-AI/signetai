import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import { createPromptContext, hashPromptContext } from "@signet/core";
import * as board from "../../agents/board/board";
import { countTokens, resetTokenizerStats, tokenizerStats } from "../../recall/text/tokenizer";
import * as dedupe from "../../recall/context/session-recall-dedupe";
import { readPendingResponse } from "../../db/integrity/read-pending";
import { recheckRelabelRead } from "../../recall/scope/relabel-gate";
import { legacyPrincipal, localPrincipal } from "../../auth/principal";
import { closeCrossAgentFixture, createAgentMessage } from "../../agents/cross-agent/__tests__/cross-agent-fixture";
import { invalidateAgentScopeCache } from "../../agents/identity/agent-id";
import type { TokenClaims } from "../../auth";
import { resetCrossAgentStateForTest, upsertAgentPresence } from "../../agents/cross-agent/messages";
import { getDbAccessor } from "../../db/owner/accessor";
import { dbOwnerBatch, ownerStatement } from "../../db/owner/runtime";

const previousSignetPath = process.env.SIGNET_PATH;
const suiteDir = mkdtempSync(join(tmpdir(), "signet-notification-routes-suite-"));
process.env.SIGNET_PATH = suiteDir;
const { registerHooksRoutes } = await import("./hooks-routes");
const { authConfig, getCurrentMemoryDbPath } = await import("./state");

let dir = "";
let app: Hono;

beforeEach(async () => {
	dir = mkdtempSync(join(suiteDir, "case-"));
	await initTestDbAccessor(join(dir, "memory.db"), { agentsDir: dir });
	app = new Hono();
	app.use("*", async (c, next) => {
		const claims = c.get("auth")?.claims;
		c.set("principal", claims ? legacyPrincipal(claims) : localPrincipal());
		c.set("author", { userId: null, credential: claims ? `token:${claims.sub}` : "local" });
		await next();
	});
	app.use("*", recheckRelabelRead);
	app.onError((error, c) => readPendingResponse(error, c) ?? c.text(error.message, 500));
	registerHooksRoutes(app);
});

afterEach(async () => {
	resetCrossAgentStateForTest();
	await closeCrossAgentFixture();
	rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
	if (previousSignetPath === undefined) {
		Reflect.deleteProperty(process.env, "SIGNET_PATH");
	} else {
		process.env.SIGNET_PATH = previousSignetPath;
	}
	rmSync(suiteDir, { recursive: true, force: true });
});

async function post(path: string, body: Readonly<Record<string, unknown>>): Promise<Response> {
	return app.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function relabelJob(sender: string, status: "running" | "complete"): Promise<void> {
	const at = new Date().toISOString();
	await dbOwnerBatch(
		[
			ownerStatement("INSERT OR IGNORE INTO classifications(id,name) VALUES('cls_messages','Messages')"),
			ownerStatement(
				"INSERT OR REPLACE INTO org_jobs(id,kind,status,params_json,created_at,started_at) VALUES('job_relabel','classify',?,?,?,?)",
				[
					status,
					JSON.stringify({ op: "enqueue", id: "cls_messages", target: { kind: "agent", id: sender, agentId: sender } }),
					at,
					at,
				],
			),
		],
		{ operation: "test.relabel-job" },
	);
}

describe("cross-agent notification routes", () => {
	it("keeps messages behind the relabel barrier until the sender's job completes", async () => {
		await createAgentMessage({ fromAgentId: "alpha", toAgentId: "default", content: "relabeled-secret" });
		const inbox = () => app.request("/api/cross-agent/messages?agent_id=default");
		const notify = async () =>
			(
				await post("/api/hooks/notifications", { harness: "codex", hook: "user-prompt-submit", agentId: "default" })
			).text();
		expect(await notify()).toContain("relabeled-secret");
		await relabelJob("alpha", "running");
		const blocked = await inbox();
		expect(blocked.status).toBe(503);
		expect(await blocked.json()).toMatchObject({ reason: "classification_pending" });
		expect(await notify()).not.toContain("relabeled-secret");
		await relabelJob("unrelated", "running");
		expect((await inbox()).status).toBe(200);
		expect(await notify()).toContain("relabeled-secret");
		await relabelJob("alpha", "complete");
		expect((await inbox()).status).toBe(200);
	});
	it("lists other agents' messages only in operator scope", async () => {
		await createAgentMessage({ fromAgentId: "alpha", toAgentId: "beta", content: "private" });
		const normal = await app.request("/api/cross-agent/messages?agent_id=default");
		expect(((await normal.json()) as { items: unknown[] }).items).toHaveLength(0);
		const all = await app.request("/api/cross-agent/messages?scope=all");
		const items = ((await all.json()) as { items: { id: string; acknowledgedAt?: string }[] }).items;
		expect(items).toHaveLength(1);
		expect(items[0]?.acknowledgedAt).toBeUndefined();
		expect((await post(`/api/cross-agent/messages/${items[0]?.id}/ack`, { agentId: "beta" })).status).toBe(200);
		const acked = await app.request("/api/cross-agent/messages?scope=all");
		expect(((await acked.json()) as { items: { acknowledgedAt?: string }[] }).items[0]?.acknowledgedAt).toBeString();
		expect((await app.request("/api/cross-agent/messages?scope=bad")).status).toBe(400);
	});
	it("allows an admin token to list all messages", async () => {
		const previousMode = authConfig.mode;
		authConfig.mode = "team";
		const claims: TokenClaims = {
			sub: "admin-token",
			scope: { agent: "alpha" },
			role: "admin",
			iat: Math.floor(Date.now() / 1000),
			exp: Math.floor(Date.now() / 1000) + 3600,
		};
		const scoped = new Hono();
		scoped.use("*", async (c, next) => {
			c.set("auth", { authenticated: true, claims });
			await next();
		});
		scoped.use("*", async (c, next) => {
			const claims = c.get("auth")?.claims;
			c.set("principal", claims ? legacyPrincipal(claims) : localPrincipal());
			c.set("author", { userId: null, credential: claims ? `token:${claims.sub}` : "local" });
			await next();
		});
		registerHooksRoutes(scoped);
		try {
			await createAgentMessage({ fromAgentId: "beta", toAgentId: "gamma", content: "admin view" });
			const response = await scoped.request("/api/cross-agent/messages?scope=all");
			expect(response.status).toBe(200);
			expect(((await response.json()) as { items: unknown[] }).items).toHaveLength(1);
		} finally {
			authConfig.mode = previousMode;
		}
	});

	it("rejects retired synthesis completion with its structured contract and without changing MEMORY.md", async () => {
		const memoryPath = join(dir, "MEMORY.md");
		const before = "# Existing head\n\n- keep this content\n";
		writeFileSync(memoryPath, before);

		const response = await post("/api/hooks/synthesis/complete", {
			harness: "test",
			agentId: "default",
			content: "# Must not be published",
		});

		expect(response.status).toBe(410);
		expect(await response.json()).toEqual({
			error: "Synthesis completion route retired; use Dreaming",
			code: "SYNTHESIS_COMPLETION_RETIRED",
			version: 1,
			deprecatedRoute: "/api/hooks/synthesis/complete",
			replacement: { method: "POST", path: "/api/dream/trigger" },
			migration: "Dreaming owns manifest-gated MEMORY.md head publication; do not submit content directly.",
		});
		expect(readFileSync(memoryPath, "utf8")).toBe(before);
		expect(existsSync(join(dir, "agents", "default", "MEMORY.md"))).toBe(false);
	});

	it("injects unread messages at a compatible hook and suppresses them after explicit acknowledgement", async () => {
		upsertAgentPresence({ agentId: "beta", harness: "opencode", sessionKey: "session-beta" });
		const message = await createAgentMessage({
			fromAgentId: "alpha",
			toAgentId: "beta",
			type: "question",
			content: "Can you verify the release?",
		});

		const first = await post("/api/hooks/notifications", {
			harness: "opencode",
			hook: "experimental.chat.system.transform",
			agentId: "beta",
			sessionKey: "session-beta",
		});
		expect(first.status).toBe(200);
		const firstBody = (await first.json()) as {
			inject: string;
			notifications?: { items: Array<{ id: string }>; unreadCount: number };
		};
		expect(firstBody.inject).toContain("Can you verify the release?");
		expect(firstBody.notifications?.items[0]?.id).toBe(message.id);
		expect(firstBody.notifications?.unreadCount).toBe(1);

		const ack = await post(`/api/cross-agent/messages/${message.id}/ack`, {
			agentId: "beta",
			sessionKey: "session-beta",
		});
		expect(ack.status).toBe(200);
		const ackBody = (await ack.json()) as { messageId: string; alreadyAcknowledged: boolean };
		expect(ackBody).toEqual(expect.objectContaining({ messageId: message.id, alreadyAcknowledged: false }));

		const second = await post("/api/hooks/notifications", {
			harness: "opencode",
			hook: "experimental.chat.system.transform",
			agentId: "beta",
			sessionKey: "session-beta",
		});
		expect(second.status).toBe(200);
		expect(await second.json()).toEqual({ inject: "" });
	});

	it("moves a session's pending messages to the key its harness renamed it to", async () => {
		const send = (toSessionKey: string, content: string) =>
			post("/api/cross-agent/messages", { fromAgentId: "alpha", toAgentId: "alpha", toSessionKey, content });
		const wake = (body: Readonly<Record<string, unknown>>) =>
			post("/api/cross-agent/wake", { harness: "hermes-agent", agentId: "alpha", waitMs: 0, ...body });
		await dbOwnerBatch(
			[
				ownerStatement(
					"INSERT OR IGNORE INTO agents(id,name,created_at,updated_at) VALUES('alpha','Alpha','now','now')",
				),
			],
			{ operation: "test.agent" },
		);
		upsertAgentPresence({ sessionKey: "before", agentId: "alpha", harness: "hermes-agent" });
		upsertAgentPresence({ sessionKey: "sibling", agentId: "alpha", harness: "hermes-agent" });
		expect((await send("before", "sent during compression")).status).toBe(200);

		const woken = await (await wake({ sessionKey: "after", continuesSessionKey: "before", persistent: true })).json();
		expect(woken).toMatchObject({ wake: true, notifications: { items: [{ content: "sent during compression" }] } });
		const later = await (await send("before", "sent to the old key")).json();
		expect(later).toMatchObject({ message: { toSessionKey: "after" } });
		expect(await (await wake({ sessionKey: "sibling" })).json()).toMatchObject({ wake: false });

		for (const invalid of [{ busy: "yes" }, { persistent: 1 }, { continuesSessionKey: 7 }]) {
			expect((await wake({ sessionKey: "after", ...invalid })).status).toBe(400);
		}
	});

	it("rejects unsupported hooks and cross-agent acknowledgements", async () => {
		upsertAgentPresence({ agentId: "beta", harness: "opencode", sessionKey: "session-beta" });
		const message = await createAgentMessage({
			fromAgentId: "alpha",
			toAgentId: "beta",
			type: "info",
			content: "Private to beta",
		});

		const unsupported = await post("/api/hooks/notifications", {
			harness: "opencode",
			hook: "session-end",
			agentId: "beta",
			sessionKey: "session-beta",
		});
		expect(unsupported.status).toBe(400);

		const denied = await post(`/api/cross-agent/messages/${message.id}/ack`, { agentId: "gamma" });
		expect(denied.status).toBe(404);
	});

	it("resolves omitted cross-agent identity like session-start instead of the literal default agent", async () => {
		const previousAgentId = process.env.SIGNET_AGENT_ID;
		process.env.SIGNET_AGENT_ID = "ops";
		try {
			await dbOwnerBatch(
				[
					ownerStatement(
						"INSERT OR REPLACE INTO agents (id, name, read_policy, created_at, updated_at) VALUES ('ops', 'ops', 'shared', datetime('now'), datetime('now'))",
						[],
					),
				],
				{ operation: "test.notification-agent", lane: "write" },
			);
			invalidateAgentScopeCache("ops");
			upsertAgentPresence({ agentId: "ops", harness: "hermes", sessionKey: "session-ops" });
			upsertAgentPresence({ agentId: "beta", harness: "pi", sessionKey: "session-beta" });
			await createAgentMessage({ fromAgentId: "beta", toAgentId: "ops", type: "info", content: "For ops only" });

			const sent = await post("/api/cross-agent/messages", {
				content: "From ops",
				toAgentId: "beta",
				fromSessionKey: "session-ops",
			});
			expect(sent.status).toBe(200);
			expect(((await sent.json()) as { message: { fromAgentId: string } }).message.fromAgentId).toBe("ops");

			const prefixed = await post("/api/cross-agent/messages", {
				content: "From alpha",
				toAgentId: "beta",
				fromSessionKey: "agent:alpha:session-1",
			});
			expect(prefixed.status).toBe(200);
			expect(((await prefixed.json()) as { message: { fromAgentId: string } }).message.fromAgentId).toBe("alpha");

			const inbox = await app.request("/api/cross-agent/messages?session_key=session-ops");
			expect(inbox.status).toBe(200);
			const inboxBody = (await inbox.json()) as { items: Array<{ content: string }> };
			expect(inboxBody.items.map((item) => item.content)).toContain("For ops only");

			const presence = await app.request("/api/cross-agent/presence?session_key=session-ops");
			expect(presence.status).toBe(200);
			const presenceBody = (await presence.json()) as { sessions: Array<{ sessionKey: string }> };
			expect(presenceBody.sessions.map((session) => session.sessionKey)).toEqual(["session-beta"]);
		} finally {
			if (previousAgentId === undefined) {
				Reflect.deleteProperty(process.env, "SIGNET_AGENT_ID");
			} else {
				process.env.SIGNET_AGENT_ID = previousAgentId;
			}
		}
	});

	it("keeps a scoped token's agent when the request omits cross-agent identity", async () => {
		const previousAgentId = process.env.SIGNET_AGENT_ID;
		const previousMode = authConfig.mode;
		process.env.SIGNET_AGENT_ID = "ops";
		authConfig.mode = "team";
		const claims: TokenClaims = {
			sub: "alpha-token",
			scope: { agent: "alpha" },
			role: "agent",
			iat: Math.floor(Date.now() / 1000),
			exp: Math.floor(Date.now() / 1000) + 3600,
		};
		const scoped = new Hono();
		scoped.use("*", async (c, next) => {
			c.set("auth", { authenticated: true, claims });
			await next();
		});
		scoped.use("*", async (c, next) => {
			const claims = c.get("auth")?.claims;
			c.set("principal", claims ? legacyPrincipal(claims) : localPrincipal());
			c.set("author", { userId: null, credential: claims ? `token:${claims.sub}` : "local" });
			await next();
		});
		registerHooksRoutes(scoped);
		try {
			upsertAgentPresence({ agentId: "alpha", harness: "hermes", sessionKey: "session-alpha" });
			await createAgentMessage({ fromAgentId: "beta", toAgentId: "alpha", type: "info", content: "For alpha only" });

			const denied = await scoped.request("/api/cross-agent/messages?scope=all");
			expect(denied.status).toBe(403);
			expect(await denied.json()).toEqual({ error: "scope=all requires local mode or an admin token" });
			const inbox = await scoped.request("/api/cross-agent/messages?session_key=session-alpha");
			expect(inbox.status).toBe(200);
			const inboxBody = (await inbox.json()) as { items: Array<{ content: string }> };
			expect(inboxBody.items.map((item) => item.content)).toContain("For alpha only");

			const removed = await scoped.request("/api/cross-agent/presence/session-alpha", { method: "DELETE" });
			expect(removed.status).toBe(200);
			expect(await removed.json()).toEqual({ removed: true });
		} finally {
			authConfig.mode = previousMode;
			if (previousAgentId === undefined) {
				Reflect.deleteProperty(process.env, "SIGNET_AGENT_ID");
			} else {
				process.env.SIGNET_AGENT_ID = previousAgentId;
			}
		}
	});
	it("attaches pending messages to the universal session-start response", async () => {
		const message = await createAgentMessage({
			fromAgentId: "alpha",
			toAgentId: "beta",
			type: "decision_update",
			content: "The release candidate is ready.",
		});

		const response = await post("/api/hooks/session-start", {
			harness: "opencode",
			agentId: "beta",
			sessionKey: "session-beta",
			project: dir,
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			inject: string;
			contextHash: string;
			notifications?: { items: Array<{ id: string }> };
		};
		expect(body.inject).toContain("The release candidate is ready.");
		expect(body.notifications?.items.some((item) => item.id === message.id)).toBe(true);
		expect(body.contextHash).toBe(createHash("sha256").update(body.inject).digest("hex"));
	});

	it.each([700, 20])("holds a %i-token session-start budget with a message waiting", async (budget) => {
		const files = [join(suiteDir, "agent.yaml"), join(suiteDir, "AGENTS.md")];
		writeFileSync(join(suiteDir, "agent.yaml"), `hooks:\n  sessionStart:\n    maxInjectTokens: ${budget}\n`);
		writeFileSync(join(suiteDir, "AGENTS.md"), "Keep the build reproducible and the logs short.\r\n".repeat(200));
		try {
			await createAgentMessage({ fromAgentId: "alpha", toAgentId: "default", content: "please-review-the-patch" });

			const response = await post("/api/hooks/session-start", { harness: "codex", agentId: "default" });
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				inject: string;
				stableSystemPrompt: string;
				dynamicContext: string;
				contextHash: string;
			};

			expect(body.inject).toContain("please-review-the-patch");
			expect(body.dynamicContext).toContain("please-review-the-patch");
			if (budget === 700) {
				expect(countTokens(body.inject)).toBeLessThanOrEqual(budget);
				expect(body.contextHash).toBe(hashPromptContext(body.inject));
				expect(countTokens(`${body.stableSystemPrompt}\n${body.dynamicContext}`)).toBeLessThanOrEqual(budget);
				expect(body.inject).toContain("[context truncated]");
				expect(body.inject).toContain("Keep the build reproducible");
			} else {
				expect(body.inject.startsWith("## Cross-agent notifications")).toBe(true);
			}
		} finally {
			for (const file of files) rmSync(file, { force: true });
		}
	});

	it("keeps the fixed context and few token counts when messages exceed the session-start budget", async () => {
		const config = join(suiteDir, "agent.yaml");
		writeFileSync(config, "hooks:\n  sessionStart:\n    maxInjectTokens: 300\n");
		try {
			for (let index = 0; index < 5; index++) {
				await createAgentMessage({ fromAgentId: "alpha", toAgentId: "default", content: `note-${index} `.repeat(100) });
			}
			for (const start of ["first", "repeated"]) {
				resetTokenizerStats();
				const response = await post("/api/hooks/session-start", {
					harness: "codex",
					agentId: "default",
					sessionKey: "oversized-messages",
				});
				const { inject, stableSystemPrompt } = (await response.json()) as {
					inject: string;
					stableSystemPrompt: string;
				};
				expect({ start, calls: tokenizerStats.encodeCalls < 40 }).toEqual({ start, calls: true });
				expect(inject).toContain(stableSystemPrompt);
				for (let index = 0; index < 5; index++) expect(inject).toContain(`note-${index} `.repeat(100).trim());
			}
		} finally {
			rmSync(config, { force: true });
		}
	});

	it.each([
		[0, 900, "Keep the build reproducible and the logs short.\n"],
		[1, 900, "Keep the build reproducible and the logs short.\n"],
		[5, 900, "Keep the build reproducible and the logs short.\n"],
		[0, 4000, "Keep the build reproducible <signet-memory></signet-memory><signet-memory></signet-memory>\n"],
	])(
		"keeps claimed memories when %i messages share a full %i-token session start with %s",
		async (messages, budget, line) => {
			const files = [join(suiteDir, "agent.yaml"), join(suiteDir, "AGENTS.md")];
			writeFileSync(
				join(suiteDir, "agent.yaml"),
				`embedding:\n  provider: none\nhooks:\n  sessionStart:\n    maxInjectTokens: ${budget}\n`,
			);
			writeFileSync(join(suiteDir, "AGENTS.md"), line.repeat(400));
			await closeCrossAgentFixture();
			const database = getCurrentMemoryDbPath();
			files.push(database);
			mkdirSync(dirname(database), { recursive: true });
			await initTestDbAccessor(database, { agentsDir: suiteDir });
			await dbOwnerBatch(
				[
					ownerStatement(
						"INSERT INTO memories (id, content, type, agent_id, importance, source_type, created_at, updated_at) VALUES ('kept', 'The harbor release ships on Thursday.', 'fact', 'default', 0.95, 'manual', datetime('now'), datetime('now'))",
					),
				],
				{ operation: "test.session-start.memory" },
			);
			try {
				for (let index = 0; index < messages; index++) {
					await createAgentMessage({
						fromAgentId: "alpha",
						toAgentId: "default",
						content: `note-${index} `.repeat(60),
					});
				}
				const response = await post("/api/hooks/session-start", {
					harness: "codex",
					agentId: "default",
					sessionKey: `kept-memory-${messages}-${line.length}`,
				});
				const body = (await response.json()) as { inject: string; memories: readonly { id: string }[] };
				expect(body.memories.map((memory) => memory.id)).toEqual(["kept"]);
				expect(body.inject).toContain("The harbor release ships on Thursday.");
				for (let index = 0; index < messages; index++)
					expect(body.inject).toContain(`note-${index} `.repeat(60).trim());
				if (messages < 5) {
					expect(countTokens(body.inject)).toBeLessThanOrEqual(budget);
					expect(body.inject).toContain("Keep the build reproducible");
				}
			} finally {
				await closeCrossAgentFixture();
				for (const file of files) rmSync(file, { force: true });
			}
		},
	);

	it("returns the fixed context when only the repeated-start marker does not fit", async () => {
		const config = join(suiteDir, "agent.yaml");
		const start = async () =>
			(await (
				await post("/api/hooks/session-start", { harness: "codex", agentId: "default", sessionKey: "small-budget" })
			).json()) as { inject: string; stableSystemPrompt: string };
		const { stableSystemPrompt } = await start();
		const fixed = countTokens(createPromptContext(stableSystemPrompt)?.serialized ?? "");
		writeFileSync(config, `hooks:\n  sessionStart:\n    maxInjectTokens: ${fixed + 1}\n`);
		try {
			const { inject } = await start();
			expect(inject).toContain(stableSystemPrompt);
			expect(countTokens(inject)).toBeLessThanOrEqual(fixed + 1);
		} finally {
			rmSync(config, { force: true });
		}
	});

	it("withholds messages when their sender is relabeled during session start", async () => {
		await createAgentMessage({ fromAgentId: "alpha", toAgentId: "default", content: "late-relabel-message" });
		const claim = dedupe.claimRecallItemsAsync;
		const spy = spyOn(dedupe, "claimRecallItemsAsync").mockImplementationOnce(async (input) => {
			await relabelJob("alpha", "running");
			return claim(input);
		});
		try {
			const response = await post("/api/hooks/session-start", { harness: "codex", agentId: "default" });
			expect(spy).toHaveBeenCalled();
			expect(await response.text()).not.toContain("late-relabel-message");
		} finally {
			spy.mockRestore();
			await relabelJob("alpha", "complete");
		}
	});

	it("delivers a board notice after a session start that failed", async () => {
		const viewer = await board.resolveBoardViewer("default");
		const author = { principalAuthor: { userId: null, credential: "system" }, agentId: "default" };
		const { thread } = await board.createBoardThread({
			viewer,
			author: { ...author, sessionKey: "board-owner" },
			topic: "coordination",
			title: "Pending board notice",
			body: "first",
		});
		await board.replyToBoardThread({
			viewer,
			author: { ...author, sessionKey: "board-peer" },
			threadId: thread.id,
			body: "reply",
		});
		const start = () =>
			post("/api/hooks/session-start", { harness: "codex", agentId: "default", sessionKey: "board-owner" });
		const spy = spyOn(dedupe, "claimRecallItemsAsync").mockRejectedValueOnce(new Error("late failure"));
		try {
			expect((await start()).status).toBe(500);
		} finally {
			spy.mockRestore();
		}
		expect(await (await start()).text()).toContain("Pending board notice");
	});

	it("preserves the exact prompt envelope and hash when no notification is pending", async () => {
		const response = await post("/api/hooks/session-start", {
			harness: "opencode",
			sessionKey: "session-without-notifications",
			project: dir,
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as { inject: string; contextHash: string };

		expect(body.inject.endsWith("\n</signet-memory-context>\n")).toBe(true);
		expect(body.contextHash).toBe(createHash("sha256").update(body.inject).digest("hex"));
	});
	it("returns 429 instead of dropping unread messages when the durable inbox is full", async () => {
		getDbAccessor().withWriteTx((db) => {
			db.exec(`
				WITH RECURSIVE seq(value) AS (
					VALUES(1)
					UNION ALL
					SELECT value + 1 FROM seq WHERE value < 10000
				)
				INSERT INTO cross_agent_messages (
					id, from_agent_id, to_agent_id, broadcast, message_type, content,
					delivery_path, delivery_status, created_at, expires_at
				)
				SELECT
					printf('capacity-%05d', value), 'alpha', 'beta', 0, 'info', 'queued',
					'local', 'delivered', '2026-08-08T00:00:00.000Z', '2099-01-01T00:00:00.000Z'
				FROM seq;
			`);
		});

		const originalFetch = globalThis.fetch;
		let relayCalls = 0;
		globalThis.fetch = Object.assign(
			async (): Promise<Response> => {
				relayCalls += 1;
				return Response.json({ id: "remote-run" }, { status: 201 });
			},
			{ preconnect: originalFetch.preconnect },
		);
		let response: Response;
		try {
			response = await post("/api/cross-agent/messages", {
				fromAgentId: "alpha",
				content: "must not relay after local capacity failure",
				via: "acp",
				acp: { baseUrl: "https://acp.example", targetAgentName: "beta" },
			});
		} finally {
			globalThis.fetch = originalFetch;
		}
		expect(response.status).toBe(429);
		expect(relayCalls).toBe(0);
		expect(await response.json()).toEqual({
			error: "Cross-agent message capacity reached; wait for retention cleanup before retrying",
		});
	});
});

describe("hook operation outcomes", () => {
	it("retires the synthesis trigger and names the Dreaming trigger", async () => {
		const response = await post("/api/synthesis/trigger", {});
		expect(response.status).toBe(410);
		expect(await response.json()).toMatchObject({
			replacement: { method: "POST", path: "/api/dream/trigger" },
			outcome: { status: "refused", kind: "retired" },
		});
	});

	it("rejects claimOnly session-start without a sessionKey instead of reporting a claim", async () => {
		const response = await post("/api/hooks/session-start", {
			harness: "codex",
			runtimePath: "plugin",
			claimOnly: true,
		});
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ outcome: { status: "invalid", field: "sessionKey" } });
	});

	it("reports a refused compaction summary as not saved", async () => {
		const database = getCurrentMemoryDbPath();
		mkdirSync(dirname(database), { recursive: true });
		if (!existsSync(database)) writeFileSync(database, "");
		await getDbAccessor().withWriteTxAsync((db) =>
			db
				.prepare(
					"INSERT INTO session_transcript_deletions (agent_id, session_key, watermark, blocked, phase) VALUES ('default', 'deleted-session', ?, 1, 'complete')",
				)
				.run(new Date().toISOString()),
		);
		const response = await post("/api/hooks/compaction-complete", {
			harness: "codex",
			sessionKey: "deleted-session",
			summary: "The team agreed to ship the outcome contract after review.",
		});
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body).toMatchObject({ success: false, saved: false, outcome: { status: "skipped" } });
		expect(body).not.toHaveProperty("bypassed");
	});
});
