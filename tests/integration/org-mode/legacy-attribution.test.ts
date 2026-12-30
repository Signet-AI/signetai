import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createToken } from "../../../platform/daemon/src/auth/tokens";
import { OrgDaemon } from "./daemon";
import { record, request, success, text, until } from "./http";

test("legacy tokens and API keys keep their attribution on documents, prompts and compactions", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const secret = await readFile(join(daemon.workspace, "runtime/auth-secret"));
		const token = (sub: string, role: "admin" | "agent", scope: { agent?: string; user?: string }) => ({
			bearer: createToken(secret, { sub, role, scope }, 600),
		});
		const minted = success(
			await request(daemon.origin, "/api/auth/api-keys", token("operator", "admin", {}), "POST", {
				name: "attributed key",
				role: "agent",
				scope: { agent: "default", user: "key-user" },
				agentId: "default",
			}),
			"create API key",
		);
		for (const [user, credential] of [
			["token-user", token("writer", "agent", { agent: "default", user: "token-user" })],
			["key-user", { bearer: text(record(minted.apiKey).key) }],
		] as const) {
			const post = (path: string, body: object) =>
				request(daemon.origin, path, credential, "POST", { agentId: "default", ...body });
			const session = { harness: "codex", sessionKey: `session-${user}` };
			const document = await post("/api/documents", { source_type: "text", content: `Document by ${user}` });
			expect(document).toMatchObject({ status: 201 });
			success(await post("/api/hooks/session-start", session), "session start");
			success(await post("/api/hooks/user-prompt-submit", { ...session, userMessage: `Prompt by ${user}` }), "prompt");
			success(
				await post("/api/hooks/compaction-complete", { ...session, summary: `Summary by ${user}` }),
				"compaction",
			);
		}
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			const authors = [{ author: "key-user" }, { author: "token-user" }];
			await until(
				async () => db.query("SELECT 1 FROM session_transcripts").all().length === authors.length,
				"both prompts captured",
				10_000,
			);
			for (const sql of [
				"SELECT author_user_id AS author FROM documents ORDER BY author",
				"SELECT author_user_id AS author FROM memories WHERE content LIKE 'Summary by %' ORDER BY author",
				"SELECT speaker_user_id AS author FROM session_transcripts ORDER BY author",
			])
				expect(db.query(sql).all()).toEqual(authors);
		} finally {
			db.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 60_000);
