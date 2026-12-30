import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { personalDaemon } from "../org-mode/conversion-support.ts";
import { request, success } from "../org-mode/http.ts";

const root = join(import.meta.dir, "../../..");

test("local agent purge reports admission and waits for its durable terminal receipt", async () => {
	const daemon = await personalDaemon();
	const agentId = "cli-purge-fixture";
	const path = join(daemon.workspace, "data", "signet.db");
	try {
		success(await request(daemon.origin, "/api/agents", {}, "POST", { name: agentId }), "create agent");
		await daemon.stop();
		const seed = new Database(path);
		try {
			seed
				.query(`WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<150)
				INSERT INTO session_transcripts(agent_id,session_key,content,created_at,harness)
				SELECT ?,'fixture-'||i,'fixture',datetime('now'),'codex' FROM batch`)
				.run(agentId);
		} finally {
			seed.close();
		}
		await daemon.start();
		const env: NodeJS.ProcessEnv = { ...daemon.env, SIGNET_DAEMON_URL: daemon.origin };
		delete env.SIGNET_DAEMON_ENTRYPOINT;
		const child = Bun.spawn(
			[process.execPath, join(root, "surfaces/cli/src/cli.ts"), "agent", "purge", agentId, "--force"],
			{
				cwd: root,
				env,
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		try {
			const [code, output, diagnostic] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(code, output + diagnostic).toBe(0);
			expect(output + diagnostic).toContain("purge accepted");
			expect(output + diagnostic).toContain(`Agent ${agentId} purged`);
		} finally {
			if (child.exitCode === null) child.kill();
			await child.exited;
		}
		await daemon.stop();
		const read = new Database(path, { readonly: true });
		try {
			expect(read.query("SELECT phase FROM agent_purge_progress WHERE agent_id=?").get(agentId)).toEqual({
				phase: "complete",
			});
			expect(read.query("SELECT 1 FROM session_transcripts WHERE agent_id=?").get(agentId)).toBeNull();
		} finally {
			read.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 90_000);
