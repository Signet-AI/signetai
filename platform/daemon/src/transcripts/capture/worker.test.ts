import { transcriptPlaces } from "../../../test-support/transcript-evidence";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { type FileHandle, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { attempt, resolveWorkspaceLayout } from "@signet/core";
import {
	CLIENT_TRANSCRIPT_MAX_BYTES,
	CLIENT_TRANSCRIPT_MAX_CONVERSATION_BYTES,
	ClientTranscriptRefusedError,
} from "./client-file";
import { logger } from "../../runtime/logging/logger";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { DbOwnerCancelledError, DbOwnerDeadlineError } from "../../db/owner/client";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { indexCanonicalTranscriptJsonl, writeTranscriptArtifact } from "../../sources/lifecycle/memory-lineage";
import { requeueDeadJobsInTx } from "../../db/maintenance/repair-actions";
import { readEpisodicTranscript } from "../../dreaming/evidence/episodic-sources";
import { markSessionTranscriptCompletedInTx, upsertSessionTranscriptAsync } from "../store/session-transcripts";
import { reportStartupGrace, resetPressureState } from "../../telemetry/pressure/system-pressure";
import {
	appendCanonicalLiveAssistantTurn,
	appendCanonicalLiveTranscriptTurns,
	enqueueLivePromptCapture,
	writeCanonicalTranscriptFromSnapshot,
} from "./capture";
import {
	enqueueTranscriptCaptureJob,
	countStuckLiveTurnSessions,
	getTranscriptCaptureJobStatus,
	getTranscriptCaptureStatus,
	recoverTranscriptCaptureJobs,
	cleanupTranscriptCaptureStorage,
	runTranscriptCaptureOnce,
	startTranscriptCaptureWorker,
	waitForPendingPromptCaptures,
} from "./worker";
import { transitionTranscriptCaptureInTx } from "./owner";
import { canonicalTranscriptPath } from "../store/jsonl";
import { recordSkillsFromTranscript, recordSkillsFromContent } from "./skill-transcript-scan";
import * as skillScans from "./skill-transcript-scan";
import * as contentClient from "../content/client";
import { runContentCompute, type ContentComputeRequest, type ContentComputeResult } from "../content/compute";
import type { CaptureGeneration } from "./owner";
import { reportSkillInvocation } from "./skill-invocations";
import { deleteSessionTranscript, updateTranscriptLifecycle } from "../store/lifecycle";
import { copyTextSql, transcriptTextSql } from "../store/transcript-reader";

interface HandleRead {
	read(
		this: FileHandle,
		buffer: Buffer,
		offset: number,
		length: number,
		position: number,
	): Promise<{ bytesRead: number }>;
}

let dir = "";
let sources = "";
let prevSignetPath: string | undefined;

function jsonlTranscript(turns: ReadonlyArray<readonly [role: "user" | "assistant", text: string]>): string {
	return turns.map(([role, text]) => JSON.stringify({ role, content: text })).join("\n");
}

const SESSION_META_LINE = `${JSON.stringify({ type: "session_meta", payload: {} })}\n`;

function _manifestValue(path: string, key: string): string | null {
	const match = readFileSync(path, "utf8").match(new RegExp(`^${key}:\\s*(.*)$`, "m"));
	if (!match) return null;
	const raw = (match[1] ?? "").trim();
	return raw && raw !== "null" ? raw.replace(/^['"]|['"]$/g, "") : null;
}

function capturedJob(id: string): { status: string; attempts: number; error: string | null } {
	const row = getDbAccessor().withReadDb((db) =>
		db.prepare("SELECT status, attempts, error FROM transcript_capture_jobs WHERE id = ?").get(id),
	);
	const status = typeof row === "object" && row !== null ? Reflect.get(row, "status") : undefined;
	const attempts = typeof row === "object" && row !== null ? Reflect.get(row, "attempts") : undefined;
	const error = typeof row === "object" && row !== null ? Reflect.get(row, "error") : undefined;
	if (typeof status !== "string" || typeof attempts !== "number" || (typeof error !== "string" && error !== null))
		throw new Error("expected a capture job row");
	return { status, attempts, error };
}

function uploadGeneration(sessionKey: string, project: string | null): CaptureGeneration {
	return {
		lease: { jobId: "upload", leaseToken: "token", generation: 1, targetId: "upload:test" },
		scope: { agentId: "agent-a", sessionKey, project, compartmentId: null },
		source: { sourceSha256: null, sourceSizeBytes: null, sourceMtimeMs: null },
		lifecycleToken: "life",
	};
}

describe("transcript capture worker", () => {
	beforeEach(async () => {
		prevSignetPath = process.env.SIGNET_PATH;
		dir = mkdtempSync(join(tmpdir(), "signet-transcript-capture-worker-"));
		sources = mkdtempSync(join(tmpdir(), "signet-transcript-capture-sources-"));
		process.env.SIGNET_PATH = dir;
		await initTestDbAccessor(join(dir, "memory", "memories.db"));
	});

	afterEach(async () => {
		await closeDbAccessor();
		if (prevSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
		else process.env.SIGNET_PATH = prevSignetPath;
		rmSync(dir, { recursive: true, force: true });
		rmSync(sources, { recursive: true, force: true });
	});

	it("validates both principals on one agent before exposing a closed session", async () => {
		const { createHookUpload } = await import("./hook-uploads");
		const { localPrincipal } = await import("../../auth/principal");
		const first = { ...localPrincipal(), credential: { kind: "local" as const, id: "first" } };
		const second = { ...localPrincipal(), credential: { kind: "local" as const, id: "second" } };
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				"INSERT INTO hook_transcript_heads(agent_id,session_key,principal_id,harness,upload_id,size_bytes,sha256,generation,closed) VALUES (?,?,?,?,?,?,?,?,?)",
			).run(
				"agent-a",
				"closed-other",
				JSON.stringify([first.kind, first.credential.id]),
				"codex",
				"old",
				1,
				"a".repeat(64),
				1,
				1,
			);
		});
		const input = {
			harness: "codex",
			totalBytes: 1,
			sha256: "b".repeat(64),
			boundary: "turn" as const,
			baseOffset: 1,
			baseSha256: "c".repeat(64),
		};
		for (const sessionKey of ["closed-other", "absent"]) {
			await expect(createHookUpload(second, "agent-a", { ...input, sessionKey })).rejects.toMatchObject({
				code: "transcript_base_mismatch",
			});
		}
	});

	it("stops promptly while startup pressure defers its drain", async () => {
		reportStartupGrace(60_000);
		try {
			const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
			await new Promise((resolve) => setTimeout(resolve, 50));
			const started = performance.now();
			await worker.stop();
			expect(performance.now() - started).toBeLessThan(1_000);
		} finally {
			resetPressureState();
		}
	});

	it("recovers admitted prompt evidence after restart and consumes its intent only after commit", async () => {
		const id = (
			await enqueueLivePromptCapture({
				author: { userId: null, credential: "local" },
				basePath: dir,
				agentId: "agent-a",
				harness: "codex",
				sessionKey: "durable-prompt",
				project: "/repo",
				userMessage: "The amber telescope survives a restart.",
			})
		)?.id;
		if (!id) throw new Error("Prompt evidence was not admitted");
		expect((await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id))?.status).toBe("pending");
		expect(existsSync(join(dir, "memory/codex/transcripts/transcript.jsonl"))).toBe(false);
		await closeDbAccessor();
		await initTestDbAccessor(join(dir, "memory/memories.db"));
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(readFileSync(join(dir, "memory/codex/transcripts/transcript.jsonl"), "utf8")).toContain(
			"The amber telescope survives a restart.",
		);
		const stored = await getDbAccessor().withReadDbAsync((db) =>
			db
				.prepare(
					`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE agent_id = ? AND session_key = ?`,
				)
				.get("agent-a", "durable-prompt"),
		);
		expect(stored).toEqual({ content: "User: The amber telescope survives a restart." });
		expect(await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id)).toBeNull();
	});

	const stopAfterPrompt = async (sessionKey: string) => {
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		const submit = spyOn(owner, "submit");
		try {
			await waitForPendingPromptCaptures(getDbAccessor(), "agent-a", sessionKey);
			await appendCanonicalLiveAssistantTurn({
				basePath: dir,
				author: { userId: null, credential: "local" },
				agentId: "agent-a",
				harness: "codex",
				sessionKey,
				project: "/repo",
				message: `Reply in ${sessionKey}.`,
			});
			return submit.mock.calls.filter(
				([request]) => request.kind === "transcript_capture_transition" && request.input.action === "session-pending",
			).length;
		} finally {
			submit.mockRestore();
		}
	};
	const promptThenReply = (sessionKey: string) =>
		readFileSync(join(dir, "memory/codex/transcripts/transcript.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((record) => record.session_key === sessionKey)
			.map((record) => [record.role, record.content]);

	it("a stop waiting on a delayed prompt capture is woken by the capture, not a polling timer", async () => {
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			reportStartupGrace(600);
			const id = (
				await enqueueLivePromptCapture({
					author: { userId: null, credential: "local" },
					basePath: dir,
					agentId: "agent-a",
					harness: "codex",
					sessionKey: "delayed-prompt",
					project: "/repo",
					userMessage: "The delayed prompt lands first.",
				})
			)?.id;
			if (!id) throw new Error("Prompt evidence was not admitted");
			expect(await stopAfterPrompt("delayed-prompt")).toBeLessThanOrEqual(3);
			expect(promptThenReply("delayed-prompt")).toEqual([
				["user", "The delayed prompt lands first."],
				["assistant", "Reply in delayed-prompt."],
			]);
		} finally {
			resetPressureState();
			await worker.stop();
		}
	});

	it("a stop after restart waits for the recovered prompt capture before its own turn", async () => {
		const id = (
			await enqueueLivePromptCapture({
				author: { userId: null, credential: "local" },
				basePath: dir,
				agentId: "agent-a",
				harness: "codex",
				sessionKey: "restarted-prompt",
				project: "/repo",
				userMessage: "The prompt admitted before restart.",
			})
		)?.id;
		if (!id) throw new Error("Prompt evidence was not admitted");
		await closeDbAccessor();
		await initTestDbAccessor(join(dir, "memory/memories.db"));
		reportStartupGrace(600);
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			expect(await stopAfterPrompt("restarted-prompt")).toBeLessThanOrEqual(3);
			expect(promptThenReply("restarted-prompt")).toEqual([
				["user", "The prompt admitted before restart."],
				["assistant", "Reply in restarted-prompt."],
			]);
		} finally {
			resetPressureState();
			await worker.stop();
		}
	});

	const holdTranscriptIndex = async () => {
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		const original = owner.submit.bind(owner);
		const gates: Array<{ readonly open: () => void }> = [];
		let held = true;
		const submit = spyOn(owner, "submit").mockImplementation((request, options) => {
			const handle = original(request, options);
			if (!held || request.kind !== "source_artifact_upsert") return handle;
			let open = (): void => undefined;
			let fail = (_error: unknown): void => undefined;
			const gate = new Promise<void>((resolve, reject) => {
				open = resolve;
				fail = reject;
			});
			gates.push({ open });
			const settled = handle.result.then(
				() => undefined,
				(error: unknown) => error,
			);
			return {
				...handle,
				result: gate.then(async () => {
					const error = await settled;
					if (error !== undefined) throw error;
					return handle.result;
				}),
				cancel: () => {
					handle.cancel();
					fail(new DbOwnerCancelledError(handle.job.id));
				},
			};
		});
		return {
			indexing: () => gates.length > 0,
			release: () => {
				held = false;
				for (const gate of gates) gate.open();
				submit.mockRestore();
			},
		};
	};
	const liveArtifact = (sessionKey: string) =>
		getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					`SELECT ${copyTextSql("artifact", "memory_artifacts")} AS content FROM memory_artifacts WHERE source_kind = 'transcript' AND session_key = ?`,
				)
				.get(sessionKey),
		) as { content: string } | null;
	const storedTranscript = (sessionKey: string) =>
		getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE agent_id = ? AND session_key = ?`,
				)
				.get("agent-a", sessionKey),
		) as { content: string } | null;
	const liveJob = (id: string) =>
		getDbAccessor().withReadDb((db) =>
			db.prepare("SELECT status, attempts, error, source_format FROM transcript_capture_jobs WHERE id = ?").get(id),
		) as { status: string; attempts: number; error: string | null; source_format: string | null } | null;
	const reply = (sessionKey: string) =>
		appendCanonicalLiveAssistantTurn({
			basePath: dir,
			author: { userId: null, credential: "local" },
			agentId: "agent-a",
			harness: "codex",
			sessionKey,
			project: "/repo",
			message: `Reply in ${sessionKey}.`,
		});

	const liveIndexId = (sessionKey: string) =>
		`tcj_${createHash("sha256").update(`agent-a\0live-index:${sessionKey}`).digest("hex").slice(0, 32)}`;
	const ownerRequests = async () => {
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		const submit = spyOn(owner, "submit");
		const count = (kind: string) => submit.mock.calls.filter(([request]) => request.kind === kind).length;
		const turnAdmissions = () =>
			submit.mock.calls.filter(
				([request]) => request.kind === "session_transcript_capture" && request.input.kind === "turns",
			).length;
		return { count, turnAdmissions, restore: () => submit.mockRestore() };
	};
	const recordPrompt = (sessionKey: string, userMessage: string, project = "/repo") =>
		enqueueLivePromptCapture({
			author: { userId: null, credential: "local" },
			basePath: dir,
			agentId: "agent-a",
			harness: "codex",
			sessionKey,
			project,
			userMessage,
		});
	const prompt = async (sessionKey: string, userMessage: string, project?: string) =>
		(await recordPrompt(sessionKey, userMessage, project))?.id ?? null;
	const waitFor = async (done: () => boolean, ms: number) => {
		const until = Date.now() + ms;
		while (!done() && Date.now() < until) await Bun.sleep(10);
		return done();
	};
	const ageLiveIndex = (sessionKey: string) =>
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				"UPDATE transcript_capture_jobs SET updated_at = '2020-01-01T00:00:00.000Z', created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
			).run(liveIndexId(sessionKey));
		});

	it("a prompt commits its turn without indexing and the session is indexed once after it goes idle", async () => {
		const requests = await ownerRequests();
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			const id = await prompt("idle-index", "The turn is searchable after the session idles.");
			if (!id) throw new Error("Prompt evidence was not admitted");
			await waitForPendingPromptCaptures(getDbAccessor(), "agent-a", "idle-index");
			expect(await waitFor(() => liveJob(id) === null, 5_000)).toBe(true);
			expect(requests.count("source_artifact_upsert")).toBe(0);
			expect(liveJob(liveIndexId("idle-index"))).toMatchObject({ status: "pending", attempts: 0 });
			await reply("idle-index");
			expect(promptThenReply("idle-index")).toEqual([
				["user", "The turn is searchable after the session idles."],
				["assistant", "Reply in idle-index."],
			]);
			const expected = "User: The turn is searchable after the session idles.\nAssistant: Reply in idle-index.";
			expect(liveArtifact("idle-index")).toBeNull();
			expect(await waitFor(() => liveArtifact("idle-index")?.content === expected, 8_000)).toBe(true);
			expect(await waitFor(() => liveJob(liveIndexId("idle-index")) === null, 2_000)).toBe(true);
			expect(storedTranscript("idle-index")).toEqual({ content: expected });
			expect(requests.count("source_artifact_upsert")).toBe(1);
		} finally {
			requests.restore();
			await worker.stop();
		}
	}, 20_000);

	it("a prompt turn and its stop each pass one transcript admission", async () => {
		const id = await prompt("one-admission", "Admitted once under the lock.");
		if (!id) throw new Error("Prompt evidence was not admitted");
		const requests = await ownerRequests();
		try {
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
			expect(requests.turnAdmissions()).toBe(1);
			await reply("one-admission");
			expect(requests.turnAdmissions()).toBe(2);
		} finally {
			requests.restore();
		}
		expect(promptThenReply("one-admission")).toEqual([
			["user", "Admitted once under the lock."],
			["assistant", "Reply in one-admission."],
		]);
	});

	it("a pending live index survives a restart and the restarted worker indexes it", async () => {
		const id = await prompt("restart-index", "Indexed by the next daemon.");
		if (!id) throw new Error("Prompt evidence was not admitted");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		await reply("restart-index");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(false);
		expect(liveArtifact("restart-index")).toBeNull();
		await closeDbAccessor();
		await initTestDbAccessor(join(dir, "memory/memories.db"));
		expect(liveJob(liveIndexId("restart-index"))).toMatchObject({ status: "pending", attempts: 0 });
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			const expected = "User: Indexed by the next daemon.\nAssistant: Reply in restart-index.";
			expect(await waitFor(() => liveArtifact("restart-index")?.content === expected, 8_000)).toBe(true);
			expect(await waitFor(() => liveJob(liveIndexId("restart-index")) === null, 2_000)).toBe(true);
		} finally {
			await worker.stop();
		}
	}, 20_000);

	it("a live index interrupted by shutdown and crashes is re-queued, quarantined, and completes once", async () => {
		const id = await prompt("index-crash", "Committed before the crash.");
		if (!id) throw new Error("Prompt evidence was not admitted");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		await reply("index-crash");
		ageLiveIndex("index-crash");
		const indexId = liveIndexId("index-crash");
		const index = await holdTranscriptIndex();
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			expect(await waitFor(index.indexing, 5_000)).toBe(true);
			expect(liveJob(indexId)?.status).toBe("processing");
		} finally {
			const started = performance.now();
			await worker.stop();
			expect(performance.now() - started).toBeLessThan(2_000);
		}
		expect(liveJob(indexId)).toMatchObject({ status: "pending", attempts: 0, error: null });
		const crashAndBoot = async () => {
			getDbAccessor().withWriteTx((db) => {
				db.prepare(
					"UPDATE transcript_capture_jobs SET status = 'processing', attempts = attempts + 1 WHERE id = ?",
				).run(indexId);
			});
			await recoverTranscriptCaptureJobs(getDbAccessor());
		};
		await crashAndBoot();
		expect(liveJob(indexId)).toMatchObject({ status: "failed", attempts: 1 });
		expect(liveJob(indexId)?.error).toStartWith("crashed_daemon (1/2)");
		await waitForPendingPromptCaptures(getDbAccessor(), "agent-a", "index-crash");
		await crashAndBoot();
		expect(liveJob(indexId)).toMatchObject({ status: "quarantined", attempts: 2 });
		await waitForPendingPromptCaptures(getDbAccessor(), "agent-a", "index-crash");
		index.release();
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(false);
		const ctx = {
			principal: { kind: "local" } as const,
			reason: "test",
			actor: "operator",
			actorType: "operator" as const,
		};
		expect(getDbAccessor().withWriteTx((db) => requeueDeadJobsInTx(db, ctx, { tables: ["capture"] }))).toMatchObject({
			affected: 1,
		});
		ageLiveIndex("index-crash");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(liveJob(indexId)).toBeNull();
		expect(promptThenReply("index-crash")).toEqual([
			["user", "Committed before the crash."],
			["assistant", "Reply in index-crash."],
		]);
		const expected = "User: Committed before the crash.\nAssistant: Reply in index-crash.";
		expect(storedTranscript("index-crash")).toEqual({ content: expected });
		expect(liveArtifact("index-crash")).toEqual({ content: expected });
	});

	it("a turn that commits while its session is indexing is indexed by a second pass", async () => {
		const id = await prompt("index-race", "First question.");
		if (!id) throw new Error("Prompt evidence was not admitted");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		ageLiveIndex("index-race");
		const index = await holdTranscriptIndex();
		const indexing = runTranscriptCaptureOnce(getDbAccessor(), dir);
		expect(await waitFor(index.indexing, 5_000)).toBe(true);
		await reply("index-race");
		index.release();
		expect(await indexing).toBe(true);
		expect(liveJob(liveIndexId("index-race"))).toMatchObject({ status: "pending", attempts: 0 });
		ageLiveIndex("index-race");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(liveJob(liveIndexId("index-race"))).toBeNull();
		expect(liveArtifact("index-race")).toEqual({ content: "User: First question.\nAssistant: Reply in index-race." });
	});

	it("live indexes of one session key under two agents stay with their own agent", async () => {
		const target = (agentId: string) => ({
			author: { userId: null, credential: "local" },
			basePath: dir,
			agentId,
			harness: "codex",
			sessionKey: "shared-key",
			project: "/repo",
		});
		for (const agentId of ["agent-a", "agent-b"]) {
			expect(
				(await enqueueLivePromptCapture({ ...target(agentId), userMessage: `Only ${agentId} asked this.` }))?.id,
			).toBeString();
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
			await appendCanonicalLiveAssistantTurn({ ...target(agentId), message: `Only ${agentId} heard this.` });
		}
		const rows = () =>
			getDbAccessor().withReadDb((db) =>
				db
					.prepare(
						"SELECT agent_id, session_key, status FROM transcript_capture_jobs WHERE source_identity = 'live-index:shared-key' ORDER BY agent_id",
					)
					.all(),
			);
		expect(rows()).toEqual([
			{ agent_id: "agent-a", session_key: "shared-key", status: "pending" },
			{ agent_id: "agent-b", session_key: "shared-key", status: "pending" },
		]);
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				"UPDATE transcript_capture_jobs SET updated_at = '2020-01-01T00:00:00.000Z', created_at = '2020-01-01T00:00:00.000Z' WHERE source_identity = 'live-index:shared-key'",
			).run();
		});
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(rows()).toEqual([]);
		const artifacts = getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					`SELECT agent_id, ${copyTextSql("artifact", "memory_artifacts")} AS content FROM memory_artifacts WHERE source_kind = 'transcript' AND session_key = 'shared-key' ORDER BY agent_id`,
				)
				.all(),
		);
		expect(artifacts).toEqual([
			{ agent_id: "agent-a", content: "User: Only agent-a asked this.\nAssistant: Only agent-a heard this." },
			{ agent_id: "agent-b", content: "User: Only agent-b asked this.\nAssistant: Only agent-b heard this." },
		]);
	});

	it("a session-end capture that indexes the session supersedes its pending live index", async () => {
		const id = await prompt("ended-live", "Asked before the session ended.");
		if (!id) throw new Error("Prompt evidence was not admitted");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		await reply("ended-live");
		expect(liveJob(liveIndexId("ended-live"))?.status).toBe("pending");
		await Bun.sleep(5);
		const end = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "agent-a",
			harness: "codex",
			sessionKey: "ended-live",
			sessionId: "ended-live",
			project: "/repo",
			transcript: "User: Asked before the session ended.\nAssistant: Reply in ended-live.",
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: new Date().toISOString(),
			endedAt: new Date().toISOString(),
		});
		if (!end) throw new Error("expected session-end capture");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect((await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", end))?.status).toBe("completed");
		expect(liveJob(liveIndexId("ended-live"))).toBeNull();
		expect(liveArtifact("ended-live")?.content).toContain("Reply in ended-live.");
	});

	it("a barrier woken near its deadline keeps time for its final owner check", async () => {
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		const original = owner.submit.bind(owner);
		let checks = 0;
		const submit = spyOn(owner, "submit").mockImplementation((request, options) => {
			const handle = original(request, options);
			if (request.kind !== "transcript_capture_transition" || request.input.action !== "session-pending") return handle;
			void handle.result.catch(() => undefined);
			checks++;
			const latency = checks === 1 ? options.deadlineMs - 30 : 100;
			return {
				...handle,
				result: new Promise((resolve, reject) => {
					if (options.deadlineMs < latency)
						setTimeout(() => reject(new DbOwnerDeadlineError(handle.job.id)), options.deadlineMs);
					else setTimeout(() => resolve(1), latency);
				}),
			};
		});
		try {
			await expect(waitForPendingPromptCaptures(getDbAccessor(), "agent-a", "late-wake")).rejects.toMatchObject({
				code: "transcript_capture_queue_deadline",
			});
			expect(checks).toBeGreaterThanOrEqual(2);
		} finally {
			submit.mockRestore();
			await worker.stop();
		}
	});

	it("records live turns past the session and agent caps and drains every turn in order", async () => {
		const expected = new Map<string, [string, string][]>();
		const send = async (sessionKey: string, text: string) => {
			expect(await prompt(sessionKey, text)).toBeTruthy();
			expected.set(sessionKey, [...(expected.get(sessionKey) ?? []), ["user", text]]);
		};
		for (let turn = 0; turn < 40; turn++) await send("flood-a", `Flood A question ${turn}.`);
		for (const session of ["flood-b", "flood-c", "flood-d"])
			for (let turn = 0; turn < 32; turn++) await send(session, `${session} question ${turn}.`);
		expect(await reply("flood-a")).toBe("pending");
		expected.set("flood-a", [...(expected.get("flood-a") ?? []), ["assistant", "Reply in flood-a."]]);
		await send("flood-a", "Flood A after the reply.");
		const counts = () =>
			getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare(
							"SELECT status, COUNT(*) AS count FROM transcript_capture_jobs WHERE source_identity LIKE 'live-turns:%' GROUP BY status",
						)
						.all() as { status: string; count: number }[],
			);
		const before = Object.fromEntries(counts().map((row) => [row.status, row.count]));
		expect(Object.values(before).reduce((total, count) => total + count, 0)).toBe(138);
		expect(before.pending).toBe(128);
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			expect(await waitFor(() => counts().length === 0, 60_000)).toBe(true);
		} finally {
			await worker.stop();
		}
		for (const [sessionKey, turns] of expected) {
			expect(promptThenReply(sessionKey)).toEqual(turns);
			expect(storedTranscript(sessionKey)?.content).toBe(
				turns.map(([role, text]) => `${role === "user" ? "User" : "Assistant"}: ${text}`).join("\n"),
			);
		}
	}, 90_000);

	it("records a turn past an agent's capture byte budget as a dropped gap without losing other turns", async () => {
		const fill = (agentId: string) => {
			const id = `tcj_filler_${agentId}`;
			const now = new Date().toISOString();
			getDbAccessor().withWriteTx((db) => {
				db.prepare(
					`INSERT INTO transcript_capture_jobs (id, agent_id, harness, session_key, session_id, transcript, source_identity, source_sha256, captured_at, summary_status, status, attempts, max_attempts, created_at, updated_at)
					 VALUES (?, ?, 'codex', 'filler', 'filler', ?, ?, 'filler', ?, 'not_requested', 'processing', 1, 5, ?, ?)`,
				).run(id, agentId, "x".repeat(64 * 1024 * 1024), `live-turns:${id}`, now, now, now);
			});
			return () =>
				getDbAccessor().withWriteTx((db) => {
					db.prepare("DELETE FROM transcript_capture_jobs WHERE id = ?").run(id);
				});
		};
		expect(await recordPrompt("budget", "Kept before the backlog.")).toMatchObject({ captured: "pending" });
		const release = fill("agent-a");
		const dropped = await recordPrompt("budget", "Lost past the budget.");
		expect(dropped).toMatchObject({ captured: "dropped" });
		expect(await reply("budget")).toEqual({ dropped: "backlog_full" });
		expect(
			await enqueueLivePromptCapture({
				author: { userId: null, credential: "local" },
				basePath: dir,
				agentId: "agent-b",
				harness: "codex",
				sessionKey: "budget",
				project: "/repo",
				userMessage: "Another agent keeps its own budget.",
			}),
		).toMatchObject({ captured: "pending" });
		release();
		expect(await recordPrompt("budget", "Kept after the backlog drained.")).toMatchObject({ captured: "pending" });
		const liveRows = () =>
			getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare(
							"SELECT agent_id, status, error, length(transcript) AS bytes, raw_transcript FROM transcript_capture_jobs WHERE source_identity LIKE 'live-turns:%' ORDER BY created_at",
						)
						.all() as {
						agent_id: string;
						status: string;
						error: string | null;
						bytes: number;
						raw_transcript: string;
					}[],
			);
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			expect(await waitFor(() => liveRows().every((row) => row.status === "dropped"), 30_000)).toBe(true);
		} finally {
			await worker.stop();
		}
		const gap = "[signet: turn not captured (backlog full)]";
		const records = readFileSync(join(dir, "memory/codex/transcripts/transcript.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((record) => record.session_key === "budget" && record.agent_id === "agent-a");
		expect(records.map((record) => [record.role, record.content, record.synthetic ?? null, record.seq])).toEqual([
			["user", "Kept before the backlog.", null, 1],
			["user", gap, "capture_gap", 2],
			["assistant", gap, "capture_gap", 3],
			["user", "Kept after the backlog drained.", null, 4],
		]);
		expect(storedTranscript("budget")).toEqual({
			content: "User: Kept before the backlog.\nUser: Kept after the backlog drained.",
		});
		const other = getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE agent_id = 'agent-b' AND session_key = 'budget'`,
				)
				.get(),
		);
		expect(other).toEqual({ content: "User: Another agent keeps its own budget." });
		const left = liveRows();
		expect(left).toHaveLength(2);
		for (const row of left) {
			expect(row).toMatchObject({ agent_id: "agent-a", status: "dropped", bytes: 0 });
			expect(row.error).toContain("backlog full");
			expect(row.raw_transcript).not.toContain("Lost past the budget");
			expect(row.raw_transcript).not.toContain("Reply in budget");
		}
	}, 60_000);

	it("terminal capture rows keep their payload outside the live byte budget", async () => {
		const now = new Date().toISOString();
		await getDbAccessor().withWriteTxAsync((db) => {
			const insert = db.prepare(
				`INSERT INTO transcript_capture_jobs (id, agent_id, harness, session_key, session_id, transcript, source_identity, source_sha256, captured_at, summary_status, status, attempts, max_attempts, error, created_at, updated_at)
				 VALUES (?, 'agent-a', 'codex', 'stuck', 'stuck', ?, ?, 'stuck', ?, 'not_requested', ?, ?, 5, 'stuck', ?, ?)`,
			);
			for (const [index, status, attempts] of [
				[0, "dead", 5],
				[1, "failed", 5],
				[2, "quarantined", 2],
				[3, "dropped", 1],
			] as const)
				insert.run(
					`tcj_stuck_${index}`,
					"x".repeat(24 * 1024 * 1024),
					`live-turns:stuck-${index}`,
					now,
					status,
					attempts,
					now,
					now,
				);
		});
		expect(await recordPrompt("fresh", "Stuck rows do not crowd out a fresh turn.")).toMatchObject({
			captured: "pending",
		});
	}, 60_000);

	it("promotes another agent's deferred turns while one agent's deferred backlog is blocked", async () => {
		const at = (offset: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, offset)).toISOString();
		await getDbAccessor().withWriteTxAsync((db) => {
			const insert = db.prepare(
				`INSERT INTO transcript_capture_jobs (id, agent_id, harness, session_key, session_id, transcript, raw_transcript, source_identity, source_sha256, captured_at, summary_status, status, attempts, max_attempts, created_at, updated_at)
				 VALUES (?, ?, 'codex', ?, ?, 'User: queued', NULL, ?, 'sha', ?, 'not_requested', ?, 0, 5, ?, ?)`,
			);
			let offset = 0;
			const row = (agentId: string, sessionKey: string, status: string) => {
				const id = `tcj_${agentId}_${status}_${offset}`;
				const time = at(offset++);
				insert.run(id, agentId, sessionKey, sessionKey, `live-turns:${id}`, time, status, time, time);
			};
			for (let index = 0; index < 32; index++) row("agent-a", "flooded", "pending");
			for (let index = 0; index < 300; index++) row("agent-a", "flooded", "deferred");
			for (let index = 0; index < 3; index++) row("agent-b", "patient", "deferred");
			for (let index = 0; index < 3; index++) row("agent-a", "quiet", "deferred");
		});
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		await owner.submit(
			{
				kind: "domain",
				ownerKind: "transcript_capture_transition",
				command: {
					op: "capture.promote",
					payload: {
						requestId: crypto.randomUUID(),
						now: new Date().toISOString(),
						deadlineMs: 5000,
						actor: { kind: "scheduler" },
						target: { kind: "workspace" },
						input: { page: { limit: 32, cursor: null } },
					},
				},
			},
			{ lane: "write", operation: "capture.promote.fixture", deadlineMs: 5000 },
		).result;
		const statuses = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						"SELECT agent_id, session_key, status, COUNT(*) AS count FROM transcript_capture_jobs GROUP BY agent_id, session_key, status ORDER BY agent_id, session_key, status",
					)
					.all() as { agent_id: string; session_key: string; status: string; count: number }[],
		);
		expect(statuses).toEqual([
			{ agent_id: "agent-a", session_key: "flooded", status: "deferred", count: 300 },
			{ agent_id: "agent-a", session_key: "flooded", status: "pending", count: 32 },
			{ agent_id: "agent-a", session_key: "quiet", status: "pending", count: 3 },
			{ agent_id: "agent-b", session_key: "patient", status: "pending", count: 3 },
		]);
	});

	it("drops a turn whose author conflicts with its session's speaker as a counted gap", async () => {
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				"INSERT INTO session_transcripts (session_key, content, harness, project, agent_id, created_at, speaker_user_id) VALUES (?, '', 'codex', '/repo', 'agent-a', ?, 'usr_other')",
			).run("bound", new Date().toISOString());
		});
		expect(await recordPrompt("bound", "A local turn into a bound session.")).toMatchObject({ captured: "pending" });
		const rows = () =>
			getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare(
							"SELECT status, error, length(transcript) AS bytes, raw_transcript FROM transcript_capture_jobs WHERE source_identity LIKE 'live-turns:%'",
						)
						.all() as { status: string; error: string | null; bytes: number; raw_transcript: string }[],
			);
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			expect(await waitFor(() => rows().every((row) => row.status === "dropped"), 30_000)).toBe(true);
			expect(await reply("bound")).toEqual({ dropped: "speaker_conflict" });
		} finally {
			await worker.stop();
		}
		const left = rows();
		expect(left).toHaveLength(2);
		for (const row of left) {
			expect(row).toMatchObject({ status: "dropped", bytes: 0 });
			expect(row.error).toContain("another speaker");
			expect(row.raw_transcript).not.toContain("A local turn into a bound session.");
			expect(row.raw_transcript).not.toContain("Reply in bound");
		}
		const gap = "[signet: turn not captured (speaker conflict)]";
		expect(promptThenReply("bound")).toEqual([
			["user", gap],
			["assistant", gap],
		]);
		expect(storedTranscript("bound")).toEqual({ content: "" });
		expect(
			await getDbAccessor().withWriteTxAsync((db) =>
				transitionTranscriptCaptureInTx(db, { action: "dropped", agentId: "agent-a" }),
			),
		).toBe(2);
	}, 60_000);

	it("coalesces source generations without storing transcript payloads", async () => {
		const sourcePath = join(sources, "session.jsonl");
		writeFileSync(
			sourcePath,
			`${jsonlTranscript([
				["user", "first"],
				["assistant", "reply"],
			])}\n`,
			"utf8",
		);
		const input = {
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "source-session",
			sessionId: "source-session",
			project: "/repo",
			transcript: "inline snapshot should never win ".repeat(200_000),
			rawTranscript: "raw inline snapshot should never be stored ".repeat(200_000),
			transcriptPath: sourcePath,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		} as const;

		const first = await enqueueTranscriptCaptureJob(getDbAccessor(), input);
		if (!first) throw new Error("expected source capture job");
		const stored = getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					"SELECT transcript, raw_transcript, source_identity, source_sha256 FROM transcript_capture_jobs WHERE id = ?",
				)
				.get(first),
		) as {
			transcript: string;
			raw_transcript: string | null;
			source_identity: string | null;
			source_sha256: string | null;
		};
		expect(stored.transcript).toBe("");
		expect(stored.raw_transcript).toBeNull();
		expect(stored.source_identity).toBeTruthy();
		expect(stored.source_sha256).toBeNull();

		expect(
			await enqueueTranscriptCaptureJob(getDbAccessor(), { ...input, capturedAt: "2026-06-20T10:01:00.000Z" }),
		).toBe(first);
		expect(
			getDbAccessor().withReadDb((db) => db.prepare("SELECT COUNT(*) AS count FROM transcript_capture_jobs").get()),
		).toEqual({ count: 1 });

		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(await getTranscriptCaptureStatus(getDbAccessor(), "agent-a")).toMatchObject({ completed: 1 });
		const canonical = readFileSync(join(dir, "memory", "pi", "transcripts", "transcript.jsonl"), "utf8");
		expect(canonical).toContain("first");
		expect(canonical).not.toContain("inline snapshot should never win");

		writeFileSync(
			sourcePath,
			`${jsonlTranscript([
				["user", "first"],
				["assistant", "reply"],
				["user", "second"],
			])}\n`,
			"utf8",
		);
		const second = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			...input,
			capturedAt: "2026-06-20T10:02:00.000Z",
		});
		expect(second).toBe(first);
		expect(
			getDbAccessor().withReadDb((db) => db.prepare("SELECT COUNT(*) AS count FROM transcript_capture_jobs").get()),
		).toEqual({ count: 1 });
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(readFileSync(join(dir, "memory", "pi", "transcripts", "transcript.jsonl"), "utf8")).toContain("second");
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare(
						`SELECT ${copyTextSql("artifact", "memory_artifacts")} AS content FROM memory_artifacts WHERE source_kind = 'transcript' LIMIT 1`,
					)
					.get(),
			),
		).toMatchObject({ content: expect.stringContaining("second") });

		writeFileSync(
			sourcePath,
			`${jsonlTranscript([
				["user", "first"],
				["assistant", "reply"],
			])}\n`,
			"utf8",
		);
		const shorterGeneration = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			...input,
			capturedAt: "2026-06-20T10:03:00.000Z",
		});
		expect(shorterGeneration).toBe(first);
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(readFileSync(join(dir, "memory", "pi", "transcripts", "transcript.jsonl"), "utf8")).toContain("second");
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare(
						`SELECT ${copyTextSql("artifact", "memory_artifacts")} AS content FROM memory_artifacts WHERE source_kind = 'transcript' LIMIT 1`,
					)
					.get(),
			),
		).toMatchObject({ content: expect.stringContaining("second") });
	});

	it("revalidates a completed source when bytes change without changing stat metadata", async () => {
		const sourcePath = join(sources, "same-stat.jsonl");
		const replacement = `${jsonlTranscript([
			["user", "first"],
			["user", "x"],
		])}\n`;
		const padding = Buffer.byteLength(replacement) - Buffer.byteLength(`${jsonlTranscript([["user", ""]])}\n`);
		const initial = `${jsonlTranscript([["user", "z".repeat(padding)]])}\n`;
		expect(Buffer.byteLength(initial)).toBe(Buffer.byteLength(replacement));
		writeFileSync(sourcePath, initial, "utf8");
		const initialStat = statSync(sourcePath);
		utimesSync(sourcePath, initialStat.atime, new Date(Math.trunc(initialStat.mtimeMs)));
		const input = {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "same-stat-session",
			sessionId: "same-stat-session",
			project: "/repo",
			transcript: "",
			rawTranscript: "",
			transcriptPath: sourcePath,
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		} as const;

		const first = await enqueueTranscriptCaptureJob(getDbAccessor(), input);
		if (!first) throw new Error("expected initial source capture job");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		const originalStat = statSync(sourcePath);
		expect(readFileSync(join(dir, "memory", "pi", "transcripts", "transcript.jsonl"), "utf8")).not.toContain(
			'"content":"x"',
		);

		writeFileSync(sourcePath, replacement, "utf8");
		utimesSync(sourcePath, originalStat.atime, originalStat.mtime);
		const rewrittenStat = statSync(sourcePath);
		expect(rewrittenStat.size).toBe(originalStat.size);
		expect(rewrittenStat.mtimeMs).toBe(Math.trunc(originalStat.mtimeMs));

		expect(
			await enqueueTranscriptCaptureJob(getDbAccessor(), { ...input, capturedAt: "2026-06-20T10:01:00.000Z" }),
		).toBe(first);
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(readFileSync(join(dir, "memory", "pi", "transcripts", "transcript.jsonl"), "utf8")).not.toContain(
			'"content":"x"',
		);
	});

	it("fails a source capture whose file grows while it is read", async () => {
		const sourcePath = join(sources, "growing-session.jsonl");
		writeFileSync(sourcePath, `${jsonlTranscript([["user", "first"]])}\n`, "utf8");
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "growing-session",
			sessionId: "growing-session",
			project: "/repo",
			transcript: "",
			transcriptPath: sourcePath,
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		});
		if (!id) throw new Error("expected growing source capture job");

		const probe = await open(sourcePath, "r");
		const proto: HandleRead = Object.getPrototypeOf(probe);
		await probe.close();
		const original = proto.read;
		const compute = spyOn(contentClient, "computeContent").mockImplementation(runContentCompute);
		const read = spyOn(proto, "read").mockImplementation(async function (
			this: FileHandle,
			buffer,
			offset,
			length,
			position,
		) {
			const bytes = await original.call(this, buffer, offset, length, position);
			if (bytes.bytesRead === 0) appendFileSync(sourcePath, `${jsonlTranscript([["assistant", "late"]])}\n`, "utf8");
			return bytes;
		});
		try {
			await runTranscriptCaptureOnce(getDbAccessor(), dir);
		} finally {
			read.mockRestore();
			compute.mockRestore();
		}
		expect(await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id)).toMatchObject({
			status: "failed",
			error: expect.stringContaining("transcript source changed while reading"),
		});
	});

	it("fails a source capture whose read returns fewer bytes than the file holds", async () => {
		const sourcePath = join(sources, "short-session.jsonl");
		const firstLine = jsonlTranscript([["user", "first"]]);
		writeFileSync(sourcePath, `${firstLine}\n${jsonlTranscript([["assistant", "second"]])}\n`, "utf8");
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "short-session",
			sessionId: "short-session",
			project: "/repo",
			transcript: "",
			transcriptPath: sourcePath,
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		});
		if (!id) throw new Error("expected short source capture job");

		const probe = await open(sourcePath, "r");
		const proto: HandleRead = Object.getPrototypeOf(probe);
		await probe.close();
		const original = proto.read;
		const compute = spyOn(contentClient, "computeContent").mockImplementation(runContentCompute);
		let checked = false;
		const read = spyOn(proto, "read").mockImplementation(async function (
			this: FileHandle,
			buffer,
			offset,
			length,
			position,
		) {
			const limit = firstLine.length + 1 - position;
			if (checked && limit <= 0) return { bytesRead: 0 };
			const bytes = await original.call(this, buffer, offset, checked ? Math.min(length, limit) : length, position);
			checked = true;
			return bytes;
		});
		try {
			await runTranscriptCaptureOnce(getDbAccessor(), dir);
		} finally {
			read.mockRestore();
			compute.mockRestore();
		}
		expect(await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id)).toMatchObject({
			status: "failed",
			error: expect.stringContaining("transcript source changed while reading"),
		});
	});

	it("warns once when a captured transcript file has more than one link", async () => {
		const target = join(sources, "linked-target.jsonl");
		writeFileSync(target, `${jsonlTranscript([["user", "linked"]])}\n`, "utf8");
		const sourcePath = join(sources, "linked-session.jsonl");
		linkSync(target, sourcePath);
		const warn = spyOn(logger, "warn");
		try {
			const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
				basePath: dir,
				workspaceRoots: [dir],
				agentId: "agent-a",
				harness: "pi",
				sessionKey: "linked-session",
				sessionId: "linked-session",
				project: "/repo",
				transcript: "",
				transcriptPath: sourcePath,
				capturedAt: "2026-06-20T10:00:00.000Z",
				endedAt: "2026-06-20T10:00:00.000Z",
			});
			if (!id) throw new Error("expected linked source capture job");
			await runTranscriptCaptureOnce(getDbAccessor(), dir);
			const linkWarnings = warn.mock.calls.filter(
				([, message]) => message === "Transcript file has more than one link",
			);
			expect(linkWarnings).toEqual([
				["transcripts", "Transcript file has more than one link", { path: realpathSync(sourcePath), links: 2 }],
			]);
		} finally {
			warn.mockRestore();
		}
	});

	it("does not mutate completed session state for a divergent stale source", async () => {
		const sourcePath = join(sources, "stale-session.jsonl");
		const input = {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "stale-session",
			sessionId: "stale-session",
			project: "/repo",
			transcript: "",
			rawTranscript: "",
			transcriptPath: sourcePath,
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		} as const;
		writeFileSync(
			sourcePath,
			`${jsonlTranscript([
				["user", "first"],
				["user", "second"],
			])}\n`,
			"utf8",
		);
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), input);
		if (!id) throw new Error("expected initial source capture job");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);

		writeFileSync(sourcePath, `${jsonlTranscript([["user", "stale"]])}\n`, "utf8");
		expect(
			await enqueueTranscriptCaptureJob(getDbAccessor(), { ...input, capturedAt: "2026-06-20T10:01:00.000Z" }),
		).toBe(id);
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id)).toMatchObject({
			status: "failed",
			error: expect.stringContaining("canonical transcript mismatch"),
		});

		const stored = await getDbAccessor().withReadDbAsync(
			(db) =>
				db
					.prepare(
						`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE agent_id = ? AND session_key = ?`,
					)
					.get("agent-a", "stale-session") as { content: string } | undefined,
		);
		expect(stored?.content).toContain("second");
		expect(stored?.content).not.toContain("stale");
		expect(readFileSync(join(dir, "memory", "pi", "transcripts", "transcript.jsonl"), "utf8")).toContain(
			'"content":"second"',
		);
		expect(readdirSync(join(dir, ".daemon", "logs", "transcripts"))).toHaveLength(1);
	});

	it("completes a source capture that fills the gaps of a completed live-only session", async () => {
		const sourcePath = join(sources, "live-session.jsonl");
		for (const userMessage of ["first question", "second question"]) {
			await appendCanonicalLiveTranscriptTurns({
				basePath: dir,
				agentId: "agent-a",
				harness: "pi",
				sessionKey: "live-session",
				project: "/repo",
				userMessage,
			});
		}
		await upsertSessionTranscriptAsync(
			"live-session",
			"User: first question\nUser: second question",
			"pi",
			"/repo",
			"agent-a",
			"2026-06-20T10:00:00.000Z",
			getDbAccessor(),
			{ completedAt: "2026-06-20T10:00:00.000Z" },
		);
		writeFileSync(
			sourcePath,
			`${jsonlTranscript([
				["user", "first question"],
				["assistant", "first answer"],
				["user", "second question"],
				["assistant", "second answer"],
			])}\n`,
			"utf8",
		);

		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "live-session",
			sessionId: "live-session",
			project: "/repo",
			transcript: "",
			rawTranscript: "",
			transcriptPath: sourcePath,
			capturedAt: "2026-06-20T10:01:00.000Z",
			endedAt: "2026-06-20T10:01:00.000Z",
		});
		if (!id) throw new Error("expected source capture job");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);

		expect(await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id)).toMatchObject({ status: "completed" });
		const canonical = readFileSync(join(dir, "memory", "pi", "transcripts", "transcript.jsonl"), "utf8");
		expect(canonical).toContain('"content":"first answer"');
		expect(canonical).toContain('"content":"second answer"');
		expect(canonical).not.toContain('"source_format":"live"');
	});

	it.each([
		["everything", [], ""],
		["less", [["user", "only the file has this"]], "only the file has this"],
	] as const)("keeps the text of a capture when its completed session holds %s", async (_name, extra, kept) => {
		const sourcePath = join(sources, "completed-elsewhere.jsonl");
		const turns = [
			["user", "first question"],
			["assistant", "first answer"],
		] as const;
		await upsertSessionTranscriptAsync(
			"completed-elsewhere",
			"User: first question\nAssistant: first answer",
			"pi",
			"/repo",
			"agent-a",
			"2026-06-20T10:00:00.000Z",
			getDbAccessor(),
			{ completedAt: "2026-06-20T10:00:00.000Z" },
		);
		writeFileSync(sourcePath, `${jsonlTranscript([...turns, ...extra])}\n`, "utf8");
		await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "completed-elsewhere",
			sessionId: "completed-elsewhere",
			project: "/repo",
			transcript: "",
			transcriptPath: sourcePath,
			capturedAt: "2026-06-20T10:01:00.000Z",
			endedAt: "2026-06-20T10:01:00.000Z",
		});
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		const artifact = await getDbAccessor().withReadDbAsync((db) =>
			db.prepare("SELECT content FROM memory_artifacts WHERE session_key = 'completed-elsewhere'").get(),
		);
		expect(artifact).toEqual({ content: kept ? expect.stringContaining(kept) : "" });
	});

	it("indexes the live prompts that the source capture keeps", async () => {
		const sourcePath = join(sources, "kept-live.jsonl");
		for (const userMessage of ["first question", "cancelled prompt", "second question"]) {
			await appendCanonicalLiveTranscriptTurns({
				basePath: dir,
				agentId: "agent-a",
				harness: "pi",
				sessionKey: "kept-live",
				project: "/repo",
				userMessage,
			});
		}
		writeFileSync(
			sourcePath,
			`${jsonlTranscript([
				["user", "first question"],
				["assistant", "first answer"],
				["user", "second question"],
				["assistant", "second answer"],
			])}\n`,
			"utf8",
		);

		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "kept-live",
			sessionId: "kept-live",
			project: "/repo",
			transcript: "",
			rawTranscript: "",
			transcriptPath: sourcePath,
			capturedAt: "2026-06-20T10:01:00.000Z",
			endedAt: "2026-06-20T10:01:00.000Z",
		});
		if (!id) throw new Error("expected source capture job");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);

		expect(await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id)).toMatchObject({ status: "completed" });
		const canonical = readFileSync(join(dir, "memory", "pi", "transcripts", "transcript.jsonl"), "utf8");
		expect(canonical).toContain('"content":"cancelled prompt"');
		expect(canonical).toContain('"content":"second answer"');
		const artifact = await getDbAccessor().withReadDbAsync(
			(db) =>
				db
					.prepare(
						`SELECT ${copyTextSql("artifact", "memory_artifacts")} AS content FROM memory_artifacts WHERE source_kind = 'transcript' LIMIT 1`,
					)
					.get() as { content: string } | undefined,
		);
		expect(artifact?.content).toBe(
			[
				"User: first question",
				"Assistant: first answer",
				"User: cancelled prompt",
				"User: second question",
				"Assistant: second answer",
			].join("\n"),
		);
	});

	it("clears recoverable legacy payloads without deleting the job", async () => {
		const sourcePath = join(sources, "legacy.jsonl");
		writeFileSync(sourcePath, `${jsonlTranscript([["user", "recoverable"]])}\n`, "utf8");
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "legacy-session",
			sessionId: "legacy-session",
			project: null,
			transcript: "User: recoverable",
			rawTranscript: "raw duplicate",
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		});
		if (!id) throw new Error("expected legacy payload job");
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE transcript_capture_jobs SET status = 'completed', transcript_path = ? WHERE id = ?").run(
				sourcePath,
				id,
			);
		});

		expect(await cleanupTranscriptCaptureStorage(getDbAccessor())).toMatchObject({ clearedRows: 1 });
		expect(
			getDbAccessor().withReadDb((db) =>
				db.prepare("SELECT transcript, raw_transcript FROM transcript_capture_jobs WHERE id = ?").get(id),
			),
		).toEqual({ transcript: "", raw_transcript: null });
	});

	it("boot keeps queued and quarantined prompt payloads until each turn commits", async () => {
		const { DEFAULT_RETENTION, runRetentionSweepOnce } = await import("../../workers/retention");
		for (const sessionKey of ["kept", "kept-quarantined"]) {
			expect(await prompt(sessionKey, `First prompt in ${sessionKey}.`)).toBeTruthy();
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		}
		const queued = await prompt("kept", "Second prompt survives restart.");
		const held = await prompt("kept-quarantined", "Quarantined prompt keeps its evidence.");
		if (!queued || !held) throw new Error("Prompt evidence was not admitted");
		for (let crash = 0; crash < 2; crash++) {
			getDbAccessor().withWriteTx((db) => {
				db.prepare(
					"UPDATE transcript_capture_jobs SET status = 'processing', attempts = attempts + 1 WHERE id = ?",
				).run(held);
			});
			await recoverTranscriptCaptureJobs(getDbAccessor());
		}
		const payload = (id: string) =>
			getDbAccessor().withReadDb((db) =>
				db
					.prepare("SELECT status, transcript, raw_transcript AS raw FROM transcript_capture_jobs WHERE id = ?")
					.get(id),
			) as { status: string; transcript: string; raw: string | null };
		const before = { queued: payload(queued), held: payload(held) };
		expect(before.queued.status).toBe("pending");
		expect(before.held.status).toBe("quarantined");
		expect(before.queued.raw).toContain("Second prompt survives restart.");
		expect(before.held.raw).toContain("Quarantined prompt keeps its evidence.");
		for (let boot = 0; boot < 3; boot++) {
			await closeDbAccessor();
			await initTestDbAccessor(join(dir, "memory/memories.db"));
			reportStartupGrace(60_000);
			const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
			await worker.stop();
			resetPressureState();
			expect({ queued: payload(queued), held: payload(held) }).toEqual(before);
			getDbAccessor().withWriteTx((db) => {
				db.prepare("UPDATE transcript_capture_jobs SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(held);
			});
			await runRetentionSweepOnce(getDbAccessor(), {
				...DEFAULT_RETENTION,
				completedJobRetentionMs: 0,
				deadJobRetentionMs: 0,
			});
			expect(payload(held)).toMatchObject({ status: "quarantined", raw: before.held.raw });
		}
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(storedTranscript("kept")).toEqual({
			content: "User: First prompt in kept.\nUser: Second prompt survives restart.",
		});
		expect(promptThenReply("kept")).toEqual([
			["user", "First prompt in kept."],
			["user", "Second prompt survives restart."],
		]);
		const requeued = getDbAccessor().withWriteTx((db) =>
			requeueDeadJobsInTx(
				db,
				{ principal: { kind: "local" } as const, reason: "test", actor: "operator", actorType: "operator" },
				{ tables: ["capture"], ids: [held] },
			),
		);
		expect(requeued).toMatchObject({ capturesAffected: 1 });
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(storedTranscript("kept-quarantined")).toEqual({
			content: "User: First prompt in kept-quarantined.\nUser: Quarantined prompt keeps its evidence.",
		});
		expect(promptThenReply("kept-quarantined")).toEqual([
			["user", "First prompt in kept-quarantined."],
			["user", "Quarantined prompt keeps its evidence."],
		]);
	}, 30_000);

	it("rejects a live turn whose lease disappears before commit", async () => {
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		const original = owner.submit.bind(owner);
		const submit = spyOn(owner, "submit").mockImplementation(
			(request: Parameters<typeof original>[0], options: Parameters<typeof original>[1]) => {
				if (request.kind === "transcript_capture_transition" && request.input.action === "commit-turn") {
					const id = request.input.job.lease.jobId;
					getSyncDbAccessor().withWriteTx((db) =>
						db.prepare("DELETE FROM transcript_capture_jobs WHERE id = ?").run(id),
					);
				}
				return original(request, options);
			},
		);
		try {
			await expect(reply("lost-lease")).rejects.toThrow("Transcript capture lease was lost before its turn committed");
			expect(storedTranscript("lost-lease")).toBeNull();
		} finally {
			submit.mockRestore();
		}
	});

	it("records two identical prompts in a row as two turns and replays a failed commit once", async () => {
		expect(await prompt("repeat", "continue")).toBeTruthy();
		expect(await prompt("repeat", "continue")).toBeTruthy();
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		const original = owner.submit.bind(owner);
		let failed = 0;
		const submit = spyOn(owner, "submit").mockImplementation(
			(request: Parameters<typeof original>[0], options: Parameters<typeof original>[1]) => {
				if (
					failed === 0 &&
					request.kind === "transcript_capture_transition" &&
					request.input.action === "commit-turn"
				) {
					failed++;
					throw new Error("commit failed after the JSONL append");
				}
				return original(request, options);
			},
		);
		try {
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		} finally {
			submit.mockRestore();
		}
		expect(
			getDbAccessor().withReadDb((db) =>
				db
					.prepare(
						"SELECT status, error FROM transcript_capture_jobs WHERE session_key = 'repeat' AND status = 'failed'",
					)
					.all(),
			),
		).toEqual([{ status: "failed", error: "commit failed after the JSONL append" }]);
		getDbAccessor().withWriteTx((db) =>
			db
				.prepare(
					"UPDATE transcript_capture_jobs SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE session_key = 'repeat' AND status = 'failed'",
				)
				.run(),
		);
		for (let run = 0; run < 3; run++) await runTranscriptCaptureOnce(getDbAccessor(), dir);
		expect(storedTranscript("repeat")).toEqual({ content: "User: continue\nUser: continue" });
		expect(promptThenReply("repeat")).toEqual([
			["user", "continue"],
			["user", "continue"],
		]);
	});

	it("a quarantined prompt requeued after its session ended does not duplicate the ended transcript", async () => {
		expect(await prompt("ended-held", "Opening question.")).toBeTruthy();
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		const held = await prompt("ended-held", "HELD question.");
		if (!held) throw new Error("Prompt evidence was not admitted");
		for (let crash = 0; crash < 2; crash++) {
			getDbAccessor().withWriteTx((db) => {
				db.prepare(
					"UPDATE transcript_capture_jobs SET status = 'processing', attempts = attempts + 1 WHERE id = ?",
				).run(held);
			});
			await recoverTranscriptCaptureJobs(getDbAccessor());
		}
		expect(liveJob(held)?.status).toBe("quarantined");
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			await reply("ended-held");
			expect(await prompt("ended-held", "Later question.")).toBeTruthy();
			await waitForPendingPromptCaptures(getDbAccessor(), "agent-a", "ended-held");
		} finally {
			await worker.stop();
		}
		const sessionRecords = () =>
			readFileSync(join(dir, "memory/codex/transcripts/transcript.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
				.filter((record) => record.session_key === "ended-held")
				.map((record) => [record.seq, record.role, record.content]);
		const ended =
			"User: Opening question.\nUser: HELD question.\nAssistant: Reply in ended-held.\nUser: Later question.\nAssistant: Final reply.";
		await Bun.sleep(5);
		const end = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "agent-a",
			harness: "codex",
			sessionKey: "ended-held",
			sessionId: "ended-held",
			project: "/repo",
			transcript: ended,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: new Date().toISOString(),
			endedAt: new Date().toISOString(),
		});
		if (!end) throw new Error("expected session-end capture");
		for (let run = 0; run < 4; run++) await runTranscriptCaptureOnce(getDbAccessor(), dir);
		expect((await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", end))?.status).toBe("completed");
		const endedStore = storedTranscript("ended-held");
		const endedRecords = sessionRecords();
		expect(endedRecords.filter(([, , content]) => content === "HELD question.")).toHaveLength(1);
		const requeued = getDbAccessor().withWriteTx((db) =>
			requeueDeadJobsInTx(
				db,
				{ principal: { kind: "local" } as const, reason: "test", actor: "operator", actorType: "operator" },
				{ tables: ["capture"], ids: [held] },
			),
		);
		expect(requeued).toMatchObject({ capturesAffected: 1 });
		for (let run = 0; run < 4; run++) await runTranscriptCaptureOnce(getDbAccessor(), dir);
		expect(liveJob(held)).toBeNull();
		expect(storedTranscript("ended-held")).toEqual(endedStore);
		expect(storedTranscript("ended-held")?.content.match(/HELD question\./g)).toHaveLength(1);
		expect(sessionRecords()).toEqual(endedRecords);
	}, 30_000);

	it("a quarantined prompt requeued after its session ended fills its gap in place", async () => {
		expect(await prompt("ended-gap", "Opening question.")).toBeTruthy();
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		const held = await prompt("ended-gap", "HELD question.");
		if (!held) throw new Error("Prompt evidence was not admitted");
		for (let crash = 0; crash < 2; crash++) {
			getDbAccessor().withWriteTx((db) => {
				db.prepare(
					"UPDATE transcript_capture_jobs SET status = 'processing', attempts = attempts + 1 WHERE id = ?",
				).run(held);
			});
			await recoverTranscriptCaptureJobs(getDbAccessor());
		}
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			await reply("ended-gap");
			expect(await prompt("ended-gap", "Later question.")).toBeTruthy();
			await waitForPendingPromptCaptures(getDbAccessor(), "agent-a", "ended-gap");
		} finally {
			await worker.stop();
		}
		const completedAt = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => markSessionTranscriptCompletedInTx(db, "ended-gap", "agent-a", completedAt));
		const requeued = getDbAccessor().withWriteTx((db) =>
			requeueDeadJobsInTx(
				db,
				{ principal: { kind: "local" } as const, reason: "test", actor: "operator", actorType: "operator" },
				{ tables: ["capture"], ids: [held] },
			),
		);
		expect(requeued).toMatchObject({ capturesAffected: 1 });
		for (let run = 0; run < 4; run++) await runTranscriptCaptureOnce(getDbAccessor(), dir);
		expect(liveJob(held)).toBeNull();
		expect(storedTranscript("ended-gap")).toEqual({
			content: "User: Opening question.\nUser: HELD question.\nAssistant: Reply in ended-gap.\nUser: Later question.",
		});
		const completed = getDbAccessor().withReadDb((db) =>
			db
				.prepare("SELECT completed_at FROM session_transcripts WHERE agent_id = ? AND session_key = ?")
				.get("agent-a", "ended-gap"),
		);
		expect(completed).toEqual({ completed_at: completedAt });
		const records = readFileSync(join(dir, "memory/codex/transcripts/transcript.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((record) => record.session_key === "ended-gap")
			.map((record) => [record.seq, record.role, record.content]);
		expect(records).toEqual([
			[1, "user", "Opening question."],
			[2, "user", "HELD question."],
			[3, "assistant", "Reply in ended-gap."],
			[4, "user", "Later question."],
		]);
	}, 30_000);

	it("stuck live turns do not consume the live-turn caps and surface as a stuck session", async () => {
		for (let turn = 0; turn < 32; turn++) expect(await prompt("stuck-cap", `Stuck question ${turn}.`)).toBeTruthy();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				"UPDATE transcript_capture_jobs SET status = 'quarantined', attempts = 2 WHERE session_key = 'stuck-cap' AND source_identity LIKE 'live-turns:%'",
			).run();
		});
		const later = await prompt("stuck-cap", "Question after the stuck turns.");
		expect(later).toBeTruthy();
		expect(await countStuckLiveTurnSessions(getDbAccessor(), "agent-a")).toBe(1);
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			await waitForPendingPromptCaptures(getDbAccessor(), "agent-a", "stuck-cap");
			expect(await reply("stuck-cap")).toBe(true);
		} finally {
			await worker.stop();
		}
		expect(storedTranscript("stuck-cap")).toEqual({
			content: "User: Question after the stuck turns.\nAssistant: Reply in stuck-cap.",
		});
		expect(await countStuckLiveTurnSessions(getDbAccessor(), "agent-a")).toBe(1);
	}, 30_000);

	it("a stop whose commit fails after its JSONL append stays pending and lands once, in order", async () => {
		expect(await prompt("stop-commit-fails", "Question before the failed commit.")).toBeTruthy();
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		const original = owner.submit.bind(owner);
		let failed = 0;
		const submit = spyOn(owner, "submit").mockImplementation(
			(request: Parameters<typeof original>[0], options: Parameters<typeof original>[1]) => {
				if (
					failed === 0 &&
					request.kind === "transcript_capture_transition" &&
					request.input.action === "commit-turn"
				) {
					failed++;
					throw new Error("owner deadline after the JSONL append");
				}
				return original(request, options);
			},
		);
		let result: Awaited<ReturnType<typeof reply>>;
		try {
			result = await reply("stop-commit-fails");
		} finally {
			submit.mockRestore();
		}
		expect(result).toBe("pending");
		const rows = getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					"SELECT status, attempts FROM transcript_capture_jobs WHERE session_key = ? AND source_identity LIKE 'live-turns:%'",
				)
				.all("stop-commit-fails"),
		);
		expect(rows).toEqual([{ status: "pending", attempts: 0 }]);
		expect(await prompt("stop-commit-fails", "Question after the failed commit.")).toBeTruthy();
		for (let run = 0; run < 4; run++) await runTranscriptCaptureOnce(getDbAccessor(), dir);
		expect(storedTranscript("stop-commit-fails")).toEqual({
			content:
				"User: Question before the failed commit.\nAssistant: Reply in stop-commit-fails.\nUser: Question after the failed commit.",
		});
		expect(promptThenReply("stop-commit-fails")).toEqual([
			["user", "Question before the failed commit."],
			["assistant", "Reply in stop-commit-fails."],
			["user", "Question after the failed commit."],
		]);
		const intents = getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					"SELECT COUNT(*) AS rows FROM transcript_capture_jobs WHERE session_key = ? AND source_identity LIKE 'live-turns:%'",
				)
				.get("stop-commit-fails"),
		);
		expect(intents).toEqual({ rows: 0 });
	});

	it("a stop that dies after its JSONL append is recovered into the session store exactly once", async () => {
		expect(await prompt("assistant-crash", "Question before the crash.")).toBeTruthy();
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		const original = owner.submit.bind(owner);
		let killed = false;
		const submit = spyOn(owner, "submit").mockImplementation(
			(request: Parameters<typeof original>[0], options: Parameters<typeof original>[1]) => {
				if (request.kind === "transcript_capture_transition" && request.input.action === "commit-turn") killed = true;
				if (killed) throw new Error("daemon killed after the JSONL append");
				return original(request, options);
			},
		);
		try {
			expect(await reply("assistant-crash")).toBe("pending");
		} finally {
			submit.mockRestore();
		}
		expect(promptThenReply("assistant-crash")).toEqual([
			["user", "Question before the crash."],
			["assistant", "Reply in assistant-crash."],
		]);
		await closeDbAccessor();
		await initTestDbAccessor(join(dir, "memory/memories.db"));
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			const expected = "User: Question before the crash.\nAssistant: Reply in assistant-crash.";
			expect(await waitFor(() => storedTranscript("assistant-crash")?.content === expected, 3_000)).toBe(true);
		} finally {
			await worker.stop();
		}
		expect(promptThenReply("assistant-crash")).toEqual([
			["user", "Question before the crash."],
			["assistant", "Reply in assistant-crash."],
		]);
		const intents = getDbAccessor().withReadDb((db) =>
			db
				.prepare("SELECT COUNT(*) AS rows FROM transcript_capture_jobs WHERE source_identity LIKE 'live-turns:%'")
				.get(),
		) as { rows: number } | null;
		expect(intents).toEqual({ rows: 0 });
	}, 20_000);

	it("a quarantined prompt leaves its gap when the session has moved to another project", async () => {
		const held = await prompt("moved-gap", "HELD question.");
		if (!held) throw new Error("Prompt evidence was not admitted");
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE transcript_capture_jobs SET status = 'quarantined' WHERE id = ?").run(held);
		});
		expect(await prompt("moved-gap", "Later question.", "/moved")).toBeTruthy();
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(promptThenReply("moved-gap")).toEqual([
			["user", `[signet: turn not captured (capture ${held})]`],
			["user", "Later question."],
		]);
	});

	it("a quarantined prompt releases its session barrier and keeps its place for an operator retry", async () => {
		expect(await prompt("held-turn", "Opening question.")).toBeTruthy();
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		const held = await prompt("held-turn", "HELD question.");
		if (!held) throw new Error("Prompt evidence was not admitted");
		for (let crash = 0; crash < 2; crash++) {
			getDbAccessor().withWriteTx((db) => {
				db.prepare(
					"UPDATE transcript_capture_jobs SET status = 'processing', attempts = attempts + 1 WHERE id = ?",
				).run(held);
			});
			await recoverTranscriptCaptureJobs(getDbAccessor());
		}
		expect(liveJob(held)?.status).toBe("quarantined");
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			const started = performance.now();
			await waitForPendingPromptCaptures(getDbAccessor(), "agent-a", "held-turn");
			expect(performance.now() - started).toBeLessThan(1_000);
			await reply("held-turn");
			expect(await prompt("held-turn", "Later question.")).toBeTruthy();
			await waitForPendingPromptCaptures(getDbAccessor(), "agent-a", "held-turn");
			const gap = `[signet: turn not captured (capture ${held})]`;
			expect(storedTranscript("held-turn")).toEqual({
				content: "User: Opening question.\nAssistant: Reply in held-turn.\nUser: Later question.",
			});
			expect(promptThenReply("held-turn")).toEqual([
				["user", "Opening question."],
				["user", gap],
				["assistant", "Reply in held-turn."],
				["user", "Later question."],
			]);
			const gapRecords = readFileSync(join(dir, "memory/codex/transcripts/transcript.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
				.filter((record) => record.session_key === "held-turn" && record.content === gap);
			expect(gapRecords).toMatchObject([{ seq: 2, role: "user", synthetic: "capture_gap", capture_id: held }]);
			getDbAccessor().withReadDb((db) => {
				expect(transcriptPlaces(db, "Later question")).not.toEqual([]);
				expect(transcriptPlaces(db, "turn not captured")).toEqual([]);
			});
			const dreamingInput = getDbAccessor().withReadDb((db) => readEpisodicTranscript(db, "agent-a", "held-turn"));
			expect(dreamingInput?.content).toBe(
				"User: Opening question.\nAssistant: Reply in held-turn.\nUser: Later question.",
			);
			const requeued = getDbAccessor().withWriteTx((db) =>
				requeueDeadJobsInTx(
					db,
					{ principal: { kind: "local" } as const, reason: "test", actor: "operator", actorType: "operator" },
					{ tables: ["capture"], ids: [held] },
				),
			);
			expect(requeued).toMatchObject({ capturesAffected: 1 });
			await waitForPendingPromptCaptures(getDbAccessor(), "agent-a", "held-turn");
			expect(await waitFor(() => liveJob(held) === null, 5_000)).toBe(true);
			expect(storedTranscript("held-turn")).toEqual({
				content: "User: Opening question.\nUser: HELD question.\nAssistant: Reply in held-turn.\nUser: Later question.",
			});
			expect(promptThenReply("held-turn")).toEqual([
				["user", "Opening question."],
				["user", "HELD question."],
				["assistant", "Reply in held-turn."],
				["user", "Later question."],
			]);
			const seqs = readFileSync(join(dir, "memory/codex/transcripts/transcript.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
				.filter((record) => record.session_key === "held-turn")
				.map((record) => record.seq);
			expect(seqs).toEqual([1, 2, 3, 4]);
		} finally {
			await worker.stop();
		}
	}, 20_000);

	it("completes a pending job inserted with an empty lifecycle token", async () => {
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				`INSERT INTO transcript_capture_jobs (id, agent_id, harness, session_key, session_id, transcript, source_identity, source_sha256, captured_at, summary_status, status, attempts, max_attempts, created_at, updated_at, lifecycle_token)
				 VALUES ('legacy-job', 'agent-a', 'pi', 'legacy-session', 'legacy-session', 'User: hello', 'session:legacy-session', 'sha', '2026-06-20T10:00:00.000Z', 'not_requested', 'pending', 0, 5, '2026-06-20T10:00:00.000Z', '2026-06-20T10:00:00.000Z', '')`,
			).run();
		});
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		const row = await getDbAccessor().withReadDbAsync((db) =>
			db.prepare("SELECT status, lifecycle_token FROM transcript_capture_jobs WHERE id = ?").get("legacy-job"),
		);
		expect(row?.status).toBe("completed");
		expect(row?.lifecycle_token).toMatch(/^[0-9a-f]{32}$/);
	});

	it("writes canonical JSONL and indexed database evidence without normal Markdown copies", async () => {
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "session-1",
			sessionId: "snapshot-1",
			project: "/repo",
			transcript: "User: hello\nAssistant: hi",
			rawTranscript: '{"role":"user","content":"hello"}\n',

			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		});
		expect(id).toBeTruthy();
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);

		const status = await getTranscriptCaptureStatus(getDbAccessor(), "agent-a");
		expect(status.completed).toBe(1);
		expect(status.pending).toBe(0);

		const canonical = join(dir, "memory", "pi", "transcripts", "transcript.jsonl");
		expect(existsSync(canonical)).toBe(true);
		const transcriptRows = getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					"SELECT source_path, manifest_path FROM memory_artifacts WHERE agent_id = ? AND source_kind = 'transcript'",
				)
				.all("agent-a"),
		) as Array<{ source_path: string; manifest_path: string | null }>;
		expect(transcriptRows).toHaveLength(1);
		expect(transcriptRows[0].source_path).toStartWith("memory/pi/transcripts/transcript.jsonl#");
		expect(transcriptRows[0].manifest_path).toBeNull();
		expect(readdirSync(join(dir, "memory", "pi", "transcripts"))).toEqual(["transcript.jsonl"]);
	});

	it("keeps a bounded audit reference when normalized transcript has no conversation turns", async () => {
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "session-raw",
			sessionId: "snapshot-raw",
			project: "/repo",
			transcript: "",
			rawTranscript: '{"type":"tool_call","payload":"kept for audit"}\n',
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		});

		expect(id).toBeTruthy();
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect((await getTranscriptCaptureStatus(getDbAccessor(), "agent-a")).completed).toBe(1);
		const auditFiles = readdirSync(join(dir, ".daemon", "logs", "transcripts"));
		expect(auditFiles).toHaveLength(1);
		expect(auditFiles[0]).toEndWith(".json");
		const audit = JSON.parse(
			readFileSync(join(dir, ".daemon", "logs", "transcripts", auditFiles[0]), "utf8"),
		) as Record<string, unknown>;
		expect(audit.schema).toBe("signet.transcript-audit.v2");
		expect(String(audit.preview)).toContain("tool_call");
		expect(existsSync(join(dir, "memory", "pi", "transcripts", "transcript.jsonl"))).toBe(false);
	});

	it("retries a blocked source-lock path without spending extraction attempts", async () => {
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "session-lock",
			sessionId: "snapshot-lock",
			project: "/repo",
			transcript: "User: hello\nAssistant: hi",
			rawTranscript: '{"role":"user","content":"hello"}\n',
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		});
		if (!id) throw new Error("capture job was not enqueued");
		const locks = join(resolveWorkspaceLayout(dir).runtime, "locks");
		rmSync(locks, { recursive: true, force: true });
		mkdirSync(dirname(locks), { recursive: true });
		writeFileSync(locks, "not a directory");

		const makeEligible = () =>
			getSyncDbAccessor().withWriteTx((db) =>
				db
					.prepare("UPDATE transcript_capture_jobs SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
					.run(id),
			);
		for (let attempt = 0; attempt < 5; attempt++) {
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
			expect(capturedJob(id)).toMatchObject({ status: "pending", attempts: 0 });
			const row = getSyncDbAccessor().withReadDb((db) =>
				db.prepare("SELECT next_attempt_at FROM transcript_capture_jobs WHERE id = ?").get(id),
			);
			const next = typeof row === "object" && row !== null ? Reflect.get(row, "next_attempt_at") : null;
			expect(typeof next === "string" ? Date.parse(next) : 0).toBeGreaterThan(Date.now());
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(false);
			if (attempt < 4) makeEligible();
		}
		await closeDbAccessor();
		await initTestDbAccessor(join(dir, "memory/memories.db"));
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(false);
		rmSync(locks, { force: true });
		makeEligible();
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect((await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id))?.status).toBe("completed");
	});

	it("keeps a dead capture with an ambiguous failure dead on repeated admission", async () => {
		const input = {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "session-retry",
			sessionId: "snapshot-retry",
			project: "/repo",
			transcript: "User: retry",
			rawTranscript: "User: retry",
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		} as const;
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), input);
		expect(id).toBeTruthy();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				"UPDATE transcript_capture_jobs SET status = 'dead', attempts = 3, max_attempts = 3, error = 'boom' WHERE id = ?",
			).run(id);
		});

		expect(await enqueueTranscriptCaptureJob(getDbAccessor(), input)).toBe(id);
		const row = getDbAccessor().withReadDb((db) =>
			db.prepare("SELECT status, attempts, error FROM transcript_capture_jobs WHERE id = ?").get(id),
		) as { status: string; attempts: number; error: string | null } | undefined;
		expect(row).toEqual({ status: "dead", attempts: 3, error: "boom" });
	});

	it("keeps terminal captures dead at startup", async () => {
		const at = new Date().toISOString();
		getSyncDbAccessor().withWriteTx((db) => {
			const insert = db.prepare(`INSERT INTO transcript_capture_jobs (
				id, agent_id, harness, session_id, session_key, transcript, source_identity, status,
				attempts, max_attempts, error, failure_phase, captured_at, created_at, updated_at
			) VALUES (?, 'agent-a', 'codex', ?, ?, 'evidence', ?, 'dead', 3, 3, 'lock error', ?, ?, ?, ?)`);
			for (const [id, phase] of [
				["ambiguous", null],
				["started", "processing"],
			]) {
				insert.run(id, id, id, id, phase, at, at, at);
			}
		});
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			expect(capturedJob("ambiguous")).toEqual({ status: "dead", attempts: 3, error: "lock error" });
			expect(capturedJob("started")).toEqual({ status: "dead", attempts: 3, error: "lock error" });
		} finally {
			await worker.stop();
		}
	});

	it("returns only the requesting agent's capture receipt", async () => {
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "session-receipt",
			sessionId: "snapshot-receipt",
			project: "/repo",
			transcript: "User: receipt",
			rawTranscript: "User: receipt",
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		});

		if (!id) throw new Error("expected capture receipt");
		expect(await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id)).toEqual({
			id,
			status: "pending",
			error: null,
		});
		expect(await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-b", id ?? "")).toBeNull();
	});

	it("preserves capture lifecycle on updates and renews it on same-time recreation", async () => {
		const base = {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "claude-code",
			sessionKey: "session-stable",
			sessionId: "snapshot-stable",
			project: "/repo",
			transcript: "User: stable\nAssistant: snapshot",
			rawTranscript: '{"sessionId":"session-stable"}',

			endedAt: "2026-06-20T10:00:00.000Z",
		} as const;
		const first = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			...base,
			capturedAt: "2026-06-20T10:00:00.000Z",
		});
		const token = (): Promise<unknown> =>
			getDbAccessor().withReadDbAsync(
				(db) =>
					db.prepare("SELECT lifecycle_token FROM transcript_capture_jobs WHERE id = ?").get(first)?.lifecycle_token,
			);
		const original = await token();
		expect(original).toMatch(/^[a-f0-9-]{36}$/);
		const second = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			...base,
			capturedAt: "2026-06-20T10:05:00.000Z",
		});

		expect(second).toBe(first);
		expect(await token()).toEqual(original);
		expect(
			await enqueueTranscriptCaptureJob(getDbAccessor(), {
				...base,
				transcript: "User: updated content",
				rawTranscript: "User: updated content",
				capturedAt: "2026-06-20T10:05:00.000Z",
			}),
		).toBe(first);
		expect(await token()).toEqual(original);
		await getDbAccessor().withWriteTxAsync((db) =>
			db.prepare("DELETE FROM transcript_capture_jobs WHERE id = ?").run(first),
		);
		expect(
			await enqueueTranscriptCaptureJob(getDbAccessor(), { ...base, capturedAt: "2026-06-20T10:00:00.000Z" }),
		).toBe(first);
		expect(await token()).not.toEqual(original);
		expect(
			getDbAccessor().withReadDb((db) => db.prepare("SELECT COUNT(*) AS count FROM transcript_capture_jobs").get()),
		).toEqual({ count: 1 });
	});

	it("replaces a changed generation instead of appending a second session row", async () => {
		const base = {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "claude-code",
			sessionKey: "session-ordered",
			sessionId: "snapshot-ordered",
			project: "/repo",
			rawTranscript: null,
			endedAt: "2026-06-20T10:00:00.000Z",
		} as const;
		const first = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			...base,
			transcript: "User: first generation",
			capturedAt: "2026-06-20T10:00:00.000Z",
		});
		const second = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			...base,
			transcript: "User: second generation",
			capturedAt: "2026-06-20T10:01:00.000Z",
		});
		if (!first || !second) throw new Error("expected source generation jobs");
		expect(second).toBe(first);
		expect(
			getDbAccessor().withReadDb((db) =>
				db.prepare("SELECT id, status, transcript FROM transcript_capture_jobs").all(),
			),
		).toEqual([{ id: first, status: "pending", transcript: "User: second generation" }]);
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(await getTranscriptCaptureStatus(getDbAccessor(), "agent-a")).toMatchObject({ completed: 1, pending: 0 });
	});

	it("coalesces concurrent admissions through the database transaction", async () => {
		const sourcePath = join(sources, "concurrent-admission.jsonl");
		writeFileSync(sourcePath, `${jsonlTranscript([["user", "one source"]])}\n`, "utf8");
		const input = {
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "concurrent-admission",
			sessionId: "concurrent-admission",
			project: "/repo",
			transcript: "",
			rawTranscript: "",
			transcriptPath: sourcePath,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		} as const;

		const ids = await Promise.all(Array.from({ length: 4 }, () => enqueueTranscriptCaptureJob(getDbAccessor(), input)));
		expect(ids.every((id) => id === ids[0] && id !== null)).toBe(true);
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT COUNT(*) AS count FROM transcript_capture_jobs").get(),
			),
		).toEqual({ count: 1 });
	});

	it("concurrent workers claim one snapshot once", async () => {
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "session-concurrent",
			sessionId: "snapshot-concurrent",
			project: "/repo",
			transcript: "User: one durable turn",
			rawTranscript: "one durable turn",
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		});
		if (!id) throw new Error("expected concurrent capture job");

		const results = await Promise.all([
			runTranscriptCaptureOnce(getDbAccessor(), dir),
			runTranscriptCaptureOnce(getDbAccessor(), dir),
		]);
		expect(results.sort()).toEqual([false, true]);
		expect(await getTranscriptCaptureStatus(getDbAccessor(), "agent-a")).toMatchObject({ completed: 1, pending: 0 });
		expect(
			getDbAccessor().withReadDb((db) =>
				db.prepare("SELECT attempts FROM transcript_capture_jobs WHERE id = ?").get(id),
			),
		).toEqual({ attempts: 1 });
	});

	it.each(["first line", "line", "conversation"])(
		"refuses an oversized %s once and reports it in capture status",
		async (kind) => {
			const path = join(sources, `${kind}-limit.jsonl`);
			const half = "x".repeat(32 * 1024 * 1024);
			writeFileSync(path, kind === "first line" ? "" : SESSION_META_LINE);
			if (kind !== "conversation") {
				appendFileSync(path, '{"padding":"');
				appendFileSync(path, half);
				appendFileSync(path, half);
				appendFileSync(path, '"}\n');
			} else {
				const line = `${jsonlTranscript([["user", half]])}\n`;
				for (let written = 0; written < CLIENT_TRANSCRIPT_MAX_CONVERSATION_BYTES; written += half.length)
					appendFileSync(path, line);
			}
			const at = "2026-06-20T10:00:00.000Z";
			const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
				agentId: "agent-a",
				harness: "claude-code",
				sessionKey: kind,
				sessionId: kind,
				project: null,
				transcript: "",
				transcriptPath: path,
				basePath: dir,
				workspaceRoots: [dir],
				capturedAt: at,
				endedAt: at,
			});
			if (!id) throw new Error("expected a capture job");
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
			expect(capturedJob(id)).toEqual({ status: "dead", attempts: 1, error: expect.stringContaining("too_large") });
			expect(await getTranscriptCaptureStatus(getDbAccessor(), "agent-a")).toMatchObject({
				dead: 1,
				pending: 0,
				lastError: expect.stringContaining("too_large"),
			});
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(false);
		},
		60_000,
	);

	it("captures a large short-line source without blocking the event loop", async () => {
		const sourcePath = join(sources, "short-lines.jsonl");
		const raw = `${SESSION_META_LINE}${"<p>hello world</p>\n".repeat(Math.floor((8 * 1024 * 1024) / 19))}User: tail\n`;
		writeFileSync(sourcePath, raw);
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "agent-a",
			harness: "codex",
			sessionKey: "short-lines",
			sessionId: "short-lines",
			project: null,
			transcript: "",
			transcriptPath: sourcePath,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		});
		if (!id) throw new Error("expected short-line capture job");
		const blocks: number[] = [];
		let last = performance.now();
		const timer = setInterval(() => {
			const now = performance.now();
			blocks.push(now - last);
			last = now;
		}, 5);
		try {
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 20));
		} finally {
			clearInterval(timer);
		}
		expect(await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id)).toEqual({
			id,
			status: "completed",
			error: null,
		});
		expect(Math.max(...blocks)).toBeLessThan(200);
		const stored = getDbAccessor().withReadDb((db) =>
			db
				.prepare(`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE session_key = ?`)
				.get("short-lines"),
		) as { content: string };
		expect(stored.content).toBe(raw.slice(0, -1));
	}, 60_000);

	it("stops promptly during a large source capture and returns the attempt to pending unconsumed", async () => {
		const sourcePath = join(sources, "large-source.jsonl");
		writeFileSync(sourcePath, `${SESSION_META_LINE}${"{x}\n".repeat(16 * 1024 * 1024)}User: tail\n`);
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "agent-a",
			harness: "codex",
			sessionKey: "large-stop",
			sessionId: "large-stop",
			project: null,
			transcript: "",
			transcriptPath: sourcePath,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		});
		if (!id) throw new Error("expected large source capture job");
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		let stopped = false;
		try {
			const deadline = Date.now() + 10_000;
			while ((await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id))?.status !== "processing") {
				if (Date.now() > deadline) throw new Error("large capture never started");
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			await new Promise((resolve) => setTimeout(resolve, 200));
			const stopping = performance.now();
			await worker.stop();
			stopped = true;
			expect(performance.now() - stopping).toBeLessThan(2_000);
		} finally {
			if (!stopped) await worker.stop();
		}
		expect(await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id)).toEqual({
			id,
			status: "pending",
			error: null,
		});
		expect(
			getDbAccessor().withReadDb((db) =>
				db.prepare("SELECT attempts FROM transcript_capture_jobs WHERE id = ?").get(id),
			),
		).toEqual({ attempts: 0 });
	}, 60_000);

	it("captures a job queued while the worker is finishing its last empty check", async () => {
		const base = getDbAccessor();
		let hold = false;
		let reach = (): void => undefined;
		let release = (): void => undefined;
		const reached = new Promise<void>((resolve) => {
			reach = resolve;
		});
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		const owner = await getDbOwnerForAccessor(base);
		const original = owner.submit.bind(owner);
		const submit = spyOn(owner, "submit").mockImplementation(
			<Result>(request: Parameters<typeof original>[0], options: Parameters<typeof original>[1]) => {
				const handle = original<Result>(request, options);
				if (!hold || request.kind !== "domain" || request.command.op !== "capture.lease") return handle;
				hold = false;
				return {
					...handle,
					result: handle.result.then(async (result) => {
						expect(result).toBeNull();
						reach();
						await released;
						return result;
					}),
				};
			},
		);
		const worker = await startTranscriptCaptureWorker(base, dir, () => [dir]);
		try {
			while (worker.running) await new Promise((resolve) => setTimeout(resolve, 10));
			hold = true;
			worker.nudge();
			await reached;
			const id = await enqueueTranscriptCaptureJob(base, {
				agentId: "agent-a",
				harness: "codex",
				sessionKey: "late-nudge",
				sessionId: "late-nudge",
				project: null,
				transcript: "User: late question\nAssistant: late answer",
				transcriptPath: null,
				basePath: dir,
				workspaceRoots: [dir],
				capturedAt: "2026-06-20T10:00:00.000Z",
				endedAt: "2026-06-20T10:00:00.000Z",
			});
			if (!id) throw new Error("expected late capture job");
			worker.nudge();
			release();
			const deadline = Date.now() + 5_000;
			while (capturedJob(id).status !== "completed" && Date.now() < deadline)
				await new Promise((resolve) => setTimeout(resolve, 20));
			expect(capturedJob(id)).toEqual({ status: "completed", attempts: 1, error: null });
		} finally {
			release();
			await worker.stop();
			submit.mockRestore();
		}
	}, 30_000);

	it.each([
		{ name: "a memory block", text: "line\n<signet-memory>recalled</signet-memory>\nend" },
		{ name: "Windows line breaks", text: "line\r\n\r\nend" },
		{ name: "bare carriage returns", text: "line\rend" },
		{ name: "a quoted role label", text: "line\nHuman: quoted\nend" },
		{ name: "trailing spaces", text: "line  \n  end  " },
	])("ending a session without a transcript file never changes a stored reply with $name", async ({ text }) => {
		let stored = `User: question\nAssistant: ${text}\nUser: thanks\nAssistant: welcome`;
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				"INSERT INTO session_transcripts (session_key, content, harness, project, agent_id, created_at, updated_at) VALUES ('ended', ?, 'hermes-agent', NULL, 'agent-a', '2026-06-20T09:00:00.000Z', '2026-06-20T09:00:00.000Z')",
			).run(stored);
		});
		for (let end = 0; end < 4; end++) {
			const at = `2026-06-20T1${end}:00:00.000Z`;
			stored += `\nUser: more ${end}`;
			getDbAccessor().withWriteTx((db) => {
				db.prepare(
					"UPDATE session_transcripts SET content = content || ?, completed_at = NULL WHERE session_key = 'ended'",
				).run(`\nUser: more ${end}`);
			});
			const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
				agentId: "agent-a",
				harness: "hermes-agent",
				sessionKey: "ended",
				sessionId: "ended",
				project: null,
				transcript: "",
				transcriptPath: null,
				basePath: dir,
				workspaceRoots: [dir],
				capturedAt: at,
				endedAt: at,
			});
			if (!id) throw new Error("expected a capture job");
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
			expect(capturedJob(id)).toMatchObject({ status: "completed" });
		}
		const row = getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					`SELECT ${transcriptTextSql("t")} AS content, completed_at FROM session_transcripts t WHERE session_key = 'ended'`,
				)
				.get(),
		);
		expect(row).toEqual({ content: stored, completed_at: "2026-06-20T13:00:00.000Z" });
	});

	const toolSession = async (session: string) => {
		const source = join(sources, `${session}.jsonl`);
		const capture = async (lines: readonly string[], at: string): Promise<unknown> => {
			writeFileSync(source, lines.map((line) => `${line}\n`).join(""));
			const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
				agentId: "agent-a",
				harness: "claude-code",
				sessionKey: session,
				sessionId: session,
				project: null,
				transcript: "",
				transcriptPath: source,
				basePath: dir,
				workspaceRoots: [dir],
				capturedAt: at,
				endedAt: at,
			});
			if (!id) throw new Error("expected a capture job");
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
			expect(capturedJob(id)).toMatchObject({ status: "completed" });
			return getDbAccessor().withReadDb((db) =>
				db
					.prepare(`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE session_key = ?`)
					.get(session),
			);
		};
		const line = (role: string, content: unknown): string =>
			JSON.stringify({ type: role, sessionId: session, message: { role, content } });
		const output = (content: unknown) => ({ type: "tool_result", tool_use_id: "toolu_1", content });
		return { capture, line, output };
	};

	it("does not store tool output as something the user said", async () => {
		const { capture, line, output } = await toolSession("tool-output");
		const lines = [
			line("user", "List the files."),
			line("assistant", [
				{ type: "text", text: "Looking." },
				{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } },
			]),
			line("user", [output("plain output")]),
			line("user", [output([{ type: "text", text: "listed output" }])]),
			line("user", [output("output before a prompt"), { type: "text", text: "Now stop." }]),
		];
		const stored = "User: List the files.\nAssistant: Looking.\nUser: Now stop.";
		expect(await capture(lines, "2026-06-20T10:00:00.000Z")).toEqual({ content: stored });
		expect(await capture([...lines, line("assistant", "Stopped.")], "2026-06-20T11:00:00.000Z")).toEqual({
			content: `${stored}\nAssistant: Stopped.`,
		});
	});

	it("continues a session whose last stored message is followed by a system message", async () => {
		const { capture, line } = await toolSession("system-after-end");
		const first = [line("user", "question"), line("assistant", "answer")];
		const system = [line("system", "hook output")];
		expect(await capture(first, "2026-06-20T10:00:00.000Z")).toEqual({ content: "User: question\nAssistant: answer" });
		expect(await capture([...first, ...system], "2026-06-20T11:00:00.000Z")).toEqual({
			content: "User: question\nAssistant: answer\nSystem: hook output",
		});
		expect(await capture([...first, ...system, line("user", "next")], "2026-06-20T12:00:00.000Z")).toEqual({
			content: "User: question\nAssistant: answer\nSystem: hook output\nUser: next",
		});
		const canonical = readFileSync(canonicalTranscriptPath(dir, "claude-code"), "utf8")
			.split("\n")
			.filter((record) => record.includes("system-after-end"))
			.map((record): unknown => JSON.parse(record).content);
		expect(canonical).toEqual(["question", "answer\nSystem: hook output", "next"]);
	});

	it("continues a session that was stored with its tool output", async () => {
		const { capture, line, output } = await toolSession("older-tool-output");
		const stored = [
			"User: List the files.",
			"Assistant: Looking.",
			"User: plain output",
			"User: output before a prompt Now stop.",
		];
		const older = [
			line("user", "List the files."),
			line("assistant", "Looking."),
			line("user", "plain output"),
			line("user", "output before a prompt Now stop."),
		];
		expect(await capture(older, "2026-06-20T10:00:00.000Z")).toEqual({ content: stored.join("\n") });
		const lines = [
			line("user", "List the files."),
			line("assistant", "Looking."),
			line("user", [output("plain output")]),
			line("user", [output("output before a prompt"), { type: "text", text: "Now stop." }]),
			line("assistant", "Stopped."),
		];
		expect(await capture(lines, "2026-06-20T11:00:00.000Z")).toEqual({
			content: [...stored, "Assistant: Stopped."].join("\n"),
		});
		expect(await capture([...lines, line("user", "Thanks.")], "2026-06-20T12:00:00.000Z")).toEqual({
			content: [...stored, "Assistant: Stopped.", "User: Thanks."].join("\n"),
		});
		const canonical = readFileSync(canonicalTranscriptPath(dir, "claude-code"), "utf8")
			.split("\n")
			.filter((record) => record.includes("older-tool-output"));
		expect(canonical).toHaveLength(6);
	});

	it("ten shutdowns mid-capture consume no attempt and a clean run stores the transcript once", async () => {
		const sourcePath = join(sources, "restarted-source.jsonl");
		const turns = Array.from(
			{ length: 4 },
			(_, index) => `User: restart question ${index}\nAssistant: answer ${index}`,
		);
		const raw = `${SESSION_META_LINE}${"{x}\n".repeat(2 * 1024 * 1024)}${turns.join("\n")}\n`;
		writeFileSync(sourcePath, raw);
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "agent-a",
			harness: "codex",
			sessionKey: "restarted",
			sessionId: "restarted",
			project: null,
			transcript: "",
			transcriptPath: sourcePath,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		});
		if (!id) throw new Error("expected restarted capture job");
		const row = () =>
			getDbAccessor().withReadDb((db) =>
				db.prepare("SELECT status, attempts, error FROM transcript_capture_jobs WHERE id = ?").get(id),
			) as { status: string; attempts: number; error: string | null };
		const waitFor = async (status: string) => {
			const deadline = Date.now() + 60_000;
			while (row().status !== status) {
				if (Date.now() > deadline) throw new Error(`capture never reached ${status}: ${JSON.stringify(row())}`);
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
		};
		for (let cycle = 0; cycle < 10; cycle++) {
			const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
			try {
				await waitFor("processing");
				await new Promise((resolve) => setTimeout(resolve, 50));
			} finally {
				await worker.stop();
			}
			expect(row()).toEqual({ status: "pending", attempts: 0, error: null });
		}
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			await waitFor("completed");
		} finally {
			await worker.stop();
		}
		expect(row()).toEqual({ status: "completed", attempts: 1, error: null });
		const stored = getDbAccessor().withReadDb((db) =>
			db
				.prepare(`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE session_key = ?`)
				.all("restarted"),
		) as Array<{ content: string }>;
		expect(stored).toHaveLength(1);
		expect(stored[0]?.content).toBe(raw.slice(0, -1));
		const records = readFileSync(join(dir, "memory", "codex", "transcripts", "transcript.jsonl"), "utf8")
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as { session_key?: string; seq?: number; content?: string });
		const session = records.filter((record) => record.session_key === "restarted");
		expect(session.map((record) => record.seq)).toEqual(session.map((_, index) => index + 1));
		for (let index = 0; index < turns.length; index++) {
			expect(session.filter((record) => record.content?.includes(`restart question ${index}`))).toHaveLength(1);
			expect(session.filter((record) => record.content === `answer ${index}`)).toHaveLength(1);
		}
	}, 180_000);

	it("quarantines a capture after consecutive daemon crashes until an operator retries it", async () => {
		const sourcePath = join(sources, "poison-source.jsonl");
		writeFileSync(
			sourcePath,
			`${jsonlTranscript([
				["user", "poison question"],
				["assistant", "poison answer"],
			])}\n`,
		);
		const input = {
			agentId: "agent-a",
			harness: "codex",
			sessionKey: "poison",
			sessionId: "poison",
			project: "/repo",
			transcript: "",
			transcriptPath: sourcePath,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		} as const;
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), input);
		if (!id) throw new Error("expected poison capture job");
		const row = () =>
			getDbAccessor().withReadDb((db) =>
				db.prepare("SELECT status, attempts, error FROM transcript_capture_jobs WHERE id = ?").get(id),
			) as { status: string; attempts: number; error: string | null };
		const crash = () =>
			getDbAccessor().withWriteTx((db) => {
				db.prepare(
					"UPDATE transcript_capture_jobs SET status = 'processing', attempts = attempts + 1 WHERE id = ?",
				).run(id);
			});
		const boot = () => recoverTranscriptCaptureJobs(getDbAccessor());

		crash();
		await boot();
		expect(row()).toMatchObject({ status: "failed", attempts: 1 });
		expect(row().error).toStartWith("crashed_daemon (1/2)");

		const stopping = new AbortController();
		stopping.abort();
		await runTranscriptCaptureOnce(getDbAccessor(), dir, stopping.signal);
		expect(row()).toMatchObject({ status: "pending", attempts: 1 });
		expect(row().error).toStartWith("crashed_daemon (1/2)");

		crash();
		await boot();
		expect(row()).toMatchObject({ status: "quarantined", attempts: 2 });
		expect(row().error).toStartWith("crashed_daemon (2/2)");
		expect(row().error).toContain("quarantined");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(false);
		const { countQuarantinedTranscriptCaptures } = await import("./worker");
		expect(await countQuarantinedTranscriptCaptures(getDbAccessor(), "agent-a")).toBe(1);
		expect(await countQuarantinedTranscriptCaptures(getDbAccessor(), "agent-b")).toBe(0);
		expect(await countQuarantinedTranscriptCaptures(getDbAccessor())).toBe(1);
		expect(await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id)).toMatchObject({
			status: "quarantined",
		});

		writeFileSync(
			sourcePath,
			`${jsonlTranscript([
				["user", "poison question"],
				["assistant", "poison answer"],
				["user", "later turn"],
			])}\n`,
		);
		expect(await enqueueTranscriptCaptureJob(getDbAccessor(), input)).toBe(id);
		expect(row()).toMatchObject({ status: "quarantined", attempts: 2 });
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(false);
		expect(existsSync(sourcePath)).toBe(true);

		const ctx = {
			principal: { kind: "local" } as const,
			reason: "test",
			actor: "operator",
			actorType: "operator" as const,
		};
		const foreign = getDbAccessor().withWriteTx((db) =>
			requeueDeadJobsInTx(db, ctx, {
				tables: ["capture"],
				readScope: captureReader("agent-b", "all", null),
			}),
		);
		expect(foreign).toMatchObject({ affected: 0, totalMatching: 0 });
		const preview = getDbAccessor().withWriteTx((db) =>
			requeueDeadJobsInTx(db, ctx, { tables: ["capture"], dryRun: true }),
		);
		expect(preview).toMatchObject({ affected: 0, preview: [id], totalMatching: 1 });
		expect(row().status).toBe("quarantined");
		const retried = getDbAccessor().withWriteTx((db) =>
			requeueDeadJobsInTx(db, ctx, {
				tables: ["capture"],
				readScope: captureReader("agent-a", "all", ["/repo"]),
			}),
		);
		expect(retried).toMatchObject({ affected: 1, capturesAffected: 1 });
		expect(row()).toEqual({ status: "pending", attempts: 0, error: null });
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(row()).toEqual({ status: "completed", attempts: 1, error: null });
		const stored = getDbAccessor().withReadDb((db) =>
			db
				.prepare(`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE session_key = ?`)
				.get("poison"),
		) as { content: string };
		expect(stored.content).toContain("later turn");
	});

	function captureReader(agentId: string, compartments: "all" | number[], projects: string[] | null) {
		return {
			reach: { kind: "own", agentId },
			projects,
			compartments,
			source: {
				reader: {
					principal: { kind: "local" },
					requestedReach: { kind: "own", agentId },
					projects,
					now: new Date().toISOString(),
					restrictions: compartments === "all" ? null : { compartments },
				},
			},
		} as const;
	}

	it("counts and requeues quarantined captures only in sessions the reader can see", async () => {
		const { countQuarantinedTranscriptCaptures } = await import("./worker");
		expect(await prompt("scoped-quarantine", "Stored opening turn.")).toBeTruthy();
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		const stored = await prompt("scoped-quarantine", "Quarantined in a stored session.");
		const fresh = await prompt("scoped-fresh", "Quarantined before any stored turn.");
		if (!stored || !fresh) throw new Error("Prompt evidence was not admitted");
		const label = getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE transcript_capture_jobs SET status = 'quarantined' WHERE id IN (?, ?)").run(stored, fresh);
			const created = db
				.prepare("INSERT INTO compartments(key, created_at) VALUES ('scoped-quarantine', '2026-01-01') RETURNING id")
				.get() as { id: number };
			db.prepare("UPDATE session_transcripts SET compartment_id = ? WHERE session_key = 'scoped-quarantine'").run(
				created.id,
			);
			return created.id;
		});
		const scope = (compartments: "all" | number[], projects: string[] | null) =>
			captureReader("agent-a", compartments, projects);
		const ctx = {
			principal: { kind: "local" } as const,
			reason: "test",
			actor: "operator",
			actorType: "operator" as const,
		};
		const visible = async (readScope: ReturnType<typeof scope>) => ({
			count: await countQuarantinedTranscriptCaptures(getDbAccessor(), "agent-a", readScope),
			preview: getDbAccessor().withWriteTx((db) =>
				requeueDeadJobsInTx(db, ctx, { tables: ["capture"], dryRun: true, readScope }),
			).totalMatching,
		});
		expect(await visible(scope("all", null))).toEqual({ count: 2, preview: 2 });
		expect(await visible(scope("all", ["/elsewhere"]))).toEqual({ count: 0, preview: 0 });
		expect(await visible(scope([label], null))).toEqual({ count: 1, preview: 1 });
		expect(await visible(scope([label + 1], null))).toEqual({ count: 0, preview: 0 });
		expect(
			await countQuarantinedTranscriptCaptures(getDbAccessor(), "agent-a", {
				reach: { kind: "own", agentId: "agent-b" },
				projects: null,
				compartments: "all",
			}),
		).toBe(0);
	});

	it("counts captures still waiting after two minutes only in sessions the reader can see", async () => {
		const { countWaitingTranscriptCaptures } = await import("./worker");
		expect(await prompt("waiting-stored", "Stored opening turn.")).toBeTruthy();
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		const stored = await prompt("waiting-stored", "Waiting in a stored session.");
		const fresh = await prompt("waiting-fresh", "Waiting before any stored turn.");
		const recent = await prompt("waiting-recent", "Admitted a moment ago.");
		if (!stored || !fresh || !recent) throw new Error("Prompt evidence was not admitted");
		const label = getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE transcript_capture_jobs SET created_at = '2026-01-01T00:00:00.000Z' WHERE id IN (?, ?)").run(
				stored,
				fresh,
			);
			const created = db
				.prepare("INSERT INTO compartments(key, created_at) VALUES ('waiting-stored', '2026-01-01') RETURNING id")
				.get() as { id: number };
			db.prepare("UPDATE session_transcripts SET compartment_id = ? WHERE session_key = 'waiting-stored'").run(
				created.id,
			);
			return created.id;
		});
		const scope = (compartments: "all" | number[], projects: string[] | null) =>
			captureReader("agent-a", compartments, projects);
		expect(await countWaitingTranscriptCaptures(getDbAccessor(), "agent-a")).toBe(2);
		expect(await countWaitingTranscriptCaptures(getDbAccessor(), "agent-a", scope("all", null))).toBe(2);
		expect(await countWaitingTranscriptCaptures(getDbAccessor(), "agent-a", scope("all", ["/elsewhere"]))).toBe(0);
		expect(await countWaitingTranscriptCaptures(getDbAccessor(), "agent-a", scope([label], null))).toBe(1);
		expect(await countWaitingTranscriptCaptures(getDbAccessor(), "agent-a", scope([label + 1], null))).toBe(0);
		expect(
			await countWaitingTranscriptCaptures(getDbAccessor(), "agent-a", {
				reach: { kind: "own", agentId: "agent-b" },
				projects: null,
				compartments: "all",
			}),
		).toBe(0);
	});

	it("counts a principal's own captures, including sessionless ones, without reading anyone else's", async () => {
		const worker = await import("./worker");
		const alice = { userId: "alice", uploadPrincipal: JSON.stringify(["user", "alice"]) };
		const bob = { userId: "bob", uploadPrincipal: JSON.stringify(["user", "bob"]) };
		const say = (author: string, agentId: string, sessionKey: string, userMessage: string) =>
			enqueueLivePromptCapture({
				author: { userId: author, credential: `session:${author}` },
				principal: {
					kind: "user",
					userId: author,
					credential: { kind: "session", id: author },
					role: "admin",
					permissions: ["admin", "remember"],
					compliance: false,
					sessionId: author,
					sourceKeyId: null,
					boundAgentId: null,
					allowedProjects: null,
				},
				basePath: dir,
				agentId,
				harness: "codex",
				sessionKey,
				project: "/repo",
				userMessage,
			}).then((recorded) => recorded?.id ?? "");
		const health = async (author: typeof alice, readScope?: Parameters<typeof worker.getTranscriptCaptureHealth>[2]) =>
			worker.getTranscriptCaptureHealth(getDbAccessor(), null, readScope, author);
		const age = (ids: string[], status?: string) =>
			getDbAccessor().withWriteTx((db) => {
				for (const id of ids)
					db.prepare(
						"UPDATE transcript_capture_jobs SET created_at = '2026-01-01T00:00:00.000Z', status = COALESCE(?, status) WHERE id = ?",
					).run(status ?? null, id);
			});
		getDbAccessor().withWriteTx((db) => {
			const now = new Date().toISOString();
			for (const user of ["alice", "bob"]) {
				db.prepare(
					"INSERT INTO users(id,username,display_name,role,compliance,status) VALUES(?,?,?,'admin',0,'active')",
				).run(user, user, user);
				db.prepare(
					"INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES(?,?,'browser',?,'2099-01-01T00:00:00.000Z')",
				).run(user, user, user);
				db.prepare("INSERT INTO agents(id,name,created_at,updated_at,owner_user_id) VALUES(?,?,?,?,?)").run(
					`agent-${user}`,
					user,
					now,
					now,
					user,
				);
			}
			db.prepare("UPDATE organization SET claimed_at=?,organization_agent_id='agent-alice' WHERE id=1").run(now);
			db.prepare(
				"UPDATE agents SET kind=CASE WHEN id='agent-alice' THEN 'organization' ELSE 'personal' END WHERE id IN ('agent-alice','agent-bob')",
			).run();
		});
		const waiting = await say("alice", "agent-alice", "alice-live", "Alice waits.");
		const quarantined = await say("alice", "agent-alice", "alice-live", "Alice is held.");
		age([waiting]);
		age([quarantined], "quarantined");
		const sessionless = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-alice",
			harness: "codex",
			sessionKey: "alice-backlog",
			sessionId: "alice-backlog",
			project: "/repo",
			transcript: "User: imported before conversion",
			capturedAt: new Date().toISOString(),
			endedAt: null,
		});
		if (!sessionless) throw new Error("Sessionless capture was not admitted");
		age([sessionless]);
		const expected = { quarantined: 1, stuckSessions: 0, waiting: 2, dropped: 0 };
		expect(await health(alice)).toEqual(expected);
		expect(await health(bob)).toEqual({ quarantined: 0, stuckSessions: 0, waiting: 0, dropped: 0 });
		const hidden = [
			await say("bob", "agent-alice", "bob-hidden", "Bob waits in Alice's agent."),
			await say("bob", "agent-bob", "bob-own", "Bob waits in his agent."),
			await say("bob", "agent-bob", "bob-own", "Bob is held."),
		];
		age(hidden.slice(0, 2));
		age(hidden.slice(2), "quarantined");
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				"INSERT INTO transcript_capture_jobs (id, agent_id, harness, session_key, session_id, transcript, raw_transcript, source_identity, source_sha256, captured_at, summary_status, status, attempts, max_attempts, error, created_at, updated_at) VALUES ('tcj_bob_dropped', 'agent-bob', 'codex', 'bob-own', 'bob-own', '', ?, 'live-turns:bob-dropped', 'x', '2026-01-01T00:00:00.000Z', 'not_requested', 'dropped', 1, 5, 'backlog', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
			).run(
				JSON.stringify({
					schema: "signet.live-turns.v1",
					author: { userId: "bob", credential: "session:bob" },
					dropped: "backlog_full",
					turns: [{ role: "user", content: "" }],
				}),
			);
		});
		expect(await health(alice)).toEqual(expected);
		expect(await health(bob)).toEqual({ quarantined: 1, stuckSessions: 0, waiting: 2, dropped: 1 });
		const noSessions = {
			reach: { kind: "own", agentId: "agent-bob" },
			projects: ["/elsewhere"],
			compartments: "all",
		} as const;
		expect(await health(alice, noSessions)).toEqual(expected);
		expect(await worker.getTranscriptCaptureHealth(getDbAccessor(), "agent-alice", undefined, alice)).toEqual(expected);
		expect(await worker.getTranscriptCaptureHealth(getDbAccessor(), "agent-bob", undefined, alice)).toEqual({
			quarantined: 0,
			stuckSessions: 0,
			waiting: 0,
			dropped: 0,
		});
	});

	it("a clean completion resets the consecutive crash count", async () => {
		const input = {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "crash-reset",
			sessionId: "crash-reset",
			project: "/repo",
			transcript: "User: first generation",
			rawTranscript: "first generation",
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		} as const;
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), input);
		if (!id) throw new Error("expected crash reset job");
		const row = () =>
			getDbAccessor().withReadDb((db) =>
				db.prepare("SELECT status, attempts, error FROM transcript_capture_jobs WHERE id = ?").get(id),
			) as { status: string; attempts: number; error: string | null };
		const crashAndBoot = async () => {
			getDbAccessor().withWriteTx((db) => {
				db.prepare(
					"UPDATE transcript_capture_jobs SET status = 'processing', attempts = attempts + 1 WHERE id = ?",
				).run(id);
			});
			await recoverTranscriptCaptureJobs(getDbAccessor());
		};
		await crashAndBoot();
		expect(row().error).toStartWith("crashed_daemon (1/2)");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(row()).toEqual({ status: "completed", attempts: 2, error: null });
		expect(
			await enqueueTranscriptCaptureJob(getDbAccessor(), {
				...input,
				transcript: "User: second generation",
				rawTranscript: "second generation",
			}),
		).toBe(id);
		await crashAndBoot();
		expect(row()).toMatchObject({ status: "failed", attempts: 1 });
		expect(row().error).toStartWith("crashed_daemon (1/2)");
	});

	it("stops promptly while a capture waits for its source lock and consumes no attempt", async () => {
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "source-locked",
			sessionId: "source-locked",
			project: "/repo",
			transcript: "User: waits for the source lock",
			rawTranscript: "waits for the source lock",
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		});
		if (!id) throw new Error("expected source-locked capture job");
		const token = createHash("sha256").update("agent-a\0session:source-locked").digest("hex").slice(0, 32);
		const lock = join(resolveWorkspaceLayout(dir).runtime, "locks", `transcript-capture-${token}.lock`);
		mkdirSync(lock, { recursive: true });
		writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, token: "held-by-test" }));
		const row = () =>
			getDbAccessor().withReadDb((db) =>
				db.prepare("SELECT status, attempts, error FROM transcript_capture_jobs WHERE id = ?").get(id),
			) as { status: string; attempts: number; error: string | null };
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		let stopped = false;
		try {
			const deadline = Date.now() + 10_000;
			while (row().status !== "processing") {
				if (Date.now() > deadline) throw new Error(`capture never leased: ${JSON.stringify(row())}`);
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			await new Promise((resolve) => setTimeout(resolve, 300));
			const stopping = performance.now();
			await worker.stop();
			stopped = true;
			expect(performance.now() - stopping).toBeLessThan(2_000);
		} finally {
			if (!stopped) await worker.stop();
			rmSync(lock, { recursive: true, force: true });
		}
		expect(row()).toEqual({ status: "pending", attempts: 0, error: null });
	}, 60_000);

	it("records a real failure that coincides with shutdown instead of swallowing it", async () => {
		const id = "tcj_failure_during_shutdown";
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO transcript_capture_jobs (
					id, agent_id, harness, session_key, session_id, project, transcript, raw_transcript,
					transcript_path, source_identity, source_sha256, captured_at, summary_status, status, attempts,
					max_attempts, created_at, updated_at
				) VALUES (?, 'agent-a', 'codex', 'broken-live', 'broken-live', NULL, 'User: x', 'not json', NULL,
					'live-turns:broken', ?, '2026-06-20T10:00:00.000Z', 'not_requested', 'pending', 0, 5,
					'2026-06-20T10:00:00.000Z', '2026-06-20T10:00:00.000Z')`,
			).run(id, "a".repeat(64));
			db.prepare("UPDATE transcript_capture_jobs SET lifecycle_token = ? WHERE id = ?").run(crypto.randomUUID(), id);
		});
		const stopping = new AbortController();
		stopping.abort();
		await runTranscriptCaptureOnce(getDbAccessor(), dir, stopping.signal).catch(() => undefined);
		const settled = getDbAccessor().withReadDb((db) =>
			db.prepare("SELECT status, attempts, error FROM transcript_capture_jobs WHERE id = ?").get(id),
		) as { status: string; attempts: number; error: string | null };
		expect(settled.status).toBe("failed");
		expect(settled.attempts).toBe(1);
		expect(settled.error).toContain("JSON");
	});

	it("retries a capture blocked by canonical lock contention without consuming an attempt", async () => {
		const { canonicalTranscriptPath } = await import("../store/jsonl");
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "contended",
			sessionId: "contended",
			project: "/repo",
			transcript: "User: contended turn",
			rawTranscript: "contended turn",
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		});
		if (!id) throw new Error("expected contended capture job");
		const lockPath = `${canonicalTranscriptPath(dir, "pi")}.lock`;
		mkdirSync(lockPath, { recursive: true });
		writeFileSync(
			join(lockPath, "owner.json"),
			JSON.stringify({ pid: process.pid, token: "held-by-test", created_at: new Date().toISOString() }),
		);
		const row = () =>
			getDbAccessor().withReadDb((db) =>
				db.prepare("SELECT status, attempts, error FROM transcript_capture_jobs WHERE id = ?").get(id),
			);
		for (let contended = 0; contended < 8; contended++) {
			await runTranscriptCaptureOnce(getDbAccessor(), dir).catch((error: unknown) => error);
			expect(row()).toEqual({ status: "pending", attempts: 0, error: null });
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		rmSync(lockPath, { recursive: true, force: true });
		const deadline = Date.now() + 40_000;
		while ((row() as { status: string }).status !== "completed") {
			if (Date.now() > deadline) throw new Error(`contended capture never completed: ${JSON.stringify(row())}`);
			await runTranscriptCaptureOnce(getDbAccessor(), dir);
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		expect(row()).toEqual({ status: "completed", attempts: 1, error: null });
	}, 60_000);

	it("recovery preserves durable outputs and provenance after a lease crashes before completion", async () => {
		const capture = {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "session-restart",
			sessionId: "snapshot-restart",
			project: "/repo",
			transcript: "User: survives restart",
			rawTranscript: "survives restart",
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		} as const;
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), capture);
		if (!id) throw new Error("expected restart capture job");
		await writeCanonicalTranscriptFromSnapshot(capture);
		await writeTranscriptArtifact({ ...capture, startedAt: null, summaryStatus: "not_requested" });
		await indexCanonicalTranscriptJsonl({ ...capture, startedAt: null });
		const beforeRecovery = getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					`SELECT agent_id, source_kind, source_path, session_id, session_key
					 FROM memory_artifacts WHERE agent_id = ? ORDER BY source_kind, source_path`,
				)
				.all("agent-a"),
		);
		expect(beforeRecovery).not.toEqual([]);

		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE transcript_capture_jobs SET status = 'processing', attempts = 1 WHERE id = ?").run(id);
		});

		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			const deadline = Date.now() + 2_000;
			while (Date.now() < deadline) {
				const status = await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id);
				if (status?.status === "completed") break;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
		} finally {
			await worker.stop();
		}

		expect(await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id)).toEqual({
			id,
			status: "completed",
			error: null,
		});
		expect(await getTranscriptCaptureStatus(getDbAccessor(), "agent-a")).toMatchObject({ completed: 1, processing: 0 });
		expect(
			getDbAccessor().withReadDb((db) =>
				db
					.prepare(
						`SELECT agent_id, source_kind, source_path, session_id, session_key
						 FROM memory_artifacts WHERE agent_id = ? ORDER BY source_kind, source_path`,
					)
					.all("agent-a"),
			),
		).toEqual(beforeRecovery);
	});
	it("bounds concurrent snapshot comparisons and keeps an aged refused delivery retryable", async () => {
		const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
		const principalId = JSON.stringify(["local", "comparison-owner"]);
		const original = "User: original question\nAssistant: original answer\n";
		const body = Buffer.concat([Buffer.from(`${original}User: next\n`), Buffer.alloc(16 * 1024 * 1024, "<\n")]);
		const sessions = Array.from({ length: 9 }, (_, index) => `compare-${index}`);
		const uploads = sessions.map((sessionKey) => ({
			kind: "hook" as const,
			agentId: "agent-a",
			fileId: crypto.randomUUID(),
			principalId,
			credentialKind: "local",
			credentialId: "comparison-owner",
			harness: "codex",
			sessionKey,
		}));
		await getDbAccessor().withWriteTxAsync((db) => {
			for (const upload of uploads) {
				const head = crypto.randomUUID();
				db.prepare(
					"INSERT INTO session_transcripts (session_key,content,harness,agent_id,created_at,content_hash,completed_at) VALUES (?,?,?,?,datetime('now'),?,datetime('now'))",
				).run(upload.sessionKey, original.trim(), "codex", upload.agentId, digest(original.trim()));
				db.prepare(
					"INSERT INTO hook_transcript_uploads (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,upload_size,upload_offset,storage_state,result_json) VALUES (?,?,?,?,?,?,?,?,?,?,'consumed',json_object('memoriesSaved',0,'queued',json('false')))",
				).run(
					head,
					upload.agentId,
					principalId,
					upload.credentialKind,
					upload.credentialId,
					upload.harness,
					upload.sessionKey,
					digest(original),
					Buffer.byteLength(original),
					Buffer.byteLength(original),
				);
				db.prepare(
					"INSERT INTO hook_transcript_heads(agent_id,session_key,principal_id,harness,upload_id,size_bytes,sha256,generation,closed,ever_finalized) VALUES (?,?,?,?,?,?,?,1,1,1)",
				).run(
					upload.agentId,
					upload.sessionKey,
					principalId,
					upload.harness,
					head,
					Buffer.byteLength(original),
					digest(original),
				);
				db.prepare(
					"INSERT INTO hook_transcript_uploads (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,upload_size,upload_offset,size_bytes,content_hash,storage_state,reserved_bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'sealed',?)",
				).run(
					upload.fileId,
					upload.agentId,
					principalId,
					upload.credentialKind,
					upload.credentialId,
					upload.harness,
					upload.sessionKey,
					digest(body),
					body.length,
					body.length,
					body.length,
					digest(body),
					body.length,
				);
				db.prepare("UPDATE source_import_capacity SET reserved_bytes = reserved_bytes + ? WHERE id = 1").run(
					body.length,
				);
				for (let offset = 0; offset < body.length; offset += 65536) {
					const chunk = body.subarray(offset, offset + 65536);
					db.prepare(
						"INSERT INTO hook_transcript_chunks (agent_id,file_id,generation,byte_offset,checksum,content) VALUES (?,?,0,?,?,?)",
					).run(upload.agentId, upload.fileId, offset, digest(chunk), chunk);
				}
			}
		});
		const deliver = (upload: (typeof uploads)[number]) =>
			enqueueTranscriptCaptureJob(getDbAccessor(), {
				basePath: dir,
				workspaceRoots: [dir],
				agentId: upload.agentId,
				harness: upload.harness,
				sessionKey: upload.sessionKey,
				sessionId: upload.sessionKey,
				project: null,
				transcript: "",
				capturedAt: new Date().toISOString(),
				endedAt: new Date().toISOString(),
				upload,
				uploadBytes: body.length,
				expectedSourceSha256: digest(body),
			});
		const saturate = async (batch: typeof uploads) => {
			const results = await Promise.allSettled(batch.map(deliver));
			const refused = results.flatMap((result, index) => (result.status === "rejected" ? [index] : []));
			expect(refused.length).toBe(1);
			const index = refused[0] ?? -1;
			const result = results[index];
			const upload = batch[index];
			if (result?.status !== "rejected" || !upload) throw new Error("missing refused comparison");
			return { upload, reason: result.reason };
		};
		const first = await saturate(uploads.slice(0, 5));
		expect(first.reason).toMatchObject({ code: "transcript_capture_queue_full" });
		const retry = [...uploads.slice(5), first.upload];
		await getDbAccessor().withWriteTxAsync((db) => {
			for (const upload of retry)
				db.prepare("UPDATE hook_transcript_uploads SET updated_at = datetime('now','-20 minutes') WHERE id = ?").run(
					upload.fileId,
				);
		});
		const second = await saturate(retry);
		expect(second.reason).toMatchObject({ code: "transcript_capture_queue_full", retryable: true });
		const late = second.upload;
		const retained = await getDbAccessor().withReadDbAsync((db) => ({
			upload: db.prepare("SELECT storage_state FROM hook_transcript_uploads WHERE id = ?").get(late.fileId),
			chunks: db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_chunks WHERE file_id = ?").get(late.fileId),
			receipt: db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_receipts WHERE id = ?").get(late.fileId),
		}));
		expect(retained).toEqual({
			upload: { storage_state: "sealed" },
			chunks: { count: Math.ceil(body.length / 65536) },
			receipt: { count: 0 },
		});
		expect(await deliver(late)).toStartWith("tcj_");
	}, 300_000);

	it("ends a delivery only after repeated admitted comparison failures, with a durable receipt", async () => {
		const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
		const principalId = JSON.stringify(["local", "failing-comparison"]);
		const original = "User: original question\nAssistant: original answer\n";
		const body = Buffer.concat([Buffer.from(`${original}User: next\n`), Buffer.alloc(32 * 1024 * 1024, "<\n")]);
		const upload = {
			kind: "hook" as const,
			agentId: "agent-a",
			fileId: crypto.randomUUID(),
			principalId,
			credentialKind: "local",
			credentialId: "failing-comparison",
			harness: "codex",
			sessionKey: "failing-comparison",
		};
		const head = crypto.randomUUID();
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				"INSERT INTO session_transcripts (session_key,content,harness,agent_id,created_at,content_hash,completed_at) VALUES (?,?,?,?,datetime('now'),?,datetime('now'))",
			).run(upload.sessionKey, original.trim(), "codex", upload.agentId, digest(original.trim()));
			db.prepare(
				"INSERT INTO hook_transcript_uploads (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,upload_size,upload_offset,storage_state,result_json) VALUES (?,?,?,?,?,?,?,?,?,?,'consumed',json_object('memoriesSaved',0,'queued',json('false')))",
			).run(
				head,
				upload.agentId,
				principalId,
				upload.credentialKind,
				upload.credentialId,
				upload.harness,
				upload.sessionKey,
				digest(original),
				Buffer.byteLength(original),
				Buffer.byteLength(original),
			);
			db.prepare(
				"INSERT INTO hook_transcript_heads(agent_id,session_key,principal_id,harness,upload_id,size_bytes,sha256,generation,closed,ever_finalized) VALUES (?,?,?,?,?,?,?,1,1,1)",
			).run(
				upload.agentId,
				upload.sessionKey,
				principalId,
				upload.harness,
				head,
				Buffer.byteLength(original),
				digest(original),
			);
			db.prepare(
				"INSERT INTO hook_transcript_uploads (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,upload_size,upload_offset,size_bytes,content_hash,storage_state,reserved_bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'sealed',?)",
			).run(
				upload.fileId,
				upload.agentId,
				principalId,
				upload.credentialKind,
				upload.credentialId,
				upload.harness,
				upload.sessionKey,
				digest(body),
				body.length,
				body.length,
				body.length,
				digest(body),
				body.length,
			);
			db.prepare("UPDATE source_import_capacity SET reserved_bytes = reserved_bytes + ? WHERE id = 1").run(body.length);
			for (let offset = 0; offset < body.length; offset += 65536) {
				const chunk = body.subarray(offset, offset + 65536);
				db.prepare(
					"INSERT INTO hook_transcript_chunks (agent_id,file_id,generation,byte_offset,checksum,content) VALUES (?,?,0,?,?,?)",
				).run(upload.agentId, upload.fileId, offset, digest(chunk), chunk);
			}
		});
		const deliver = () =>
			enqueueTranscriptCaptureJob(getDbAccessor(), {
				basePath: dir,
				workspaceRoots: [dir],
				agentId: upload.agentId,
				harness: upload.harness,
				sessionKey: upload.sessionKey,
				sessionId: upload.sessionKey,
				project: null,
				transcript: "",
				capturedAt: new Date().toISOString(),
				endedAt: new Date().toISOString(),
				upload,
				uploadBytes: body.length,
				expectedSourceSha256: digest(body),
			});
		const failWhileComparing = async (attempt: number) => {
			const delivery = deliver();
			void delivery.catch(() => undefined);
			await new Promise((resolve) => setTimeout(resolve, 1_500));
			await getDbAccessor().withWriteTxAsync((db) => {
				const content = `${original.trim()}\nUser: concurrent edit ${attempt}`;
				db.prepare("UPDATE session_transcripts SET content = ?, content_hash = ? WHERE session_key = ?").run(
					content,
					digest(content),
					upload.sessionKey,
				);
			});
			return await delivery.then(
				() => null,
				(error: unknown) => error,
			);
		};
		expect(await failWhileComparing(1)).toMatchObject({ code: "transcript_capture_queue_deadline", retryable: true });
		expect(await failWhileComparing(2)).toMatchObject({ code: "transcript_capture_queue_deadline", retryable: true });
		expect(await failWhileComparing(3)).toMatchObject({ code: "transcript_comparison_unavailable" });
		await expect(deliver()).rejects.toMatchObject({ code: "transcript_comparison_unavailable" });
		const state = await getDbAccessor().withReadDbAsync((db) => ({
			upload: db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_uploads WHERE id = ?").get(upload.fileId),
			chunks: db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_chunks WHERE file_id = ?").get(upload.fileId),
			receipt: db
				.prepare("SELECT json_extract(result_json,'$.reason') AS reason FROM hook_transcript_receipts WHERE id = ?")
				.get(upload.fileId),
		}));
		expect(state).toEqual({
			upload: { count: 0 },
			chunks: { count: 0 },
			receipt: { reason: "transcript_comparison_unavailable" },
		});
	}, 300_000);

	it("refuses a comparison proof when hashless finalized evidence changes before commit", async () => {
		const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
		const { prepareHookSnapshotComparison } = await import("./hook-uploads");
		const { dbOwnerEnqueueTranscriptCapture } = await import("../../db/owner/runtime");
		const { prepareCaptureAdmission } = await import("./owner");
		const captureOwner = await getDbOwnerForAccessor(getDbAccessor());
		const principalId = JSON.stringify(["local", "hashless-owner"]);
		const stored = "User: original q\nAssistant: original a";
		const body = Buffer.from(`${stored}\nUser: next turn\n`);
		const head = crypto.randomUUID();
		const upload = {
			kind: "hook" as const,
			agentId: "agent-a",
			fileId: crypto.randomUUID(),
			principalId,
			credentialKind: "local",
			credentialId: "hashless-owner",
			harness: "codex",
			sessionKey: "hashless-finalized",
		};
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				"INSERT INTO session_transcripts (session_key,content,harness,agent_id,created_at,content_hash,completed_at) VALUES (?,?,?,?,datetime('now'),NULL,datetime('now'))",
			).run(upload.sessionKey, stored, "codex", upload.agentId);
			db.prepare(
				"INSERT INTO hook_transcript_uploads (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,upload_size,upload_offset,storage_state,result_json) VALUES (?,?,?,?,?,?,?,?,?,?,'consumed',json_object('memoriesSaved',0,'queued',json('false')))",
			).run(
				head,
				upload.agentId,
				principalId,
				"local",
				"hashless-owner",
				"codex",
				upload.sessionKey,
				digest(stored),
				1,
				1,
			);
			db.prepare(
				"INSERT INTO hook_transcript_heads(agent_id,session_key,principal_id,harness,upload_id,size_bytes,sha256,generation,closed,ever_finalized) VALUES (?,?,?,?,?,1,?,1,1,1)",
			).run(upload.agentId, upload.sessionKey, principalId, "codex", head, digest(stored));
			db.prepare(
				"INSERT INTO hook_transcript_uploads (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,upload_size,upload_offset,size_bytes,content_hash,storage_state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'sealed')",
			).run(
				upload.fileId,
				upload.agentId,
				principalId,
				"local",
				"hashless-owner",
				"codex",
				upload.sessionKey,
				digest(body),
				body.length,
				body.length,
				body.length,
				digest(body),
			);
			db.prepare(
				"INSERT INTO hook_transcript_chunks (agent_id,file_id,generation,byte_offset,checksum,content) VALUES (?,?,0,0,?,?)",
			).run(upload.agentId, upload.fileId, digest(body), body);
		});
		const prepared = (comparison: Awaited<ReturnType<typeof prepareHookSnapshotComparison>>) => ({
			input: {
				basePath: dir,
				workspaceRoots: [dir],
				agentId: upload.agentId,
				harness: upload.harness,
				sessionKey: upload.sessionKey,
				sessionId: upload.sessionKey,
				project: null,
				transcript: "",
				capturedAt: new Date().toISOString(),
				endedAt: new Date().toISOString(),
				upload,
			},
			source: { path: `signet-upload:${upload.fileId}`, sizeBytes: body.length, mtimeMs: 0 },
			sourceIdentity: "hashless-finalized",
			sourceSha256: digest(body),
			id: crypto.randomUUID(),
			createdAt: new Date().toISOString(),
			maxAttempts: 3,
			comparison,
		});
		const stale = await prepareHookSnapshotComparison(upload);
		expect(stale?.result).toBe("extends");
		const rewrite = (content: string) =>
			getDbAccessor().withWriteTxAsync((db) => {
				db.prepare("UPDATE session_transcripts SET content = ? WHERE agent_id = ? AND session_key = ?").run(
					content,
					upload.agentId,
					upload.sessionKey,
				);
			});
		await rewrite("User: ORIGINAL q\nAssistant: ORIGINAL a");
		await expect(
			getDbAccessor().withWriteTxAsync((db) => prepareCaptureAdmission(db, prepared(stale))),
		).rejects.toMatchObject({ code: "transcript_base_mismatch" });
		await rewrite(stored);
		const fresh = await prepareHookSnapshotComparison(upload);
		expect(fresh?.result).toBe("extends");
		expect(
			typeof (await dbOwnerEnqueueTranscriptCapture(captureOwner, prepared(fresh), { operation: "capture.fixture" })),
		).toBe("string");
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare("SELECT content_hash FROM session_transcripts WHERE agent_id = ? AND session_key = ?")
					.get(upload.agentId, upload.sessionKey),
			),
		).toEqual({ content_hash: digest(stored) });
	});
	it("ends a snapshot whose JSON record exceeds the comparison cap with a durable receipt", async () => {
		const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
		const { discardRejectedHookSnapshotInTx, prepareCaptureAdmission } = await import("./owner");
		const { cleanupRejectedHookSnapshot } = await import("./hook-uploads");
		const principalId = JSON.stringify(["local", "record-owner"]);
		const stored = "User: original q\nAssistant: original a";
		const body = Buffer.from(`${stored}\nUser: next\n`);
		const head = crypto.randomUUID();
		const upload = {
			kind: "hook" as const,
			agentId: "agent-a",
			fileId: crypto.randomUUID(),
			principalId,
			credentialKind: "local",
			credentialId: "record-owner",
			harness: "codex",
			sessionKey: "record-cap",
		};
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				"INSERT INTO session_transcripts (session_key,content,harness,agent_id,created_at,content_hash,completed_at) VALUES (?,?,?,?,datetime('now'),?,datetime('now'))",
			).run(upload.sessionKey, stored, upload.harness, upload.agentId, digest(stored));
			db.prepare(
				"INSERT INTO hook_transcript_uploads (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,upload_size,upload_offset,storage_state,result_json) VALUES (?,?,?,?,?,?,?,?,?,?,'consumed',json_object('memoriesSaved',0,'queued',json('false')))",
			).run(
				head,
				upload.agentId,
				principalId,
				"local",
				"record-owner",
				upload.harness,
				upload.sessionKey,
				digest(stored),
				1,
				1,
			);
			db.prepare(
				"INSERT INTO hook_transcript_heads(agent_id,session_key,principal_id,harness,upload_id,size_bytes,sha256,generation,closed,ever_finalized) VALUES (?,?,?,?,?,1,?,1,1,1)",
			).run(upload.agentId, upload.sessionKey, principalId, upload.harness, head, digest(stored));
			db.prepare(
				"INSERT INTO hook_transcript_uploads (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,upload_size,upload_offset,size_bytes,content_hash,storage_state,reserved_bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'sealed',?)",
			).run(
				upload.fileId,
				upload.agentId,
				principalId,
				"local",
				"record-owner",
				upload.harness,
				upload.sessionKey,
				digest(body),
				body.length,
				body.length,
				body.length,
				digest(body),
				body.length,
			);
			db.prepare("UPDATE source_import_capacity SET reserved_bytes = reserved_bytes + ? WHERE id = 1").run(body.length);
			db.prepare(
				"INSERT INTO hook_transcript_chunks (agent_id,file_id,generation,byte_offset,checksum,content) VALUES (?,?,0,0,?,?)",
			).run(upload.agentId, upload.fileId, digest(body), body);
		});
		const prepared = {
			input: {
				basePath: dir,
				workspaceRoots: [dir],
				agentId: upload.agentId,
				harness: upload.harness,
				sessionKey: upload.sessionKey,
				sessionId: upload.sessionKey,
				project: null,
				transcript: "",
				capturedAt: new Date().toISOString(),
				endedAt: new Date().toISOString(),
				upload,
			},
			source: { path: `signet-upload:${upload.fileId}`, sizeBytes: body.length, mtimeMs: 0 },
			sourceIdentity: "record-cap",
			sourceSha256: digest(body),
			id: crypto.randomUUID(),
			createdAt: new Date().toISOString(),
			maxAttempts: 3,
			comparison: {
				headUploadId: head,
				headGeneration: 1,
				prefixStamp: null,
				result: "record_too_large" as const,
			},
		};
		const refused = await getDbAccessor().withWriteTxAsync((db) => {
			try {
				prepareCaptureAdmission(db, prepared);
				return null;
			} catch (error) {
				if (!discardRejectedHookSnapshotInTx(db, prepared, error)) throw error;
				return error;
			}
		});
		expect(refused).toMatchObject({ code: "transcript_record_too_large" });
		await cleanupRejectedHookSnapshot(upload);
		await expect(
			getDbAccessor().withWriteTxAsync((db) => prepareCaptureAdmission(db, { ...prepared, comparison: null })),
		).rejects.toMatchObject({ code: "transcript_record_too_large" });
		expect(
			await getDbAccessor().withReadDbAsync((db) => ({
				upload: db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_uploads WHERE id = ?").get(upload.fileId),
				chunks: db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_chunks WHERE file_id = ?").get(upload.fileId),
				receipt: db
					.prepare("SELECT json_extract(result_json,'$.reason') AS reason FROM hook_transcript_receipts WHERE id = ?")
					.get(upload.fileId),
				reserved: db.prepare("SELECT reserved_bytes AS bytes FROM source_import_capacity WHERE id = 1").get(),
			})),
		).toEqual({
			upload: { count: 0 },
			chunks: { count: 0 },
			receipt: { reason: "transcript_record_too_large" },
			reserved: { bytes: 0 },
		});
	});
	it("a failing live turn does not stall other sessions' captures", async () => {
		const target = (sessionKey: string) => ({
			author: { userId: null, credential: "local" },
			basePath: dir,
			agentId: "agent-a",
			harness: "codex",
			sessionKey,
			project: null,
		});
		const failing = (await enqueueLivePromptCapture({ ...target("corrupt"), userMessage: "An unreadable payload." }))
			?.id;
		if (!failing) throw new Error("Failing prompt was not admitted");
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare("UPDATE transcript_capture_jobs SET raw_transcript = ? WHERE id = ?").run(
				JSON.stringify({ schema: "signet.live-turns.v1", turns: [] }),
				failing,
			);
		});
		const healthy = (await enqueueLivePromptCapture({ ...target("healthy"), userMessage: "The healthy session." }))?.id;
		if (!healthy) throw new Error("Healthy prompt was not admitted");
		const stored = () =>
			getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare(
						`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE agent_id = 'agent-a' AND session_key = 'healthy'`,
					)
					.get(),
			);
		const worker = await startTranscriptCaptureWorker(getDbAccessor(), dir, () => [dir]);
		try {
			const deadline = Date.now() + 5_000;
			while (!(await stored()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
			expect(await stored()).toEqual({ content: "User: The healthy session." });
			expect(
				await getDbAccessor().withReadDbAsync((db) =>
					db.prepare("SELECT status, attempts FROM transcript_capture_jobs WHERE id = ?").get(failing),
				),
			).toEqual({ status: "failed", attempts: 1 });
		} finally {
			await worker.stop();
		}
	}, 20_000);

	it("a live turn commits ahead of an older bulk capture backlog", async () => {
		const prompt = (userMessage: string) =>
			enqueueLivePromptCapture({
				author: { userId: null, credential: "local" },
				basePath: dir,
				agentId: "agent-a",
				harness: "codex",
				sessionKey: "interactive",
				project: null,
				userMessage,
			}).then((recorded) => recorded?.id ?? null);
		expect(await prompt("Opened the session.")).toBeString();
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		await getDbAccessor().withWriteTxAsync((db) => {
			const insert = db.prepare(
				"INSERT INTO transcript_capture_jobs(id,agent_id,harness,session_key,session_id,transcript,captured_at,summary_status,status,attempts,max_attempts,created_at,updated_at) VALUES (?,'agent-a','codex',?,?,?,'2026-05-01T00:00:00.000Z','not_requested','pending',0,5,?,?)",
			);
			for (let index = 0; index < 20; index++) {
				const at = new Date(Date.parse("2026-05-01T00:00:00.000Z") + index * 60_000).toISOString();
				insert.run(`bulk-${index}`, `bulk-session-${index}`, `bulk-session-${index}`, `User: backlog ${index}`, at, at);
			}
		});
		expect(await prompt("Typed while the backlog drains.")).toBeString();
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare(
						`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE agent_id = 'agent-a' AND session_key = 'interactive'`,
					)
					.get(),
			),
		).toEqual({ content: "User: Opened the session.\nUser: Typed while the backlog drains." });
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare("SELECT COUNT(*) AS n FROM transcript_capture_jobs WHERE status = 'pending' AND id LIKE 'bulk-%'")
					.get(),
			),
		).toEqual({ n: 20 });
	});

	it("does not enqueue a refused path without a session key", async () => {
		const textPath = join(sources, "session.txt");
		writeFileSync(textPath, `${jsonlTranscript([["user", "plain text file"]])}\n`, "utf8");
		const workspacePath = join(dir, "inside.jsonl");
		writeFileSync(workspacePath, `${jsonlTranscript([["user", "workspace file"]])}\n`, "utf8");
		const workspaceAlias = join(sources, "workspace-alias.jsonl");
		symlinkSync(workspacePath, workspaceAlias);
		const notTranscript = join(sources, "not-transcript.jsonl");
		writeFileSync(notTranscript, "User: plain text\n", "utf8");

		for (const [transcriptPath, code] of [
			[textPath, "unsupported_format"],
			[workspacePath, "workspace_path"],
			[workspaceAlias, "workspace_path"],
			[notTranscript, "not_transcript"],
			[join(sources, "missing.jsonl"), "missing"],
		] as const) {
			const enqueue = enqueueTranscriptCaptureJob(getDbAccessor(), {
				agentId: "agent-a",
				harness: "pi",
				sessionKey: null,
				sessionId: "refused-session",
				project: "/repo",
				transcript: "",
				transcriptPath,
				basePath: dir,
				workspaceRoots: [dir],
				capturedAt: "2026-06-20T10:00:00.000Z",
				endedAt: "2026-06-20T10:00:00.000Z",
			});
			await expect(enqueue).rejects.toBeInstanceOf(ClientTranscriptRefusedError);
			await expect(enqueue).rejects.toMatchObject({ code });
		}
		expect(
			getDbAccessor().withReadDb((db) => db.prepare("SELECT COUNT(*) AS count FROM transcript_capture_jobs").get()),
		).toEqual({ count: 0 });
	});

	it("captures through a symlink alias to a transcript outside the workspace", async () => {
		const target = join(sources, "alias-target.jsonl");
		writeFileSync(
			target,
			`${jsonlTranscript([
				["user", "aliased question"],
				["assistant", "aliased answer"],
			])}\n`,
			"utf8",
		);
		const alias = join(sources, "alias.jsonl");
		symlinkSync(target, alias);
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "alias-session",
			sessionId: "alias-session",
			project: "/repo",
			transcript: "",
			transcriptPath: alias,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		});
		if (!id) throw new Error("expected aliased source capture job");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id)).toMatchObject({ status: "completed" });
		expect(readFileSync(join(dir, "memory", "pi", "transcripts", "transcript.jsonl"), "utf8")).toContain(
			'"content":"aliased answer"',
		);
	});

	it("falls back to the stored transcript for a refused path with a session key", async () => {
		const sourcePath = join(sources, "session.txt");
		writeFileSync(sourcePath, `${jsonlTranscript([["user", "text file content"]])}\n`, "utf8");
		await upsertSessionTranscriptAsync(
			"txt-fallback-session",
			"User: stored question\nAssistant: stored answer",
			"pi",
			"/repo",
			"agent-a",
			"2026-06-20T10:00:00.000Z",
			getDbAccessor(),
		);

		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "agent-a",
			harness: "pi",
			sessionKey: "txt-fallback-session",
			sessionId: "txt-fallback-session",
			project: "/repo",
			transcript: "",
			transcriptPath: sourcePath,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: "2026-06-20T10:01:00.000Z",
			endedAt: "2026-06-20T10:01:00.000Z",
		});
		if (!id) throw new Error("expected stored transcript capture job");
		expect(
			getDbAccessor().withReadDb((db) =>
				db.prepare("SELECT transcript_path FROM transcript_capture_jobs WHERE id = ?").get(id),
			),
		).toEqual({ transcript_path: null });

		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(await getTranscriptCaptureJobStatus(getDbAccessor(), "agent-a", id)).toMatchObject({ status: "completed" });
		const canonical = readFileSync(join(dir, "memory", "pi", "transcripts", "transcript.jsonl"), "utf8");
		expect(canonical).toContain("stored answer");
		expect(canonical).not.toContain("text file content");
	});

	it("marks a stored job with a refused path dead after one attempt", async () => {
		const textPath = join(sources, "refused-later.txt");
		writeFileSync(textPath, `${jsonlTranscript([["user", "text content"]])}\n`, "utf8");
		const workspacePath = join(dir, "refused-later.jsonl");
		writeFileSync(workspacePath, `${jsonlTranscript([["user", "workspace content"]])}\n`, "utf8");
		const deniedPath = join(sources, "denied-later.jsonl");
		writeFileSync(deniedPath, `${jsonlTranscript([["user", "denied content"]])}\n`, "utf8");
		chmodSync(deniedPath, 0o000);

		for (const [refusedPath, code] of [
			[textPath, "unsupported_format"],
			[workspacePath, "workspace_path"],
			...(attempt(() => readFileSync(deniedPath)) === undefined ? [[deniedPath, "not_regular_file"] as const] : []),
		] as const) {
			const jsonlPath = join(sources, `${code}.jsonl`);
			writeFileSync(jsonlPath, `${jsonlTranscript([["user", `${code} content`]])}\n`, "utf8");
			const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
				agentId: "agent-a",
				harness: "pi",
				sessionKey: null,
				sessionId: `refused-${code}`,
				project: "/repo",
				transcript: "",
				transcriptPath: jsonlPath,
				basePath: dir,
				workspaceRoots: [dir],
				capturedAt: "2026-06-20T10:00:00.000Z",
				endedAt: "2026-06-20T10:00:00.000Z",
			});
			if (!id) throw new Error("expected source capture job");
			getDbAccessor().withWriteTx((db) => {
				db.prepare(
					`UPDATE transcript_capture_jobs
					 SET transcript_path = ?, source_size_bytes = NULL, source_mtime_ms = NULL, max_attempts = 5
					 WHERE id = ?`,
				).run(refusedPath, id);
			});

			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
			const row = capturedJob(id);
			expect(row?.status).toBe("dead");
			expect(row?.attempts).toBe(1);
			expect(row?.error).toContain(code);
		}
	});

	it("keeps retrying a stored job whose transcript file is missing", async () => {
		const jsonlPath = join(sources, "missing-later.jsonl");
		writeFileSync(jsonlPath, `${jsonlTranscript([["user", "jsonl content"]])}\n`, "utf8");
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "agent-a",
			harness: "pi",
			sessionKey: null,
			sessionId: "missing-later",
			project: "/repo",
			transcript: "",
			transcriptPath: jsonlPath,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: "2026-06-20T10:00:00.000Z",
			endedAt: "2026-06-20T10:00:00.000Z",
		});
		if (!id) throw new Error("expected source capture job");
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE transcript_capture_jobs SET max_attempts = 5 WHERE id = ?").run(id);
		});
		rmSync(jsonlPath);

		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		const row = capturedJob(id);
		expect(row.status).toBe("failed");
		expect(row?.attempts).toBe(1);
		expect(row?.error).toContain("missing");
	});

	it("scans skill usage in a noise session without indexing its transcript", async () => {
		const sessionKey = "test-noise-skill";
		const path = join(sources, "noise.jsonl");
		const at = new Date().toISOString();
		writeFileSync(
			path,
			[
				JSON.stringify({ type: "user", sessionId: sessionKey, message: { role: "user", content: "Search please." } }),
				JSON.stringify({
					type: "assistant",
					sessionId: sessionKey,
					message: {
						role: "assistant",
						content: [{ type: "tool_use", name: "Skill", id: "noise-tool", input: { skill: "web-search" } }],
					},
				}),
				JSON.stringify({
					type: "user",
					sessionId: sessionKey,
					message: { role: "user", content: [{ type: "tool_result", tool_use_id: "noise-tool", is_error: false }] },
				}),
			].join("\n"),
		);
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "default",
			harness: "claude-code",
			sessionKey,
			sessionId: sessionKey,
			project: null,
			transcript: "",
			transcriptPath: path,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: at,
			endedAt: at,
		});
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT status FROM transcript_capture_jobs WHERE id = ?").get(id),
			),
		).toEqual({ status: "completed" });
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT session_id FROM skill_invocations WHERE tool_use_id = 'noise-tool'").all(),
			),
		).toEqual([{ session_id: sessionKey }]);
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT source_path FROM memory_artifacts WHERE session_key = ?").all(sessionKey),
			),
		).toEqual([]);
	});

	it("filters streamed source records after deletion without losing array turns or timestamps", async () => {
		const session = "replayed-source";
		const source = join(sources, `${session}.jsonl`);
		const watermark = "2026-06-20T10:00:00.000Z";
		const capturedAt = "2026-06-20T10:01:00.000Z";
		const user = (content: string, timestamp: string) => ({ role: "user", content, timestamp });
		writeFileSync(
			source,
			[
				{},
				user("deleted prompt", watermark),
				[user("new array turn", capturedAt)],
				{ role: "assistant", content: "new reply", captured_at: capturedAt },
			]
				.map((line) => JSON.stringify(line))
				.join("\n"),
		);
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				"INSERT INTO session_transcript_deletions(agent_id,session_key,watermark,phase,blocked,opened_at) VALUES ('agent-a',?,?,'complete',0,?)",
			).run(session, watermark, capturedAt);
		});
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "agent-a",
			harness: "claude-code",
			sessionKey: session,
			sessionId: session,
			project: null,
			transcript: "",
			transcriptPath: source,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt,
			endedAt: capturedAt,
		});
		if (!id) throw new Error("expected a capture job");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(capturedJob(id)).toEqual({ status: "completed", attempts: 1, error: null });
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare(
						`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE agent_id = 'agent-a' AND session_key = ?`,
					)
					.get(session),
			),
		).toEqual({ content: "User: new array turn\nAssistant: new reply" });
	});

	it.each([
		{
			name: "stored with its tool output",
			stored: "User: question\nUser: tool output\nAssistant: answer\nUser: more output Stop.",
		},
		{ name: "stored without its tool output", stored: "User: question\nAssistant: answer\nUser: Stop." },
		{ name: "stored partly with it", stored: "User: question\nUser: tool output\nAssistant: answer\nUser: Stop." },
	])("keeps a deleted session deleted when it was $name", async ({ stored }) => {
		const session = "deleted-with-tools";
		const source = join(sources, `${session}.jsonl`);
		const line = (role: string, content: unknown): string => JSON.stringify({ message: { role, content } });
		const output = (content: string) => ({ type: "tool_result", tool_use_id: "toolu_1", content });
		await upsertSessionTranscriptAsync(session, stored, "claude-code", null, "agent-a", "2020-01-01T00:00:00.000Z");
		await deleteSessionTranscript({
			agentId: "agent-a",
			sessionKey: session,
			hard: false,
			changedBy: "test",
			principal: { kind: "local" },
		});
		await updateTranscriptLifecycle({ agentId: "agent-a", sessionKey: session, action: "start" });
		writeFileSync(
			source,
			[
				line("user", "question"),
				line("user", [output("tool output")]),
				line("assistant", "answer"),
				line("user", [output("more output"), { type: "text", text: "Stop." }]),
				line("user", [output("later output")]),
				line("user", "new question"),
			].join("\n"),
		);
		const at = new Date(Date.now() + 60_000).toISOString();
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "agent-a",
			harness: "claude-code",
			sessionKey: session,
			sessionId: session,
			project: null,
			transcript: "",
			transcriptPath: source,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: at,
			endedAt: at,
		});
		if (!id) throw new Error("expected a capture job");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(capturedJob(id)).toMatchObject({ status: "completed" });
		const row = getDbAccessor().withReadDb((db) =>
			db
				.prepare(`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE session_key = ?`)
				.get(session),
		);
		expect(row).toEqual({ content: "User: new question" });
	});

	it("keeps deleted text out when every record left in the source is empty", async () => {
		const session = "replayed-empty-source";
		const source = join(sources, `${session}.jsonl`);
		const watermark = "2026-06-20T10:00:00.000Z";
		const capturedAt = "2026-06-20T10:01:00.000Z";
		const record = { role: "user", content: "<memory-context>x</memory-context>", timestamp: watermark };
		writeFileSync(source, `${JSON.stringify(record)}\ndeleted line one\ndeleted line two\n`);
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				"INSERT INTO session_transcript_deletions(agent_id,session_key,watermark,phase,blocked,opened_at) VALUES ('agent-a',?,?,'complete',0,?)",
			).run(session, watermark, capturedAt);
		});
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "agent-a",
			harness: "claude-code",
			sessionKey: session,
			sessionId: session,
			project: null,
			transcript: "",
			transcriptPath: source,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt,
			endedAt: capturedAt,
		});
		if (!id) throw new Error("expected a capture job");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(await getDbAccessor().withReadDbAsync((db) => transcriptPlaces(db, "deleted line"))).toEqual([]);
	});

	for (const stored of ["committed", "uncommitted"] as const)
		it(`an upload of a text session keeps a later ${stored} live turn once in the store and the file`, async () => {
			const key = "text-upload";
			const old = "User: start\nAssistant: old reply";
			const exec = (sql: string) => getDbAccessor().withWriteTxAsync((db) => db.exec(sql));
			await getDbAccessor().withWriteTxAsync((db) =>
				db
					.prepare(
						"INSERT INTO session_transcripts(agent_id,session_key,harness,created_at,updated_at,content) VALUES ('agent-a',?,'codex','2020-01-01','2020-01-01',?)",
					)
					.run(key, old),
			);
			const upload = (transcript: string, capturedAt: string) =>
				writeCanonicalTranscriptFromSnapshot({
					basePath: dir,
					agentId: "agent-a",
					harness: "codex",
					sessionKey: key,
					sessionId: key,
					transcript,
					capturedAt,
					transcriptPath: "signet-upload:test",
					replaceSourceSnapshot: true,
					projection: {
						writeSession: true,
						endedAt: null,
						capturedAt,
						preserveExistingContent: false,
						fromStoredContent: false,
						index: false,
					},
				});
			const text = () =>
				getDbAccessor().withReadDbAsync((db) =>
					db.prepare("SELECT turn_storage, content FROM session_transcripts WHERE session_key = ?").get(key),
				);
			const file = () =>
				readFileSync(canonicalTranscriptPath(dir, "codex"), "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line).content);
			await upload(old, "2020-01-01T00:00:00.000Z");
			const declaredAt = new Date(Date.now() - 1).toISOString();
			await enqueueLivePromptCapture({
				author: { userId: null, credential: "local" },
				basePath: dir,
				agentId: "agent-a",
				harness: "codex",
				sessionKey: key,
				project: null,
				userMessage: "sent during the upload",
			});
			if (stored === "uncommitted")
				await exec(
					"CREATE TRIGGER refuse_text BEFORE UPDATE OF content ON session_transcripts BEGIN SELECT RAISE(ABORT, 'owner lost'); END",
				);
			await runTranscriptCaptureOnce(getDbAccessor(), dir);
			expect(file()).toEqual(["start", "old reply", "sent during the upload"]);
			if (stored === "uncommitted") await exec("DROP TRIGGER refuse_text");
			for (let attempt = 0; attempt < 2; attempt++) {
				await upload("User: start, corrected\nAssistant: new reply", declaredAt);
				expect(file()).toEqual(["start, corrected", "new reply", "sent during the upload"]);
			}
			await exec("UPDATE transcript_capture_jobs SET updated_at = '2020-01-01', next_attempt_at = NULL");
			await runTranscriptCaptureOnce(getDbAccessor(), dir);
			expect(await text()).toEqual({
				turn_storage: 0,
				content: "User: start, corrected\nAssistant: new reply\nUser: sent during the upload",
			});
			expect(file()).toEqual(["start, corrected", "new reply", "sent during the upload"]);
			await upload("User: compacted", new Date().toISOString());
			expect(await text()).toEqual({ turn_storage: 0, content: "User: compacted" });
			expect(file()).toEqual(["compacted"]);
		});

	for (const storage of ["text", "rows"] as const)
		it.each([
			{ name: "in the upload", said: "queued", status: "completed", copies: 1, left: 0 },
			{ name: "in an upload that is not stored yet", said: "queued", status: "failed", copies: 1, left: 1 },
			{ name: "in an upload that failed for good", said: "queued", status: "dead", copies: 2, left: 0 },
			{ name: "that repeats earlier words", said: "start", status: "completed", copies: 2, left: 0 },
		])(`a ${storage} session stores a queued live turn $name $copies times`, async ({ said, status, copies, left }) => {
			const key = "late-commit";
			const exec = (sql: string) => getDbAccessor().withWriteTxAsync((db) => db.exec(sql));
			const live = (userMessage: string) =>
				enqueueLivePromptCapture({
					author: { userId: null, credential: "local" },
					basePath: dir,
					agentId: "agent-a",
					harness: "codex",
					sessionKey: key,
					project: null,
					userMessage,
				});
			if (storage === "text")
				await exec(
					`INSERT INTO session_transcripts(agent_id,session_key,harness,created_at,updated_at,content) VALUES ('agent-a','${key}','codex','2020-01-01','2020-01-01','Assistant: hello')`,
				);
			await live("start");
			await runTranscriptCaptureOnce(getDbAccessor(), dir);
			const capturedAt = new Date().toISOString();
			await Bun.sleep(2);
			await live(said);
			const text = said === "queued" ? "User: start\nUser: queued\nAssistant: done" : "User: start\nAssistant: done";
			await exec(
				`INSERT INTO transcript_capture_jobs(id,agent_id,session_key,session_id,harness,transcript,source_identity,captured_at,created_at,updated_at,status,attempts,max_attempts,lifecycle_token,lease_token,lease_generation,lease_expires_at) VALUES ('upload','agent-a','${key}','${key}','codex','','upload:test','${capturedAt}','${capturedAt}','${capturedAt}','processing',5,5,'life','token',1,'9999-01-01T00:00:00.000Z')`,
			);
			for (let attempt = 0; attempt < 2; attempt++) {
				const written = await writeCanonicalTranscriptFromSnapshot({
					basePath: dir,
					agentId: "agent-a",
					harness: "codex",
					sessionKey: key,
					sessionId: key,
					transcript: text,
					capturedAt,
					transcriptPath: "signet-upload:test",
					replaceSourceSnapshot: true,
					captureJob: uploadGeneration(key, null),
					projection: {
						writeSession: false,
						endedAt: null,
						capturedAt,
						preserveExistingContent: false,
						fromStoredContent: false,
						index: false,
					},
				});
				expect(
					await upsertSessionTranscriptAsync(key, written?.covered ?? "", "codex", null, "agent-a", capturedAt),
				).toBe(true);
			}
			await exec(
				`UPDATE transcript_capture_jobs SET status = '${status}', lease_token = NULL, lease_expires_at = NULL WHERE id = 'upload'`,
			);
			await runTranscriptCaptureOnce(getDbAccessor(), dir);
			const count = (content: string) => content.split(said).length - 1;
			const [stored] = await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare(
						`SELECT ${transcriptTextSql("t")} AS content, turn_storage, (SELECT COUNT(*) FROM transcript_capture_jobs WHERE source_identity LIKE 'live-turns:%') AS waiting FROM session_transcripts t WHERE session_key = ?`,
					)
					.all<{ content: string; turn_storage: number; waiting: number }>(key),
			);
			expect(stored?.turn_storage).toBe(storage === "text" ? 0 : 1);
			expect({ stored: count(stored?.content ?? ""), waiting: stored?.waiting }).toEqual({
				stored: copies,
				waiting: left,
			});
			expect(count(readFileSync(canonicalTranscriptPath(dir, "codex"), "utf8"))).toBe(copies);
		});

	it("stores a queued live turn itself when the upload does not write its session", async () => {
		const project = "/tmp/scratch";
		const key = "scratch-upload";
		const live = (userMessage: string) =>
			enqueueLivePromptCapture({
				author: { userId: null, credential: "local" },
				basePath: dir,
				agentId: "agent-a",
				harness: "codex",
				sessionKey: key,
				project,
				userMessage,
			});
		await live("start");
		await runTranscriptCaptureOnce(getDbAccessor(), dir);
		const capturedAt = new Date().toISOString();
		await Bun.sleep(2);
		await live("queued");
		await getDbAccessor().withWriteTxAsync((db) =>
			db.exec(
				`INSERT INTO transcript_capture_jobs(id,agent_id,session_key,session_id,harness,transcript,source_identity,captured_at,created_at,updated_at,status,project,lifecycle_token,lease_token,lease_generation,lease_expires_at) VALUES ('upload','agent-a','${key}','${key}','codex','','upload:test','${capturedAt}','${capturedAt}','${capturedAt}','processing','${project}','life','token',1,'9999-01-01T00:00:00.000Z')`,
			),
		);
		await writeCanonicalTranscriptFromSnapshot({
			basePath: dir,
			agentId: "agent-a",
			harness: "codex",
			sessionKey: key,
			sessionId: key,
			project,
			transcript: "User: start\nUser: queued\nAssistant: done",
			capturedAt,
			transcriptPath: "signet-upload:test",
			replaceSourceSnapshot: true,
			captureJob: uploadGeneration(key, project),
		});
		await runTranscriptCaptureOnce(getDbAccessor(), dir);
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare(`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE session_key = ?`)
					.get(key),
			),
		).toEqual({ content: "User: start\nUser: queued" });
	});

	it("stores the turns of a capture whose completion fails for good", async () => {
		const key = "completion-fails";
		const path = join(sources, `${key}.jsonl`);
		writeFileSync(path, jsonlTranscript([["user", "Keep this evidence."]]));
		const at = new Date().toISOString();
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "agent-a",
			harness: "pi",
			sessionKey: key,
			sessionId: key,
			project: null,
			transcript: "",
			transcriptPath: path,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: at,
			endedAt: at,
		});
		await getDbAccessor().withWriteTxAsync((db) =>
			db.exec(
				"UPDATE transcript_capture_jobs SET max_attempts = 1; CREATE TRIGGER refuse_completion BEFORE UPDATE OF status ON transcript_capture_jobs WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'completion refused'); END",
			),
		);
		await runTranscriptCaptureOnce(getDbAccessor(), dir);
		expect(capturedJob(id ?? "")).toMatchObject({
			status: "dead",
			error: expect.stringContaining("completion refused"),
		});
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare(
						`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE turn_storage = 1 AND session_key = ?`,
					)
					.all(key),
			),
		).toEqual([{ content: "User: Keep this evidence." }]);
	});

	it("stores a snapshot before its copies once an attempt has failed", async () => {
		const key = "copies-fail";
		const path = join(sources, `${key}.jsonl`);
		writeFileSync(path, jsonlTranscript([["user", "Keep this evidence."]]));
		const at = new Date().toISOString();
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "agent-a",
			harness: "pi",
			sessionKey: key,
			sessionId: key,
			project: null,
			transcript: "",
			transcriptPath: path,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: at,
			endedAt: at,
		});
		const exec = (sql: string) => getDbAccessor().withWriteTxAsync((db) => db.exec(sql));
		const stored = () =>
			getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare(
						`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE turn_storage = 1 AND session_key = ?`,
					)
					.all(key),
			);
		const seen: unknown[] = [];
		const scan = spyOn(skillScans, "recordSkillsFromContent").mockImplementation(async () => {
			seen.push(await stored());
			throw new Error("copy failed");
		});
		try {
			await exec(
				"CREATE TRIGGER refuse_turns BEFORE INSERT ON session_transcript_turns BEGIN SELECT RAISE(ABORT, 'owner lost'); END",
			);
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
			expect(await stored()).toEqual([]);
			await exec("DROP TRIGGER refuse_turns");
			await exec("UPDATE transcript_capture_jobs SET updated_at = '2020-01-01', next_attempt_at = NULL");
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		} finally {
			scan.mockRestore();
		}
		expect(seen).toEqual([[], [{ content: "User: Keep this evidence." }]]);
		expect(capturedJob(id ?? "")).toMatchObject({ status: "failed", attempts: 2 });
		await exec("UPDATE transcript_capture_jobs SET updated_at = '2020-01-01', next_attempt_at = NULL");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(capturedJob(id ?? "")).toMatchObject({ status: "completed", attempts: 3 });
		expect(await stored()).toEqual([{ content: "User: Keep this evidence." }]);
	});

	it("completes a job when deletion is admitted between canonical commit and skill scan", async () => {
		const key = "deleted-before-skill-scan";
		const path = join(sources, `${key}.jsonl`);
		const raw = [
			{ type: "user", sessionId: key, message: { role: "user", content: "Preserve this evidence." } },
			{
				type: "assistant",
				sessionId: key,
				message: {
					role: "assistant",
					content: [{ type: "tool_use", name: "Skill", id: "deleted-tool", input: { skill: "web-search" } }],
				},
			},
			{
				type: "user",
				sessionId: key,
				message: { role: "user", content: [{ type: "tool_result", tool_use_id: "deleted-tool", is_error: false }] },
			},
		]
			.map((row) => JSON.stringify(row))
			.join("\n");
		writeFileSync(path, raw);
		const at = new Date().toISOString();
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "agent-a",
			harness: "claude-code",
			sessionKey: key,
			sessionId: key,
			project: null,
			transcript: "",
			transcriptPath: path,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: at,
			endedAt: at,
		});
		const scan = skillScans.recordSkillsFromContent;
		const deletion = spyOn(skillScans, "recordSkillsFromContent").mockImplementation(
			async (args: Parameters<typeof scan>[0]): Promise<void> => {
				expect(readFileSync(canonicalTranscriptPath(dir, "claude-code"), "utf8")).toContain("Preserve this evidence.");
				await getDbAccessor().withWriteTxAsync((db) =>
					db
						.prepare(
							"INSERT INTO session_transcript_deletions(agent_id,session_key,watermark,phase,blocked) VALUES ('agent-a',?,?,'files',1)",
						)
						.run(key, at),
				);
				await scan(args);
			},
		);
		const warn = spyOn(logger, "warn");
		try {
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
			expect(
				await getDbAccessor().withReadDbAsync((db) =>
					db.prepare("SELECT status,attempts,error FROM transcript_capture_jobs WHERE id = ?").get(id),
				),
			).toEqual({ status: "completed", attempts: 1, error: null });
			expect(
				await getDbAccessor().withReadDbAsync((db) =>
					db.prepare("SELECT 1 FROM session_transcripts WHERE agent_id = 'agent-a' AND session_key = ?").all(key),
				),
			).toEqual([]);
			expect(await getDbAccessor().withReadDbAsync((db) => transcriptPlaces(db, "Preserve this evidence"))).toEqual([]);
			expect(
				await getDbAccessor().withReadDbAsync((db) =>
					db.prepare("SELECT id FROM skill_invocations WHERE agent_id = 'agent-a' AND session_id = ?").all(key),
				),
			).toEqual([]);
			expect(warn.mock.calls).toContainEqual([
				"skills",
				"Transcript skill scan skipped",
				{ agentId: "agent-a", sessionKey: key, path, reason: "session_deleted" },
			]);
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(false);
		} finally {
			deletion.mockRestore();
			warn.mockRestore();
		}
	});

	it.skipIf(process.platform === "win32")(
		"does not queue stored content when admission fails transiently",
		async () => {
			const jsonlPath = join(sources, "transient-admission.jsonl");
			writeFileSync(jsonlPath, `${jsonlTranscript([["user", "transient content"]])}\n`, "utf8");
			const other = mkdtempSync(join(tmpdir(), "signet-transcript-capture-other-"));
			const layout = join(other, "workspace-layout.json");
			writeFileSync(layout, JSON.stringify({ version: 2 }));
			chmodSync(layout, 0o000);
			try {
				if (attempt(() => readFileSync(layout)) !== undefined) return;
				await upsertSessionTranscriptAsync(
					"transient-session",
					"User: stored copy\nAssistant: stored answer",
					"pi",
					"/repo",
					"agent-a",
					"2026-06-20T10:00:00.000Z",
					getDbAccessor(),
				);
				await expect(
					enqueueTranscriptCaptureJob(getDbAccessor(), {
						agentId: "agent-a",
						harness: "pi",
						sessionKey: "transient-session",
						sessionId: "transient-session",
						project: "/repo",
						transcript: "",
						transcriptPath: jsonlPath,
						basePath: dir,
						workspaceRoots: [dir, other],
						capturedAt: "2026-06-20T10:00:00.000Z",
						endedAt: "2026-06-20T10:00:00.000Z",
					}),
				).rejects.toThrow("EACCES");
				const jobs = getDbAccessor().withReadDb((db) =>
					db.prepare("SELECT COUNT(*) AS n FROM transcript_capture_jobs").get(),
				);
				expect(jobs).toEqual({ n: 0 });
			} finally {
				chmodSync(layout, 0o600);
				rmSync(other, { recursive: true, force: true });
			}
		},
	);

	it("completes capture when the optional skill scan is oversized", async () => {
		const key = "skip-oversized";
		const path = join(sources, `${key}.jsonl`);
		const lines = [
			JSON.stringify({ type: "user", sessionId: key, message: { role: "user", content: "Preserve this evidence." } }),
		];
		lines.push(JSON.stringify({ padding: "x".repeat(CLIENT_TRANSCRIPT_MAX_BYTES) }));
		writeFileSync(path, lines.join("\n"));
		const at = new Date().toISOString();
		const id = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: "agent-a",
			harness: "claude-code",
			sessionKey: key,
			sessionId: key,
			project: null,
			transcript: "",
			transcriptPath: path,
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: at,
			endedAt: at,
		});
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT status,attempts,error FROM transcript_capture_jobs WHERE id = ?").get(id),
			),
		).toEqual({ status: "completed", attempts: 1, error: null });
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare(
						`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE agent_id = 'agent-a' AND session_key = ?`,
					)
					.get(key),
			),
		).toEqual({ content: "User: Preserve this evidence." });
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT id FROM skill_invocations WHERE agent_id = 'agent-a'").all(),
			),
		).toEqual([]);
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(false);
	}, 30_000);

	it.each([
		["final", 1, false],
		["turn", 1, false],
		["turn", 1, true],
		["final", 1, true],
	] as const)("records skills from a %s hook upload after its canonical commit", async (boundary, expected, retry) => {
		const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
		const sessionKey = `skill-upload-${boundary}`;
		const line = (type: string, content: unknown, second: number) =>
			JSON.stringify({
				type,
				sessionId: sessionKey,
				timestamp: `2026-01-01T00:00:0${second}.000Z`,
				cwd: "/repo",
				message: { role: type, content },
			});
		const raw = `${[
			line("user", "Search the web for the amber telescope.", 0),
			line("assistant", [{ type: "tool_use", name: "Skill", id: "toolu_upload", input: { skill: "web-search" } }], 1),
			line("user", [{ type: "tool_result", tool_use_id: "toolu_upload", is_error: false, content: "done" }], 2),
		].join("\n")}\n`;
		const size = Buffer.byteLength(raw);
		const upload = {
			kind: "hook" as const,
			agentId: "agent-a",
			fileId: crypto.randomUUID(),
			principalId: "alice",
			credentialKind: "connector_key",
			credentialId: "key-a",
			harness: "claude-code",
			sessionKey,
		};
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				"INSERT OR IGNORE INTO agents (id, name, created_at, updated_at) VALUES (?, ?, datetime('now'), datetime('now'))",
			).run(upload.agentId, upload.agentId);
			db.prepare(
				"INSERT INTO hook_transcript_uploads (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,boundary,base_offset,base_sha256,upload_size,upload_offset,storage_state,reserved_bytes) VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?,'sealed',?)",
			).run(
				upload.fileId,
				upload.agentId,
				upload.principalId,
				upload.credentialKind,
				upload.credentialId,
				upload.harness,
				sessionKey,
				digest(raw),
				boundary,
				digest(""),
				size,
				size,
				size,
			);
			db.prepare("UPDATE source_import_capacity SET reserved_bytes = reserved_bytes + ? WHERE id = 1").run(size);
			db.prepare(
				"INSERT INTO hook_transcript_chunks (agent_id,file_id,generation,byte_offset,checksum,content) VALUES (?,?,0,0,?,?)",
			).run(upload.agentId, upload.fileId, digest(raw), Buffer.from(raw));
		});
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				"INSERT INTO entities(id,name,canonical_name,entity_type,agent_id,mentions,created_at,updated_at) VALUES ('web-skill','web-search','web-search','skill',?,0,'2026','2026')",
			).run(upload.agentId);
			db.prepare(
				"INSERT INTO skill_meta(entity_id,agent_id,source,installed_at,fs_path) VALUES ('web-skill',?,'signet','2026','/skills/web-search')",
			).run(upload.agentId);
		});
		const at = new Date().toISOString();
		await enqueueTranscriptCaptureJob(getDbAccessor(), {
			agentId: upload.agentId,
			harness: upload.harness,
			sessionKey,
			sessionId: sessionKey,
			project: "/repo",
			transcript: "",
			basePath: dir,
			workspaceRoots: [dir],
			capturedAt: at,
			endedAt: boundary === "final" ? at : null,
			upload,
			uploadBytes: size,
			expectedSourceSha256: digest(raw),
		});
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare(
						"SELECT lifecycle_token,ended_at FROM transcript_capture_jobs WHERE agent_id = ? AND session_key = ?",
					)
					.get(upload.agentId, sessionKey),
			),
		).toEqual({
			lifecycle_token: expect.stringMatching(/^[a-f0-9-]{36}$/),
			ended_at: boundary === "final" ? at : null,
		});
		if (retry) {
			await getDbAccessor().withWriteTxAsync((db) =>
				db.exec(
					"CREATE TRIGGER fail_skill BEFORE INSERT ON skill_invocations BEGIN SELECT RAISE(ABORT, 'skill write failed'); END",
				),
			);
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
			expect(await getTranscriptCaptureStatus(getDbAccessor(), upload.agentId)).toMatchObject({
				completed: 0,
				failed: 1,
			});
			const canonical = canonicalTranscriptPath(dir, "claude-code");
			const before = readFileSync(canonical, "utf8");
			const stored = await getDbAccessor().withReadDbAsync((db) =>
				db
					.prepare(
						`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE agent_id = ? AND session_key = ?`,
					)
					.get(upload.agentId, sessionKey),
			);
			await getDbAccessor().withWriteTxAsync((db) => {
				db.exec("DROP TRIGGER fail_skill");
				db.prepare("UPDATE transcript_capture_jobs SET next_attempt_at = '2020-01-01' WHERE agent_id = ?").run(
					upload.agentId,
				);
			});
			expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
			expect(await getTranscriptCaptureStatus(getDbAccessor(), upload.agentId)).toMatchObject({
				completed: 1,
				failed: 0,
			});
			expect(readFileSync(canonical, "utf8")).toBe(before);
			expect(
				await getDbAccessor().withReadDbAsync((db) =>
					db
						.prepare(
							`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE agent_id = ? AND session_key = ?`,
						)
						.get(upload.agentId, sessionKey),
				),
			).toEqual(stored);
		}
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(!retry);
		const rows = await getDbAccessor().withReadDbAsync((db) =>
			db.prepare("SELECT skill_name, session_id, tool_use_id FROM skill_invocations WHERE agent_id = ?").all("agent-a"),
		);
		expect(rows).toEqual(
			Array.from({ length: expected }, () => ({
				skill_name: "web-search",
				session_id: sessionKey,
				tool_use_id: "toolu_upload",
			})),
		);
		if (boundary !== "final" || retry) return;
		const path = join(sources, "local-skills.jsonl");
		writeFileSync(path, raw.replaceAll("toolu_upload", "toolu_local").replaceAll(sessionKey, `session:${sessionKey}`));
		await recordSkillsFromTranscript({
			transcriptPath: path,
			agentsDir: [dir],
			agentId: upload.agentId,
			harness: upload.harness,
			expectedSessionId: sessionKey,
		});
		const control = {
			skillName: "web-search",
			agentId: upload.agentId,
			source: "api" as const,
			latencyMs: 0,
			success: true,
			sessionId: sessionKey,
			origin: "api",
			createdAt: "2020-01-01T00:00:00.000Z",
		};
		await reportSkillInvocation(control);
		await reportSkillInvocation({
			...control,
			source: "agent",
			origin: "scan",
			sessionId: "other-session",
			harness: upload.harness,
			toolUseId: "other-tool",
		});
		await getDbAccessor().withWriteTxAsync((db) =>
			db
				.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES ('other-agent','other-agent','2026','2026')")
				.run(),
		);
		await reportSkillInvocation({
			...control,
			source: "agent",
			origin: "scan",
			agentId: "other-agent",
			harness: upload.harness,
			toolUseId: "other-agent-tool",
		});
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT use_count FROM skill_meta WHERE entity_id = 'web-skill'").get(),
			),
		).toEqual({ use_count: 4 });
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const compute = contentClient.computeContent;
		let admitted = 0;
		const gate = spyOn(contentClient, "computeContent").mockImplementation(
			async <Request extends ContentComputeRequest>(
				request: Request,
				signal?: AbortSignal,
			): Promise<ContentComputeResult<Request>> => {
				const result = await compute(request, signal);
				if (request.op === "skills" || request.op === "skills-content") {
					if (++admitted === 2) entered.resolve();
					await release.promise;
				}
				return result;
			},
		);
		writeFileSync(path, raw.replaceAll("toolu_upload", "late-local").replaceAll("2026-01-01", "2027-01-01"));
		const late = Promise.all([
			recordSkillsFromTranscript({
				transcriptPath: path,
				agentsDir: [dir],
				agentId: upload.agentId,
				harness: upload.harness,
				expectedSessionId: sessionKey,
			}),
			recordSkillsFromContent({
				raw: raw.replaceAll("toolu_upload", "late-upload").replaceAll("2026-01-01", "2027-01-01"),
				size,
				source: "upload",
				agentId: upload.agentId,
				harness: upload.harness,
				expectedSessionId: sessionKey,
			}),
		]);
		const input = {
			agentId: upload.agentId,
			sessionKey,
			hard: true,
			changedBy: "test",
			principal: { kind: "local" } as const,
		};
		try {
			await Promise.race([
				entered.promise,
				late.then(() => {
					throw new Error("scans settled before entry");
				}),
				Bun.sleep(2_000).then(() => {
					throw new Error("scan entry timed out");
				}),
			]);
			expect(admitted).toBe(2);
			let deletion = await deleteSessionTranscript(input);
			for (let pass = 0; deletion.status === "pending" && pass < 30; pass++)
				deletion = await deleteSessionTranscript(input);
			expect(deletion.status).toBe("complete");
			await updateTranscriptLifecycle({ agentId: upload.agentId, sessionKey, action: "start" });
			release.resolve();
			await late;
		} finally {
			release.resolve();
			try {
				await Promise.allSettled([late]);
			} finally {
				gate.mockRestore();
			}
		}
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT agent_id,session_id,origin FROM skill_invocations ORDER BY agent_id,session_id").all(),
			),
		).toEqual([
			{ agent_id: upload.agentId, session_id: "other-session", origin: "scan" },
			{ agent_id: upload.agentId, session_id: sessionKey, origin: "api" },
			{ agent_id: "other-agent", session_id: sessionKey, origin: "scan" },
		]);
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT use_count,last_used_at FROM skill_meta WHERE entity_id = 'web-skill'").get(),
			),
		).toEqual({ use_count: 2, last_used_at: control.createdAt });
	});
});
