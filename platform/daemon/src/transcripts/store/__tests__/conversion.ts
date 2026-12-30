import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbOwnerClient, type DbOwnerClient } from "../../../db/owner/client";
import type { DbOwnerParameter, DbOwnerRequest } from "../../../db/owner/protocol";
import { dbOwnerConvertTranscript, dbOwnerTranscriptOperation } from "../../../db/owner/runtime";
import { copyText, type TranscriptCopyKind } from "../transcript-copy";
import { convertTranscript, settleTranscriptCopy } from "../turn-conversion";
import type { ConversionCandidate, ConversionCopy } from "../turn-conversion-owner";
import type { TranscriptDeleteResult } from "../lifecycle";
import type { SessionTranscriptWriteInput } from "../session-transcripts";
import { transcriptTextSql } from "../transcript-reader";

const options = { operation: "test.conversion", lane: "maintenance", deadlineMs: 300_000 } as const;
export const at = "2026-12-28T00:00:00.000Z";

type SeededCopy = {
	readonly agentId?: string;
	readonly compartmentId?: number | null;
	readonly project?: string | null;
	readonly id?: string;
	readonly sourceId?: string | null;
};

export async function conversionWorkspace() {
	const root = mkdtempSync(join(tmpdir(), "signet-conversion-"));
	mkdirSync(join(root, "memory"));
	const path = join(root, "memory", "memories.db");
	const owner = createDbOwnerClient({ dbPath: path });
	await owner.start();
	await owner.initialize(root);

	const run = async (sql: string, ...params: DbOwnerParameter[]) =>
		await owner.submit({ kind: "batch", statements: [{ sql, params, result: "run" }] }, options).result;
	const all = async <Row>(sql: string, ...params: DbOwnerParameter[]) =>
		await owner.submit<Row[]>(
			{ kind: "query", statement: { sql, params, result: "all", readonly: true } },
			{ ...options, lane: "read", deadlineMs: 60_000 },
		).result;

	async function seed(sessionKey: string, text: string, agentId = "alice", compartmentId: number | null = null) {
		await run(
			"INSERT INTO session_transcripts(agent_id,session_key,content,harness,project,created_at,updated_at,completed_at,content_hash,speaker_user_id,source_id,compartment_id) VALUES(?,?,CAST(? AS TEXT),'codex','/repo','2026-12-01','2026-12-02','2026-12-03',?,'speaker','source',?)",
			agentId,
			sessionKey,
			{ type: "bytes", base64: Buffer.from(text).toString("base64") },
			new Bun.CryptoHasher("sha256").update(text).digest("hex"),
			compartmentId,
		);
	}
	async function seedCopy(
		kind: TranscriptCopyKind,
		sessionKey: string,
		text: string,
		{
			agentId = "alice",
			compartmentId = null,
			project = "/repo",
			id = `${agentId}-${sessionKey}`,
			sourceId = null,
		}: SeededCopy = {},
	) {
		const body = { type: "bytes", base64: Buffer.from(text).toString("base64") } as const;
		const sha = new Bun.CryptoHasher("sha256").update(text).digest("hex");
		if (kind === "artifact")
			await run(
				"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_key,session_token,project,harness,captured_at,ended_at,memory_sentence,memory_sentence_quality,content,updated_at,source_mtime_ms,source_id,compartment_id) VALUES(?,?,?,'transcript',?,?,?,?,'codex','2026-12-02T00:00:00.000Z','2026-12-02T00:00:00.000Z','A short sentence.','fallback',CAST(? AS TEXT),'2026-12-02T00:00:00.000Z',1796169600000,?,?)",
				agentId,
				`transcripts/codex/transcript.jsonl#${id}`,
				sha,
				sessionKey,
				sessionKey,
				`token-${id}`,
				project,
				body,
				sourceId,
				compartmentId,
			);
		else
			await run(
				"INSERT INTO session_summaries(id,project,depth,kind,content,token_count,earliest_at,latest_at,session_key,harness,agent_id,source_type,source_ref,meta_json,created_at,compartment_id) VALUES(?,?,0,'session',CAST(? AS TEXT),7,'2026-12-02T00:00:00.000Z','2026-12-02T00:00:00.000Z',?,'codex',?,'transcript',?,json_object('contentHash',?),'2026-12-02T00:00:00.000Z',?)",
				`transcript:${id}`,
				project,
				body,
				sessionKey,
				agentId,
				sessionKey,
				sha,
				compartmentId,
			);
	}
	const seedCopies = async (sessionKey: string, text: string, options: SeededCopy = {}) => {
		for (const kind of ["artifact", "summary"] as const)
			await seedCopy(kind, sessionKey, copyText(kind, text), options);
	};
	const copies = () =>
		all<{ kind: string; id: string; text: string; kept: number }>(
			"SELECT 'artifact' AS kind,substr(source_path,instr(source_path,'#')+1) AS id,content AS text,copy_kept AS kept FROM memory_artifacts WHERE source_kind='transcript' UNION ALL SELECT 'summary',substr(id,12),content,copy_kept FROM session_summaries WHERE source_type='transcript' ORDER BY id,kind",
		);
	async function nextCopy(later: readonly string[] = []): Promise<ConversionCopy | undefined> {
		for (;;) {
			const reply = await dbOwnerConvertTranscript(owner, { op: "next-copy", later }, {});
			if (reply.kind === "copy") return reply.candidate;
			if (reply.kind !== "indexing") return undefined;
			await Bun.sleep(20);
		}
	}
	async function settle(through: DbOwnerClient = owner) {
		const candidate = await nextCopy();
		return candidate && (await settleTranscriptCopy(through, candidate, new AbortController().signal));
	}
	async function settleAll() {
		while (await settle()) {}
	}
	async function text(sessionKey: string, agentId = "alice") {
		const [row] = await all<{ hex: string }>(
			`SELECT hex(CAST(${transcriptTextSql("t")} AS BLOB)) AS hex FROM session_transcripts t WHERE agent_id=? AND session_key=?`,
			agentId,
			sessionKey,
		);
		return row && Buffer.from(row.hex, "hex").toString("utf8");
	}
	const heads = () =>
		all<{ agent_id: string; session_key: string; turn_storage: number; parts: number }>(
			"SELECT agent_id,session_key,turn_storage,(SELECT count(*) FROM session_transcript_turns p WHERE p.agent_id=t.agent_id AND p.session_key=t.session_key AND p.role IS NOT NULL) AS parts FROM session_transcripts t ORDER BY agent_id,session_key",
		);
	async function next(later: readonly number[] = []): Promise<ConversionCandidate | undefined> {
		for (;;) {
			const reply = await dbOwnerConvertTranscript(owner, { op: "next", later }, {});
			if (reply.kind === "candidate") return reply.candidate;
			if (reply.kind !== "indexing") return undefined;
			await Bun.sleep(20);
		}
	}
	async function convert(through: DbOwnerClient = owner) {
		const candidate = await next();
		return candidate && (await convertTranscript(through, candidate.source, new AbortController().signal));
	}
	async function convertAll() {
		while (await next()) await convert();
	}
	function interrupted(before: (operation: string, count: number) => Promise<void> | undefined): DbOwnerClient {
		const counts = new Map<string, number>();
		return {
			...owner,
			submit<Result>(request: DbOwnerRequest, submitted: Parameters<DbOwnerClient["submit"]>[1]) {
				const operation = submitted.operation.split(".").at(-1) ?? "";
				const count = (counts.get(operation) ?? 0) + 1;
				counts.set(operation, count);
				const wait = before(operation, count);
				if (!wait) return owner.submit<Result>(request, submitted);
				const now = Date.now();
				return {
					job: {
						...submitted,
						id: `held-${operation}-${count}`,
						request,
						workloadClass: "maintenance",
						enqueuedAt: now,
						deadlineAt: now + submitted.deadlineMs,
						estimatedWorkUnits: 1,
						cancellation: "pending",
					},
					result: wait.then(() => owner.submit<Result>(request, submitted).result),
					cancel() {},
				};
			},
		};
	}
	const write = async (input: Omit<SessionTranscriptWriteInput, "harness" | "project" | "agentId">) => {
		const result = await owner.submit<string>(
			{
				kind: "session_transcript_write",
				input: { harness: "codex", project: "/repo", agentId: "alice", capturedAt: at, ...input },
			},
			{ ...options, lane: "write", deadlineMs: 5000 },
		).result;
		if (result === "stage") throw new Error("The write must be staged");
		return result;
	};
	async function purge(sessionKey: string, agentId = "alice") {
		const input = {
			basePath: root,
			agentId,
			sessionKey,
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
		};
		for (;;) {
			const { status } = await dbOwnerTranscriptOperation<TranscriptDeleteResult>(
				owner,
				{ kind: "session_transcript_delete", input },
				{ ...options, lane: "write", deadlineMs: 5000 },
			);
			if (status !== "pending") return status;
		}
	}
	async function indexed() {
		const pending = () => all("SELECT 1 FROM fts_shard_dirty WHERE base GLOB 'session_transcript*' LIMIT 1");
		while ((await pending()).length) await Bun.sleep(50);
	}
	async function search(query: string, agentId = "alice", limit = 20) {
		const compartments: number[] = [];
		const reader = {
			principal: { kind: "local" },
			requestedReach: { kind: "own", agentId },
			projects: null,
			now: at,
			restrictions: { compartments },
		} as const;
		const read = {
			op: "transcripts",
			mode: "search",
			sessionKey: null,
			query,
			excludeSessionKey: null,
			limit,
		} as const;
		const answer = await owner.submit<{ result: { hits: { transcript: { sessionKey: string } }[] } }>(
			{ kind: "content_read", command: { op: "content.read", payload: { reader, read } } },
			{ ...options, lane: "read", deadlineMs: 60_000 },
		).result;
		return answer.result.hits.map(({ transcript }) => transcript.sessionKey).sort();
	}
	return {
		root,
		path,
		owner,
		run,
		all,
		seed,
		seedCopy,
		seedCopies,
		copies,
		nextCopy,
		settle,
		settleAll,
		text,
		heads,
		next,
		convert,
		convertAll,
		interrupted,
		write,
		purge,
		indexed,
		search,
		async close() {
			await owner.close();
			rmSync(root, { recursive: true, force: true });
		},
	};
}
