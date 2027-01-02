import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbOwnerClient } from "../../db/owner/client";
import { dbOwnerTranscriptOperation } from "../../db/owner/runtime";
import type { TranscriptDeleteResult } from "./lifecycle";
import { HIDDEN_DELETE } from "./turn-rows";
import { z } from "zod";
import { canonicalTranscriptPath, withTranscriptFileLock } from "./jsonl";

test("capture admission does not put canonical file I/O in the serial owner queue", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-capture-admission-"));
	mkdirSync(join(root, "memory"));
	const owner = createDbOwnerClient({ dbPath: join(root, "memory", "memories.db") });
	try {
		await owner.start();
		await owner.initialize(root);
		await withTranscriptFileLock(canonicalTranscriptPath(root, "budget"), async () => {
			const result = await owner.submit(
				{
					kind: "session_transcript_capture",
					input: {
						kind: "turns",
						input: {
							basePath: root,
							agentId: "a",
							sessionKey: "unrelated",
							harness: "budget",
							sourceFormat: "live",
							capturedAt: new Date().toISOString(),
							turns: [{ role: "user", content: "new" }],
						},
					},
				},
				{ operation: "test.capture-admission", lane: "write", deadlineMs: 150 },
			).result;
			expect(result).toMatchObject({ status: "admitted" });
			expect(
				await owner.submit(
					{ kind: "query", statement: { sql: "SELECT 1 AS ready", result: "get", readonly: true } },
					{ operation: "test.after-admission", lane: "read", deadlineMs: 150 },
				).result,
			).toEqual({ ready: 1 });
		});
	} finally {
		await owner.close();
		rmSync(root, { recursive: true, force: true });
	}
}, 15000);

test("owner capture refuses a missing workspace instead of using its bound root", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-capture-workspace-"));
	mkdirSync(join(root, "memory"));
	const owner = createDbOwnerClient({ dbPath: join(root, "memory", "memories.db") });
	try {
		await owner.start();
		await owner.initialize(root);
		const input = {
			basePath: root,
			agentId: "a",
			sessionKey: "missing-workspace",
			harness: "budget",
			sourceFormat: "live" as const,
			turns: [{ role: "user" as const, content: "new" }],
		};
		await owner.submit(
			{ kind: "session_transcript_capture", input: { kind: "turns", input } },
			{ operation: "test.bind-workspace", lane: "write", deadlineMs: 1000 },
		).result;
		Reflect.deleteProperty(input, "basePath");
		await expect(
			owner.submit(
				{ kind: "session_transcript_capture", input: { kind: "turns", input } },
				{ operation: "test.capture-workspace", lane: "write", deadlineMs: 1000 },
			).result,
		).rejects.toThrow("explicit workspace");
	} finally {
		await owner.close();
		rmSync(root, { recursive: true, force: true });
	}
}, 15000);

test("queued transcript deletion uses the remaining owner deadline and resumes", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-delete-budget-"));
	mkdirSync(join(root, "memory"));
	const owner = createDbOwnerClient({ dbPath: join(root, "memory", "memories.db") });
	let release = (): void => {};
	let held: Promise<void> | undefined;
	let capture: Promise<unknown> | undefined;
	try {
		await owner.start();
		await owner.initialize(root);
		await owner.submit(
			{
				kind: "session_transcript_write",
				input: {
					agentId: "agent-a",
					sessionKey: "budget-delete",
					harness: "budget",
					project: "project-a",
					transcript: "User: private budget evidence",
				},
			},
			{ operation: "test.seed", lane: "write", deadlineMs: 5000 },
		).result;
		let acquired = (): void => {};
		const ready = new Promise<void>((resolve) => {
			acquired = resolve;
		});
		held = withTranscriptFileLock(canonicalTranscriptPath(root, "budget"), async () => {
			acquired();
			await new Promise<void>((resolve) => {
				release = resolve;
			});
		});
		await ready;
		const input = {
			basePath: root,
			agentId: "agent-a",
			sessionKey: "budget-delete",
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
		};
		expect(
			await dbOwnerTranscriptOperation(
				owner,
				{ kind: "session_transcript_delete", input },
				{ operation: "test.prefix", lane: "write", deadlineMs: 5000 },
			),
		).toMatchObject({ status: "pending", counts: { transcripts: 1 } });
		const blocker = owner.submit(
			{ kind: "session_transcript_delete", input },
			{ operation: "test.blocker", lane: "write", deadlineMs: 5000 },
		);
		capture = blocker.result.catch((error: unknown) => error);
		const result = await owner.submit<TranscriptDeleteResult>(
			{ kind: "session_transcript_delete", input },
			{ operation: "test.queued-delete", lane: "write", deadlineMs: 600 },
		).result;
		expect(result).toMatchObject({
			status: "pending",
			generation: 1,
			pendingReason: "Owner job budget exhausted",
		});
		release();
		await held;
		expect(await capture).toMatchObject({
			status: "pending",
			pendingReason: expect.stringContaining("transcript lock"),
		});
		const resumed = await owner.submit<TranscriptDeleteResult>(
			{ kind: "session_transcript_delete", input },
			{ operation: "test.resume-delete", lane: "write", deadlineMs: 5000 },
		).result;
		expect(resumed).toMatchObject({ status: "complete", generation: 1, counts: { transcripts: 1 } });
	} finally {
		release();
		await held;
		await capture;
		await owner.close();
		rmSync(root, { recursive: true, force: true });
	}
}, 15000);

for (const target of ["session", "source"] as const)
	test(`${target} row purge resumes after owner restart and keeps the peer session`, async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-delete-turn-rows-"));
		mkdirSync(join(root, "memory"));
		const dbPath = join(root, "memory", "memories.db");
		let owner = createDbOwnerClient({ dbPath });
		const input = {
			basePath: root,
			agentId: "agent-a",
			sessionKey: "shared",
			hard: true,
			changedBy: "test",
			principal: { kind: "local" } as const,
		};
		const options = { operation: "test.purge-turn-rows", lane: "write", deadlineMs: 5000 } as const;
		const purge = async () => {
			if (target === "session") {
				const result = await dbOwnerTranscriptOperation<TranscriptDeleteResult>(
					owner,
					{ kind: "session_transcript_delete", input },
					options,
				);
				if (result.status === "pending" || result.status === "complete") {
					expect(result.counts.transcripts).toBe(1);
					return { pending: result.status === "pending", purged: Number(result.status === "complete") };
				}
				throw new Error(`Unexpected purge status ${result.status}`);
			}
			return owner.submit<{ pending: boolean; purged: number }>(
				{ kind: "source_purge", input: { agentId: input.agentId, sourceId: "source-a" } },
				options,
			).result;
		};
		const read = (sql: string) =>
			owner.submit({ kind: "query", statement: { sql, result: "all", readonly: true } }, { ...options, lane: "read" })
				.result;
		try {
			await owner.start();
			await owner.initialize(root);
			await owner.submit(
				{
					kind: "batch",
					statements: [
						{
							sql: `INSERT INTO session_transcripts(agent_id,session_key,harness,created_at,content,turn_storage,turn_revision,turn_count,content_bytes) VALUES ('agent-a','shared','budget','2020-01-01','',1,1,20000,299999),('agent-b','shared','budget','2020-01-01','',1,1,1,10)`,
							result: "run",
						},
						{
							sql: `UPDATE session_transcripts SET source_id='source-a' WHERE agent_id='agent-a'`,
							result: "run",
						},
						{
							sql: `INSERT INTO transcript_import_conversations(agent_id,external_identity,canonical_key,conversation_fingerprint,canonical_id,owner_source_id,owner_record_id,state,content_hash,harness,timestamp) VALUES ('agent-a','external','shared','f','shared','source-a','record','committed','h','budget','2020-01-01')`,
							result: "run",
						},
						{
							sql: `WITH RECURSIVE turns(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM turns WHERE n<20000)
						INSERT INTO session_transcript_turns(agent_id,session_key,position,part,revision,role,turn_hash,content)
						SELECT 'agent-a','shared',CAST(printf('%05d',n) AS BLOB),0,1,'user',zeroblob(32),char(10)||'User: evidence' FROM turns
						UNION ALL SELECT 'agent-b','shared',x'80',0,1,'user',zeroblob(32),char(10)||'User: peer'`,
							result: "run",
						},
					],
				},
				options,
			).result;
			expect(await purge()).toEqual({ pending: true, purged: 0 });
			expect(await read("SELECT agent_id,turn_storage FROM session_transcripts ORDER BY agent_id")).toEqual([
				{ agent_id: "agent-a", turn_storage: 2 },
				{ agent_id: "agent-b", turn_storage: 1 },
			]);
			expect(await purge()).toEqual({ pending: true, purged: 0 });
			const rows =
				"SELECT agent_id,count(*) AS parts FROM session_transcript_turns GROUP BY agent_id ORDER BY agent_id";
			const [own, peer] = z.array(z.object({ agent_id: z.string(), parts: z.number() })).parse(await read(rows));
			expect(own?.agent_id).toBe("agent-a");
			expect(own?.parts).toBeLessThan(20_000);
			expect(own?.parts).toBeGreaterThanOrEqual(20_000 - 2 * HIDDEN_DELETE.rows);
			expect(peer).toEqual({ agent_id: "agent-b", parts: 1 });
			await owner.close();
			owner = createDbOwnerClient({ dbPath });
			await owner.start();
			await owner.initialize(root);
			let result = await purge();
			for (let i = 0; i < 200 && result.pending; i++) result = await purge();
			expect(result).toEqual({ pending: false, purged: target === "session" ? 1 : 2 });
			expect(await read(rows)).toEqual([{ agent_id: "agent-b", parts: 1 }]);
			expect(await read("SELECT agent_id FROM session_transcripts")).toEqual([{ agent_id: "agent-b" }]);
		} finally {
			await owner.close();
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);
