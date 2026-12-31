import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { transcriptTextSql } from "../../../platform/daemon/src/transcripts/store/transcript-reader";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createToken } from "../../../platform/daemon/src/auth/tokens";
import { OrgDaemon } from "./daemon";
import { record, request, success, text, until } from "./http";

const agentId = "default";

test.each([
	["a project list", { scope: { agent: agentId }, allowedProjects: ["/p/a"] }],
	["an untyped user", { scope: { agent: agentId, user: 5 } }],
	["an untyped project", { scope: { agent: agentId, project: { path: "/p/a" } } }],
	["an untyped agent", { scope: { agent: 5, user: "key-user" } }],
	["an agent outside its scope", { agentId, scope: { user: "key-user" } }],
] as const)(
	"a legacy API key with %s keeps a session that names no project",
	async (_, shape) => {
		const daemon = await OrgDaemon.create();
		try {
			const secret = await readFile(join(daemon.workspace, "runtime/auth-secret"));
			const operator = { bearer: createToken(secret, { sub: "operator", role: "admin", scope: {} }, 600) };
			const minted = success(
				await request(daemon.origin, "/api/auth/api-keys", operator, "POST", {
					name: "key",
					role: "operator",
					...shape,
				}),
				"create API key",
			);
			const key = { bearer: text(record(minted.apiKey).key) };
			const post = async (path: string, body: object) =>
				success(await request(daemon.origin, path, key, "POST", { agentId, ...body }), path);
			const session = { harness: "codex", sessionKey: "projectless" };
			const memory = text((await post("/api/memory/remember", { content: "The projectless fact" })).id);
			await post("/api/hooks/session-start", session);
			expect(
				await post("/api/hooks/user-prompt-submit", { ...session, userMessage: "The first turn" }),
			).not.toHaveProperty("captured");
			await post("/api/hooks/stop", { ...session, lastAssistantMessage: "The reply" });
			const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
			try {
				await until(
					async () =>
						db
							.query(
								`SELECT 1 FROM session_transcripts t WHERE project IS NULL AND ${transcriptTextSql("t")} LIKE '%The first turn%The reply%'`,
							)
							.all().length === 1,
					"both turns captured",
					10_000,
				);
				expect(
					await post("/api/memory/feedback", { sessionKey: session.sessionKey, feedback: { [memory]: 1 } }),
				).toMatchObject({ accepted: 1, rejected: 0 });
				await post("/api/documents", { source_type: "text", content: "The projectless document" });
				success(
					await request(daemon.origin, `/api/memory/${memory}`, key, "PATCH", { importance: 0.7, reason: "test" }),
					"modify",
				);
				success(await request(daemon.origin, `/api/memory/${memory}`, key, "DELETE", { reason: "test" }), "forget");
				await post("/api/hooks/compaction-complete", { ...session, summary: "The compacted summary" });
				await until(
					async () =>
						success(
							await request(
								daemon.origin,
								`/api/sessions/${session.sessionKey}/transcript?agentId=${agentId}&reason=test`,
								key,
								"DELETE",
							),
							"delete transcript",
						).status === "complete",
					"transcript deleted",
					10_000,
				);
				for (const sql of [
					"SELECT session_key FROM session_transcripts",
					"SELECT id FROM session_summaries",
					"SELECT id FROM memories WHERE content='The compacted summary'",
				])
					expect(db.query(sql).all()).toEqual([]);
			} finally {
				db.close();
			}
		} finally {
			await daemon.dispose();
		}
	},
	60_000,
);

test.each([
	["agent", { agentId: "agent-a", scope: { user: "key-user" } }],
	["operator", { agentId: "agent-a" }],
	["admin", { agentId: "agent-a" }],
	["admin", { agentId: "agent-a", scope: { agent: "agent-a" } }],
] as const)(
	"a legacy %s API key bound to an agent as %j reaches no other agent",
	async (role, shape) => {
		const daemon = await OrgDaemon.create();
		try {
			const secret = await readFile(join(daemon.workspace, "runtime/auth-secret"));
			const operator = { bearer: createToken(secret, { sub: "operator", role: "admin", scope: {} }, 600) };
			const admin = async (path: string, body: object) =>
				success(await request(daemon.origin, path, operator, "POST", body), path);
			await admin("/api/memory/remember", { agentId: "agent-b", content: "Other secret", visibility: "private" });
			const shared = text((await admin("/api/memory/remember", { agentId: "agent-b", content: "Other shared" })).id);
			const live = { harness: "codex", runtimePath: "plugin" };
			await admin("/api/hooks/session-start", { ...live, agentId: "agent-b", sessionKey: "other-session" });
			const minted = await admin("/api/auth/api-keys", { name: "key", role, ...shape });
			const key = { bearer: text(record(minted.apiKey).key) };
			const post = (path: string, agent: string, body: object = {}) =>
				request(daemon.origin, path, key, "POST", {
					harness: "codex",
					agentId: agent,
					sessionKey: `${agent}-key`,
					...body,
				});
			const hooks = [
				["session-start", {}],
				["pre-compaction", {}],
				["user-prompt-submit", { userMessage: "What is the other secret?" }],
				["stop", { lastAssistantMessage: "The reply" }],
				["session-end", { lastAssistantMessage: "The end" }],
				["compaction-complete", { summary: "The summary" }],
			] as const;
			for (const [hook, body] of hooks) {
				const denied = await post(`/api/hooks/${hook}`, "agent-b", body);
				expect({ hook, status: denied.status }).toEqual({ hook, status: 403 });
				expect(JSON.stringify(denied.body)).not.toContain("Other");
			}
			expect((await request(daemon.origin, `/api/memory/${shared}`, key)).status).toBe(404);
			expect((await request(daemon.origin, "/api/sessions?agentId=agent-b", key)).status).toBe(403);
			for (const [hook, body] of hooks) success(await post(`/api/hooks/${hook}`, "agent-a", body), hook);
			success(await request(daemon.origin, "/api/sessions?agentId=agent-a", key), "own sessions");
			const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
			try {
				expect(db.query("SELECT DISTINCT agent_id FROM session_transcripts").all()).toEqual([{ agent_id: "agent-a" }]);
			} finally {
				db.close();
			}
		} finally {
			await daemon.dispose();
		}
	},
	60_000,
);

test("a legacy API key whose row names two agents is refused", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const secret = await readFile(join(daemon.workspace, "runtime/auth-secret"));
		const operator = { bearer: createToken(secret, { sub: "operator", role: "admin", scope: {} }, 600) };
		const minted = success(
			await request(daemon.origin, "/api/auth/api-keys", operator, "POST", {
				name: "key",
				agentId: "agent-a",
				scope: { agent: "agent-b" },
			}),
			"create API key",
		);
		const key = { bearer: text(record(minted.apiKey).key) };
		for (const agent of ["agent-a", "agent-b"])
			for (const hook of ["session-start", "stop"])
				expect(
					await request(daemon.origin, `/api/hooks/${hook}`, key, "POST", {
						harness: "codex",
						agentId: agent,
						sessionKey: "two-agents",
						lastAssistantMessage: "The reply",
					}),
				).toMatchObject({ status: 401, body: { error: "api key names two agents", reason: "invalid_credential" } });
	} finally {
		await daemon.dispose();
	}
}, 60_000);

test("a write outside a legacy API key's projects is refused with its reason", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const secret = await readFile(join(daemon.workspace, "runtime/auth-secret"));
		const operator = { bearer: createToken(secret, { sub: "operator", role: "admin", scope: {} }, 600) };
		const minted = success(
			await request(daemon.origin, "/api/auth/api-keys", operator, "POST", {
				name: "key",
				scope: { agent: agentId },
				allowedProjects: ["/p/a"],
			}),
			"create API key",
		);
		const key = { bearer: text(record(minted.apiKey).key) };
		const project = "/p/b";
		const answers = await Promise.all(
			(
				[
					["stop", { lastAssistantMessage: "The reply" }],
					["session-end", { lastAssistantMessage: "The end" }],
					["compaction-complete", { summary: "The summary" }],
					["remember", { content: "The fact" }],
				] as const
			).map(async ([hook, body]) => {
				const session = { harness: "codex", sessionKey: `outside-${hook}`, agentId, project, cwd: project };
				const { status, body: refused } = await request(daemon.origin, `/api/hooks/${hook}`, key, "POST", {
					...session,
					...body,
				});
				return { hook, status, reason: record(refused).reason };
			}),
		);
		expect(answers).toEqual(
			["stop", "session-end", "compaction-complete", "remember"].map((hook) => ({
				hook,
				status: 403,
				reason: "project_not_permitted",
			})),
		);
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			expect(db.query("SELECT session_key FROM session_transcripts").all()).toEqual([]);
			expect(db.query("SELECT id FROM memories").all()).toEqual([]);
		} finally {
			db.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 60_000);
