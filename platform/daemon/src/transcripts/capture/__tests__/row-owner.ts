import type { DomainRequests, PreparedLiveCaptureGrant } from "@signet/core-binding";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbOwnerClient, type DbOwnerClient } from "../../../db/owner/client";
import {
	dbOwnerCaptureTransition,
	dbOwnerConvertTranscript,
	dbOwnerReadTranscript,
	dbOwnerTranscriptOperation,
} from "../../../db/owner/runtime";
import type { DbOwnerRequest } from "../../../db/owner/protocol";
import type { TranscriptDeleteResult } from "../../store/lifecycle";
import { canonicalSessionText, type TranscriptTurn, type TurnRebuild } from "../../store/jsonl";
import { convertTranscript } from "../../store/turn-conversion";
import { readTranscriptPages, transcriptPageReader, transcriptPagesText } from "../../store/transcript-reader";
import { LIVE_CAPTURE_REQUIRES_STAGE, liveTurnContentDigest, type LiveTurnCommitInput } from "../owner";
import { commitTurnStage, type SnapshotMode } from "../turn-stage";

const PAUSES = {
	during: { SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS: "20000" },
	after: { SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS: "20000" },
};
const MARKER = "SIGNET_DB_OWNER_TEST_COMMIT_STARTED";
const GATE = "SIGNET_DB_OWNER_TEST_COMMIT_RESULT_GATE";

export type Cut = "before" | "during" | "after";
export type Session = { readonly agentId: string; readonly sessionKey: string };
export type Job = ReturnType<typeof captureJob>;

function captureJob(session: Session, kind: "live" | "snapshot", capturedAt: string, compartmentId: number | null) {
	const jobId = `tcj_${randomUUID()}`;
	const grant: PreparedLiveCaptureGrant = {
		lease: {
			jobId,
			leaseToken: randomUUID(),
			generation: 1,
			targetId: `${kind === "live" ? "live-turns" : "file"}:${jobId}`,
		},
		scope: { ...session, project: null, compartmentId },
		source: { sourceSha256: null, sourceSizeBytes: null, sourceMtimeMs: null },
		capturedAt,
		lifecycleToken: randomUUID(),
	};
	return { ...session, kind, capturedAt, grant };
}

export async function rowOwner() {
	const root = mkdtempSync(join(tmpdir(), "signet-row-owner-"));
	const dbPath = join(root, "memory", "memories.db");
	mkdirSync(join(root, "memory"));
	const write = { operation: "test.rows", lane: "write", deadlineMs: 20_000 } as const;
	let current = createDbOwnerClient({ dbPath });
	let intercept: ((request: DbOwnerRequest) => Promise<void>) | undefined;
	let clock = Date.now();
	await current.start();
	await current.initialize(root);

	const owner: DbOwnerClient = {
		start: () => current.start(),
		initialize: (path) => current.initialize(path),
		retireWrites: () => current.retireWrites(),
		setWriteBlocked: (blocked) => current.setWriteBlocked(blocked),
		cancel: (id) => current.cancel(id),
		health: () => current.health(),
		close: () => current.close(),
		migrationControl: () => current.migrationControl(),
		awaitResult: (handle) => handle.result,
		submit: <Result>(request: DbOwnerRequest, options: Parameters<DbOwnerClient["submit"]>[1]) => {
			const hook = intercept;
			if (!hook) return current.submit<Result>(request, options);
			const result = hook(request).then(() => current.submit<Result>(request, options).result);
			const now = Date.now();
			return {
				job: {
					...options,
					id: randomUUID(),
					workloadClass: "foreground",
					enqueuedAt: now,
					deadlineAt: now + options.deadlineMs,
					estimatedWorkUnits: 1,
					cancellation: "pending",
					request,
				},
				result,
				cancel: () => undefined,
			};
		},
	};

	async function restart(cut?: "during" | "after"): Promise<{ kill(): Promise<void> }> {
		await current.close();
		const marker = join(root, `marker-${randomUUID()}`);
		const gate = join(root, `gate-${randomUUID()}`);
		const env = cut ? { ...PAUSES[cut], [MARKER]: marker, [GATE]: gate } : {};
		Object.assign(process.env, env);
		try {
			current = createDbOwnerClient({ dbPath });
			await current.start();
			await current.initialize(root);
		} finally {
			for (const key of Object.keys(env)) Reflect.deleteProperty(process.env, key);
		}
		if (cut === "after") await Bun.write(gate, "");
		return {
			async kill() {
				const expected = cut === "during" ? "waiting\n" : "result-wait\n";
				const file = Bun.file(marker);
				const limit = Date.now() + 15_000;
				while (!(await file.exists()) || (await file.text()) !== expected) {
					if (Date.now() >= limit) throw new Error(`Owner did not reach the ${cut} boundary`);
					await Bun.sleep(5);
				}
				killOwner();
			},
		};
	}

	function killOwner(): void {
		const { pid } = current.health();
		if (pid === null) throw new Error("Missing fixture owner");
		process.kill(pid, "SIGKILL");
	}

	const run = (sql: string, ...params: (string | number | null)[]) =>
		current.submit({ kind: "batch", statements: [{ sql, params, result: "run" }] }, write).result;
	const all = <Row>(sql: string, ...params: (string | number | null)[]) =>
		current.submit<Row[]>(
			{ kind: "query", statement: { sql, params, result: "all", readonly: true } },
			{ ...write, lane: "read" },
		).result;

	async function addJob(
		session: Session,
		kind: Job["kind"],
		capturedAt = tick(),
		compartmentId: number | null = null,
	): Promise<Job> {
		const job = captureJob(session, kind, capturedAt, compartmentId);
		await insertJob(job);
		return job;
	}

	async function insertJob(job: Job): Promise<void> {
		await run(
			"INSERT INTO transcript_capture_jobs(id,agent_id,session_key,session_id,harness,transcript,source_identity,captured_at,created_at,updated_at,status,lifecycle_token,lease_token,lease_generation,lease_expires_at,compartment_id) VALUES (?,?,?,?,'test','',?,?,?,?,'processing',?,?,?,?,?)",
			job.grant.lease.jobId,
			job.agentId,
			job.sessionKey,
			job.sessionKey,
			job.grant.lease.targetId,
			job.capturedAt,
			job.capturedAt,
			job.capturedAt,
			job.grant.lifecycleToken,
			job.grant.lease.leaseToken,
			job.grant.lease.generation,
			new Date(Date.now() + 600_000).toISOString(),
			job.grant.scope.compartmentId,
		);
	}

	async function live(
		job: Job,
		turns: readonly TranscriptTurn[],
		options: { exact?: boolean; rebuild?: TurnRebuild; userId?: string; answered?: boolean } = {},
	) {
		const { exact = true, rebuild = null, userId = null, answered = false } = options;
		const author = { userId, credential: "local" };
		const at = tick();
		await run(
			"UPDATE transcript_capture_jobs SET transcript=? WHERE id=?",
			canonicalSessionText(turns),
			job.grant.lease.jobId,
		);
		const target = { agentId: job.agentId, sessionKey: job.sessionKey, harness: "test", project: null };
		const request: LiveTurnCommitInput = {
			action: "commit-turn",
			job: job.grant,
			at,
			turns,
			exact,
			rebuild,
			present: false,
			index: { ...target, answered },
			projection: { ...target, author, transcript: canonicalSessionText(turns), capturedAt: at },
		};
		const result = await dbOwnerCaptureTransition(owner, request, { operation: "test.commit-turn" });
		if (result !== LIVE_CAPTURE_REQUIRES_STAGE) return "stored";
		return await commitTurnStage(owner, {
			job: job.grant,
			openedAt: at,
			staged: { kind: "live", turns, exact, rebuild },
			settlement: { kind: "live", author, answered, contentDigest: liveTurnContentDigest(request) },
		});
	}

	function snapshot(
		job: Job,
		text: string,
		mode: SnapshotMode = "merge",
		completedAt: string | undefined = tick(),
		completes = true,
	) {
		return commitTurnStage(owner, {
			job: job.grant,
			openedAt: job.capturedAt,
			staged: { kind: "snapshot", text, mode },
			settlement: {
				kind: "snapshot",
				capturedAt: job.capturedAt,
				completedAt,
				result: completes
					? {
							auditPath: "audit.json",
							sourceFormat: "normalized",
							sourceSha256: createHash("sha256").update(text).digest("hex"),
							sourceSizeBytes: null,
							sourceMtimeMs: null,
						}
					: null,
			},
		});
	}

	async function head(session: Session) {
		const reply = await dbOwnerReadTranscript(current, { action: "metadata", ...session }, { operation: "test.head" });
		if (reply.action !== "metadata") throw new Error("Expected transcript metadata");
		return reply.metadata;
	}

	async function text(session: Session): Promise<string | undefined> {
		const metadata = await head(session);
		if (!metadata) return undefined;
		const read = (input: Parameters<typeof dbOwnerReadTranscript>[1]) =>
			dbOwnerReadTranscript(current, input, { operation: "test.text" });
		const page = transcriptPageReader(read, metadata.pin);
		return transcriptPagesText(readTranscriptPages(page, "forward", metadata.pin.bytes));
	}

	async function detail({ agentId, sessionKey }: Session): Promise<string | null | undefined> {
		const compartments: number[] = [];
		const reader = {
			principal: { kind: "local" },
			requestedReach: { kind: "own", agentId },
			projects: null,
			now: tick(),
			restrictions: { compartments },
		} as const;
		const read = {
			op: "transcripts",
			mode: "detail",
			sessionKey,
			query: null,
			excludeSessionKey: null,
			limit: 1,
		} as const;
		const answer = await current.submit<{ result: { transcript: { content: string | null } | null } }>(
			{ kind: "content_read", command: { op: "content.read", payload: { reader, read } } },
			{ ...write, lane: "read" },
		).result;
		return answer.result.transcript?.content;
	}

	async function purge(session: Session): Promise<void> {
		const input = { basePath: root, ...session, hard: false, changedBy: "test", principal: { kind: "local" } as const };
		for (let pass = 0; pass < 200; pass++) {
			const result = await dbOwnerTranscriptOperation<TranscriptDeleteResult>(
				owner,
				{ kind: "session_transcript_delete", input },
				write,
			);
			if (result.status === "complete") return;
			if (result.status !== "pending") throw new Error(`Purge was ${result.status}`);
		}
		throw new Error("Purge did not finish");
	}

	function tick(): string {
		clock = Math.max(clock + 1, Date.now());
		return new Date(clock).toISOString();
	}

	const domain = (op: "capture.recover", payload: DomainRequests["capture.recover"]) =>
		current.submit({ kind: "domain", ownerKind: "transcript_capture_transition", command: { op, payload } }, write)
			.result;

	return {
		root,
		dbPath,
		owner,
		addJob,
		insertJob,
		live,
		snapshot,
		head,
		detail,
		text,
		purge,
		run,
		all,
		restart,
		killOwner,
		tick,
		jobStatus: async (job: Job) =>
			(await all<{ status: string }>("SELECT status FROM transcript_capture_jobs WHERE id=?", job.grant.lease.jobId))[0]
				?.status,
		lifecycle: (session: Session, action: "start" | "end") =>
			current.submit({ kind: "session_transcript_lifecycle", input: { ...session, action } }, write).result,
		async convert() {
			for (let pass = 0; pass < 500; pass++) {
				const reply = await dbOwnerConvertTranscript(current, { op: "next", later: [] }, {});
				if (reply.kind === "candidate") {
					const outcome = await convertTranscript(current, reply.candidate.source, AbortSignal.timeout(30_000));
					if (outcome !== "converted") throw new Error(`Conversion was ${outcome}`);
					return;
				}
				await Bun.sleep(20);
			}
			throw new Error("Conversion did not start");
		},
		recover: () =>
			domain("capture.recover", {
				requestId: randomUUID(),
				now: new Date(Date.now() + 1_200_000).toISOString(),
				deadlineMs: write.deadlineMs,
				actor: { kind: "scheduler" },
				target: { kind: "workspace" },
				input: { page: { limit: 64, cursor: null } },
			}),
		reclaim: (job: Job) =>
			run(
				"UPDATE transcript_capture_jobs SET status='processing',lease_token=?,lease_generation=?,lease_expires_at=? WHERE id=?",
				job.grant.lease.leaseToken,
				job.grant.lease.generation,
				new Date(Date.now() + 600_000).toISOString(),
				job.grant.lease.jobId,
			),
		clean: async () => {
			for (let pass = 0; pass < 500; pass++) {
				const batch = await current.submit<{ done: boolean }>(
					{ kind: "transcript_turn_cleanup", after: null },
					{ ...write, lane: "maintenance" },
				).result;
				if (batch.done) return;
			}
			throw new Error("Cleanup did not finish");
		},
		intercept(next: typeof intercept) {
			intercept = next;
		},
		pause() {
			const hook = intercept;
			intercept = undefined;
			return hook;
		},
		async close() {
			intercept = undefined;
			await current.close();
			rmSync(root, { recursive: true, force: true });
		},
	};
}

export function isPublish(request: DbOwnerRequest): boolean {
	return request.kind === "transcript_turn_stage" && request.input.op === "publish";
}

export function isBatch(request: DbOwnerRequest, index: number): boolean {
	return request.kind === "transcript_turn_stage" && request.input.op === "batch" && request.input.index === index;
}
