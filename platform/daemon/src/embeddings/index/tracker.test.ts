import { compartmentFor } from "@signet/core";
import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { DbOwnerError } from "../../db/owner/errors";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { acquireEmbeddingRepairLease, finishEmbeddingRepairLease } from "./repair-state";
import { ensureEmbeddingIndexState } from "./state";
import { computeEmbeddingRetryBackoffMs, processEmbeddingCycle, startEmbeddingTracker } from "./tracker";

const cfg = {
	provider: "ollama",
	model: "mxbai-embed-large",
	dimensions: 1024,
	base_url: "http://localhost:11434",
} as const;

describe("computeEmbeddingRetryBackoffMs", () => {
	it("backs off aggressively for repeated failures", () => {
		expect(computeEmbeddingRetryBackoffMs(1, 1_000)).toBe(60_000);
		expect(computeEmbeddingRetryBackoffMs(2, 1_000)).toBe(5 * 60_000);
		expect(computeEmbeddingRetryBackoffMs(3, 1_000)).toBe(30 * 60_000);
		expect(computeEmbeddingRetryBackoffMs(4, 1_000)).toBe(60 * 60_000);
	});

	it("respects larger poll intervals when they exceed the floor", () => {
		expect(computeEmbeddingRetryBackoffMs(1, 20_000)).toBe(100_000);
		expect(computeEmbeddingRetryBackoffMs(2, 20_000)).toBe(500_000);
	});
});

describe("processEmbeddingCycle", () => {
	it("suppresses repeated attempts across cycles for the same failed payload", async () => {
		const failures = new Map<string, { count: number; retryAt: number }>();
		const rows = [{ id: "mem-1", content: "bad", contentHash: "hash-a", currentModel: null }] as const;
		let calls = 0;

		const fetchEmbeddingFn = async () => {
			calls++;
			return null;
		};

		const first = await processEmbeddingCycle(rows, failures, cfg, 1_000, fetchEmbeddingFn, 1_000);
		const second = await processEmbeddingCycle(rows, failures, cfg, 1_000, fetchEmbeddingFn, 2_000);

		expect(first.failed).toBe(1);
		expect(second.failed).toBe(0);
		expect(second.queueDepth).toBe(0);
		expect(calls).toBe(1);
	});

	it("does not suppress a new content hash for the same memory id", async () => {
		const failures = new Map<string, { count: number; retryAt: number }>();
		const fetchCalls: string[] = [];
		const fetchEmbeddingFn = async (text: string) => {
			fetchCalls.push(text);
			return null;
		};

		await processEmbeddingCycle(
			[{ id: "mem-1", content: "bad-old", contentHash: "hash-old", currentModel: null }],
			failures,
			cfg,
			1_000,
			fetchEmbeddingFn,
			1_000,
		);
		const next = await processEmbeddingCycle(
			[{ id: "mem-1", content: "good-new-shape", contentHash: "hash-new", currentModel: null }],
			failures,
			cfg,
			1_000,
			fetchEmbeddingFn,
			2_000,
		);

		expect(next.queueDepth).toBe(1);
		expect(fetchCalls).toEqual(["bad-old", "good-new-shape"]);
	});

	it("clears suppression on success", async () => {
		const failures = new Map<string, { count: number; retryAt: number }>();
		let ok = false;
		const fetchEmbeddingFn = async () => {
			if (!ok) return null;
			return [0.1, 0.2, 0.3];
		};
		const rows = [{ id: "mem-1", content: "retry-me", contentHash: "hash-a", currentModel: null }] as const;

		await processEmbeddingCycle(rows, failures, cfg, 1_000, fetchEmbeddingFn, 1_000);
		ok = true;
		const retry = await processEmbeddingCycle(rows, failures, cfg, 1_000, fetchEmbeddingFn, 70_000);
		const after = await processEmbeddingCycle(rows, failures, cfg, 1_000, fetchEmbeddingFn, 71_000);

		expect(retry.results).toHaveLength(1);
		expect(after.results).toHaveLength(1);
		expect(after.failed).toBe(0);
	});
});

describe("startEmbeddingTracker admission", () => {
	it("retries healthy rows after transient owner refusals without durable backoff", async () => {
		const dir = mkdtempSync(join(tmpdir(), "embedding-owner-retry-"));
		await initTestDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
		const accessor = getDbAccessor();
		const owner = await getDbOwnerForAccessor(accessor);
		const submit = owner.submit;
		const embedding = { provider: "native", model: "nomic-embed-text-v1.5", dimensions: 768, base_url: "" } as const;
		const failures = ["DB_OWNER_DEADLINE", "DB_OWNER_REPLACING", "SQLITE_BUSY"];
		await accessor.withWriteTxAsync((db) => {
			ensureEmbeddingIndexState(db, embedding);
			db.exec(
				"INSERT INTO memories(id,content,content_hash,agent_id,created_at,updated_at,version) VALUES('retry','hello','hash','default','now','now',1)",
			);
		});
		owner.submit = <T>(request: Parameters<typeof submit>[0], options: Parameters<typeof submit>[1]) => {
			if (request.kind === "domain" && request.command.op === "memory.applyEmbedding") {
				const code = failures.shift();
				if (code) throw new DbOwnerError(code, "transient test refusal");
			}
			return submit<T>(request, options);
		};
		const tracker = startEmbeddingTracker(
			accessor,
			embedding,
			{ enabled: true, pollMs: 20, batchSize: 8 },
			{
				reembedCooldownMs: 0,
				reembedHourlyBudget: 1,
				requeueCooldownMs: 0,
				requeueHourlyBudget: 1,
				dedupCooldownMs: 0,
				dedupHourlyBudget: 1,
				dedupSemanticThreshold: 0.9,
				dedupBatchSize: 1,
			},
			async () => Array.from({ length: embedding.dimensions }, () => 0.01),
			async () => ({ available: true }),
			"default",
		);
		try {
			const until = Date.now() + 2_000;
			while (tracker.getStats().processed === 0 && Date.now() < until) await Bun.sleep(20);
			await tracker.stop();
			await accessor.withReadDbAsync((db) => {
				expect(db.prepare("SELECT memory_id FROM embedding_repair_backoff").all()).toEqual([]);
				expect(db.prepare("SELECT source_id FROM embeddings").all()).toEqual([{ source_id: "retry" }]);
			});
			expect(failures).toEqual([]);
		} finally {
			await tracker.stop();
			owner.submit = submit;
			await closeDbAccessor();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 10_000);
	it("does not write a vector when its source changes during the provider call", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-embedding-tracker-witness-"));
		await initTestDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
		const accessor = getDbAccessor();
		const embedding = { provider: "native", model: "nomic-embed-text-v1.5", dimensions: 768, base_url: "" } as const;
		const limits = {
			reembedCooldownMs: 3_600_000,
			reembedHourlyBudget: 1,
			requeueCooldownMs: 0,
			requeueHourlyBudget: 1,
			dedupCooldownMs: 0,
			dedupHourlyBudget: 1,
			dedupSemanticThreshold: 0.9,
			dedupBatchSize: 1,
		};
		await accessor.withWriteTxAsync((db) => {
			ensureEmbeddingIndexState(db, embedding);
			db.exec(
				"INSERT INTO memories(id,content,content_hash,agent_id,created_at,updated_at,version) VALUES('edit','old text','old-hash','default','now','now',1)",
			);
		});
		const provider = Promise.withResolvers<void>();
		const tracker = startEmbeddingTracker(
			accessor,
			embedding,
			{ enabled: true, pollMs: 20, batchSize: 8 },
			limits,
			async () => {
				await accessor.withWriteTxAsync((db) =>
					db.exec("UPDATE memories SET content='new text',content_hash='new-hash',version=2 WHERE id='edit'"),
				);
				provider.resolve();
				return Array.from({ length: embedding.dimensions }, () => 0.01);
			},
			async () => ({ available: true }),
			"default",
		);
		try {
			await provider.promise;
			await tracker.stop();
			expect(
				await accessor.withReadDbAsync((db) => db.prepare("SELECT id FROM embeddings WHERE source_id='edit'").all()),
			).toEqual([]);
			expect(tracker.getStats().processed).toBe(0);
		} finally {
			await tracker.stop();
			await closeDbAccessor();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 10_000);
	it("embeds never-embedded memories while the re-embed repair budget is spent", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-embedding-tracker-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		await initTestDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
		const accessor = getDbAccessor();
		const trackerCfg = { enabled: true, pollMs: 20, batchSize: 8 };
		const repairCfg = {
			reembedCooldownMs: 3_600_000,
			reembedHourlyBudget: 1,
			requeueCooldownMs: 0,
			requeueHourlyBudget: 1,
			dedupCooldownMs: 0,
			dedupHourlyBudget: 1,
			dedupSemanticThreshold: 0.9,
			dedupBatchSize: 1,
		};
		const now = new Date().toISOString();
		await accessor.withWriteTxAsync((db) => {
			const insert = db.prepare(
				`INSERT INTO memories (id, content, content_hash, type, agent_id, created_at, updated_at, embedding_model)
				 VALUES (?, ?, ?, 'fact', ?, ?, ?, ?)`,
			);
			insert.run("fresh-a", "A fresh derived memory.", "hash-fresh-a", "default", now, now, null);
			insert.run("fresh-b", "Another fresh derived memory.", "hash-fresh-b", "other-agent", now, now, null);
			db.prepare(
				"INSERT INTO classifications(id,name,created_at,updated_at) VALUES ('cls_tracker','Tracker','now','now')",
			).run();
			const compartment = compartmentFor(db, ["cls_tracker"]);
			db.prepare("UPDATE memories SET compartment_id = ?, project = '' WHERE id = 'fresh-a'").run(compartment);
			insert.run("refused", "Rejected by storage.", "hash-refused", "default", now, "2099-01-01", null);
			db.exec(`CREATE TRIGGER reject_test_embedding BEFORE INSERT ON embeddings
			 WHEN NEW.source_id = 'refused' BEGIN SELECT RAISE(ABORT, 'test embedding refusal'); END`);
			insert.run(
				"stale-model",
				"A memory embedded by an older model.",
				"hash-stale",
				"default",
				now,
				now,
				"older-model",
			);
		});
		const spent = await acquireEmbeddingRepairLease(accessor, 0, 1);
		if (!spent.allowed || spent.lease === undefined) throw new Error("expected a repair lease");
		await finishEmbeddingRepairLease(accessor, spent.lease, {
			successful: [{ id: "earlier", contentHash: "earlier" }],
			failed: [],
			model: "nomic-embed-text",
			pollMs: 20,
			eligibility: true,
		});
		const embedded: string[] = [];
		const activeCfg = {
			provider: "native",
			model: "nomic-embed-text-v1.5",
			dimensions: 768,
			base_url: "",
		} as const;
		await accessor.withWriteTxAsync((db) => {
			ensureEmbeddingIndexState(db, activeCfg);
		});
		const tracker = startEmbeddingTracker(
			accessor,
			activeCfg,
			trackerCfg,
			repairCfg,
			async (text) => {
				embedded.push(text);
				return Array.from({ length: activeCfg.dimensions }, () => 0.01);
			},
			async () => ({ available: true }),
		);
		try {
			const deadline = Date.now() + 3_000;
			while (embedded.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
			await new Promise((resolve) => setTimeout(resolve, 200));
			await tracker.stop();
			expect([...embedded].sort()).toEqual([
				"A fresh derived memory.",
				"Another fresh derived memory.",
				"Rejected by storage.",
			]);
			await accessor.withReadDbAsync((db) => {
				expect(db.prepare("SELECT id FROM embeddings WHERE source_id = 'refused'").get()).toBeNull();
				const backoff = db
					.prepare("SELECT attempts, retry_at FROM embedding_repair_backoff WHERE memory_id = 'refused'")
					.get();
				expect(backoff?.attempts).toBe(1);
				expect(String(backoff?.retry_at) > new Date().toISOString()).toBe(true);
				const compartment = db
					.prepare("SELECT compartment_id FROM memories WHERE id = 'fresh-a'")
					.get()?.compartment_id;
				expect(compartment).toBeNumber();
				expect(db.prepare("SELECT agent_id,compartment_id FROM embeddings WHERE source_id = 'fresh-a'").get()).toEqual({
					agent_id: "default",
					compartment_id: compartment,
				});
				expect(db.prepare("SELECT agent_id,compartment_id FROM embeddings WHERE source_id = 'fresh-b'").get()).toEqual({
					agent_id: "other-agent",
					compartment_id: null,
				});
				expect(db.prepare("SELECT count(*) n FROM vec_embeddings").get()).toEqual({ n: 1 });
				expect(db.prepare(`SELECT count(*) n FROM vec_embeddings__c${compartment}`).get()).toEqual({ n: 1 });
			});
			expect(
				await accessor.withReadDbAsync(
					(db) =>
						db.prepare("SELECT batches_started AS n FROM embedding_repair_budget WHERE id = 1").get() as { n: number },
				),
			).toEqual({ n: 1 });
		} finally {
			await tracker.stop();
			await closeDbAccessor();
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("drains a backlog of first-time embeddings without waiting a poll interval between full batches", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-embedding-tracker-drain-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		await initTestDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
		const accessor = getDbAccessor();
		const trackerCfg = { enabled: true, pollMs: 2_000, batchSize: 2 };
		const repairCfg = {
			reembedCooldownMs: 3_600_000,
			reembedHourlyBudget: 1,
			requeueCooldownMs: 0,
			requeueHourlyBudget: 1,
			dedupCooldownMs: 0,
			dedupHourlyBudget: 1,
			dedupSemanticThreshold: 0.9,
			dedupBatchSize: 1,
		};
		const now = new Date().toISOString();
		await accessor.withWriteTxAsync((db) => {
			const insert = db.prepare(
				`INSERT INTO memories (id, content, content_hash, type, agent_id, created_at, updated_at, embedding_model)
				 VALUES (?, ?, ?, 'fact', 'default', ?, ?, NULL)`,
			);
			for (let index = 0; index < 7; index++)
				insert.run(`fresh-${index}`, `Fresh memory ${index}.`, `hash-${index}`, now, now);
		});
		const activeCfg = {
			provider: "native",
			model: "nomic-embed-text-v1.5",
			dimensions: 768,
			base_url: "",
		} as const;
		await accessor.withWriteTxAsync((db) => {
			ensureEmbeddingIndexState(db, activeCfg);
		});
		const embedded: string[] = [];
		const startedAt = Date.now();
		const tracker = startEmbeddingTracker(
			accessor,
			activeCfg,
			trackerCfg,
			repairCfg,
			async (text) => {
				embedded.push(text);
				return Array.from({ length: activeCfg.dimensions }, () => 0.01);
			},
			async () => ({ available: true }),
			"default",
		);
		try {
			const deadline = startedAt + 10_000;
			while (embedded.length < 7 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
			expect(embedded).toHaveLength(7);
			expect(Date.now() - startedAt).toBeLessThan(3_500);
		} finally {
			await tracker.stop();
			await closeDbAccessor();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 15_000);
});
