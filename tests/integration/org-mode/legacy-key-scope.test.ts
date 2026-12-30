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
