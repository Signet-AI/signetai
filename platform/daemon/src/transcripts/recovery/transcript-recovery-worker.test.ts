import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { DbOwnerDiedError } from "../../db/owner/client";
import { deriveSessionEndFallbackId } from "./session-end";
import { logger } from "../../runtime/logging/logger";
import { registerNativeAssets } from "../../runtime/update/native-runtime-assets";
import { markSessionTranscriptCompleted, upsertSessionTranscript } from "../store/session-transcripts";
import { enqueueTranscriptCaptureJob, runTranscriptCaptureOnce } from "../capture/worker";
import { normalizeSessionTranscript } from "../store/normalization";
import { transcriptTextSql } from "../store/transcript-reader";
import {
	runTranscriptRecoveryScan,
	parseTranscriptRecoveryResult,
	startTranscriptRecoveryWorker,
} from "./transcript-recovery-worker";

let dir = "";
let nativeDir = "";
let claudeRoot = "";
let codexRoot = "";
let previousSignetPath: string | undefined;
let previousRecoveryHoldFile: string | undefined;

function writeSettled(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
	const settled = new Date(Date.now() - 120_000);
	utimesSync(path, settled, settled);
}

async function readPid(path: string): Promise<number> {
	for (let attempt = 0; attempt < 1000; attempt++) {
		const pid = existsSync(path) ? Number(readFileSync(path, "utf8")) : 0;
		if (pid > 0) return pid;
		await Bun.sleep(5);
	}
	throw new Error(`No process id was written to ${path}`);
}

async function finishedChildScan(worker: { readonly childPid: number | null }, counterPath: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		if (existsSync(counterPath) && worker.childPid === null) return;
		await Bun.sleep(5);
	}
	throw new Error(`No recovery child scan finished and wrote ${counterPath}`);
}

async function exited(pid: number): Promise<boolean> {
	for (let attempt = 0; attempt < 200; attempt++) {
		try {
			process.kill(pid, 0);
		} catch {
			return true;
		}
		await Bun.sleep(5);
	}
	return false;
}

async function scan(nowMs = Date.now()) {
	return runTranscriptRecoveryScan(getDbAccessor(), dir, "agent-a", {
		roots: { claudeCode: claudeRoot, codex: codexRoot },
		nowMs,
	});
}

describe("transcript recovery worker", () => {
	it("parses a buffered child result after the child has closed", () => {
		const result = {
			discovered: 1,
			examined: 1,
			enqueued: 1,
			deduplicated: 0,
			skippedRecent: 0,
			skippedOversized: 0,
			skippedUnchanged: 0,
			skippedInvalid: 0,
		};
		expect(parseTranscriptRecoveryResult(`logger output\n${JSON.stringify({ type: "result", result })}\n`)).toEqual(
			result,
		);
	});

	beforeEach(async () => {
		previousSignetPath = process.env.SIGNET_PATH;
		previousRecoveryHoldFile = process.env.SIGNET_TRANSCRIPT_RECOVERY_TEST_HOLD_FILE;
		dir = realpathSync(mkdtempSync(join(tmpdir(), "signet-transcript-recovery-")));
		nativeDir = realpathSync(mkdtempSync(join(tmpdir(), "signet-transcript-recovery-native-")));
		claudeRoot = join(nativeDir, "claude", "projects");
		codexRoot = join(nativeDir, "codex", "sessions");
		process.env.SIGNET_PATH = dir;
		await initTestDbAccessor(join(dir, "memory", "memories.db"));
	});

	afterEach(async () => {
		await closeDbAccessor();
		if (previousSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
		else process.env.SIGNET_PATH = previousSignetPath;
		if (previousRecoveryHoldFile === undefined)
			Reflect.deleteProperty(process.env, "SIGNET_TRANSCRIPT_RECOVERY_TEST_HOLD_FILE");
		else process.env.SIGNET_TRANSCRIPT_RECOVERY_TEST_HOLD_FILE = previousRecoveryHoldFile;
		rmSync(dir, { recursive: true, force: true });
		rmSync(nativeDir, { recursive: true, force: true });
	});

	it("recovers Claude Code and Codex logs through the canonical capture pipeline", async () => {
		const claudePath = join(claudeRoot, "-repo", "claude-session.jsonl");
		writeSettled(
			claudePath,
			[
				JSON.stringify({
					sessionId: "claude-session",
					timestamp: "2026-07-20T10:00:00.000Z",
					cwd: "/repo/claude",
					message: { role: "user", content: "recover claude" },
				}),
				JSON.stringify({
					sessionId: "claude-session",
					timestamp: "2026-07-20T10:01:00.000Z",
					cwd: "/repo/claude",
					message: { role: "assistant", content: "claude recovered" },
				}),
			].join("\n"),
		);
		const codexPath = join(
			codexRoot,
			"2026",
			"07",
			"20",
			"rollout-2026-07-20T10-00-00-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jsonl",
		);
		writeSettled(
			codexPath,
			[
				JSON.stringify({
					timestamp: "2026-07-20T10:00:00.000Z",
					type: "session_meta",
					payload: {
						id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
						timestamp: "2026-07-20T10:00:00.000Z",
						cwd: "/repo/codex",
					},
				}),
				JSON.stringify({
					type: "event_msg",
					payload: { type: "user_message", message: "recover codex" },
				}),
				JSON.stringify({
					type: "item.completed",
					item: { type: "agent_message", text: "codex recovered" },
				}),
			].join("\n"),
		);

		const first = await scan();
		expect(first.enqueued).toBe(2);
		expect(first.discovered).toBe(2);
		const jobs = getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					`SELECT harness, session_key, project, transcript_path
					 FROM transcript_capture_jobs
					 ORDER BY harness`,
				)
				.all(),
		) as Array<Record<string, unknown>>;
		expect(jobs).toEqual([
			{
				harness: "claude-code",
				session_key: "claude-session",
				project: "/repo/claude",
				transcript_path: claudePath,
			},
			{
				harness: "codex",
				session_key: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
				project: "/repo/codex",
				transcript_path: codexPath,
			},
		]);
		const claudeRaw = readFileSync(claudePath, "utf8");
		const codexRaw = readFileSync(codexPath, "utf8");
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(false);
		expect(existsSync(join(dir, "memory", "claude-code", "transcripts", "transcript.jsonl"))).toBe(true);
		const transcriptRows = (await getDbAccessor().withReadDbAsync((db) =>
			db
				.prepare(
					"SELECT source_path FROM memory_artifacts WHERE agent_id = ? AND source_kind = 'transcript' ORDER BY source_path",
				)
				.all("agent-a"),
		)) as Array<{ source_path: string }>;
		expect(transcriptRows).toHaveLength(2);
		expect(transcriptRows[0]?.source_path).toStartWith("memory/claude-code/transcripts/transcript.jsonl#");
		expect(transcriptRows[1]?.source_path).toStartWith("memory/codex/transcripts/transcript.jsonl#");
		expect(readFileSync(claudePath, "utf8")).toBe(claudeRaw);
		expect(readFileSync(codexPath, "utf8")).toBe(codexRaw);

		const second = await scan();
		expect(second.enqueued).toBe(0);
		expect(second.skippedUnchanged).toBe(2);
		expect(
			getDbAccessor().withReadDb((db) => db.prepare("SELECT COUNT(*) AS count FROM transcript_recovery_files").get()),
		).toEqual({ count: 2 });
	});

	it("skips Claude Code subagent transcripts, which carry their parent's session id", async () => {
		const sessionDir = join(claudeRoot, "-repo", "parent-session");
		const parentPath = join(claudeRoot, "-repo", "parent-session.jsonl");
		writeSettled(
			parentPath,
			JSON.stringify({ sessionId: "parent-session", message: { role: "user", content: "parent question" } }),
		);
		writeSettled(
			join(sessionDir, "subagents", "agent-a1.jsonl"),
			JSON.stringify({
				sessionId: "parent-session",
				agentId: "a1",
				isSidechain: true,
				message: { role: "user", content: "subagent prompt" },
			}),
		);
		writeSettled(
			join(sessionDir, "subagents", "workflows", "wf_1", "journal.jsonl"),
			JSON.stringify({ type: "workflow", step: 1 }),
		);
		writeSettled(
			join(claudeRoot, "-repo", "sidechain-elsewhere.jsonl"),
			JSON.stringify({
				sessionId: "parent-session",
				isSidechain: true,
				message: { role: "user", content: "sidechain outside a subagents directory" },
			}),
		);

		const result = await scan();
		expect(result.discovered).toBe(2);
		expect(result.enqueued).toBe(1);
		expect(result.skippedInvalid).toBe(1);
		expect(
			getDbAccessor().withReadDb((db) =>
				db.prepare("SELECT session_key, transcript_path FROM transcript_capture_jobs").all(),
			),
		).toEqual([{ session_key: "parent-session", transcript_path: parentPath }]);
	});

	it("deduplicates the same snapshot when hook and recovery timestamps differ", async () => {
		const path = join(claudeRoot, "-repo", "same-session.jsonl");
		const raw = [
			JSON.stringify({
				sessionId: "same-session",
				timestamp: "2026-07-20T10:00:00.000Z",
				cwd: "/repo",
				message: { role: "user", content: "same snapshot" },
			}),
			JSON.stringify({
				sessionId: "same-session",
				message: { role: "assistant", content: "same response" },
			}),
		].join("\n");
		writeSettled(path, raw);
		const transcript = normalizeSessionTranscript("claude-code", raw);
		const sessionId = await deriveSessionEndFallbackId("same-session", path, transcript);
		const hookJob = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "claude-code",
			sessionKey: "same-session",
			sessionId,
			project: "/repo",
			transcript,
			rawTranscript: raw,
			transcriptPath: path,
			capturedAt: "2026-07-20T12:00:00.000Z",
			endedAt: "2026-07-20T12:00:00.000Z",
		});
		const retryJob = await enqueueTranscriptCaptureJob(getDbAccessor(), {
			basePath: dir,
			workspaceRoots: [dir],
			agentId: "agent-a",
			harness: "claude-code",
			sessionKey: "same-session",
			sessionId,
			project: "/repo",
			transcript,
			rawTranscript: raw,
			transcriptPath: path,
			capturedAt: "2026-07-20T12:05:00.000Z",
			endedAt: "2026-07-20T12:05:00.000Z",
		});
		expect(retryJob).toBe(hookJob);

		const result = await scan();
		expect(result.enqueued).toBe(0);
		expect(result.deduplicated).toBe(1);
		expect(
			getDbAccessor().withReadDb((db) => db.prepare("SELECT COUNT(*) AS count FROM transcript_capture_jobs").get()),
		).toEqual({ count: 1 });
	});

	it("canonicalizes symlinked recovery paths before generation deduplication", async () => {
		const actualPath = join(nativeDir, "external", "session.jsonl");
		const symlinkPath = join(claudeRoot, "-repo", "session.jsonl");
		writeSettled(
			actualPath,
			JSON.stringify({
				sessionId: "symlinked-session",
				message: { role: "user", content: "canonical path" },
			}),
		);
		mkdirSync(dirname(symlinkPath), { recursive: true });
		symlinkSync(actualPath, symlinkPath);

		const first = await scan();
		expect(first.enqueued).toBe(1);
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT transcript_path FROM transcript_capture_jobs").get(),
			),
		).toEqual({ transcript_path: actualPath });

		const second = await scan();
		expect(second.enqueued).toBe(0);
		expect(second.skippedUnchanged).toBe(1);
	});

	it("refuses a transcript inside any current workspace root before queueing", async () => {
		const currentRoot = realpathSync(mkdtempSync(join(tmpdir(), "signet-transcript-recovery-current-")));
		try {
			const actualPath = join(currentRoot, "elsewhere", "session.jsonl");
			const symlinkPath = join(claudeRoot, "-repo", "session.jsonl");
			writeSettled(
				actualPath,
				JSON.stringify({ sessionId: "inside-current", message: { role: "user", content: "workspace file" } }),
			);
			mkdirSync(dirname(symlinkPath), { recursive: true });
			symlinkSync(actualPath, symlinkPath);

			const result = await runTranscriptRecoveryScan(getDbAccessor(), dir, "agent-a", {
				roots: { claudeCode: claudeRoot, codex: codexRoot },
				nowMs: Date.now(),
				workspaceRoots: () => [dir, currentRoot],
			});

			expect(result.enqueued).toBe(0);
			expect(
				getDbAccessor().withReadDb((db) => db.prepare("SELECT COUNT(*) AS count FROM transcript_capture_jobs").get()),
			).toEqual({ count: 0 });
		} finally {
			rmSync(currentRoot, { recursive: true, force: true });
		}
	});

	it("deduplicates multiple recovery aliases for one canonical source", async () => {
		const actualPath = join(nativeDir, "external", "aliased-session.jsonl");
		const firstAlias = join(claudeRoot, "-repo", "first.jsonl");
		const secondAlias = join(claudeRoot, "-repo", "second.jsonl");
		writeSettled(
			actualPath,
			JSON.stringify({
				sessionId: "aliased-session",
				message: { role: "user", content: "one source" },
			}),
		);
		mkdirSync(dirname(firstAlias), { recursive: true });
		symlinkSync(actualPath, firstAlias);
		symlinkSync(actualPath, secondAlias);

		const result = await scan();
		expect(result.discovered).toBe(1);
		expect(result.examined).toBe(1);
		expect(result.enqueued).toBe(1);
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT COUNT(*) AS count FROM transcript_capture_jobs").get(),
			),
		).toEqual({ count: 1 });
	});

	it("revalidates same-stat recovery sources after a frontier cycle", async () => {
		const path = join(claudeRoot, "-repo", "same-stat.jsonl");
		const firstLine = JSON.stringify({
			sessionId: "same-stat-session",
			message: { role: "user", content: "first" },
		});
		const secondLine = JSON.stringify({ message: { role: "assistant", content: "later" } });
		const initial = `${firstLine}${" ".repeat(secondLine.length + 1)}`;
		const replacement = `${firstLine}\n${secondLine}`;
		expect(Buffer.byteLength(initial)).toBe(Buffer.byteLength(replacement));
		writeSettled(path, initial);

		expect((await scan()).enqueued).toBe(1);
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		const originalStat = statSync(path);
		writeFileSync(path, replacement);
		utimesSync(path, originalStat.atime, originalStat.mtime);

		const deferred = await scan();
		const revalidated = await scan();
		expect(deferred.skippedUnchanged).toBe(1);
		expect(revalidated.deduplicated).toBe(1);
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(readFileSync(join(dir, "memory", "claude-code", "transcripts", "transcript.jsonl"), "utf8")).toContain(
			'"content":"later"',
		);
	});

	it("does not replace a completed canonical transcript with a legacy snapshot", async () => {
		const path = join(claudeRoot, "-repo", "completed-session.jsonl");
		writeSettled(
			path,
			JSON.stringify({
				sessionId: "completed-session",
				message: { role: "user", content: "legacy partial snapshot" },
			}),
		);
		upsertSessionTranscript(
			"completed-session",
			"canonical complete transcript",
			"claude-code",
			"/repo",
			"agent-a",
			"2099-01-01T00:00:00.000Z",
		);
		expect(markSessionTranscriptCompleted("completed-session", "agent-a", "2099-01-01T00:00:00.000Z")).toBe(true);

		const result = await scan();
		expect(result.enqueued).toBe(1);
		expect(result.deduplicated).toBe(0);
		const row = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						`SELECT ${transcriptTextSql("t")} AS content, completed_at FROM session_transcripts t WHERE agent_id = ? AND session_key = ?`,
					)
					.get("agent-a", "completed-session") as { content: string; completed_at: string | null } | null,
		);
		expect(row).toEqual({ content: "canonical complete transcript", completed_at: "2099-01-01T00:00:00.000Z" });
	});

	it("merges later settled growth into a completed recovery snapshot", async () => {
		const path = join(claudeRoot, "-repo", "growing-session.jsonl");
		const firstLine = JSON.stringify({
			sessionId: "growing-session",
			message: { role: "user", content: "first settled line" },
		});
		const secondLine = JSON.stringify({ message: { role: "assistant", content: "later settled line" } });
		writeSettled(path, firstLine);

		expect((await scan()).enqueued).toBe(1);
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		writeSettled(path, `${firstLine}\n${secondLine}`);

		const result = await scan();
		expect(result.enqueued).toBe(1);
		expect(result.deduplicated).toBe(0);
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		expect(
			getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare(
							`SELECT ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE agent_id = ? AND session_key = ?`,
						)
						.get("agent-a", "growing-session") as { content: string },
			),
		).toEqual({ content: "User: first settled line\nAssistant: later settled line" });
	});

	it("preserves an incomplete canonical transcript when recovery is partial", async () => {
		const path = join(claudeRoot, "-repo", "partial-session.jsonl");
		writeSettled(
			path,
			JSON.stringify({
				sessionId: "partial-session",
				message: { role: "user", content: "legacy partial snapshot" },
			}),
		);
		upsertSessionTranscript(
			"partial-session",
			"canonical transcript that must survive",
			"claude-code",
			"/repo",
			"agent-a",
			"2099-01-01T00:00:00.000Z",
		);

		const result = await scan();
		expect(result.enqueued).toBe(1);
		expect(await runTranscriptCaptureOnce(getDbAccessor(), dir)).toBe(true);
		const row = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						`SELECT ${transcriptTextSql("t")} AS content, completed_at FROM session_transcripts t WHERE agent_id = ? AND session_key = ?`,
					)
					.get("agent-a", "partial-session") as { content: string; completed_at: string | null } | null,
		);
		expect(row).not.toBeNull();
		if (!row) throw new Error("expected retained transcript");
		expect(row.content).toContain("canonical transcript that must survive");
		expect(row.content).toContain("legacy partial snapshot");
		expect(row.completed_at).not.toBeNull();
	});

	it("keeps recovery fingerprints and capture jobs agent-scoped", async () => {
		const path = join(claudeRoot, "-repo", "shared-native-session.jsonl");
		writeSettled(
			path,
			JSON.stringify({
				sessionId: "shared-native-session",
				timestamp: "2026-07-20T10:00:00.000Z",
				cwd: "/repo",
				message: { role: "user", content: "agent-scoped recovery" },
			}),
		);

		expect((await scan()).enqueued).toBe(1);
		expect(
			(
				await runTranscriptRecoveryScan(getDbAccessor(), dir, "agent-b", {
					roots: { claudeCode: claudeRoot, codex: codexRoot },
				})
			).enqueued,
		).toBe(1);
		expect(
			getDbAccessor().withReadDb((db) =>
				db
					.prepare(
						`SELECT agent_id, COUNT(*) AS count
						 FROM transcript_capture_jobs
						 GROUP BY agent_id
						 ORDER BY agent_id`,
					)
					.all(),
			),
		).toEqual([
			{ agent_id: "agent-a", count: 1 },
			{ agent_id: "agent-b", count: 1 },
		]);
	});

	it("does not read active or oversized logs", async () => {
		const recentPath = join(claudeRoot, "-repo", "recent.jsonl");
		mkdirSync(dirname(recentPath), { recursive: true });
		writeFileSync(
			recentPath,
			JSON.stringify({ sessionId: "recent", message: { role: "user", content: "still active" } }),
		);
		const largePath = join(codexRoot, "rollout-oversized.jsonl");
		writeSettled(
			largePath,
			JSON.stringify({
				type: "session_meta",
				payload: { id: "oversized", cwd: "/repo" },
			}).padEnd(2_000, "x"),
		);

		const result = await runTranscriptRecoveryScan(getDbAccessor(), dir, "agent-a", {
			roots: { claudeCode: claudeRoot, codex: codexRoot },
			maxBytes: 1_000,
		});
		expect(result.skippedRecent).toBe(1);
		expect(result.skippedOversized).toBe(1);
		expect(result.enqueued).toBe(0);
	});

	it("fingerprints settled empty logs so they do not starve later batches", async () => {
		const path = join(claudeRoot, "-repo", "empty.jsonl");
		writeSettled(path, "");

		const first = await scan();
		expect(first.skippedInvalid).toBe(1);
		const second = await scan();
		expect(second.skippedUnchanged).toBe(1);
		expect(second.examined).toBe(0);
	});

	it("bounds fingerprint preload to discovered files despite large history", async () => {
		const path = join(claudeRoot, "-repo", "bounded-history.jsonl");
		writeSettled(path, JSON.stringify({ sessionId: "bounded-history", message: { role: "user", content: "bounded" } }));
		expect((await scan()).enqueued).toBe(1);
		getDbAccessor().withWriteTx((db) => {
			const insert = db.prepare(
				`INSERT INTO transcript_recovery_files (
					agent_id, source_path, harness, size_bytes, mtime_ms, content_sha256, session_id, last_scanned_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			for (let index = 0; index < 5_000; index++) {
				insert.run(
					"agent-a",
					`/historical/${index}.jsonl`,
					"claude-code",
					1,
					1,
					`sha-${index}`,
					`session-${index}`,
					"2026-01-01",
				);
			}
		});
		const result = await scan();
		expect(result.skippedUnchanged).toBe(1);
		expect(result.examined).toBe(0);
	});
	it("resumes a bounded scan from its durable frontier", async () => {
		const firstPath = join(claudeRoot, "-repo", "a-frontier.jsonl");
		const secondPath = join(claudeRoot, "-repo", "b-frontier.jsonl");
		const makeLog = (sessionId: string, content: string) =>
			[
				JSON.stringify({
					sessionId,
					timestamp: "2026-07-20T10:00:00.000Z",
					cwd: "/repo",
					message: { role: "user", content },
				}),
				JSON.stringify({
					sessionId,
					timestamp: "2026-07-20T10:01:00.000Z",
					cwd: "/repo",
					message: { role: "assistant", content: `${content} response` },
				}),
			].join("\n");
		writeSettled(firstPath, makeLog("frontier-a", "frontier a"));
		writeSettled(secondPath, makeLog("frontier-b", "frontier b"));

		const bounded = () =>
			runTranscriptRecoveryScan(getDbAccessor(), dir, "agent-a", {
				roots: { claudeCode: claudeRoot, codex: codexRoot },
				maxFiles: 1,
			});
		const first = await bounded();
		expect(first.examined).toBe(1);
		expect(first.enqueued).toBe(1);
		const second = await bounded();
		expect(second.examined).toBe(1);
		expect(second.enqueued).toBe(1);

		const jobs = getDbAccessor().withReadDb((db) =>
			db.prepare("SELECT transcript_path FROM transcript_capture_jobs ORDER BY transcript_path").all(),
		) as Array<{ transcript_path: string }>;
		expect(jobs.map((job) => job.transcript_path)).toEqual([firstPath, secondPath]);
	});

	it("resumes after cancellation keeps the persisted frontier", async () => {
		const firstPath = join(claudeRoot, "-repo", "a-aborted.jsonl");
		const secondPath = join(claudeRoot, "-repo", "b-aborted.jsonl");
		const makeLog = (sessionId: string) =>
			JSON.stringify({
				sessionId,
				timestamp: "2026-07-20T10:00:00.000Z",
				cwd: "/repo",
				message: { role: "user", content: sessionId },
			});
		writeSettled(firstPath, makeLog("aborted-a"));
		writeSettled(secondPath, makeLog("aborted-b"));

		const cancellation = new AbortController();
		const realAccessor = getDbAccessor();
		let frontierSaves = 0;
		const interruptingAccessor = {
			...realAccessor,
			withWriteTxAsync: (
				fn: Parameters<typeof realAccessor.withWriteTxAsync>[0],
				options?: Parameters<typeof realAccessor.withWriteTxAsync>[1],
			) =>
				realAccessor.withWriteTxAsync(fn, options).then((value) => {
					if (options?.operation === "transcript-recovery.save-frontier" && ++frontierSaves === 1)
						cancellation.abort(new Error("cancel recovery after first cursor"));
					return value;
				}),
		} as import("../../db/owner/accessor").DbAccessor;
		await expect(
			runTranscriptRecoveryScan(interruptingAccessor, dir, "agent-a", {
				roots: { claudeCode: claudeRoot, codex: codexRoot },
				signal: cancellation.signal,
			}),
		).rejects.toThrow("cancel recovery after first cursor");

		const persisted = await realAccessor.withReadDbAsync((db) =>
			db
				.prepare("SELECT cursor_path FROM transcript_recovery_frontiers WHERE agent_id = ? AND harness = ?")
				.get("agent-a", "claude-code"),
		);
		expect(persisted).toEqual({ cursor_path: firstPath });
		const resumed = await scan();
		expect(resumed.enqueued).toBe(1);
		const jobs = realAccessor.withReadDb((db) =>
			db.prepare("SELECT transcript_path FROM transcript_capture_jobs ORDER BY transcript_path").all(),
		) as Array<{ transcript_path: string }>;
		expect(jobs.map((job) => job.transcript_path)).toEqual([firstPath, secondPath]);
	});

	it("propagates DB-owner death instead of converting it into recovery success", async () => {
		const ownerDiedAccessor = {
			withReadDbAsync: async () => {
				throw new DbOwnerDiedError();
			},
		} as unknown as import("../../db/owner/accessor").DbAccessor;
		await expect(
			runTranscriptRecoveryScan(ownerDiedAccessor, dir, "agent-a", {
				roots: { claudeCode: claudeRoot, codex: codexRoot },
				maxDiscoveredFiles: 1,
			}),
		).rejects.toBeInstanceOf(DbOwnerDiedError);
		const responsive = await scan();
		expect(responsive.enqueued).toBe(0);
	});
	it("cancels an in-flight scan without scheduling another pass", async () => {
		const handle = startTranscriptRecoveryWorker(getDbAccessor(), dir, "agent-a", {
			roots: { claudeCode: claudeRoot, codex: codexRoot },
			intervalMs: 60_000,
			execution: "child",
		});
		await handle.stop();
		expect(handle.running).toBe(false);
	});

	it("escalates to SIGKILL for a SIGTERM-resistant recovery target", async () => {
		const childPath = join(dir, "sigterm-resistant-child.js");
		const pidPath = join(dir, "sigterm-resistant-child.pid");
		writeFileSync(
			childPath,
			`require("node:fs").writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); process.on("SIGTERM", () => {}); setInterval(() => {}, 1_000);`,
		);
		const handle = startTranscriptRecoveryWorker(getDbAccessor(), dir, "agent-a", {
			roots: { claudeCode: claudeRoot, codex: codexRoot },
			intervalMs: 60_000,
			childPath,
		});
		const targetPid = await readPid(pidPath);
		await handle.stop();
		expect(handle.running).toBe(false);
		expect(await exited(targetPid)).toBe(true);
	}, 10_000);

	it("kills the recovery target when the supervisor is stopped right after starting it", async () => {
		const childPath = join(dir, "early-stop-child.js");
		const supervisorPath = join(dir, "early-stop-supervisor.js");
		const pidPath = join(dir, "early-stop-child.pid");
		const productionSupervisorPath = join(dirname(fileURLToPath(import.meta.url)), "transcript-recovery-supervisor.ts");
		writeFileSync(childPath, `process.on("SIGTERM", () => {}); setInterval(() => {}, 1_000);`);
		writeFileSync(
			supervisorPath,
			`const originalWrite = process.stdout.write.bind(process.stdout); process.stdout.write = (chunk) => { if (String(chunk).includes('"type":"started"')) { require("node:fs").writeFileSync(${JSON.stringify(pidPath)}, String(JSON.parse(String(chunk)).pid)); process.kill(process.pid, "SIGTERM"); } return originalWrite(chunk); }; require(${JSON.stringify(productionSupervisorPath)});`,
		);
		const handle = startTranscriptRecoveryWorker(getDbAccessor(), dir, "agent-a", {
			roots: { claudeCode: claudeRoot, codex: codexRoot },
			intervalMs: 60_000,
			childPath,
			supervisorPath,
		});
		const targetPid = await readPid(pidPath);
		try {
			await handle.stop();
			expect(await exited(targetPid)).toBe(true);
		} finally {
			try {
				process.kill(targetPid, "SIGKILL");
			} catch {}
		}
	}, 20_000);

	it("kills the recovery target when its PID handshake is delayed", async () => {
		const childPath = join(dir, "delayed-pid-child.js");
		const supervisorPath = join(dir, "delayed-pid-supervisor.js");
		const pidPath = join(dir, "delayed-pid-child.pid");
		const productionSupervisorPath = join(dirname(fileURLToPath(import.meta.url)), "transcript-recovery-supervisor.ts");
		writeFileSync(
			childPath,
			`require("node:fs").writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); process.on("SIGTERM", () => {}); setInterval(() => {}, 1_000);`,
		);
		writeFileSync(
			supervisorPath,
			`const realSupervisorPath = ${JSON.stringify(productionSupervisorPath)}; const originalWrite = process.stdout.write.bind(process.stdout); let delayedStarted = true; process.stdout.write = (chunk) => { if (delayedStarted && String(chunk).includes('"type":"started"')) { delayedStarted = false; setTimeout(() => originalWrite(chunk), 10_000); return true; } return originalWrite(chunk); }; require(realSupervisorPath);`,
		);
		const handle = startTranscriptRecoveryWorker(getDbAccessor(), dir, "agent-a", {
			roots: { claudeCode: claudeRoot, codex: codexRoot },
			intervalMs: 60_000,
			childPath,
			supervisorPath,
		});
		const targetPid = await readPid(pidPath);
		try {
			await handle.stop();
			expect(await exited(targetPid)).toBe(true);
		} finally {
			try {
				process.kill(targetPid, "SIGKILL");
			} catch {}
		}
	}, 20_000);

	it("accepts a result written immediately before the recovery child exits", async () => {
		const childPath = join(dir, "immediate-exit-child.js");
		const result = {
			discovered: 1,
			examined: 1,
			enqueued: 1,
			deduplicated: 0,
			skippedRecent: 0,
			skippedOversized: 0,
			skippedUnchanged: 0,
			skippedInvalid: 0,
		};
		writeFileSync(
			childPath,
			`process.stdout.write(${JSON.stringify(`${JSON.stringify({ type: "result", result })}\n`)}); process.exit(0);`,
		);
		const infoMessages: string[] = [];
		const warnMessages: string[] = [];
		const originalInfo = logger.info;
		const originalWarn = logger.warn;
		logger.info = ((category, message) => {
			infoMessages.push(`${category}:${message}`);
		}) as typeof logger.info;
		logger.warn = ((category, message) => {
			warnMessages.push(`${category}:${message}`);
		}) as typeof logger.warn;

		const handle = startTranscriptRecoveryWorker(getDbAccessor(), dir, "agent-a", {
			roots: { claudeCode: claudeRoot, codex: codexRoot },
			intervalMs: 60_000,
			childPath,
		});
		try {
			for (let attempt = 0; attempt < 1000; attempt++) {
				if (infoMessages.includes("transcripts:Transcript recovery scan complete")) break;
				await Bun.sleep(5);
			}
			expect(infoMessages).toContain("transcripts:Transcript recovery scan complete");
			expect(warnMessages).toEqual([]);
		} finally {
			await handle.stop();
			logger.info = originalInfo;
			logger.warn = originalWarn;
		}
	});

	it("does not reschedule after a successful child scan", async () => {
		const childPath = join(dir, "counted-child.js");
		const counterPath = join(dir, "child-runs.txt");
		const result = {
			discovered: 0,
			examined: 0,
			enqueued: 0,
			deduplicated: 0,
			skippedRecent: 0,
			skippedOversized: 0,
			skippedUnchanged: 0,
			skippedInvalid: 0,
		};
		writeFileSync(
			childPath,
			`require("node:fs").appendFileSync(${JSON.stringify(counterPath)}, "x"); process.stdout.write(${JSON.stringify(`${JSON.stringify({ type: "result", result })}\n`)}); process.exit(0);`,
		);
		const handle = startTranscriptRecoveryWorker(getDbAccessor(), dir, "agent-a", {
			roots: { claudeCode: claudeRoot, codex: codexRoot },
			intervalMs: 10,
			childPath,
		});
		try {
			await finishedChildScan(handle, counterPath);
			await Bun.sleep(100);
			expect(handle.childPid).toBeNull();
			expect(readFileSync(counterPath, "utf8")).toBe("x");
		} finally {
			await handle.stop();
		}
	});
	it("treats a clean exit without a protocol payload as a terminal success", async () => {
		const childPath = join(dir, "empty-success-child.js");
		const counterPath = join(dir, "empty-success-runs.txt");
		writeFileSync(
			childPath,
			`require("node:fs").appendFileSync(${JSON.stringify(counterPath)}, "x"); process.exit(0);`,
		);
		const warnings: string[] = [];
		const originalWarn = logger.warn;
		logger.warn = ((category, message) => {
			warnings.push(`${category}:${message}`);
		}) as typeof logger.warn;
		const handle = startTranscriptRecoveryWorker(getDbAccessor(), dir, "agent-a", {
			roots: { claudeCode: claudeRoot, codex: codexRoot },
			intervalMs: 10,
			childPath,
		});
		try {
			await finishedChildScan(handle, counterPath);
			await Bun.sleep(100);
			expect(warnings).toEqual([]);
			expect(handle.childPid).toBeNull();
			expect(readFileSync(counterPath, "utf8")).toBe("x");
		} finally {
			await handle.stop();
			logger.warn = originalWarn;
		}
	});
	it("cancels a scan waiting for DB admission", async () => {
		let admittedResolve!: () => void;
		const admitted = new Promise<void>((resolve) => {
			admittedResolve = resolve;
		});
		const queuedAccessor = {
			withReadDbAsync(_fn: unknown, options?: { readonly signal?: AbortSignal }): Promise<never> {
				admittedResolve();
				return new Promise((_, reject) => {
					options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
				});
			},
		} as unknown as import("../../db/owner/accessor").DbAccessor;
		const handle = startTranscriptRecoveryWorker(queuedAccessor, dir, "agent-a", {
			roots: { claudeCode: claudeRoot, codex: codexRoot },
			intervalMs: 60_000,
			execution: "in-process",
		});
		await admitted;
		await handle.stop();
		expect(handle.running).toBe(false);
	});

	it("does not clear a frontier when discovery is capped", async () => {
		const firstPath = join(claudeRoot, "-repo", "a-capped.jsonl");
		const secondPath = join(claudeRoot, "-repo", "b-capped.jsonl");
		const makeLog = (sessionId: string) => JSON.stringify({ sessionId, message: { role: "user", content: sessionId } });
		writeSettled(firstPath, makeLog("capped-a"));
		writeSettled(secondPath, makeLog("capped-b"));

		const result = await runTranscriptRecoveryScan(getDbAccessor(), dir, "agent-a", {
			roots: { claudeCode: claudeRoot, codex: codexRoot },
			maxDiscoveredFiles: 1,
			maxFiles: 10,
		});
		expect(result.discovered).toBe(1);
		const frontier = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare("SELECT cursor_path FROM transcript_recovery_frontiers WHERE agent_id = ? AND harness = ?")
					.get("agent-a", "claude-code") as { cursor_path?: string } | null,
		);
		expect(frontier?.cursor_path === firstPath || frontier?.cursor_path === secondPath).toBe(true);
	});

	it("keeps the parent responsive when the recovery child dies and resumes its durable frontier", async () => {
		const firstPath = join(claudeRoot, "-repo", "a-child-death.jsonl");
		const secondPath = join(claudeRoot, "-repo", "b-child-death.jsonl");
		const makeLog = (sessionId: string) => JSON.stringify({ sessionId, message: { role: "user", content: sessionId } });
		writeSettled(firstPath, makeLog("child-death-a"));
		writeSettled(secondPath, makeLog("child-death-b"));
		await runTranscriptRecoveryScan(getDbAccessor(), dir, "agent-a", {
			roots: { claudeCode: claudeRoot, codex: codexRoot },
			maxFiles: 1,
		});

		const holdFile = join(dir, "hold-recovery-child");
		writeFileSync(holdFile, "hold");
		process.env.SIGNET_TRANSCRIPT_RECOVERY_TEST_HOLD_FILE = holdFile;
		const killed = startTranscriptRecoveryWorker(getDbAccessor(), dir, "agent-a", {
			roots: { claudeCode: claudeRoot, codex: codexRoot },
			intervalMs: 60_000,
		});
		let childPid: number | null = null;
		for (let attempt = 0; attempt < 1000 && childPid === null; attempt++) {
			childPid = killed.childPid;
			if (childPid === null) await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(childPid).not.toBeNull();
		if (childPid !== null) process.kill(childPid, "SIGKILL");
		await killed.stop();

		rmSync(holdFile, { force: true });
		const resumed = startTranscriptRecoveryWorker(getDbAccessor(), dir, "agent-a", {
			roots: { claudeCode: claudeRoot, codex: codexRoot },
			intervalMs: 60_000,
		});
		const capturedPaths = () =>
			(
				getDbAccessor().withReadDb((db) =>
					db.prepare("SELECT transcript_path FROM transcript_capture_jobs ORDER BY transcript_path").all(),
				) as Array<{ transcript_path: string }>
			).map((job) => job.transcript_path);
		const deadline = Date.now() + 10_000;
		while (capturedPaths().length < 2 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		await resumed.stop();
		expect(capturedPaths()).toEqual([firstPath, secondPath]);
	}, 15_000);

	it("completes a scan through the real recovery child process", async () => {
		writeSettled(
			join(claudeRoot, "-repo", "real-child.jsonl"),
			JSON.stringify({ sessionId: "real-child", message: { role: "user", content: "real child" } }),
		);
		const infoMessages: string[] = [];
		const warnMessages: string[] = [];
		const originalInfo = logger.info;
		const originalWarn = logger.warn;
		logger.info = ((category, message) => {
			infoMessages.push(`${category}:${message}`);
		}) as typeof logger.info;
		logger.warn = ((category, message, data) => {
			warnMessages.push(`${category}:${message}:${JSON.stringify(data)}`);
		}) as typeof logger.warn;
		const handle = startTranscriptRecoveryWorker(getDbAccessor(), dir, "agent-a", {
			roots: { claudeCode: claudeRoot, codex: codexRoot },
			intervalMs: 60_000,
		});
		try {
			const deadline = Date.now() + 10_000;
			while (
				!infoMessages.includes("transcripts:Transcript recovery scan complete") &&
				warnMessages.length === 0 &&
				Date.now() < deadline
			) {
				await Bun.sleep(25);
			}
			expect(warnMessages).toEqual([]);
			expect(infoMessages).toContain("transcripts:Transcript recovery scan complete");
			expect(handle.childPid).toBeNull();
		} finally {
			await handle.stop();
			logger.info = originalInfo;
			logger.warn = originalWarn;
		}
	}, 15_000);

	it.skipIf(process.platform === "win32")(
		"completes a scan when the daemon is the compiled binary",
		async () => {
			writeSettled(
				join(claudeRoot, "-repo", "compiled-child.jsonl"),
				JSON.stringify({ sessionId: "compiled-child", message: { role: "user", content: "compiled child" } }),
			);
			const sourceDirectory = dirname(fileURLToPath(import.meta.url));
			const compiledBinary = join(dir, "compiled-signet.mjs");
			writeFileSync(
				compiledBinary,
				[
					`#!${process.execPath}`,
					"const role = process.env.SIGNET_TRANSCRIPT_RECOVERY_PROCESS;",
					'if (role === "supervisor") {',
					'\tObject.defineProperty(process, "execPath", { value: process.argv[1] });',
					`\tawait import(${JSON.stringify(join(sourceDirectory, "transcript-recovery-supervisor.ts"))});`,
					'} else if (role === "child") {',
					`\tawait import(${JSON.stringify(join(sourceDirectory, "transcript-recovery-child.ts"))});`,
					"} else {",
					'\tprocess.stderr.write("error: unknown command " + process.argv[2] + "\\n");',
					"\tprocess.exit(1);",
					"}",
				].join("\n"),
				{ mode: 0o755 },
			);
			const infoMessages: string[] = [];
			const warnMessages: string[] = [];
			const originalInfo = logger.info;
			const originalWarn = logger.warn;
			const originalExecPath = process.execPath;
			logger.info = ((category, message) => {
				infoMessages.push(`${category}:${message}`);
			}) as typeof logger.info;
			logger.warn = ((category, message, data) => {
				warnMessages.push(`${category}:${message}:${JSON.stringify(data)}`);
			}) as typeof logger.warn;
			registerNativeAssets({});
			Object.defineProperty(process, "execPath", { value: compiledBinary, configurable: true, writable: true });
			const handle = startTranscriptRecoveryWorker(getDbAccessor(), dir, "agent-a", {
				roots: { claudeCode: claudeRoot, codex: codexRoot },
				intervalMs: 60_000,
			});
			try {
				const deadline = Date.now() + 10_000;
				while (
					!infoMessages.includes("transcripts:Transcript recovery scan complete") &&
					warnMessages.length === 0 &&
					Date.now() < deadline
				) {
					await Bun.sleep(25);
				}
				expect(warnMessages).toEqual([]);
				expect(infoMessages).toContain("transcripts:Transcript recovery scan complete");
				expect(
					getDbAccessor().withReadDb((db) => db.prepare("SELECT session_key FROM transcript_capture_jobs").all()),
				).toEqual([{ session_key: "compiled-child" }]);
			} finally {
				await handle.stop();
				Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true, writable: true });
				globalThis.__SIGNET_NATIVE_RUNTIME_ASSETS__ = undefined;
				logger.info = originalInfo;
				logger.warn = originalWarn;
			}
		},
		15_000,
	);

	it("closes the recovery database when its daemon parent is killed", async () => {
		const databasePath = join(dir, "recovery-lock.db");
		const childPath = join(dir, "locking-recovery-child.ts");
		const harnessPath = join(dir, "recovery-parent-harness.ts");
		const childPidPath = join(dir, "locking-child.pid");
		const supervisorPidPath = join(dir, "recovery-supervisor.pid");
		writeFileSync(
			childPath,
			[
				'import { Database } from "bun:sqlite";',
				'import { writeFileSync } from "node:fs";',
				`const db = new Database(${JSON.stringify(databasePath)});`,
				'db.exec("CREATE TABLE IF NOT EXISTS lifecycle_lock (value INTEGER)");',
				'db.exec("BEGIN IMMEDIATE");',
				'db.prepare("INSERT INTO lifecycle_lock (value) VALUES (1)").run();',
				`writeFileSync(${JSON.stringify(childPidPath)}, String(process.pid));`,
				"setInterval(() => {}, 1_000);",
			].join("\n"),
		);
		const supervisorPath = join(dirname(fileURLToPath(import.meta.url)), "transcript-recovery-supervisor.ts");
		const supervisorLaunchPath = join(dir, "delayed-exit-recovery-supervisor.ts");
		writeFileSync(
			supervisorLaunchPath,
			[
				'process.on("exit", () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100));',
				`await import(${JSON.stringify(supervisorPath)});`,
			].join("\n"),
		);
		writeFileSync(
			harnessPath,
			[
				'import { spawn } from "node:child_process";',
				`const supervisor = spawn(process.execPath, [${JSON.stringify(supervisorLaunchPath)}], {`,
				`env: { ...process.env, SIGNET_TRANSCRIPT_RECOVERY_CHILD_PATH: ${JSON.stringify(childPath)} },`,
				'stdio: ["pipe", "ignore", "ignore"],',
				"});",
				`require("node:fs").writeFileSync(${JSON.stringify(supervisorPidPath)}, String(supervisor.pid));`,
				"setInterval(() => {}, 1_000);",
			].join("\n"),
		);
		const parent = spawn(process.execPath, [harnessPath], { stdio: "ignore" });
		try {
			const childPid = await readPid(childPidPath);
			const supervisorPid = await readPid(supervisorPidPath);
			parent.kill("SIGKILL");
			expect(await exited(childPid)).toBe(true);
			expect(await exited(supervisorPid)).toBe(true);
			const database = new Database(databasePath);
			try {
				database.exec("PRAGMA busy_timeout = 1000");
				database.exec("BEGIN IMMEDIATE");
				database.exec("ROLLBACK");
			} finally {
				database.close();
			}
		} finally {
			parent.kill("SIGKILL");
		}
	}, 15_000);
});
