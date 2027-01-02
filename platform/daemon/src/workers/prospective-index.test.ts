import { createMigrationDb } from "../../../core/binding/test/migrations/fixture.ts";

import { domainParentCall, type Connection as Database, openConnection } from "@signet/core-binding";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { compartmentFor } from "@signet/core";
import type { PipelineHintsConfig } from "@signet/core";
import { type MigrationDb, runMigrations } from "../../../core/binding/test/migrations/fixture.ts";
import { DbWriteQueueFullError, type DbAccessor, type ReadDb, type WriteDb } from "../db/owner/accessor";
import {
	createDbOwnerClient,
	type DbOwnerClient,
	type DbOwnerJobHandle,
	type DbOwnerSubmitOptions,
	DbOwnerDiedError,
} from "../db/owner/client";
import type { DbOwnerRequest } from "../db/owner/protocol";
import { DEFAULT_PIPELINE_V2 } from "../config/memory-config";
import { loadPipelineConfig } from "../config/memory-config";
import { generateHints, HINTS_WORKER_STOP_GRACE_MS, startHintsWorker } from "./prospective-index";
import type { LlmProvider } from "../inference/router/provider";

function makeAccessor(db: Database): DbAccessor {
	return {
		withWriteTx<T>(fn: (db: WriteDb) => T): T {
			db.exec("BEGIN IMMEDIATE");
			try {
				const result = fn(db as unknown as WriteDb);
				db.exec("COMMIT");
				return result;
			} catch (err) {
				db.exec("ROLLBACK");
				throw err;
			}
		},
		withWriteTxAsync<T>(fn: (db: WriteDb) => T): Promise<T> {
			return Promise.resolve().then(() => {
				db.exec("BEGIN IMMEDIATE");
				try {
					const result = fn(db as unknown as WriteDb);
					db.exec("COMMIT");
					return result;
				} catch (err) {
					db.exec("ROLLBACK");
					throw err;
				}
			});
		},
		withWriteDbAsync<T>(fn: (db: WriteDb) => T): Promise<T> {
			return Promise.resolve().then(() => fn(db as unknown as WriteDb));
		},
		withReadDb<T>(fn: (db: ReadDb) => T): T {
			return fn(db as unknown as ReadDb);
		},
		close() {
			db.close();
		},
	};
}

function seedHintJob(db: WriteDb, memoryId: string, content: string): void {
	const now = new Date().toISOString();
	db.prepare(`INSERT OR IGNORE INTO memory_jobs(id,memory_id,job_type,status,payload,attempts,max_attempts,created_at,updated_at)
	 VALUES(?,?,'prospective_index','pending',?,0,3,?,?)`).run(
		`fixture-job:${memoryId}`,
		memoryId,
		JSON.stringify({ memoryId, content }),
		now,
		now,
	);
}

function insertMemory(db: Database, id: string, content: string, agentId = "default"): void {
	const now = new Date().toISOString();
	db.prepare(
		`INSERT INTO memories
		 (id, type, content, agent_id, confidence, importance, created_at, updated_at,
		  updated_by, vector_clock, is_deleted, extraction_status)
		 VALUES (?, 'fact', ?, ?, 1.0, 0.5, ?, ?, 'test', '{}', 0, 'none')`,
	).run(id, content, agentId, now, now);
}

const HINTS_CFG: PipelineHintsConfig = {
	enabled: true,
	max: 5,
	timeout: 5000,
	maxTokens: 256,
	poll: 10,
};

function prioritizeJob(db: Database, memoryId: string): void {
	db.prepare("UPDATE memory_jobs SET created_at='2000-01-01T00:00:00.000Z' WHERE memory_id=?").run(memoryId);
}

function getHints(db: Database, memoryId: string): string[] {
	return (
		db.prepare("SELECT hint FROM memory_hints WHERE memory_id = ? ORDER BY hint").all(memoryId) as Array<{
			hint: string;
		}>
	).map((r) => r.hint);
}

function getHintsFts(db: Database, query: string): string[] {
	return (
		db
			.prepare(
				`SELECT h.memory_id
				 FROM memory_hints_fts f
				 JOIN memory_hints h ON h.rowid = f.rowid
				 WHERE memory_hints_fts MATCH ?`,
			)
			.all(query) as Array<{ memory_id: string }>
	).map((r) => r.memory_id);
}

function getJob(
	db: Database,
	memoryId: string,
):
	| {
			status: string;
			attempts: number;
			leased_at: string | null;
			lease_token: string | null;
			failed_at: string | null;
	  }
	| undefined {
	return db
		.prepare(
			`SELECT status, attempts, leased_at, lease_token, failed_at FROM memory_jobs
			 WHERE memory_id = ? AND job_type = 'prospective_index'`,
		)
		.get(memoryId) as
		| {
				status: string;
				attempts: number;
				leased_at: string | null;
				lease_token: string | null;
				failed_at: string | null;
		  }
		| undefined;
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Condition not met within ${timeoutMs}ms`);
}
function pipelineCfg(hints = HINTS_CFG) {
	return {
		...DEFAULT_PIPELINE_V2,
		shadowMode: false,
		mutationsFrozen: false,
		extraction: {
			...DEFAULT_PIPELINE_V2.extraction,
			provider: "ollama" as const,
			model: "test",
			timeout: 5000,
			minConfidence: 0.7,
		},
		worker: { ...DEFAULT_PIPELINE_V2.worker, pollMs: 10 },
		graph: { ...DEFAULT_PIPELINE_V2.graph, enabled: false, boostWeight: 0 },
		reranker: { ...DEFAULT_PIPELINE_V2.reranker, enabled: false },
		autonomous: {
			...DEFAULT_PIPELINE_V2.autonomous,
			enabled: false,
			frozen: false,
			allowUpdateDelete: false,
			maintenanceIntervalMs: 0,
			maintenanceMode: "observe" as const,
		},
		significance: { enabled: false, minTurns: 5, minEntityOverlap: 1, noveltyThreshold: 0.15 },
		hints,
	};
}
function cleanProvider(): LlmProvider {
	return {
		name: "mock-clean",
		async generate() {
			return [
				"Where does Caroline live now?",
				"When did Caroline move to Seattle?",
				"Who helped Caroline with the move?",
				"Tell me about Caroline's relocation",
				"Did Caroline leave Portland?",
			].join("\n");
		},
		async available() {
			return true;
		},
	};
}
function thinkingTagProvider(): LlmProvider {
	return {
		name: "mock-thinking-tags",
		async generate() {
			return [
				"<think>",
				"The user stored a fact about Caroline moving.",
				"I should generate diverse questions.",
				"Let me think about temporal, relational, and direct questions.",
				"</think>",
				"Where does Caroline live now?",
				"When did Caroline relocate from Portland?",
				"Tell me about Caroline's move to Seattle",
			].join("\n");
		},
		async available() {
			return true;
		},
	};
}
function cotNoiseProvider(): LlmProvider {
	return {
		name: "mock-cot-noise",
		async generate() {
			return [
				"We are given the fact about Caroline moving.",
				"Let's craft diverse questions:",
				"Make sure each is distinct.",
				"Where does Caroline live now?",
				"The third should be relational:",
				"Who is Caroline's roommate in Seattle?",
				"When did Caroline move to Seattle?",
				"Now for conversational cues:",
				"Tell me about Caroline's relocation from Portland",
			].join("\n");
		},
		async available() {
			return true;
		},
	};
}
function promptResidueProvider(): LlmProvider {
	return {
		name: "mock-prompt-residue",
		async generate() {
			return [
				"Who requested: Jake",
				"When: Apr 27",
				"However, the problem says: 5 diverse questions or cues",
				"But note: the fact says Jake requested this on Apr 27",
				"Alternatively, ask about the connection",
				"We need to be diverse and avoid repeating the same type.",
				"When did Jake switch the iMessage agent model from GLM 5.1 to gpt-5.5?",
				"What model did Jake request for the iMessage agent on Apr 27?",
			].join("\n");
		},
		async available() {
			return true;
		},
	};
}
function numberedProvider(): LlmProvider {
	return {
		name: "mock-numbered",
		async generate() {
			return [
				"1. Where does Caroline live?",
				"2) When did she move?",
				"3. Who helped with the move?",
				"- Tell me about Caroline's new city",
				"* Has Caroline settled in Seattle?",
			].join("\n");
		},
		async available() {
			return true;
		},
	};
}
function emptyProvider(): LlmProvider {
	return {
		name: "mock-empty",
		async generate() {
			return "";
		},
		async available() {
			return true;
		},
	};
}
function throwingProvider(): LlmProvider {
	return {
		name: "mock-throw",
		async generate() {
			throw new Error("Ollama timeout after 30000ms");
		},
		async available() {
			return false;
		},
	};
}

describe("prospective-index", () => {
	let db: Database;
	let accessor: DbAccessor;
	let owner: DbOwnerClient;
	let dir: string;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "signet-hints-worker-"));
		const dbPath = join(dir, "memory.db");
		const seed = createMigrationDb(dbPath);
		try {
			runMigrations(seed as unknown as MigrationDb);
		} finally {
			seed.close();
		}
		owner = createDbOwnerClient({ dbPath });
		await owner.initialize(dir);
		const joinEpoch = owner.health().coreEpoch;
		if (joinEpoch === undefined || joinEpoch === null) throw new Error("hint test owner has no epoch");
		db = openConnection(dbPath, {
			joinEpoch,
			lock: "external",
			networkFilesystem: false,
			now: new Date().toISOString(),
		});
		db.exec("PRAGMA foreign_keys = ON");
		accessor = makeAccessor(db);
	});

	afterEach(async () => {
		await owner.close();
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function faultOwner(
		fault: (operation: string) => Error | "commit-then-die" | "hang" | undefined,
	): Pick<DbOwnerClient, "submit"> {
		return {
			submit<Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions): DbOwnerJobHandle<Result> {
				const outcome = fault(options.operation);
				if (outcome instanceof Error) throw outcome;
				if (outcome === "hang")
					return { jobId: "hung", result: new Promise<Result>(() => undefined), cancel: () => undefined };
				const handle = owner.submit<Result>(request, options);
				if (outcome !== "commit-then-die") return handle;
				return {
					...handle,
					result: handle.result.then(() => {
						throw new DbOwnerDiedError();
					}),
				};
			},
		};
	}

	describe("generateHints", () => {
		it("requests the configured hints.maxTokens (#2365)", async () => {
			const requested: (number | undefined)[] = [];
			const provider = {
				...cleanProvider(),
				generate: async (prompt: string, opts?: { readonly maxTokens?: number }) => {
					requested.push(opts?.maxTokens);
					return cleanProvider().generate(prompt, opts);
				},
			};
			await generateHints(
				provider,
				"test",
				loadPipelineConfig({ memory: { pipelineV2: { hints: { maxTokens: 64 } } } }).hints,
			);
			expect(requested).toEqual([64]);
		});

		it("parses clean question-per-line output", async () => {
			const hints = await generateHints(cleanProvider(), "test", HINTS_CFG);
			expect(hints.length).toBe(5);
			expect(hints[0]).toBe("Where does Caroline live now?");
			expect(hints[4]).toBe("Did Caroline leave Portland?");
		});

		it("strips think tags and keeps only questions", async () => {
			const hints = await generateHints(thinkingTagProvider(), "test", HINTS_CFG);
			expect(hints.length).toBe(3);
			expect(hints).toContain("Where does Caroline live now?");
			expect(hints).toContain("Tell me about Caroline's move to Seattle");
			for (const h of hints) {
				expect(h).not.toContain("I should generate");
			}
		});

		it("filters chain-of-thought noise from mixed output", async () => {
			const hints = await generateHints(cotNoiseProvider(), "test", HINTS_CFG);
			expect(hints.length).toBe(4);
			expect(hints).toContain("Where does Caroline live now?");
			expect(hints).toContain("Who is Caroline's roommate in Seattle?");
			expect(hints).toContain("Tell me about Caroline's relocation from Portland");
			for (const h of hints) {
				expect(h).not.toContain("We are given");
				expect(h).not.toContain("Let's craft");
				expect(h).not.toContain("Make sure");
				expect(h).not.toContain("Now for");
			}
		});

		it("rejects prompt residue and generic label cues", async () => {
			const hints = await generateHints(
				promptResidueProvider(),
				"Jake switched the iMessage agent model from GLM 5.1 to gpt-5.5 on Apr 27.",
				HINTS_CFG,
			);

			expect(hints).toEqual([
				"When did Jake switch the iMessage agent model from GLM 5.1 to gpt-5.5?",
				"What model did Jake request for the iMessage agent on Apr 27?",
			]);
		});

		it("strips numbering and bullet prefixes", async () => {
			const hints = await generateHints(numberedProvider(), "test", HINTS_CFG);
			expect(hints.length).toBe(5);
			expect(hints[0]).toBe("Where does Caroline live?");
			expect(hints[1]).toBe("When did she move?");
			expect(hints[2]).toBe("Who helped with the move?");
			expect(hints[3]).toBe("Tell me about Caroline's new city");
			expect(hints[4]).toBe("Has Caroline settled in Seattle?");
		});

		it("returns empty array for empty LLM response", async () => {
			const hints = await generateHints(emptyProvider(), "test", HINTS_CFG);
			expect(hints).toEqual([]);
		});

		it("propagates provider errors", async () => {
			await expect(generateHints(throwingProvider(), "test", HINTS_CFG)).rejects.toThrow("Ollama timeout");
		});

		it("filters lines shorter than 11 characters", async () => {
			const provider: LlmProvider = {
				name: "mock-short",
				async generate() {
					return "Short?\nWhere does Caroline live now?";
				},
				async available() {
					return true;
				},
			};
			const hints = await generateHints(provider, "test", HINTS_CFG);
			expect(hints.length).toBe(1);
			expect(hints[0]).toBe("Where does Caroline live now?");
		});
	});

	describe("job.enqueueHints", () => {
		it("creates a pending prospective_index job", () => {
			const mid = crypto.randomUUID();
			insertMemory(db, mid, "test content");

			accessor.withWriteTx((wdb) => {
				const scope = { agentId: "default", project: null, compartmentId: null, sessionKey: null };
				expect(
					domainParentCall(
						wdb,
						"job.enqueueHints",
						{
							requestId: crypto.randomUUID(),
							now: new Date().toISOString(),
							deadlineMs: 3_000,
							actor: { kind: "principal", principal: { kind: "local" } },
							target: { kind: "agent", scope },
						},
						{ memory: { id: mid, version: 1 }, attemptCap: 3 },
					),
				).toMatchObject({ reused: false });
			});

			const job = getJob(db, mid);
			expect(job).toBeDefined();
			expect(job?.status).toBe("pending");
			expect(job?.attempts).toBe(0);
		});
	});

	describe("startHintsWorker", () => {
		it("leases prospective jobs in created order", async () => {
			const firstId = crypto.randomUUID();
			const secondId = crypto.randomUUID();
			insertMemory(db, firstId, "first queued memory content");
			insertMemory(db, secondId, "second queued memory content");

			accessor.withWriteTx((wdb) => {
				seedHintJob(wdb, firstId, "first queued memory content");
				seedHintJob(wdb, secondId, "second queued memory content");
			});
			accessor.withWriteTx((wdb) => {
				wdb
					.prepare("UPDATE memory_jobs SET created_at = ? WHERE memory_id = ? AND job_type = 'prospective_index'")
					.run("2026-06-20T10:00:00.000Z", firstId);
				wdb
					.prepare("UPDATE memory_jobs SET created_at = ? WHERE memory_id = ? AND job_type = 'prospective_index'")
					.run("2026-06-20T10:01:00.000Z", secondId);
			});

			const prompts: string[] = [];
			const provider: LlmProvider = {
				name: "mock-order",
				async generate(prompt) {
					prompts.push(prompt);
					return "";
				},
				async available() {
					return true;
				},
			};
			const handle = startHintsWorker({ accessor, owner, provider, pipelineCfg: pipelineCfg() });
			try {
				await waitFor(
					() => getJob(db, firstId)?.status === "completed" && getJob(db, secondId)?.status === "completed",
					2_000,
				);
			} finally {
				await handle.stop();
			}

			expect(prompts).toHaveLength(2);
			expect(prompts[0]).toContain("first queued memory content");
			expect(prompts[1]).toContain("second queued memory content");
		});

		it("reconciles a committed lease after owner death before the result", async () => {
			const memoryId = crypto.randomUUID();
			insertMemory(db, memoryId, "one lease committed before owner death");
			accessor.withWriteTx((wdb) => {
				seedHintJob(wdb, memoryId, "one lease committed before owner death");
			});

			let writeCalls = 0;
			const crashAfterCommitOwner = faultOwner(() => {
				writeCalls++;
				return writeCalls === 1 ? "commit-then-die" : undefined;
			});
			const handle = startHintsWorker({
				accessor,
				owner: crashAfterCommitOwner,
				provider: emptyProvider(),
				pipelineCfg: pipelineCfg(),
			});
			try {
				await waitFor(() => getJob(db, memoryId)?.status === "completed", 2_000);
			} finally {
				await handle.stop();
			}

			expect(writeCalls).toBe(3);
			expect(getJob(db, memoryId)).toMatchObject({ status: "completed", attempts: 1 });
			expect(getJob(db, memoryId)?.lease_token).toBeNull();
		});

		it("does not lease one prospective job to concurrent workers twice", async () => {
			const memoryId = crypto.randomUUID();
			insertMemory(db, memoryId, "one concurrently leased memory");
			accessor.withWriteTx((wdb) => {
				seedHintJob(wdb, memoryId, "one concurrently leased memory");
			});

			let calls = 0;
			let release: () => void = () => undefined;
			const gate = new Promise<void>((resolve) => {
				release = () => resolve();
			});
			const provider: LlmProvider = {
				name: "mock-concurrent",
				async generate() {
					calls += 1;
					await gate;
					return "";
				},
				async available() {
					return true;
				},
			};
			const first = startHintsWorker({ accessor, owner, provider, pipelineCfg: pipelineCfg() });
			const second = startHintsWorker({ accessor, owner, provider, pipelineCfg: pipelineCfg() });
			try {
				await waitFor(() => calls === 1 && getJob(db, memoryId)?.status === "leased", 2_000);
				const lease = db
					.prepare("SELECT lease_generation, lease_expires_at FROM memory_jobs WHERE memory_id=?")
					.get(memoryId);
				expect(lease).toMatchObject({ lease_generation: 1, lease_expires_at: expect.any(String) });
				release();
				await waitFor(() => getJob(db, memoryId)?.status === "completed", 2_000);
			} finally {
				release();
				await Promise.all([first.stop(), second.stop()]);
			}

			expect(calls).toBe(1);
			expect(getJob(db, memoryId)?.attempts).toBe(1);
		});

		it("fences a stale worker release after startup recovery re-leases a job", async () => {
			const mid = crypto.randomUUID();
			insertMemory(db, mid, "memory for a restart lease race");
			seedHintJob(db as unknown as WriteDb, mid, "memory for a restart lease race");

			let oldStarted = false;
			let freshStarted = false;
			let releaseOld: () => void = () => undefined;
			let releaseFresh: () => void = () => undefined;
			const oldGate = new Promise<void>((resolve) => {
				releaseOld = () => resolve();
			});
			const freshGate = new Promise<void>((resolve) => {
				releaseFresh = () => resolve();
			});
			const oldProvider: LlmProvider = {
				name: "mock-old-worker",
				async generate() {
					oldStarted = true;
					await oldGate;
					return "Where does the old worker's hint belong?";
				},
				async available() {
					return true;
				},
			};
			const freshProvider: LlmProvider = {
				name: "mock-fresh-worker",
				async generate() {
					freshStarted = true;
					await freshGate;
					return "Where does the replacement worker's hint belong?";
				},
				async available() {
					return true;
				},
			};

			const old = startHintsWorker({ accessor, owner, provider: oldProvider, pipelineCfg: pipelineCfg() });
			try {
				await waitFor(() => oldStarted && getJob(db, mid)?.status === "leased", 2_000);
				await old.stop();

				const expire = db.prepare("UPDATE memory_jobs SET lease_expires_at=? WHERE memory_id=?");
				expire.run("2000-01-01T00:00:00.000Z", mid);
				const fresh = startHintsWorker({
					accessor,
					owner,
					provider: freshProvider,
					pipelineCfg: pipelineCfg(),
					recoverLeasesOnStart: true,
				});
				try {
					await waitFor(
						() => freshStarted && getJob(db, mid)?.status === "leased" && getJob(db, mid)?.attempts === 2,
						2_000,
					);
					const replacement = getJob(db, mid);
					expect(replacement?.lease_token).toBeTruthy();

					releaseOld();
					await new Promise((resolve) => setTimeout(resolve, 50));
					expect(getJob(db, mid)).toMatchObject({
						status: "leased",
						attempts: 2,
						lease_token: replacement?.lease_token,
					});

					releaseFresh();
					await waitFor(() => getJob(db, mid)?.status === "completed", 2_000);
				} finally {
					releaseFresh();
					await fresh.stop();
				}
			} finally {
				releaseOld();
				await old.stop();
			}

			expect(getHints(db, mid)).toEqual(["Where does the replacement worker's hint belong?"]);
		});

		it("rejects a late hint result after an expired lease is reallocated", async () => {
			const mid = crypto.randomUUID();
			insertMemory(db, mid, "memory for a restart lease race");
			seedHintJob(db as unknown as WriteDb, mid, "memory for a restart lease race");

			let oldStarted = false;
			let freshStarted = false;
			let releaseOld: () => void = () => undefined;
			let releaseFresh: () => void = () => undefined;
			const oldGate = new Promise<void>((resolve) => {
				releaseOld = () => resolve();
			});
			const freshGate = new Promise<void>((resolve) => {
				releaseFresh = () => resolve();
			});
			const oldProvider: LlmProvider = {
				name: "mock-old-worker",
				async generate() {
					oldStarted = true;
					await oldGate;
					return "Where does the old worker's hint belong?";
				},
				async available() {
					return true;
				},
			};
			const freshProvider: LlmProvider = {
				name: "mock-fresh-worker",
				async generate() {
					freshStarted = true;
					await freshGate;
					return "Where does the replacement worker's hint belong?";
				},
				async available() {
					return true;
				},
			};

			const old = startHintsWorker({ accessor, owner, provider: oldProvider, pipelineCfg: pipelineCfg() });
			try {
				await waitFor(() => oldStarted && getJob(db, mid)?.status === "leased", 2_000);

				const expire = db.prepare("UPDATE memory_jobs SET lease_expires_at=? WHERE memory_id=?");
				expire.run("2000-01-01T00:00:00.000Z", mid);
				const fresh = startHintsWorker({
					accessor,
					owner,
					provider: freshProvider,
					pipelineCfg: pipelineCfg(),
					recoverLeasesOnStart: true,
				});
				try {
					await waitFor(
						() => freshStarted && getJob(db, mid)?.status === "leased" && getJob(db, mid)?.attempts === 2,
						2_000,
					);
					const replacement = getJob(db, mid);
					expect(replacement?.lease_token).toBeTruthy();

					releaseOld();
					await new Promise((resolve) => setTimeout(resolve, 50));
					expect(getJob(db, mid)).toMatchObject({
						status: "leased",
						attempts: 2,
						lease_token: replacement?.lease_token,
					});

					expect(getHints(db, mid)).toEqual([]);
					releaseFresh();
					await waitFor(() => getJob(db, mid)?.status === "completed", 2_000);
				} finally {
					releaseFresh();
					await fresh.stop();
				}
			} finally {
				releaseOld();
				await old.stop();
			}

			expect(getHints(db, mid)).toEqual(["Where does the replacement worker's hint belong?"]);
		});

		it("processes a job and writes hints to memory_hints", async () => {
			const mid = crypto.randomUUID();
			insertMemory(db, mid, "Caroline moved from Portland to Seattle in 2019");

			accessor.withWriteTx((wdb) => {
				seedHintJob(wdb, mid, "Caroline moved from Portland to Seattle in 2019");
			});

			const handle = startHintsWorker({
				accessor,
				owner,
				provider: cleanProvider(),
				pipelineCfg: pipelineCfg(),
			});

			await new Promise((r) => setTimeout(r, 200));
			await handle.stop();

			const job = getJob(db, mid);
			expect(job).toBeDefined();
			expect(job?.status).toBe("completed");

			const hints = getHints(db, mid);
			expect(hints.length).toBe(5);
			expect(hints).toContain("Where does Caroline live now?");
		});

		it("retries completion after queue admission failure without re-leasing the job", async () => {
			const mid = crypto.randomUUID();
			insertMemory(db, mid, "Caroline moved from Portland to Seattle in 2019");
			seedHintJob(db as unknown as WriteDb, mid, "Caroline moved from Portland to Seattle in 2019");

			let asyncWriteCalls = 0;
			let completionAttempts = 0;
			const flakyOwner = faultOwner((operation) => {
				asyncWriteCalls++;
				if (operation.endsWith(".job.settleHints")) completionAttempts++;
				return asyncWriteCalls === 2 ? new DbWriteQueueFullError() : undefined;
			});

			const handle = startHintsWorker({
				accessor,
				owner: flakyOwner,
				provider: cleanProvider(),
				pipelineCfg: pipelineCfg(),
			});
			try {
				await waitFor(() => getJob(db, mid)?.status === "completed", 2_000);
			} finally {
				await handle.stop();
			}

			expect(asyncWriteCalls).toBe(3);
			expect(completionAttempts).toBe(2);
			expect(getJob(db, mid)?.attempts).toBe(1);
			expect(getHints(db, mid)).toHaveLength(5);
		});

		it("drains a deferred completion before stop resolves", async () => {
			const mid = crypto.randomUUID();
			insertMemory(db, mid, "Caroline moved from Portland to Seattle in 2019");
			seedHintJob(db as unknown as WriteDb, mid, "Caroline moved from Portland to Seattle in 2019");

			let asyncWriteCalls = 0;
			const flakyOwner = faultOwner(() => (++asyncWriteCalls === 2 ? new DbWriteQueueFullError() : undefined));

			const handle = startHintsWorker({
				accessor,
				owner: flakyOwner,
				provider: cleanProvider(),
				pipelineCfg: pipelineCfg({ ...HINTS_CFG, poll: 1000 }),
			});
			try {
				await waitFor(() => asyncWriteCalls === 2 && getJob(db, mid)?.status === "leased", 2_000);
				await handle.stop();
			} finally {
				await handle.stop();
			}

			expect(asyncWriteCalls).toBe(3);
			expect(getJob(db, mid)).toMatchObject({ status: "completed", attempts: 1 });
			expect(getHints(db, mid)).toHaveLength(5);
		});

		it("requeues malformed payloads and continues with later jobs", async () => {
			const firstId = crypto.randomUUID();
			const secondId = crypto.randomUUID();
			insertMemory(db, firstId, "malformed payload memory");
			insertMemory(db, secondId, "memory after malformed payload");
			seedHintJob(db as unknown as WriteDb, firstId, "malformed payload memory");
			seedHintJob(db as unknown as WriteDb, secondId, "memory after malformed payload");
			db.prepare(
				"UPDATE memory_jobs SET payload = ?, created_at = '2000-01-01T00:00:00.000Z' WHERE memory_id = ? AND job_type = 'prospective_index'",
			).run("not-json", firstId);

			const handle = startHintsWorker({
				accessor,
				owner,
				provider: cleanProvider(),
				pipelineCfg: pipelineCfg(),
			});
			try {
				await waitFor(() => getJob(db, secondId)?.status === "completed", 2_000);
			} finally {
				await handle.stop();
			}

			expect(getJob(db, firstId)).toMatchObject({ status: "pending", attempts: 1 });
			expect(getJob(db, firstId)?.leased_at).toBeNull();
			expect(getJob(db, firstId)?.failed_at).not.toBeNull();
			expect(
				(
					db
						.prepare("SELECT payload FROM memory_jobs WHERE memory_id = ? AND job_type = 'prospective_index'")
						.get(firstId) as {
						payload: string;
					}
				).payload,
			).toBe("not-json");
		});

		it("requeues terminal completion failures and continues with later jobs", async () => {
			const firstId = crypto.randomUUID();
			const secondId = crypto.randomUUID();
			insertMemory(db, firstId, "first permanently failing memory");
			insertMemory(db, secondId, "second memory after terminal failure");
			accessor.withWriteTx((wdb) => {
				seedHintJob(wdb, firstId, "first permanently failing memory");
				seedHintJob(wdb, secondId, "second memory after terminal failure");
			});
			prioritizeJob(db, firstId);

			let asyncWriteCalls = 0;
			const terminalFailureOwner = faultOwner(() =>
				++asyncWriteCalls === 2 ? new Error("permanent transaction failure") : undefined,
			);

			const handle = startHintsWorker({
				accessor,
				owner: terminalFailureOwner,
				provider: cleanProvider(),
				pipelineCfg: pipelineCfg(),
			});
			try {
				await waitFor(() => getJob(db, secondId)?.status === "completed", 2_000);
			} finally {
				await handle.stop();
			}

			expect(getJob(db, firstId)).toMatchObject({ status: "pending", attempts: 1 });
			expect(getJob(db, secondId)).toMatchObject({ status: "completed", attempts: 1 });
			expect(asyncWriteCalls).toBe(5);
		});

		it("recovers a leased job when its failure transition fails", async () => {
			const firstId = crypto.randomUUID();
			const secondId = crypto.randomUUID();
			insertMemory(db, firstId, "terminally unavailable memory");
			insertMemory(db, secondId, "memory after lease recovery");
			accessor.withWriteTx((wdb) => {
				seedHintJob(wdb, firstId, "terminally unavailable memory");
				seedHintJob(wdb, secondId, "memory after lease recovery");
			});
			prioritizeJob(db, firstId);

			let asyncWriteCalls = 0;
			let failureTransitionAttempts = 0;
			let recoveryAttempts = 0;
			const unavailableOwner = faultOwner((operation) => {
				if (operation.endsWith(".recover")) {
					recoveryAttempts++;
					return undefined;
				}
				asyncWriteCalls++;
				if (asyncWriteCalls === 2) return new Error("completion transaction failure");
				if (asyncWriteCalls === 3) {
					failureTransitionAttempts++;
					return new Error("failure transition unavailable");
				}
				return undefined;
			});

			const handle = startHintsWorker({
				accessor,
				owner: unavailableOwner,
				provider: cleanProvider(),
				pipelineCfg: pipelineCfg(),
			});
			try {
				await waitFor(() => getJob(db, secondId)?.status === "completed", 2_000);
			} finally {
				await handle.stop();
			}

			expect(failureTransitionAttempts).toBe(1);
			expect(recoveryAttempts).toBe(1);
			expect(getJob(db, firstId)).toMatchObject({ status: "pending", attempts: 1 });
			expect(getJob(db, firstId)?.leased_at).toBeNull();
			expect(getJob(db, secondId)).toMatchObject({ status: "completed", attempts: 1 });
		});

		it("bounds shutdown when lease recovery remains unavailable", async () => {
			const firstId = crypto.randomUUID();
			const secondId = crypto.randomUUID();
			insertMemory(db, firstId, "memory with unavailable recovery");
			insertMemory(db, secondId, "memory after unavailable recovery");
			seedHintJob(db as unknown as WriteDb, firstId, "memory with unavailable recovery");
			seedHintJob(db as unknown as WriteDb, secondId, "memory after unavailable recovery");
			prioritizeJob(db, firstId);

			let asyncWriteCalls = 0;
			let recoveryAttempts = 0;
			const unavailableOwner = faultOwner((operation) => {
				if (operation.endsWith(".recover")) {
					recoveryAttempts++;
					return new Error("lease recovery unavailable");
				}
				asyncWriteCalls++;
				if (asyncWriteCalls === 2) return new Error("completion transaction unavailable");
				return asyncWriteCalls === 3 ? new Error("failure transition unavailable") : undefined;
			});

			const handle = startHintsWorker({
				accessor,
				owner: unavailableOwner,
				provider: cleanProvider(),
				pipelineCfg: pipelineCfg(),
			});
			try {
				await waitFor(() => recoveryAttempts > 0, 2_000);
				const startedAt = Date.now();
				await handle.stop();
				expect(Date.now() - startedAt).toBeLessThan(HINTS_WORKER_STOP_GRACE_MS + 500);
			} finally {
				await handle.stop();
			}

			expect(recoveryAttempts).toBeGreaterThan(0);
			expect(getJob(db, firstId)).toMatchObject({ status: "leased", attempts: 1 });
			expect(getJob(db, secondId)).toMatchObject({ status: "pending", attempts: 0 });
		});

		it("releases a leased job when shutdown interrupts hint generation", async () => {
			const mid = crypto.randomUUID();
			insertMemory(db, mid, "memory with interrupted hint generation");
			seedHintJob(db as unknown as WriteDb, mid, "memory with interrupted hint generation");

			let generationStarted = false;
			let releaseGeneration: () => void = () => undefined;
			const generationGate = new Promise<void>((resolve) => {
				releaseGeneration = () => resolve();
			});
			const provider: LlmProvider = {
				name: "mock-interrupted-generation",
				async generate() {
					generationStarted = true;
					await generationGate;
					return "Where does this memory matter later?";
				},
				async available() {
					return true;
				},
			};

			let recoveryAttempts = 0;
			const flakyRecoveryOwner = faultOwner((operation) => {
				if (operation.endsWith(".job.releaseHints") && ++recoveryAttempts === 1) return new DbWriteQueueFullError();
				return undefined;
			});
			const handle = startHintsWorker({ accessor, owner: flakyRecoveryOwner, provider, pipelineCfg: pipelineCfg() });
			try {
				await waitFor(() => generationStarted, 2_000);
				const startedAt = Date.now();
				await handle.stop();
				expect(Date.now() - startedAt).toBeLessThan(HINTS_WORKER_STOP_GRACE_MS + 500);
				releaseGeneration();
				await waitFor(() => getJob(db, mid)?.status === "pending", 2_000);
			} finally {
				releaseGeneration();
				await handle.stop();
			}

			expect(getJob(db, mid)).toMatchObject({ status: "pending", attempts: 1 });
			expect(recoveryAttempts).toBe(2);
			expect(getHints(db, mid)).toHaveLength(0);
		});

		it("bounds shutdown while an in-flight write never settles", async () => {
			const mid = crypto.randomUUID();
			insertMemory(db, mid, "memory with a stuck completion");
			seedHintJob(db as unknown as WriteDb, mid, "memory with a stuck completion");

			let asyncWriteCalls = 0;
			const stuckOwner = faultOwner(() => (++asyncWriteCalls === 2 ? "hang" : undefined));

			const handle = startHintsWorker({
				accessor,
				owner: stuckOwner,
				provider: cleanProvider(),
				pipelineCfg: pipelineCfg(),
			});
			try {
				await waitFor(() => asyncWriteCalls === 2, 2_000);
				const startedAt = Date.now();
				await handle.stop();
				expect(Date.now() - startedAt).toBeLessThan(HINTS_WORKER_STOP_GRACE_MS + 500);
			} finally {
				await handle.stop();
			}

			expect(getJob(db, mid)).toMatchObject({ status: "leased", attempts: 1 });
		});

		it("writes hints to FTS5 index via triggers", async () => {
			const mid = crypto.randomUUID();
			insertMemory(db, mid, "Caroline moved to Seattle");

			accessor.withWriteTx((wdb) => {
				seedHintJob(wdb, mid, "Caroline moved to Seattle");
			});

			const handle = startHintsWorker({
				accessor,
				owner,
				provider: cleanProvider(),
				pipelineCfg: pipelineCfg(),
			});

			await new Promise((r) => setTimeout(r, 200));
			await handle.stop();
			const ftsMatches = getHintsFts(db, '"Caroline" "live"');
			expect(ftsMatches.length).toBeGreaterThan(0);
			expect(ftsMatches[0]).toBe(mid);
		});

		it("preserves the stored memory compartment and agent on generated hints", async () => {
			const mid = crypto.randomUUID();
			insertMemory(db, mid, "Caroline moved to Seattle", "agent-b");
			db.prepare(
				"INSERT INTO classifications(id,name,created_at,updated_at) VALUES ('cls_hint','Hints','now','now')",
			).run();
			const compartment = compartmentFor(db, ["cls_hint"]);
			db.prepare("UPDATE memories SET compartment_id = ? WHERE id = ?").run(compartment, mid);
			accessor.withWriteTx((wdb) => {
				seedHintJob(wdb, mid, "Caroline moved to Seattle");
			});

			const handle = startHintsWorker({
				accessor,
				owner,
				provider: cleanProvider(),
				pipelineCfg: pipelineCfg(),
			});
			try {
				await waitFor(() => getJob(db, mid)?.status === "completed", 2_000);
			} finally {
				await handle.stop();
			}

			const agentIds = db.prepare("SELECT DISTINCT agent_id FROM memory_hints WHERE memory_id = ?").all(mid) as Array<{
				agent_id: string;
			}>;
			expect(agentIds).toEqual([{ agent_id: "agent-b" }]);
			expect(db.prepare("SELECT DISTINCT compartment_id FROM memory_hints WHERE memory_id = ?").all(mid)).toEqual([
				{ compartment_id: compartment },
			]);
			expect(getHintsFts(db, "Caroline")).toEqual([]);
		});

		it("completes job with zero hints on empty LLM response", async () => {
			const mid = crypto.randomUUID();
			insertMemory(db, mid, "test content");

			accessor.withWriteTx((wdb) => {
				seedHintJob(wdb, mid, "test content");
			});

			const handle = startHintsWorker({
				accessor,
				owner,
				provider: emptyProvider(),
				pipelineCfg: pipelineCfg(),
			});

			await new Promise((r) => setTimeout(r, 200));
			await handle.stop();

			const job = getJob(db, mid);
			expect(job?.status).toBe("completed");
			expect(getHints(db, mid)).toEqual([]);
		});

		it("returns a no-op handle when hints are disabled", () => {
			const handle = startHintsWorker({
				accessor,
				owner,
				provider: cleanProvider(),
				pipelineCfg: pipelineCfg({ ...HINTS_CFG, enabled: false }),
			});

			expect(handle.running).toBe(false);
		});

		it("keeps retried hint indexing in the parent memory agent scope", async () => {
			const mid = crypto.randomUUID();
			insertMemory(db, mid, "test", "agent-b");
			accessor.withWriteTx((wdb) => {
				seedHintJob(wdb, mid, "test");
				seedHintJob(wdb, mid, "test");
			});

			const handle = startHintsWorker({
				accessor,
				owner,
				provider: cleanProvider(),
				pipelineCfg: pipelineCfg(),
			});

			await new Promise((r) => setTimeout(r, 400));
			await handle.stop();
			const hints = getHints(db, mid);
			expect(hints.length).toBe(5);
			const agentIds = db.prepare("SELECT DISTINCT agent_id FROM memory_hints WHERE memory_id = ?").all(mid) as Array<{
				agent_id: string;
			}>;
			expect(agentIds).toEqual([{ agent_id: "agent-b" }]);
		});

		it("requeues throwing jobs immediately instead of leaving them leased for the reaper", async () => {
			const mid = crypto.randomUUID();
			insertMemory(db, mid, "test content");

			accessor.withWriteTx((wdb) => {
				seedHintJob(wdb, mid, "test content");
			});

			const handle = startHintsWorker({
				accessor,
				owner,
				provider: throwingProvider(),
				pipelineCfg: pipelineCfg(),
			});

			await new Promise((r) => setTimeout(r, 200));
			await handle.stop();

			const job = getJob(db, mid);
			expect(job).toBeDefined();
			expect(job?.status).toBe("pending");
			expect(job?.attempts).toBe(1);
			expect(job?.failed_at).not.toBeNull();
		});
	});

	describe("cascade delete", () => {
		it("deletes hints when parent memory is deleted", () => {
			const mid = crypto.randomUUID();
			insertMemory(db, mid, "test");
			const now = new Date().toISOString();
			db.prepare(
				`INSERT INTO memory_hints (id, memory_id, agent_id, hint, created_at)
				 VALUES (?, ?, 'default', 'Where does X live?', ?)`,
			).run(crypto.randomUUID(), mid, now);

			expect(getHints(db, mid).length).toBe(1);

			db.prepare("DELETE FROM memories WHERE id = ?").run(mid);

			expect(getHints(db, mid).length).toBe(0);
		});
	});
});
