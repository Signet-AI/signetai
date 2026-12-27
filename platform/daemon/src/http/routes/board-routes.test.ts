import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { closeCrossAgentFixture, createAgentMessage } from "../../agents/cross-agent/__tests__/cross-agent-fixture";
import type { TokenClaims } from "../../auth";
import { localPrincipal, legacyPrincipal } from "../../auth/principal";
import { LOCAL_AUTHOR } from "../../auth/audit-owner";
import { dbOwnerBatch, ownerStatement } from "../../db/owner/runtime";
import { resetBoardStateForTest } from "../../agents/board/board";
import { resetCrossAgentStateForTest, upsertAgentPresence } from "../../agents/cross-agent/messages";
import { consumeSessionEndWake, resetDirectMessageWakeStateForTest } from "../../agents/cross-agent/wake";

import { getEndedSession, markSessionEnded } from "../../sessions/tracker";

const previousSignetPath = process.env.SIGNET_PATH;
const suiteDir = mkdtempSync(join(tmpdir(), "signet-board-routes-suite-"));
process.env.SIGNET_PATH = suiteDir;
const { registerHooksRoutes } = await import("./hooks-routes");
const { registerBoardRoutes } = await import("./board-routes");
const { authConfig } = await import("./state");

let dir = "";
let app: Hono;

beforeEach(async () => {
	dir = mkdtempSync(join(suiteDir, "case-"));
	await initTestDbAccessor(join(dir, "memory.db"), { agentsDir: dir });
	app = new Hono();
	app.use("*", async (c, next) => {
		c.set("author", LOCAL_AUTHOR);
		c.set("principal", localPrincipal());
		await next();
	});
	registerHooksRoutes(app);
	registerBoardRoutes(app);
});

afterEach(async () => {
	resetDirectMessageWakeStateForTest();
	resetBoardStateForTest();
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

async function send(method: string, path: string, body?: Readonly<Record<string, unknown>>): Promise<Response> {
	return app.request(path, {
		method,
		headers: { "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

describe("direct message wake route", () => {
	it("validates input and returns claimed messages as wake text", async () => {
		expect((await send("POST", "/api/cross-agent/wake", { harness: "pi" })).status).toBe(400);
		expect((await send("POST", "/api/cross-agent/wake", { harness: "pi", sessionKey: "s", waitMs: -1 })).status).toBe(
			400,
		);

		upsertAgentPresence({ agentId: "beta", harness: "pi", sessionKey: "beta-1" });
		const message = await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "beta-1", content: "wake up" });
		const response = await send("POST", "/api/cross-agent/wake", {
			harness: "pi",
			sessionKey: "beta-1",
			agentId: "beta",
			waitMs: 0,
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as { wake: boolean; messageIds: string[]; inject: string };
		expect(body.wake).toBe(true);
		expect(body.messageIds).toEqual([message.id]);
		expect(body.inject).toContain("> wake up");

		const again = await send("POST", "/api/cross-agent/wake", {
			harness: "pi",
			sessionKey: "beta-1",
			agentId: "beta",
			waitMs: 0,
		});
		expect(await again.json()).toEqual({ wake: false, reason: "timeout" });

		const released = await send("POST", "/api/cross-agent/wake/release", {
			sessionKey: "beta-1",
			agentId: "beta",
			messageIds: [message.id],
		});
		expect(await released.json()).toEqual({ released: 1 });
		const rewoken = await send("POST", "/api/cross-agent/wake", {
			harness: "pi",
			sessionKey: "beta-2",
			agentId: "beta",
			waitMs: 0,
		});
		expect(((await rewoken.json()) as { wake: boolean }).wake).toBe(false);
		const sameSession = await send("POST", "/api/cross-agent/wake", {
			harness: "pi",
			sessionKey: "beta-1",
			agentId: "beta",
			waitMs: 0,
		});
		expect(((await sameSession.json()) as { messageIds: string[] }).messageIds).toEqual([message.id]);
		expect((await send("POST", "/api/cross-agent/wake/release", { sessionKey: "beta-1" })).status).toBe(400);
		const oversized = await send("POST", "/api/cross-agent/wake/release", {
			sessionKey: "beta-1",
			agentId: "beta",
			messageIds: Array.from({ length: 11 }, (_, index) => `m${index}`),
		});
		expect(oversized.status).toBe(400);
	});
});

describe("cross-agent wake routes under a scoped token", () => {
	async function withAlphaToken(run: (scoped: Hono) => Promise<void>): Promise<void> {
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
			c.set("principal", legacyPrincipal(claims));
			c.set("author", { userId: claims.scope.user ?? null, credential: `token:${claims.sub}` });
			await next();
		});
		registerHooksRoutes(scoped);
		try {
			await run(scoped);
		} finally {
			authConfig.mode = previousMode;
			if (previousAgentId === undefined) Reflect.deleteProperty(process.env, "SIGNET_AGENT_ID");
			else process.env.SIGNET_AGENT_ID = previousAgentId;
		}
	}

	function post(target: Hono, path: string, body: Readonly<Record<string, unknown>>): Promise<Response> {
		return Promise.resolve(
			target.request(path, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
	}

	it("uses the token's agent when presence, wake, release, and acknowledgement omit agentId", async () => {
		await withAlphaToken(async (scoped) => {
			const presence = await post(scoped, "/api/cross-agent/presence", { harness: "pi", sessionKey: "alpha-1" });
			expect(presence.status).toBe(200);
			const message = await createAgentMessage({ fromAgentId: "beta", toSessionKey: "alpha-1", content: "wake alpha" });
			const woke = await post(scoped, "/api/cross-agent/wake", { harness: "pi", sessionKey: "alpha-1", waitMs: 0 });
			expect(woke.status).toBe(200);
			expect(((await woke.json()) as { messageIds: string[] }).messageIds).toEqual([message.id]);
			const released = await post(scoped, "/api/cross-agent/wake/release", {
				sessionKey: "alpha-1",
				messageIds: [message.id],
			});
			expect(await released.json()).toEqual({ released: 1 });
			const acked = await post(scoped, `/api/cross-agent/messages/${message.id}/ack`, { sessionKey: "alpha-1" });
			expect(acked.status).toBe(200);
		});
	});

	it("does not let a token for one agent consume another agent's session-end wake", async () => {
		upsertAgentPresence({ agentId: "beta", harness: "codex", sessionKey: "codex-beta" });
		await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "codex-beta", content: "continue" });
		const woke = await send("POST", "/api/cross-agent/wake", {
			harness: "codex",
			sessionKey: "codex-beta",
			agentId: "beta",
			waitMs: 0,
		});
		expect(((await woke.json()) as { wake: boolean }).wake).toBe(true);
		await withAlphaToken(async (scoped) => {
			const end = (sessionKey: string, suppliedIdentity: Readonly<Record<string, string>>) =>
				post(scoped, "/api/hooks/session-end", {
					harness: "codex",
					sessionKey,
					...suppliedIdentity,
					runtimePath: "legacy",
					reason: "stop",
				});
			expect((await end("codex-beta", { agentId: "beta" })).status).toBe(403);
			for (const suppliedIdentity of [{ agentId: "alpha" }, {}]) {
				const shared = await end("codex-beta", suppliedIdentity);
				const unknown = await end("codex-unknown", suppliedIdentity);
				expect({ status: shared.status, body: await shared.text() }).toEqual({
					status: unknown.status,
					body: await unknown.text(),
				});
			}
		});
		expect(getEndedSession("codex-beta", "beta")).toBeUndefined();
		expect(consumeSessionEndWake("beta", "codex-beta")).toBe(true);
	});
});

describe("wake and session-end ordering", () => {
	it("still ends a session that was woken well before its session-end", async () => {
		upsertAgentPresence({ agentId: "beta", harness: "claude-code", sessionKey: "cc-1" });
		await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "cc-1", content: "earlier" });
		const woke = await send("POST", "/api/cross-agent/wake", {
			harness: "claude-code",
			sessionKey: "cc-1",
			agentId: "beta",
			waitMs: 0,
		});
		expect(((await woke.json()) as { wake: boolean }).wake).toBe(true);
		await Bun.sleep(2_200);
		const ended = await send("POST", "/api/hooks/session-end", {
			harness: "claude-code",
			sessionKey: "cc-1",
			agentId: "beta",
			runtimePath: "legacy",
			reason: "exit",
		});
		expect(ended.status).toBe(200);
		expect(getEndedSession("cc-1", "beta")).toBeDefined();
	});

	it("keeps a Codex session open when its Stop wake landed seconds before session-end", async () => {
		upsertAgentPresence({ agentId: "beta", harness: "codex", sessionKey: "codex-2" });
		const end = async () =>
			send("POST", "/api/hooks/session-end", {
				harness: "codex",
				sessionKey: "codex-2",
				agentId: "beta",
				runtimePath: "legacy",
				reason: "stop",
			});
		expect((await end()).status).toBe(200);
		expect(getEndedSession("codex-2", "beta")).toBeDefined();
		upsertAgentPresence({ agentId: "beta", harness: "codex", sessionKey: "codex-2" });
		await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "codex-2", content: "continue" });
		const woke = await send("POST", "/api/cross-agent/wake", {
			harness: "codex",
			sessionKey: "codex-2",
			agentId: "beta",
			waitMs: 0,
		});
		expect(((await woke.json()) as { wake: boolean }).wake).toBe(true);
		await Bun.sleep(2_200);
		expect((await end()).status).toBe(200);
		expect(getEndedSession("codex-2", "beta")).toBeUndefined();
		expect((await end()).status).toBe(200);
		expect(getEndedSession("codex-2", "beta")).toBeDefined();
	});

	it("counts a Codex Stop wake once even when the next Stop shares its millisecond", async () => {
		const clock = spyOn(Date, "now").mockReturnValue(Date.now());
		try {
			upsertAgentPresence({ agentId: "beta", harness: "codex", sessionKey: "codex-same-ms" });
			await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "codex-same-ms", content: "continue" });
			const woke = await send("POST", "/api/cross-agent/wake", {
				harness: "codex",
				sessionKey: "codex-same-ms",
				agentId: "beta",
				waitMs: 0,
			});
			expect(((await woke.json()) as { wake: boolean }).wake).toBe(true);
			const end = () =>
				send("POST", "/api/hooks/session-end", {
					harness: "codex",
					sessionKey: "codex-same-ms",
					agentId: "beta",
					runtimePath: "legacy",
					reason: "stop",
				});
			expect((await end()).status).toBe(200);
			expect(getEndedSession("codex-same-ms", "beta")).toBeUndefined();
			expect((await end()).status).toBe(200);
			expect(getEndedSession("codex-same-ms", "beta")).toBeDefined();
		} finally {
			clock.mockRestore();
		}
	});

	it("keeps a session open when a direct message woke it during its session-end", async () => {
		upsertAgentPresence({ agentId: "beta", harness: "codex", sessionKey: "codex-1" });
		markSessionEnded("codex-1", "legacy", "beta");
		expect(getEndedSession("codex-1", "beta")).toBeDefined();
		await createAgentMessage({ fromAgentId: "alpha", toSessionKey: "codex-1", content: "continue please" });
		const woke = await send("POST", "/api/cross-agent/wake", {
			harness: "codex",
			sessionKey: "codex-1",
			agentId: "beta",
			waitMs: 0,
		});
		expect(((await woke.json()) as { wake: boolean }).wake).toBe(true);
		expect(getEndedSession("codex-1", "beta")).toBeUndefined();

		const ended = await send("POST", "/api/hooks/session-end", {
			harness: "codex",
			sessionKey: "codex-1",
			agentId: "beta",
			runtimePath: "legacy",
			reason: "stop",
		});
		expect(ended.status).toBe(200);
		expect(getEndedSession("codex-1", "beta")).toBeUndefined();
	});
});

describe("message board routes", () => {
	it("creates, replies, lists, updates, and deletes through HTTP with operator-only deletion", async () => {
		const created = await send("POST", "/api/board/threads", {
			agentId: "alpha",
			sessionKey: "a1",
			harness: "claude-code",
			topic: "release",
			title: "Checklist",
			body: "What is left?",
			tags: "release, blocking",
		});
		expect(created.status).toBe(201);
		const { thread, post } = (await created.json()) as { thread: { id: string; tags: string[] }; post: { id: string } };
		expect(thread.tags).toEqual(["blocking", "release"]);

		const reply = await send("POST", `/api/board/threads/${thread.id}/posts`, {
			agentId: "alpha",
			sessionKey: "a2",
			body: "Docs.",
			replyToPostId: post.id,
		});
		expect(reply.status).toBe(201);

		const list = await send("GET", "/api/board/threads?agent_id=alpha&topic=release");
		expect(((await list.json()) as { total: number }).total).toBe(1);
		expect((await send("GET", "/api/board/threads?status=bogus")).status).toBe(400);

		const detail = await send("GET", `/api/board/threads/${thread.id}?scope=all`);
		expect(((await detail.json()) as { posts: unknown[] }).posts).toHaveLength(2);

		const forbidden = await send("PATCH", `/api/board/threads/${thread.id}`, { agentId: "beta", status: "resolved" });
		expect(forbidden.status).toBe(404);
		for (const body of [
			{ agentId: "alpha", status: 123, pinned: true },
			{ agentId: "alpha", title: 7 },
			{ agentId: "alpha", tags: null },
		]) {
			expect((await send("PATCH", `/api/board/threads/${thread.id}`, body)).status).toBe(400);
		}
		const readDetail = (await (await send("GET", `/api/board/threads/${thread.id}?agent_id=alpha`)).json()) as {
			readThroughPostId?: string;
		};
		expect(readDetail.readThroughPostId).toBeTruthy();
		const readThrough = await send("POST", `/api/board/threads/${thread.id}/read`, {
			agentId: "alpha",
			throughPostId: readDetail.readThroughPostId,
		});
		expect(((await readThrough.json()) as { lastReadPostId: string }).lastReadPostId).toBe(
			readDetail.readThroughPostId ?? "",
		);
		expect(
			(await send("POST", `/api/board/threads/${thread.id}/read`, { agentId: "alpha", throughPostId: "nope" })).status,
		).toBe(400);
		expect((await send("POST", `/api/board/threads/${thread.id}/read`, { agentId: "alpha", through: 5 })).status).toBe(
			400,
		);
		const resolved = await send("PATCH", `/api/board/threads/${thread.id}`, { agentId: "alpha", status: "resolved" });
		expect(((await resolved.json()) as { thread: { status: string } }).thread.status).toBe("resolved");

		expect((await send("DELETE", `/api/board/threads/${thread.id}?agent_id=alpha`)).status).toBe(403);
		const deleted = await send("DELETE", `/api/board/threads/${thread.id}?scope=all`);
		expect(await deleted.json()).toEqual({ threadId: thread.id, deletedPosts: 2 });
		expect((await send("GET", `/api/board/threads/${thread.id}?scope=all`)).status).toBe(404);
	});

	it("rejects invalid board input with 400", async () => {
		expect((await send("POST", "/api/board/threads", { topic: "Not Valid", title: "x", body: "y" })).status).toBe(400);
		expect((await send("POST", "/api/board/threads", { topic: "ok", title: "x", body: "y", tags: 4 })).status).toBe(
			400,
		);
		expect((await send("POST", "/api/board/threads", { topic: "ok", title: "x" })).status).toBe(400);
	});
});

async function relabelJob(sender: string, status: "running" | "complete"): Promise<void> {
	const at = new Date().toISOString();
	const params = { op: "enqueue", id: "cls_board", target: { kind: "agent", id: sender, agentId: sender } };
	await dbOwnerBatch(
		[
			ownerStatement("INSERT OR IGNORE INTO classifications(id,name) VALUES('cls_board','Board')"),
			ownerStatement(
				"INSERT OR REPLACE INTO org_jobs(id,kind,status,params_json,created_at,started_at) VALUES('job_board','classify',?,?,?,?)",
				[status, JSON.stringify(params), at, at],
			),
		],
		{ operation: "test.relabel-job" },
	);
}

describe("board relabel barrier", () => {
	it("holds promoted message content until the sender's job completes", async () => {
		const message = await createAgentMessage({
			fromAgentId: "alpha",
			toAgentId: "default",
			content: "promoted-secret",
		});
		const created = await send("POST", "/api/board/threads", {
			agentId: "default",
			topic: "notes",
			title: "promoted-title",
			fromMessageId: message.id,
		});
		expect(created.status).toBe(201);
		const threadId = ((await created.json()) as { thread: { id: string } }).thread.id;
		upsertAgentPresence({ agentId: "default", harness: "pi", sessionKey: "other" });
		const reply = await send("POST", `/api/board/threads/${threadId}/posts`, {
			agentId: "default",
			sessionKey: "other",
			body: "noted",
		});
		expect(reply.status).toBe(201);
		const paths = [
			"/api/board/topics?agent_id=default",
			"/api/board/threads?agent_id=default",
			`/api/board/threads/${threadId}?agent_id=default`,
		];
		const reads = async () => Promise.all(paths.map(async (path) => (await send("GET", path)).status));
		const promote = async () =>
			(await send("POST", "/api/board/threads", { agentId: "default", topic: "notes", fromMessageId: message.id }))
				.status;
		const notify = async () =>
			(
				await send("POST", "/api/hooks/user-prompt-submit", {
					harness: "codex",
					agentId: "default",
					userMessage: "any board news?",
				})
			).text();

		await relabelJob("alpha", "running");
		expect(await reads()).toEqual([503, 503, 503]);
		expect(await (await send("GET", paths[2] ?? "")).json()).toMatchObject({ reason: "classification_pending" });
		expect(await promote()).toBe(503);
		expect(await notify()).not.toContain("promoted-title");
		await relabelJob("unrelated", "running");
		expect(await reads()).toEqual([200, 200, 200]);
		await relabelJob("alpha", "complete");
		expect(await reads()).toEqual([200, 200, 200]);
		expect(await notify()).toContain("promoted-title");
	});

	const admitDuring = async (event: string) => {
		await relabelJob("alpha", "complete");
		await dbOwnerBatch(
			[
				ownerStatement(
					`CREATE TRIGGER admit_during AFTER ${event} BEGIN UPDATE org_jobs SET status='running', finished_at=NULL WHERE id='job_board'; END`,
				),
			],
			{ operation: "test.admit-during" },
		);
	};
	const promoted = async () => {
		const message = await createAgentMessage({
			fromAgentId: "alpha",
			toAgentId: "default",
			content: "promoted-secret",
		});
		const created = await send("POST", "/api/board/threads", {
			agentId: "default",
			topic: "notes",
			title: "promoted-title",
			fromMessageId: message.id,
		});
		expect(created.status).toBe(201);
		return { message, threadId: ((await created.json()) as { thread: { id: string } }).thread.id };
	};

	it("refuses replies and edits that would echo a held thread", async () => {
		const { threadId } = await promoted();
		await relabelJob("alpha", "running");
		const reply = await send("POST", `/api/board/threads/${threadId}/posts`, { agentId: "default", body: "noted" });
		const edit = await send("PATCH", `/api/board/threads/${threadId}`, { agentId: "default", pinned: true });
		for (const response of [reply, edit]) {
			expect(response.status).toBe(503);
			const text = await response.text();
			expect(text).toContain("classification_pending");
			expect(text).not.toContain("promoted-title");
		}
		await relabelJob("alpha", "complete");
		const detail = await (await send("GET", `/api/board/threads/${threadId}?agent_id=default`)).json();
		expect(detail).toMatchObject({ thread: { pinned: false, postCount: 1 } });
	});

	it("withholds content when a job starts during a committed reply or edit", async () => {
		const { threadId } = await promoted();
		await admitDuring("INSERT ON board_posts");
		const reply = await send("POST", `/api/board/threads/${threadId}/posts`, { agentId: "default", body: "noted" });
		expect(reply.status).toBe(201);
		expect(await reply.text()).not.toContain("promoted-title");
		await dbOwnerBatch([ownerStatement("DROP TRIGGER admit_during")], { operation: "test.admit-during" });
		await admitDuring("UPDATE ON board_threads");
		const edit = await send("PATCH", `/api/board/threads/${threadId}`, { agentId: "default", pinned: true });
		expect(edit.status).toBe(200);
		expect(await edit.text()).not.toContain("promoted-title");
	});

	it("copies nothing when a job starts between the promotion check and its write", async () => {
		const { message } = await promoted();
		await admitDuring("INSERT ON board_topics");
		const raced = await send("POST", "/api/board/threads", {
			agentId: "default",
			topic: "raced",
			fromMessageId: message.id,
		});
		expect(raced.status).toBe(503);
		await relabelJob("alpha", "complete");
		const list = await (await send("GET", "/api/board/threads?agent_id=default&topic=raced")).json();
		expect(list).toMatchObject({ total: 0 });
	});

	it("promotes a message while another sender's job keeps changing state", async () => {
		const secret = { fromAgentId: "alpha", toAgentId: "default", content: "promoted-secret" };
		const message = await createAgentMessage(secret);
		await createAgentMessage({ fromAgentId: "gamma", toAgentId: "default", content: "other-note" });
		const at = new Date().toISOString();
		await dbOwnerBatch(
			[
				ownerStatement("INSERT OR IGNORE INTO classifications(id,name) VALUES('cls_board','Board')"),
				ownerStatement(
					"INSERT INTO org_jobs(id,kind,status,params_json,created_at,started_at) VALUES('job_other','classify','complete',?,?,?)",
					[JSON.stringify({ id: "cls_board", target: { kind: "agent", id: "gamma", agentId: "gamma" } }), at, at],
				),
				ownerStatement(
					"CREATE TRIGGER churn AFTER INSERT ON board_topics BEGIN UPDATE org_jobs SET status=CASE status WHEN 'complete' THEN 'running' ELSE 'complete' END WHERE id='job_other'; END",
				),
			],
			{ operation: "test.unrelated-churn" },
		);
		const promote = (topic: string) =>
			send("POST", "/api/board/threads", { agentId: "default", topic, fromMessageId: message.id });
		const during = await promote("during");
		expect(during.status).toBe(201);
		expect(await during.text()).toContain("promoted-secret");
		const whileRunning = await promote("running");
		expect(whileRunning.status).toBe(201);
		expect(await whileRunning.text()).toContain("promoted-secret");
	});
});
