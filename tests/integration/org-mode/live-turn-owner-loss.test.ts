import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { storedTranscript } from "../../../platform/daemon/test-support/transcript-evidence";
import { OrgDaemon } from "./daemon";
import { request, until } from "./http";

const reply = "The owner died after storing this reply";
const stop = { harness: "codex", sessionKey: "owner-loss", runtimePath: "plugin", lastAssistantMessage: reply };

async function databaseOwner(daemon: number): Promise<number> {
	const listed = Bun.spawn(["ps", "-o", "pid=,args=", "--ppid", String(daemon)], { stdout: "pipe" });
	const owners = (await new Response(listed.stdout).text()).split("\n").filter((line) => line.includes("db-owner"));
	assert.equal(owners.length, 1, `Expected one database owner: ${owners.join("|")}`);
	return Number.parseInt((owners[0] ?? "").trim(), 10);
}

test.each(["rows", "text"])(
	"a stop whose owner dies between its commit and its answer is answered and stored once (%s)",
	async (storage) => {
		let gate = "";
		let marker = "";
		const daemon = await OrgDaemon.create(async (starting) => {
			const config = join(starting.workspace, "agent.yaml");
			await writeFile(config, (await readFile(config, "utf8")).replace("mode: team", "mode: local"));
			gate = join(starting.root, "gate");
			marker = join(starting.root, "marker");
			starting.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED = marker;
			starting.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_GATE = gate;
			starting.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS = "60000";
		});
		const db = new Database(join(daemon.workspace, "data/signet.db"));
		try {
			db.exec("PRAGMA busy_timeout=5000");
			if (storage === "text")
				db.exec(
					"INSERT INTO session_transcripts(agent_id,session_key,harness,created_at,updated_at,content) VALUES ('default','owner-loss','codex','2020-01-01','2020-01-01','User: earlier')",
				);
			const recorded = db.query("SELECT 1 FROM transcript_capture_jobs WHERE source_identity LIKE 'live-turns:%'");
			const copies = () => storedTranscript(db, "session_key = ?", "owner-loss")?.split(reply).length ?? 1;
			const client = Bun.spawn(
				[
					process.execPath,
					"-e",
					"const [url, body] = process.argv.slice(1); const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body }); console.log(JSON.stringify({ status: r.status, body: await r.json() }));",
					`${daemon.origin}/api/hooks/stop`,
					JSON.stringify(stop),
				],
				{ stdout: "pipe", stderr: "inherit", env: daemon.env },
			);
			const limit = performance.now() + 20_000;
			while (recorded.get() === null) assert(performance.now() < limit, "The stop was not recorded");
			writeFileSync(gate, "");
			await until(
				async () => existsSync(marker) && readFileSync(marker, "utf8") === "result-wait\n",
				"owner paused after its commit",
				20_000,
			);
			expect(recorded.get()).toBeNull();
			expect(copies()).toBe(2);
			expect(client.exitCode).toBeNull();
			const pid = daemon.child?.pid;
			assert(pid);
			process.kill(await databaseOwner(pid), "SIGKILL");
			expect(JSON.parse(await new Response(client.stdout).text())).toEqual({ status: 200, body: { recorded: true } });
			expect(copies()).toBe(2);
			expect(await request(daemon.origin, "/api/hooks/stop", undefined, "POST", stop)).toMatchObject({
				status: 200,
				body: { recorded: true },
			});
			expect(copies()).toBe(2);
		} finally {
			db.close();
			await daemon.dispose();
		}
	},
	120_000,
);
