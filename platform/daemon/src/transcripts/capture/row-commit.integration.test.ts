import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbOwnerClient } from "../../db/owner/client";
import { dbOwnerReadTranscript } from "../../db/owner/runtime";
import { readTranscriptPages, transcriptPageReader } from "../store/transcript-reader";

for (const cut of ["before", "during", "after"] as const)
	test(`live row batch commits exactly once with an owner kill ${cut} commit`, async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-live-row-commit-"));
		const dbPath = join(root, "signet.db");
		const marker = join(root, "commit.marker");
		const gate = join(root, "commit.gate");
		const markerVar = "SIGNET_DB_OWNER_TEST_COMMIT_STARTED";
		const pauseVar = "SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS";
		const resultPauseVar = "SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS";
		const gateVar = "SIGNET_DB_OWNER_TEST_COMMIT_RESULT_GATE";
		const saved = new Map([markerVar, pauseVar, resultPauseVar, gateVar].map((key) => [key, process.env[key]]));
		let owner = createDbOwnerClient({ dbPath });
		let interrupted: Promise<unknown> | undefined;
		const options = { operation: "test.row-commit", lane: "write", deadlineMs: 10000 } as const;
		const agentId = "agent-a";
		const sessionKey = "key";
		const at = "2026-01-01T00:00:00.000Z";
		const turns = [
			{ role: "assistant", content: "hello" },
			{ role: "user", content: "next" },
		] as const;
		const transcript = "Assistant: hello\nUser: next";
		const author = { userId: null, credential: "local" } as const;
		const job = {
			id: "capture",
			lifecycleToken: "lease",
			agentId,
			sourceSha256: null,
			sourceSizeBytes: null,
			sourceMtimeMs: null,
		};
		const target = { agentId, sessionKey, harness: "test", project: null };
		const commit = (lifecycleToken = job.lifecycleToken) =>
			owner.submit(
				{
					kind: "transcript_capture_transition",
					input: {
						action: "commit-turn",
						job: { ...job, lifecycleToken },
						at,
						turns,
						exact: true,
						index: { ...target, answered: false },
						projection: { ...target, author, transcript, capturedAt: at },
						present: false,
						rebuild: null,
					},
				},
				options,
			).result;
		const states = () =>
			owner.submit(
				{
					kind: "query",
					statement: {
						sql: "SELECT (SELECT count(*) FROM transcript_capture_jobs WHERE id='capture') AS jobs,turn_count AS turns,turn_revision AS revision FROM session_transcripts WHERE agent_id='agent-a' AND session_key='key'",
						result: "get",
						readonly: true,
					},
				},
				{ ...options, lane: "read" },
			).result;
		const restore = () => {
			for (const [key, value] of saved) {
				if (value === undefined) Reflect.deleteProperty(process.env, key);
				else process.env[key] = value;
			}
		};
		try {
			await owner.start();
			await owner.initialize(root);
			await owner.submit(
				{
					kind: "batch",
					statements: [
						{
							sql: "INSERT INTO session_transcripts(agent_id,session_key,created_at,content,turn_storage) VALUES ('agent-a','key','2020-01-01','',1)",
							result: "run",
						},
						{
							sql: "INSERT INTO transcript_capture_jobs(id,agent_id,session_key,session_id,harness,transcript,captured_at,created_at,updated_at,status,lifecycle_token) VALUES ('capture','agent-a','key','key','test',?,?,?,?,'processing','lease')",
							params: [transcript, at, at, at],
							result: "run",
						},
					],
				},
				options,
			).result;
			await expect(commit("wrong")).rejects.toThrow("lease was lost");
			expect(await states()).toEqual({ jobs: 1, turns: 0, revision: 0 });
			await owner.close();
			if (cut !== "before") process.env[markerVar] = marker;
			if (cut === "during") process.env[pauseVar] = "9000";
			if (cut === "after") {
				process.env[resultPauseVar] = "9000";
				process.env[gateVar] = gate;
			}
			owner = createDbOwnerClient({ dbPath });
			await owner.start();
			restore();
			if (cut === "after") await Bun.write(gate, "");
			if (cut !== "before") {
				interrupted = commit().catch((error: unknown) => error);
				const expected = cut === "during" ? "waiting\n" : "result-wait\n";
				const file = Bun.file(marker);
				const limit = Date.now() + 5000;
				while (!(await file.exists()) || (await file.text()) !== expected) {
					if (Date.now() >= limit) throw new Error(`Owner did not reach ${cut} boundary`);
					await Bun.sleep(10);
				}
			}
			const pid = owner.health().pid;
			if (pid === null) throw new Error("Missing fixture owner");
			process.kill(pid, "SIGKILL");
			if (interrupted) expect(await interrupted).toMatchObject({ code: "DB_OWNER_DIED" });
			await owner.close();
			owner = createDbOwnerClient({ dbPath });
			await owner.start();
			if (cut !== "after") {
				expect(await states()).toEqual({ jobs: 1, turns: 0, revision: 0 });
				await commit();
			}
			await expect(commit()).rejects.toThrow("lease was lost");
			expect(await states()).toEqual({ jobs: 0, turns: 2, revision: 1 });
			const read = (input: Parameters<typeof dbOwnerReadTranscript>[1]) =>
				dbOwnerReadTranscript(owner, input, { operation: "test.read-live-commit" });
			const head = await read({ action: "metadata", agentId, sessionKey });
			if (head.action !== "metadata" || !head.metadata) throw new Error("Missing transcript metadata");
			const pages: Uint8Array[] = [];
			for await (const page of readTranscriptPages(
				transcriptPageReader(read, head.metadata.pin),
				"forward",
				head.metadata.pin.bytes,
			))
				pages.push(page);
			expect(Buffer.concat(pages).toString()).toBe(transcript);
		} finally {
			restore();
			await owner.close();
			await interrupted;
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);
