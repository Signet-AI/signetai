import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { personalDaemon } from "../org-mode/conversion-support";
import { record, request, success, text } from "../org-mode/http";

test("purge erases a shared transcript log while peers can capture", async () => {
	const daemon = await personalDaemon();
	const agentId = "shared-log-victim";
	const peer = "shared-log-peer";
	const harness = "claude-code";
	const relativePath = `transcripts/${harness}/transcript.jsonl`;
	const path = join(daemon.workspace, relativePath);
	try {
		for (const name of [agentId, peer]) {
			success(await request(daemon.origin, "/api/agents", {}, "POST", { name }), "create");
		}
		await daemon.stop();
		const dbPath = join(daemon.workspace, "data", "signet.db");
		const seed = new Database(dbPath);
		try {
			seed
				.query(`WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<700)
				INSERT INTO session_transcripts(agent_id,session_key,content,created_at,harness)
				SELECT ?,'session-'||i,'fixture',datetime('now'),? FROM batch`)
				.run(agentId, harness);
			seed
				.query(`WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<700)
				INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_key,session_token,captured_at,updated_at,harness)
				SELECT ?,?||'#'||i,'hash','transcript','session-'||i,'session-'||i,'session-'||i,datetime('now'),datetime('now'),? FROM batch`)
				.run(agentId, relativePath, harness);
		} finally {
			seed.close();
		}
		const line = (agent: string, key: string, content: string): string =>
			`${JSON.stringify({ agent_id: agent, session_key: key, content })}\n`;
		const kept = line(peer, "peer-bulk", "p".repeat(32_768)).repeat(3200);
		const removed = Array.from({ length: 700 }, (_, i) => line(agentId, `session-${i + 1}`, "victim fixture")).join("");
		await mkdir(dirname(path), { recursive: true });
		await Bun.write(path, kept + removed);
		await daemon.start();
		const capture = (i: number) =>
			request(daemon.origin, "/api/hooks/stop", {}, "POST", {
				agentId: peer,
				harness,
				sessionKey: "peer-live",
				lastAssistantMessage: `A distinct peer capture (${i})`,
			});
		success(await capture(0), "peer capture before purge");
		const started = await request(daemon.origin, `/api/agents/${agentId}?purge=true`, {}, "DELETE", undefined, {
			Prefer: "respond-async",
		});
		expect(started.status, JSON.stringify(started.body)).toBe(202);
		const job = text(record(started.body).jobId);
		const refused: unknown[] = [];
		const deadline = Date.now() + 20_000;
		let phase: unknown;
		for (let i = 1; Date.now() < deadline; i++) {
			const reply = await capture(i);
			if (reply.status !== 200) refused.push(reply.body);
			const current = await request(daemon.origin, `/api/agents/${agentId}?purgeJob=${job}`);
			phase = success(current, "purge progress").phase;
			if (phase === "complete" || phase === "failed") break;
			await Bun.sleep(75);
		}
		expect(phase).toBe("complete");
		expect(refused).toEqual([]);
		const final = await readFile(path, "utf8");
		expect(final.startsWith(kept)).toBe(true);
		expect(final.includes("A distinct peer capture (0)")).toBe(true);
		expect(final.includes("A distinct peer capture (1)")).toBe(true);
		expect(final.includes(`\"agent_id\":\"${agentId}\"`)).toBe(false);
	} finally {
		await daemon.dispose();
	}
}, 40_000);
