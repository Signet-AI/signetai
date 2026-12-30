import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { personalDaemon } from "../org-mode/conversion-support.ts";
import { record, request, success, text, until } from "../org-mode/http.ts";

test("purging a board thread author rebuilds surviving peer evidence from the scrubbed thread", async () => {
	const daemon = await personalDaemon();
	try {
		for (const name of ["board-author", "board-peer"])
			success(await request(daemon.origin, "/api/agents", {}, "POST", { name, read_policy: "shared" }), "create");
		const thread = success(
			await request(daemon.origin, "/api/board/threads", {}, "POST", {
				agentId: "board-author",
				title: "private title marker",
				body: "private opening marker",
				topic: "general",
			}),
			"thread",
		);
		const id = text(record(thread.thread).id);
		success(
			await request(daemon.origin, `/api/board/threads/${id}/posts`, {}, "POST", {
				agentId: "board-peer",
				body: "durable peer reply marker",
			}),
			"reply",
		);
		const path = join(daemon.workspace, "data", "signet.db");
		const projection = () => {
			const db = new Database(path, { readonly: true });
			try {
				return db
					.query<{ content: string }, []>(
						"SELECT content FROM memory_artifacts WHERE agent_id='board-peer' AND source_kind='board_post' AND content LIKE '%durable peer reply marker%'",
					)
					.get()?.content;
			} finally {
				db.close();
			}
		};
		await until(
			async () => projection()?.includes("private title marker") === true,
			"original peer projection",
			10_000,
		);
		success(await request(daemon.origin, "/api/agents/board-author?purge=true", {}, "DELETE"), "author purge");
		await daemon.restart();
		await until(async () => projection()?.includes("[removed]") === true, "scrubbed peer projection", 10_000);
		expect(projection()).not.toContain("private title marker");
		expect(projection()).not.toContain("private opening marker");
		success(await request(daemon.origin, "/api/agents/board-peer?purge=true", {}, "DELETE"), "peer purge");
		await daemon.stop();
		const db = new Database(path, { readonly: true });
		try {
			expect(db.query("SELECT 1 FROM board_threads WHERE id=?").get(id)).toBeNull();
		} finally {
			db.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 90_000);
