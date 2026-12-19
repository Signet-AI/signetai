import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { openConnection } from "@signet/core-binding";

import type { Connection as Database } from "@signet/core-binding";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor } from "../../db/owner/accessor";
import { logger } from "../../runtime/logging/logger.js";
import { CLIENT_TRANSCRIPT_MAX_BYTES } from "./client-file";
import { recordSkillsFromTranscript, scheduleTranscriptSkillScan } from "./skill-transcript-scan";
import * as contentClient from "../content/client";
import type { ContentComputeRequest, ContentComputeResult } from "../content/compute";
const FIXTURE_JSONL = [
	JSON.stringify({
		sessionId: "sess-scan-1",
		timestamp: "2024-01-01T00:00:00.000Z",
		cwd: "/test",
		message: { content: [{ type: "tool_use", name: "Skill", id: "toolu_AAA", input: { skill: "web-search" } }] },
	}),
	JSON.stringify({
		sessionId: "sess-scan-1",
		timestamp: "2024-01-01T00:00:01.000Z",
		cwd: "/test",
		message: { content: [{ type: "tool_result", tool_use_id: "toolu_AAA", is_error: false }] },
	}),
	JSON.stringify({
		sessionId: "sess-scan-1",
		timestamp: "2024-01-01T00:00:02.000Z",
		cwd: "/test",
		message: { content: [{ type: "tool_use", name: "Skill", id: "toolu_BBB", input: { skill: "tavily-cli" } }] },
	}),
	JSON.stringify({
		sessionId: "sess-scan-1",
		timestamp: "2024-01-01T00:00:03.000Z",
		cwd: "/test",
		message: { content: [{ type: "tool_result", tool_use_id: "toolu_BBB", is_error: false }] },
	}),
	JSON.stringify({
		sessionId: "sess-scan-1",
		timestamp: "2024-01-01T00:00:04.000Z",
		cwd: "/test",
		message: { content: [{ type: "tool_use", name: "Skill", id: "toolu_CCC", input: { skill: "web-search" } }] },
	}),
].join("\n");

describe("recordSkillsFromTranscript", () => {
	let db: Database;
	let dbPath: string;
	let fixturePath: string;
	let agentsDir: string;

	beforeEach(async () => {
		dbPath = join(tmpdir(), `signet-transcript-scan-${crypto.randomUUID()}.db`);
		const epoch = await initTestDbAccessor(dbPath);
		db = openConnection(dbPath, {
			networkFilesystem: false,
			lock: "external",
			joinEpoch: epoch,
			now: new Date().toISOString(),
		});

		agentsDir = join(tmpdir(), `signet-agents-${crypto.randomUUID()}`);
		mkdirSync(join(agentsDir, "memory"), { recursive: true });
		fixturePath = join(tmpdir(), `transcript-fixture-${crypto.randomUUID()}.jsonl`);
		writeFileSync(fixturePath, FIXTURE_JSONL);
	});

	afterEach(async () => {
		db.close();
		await closeDbAccessor();
		rmSync(dbPath, { force: true });
		rmSync(fixturePath, { force: true });
		rmSync(agentsDir, { recursive: true, force: true });
	});

	it.each(["path", "content"])(
		"coalesces background %s requests into one running scan and one refresh",
		async (source) => {
			const first = Promise.withResolvers<void>();
			const second = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const compute = contentClient.computeContent;
			let calls = 0;
			let active = 0;
			let peak = 0;
			const gate = spyOn(contentClient, "computeContent").mockImplementation(
				async <Request extends ContentComputeRequest>(
					request: Request,
					signal?: AbortSignal,
				): Promise<ContentComputeResult<Request>> => {
					if (request.op !== "skills" && request.op !== "skills-content") return compute(request, signal);
					calls++;
					active++;
					peak = Math.max(peak, active);
					first.resolve();
					await release.promise;
					try {
						return await compute(request, signal);
					} finally {
						active--;
						if (calls >= 2) second.resolve();
					}
				},
			);
			const args = {
				...(source === "path"
					? { transcriptPath: fixturePath, agentsDir: [agentsDir] }
					: { raw: FIXTURE_JSONL, size: Buffer.byteLength(FIXTURE_JSONL), source: "inline:pre-compaction" }),
				harness: "claude-code",
				agentId: "default",
				expectedSessionId: "sess-scan-1",
			};
			try {
				scheduleTranscriptSkillScan(args);
				await first.promise;
				for (let i = 0; i < 40; i++) scheduleTranscriptSkillScan(args);
				await Bun.sleep(100);
				expect(calls).toBe(1);
				release.resolve();
				await second.promise;
				await Bun.sleep(100);
				expect(peak).toBe(1);
				expect(calls).toBe(2);
				expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get()).toEqual({ n: 2 });
			} finally {
				release.resolve();
				await Bun.sleep(300);
				gate.mockRestore();
			}
		},
	);

	it("keeps sessionless background scans of different transcripts apart", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const compute = contentClient.computeContent;
		const paths: string[] = [];
		const gate = spyOn(contentClient, "computeContent").mockImplementation(
			async <Request extends ContentComputeRequest>(
				request: Request,
				signal?: AbortSignal,
			): Promise<ContentComputeResult<Request>> => {
				if (request.op !== "skills") return compute(request, signal);
				paths.push(request.path);
				entered.resolve();
				await release.promise;
				return compute(request, signal);
			},
		);
		const others = [1, 2].map((n) => {
			const path = join(tmpdir(), `transcript-fixture-${crypto.randomUUID()}-${n}.jsonl`);
			writeFileSync(path, FIXTURE_JSONL);
			return path;
		});
		const scan = (transcriptPath: string): void =>
			scheduleTranscriptSkillScan({
				transcriptPath,
				agentsDir: [agentsDir],
				harness: "claude-code",
				agentId: "default",
			});
		try {
			scan(fixturePath);
			await entered.promise;
			for (const path of others) scan(path);
			release.resolve();
			for (let i = 0; i < 50 && paths.length < 3; i++) await Bun.sleep(20);
			expect([...paths].sort()).toEqual([fixturePath, ...others].sort());
		} finally {
			release.resolve();
			await Bun.sleep(300);
			gate.mockRestore();
			for (const path of others) rmSync(path, { force: true });
		}
	});

	it("bounds distinct background keys and warns on rejected refreshes", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const stop = new AbortController();
		const compute = contentClient.computeContent;
		let calls = 0;
		const gate = spyOn(contentClient, "computeContent").mockImplementation(
			async <Request extends ContentComputeRequest>(
				request: Request,
				signal?: AbortSignal,
			): Promise<ContentComputeResult<Request>> => {
				if (request.op === "skills") {
					calls++;
					entered.resolve();
					await release.promise;
					signal?.throwIfAborted();
				}
				return compute(request, signal);
			},
		);
		const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
		const args = {
			transcriptPath: fixturePath,
			agentsDir: [agentsDir],
			harness: "claude-code",
			agentId: "default",
			signal: stop.signal,
		};
		try {
			for (let i = 0; i < 80; i++) scheduleTranscriptSkillScan({ ...args, expectedSessionId: `burst-${i}` });
			await entered.promise;
			await Bun.sleep(100);
			expect(calls).toBe(1);
			expect(warn.mock.calls.filter((call) => call[1] === "Background transcript skill scan rejected")).toHaveLength(
				48,
			);
			scheduleTranscriptSkillScan({ ...args, expectedSessionId: "burst-0" });
			expect(warn.mock.calls.filter((call) => call[1] === "Background transcript skill scan rejected")).toHaveLength(
				48,
			);
			stop.abort();
			release.resolve();
			await Bun.sleep(300);
			scheduleTranscriptSkillScan({ ...args, signal: undefined, expectedSessionId: "sess-scan-1" });
			await Bun.sleep(500);
			expect(calls).toBe(2);
			expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get()).toEqual({ n: 2 });
		} finally {
			stop.abort();
			release.resolve();
			await Bun.sleep(300);
			gate.mockRestore();
			warn.mockRestore();
		}
	});

	it("fences a pending refresh at scheduling before deletion and reopening", async () => {
		writeFileSync(fixturePath, FIXTURE_JSONL.replaceAll(/"timestamp":"[^"]+",/g, ""));
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const compute = contentClient.computeContent;
		let calls = 0;
		const gate = spyOn(contentClient, "computeContent").mockImplementation(
			async <Request extends ContentComputeRequest>(
				request: Request,
				signal?: AbortSignal,
			): Promise<ContentComputeResult<Request>> => {
				if (request.op === "skills") {
					calls++;
					entered.resolve();
					await release.promise;
				}
				return compute(request, signal);
			},
		);
		const args = {
			transcriptPath: fixturePath,
			agentsDir: [agentsDir],
			harness: "claude-code",
			agentId: "default",
			expectedSessionId: "sess-scan-1",
		};
		try {
			scheduleTranscriptSkillScan(args);
			await entered.promise;
			scheduleTranscriptSkillScan(args);
			await Bun.sleep(10);
			const at = new Date().toISOString();
			db.prepare(
				"INSERT INTO session_transcript_deletions(agent_id,session_key,generation,watermark,blocked,ended,opened_at,phase) VALUES ('default','sess-scan-1',2,?,0,0,?,'complete')",
			).run(at, at);
			release.resolve();
			await Bun.sleep(500);
			expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get()).toEqual({ n: 0 });
			expect(calls).toBe(1);
			await Bun.sleep(5);
			scheduleTranscriptSkillScan(args);
			await Bun.sleep(500);
			expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get()).toEqual({ n: 2 });
		} finally {
			release.resolve();
			await Bun.sleep(300);
			gate.mockRestore();
		}
	});

	it("aborts a background scan and its pending refresh on shutdown", async () => {
		const entered = Promise.withResolvers<void>();
		const cancelled = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const shutdown = new AbortController();
		const compute = contentClient.computeContent;
		let calls = 0;
		const gate = spyOn(contentClient, "computeContent").mockImplementation(
			async <Request extends ContentComputeRequest>(
				request: Request,
				signal?: AbortSignal,
			): Promise<ContentComputeResult<Request>> => {
				if (request.op !== "skills") return compute(request, signal);
				calls++;
				entered.resolve();
				signal?.addEventListener("abort", () => cancelled.resolve(), { once: true });
				await Promise.race([cancelled.promise, release.promise]);
				signal?.throwIfAborted();
				return compute(request, signal);
			},
		);
		const args = {
			transcriptPath: fixturePath,
			agentsDir: [agentsDir],
			harness: "claude-code",
			agentId: "default",
			expectedSessionId: "sess-scan-1",
			signal: shutdown.signal,
		};
		try {
			scheduleTranscriptSkillScan(args);
			await entered.promise;
			scheduleTranscriptSkillScan(args);
			shutdown.abort(new Error("daemon shutdown"));
			expect(await Promise.race([cancelled.promise.then(() => true), Bun.sleep(250).then(() => false)])).toBe(true);
			await Bun.sleep(100);
			expect(calls).toBe(1);
			expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get()).toEqual({ n: 0 });
			scheduleTranscriptSkillScan(args);
			await Bun.sleep(100);
			expect(calls).toBe(1);
		} finally {
			release.resolve();
			await Bun.sleep(300);
			gate.mockRestore();
		}
	});

	it.each([undefined, "prefixed", "mixed"])(
		"does not restore undated %s records after deletion and reopen during parsing",
		async (form) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const compute = contentClient.computeContent;
			const gate = spyOn(contentClient, "computeContent").mockImplementation(
				async <Request extends ContentComputeRequest>(
					request: Request,
					signal?: AbortSignal,
				): Promise<ContentComputeResult<Request>> => {
					if (request.op === "skills") {
						entered.resolve();
						await release.promise;
					}
					return compute(request, signal);
				},
			);
			const raw = FIXTURE_JSONL.replaceAll(/"timestamp":"[^"]+",/g, "");
			writeFileSync(fixturePath, form === "prefixed" ? raw.replaceAll("sess-scan-1", "session:sess-scan-1") : raw);
			const scan = recordSkillsFromTranscript({
				transcriptPath: fixturePath,
				agentsDir: [agentsDir],
				harness: "claude-code",
				agentId: "default",
				expectedSessionId: form ? "session:sess-scan-1" : undefined,
			});
			try {
				await Promise.race([
					entered.promise,
					scan.then(() => {
						throw new Error("scan settled before entry");
					}),
					Bun.sleep(2_000).then(() => {
						throw new Error("scan entry timed out");
					}),
				]);
				await Bun.sleep(5);
				const at = new Date().toISOString();
				db.prepare(
					"INSERT INTO session_transcript_deletions(agent_id,session_key,generation,watermark,blocked,ended,opened_at,phase) VALUES ('default','sess-scan-1',2,?,0,0,?,'complete')",
				).run(at, at);
				release.resolve();
				await scan;
				expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get()).toEqual({ n: 0 });
			} finally {
				release.resolve();
				try {
					await Promise.allSettled([scan]);
				} finally {
					gate.mockRestore();
				}
			}
		},
	);

	it("inserts exactly 2 resolved invocations and skips the unresolved one", async () => {
		await recordSkillsFromTranscript({
			transcriptPath: fixturePath,
			agentsDir: [agentsDir],
			harness: "claude-code",
			agentId: "default",
			expectedSessionId: "sess-scan-1",
			origin: "scan",
		});

		type Row = { source: string; origin: string; tool_use_id: string };
		const rows = db
			.prepare("SELECT source, origin, tool_use_id FROM skill_invocations WHERE source = 'agent'")
			.all() as Row[];

		expect(rows).toHaveLength(2);

		for (const row of rows) {
			expect(row.source).toBe("agent");
			expect(row.origin).toBe("scan");
			expect(row.tool_use_id).not.toBeNull();
		}

		const ids = rows.map((r) => r.tool_use_id);
		expect(ids).toContain("toolu_AAA");
		expect(ids).toContain("toolu_BBB");
		expect(ids).not.toContain("toolu_CCC");
	});

	it("rejects failed persistence and completes every invocation on retry", async () => {
		db.exec(
			"CREATE TRIGGER fail_first_invocation BEFORE INSERT ON skill_invocations WHEN NEW.tool_use_id = 'toolu_AAA' BEGIN SELECT RAISE(ABORT, 'database is locked'); END",
		);
		const scan = (): Promise<void> =>
			recordSkillsFromTranscript({
				transcriptPath: fixturePath,
				agentsDir: [agentsDir],
				harness: "claude-code",
				agentId: "default",
				expectedSessionId: "sess-scan-1",
				origin: "scan",
			});
		await expect(scan()).rejects.toThrow("database is locked");
		expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get()).toEqual({ n: 0 });
		db.exec("DROP TRIGGER fail_first_invocation");
		await scan();
		expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get()).toEqual({ n: 2 });
	});

	it("matches equivalent prefixed session keys", async () => {
		await recordSkillsFromTranscript({
			transcriptPath: fixturePath,
			agentsDir: [agentsDir],
			harness: "claude-code",
			agentId: "default",
			expectedSessionId: "session:sess-scan-1",
		});
		expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get()).toEqual({ n: 2 });
	});

	it("skips records from transcripts that do not match the expected session", async () => {
		await recordSkillsFromTranscript({
			transcriptPath: fixturePath,
			agentsDir: [agentsDir],
			harness: "claude-code",
			agentId: "default",
			origin: "scan",
			expectedSessionId: "different-session",
		});

		const { n } = db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get() as { n: number };
		expect(n).toBe(0);
	});

	it("skips records missing session ids when a session is expected", async () => {
		const missingSessionPath = join(tmpdir(), `transcript-missing-session-${crypto.randomUUID()}.jsonl`);
		try {
			writeFileSync(
				missingSessionPath,
				[
					JSON.stringify({
						timestamp: "2024-01-01T00:00:00.000Z",
						message: {
							content: [
								{ type: "tool_use", name: "Skill", id: "toolu_missing_session", input: { skill: "web-search" } },
							],
						},
					}),
					JSON.stringify({
						timestamp: "2024-01-01T00:00:01.000Z",
						message: { content: [{ type: "tool_result", tool_use_id: "toolu_missing_session", is_error: false }] },
					}),
				].join("\n"),
			);
			await recordSkillsFromTranscript({
				transcriptPath: missingSessionPath,
				agentsDir: [agentsDir],
				harness: "claude-code",
				agentId: "default",
				origin: "scan",
				expectedSessionId: "sess-scan-1",
			});

			const { n } = db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get() as { n: number };
			expect(n).toBe(0);
		} finally {
			rmSync(missingSessionPath, { force: true });
		}
	});

	it("skips non-file transcript paths", async () => {
		const dirPath = join(tmpdir(), `transcript-dir-${crypto.randomUUID()}.jsonl`);
		mkdirSync(dirPath);
		try {
			await recordSkillsFromTranscript({
				transcriptPath: dirPath,
				agentsDir: [agentsDir],
				harness: "claude-code",
				agentId: "default",
				expectedSessionId: "sess-scan-1",
				origin: "scan",
			});
			const { n } = db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get() as { n: number };
			expect(n).toBe(0);
		} finally {
			rmSync(dirPath, { recursive: true, force: true });
		}
	});

	it("completes an oversized capture-job scan without retrying", async () => {
		const oversizedPath = join(tmpdir(), `transcript-oversized-${crypto.randomUUID()}.jsonl`);
		try {
			writeFileSync(oversizedPath, "");
			truncateSync(oversizedPath, CLIENT_TRANSCRIPT_MAX_BYTES + 1);
			const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
			try {
				await recordSkillsFromTranscript({
					transcriptPath: oversizedPath,
					agentsDir: [agentsDir],
					captureJob: {
						id: "oversized-job",
						lifecycleToken: crypto.randomUUID(),
						sourceSha256: "sha",
						sourceSizeBytes: null,
						sourceMtimeMs: null,
					},
					harness: "claude-code",
					agentId: "default",
					expectedSessionId: "sess-scan-1",
					origin: "scan",
				});
				expect(warn).toHaveBeenCalledWith(
					"skills",
					"Transcript scan skipped for oversized file",
					expect.objectContaining({ path: oversizedPath, maxSize: CLIENT_TRANSCRIPT_MAX_BYTES }),
				);
			} finally {
				warn.mockRestore();
			}
			const { n } = db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get() as { n: number };
			expect(n).toBe(0);
		} finally {
			rmSync(oversizedPath, { force: true });
		}
	});

	it("skips a missing file and writes skills when the file is restored", async () => {
		const scan = (): Promise<void> =>
			recordSkillsFromTranscript({
				transcriptPath: fixturePath,
				agentsDir: [agentsDir],
				harness: "claude-code",
				agentId: "default",
				expectedSessionId: "sess-scan-1",
			});
		rmSync(fixturePath);
		await expect(scan()).resolves.toBeUndefined();
		expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get()).toEqual({ n: 0 });
		writeFileSync(fixturePath, FIXTURE_JSONL);
		await expect(scan()).resolves.toBeUndefined();
		expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get()).toEqual({ n: 2 });
	});

	it("scans a large transcript without blocking the event loop", async () => {
		const largePath = join(tmpdir(), `transcript-large-${crypto.randomUUID()}.jsonl`);
		writeFileSync(largePath, `${FIXTURE_JSONL}\n${"<\n".repeat(4 * 1024 * 1024)}`);
		let worst = 0;
		let last = performance.now();
		const timer = setInterval(() => {
			const now = performance.now();
			worst = Math.max(worst, now - last);
			last = now;
		}, 5);
		try {
			await recordSkillsFromTranscript({
				transcriptPath: largePath,
				agentsDir: [agentsDir],
				harness: "claude-code",
				agentId: "default",
				expectedSessionId: "sess-scan-1",
				origin: "scan",
			});
			await Bun.sleep(20);
		} finally {
			clearInterval(timer);
			rmSync(largePath, { force: true });
		}
		expect(worst).toBeLessThan(200);
		const { n } = db.prepare("SELECT COUNT(*) AS n FROM skill_invocations WHERE source = 'agent'").get() as {
			n: number;
		};
		expect(n).toBe(2);
	});

	it("retries a failed later batch without losing or double-counting records", async () => {
		const raw = Array.from({ length: 70 }, (_, index) => FIXTURE_JSONL.replaceAll("toolu_", `tool-${index}-`)).join(
			"\n",
		);
		writeFileSync(fixturePath, raw);
		db.exec(
			"CREATE TRIGGER fail_later BEFORE INSERT ON skill_invocations WHEN NEW.tool_use_id = 'tool-40-AAA' BEGIN SELECT RAISE(ABORT, 'later batch failed'); END",
		);
		const scan = (): Promise<void> =>
			recordSkillsFromTranscript({
				transcriptPath: fixturePath,
				agentsDir: [agentsDir],
				harness: "claude-code",
				agentId: "default",
				expectedSessionId: "sess-scan-1",
			});
		await expect(scan()).rejects.toThrow("later batch failed");
		expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get()).toEqual({ n: 64 });
		db.exec("DROP TRIGGER fail_later");
		await scan();
		expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get()).toEqual({ n: 140 });
	});
	it("rejects an already cancelled scan without writing", async () => {
		const stop = new AbortController();
		stop.abort(new Error("capture cancelled"));
		await expect(
			recordSkillsFromTranscript({
				transcriptPath: fixturePath,
				agentsDir: [agentsDir],
				harness: "claude-code",
				agentId: "default",
				expectedSessionId: "sess-scan-1",
				signal: stop.signal,
			}),
		).rejects.toThrow("capture cancelled");
		expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get()).toEqual({ n: 0 });
	});
	it("deduplicates on second scan: row count stays 2", async () => {
		await recordSkillsFromTranscript({
			transcriptPath: fixturePath,
			agentsDir: [agentsDir],
			harness: "claude-code",
			agentId: "default",
			expectedSessionId: "sess-scan-1",
			origin: "scan",
		});
		await recordSkillsFromTranscript({
			transcriptPath: fixturePath,
			agentsDir: [agentsDir],
			harness: "claude-code",
			agentId: "default",
			expectedSessionId: "sess-scan-1",
			origin: "scan",
		});

		const { n } = db.prepare("SELECT COUNT(*) AS n FROM skill_invocations WHERE source = 'agent'").get() as {
			n: number;
		};
		expect(n).toBe(2);
	});

	it("skips a .txt transcript and records nothing", async () => {
		const txtPath = join(tmpdir(), `transcript-fixture-${crypto.randomUUID()}.txt`);
		try {
			writeFileSync(txtPath, FIXTURE_JSONL);
			await recordSkillsFromTranscript({
				transcriptPath: txtPath,
				agentsDir: [agentsDir],
				harness: "claude-code",
				agentId: "default",
				origin: "scan",
			});
			const { n } = db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get() as { n: number };
			expect(n).toBe(0);
		} finally {
			rmSync(txtPath, { force: true });
		}
	});

	it("ends a background scan of a refused file without a failure warning or retry", async () => {
		const txtPath = join(tmpdir(), `transcript-fixture-${crypto.randomUUID()}.txt`);
		writeFileSync(txtPath, FIXTURE_JSONL);
		const compute = contentClient.computeContent;
		let calls = 0;
		const gate = spyOn(contentClient, "computeContent").mockImplementation(
			async <Request extends ContentComputeRequest>(
				request: Request,
				signal?: AbortSignal,
			): Promise<ContentComputeResult<Request>> => {
				if (request.op === "skills") calls++;
				return compute(request, signal);
			},
		);
		const warn = spyOn(logger, "warn");
		try {
			scheduleTranscriptSkillScan({
				transcriptPath: txtPath,
				agentsDir: [agentsDir],
				harness: "claude-code",
				agentId: "default",
				expectedSessionId: "sess-scan-1",
			});
			for (let i = 0; i < 100 && calls === 0; i++) await Bun.sleep(10);
			await Bun.sleep(200);
			expect(calls).toBe(1);
			expect(warn).not.toHaveBeenCalled();
			expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get()).toEqual({ n: 0 });
		} finally {
			warn.mockRestore();
			gate.mockRestore();
			rmSync(txtPath, { force: true });
		}
	});

	it("skips a transcript inside the workspace private dirs", async () => {
		const privatePath = join(agentsDir, "memory", "transcript.jsonl");
		writeFileSync(privatePath, FIXTURE_JSONL);
		await recordSkillsFromTranscript({
			transcriptPath: privatePath,
			agentsDir: [agentsDir],
			harness: "claude-code",
			agentId: "default",
			origin: "scan",
		});
		const { n } = db.prepare("SELECT COUNT(*) AS n FROM skill_invocations").get() as { n: number };
		expect(n).toBe(0);
	});
});
