import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { convertOverSocket, invite, login, personalDaemon } from "../org-mode/conversion-support.ts";
import { storedTranscript } from "../../../platform/daemon/test-support/transcript-evidence";
import { canonicalTranscriptPath } from "../../../platform/daemon/src/transcripts/store/jsonl";
import { record, request, success, text, until } from "../org-mode/http.ts";

test("member stays authenticated after a personal agent purge", async () => {
	const daemon = await personalDaemon();
	try {
		await convertOverSocket(daemon);
		const admin = await login(daemon, "alice");
		const bob = await invite(daemon, admin, "personal-fixture", "member");
		const original = success(await request(daemon.origin, "/api/auth/whoami", bob), "identity before purge");
		const agentId = text(record(original.agents).defaultWrite);
		success(await request(daemon.origin, `/api/agents/${agentId}`, admin, "PATCH", { archived: true }), "archive");
		const jobId = text(
			success(await request(daemon.origin, `/api/org/agents/${agentId}/purge`, admin, "POST", {}), "purge").jobId,
		);
		await until(
			async () =>
				success(await request(daemon.origin, `/api/org/jobs/${jobId}`, admin), "job status").status === "complete",
			"purge complete",
			10_000,
		);
		const after = await request(daemon.origin, "/api/auth/whoami", bob);
		expect(after.status, JSON.stringify(after.body)).toBe(200);
		const user = record(after.body);
		expect(record(user.user).id).toBe(record(original.user).id);
		const newAgent = text(record(user.agents).defaultWrite);
		expect(newAgent).not.toBe(agentId);
		expect(
			record(success(await request(daemon.origin, "/api/auth/whoami", bob), "identity after reload").agents)
				.defaultWrite,
		).toBe(newAgent);
	} catch (error) {
		console.error(daemon.stderr.slice(-12000));
		throw error;
	} finally {
		await daemon.dispose();
	}
}, 90_000);

test("retired local agent can be purged without restoring it", async () => {
	const daemon = await personalDaemon();
	try {
		const agentId = "retired-route-fixture";
		success(await request(daemon.origin, "/api/agents", {}, "POST", { name: agentId }), "create");
		success(
			await request(daemon.origin, "/api/memory/remember", {}, "POST", { agentId, content: "Retired route fixture" }),
			"remember",
		);
		success(await request(daemon.origin, `/api/agents/${agentId}`, {}, "DELETE"), "archive/remove");
		const result = await request(daemon.origin, `/api/agents/${agentId}?purge=true`, {}, "DELETE");
		expect(result.status, JSON.stringify(result.body)).toBe(200);
		expect(result.body).toMatchObject({ purged: true, rows: { memories: 1 } });
		expect((await request(daemon.origin, "/api/agents", {}, "POST", { name: agentId })).status).toBe(409);
	} catch (error) {
		console.error(daemon.stderr.slice(-12000));
		throw error;
	} finally {
		await daemon.dispose();
	}
}, 90_000);

test("agent purge erases compaction files and rows even without a captured transcript", async () => {
	const daemon = await personalDaemon();
	try {
		const agentId = "compaction-only";
		success(await request(daemon.origin, "/api/agents", {}, "POST", { name: agentId }), "create");
		success(
			await request(daemon.origin, "/api/hooks/compaction-complete", {}, "POST", {
				agentId,
				harness: "codex",
				sessionKey: "compaction-only-session",
				summary: "Compaction evidence fixture",
			}),
			"compact",
		);
		const db = new Database(join(daemon.workspace, "data", "signet.db"), { readonly: true });
		try {
			expect(db.query("SELECT 1 FROM session_transcripts WHERE agent_id=?").get(agentId)).toBeNull();
			const artifacts = db.query<{ source_path: string }, [string]>(
				"SELECT source_path FROM memory_artifacts WHERE agent_id=?",
			);
			const files = artifacts.all(agentId).map(({ source_path }) => join(daemon.workspace, source_path));
			expect(files).toHaveLength(2);
			expect(files.every((path) => existsSync(path))).toBe(true);
			const result = await request(daemon.origin, `/api/agents/${agentId}?purge=true`, {}, "DELETE");
			expect(result.status, JSON.stringify(result.body)).toBe(200);
			expect(artifacts.all(agentId)).toEqual([]);
			expect(files.filter((path) => existsSync(path))).toEqual([]);
		} finally {
			db.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 90_000);

test.each(["key\t", "key\n", "key\u00a0", " padded-key ", "session:session:abc", "session:"])(
	"purge preserves the exact stored association for %j",
	async (sessionKey) => {
		const daemon = await personalDaemon();
		const agentId = "literal-key";
		try {
			success(await request(daemon.origin, "/api/agents", {}, "POST", { name: agentId }), "create");
			success(
				await request(daemon.origin, "/api/hooks/compaction-complete", {}, "POST", {
					agentId,
					harness: "codex",
					sessionKey,
					summary: "Compaction with a literal session key",
				}),
				"compact",
			);
			const dbPath = join(daemon.workspace, "data", "signet.db");
			const paths = () => {
				const db = new Database(dbPath, { readonly: true });
				try {
					return db
						.query<{ source_path: string; session_key: string }, [string]>(
							"SELECT source_path,session_key FROM memory_artifacts WHERE agent_id=?",
						)
						.all(agentId);
				} finally {
					db.close();
				}
			};
			const before = paths();
			expect(before.map((row) => row.session_key)).toEqual([sessionKey, sessionKey]);
			const files = before.map((row) => join(daemon.workspace, row.source_path));
			expect(files.every((file) => existsSync(file))).toBe(true);
			const result = await request(daemon.origin, `/api/agents/${agentId}?purge=true`, {}, "DELETE");
			expect(result.status, JSON.stringify(result.body)).toBe(200);
			expect(paths()).toEqual([]);
			expect(files.some((file) => existsSync(file))).toBe(false);
		} finally {
			await daemon.dispose();
		}
	},
	90_000,
);

test.each([4097, 8193, 100_000])(
	"hooks store and purge a session whose key is %i bytes",
	async (bytes) => {
		const daemon = await personalDaemon();
		const agentId = "long-session-key";
		const key = (name: string) => name.padEnd(bytes, "k");
		try {
			success(await request(daemon.origin, "/api/agents", {}, "POST", { name: agentId }), "create");
			const post = async (path: string, name: string, body: object) => {
				const session = { agentId, harness: "codex", sessionKey: key(name) };
				const reply = await request(daemon.origin, path, {}, "POST", { ...session, ...body });
				expect({ path, status: reply.status }).toEqual({ path, status: 200 });
				return reply.body;
			};
			await post("/api/hooks/user-prompt-submit", "live", { userMessage: "The prompt" });
			expect(await post("/api/hooks/stop", "live", { lastAssistantMessage: "The reply" })).toEqual({ recorded: true });
			await post("/api/hooks/compaction-complete", "compacted", { summary: "Compaction with a long session key" });
			await post("/api/hooks/remember", "live", { content: "The hook fact" });
			await post("/api/memory/remember", "remembered", {
				content: "The fact",
				sourceId: key("remembered"),
				sourceType: "codex",
				transcript: "User: The remembered turn",
			});
			await post("/api/hooks/session-end", "ended", {
				transcript: "User: The question\nAssistant: The answer",
				reason: "session_shutdown",
			});
			await post("/api/hooks/session-end", "closed", { lastAssistantMessage: "The last reply" });
			const db = new Database(join(daemon.workspace, "data", "signet.db"), { readonly: true });
			try {
				const stored = () =>
					Object.fromEntries(
						["live", "remembered", "ended", "closed"].map((name) => [
							name,
							storedTranscript(db, "agent_id = ? AND session_key = ?", agentId, key(name)),
						]),
					);
				const expected = {
					live: "User: The prompt\nAssistant: The reply",
					remembered: "User: The remembered turn",
					ended: "User: The question\nAssistant: The answer",
					closed: "Assistant: The last reply",
				};
				await until(async () => stored().ended !== undefined, "captured the ended session", 20_000);
				expect(stored()).toEqual(expected);
				const rows = db.query<{ source_path: string }, [string, string]>(
					"SELECT source_path FROM memory_artifacts WHERE agent_id=? AND session_key=?",
				);
				const files = rows.all(agentId, key("compacted")).map((row) => join(daemon.workspace, row.source_path));
				expect(files.map((file) => existsSync(file))).toEqual([true, true]);
				const canonical = canonicalTranscriptPath(daemon.workspace, "codex");
				expect(readFileSync(canonical, "utf8")).toContain("The question");
				success(await request(daemon.origin, `/api/agents/${agentId}?purge=true`, {}, "DELETE"), "purge");
				for (const table of ["memory_artifacts", "session_transcripts", "memories"])
					expect(db.query(`SELECT 1 FROM ${table} WHERE agent_id=?`).all(agentId)).toEqual([]);
				expect(files.some((file) => existsSync(file))).toBe(false);
				expect(existsSync(canonical) ? readFileSync(canonical, "utf8") : "").toBe("");
			} finally {
				db.close();
			}
		} catch (error) {
			console.error(
				(daemon.stderr + daemon.stdout)
					.split("\n")
					.filter((line) => /Agent purge could not continue/.test(line))
					.slice(-1)
					.join("\n"),
			);
			throw error;
		} finally {
			await daemon.dispose();
		}
	},
	90_000,
);

test("agent purge finishes a session with more than 64 transcript cleanup pages", async () => {
	const daemon = await personalDaemon();
	const agentId = "artifact-heavy-session";
	const path = join(daemon.workspace, "data", "signet.db");
	try {
		success(await request(daemon.origin, "/api/agents", {}, "POST", { name: agentId }), "create");
		await daemon.stop();
		const seed = new Database(path);
		try {
			seed
				.query(
					"INSERT INTO session_transcripts(agent_id,session_key,content,created_at,harness) VALUES (?,'seed','fixture',datetime('now'),'codex')",
				)
				.run(agentId);
			seed
				.query(`WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<1200)
				INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_key,session_token,captured_at,updated_at)
				SELECT ?,'transcripts/cleanup-fixture-'||i||'.md','hash','compaction','seed','seed','seed',datetime('now'),datetime('now') FROM batch`)
				.run(agentId);
		} finally {
			seed.close();
		}
		await daemon.start();
		const result = await request(daemon.origin, `/api/agents/${agentId}?purge=true`, {}, "DELETE");
		expect(result.status, JSON.stringify(result.body)).toBe(200);
		expect(result.body).toMatchObject({ rows: { memory_artifacts: 1200, session_transcripts: 1 } });
		await daemon.stop();
		const read = new Database(path, { readonly: true });
		try {
			expect(read.query("SELECT 1 FROM memory_artifacts WHERE agent_id=?").get(agentId)).toBeNull();
			expect(read.query("SELECT 1 FROM session_transcript_delete_files WHERE agent_id=?").get(agentId)).toBeNull();
		} finally {
			read.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 90_000);

test("retired-agent pin, feedback, and upload routes refuse permanently without a retry hint", async () => {
	const daemon = await personalDaemon();
	try {
		const agentId = "retired-writer";
		const sessionKey = "feedback-session";
		success(await request(daemon.origin, "/api/agents", {}, "POST", { name: agentId }), "create");
		success(await request(daemon.origin, `/api/agents/${agentId}`, {}, "DELETE"), "retire");
		const paths = [
			[`/api/knowledge/entities/entity-fixture/pin?agent_id=${agentId}`, "POST", {}],
			[`/api/knowledge/entities/entity-fixture/pin?agent_id=${agentId}`, "DELETE", undefined],
			["/api/memory/feedback", "POST", { agentId, sessionKey, feedback: { "memory-fixture": 1 } }],
			[
				"/api/hooks/session-end/uploads",
				"POST",
				{ agentId, sessionKey, harness: "codex", totalBytes: 1, sha256: "a".repeat(64) },
			],
		] as const;
		const replies = [];
		for (const [path, method, body] of paths) {
			const reply = await request(daemon.origin, path, {}, method, body);
			const payload = record(reply.body);
			replies.push([reply.status, payload.error, payload.retryable === true]);
		}
		expect(replies).toEqual(paths.map(() => [409, "agent_write_fenced", false]));
	} finally {
		await daemon.dispose();
	}
}, 90_000);

test("real ontology, compaction and cross-agent writers refuse a purged identity", async () => {
	const daemon = await personalDaemon();
	try {
		const target = "purged-writer";
		const peer = "peer-writer";
		for (const name of [target, peer])
			success(await request(daemon.origin, "/api/agents", {}, "POST", { name }), "create");
		success(await request(daemon.origin, `/api/agents/${target}?purge=true`, {}, "DELETE"), "purge");
		const operation = { operation: "create_entity", payload: { name: "Fence route fixture", entityType: "concept" } };
		const session = { agentId: target, harness: "codex", sessionKey: "presence-fixture" };
		const operations = [
			["/api/ontology/operations/apply", { ...operation, agent_id: target }],
			["/api/ontology/proposals", { ...operation, agent_id: target }],
			["/api/ontology/assertions/fixture/archive", { agent_id: target }],
			[
				"/api/hooks/compaction-complete",
				{ agentId: target, harness: "codex", sessionKey: "compaction-fixture", summary: "Compaction fence fixture" },
			],
			["/api/cross-agent/messages", { fromAgentId: target, toAgentId: peer, content: "Denied sender" }],
			["/api/cross-agent/messages", { fromAgentId: peer, toAgentId: target, content: "Denied receiver" }],
			["/api/cross-agent/presence", { agentId: target, harness: "codex", sessionKey: "presence-fixture" }],
			["/api/hooks/session-start", { agentId: target, harness: "codex", sessionKey: "presence-fixture" }],
			[
				"/api/hooks/user-prompt-submit",
				{ agentId: target, harness: "codex", sessionKey: "presence-fixture", userMessage: "Fence fixture" },
			],
			["/api/hooks/stop", { ...session, lastAssistantMessage: "Fence fixture" }],
			["/api/hooks/session-end", { ...session, lastAssistantMessage: "Fence fixture" }],
			["/api/hooks/remember", { ...session, content: "Fence fixture" }],
			["/api/cross-agent/wake", { agentId: target, harness: "codex", sessionKey: "presence-fixture", waitMs: 0 }],
			["/api/cross-agent/wake/release", { agentId: target, sessionKey: "presence-fixture", messageIds: ["example"] }],
			[`/api/sessions/presence-fixture/renew?agent_id=${target}`, {}],
		] as const;
		const receipts = [];
		for (const [path, body] of operations) {
			const reply = await request(daemon.origin, path, {}, "POST", body);
			receipts.push([path, reply.status, record(reply.body).error]);
		}
		expect(receipts).toEqual(operations.map(([path]) => [path, 409, "agent_write_fenced"]));
		const db = new Database(join(daemon.workspace, "data", "signet.db"), { readonly: true });
		try {
			for (const table of ["entities", "ontology_proposals", "session_context_epochs"]) {
				expect(db.query(`SELECT 1 FROM ${table} WHERE agent_id=?`).get(target)).toBeNull();
			}
			expect(
				db.query("SELECT 1 FROM cross_agent_messages WHERE from_agent_id=?1 OR to_agent_id=?1").get(target),
			).toBeNull();
		} finally {
			db.close();
		}
		success(
			await request(daemon.origin, "/api/ontology/operations/apply", {}, "POST", { ...operation, agent_id: peer }),
			"peer ontology",
		);
		success(
			await request(daemon.origin, "/api/cross-agent/messages", {}, "POST", {
				fromAgentId: peer,
				broadcast: true,
				content: "Peer remains writable",
			}),
			"peer message",
		);
	} catch (error) {
		console.error(daemon.stderr.slice(-12000));
		throw error;
	} finally {
		await daemon.dispose();
	}
}, 90_000);

test("hooks answer while the database owner is busy past their deadline", async () => {
	const daemon = await personalDaemon();
	const removed = "removed-hook-fixture";
	const hook = (name: string, agentId: string) =>
		request(daemon.origin, `/api/hooks/${name}`, {}, "POST", {
			agentId,
			harness: "codex",
			hook: "UserPromptSubmit",
			sessionKey: `busy-${agentId}-${name}`,
			userMessage: "a prompt sent while the owner is busy",
		});
	const hooks = ["session-start", "user-prompt-submit", "notifications"] as const;
	try {
		success(await request(daemon.origin, "/api/agents", {}, "POST", { name: removed }), "create");
		success(await request(daemon.origin, `/api/agents/${removed}`, {}, "DELETE"), "remove");
		for (const name of hooks) expect((await hook(name, removed)).status).toBe(409);
		const { pid } = record(record((await request(daemon.origin, "/health")).body).dbOwner);
		if (typeof pid !== "number") throw new Error("Health does not name the database owner");
		process.kill(pid, "SIGSTOP");
		const content = "a memory saved while the owner is busy";
		const saved = request(daemon.origin, "/api/hooks/remember", {}, "POST", { harness: "codex", content });
		const pending = Promise.all(["default", removed].flatMap((agentId) => hooks.map((name) => hook(name, agentId))));
		const noticeAt = performance.now();
		success(await hook("notifications", "default"), "notifications");
		expect(performance.now() - noticeAt).toBeLessThan(3_000);
		await Bun.sleep(12_000);
		process.kill(pid, "SIGCONT");
		expect((await pending).map(({ status, body }) => ({ status, body }))).toEqual(
			Array.from({ length: hooks.length * 2 }, () => ({ status: 200, body: expect.anything() })),
		);
		expect(record(record((await request(daemon.origin, "/health")).body).dbOwner).pid).toBe(pid);
		for (const name of hooks) expect((await hook(name, removed)).status).toBe(409);
		success(await saved, "remember");
		const db = new Database(join(daemon.workspace, "data", "signet.db"), { readonly: true });
		try {
			expect(db.query("SELECT COUNT(*) AS n FROM memories WHERE content=?").get(content)).toEqual({ n: 1 });
			for (const table of ["session_transcripts", "session_transcript_turns", "session_memories"])
				expect(db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE agent_id=?`).get(removed)).toEqual({ n: 0 });
		} finally {
			db.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 90_000);
