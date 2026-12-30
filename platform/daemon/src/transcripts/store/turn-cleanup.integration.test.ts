import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbOwnerClient } from "../../db/owner/client";
import { dbOwnerCleanTurnRows } from "../../db/owner/runtime";

test("maintenance cleans abandoned revisions in bounded owner jobs and protects the current lease", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-turn-cleanup-"));
	const owner = createDbOwnerClient({ dbPath: join(root, "signet.db") });
	const options = { operation: "test.turn-cleanup", lane: "write", deadlineMs: 5000 } as const;
	const state = () =>
		owner.submit(
			{
				kind: "query",
				statement: {
					sql: "SELECT turn_staging,(SELECT count(*) FROM session_transcript_turns WHERE revision=2) AS staged,(SELECT count(*) FROM session_transcript_turns WHERE revision=1) AS live FROM session_transcripts",
					result: "get",
					readonly: true,
				},
			},
			{ ...options, lane: "read" },
		).result;
	try {
		await owner.start();
		await owner.initialize(root);
		await owner.submit(
			{
				kind: "batch",
				statements: [
					{
						sql: "INSERT INTO session_transcripts(agent_id,session_key,created_at,content,turn_storage,turn_revision,turn_staging) VALUES ('a','key','2020-01-01','',1,1,'capture.lease.token:2')",
						result: "run",
					},
					{
						sql: "INSERT INTO transcript_capture_jobs(id,agent_id,session_key,session_id,harness,transcript,captured_at,created_at,updated_at,status,lifecycle_token) VALUES ('capture','a','key','key','test','','2020-01-01','2020-01-01','2020-01-01','processing','lease')",
						result: "run",
					},
					{
						sql: `WITH RECURSIVE turns(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM turns WHERE n<1031)
					INSERT INTO session_transcript_turns(agent_id,session_key,position,part,revision,role,turn_hash,content,retired)
					SELECT 'a','key',CAST(printf('%04d',n) AS BLOB),0,2,'user',zeroblob(32),char(10)||'User: staged',NULL FROM turns
					UNION ALL SELECT 'a','key',x'80',0,1,'user',zeroblob(32),char(10)||'User: live',2`,
						result: "run",
					},
				],
			},
			options,
		).result;
		expect(await dbOwnerCleanTurnRows(owner, null)).toEqual({ done: true, next: null });
		expect(await state()).toEqual({ turn_staging: "capture.lease.token:2", staged: 1031, live: 1 });
		await owner.submit(
			{
				kind: "domain",
				ownerKind: "transcript_capture_transition",
				command: {
					op: "capture.recover",
					payload: {
						requestId: "recover",
						now: new Date().toISOString(),
						deadlineMs: 5000,
						actor: { kind: "scheduler" },
						target: { kind: "workspace" },
						input: { page: { limit: 64, cursor: null } },
					},
				},
			},
			options,
		).result;
		expect(await dbOwnerCleanTurnRows(owner, null)).toEqual({ done: false, next: null });
		expect(await state()).toEqual({ turn_staging: null, staged: 7, live: 1 });
		expect(await dbOwnerCleanTurnRows(owner, null)).toEqual({ done: false, next: null });
		expect(await dbOwnerCleanTurnRows(owner, null)).toEqual({ done: false, next: null });
		expect(await dbOwnerCleanTurnRows(owner, null)).toEqual({ done: true, next: null });
		expect(await state()).toEqual({ turn_staging: null, staged: 0, live: 1 });
		expect(
			await owner.submit(
				{
					kind: "query",
					statement: { sql: "SELECT retired FROM session_transcript_turns", result: "get", readonly: true },
				},
				{ ...options, lane: "read" },
			).result,
		).toEqual({ retired: null });
	} finally {
		await owner.close();
		rmSync(root, { recursive: true, force: true });
	}
}, 30000);
