import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { createDbOwnerClient } from "../../platform/daemon/src/db/owner/client";
import { ownerReadOne, ownerRun } from "../../platform/daemon/src/db/owner/sql";
import { dbOwnerTranscriptOperation } from "../../platform/daemon/src/db/owner/runtime";
import type { TranscriptDeleteResult } from "../../platform/daemon/src/transcripts/store/lifecycle";
import { CURRENT_CONFIG_VERSION } from "../../platform/daemon/src/config/migration";

async function fixturePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	await new Promise<void>((done, fail) => server.close((error) => (error ? fail(error) : done())));
	if (!address || typeof address === "string" || address.port === 3850) throw new Error("Missing fixture port");
	return address.port;
}

async function stop(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
	const exit = new Promise<void>((resolve) => child.once("close", () => resolve()));
	process.kill(-child.pid, signal);
	let exited = false;
	await Promise.race([
		exit.then(() => {
			exited = true;
		}),
		Bun.sleep(4000),
	]);
	if (!exited) {
		process.kill(-child.pid, "SIGKILL");
		await exit;
	}
}

test.each(["prefix", "cleanup"])(
	"daemon resumes a 60 MiB transcript left in %s after owner loss",
	async (phase) => {
		const root = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "signet-row-restart-"));
		const workspace = join(root, "w");
		const home = join(root, "h");
		const dbPath = join(workspace, "data", "signet.db");
		mkdirSync(join(workspace, "data"), { recursive: true });
		mkdirSync(home);
		writeFileSync(join(workspace, "workspace-layout.json"), '{"version":2}');
		writeFileSync(
			join(workspace, "agent.yaml"),
			`version: 1\nconfigVersion: ${CURRENT_CONFIG_VERSION}\nembedding:\n  provider: none\nharnesses: []\nauth:\n  mode: local\nmemory:\n  dreaming:\n    enabled: false\n  pipelineV2:\n    enabled: false\n`,
		);
		const opts = { operation: "test.transcript.restart", deadlineMs: 10_000 } as const;
		const open = async () => {
			const client = createDbOwnerClient({ dbPath });
			await client.start();
			await client.initialize(workspace);
			return client;
		};
		let owner: Awaited<ReturnType<typeof open>> | undefined;
		let daemon: ChildProcess | undefined;
		let logs = "";
		try {
			owner = await open();
			await ownerRun(
				owner,
				`INSERT INTO session_transcripts(agent_id,session_key,created_at,updated_at,harness,content,turn_storage,turn_revision,turn_count,content_bytes)
			VALUES ('default','same','2020-01-01','2020-01-01','test','',1,1,960,62914559),('other','same','2020-01-01','2020-01-01','test','',1,1,1,10)`,
				[],
				opts,
			);
			for (let start = 0; start < 960; start += 16) {
				await ownerRun(
					owner,
					`WITH RECURSIVE positions(i) AS (VALUES(?1) UNION ALL SELECT i+1 FROM positions WHERE i<?1+15)
				INSERT INTO session_transcript_turns(agent_id,session_key,position,part,revision,role,turn_hash,content)
				SELECT 'default','same',CAST(printf('%04d',i) AS BLOB),0,1,'user',zeroblob(32),char(10)||'User: '||printf('%065529d',i) FROM positions`,
					[start],
					opts,
				);
			}
			await ownerRun(
				owner,
				`INSERT INTO session_transcript_turns(agent_id,session_key,position,part,revision,role,turn_hash,content)
			VALUES ('other','same',x'80',0,1,'user',zeroblob(32),char(10)||'User: keep')`,
				[],
				opts,
			);
			const request = {
				kind: "session_transcript_delete",
				input: { basePath: workspace, agentId: "default", sessionKey: "same", hard: true, changedBy: "test" },
			} as const;
			const started = performance.now();
			const pending =
				phase === "prefix"
					? await owner.submit<TranscriptDeleteResult>(request, { ...opts, lane: "write" }).result
					: await dbOwnerTranscriptOperation<TranscriptDeleteResult>(owner, request, opts);
			expect(pending.status).toBe("pending");
			console.log(`deletion ${phase} request: ${Math.round(performance.now() - started)} ms`);
			expect(
				await ownerReadOne(
					owner,
					"SELECT phase FROM session_transcript_deletions WHERE agent_id='default' AND session_key='same'",
					[],
					opts,
				),
			).toEqual({ phase });
			const pid = owner.health().pid;
			if (pid === null) throw new Error("No deletion owner PID");
			process.kill(pid, "SIGKILL");
			await owner.close();
			owner = undefined;
			const port = await fixturePort();
			const url = `http://127.0.0.1:${port}`;
			const env = {
				...process.env,
				HOME: home,
				SIGNET_PATH: workspace,
				SIGNET_HOST: "127.0.0.1",
				SIGNET_BIND: "127.0.0.1",
				SIGNET_PORT: String(port),
				SIGNET_DAEMON_URL: url,
				SIGNET_TELEMETRY_OPTOUT: "1",
			};
			for (const key of ["HERMES_HOME", "CODEX_HOME", "SIGNET_WORKSPACE", "DBUS_SESSION_BUS_ADDRESS"])
				Reflect.deleteProperty(env, key);
			daemon = spawn(process.execPath, ["src/daemon.ts"], {
				cwd: resolve(import.meta.dir, "../../platform/daemon"),
				env,
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
			for (const stream of [daemon.stdout, daemon.stderr])
				stream?.on("data", (chunk: Buffer) => {
					logs = (logs + chunk.toString()).slice(-40_000);
				});
			let healthy = false;
			for (let step = 0; step < 200 && daemon.exitCode === null; step++) {
				try {
					const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) });
					const health = z
						.object({ status: z.string(), pid: z.number(), agentsDir: z.string() })
						.parse(await response.json());
					expect(health.pid).toBe(daemon.pid);
					expect(health.agentsDir).toBe(workspace);
					if (health.status === "healthy") {
						healthy = true;
						break;
					}
				} catch (error) {
					if (!(error instanceof TypeError) && !(error instanceof DOMException)) throw error;
				}
				await Bun.sleep(50);
			}
			expect(healthy, logs).toBe(true);
			expect(
				(await fetch(`${url}/api/sessions/same/transcript?agentId=default`, { signal: AbortSignal.timeout(5000) }))
					.status,
			).toBe(404);
			const response = await fetch(`${url}/api/diagnostics/transcripts?agentId=default`, {
				signal: AbortSignal.timeout(5000),
			});
			expect(response.ok, await response.clone().text()).toBe(true);
			expect(await response.json()).toMatchObject({ sessionStore: { rows: 0 } });
			await Bun.sleep(9000);
			await stop(daemon, "SIGTERM");
			owner = await open();
			expect(
				await ownerReadOne(
					owner,
					"SELECT phase FROM session_transcript_deletions WHERE agent_id='default' AND session_key='same'",
					[],
					opts,
				),
				logs,
			).toEqual({ phase: "complete" });
			expect(
				await ownerReadOne(
					owner,
					"SELECT count(*) AS survivors,SUM(agent_id='other') AS other FROM session_transcript_turns",
					[],
					opts,
				),
			).toEqual({ survivors: 1, other: 1 });
		} finally {
			if (daemon) await stop(daemon, "SIGKILL");
			await owner?.close();
			rmSync(root, { recursive: true, force: true });
		}
	},
	55_000,
);
