import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { createDbOwnerClient, type DbOwnerSubmitOptions } from "../../platform/daemon/src/db/owner/client";
import type { DbOwnerRequest } from "../../platform/daemon/src/db/owner/protocol";
import { ownerReadOne, ownerRun } from "../../platform/daemon/src/db/owner/sql";
import { dbOwnerTranscriptOperation } from "../../platform/daemon/src/db/owner/runtime";
import type { TranscriptDeleteResult } from "../../platform/daemon/src/transcripts/store/lifecycle";
import { CURRENT_CONFIG_VERSION } from "../../platform/core/dist/index.js";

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

test.each(["prefix", "evidence", "memories", "cleanup", "files"])(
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
			const turns = phase === "cleanup" ? 15_360 : 960;
			const batch = turns / 60;
			await ownerRun(
				owner,
				`INSERT INTO session_transcripts(agent_id,session_key,created_at,updated_at,harness,content,turn_storage,turn_revision,turn_count,content_bytes)
			VALUES ('default','same','2020-01-01','2020-01-01','test','',1,1,${turns},62914559),('other','same','2020-01-01','2020-01-01','test','',1,1,1,10)`,
				[],
				opts,
			);
			for (let start = 0; start < turns; start += batch) {
				await ownerRun(
					owner,
					`WITH RECURSIVE positions(i) AS (VALUES(?1) UNION ALL SELECT i+1 FROM positions WHERE i<?1+?2-1)
				INSERT INTO session_transcript_turns(agent_id,session_key,position,part,revision,role,turn_hash,content)
				SELECT 'default','same',CAST(printf('%05d',i) AS BLOB),0,1,'user',zeroblob(32),char(10)||'User: '||printf('%0*d',?3,i) FROM positions`,
					[start, batch, 62_914_560 / turns - 7],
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
			if (phase === "evidence" || phase === "files")
				await ownerRun(
					owner,
					`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?1)
					INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_token,captured_at,content,updated_at)
					SELECT 'default',printf('evidence/test-%d.md',i),printf('%064x',i),'transcript','same','token','2020-01-01','fixture','2020-01-01' FROM n`,
					[phase === "evidence" ? 72 : 8],
					opts,
				);
			if (phase === "memories")
				await ownerRun(
					owner,
					`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<72)
					INSERT INTO memories(id,content,type,agent_id,source_id,source_type,created_at,updated_at,pinned)
					SELECT printf('memory-%d',i),'fixture','fact','default','same','transcript','2020-01-01','2020-01-01',1 FROM n`,
					[],
					opts,
				);
			const activeOwner = owner;
			let longest = 0;
			const submit = activeOwner.submit.bind(activeOwner);
			activeOwner.submit = <Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions) => {
				const started = performance.now();
				const handle = submit<Result>(request, options);
				if (request.kind !== "session_transcript_delete") return handle;
				return {
					...handle,
					result: handle.result.finally(() => {
						longest = Math.max(longest, performance.now() - started);
					}),
				};
			};
			const request = {
				kind: "session_transcript_delete",
				input: {
					basePath: workspace,
					agentId: "default",
					sessionKey: "same",
					hard: true,
					changedBy: "test",
					principal: { kind: "local" },
				},
			} as const;
			const persisted = () =>
				ownerReadOne<{ phase: string }>(
					activeOwner,
					"SELECT phase FROM session_transcript_deletions WHERE agent_id='default' AND session_key='same'",
					[],
					opts,
				);
			let pending = await activeOwner.submit<TranscriptDeleteResult>(request, { ...opts, lane: "write" }).result;
			for (let step = 0; step < 128 && (await persisted())?.phase !== phase; step++) {
				expect(pending.status).toBe("pending");
				pending = await dbOwnerTranscriptOperation<TranscriptDeleteResult>(activeOwner, request, opts);
			}
			expect(pending.status).toBe("pending");
			expect(await persisted()).toEqual({ phase });
			console.log(`longest 60 MiB deletion owner job through ${phase}: ${Math.round(longest)} ms`);
			expect(longest).toBeLessThan(1000);
			const remaining = await ownerReadOne<{ n: number }>(
				owner,
				"SELECT count(*) AS n FROM session_transcript_turns WHERE agent_id='default'",
				[],
				opts,
			);
			if (phase === "files") expect(remaining).toEqual({ n: 0 });
			else expect(remaining?.n).toBeGreaterThan(0);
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
			const search = await fetch(`${url}/api/sessions/search`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ agentId: "default", query: "00000", sessionKey: "same" }),
				signal: AbortSignal.timeout(5000),
			});
			expect(search.ok, await search.clone().text()).toBe(true);
			expect(await search.json()).toMatchObject({ hits: [], count: 0 });
			const response = await fetch(`${url}/api/diagnostics/transcripts?agentId=default`, {
				signal: AbortSignal.timeout(5000),
			});
			expect(response.ok, await response.clone().text()).toBe(true);
			expect(await response.json()).toMatchObject({ sessionStore: { rows: 0 } });
			const stored = new Database(dbPath, { readonly: true });
			try {
				const resumed = performance.now();
				const finished = () =>
					stored
						.query("SELECT 1 FROM session_transcript_deletions WHERE phase='complete' AND session_key='same'")
						.get();
				while (finished() === null && performance.now() - resumed < 90_000) await Bun.sleep(250);
				console.log(`resumed deletion complete after ${Math.round(performance.now() - resumed)} ms`);
			} finally {
				stored.close();
			}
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
	150_000,
);
