import { closeRegisteredDbOwnerMaintenance, createDbOwnerMaintenance, registerDbOwnerMaintenance } from "./maintenance";
import { createMigrationDb } from "../../../../core/binding/test/migrations/fixture.ts";
import { openConnection } from "@signet/core-binding";
import { createDbOwnerClient } from "../owner/client";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Connection as Database } from "@signet/core-binding";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { compartmentFor } from "@signet/core";
import { currentClassificationFixture } from "../../memory/classifications/test-support/classification-fixture.test";
import { readMemoriesFtsSql } from "../../../../core/src/fts-schema";
import { runMigrations } from "../../../../core/binding/test/migrations/fixture.ts";
import { normalizeAndHashContent } from "../../recall/text/content-normalization";
import type { DbAccessor, ReadDb, ReadAdmissionOptions, WriteDb } from "../owner/accessor";
import { closeDbAccessor, initDbAccessorLite, toFtsSchemaQueryDb } from "../owner/accessor";
import { ensureEmbeddingIndexState } from "../../embeddings/index/state";
import { embeddingProfileFingerprint } from "../../embeddings/index/profile";
import { DEFAULT_PIPELINE_V2 } from "../../config/memory-config";
import type { EmbeddingConfig, PipelineV2Config } from "../../config/memory-config";
import { reportEventLoopLag, resetPressureState } from "../../telemetry/pressure/system-pressure";
import {
	cancelObsoleteJobs,
	checkFtsConsistency,
	checkRepairGate,
	cleanOrphanedEmbeddings,
	createRateLimiter,
	deduplicateMemories,
	getDedupStats,
	getEmbeddingGapStats,
	pruneGenericEntities,
	pruneTerminalJobs,
	type RebuildIndexesResult,
	rebuildDerivedIndexes,
	reembedMissingMemories,
	reembedModelMigration,
	releaseStaleLeases,
	requeueDeadJobs,
	resetFtsRebuildConfirmation,
	resyncVectorIndex,
	triggerRetentionSweep,
} from "./repair-actions";

function asAccessor(db: Database, onAsyncWrite?: () => void, onAsyncRead?: () => void): DbAccessor {
	return {
		withWriteTx<T>(fn: (wdb: WriteDb) => T): T {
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
		withWriteTxAsync<T>(fn: (wdb: WriteDb) => T): Promise<T> {
			onAsyncWrite?.();
			return new Promise<T>((resolve, reject) => {
				setTimeout(() => {
					try {
						db.exec("BEGIN IMMEDIATE");
						try {
							const result = fn(db as unknown as WriteDb);
							db.exec("COMMIT");
							resolve(result);
						} catch (error) {
							db.exec("ROLLBACK");
							throw error;
						}
					} catch (error) {
						reject(error);
					}
				}, 0);
			});
		},
		withReadDb<T>(fn: (rdb: ReadDb) => T): T {
			return fn(db as unknown as ReadDb);
		},
		withReadDbAsync<T>(fn: (rdb: ReadDb) => T | Promise<T>, _options?: ReadAdmissionOptions): Promise<T> {
			onAsyncRead?.();
			return Promise.resolve(fn(db as unknown as ReadDb));
		},
		close() {
			db.close();
		},
	};
}

function installMemoriesFtsWithTokenizer(db: Database, indexedId?: string, tokenizer = "unicode61"): void {
	db.exec("DROP TRIGGER IF EXISTS memories_ai");
	db.exec("DROP TRIGGER IF EXISTS memories_ad");
	db.exec("DROP TRIGGER IF EXISTS memories_au");
	db.exec("DROP TABLE IF EXISTS memories_fts");
	db.exec(`
		CREATE VIRTUAL TABLE memories_fts USING fts5(
			content,
			content='memories',
			content_rowid='rowid',
			tokenize='${tokenizer}'
		);
	`);
	db.exec(`
		CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
			INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
		END;
	`);
	db.exec(`
		CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
			INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.rowid, old.content);
		END;
	`);
	db.exec(`
		CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
			INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.rowid, old.content);
			INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
		END;
	`);
	if (indexedId === undefined) {
		db.exec("INSERT INTO memories_fts(rowid, content) SELECT rowid, content FROM memories");
	} else {
		db.prepare("INSERT INTO memories_fts(rowid, content) SELECT rowid, content FROM memories WHERE id = ?").run(
			indexedId,
		);
	}
}

const TEST_CFG: PipelineV2Config = {
	...DEFAULT_PIPELINE_V2,
	shadowMode: false,
	mutationsFrozen: false,
	semanticContradictionEnabled: false,
	extraction: {
		...DEFAULT_PIPELINE_V2.extraction,
		provider: "ollama",
		model: "test",
		timeout: 45000,
		minConfidence: 0.7,
	},
	reranker: {
		...DEFAULT_PIPELINE_V2.reranker,
		enabled: false,
	},
	autonomous: {
		...DEFAULT_PIPELINE_V2.autonomous,
		enabled: true,
		frozen: false,
		allowUpdateDelete: true,
		maintenanceIntervalMs: 1800000,
		maintenanceMode: "observe",
	},
	telemetryEnabled: false,
};

const TEST_EMBEDDING_CFG: EmbeddingConfig = {
	provider: "ollama",
	model: "test",
	dimensions: 3,
	base_url: "http://localhost:11434",
};

const CTX_OPERATOR = {
	dedupActor: { kind: "principal", principal: { kind: "local" } } as const,
	principal: { kind: "local" } as const,
	reason: "test run",
	actor: "test-operator",
	actorType: "operator" as const,
};

const CTX_AGENT = {
	reason: "test run",
	actor: "test-agent",
	actorType: "agent" as const,
};

const CTX_DAEMON = {
	reason: "test run",
	actor: "test-daemon",
	actorType: "daemon" as const,
};

function insertMemory(db: Database, id: string, agentId?: string, contentHash?: string): void {
	const now = new Date().toISOString();
	db.prepare(
		`INSERT INTO memories (id, content, content_hash, agent_id, type, created_at, updated_at, updated_by)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(id, `content for ${id}`, contentHash ?? null, agentId ?? "default", "fact", now, now, "test");
}

function repairAuditCount(db: Database, action: string): number {
	const rows = db.prepare("SELECT metadata FROM memory_history WHERE metadata LIKE ?").all(`%${action}%`) as Array<{
		metadata: string;
	}>;
	return rows.filter((row) => {
		const parsed = JSON.parse(row.metadata) as { repairAction?: string };
		return parsed.repairAction === action;
	}).length;
}

function insertJob(
	db: Database,
	id: string,
	memId: string,
	status: string,
	leasedAt?: string,
	attempts = 0,
	maxAttempts = 3,
	jobType = "document_ingest",
): void {
	const now = new Date().toISOString();
	db.prepare(
		`INSERT INTO memory_jobs
		 (id, memory_id, job_type, status, attempts, max_attempts, leased_at, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(id, memId, jobType, status, attempts, maxAttempts, leasedAt ?? null, now, now);
}

function insertSummaryJob(db: Database, id: string, status: string, createdAt?: string): void {
	const now = createdAt ?? new Date().toISOString();
	db.prepare(
		`INSERT INTO summary_jobs
		 (id, session_key, harness, project, transcript, status, attempts, max_attempts, created_at, error)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(id, `session-${id}`, "test", "test-project", `transcript ${id}`, status, 0, 3, now, null);
}

function ensureVecTable(db: Database): void {
	try {
		db.exec("DROP TABLE IF EXISTS vec_embeddings");
	} catch {}
	db.exec("CREATE TABLE vec_embeddings (id TEXT PRIMARY KEY, embedding BLOB)");
}

function vectorBlob(values: readonly number[]): Buffer {
	const f32 = new Float32Array(values);
	return Buffer.from(f32.buffer.slice(0));
}

function insertEmbedding(
	db: Database,
	params: {
		id: string;
		contentHash: string;
		sourceId: string;
		vector: readonly number[];
		agentId?: string;
	},
): void {
	const now = new Date().toISOString();
	db.prepare(
		`INSERT INTO embeddings (id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id)
		 VALUES (?, ?, ?, ?, 'memory', ?, ?, ?, ?)`,
	).run(
		params.id,
		params.contentHash,
		vectorBlob(params.vector),
		params.vector.length,
		params.sourceId,
		`chunk for ${params.sourceId}`,
		now,
		params.agentId ?? null,
	);
}

describe("createRateLimiter", () => {
	it("allows the first call", async () => {
		const limiter = createRateLimiter();
		const result = limiter.check("action", 60000, 10);
		expect(result.allowed).toBe(true);
	});

	it("blocks a second call within cooldown", async () => {
		const limiter = createRateLimiter();
		limiter.record("action");
		const result = limiter.check("action", 60000, 10);
		expect(result.allowed).toBe(false);
		expect(result.reason).toMatch(/cooldown active/);
	});

	it("enforces hourly budget", async () => {
		const limiter = createRateLimiter();
		for (let i = 0; i < 3; i++) {
			limiter.record("action");
		}
		const lim2 = createRateLimiter();
		lim2.record("a");
		lim2.record("a");
		const lim1 = createRateLimiter();
		lim1.record("b");
		const result = lim1.check("b", 0, 0);
		expect(result.allowed).toBe(false);
		expect(result.reason).toMatch(/hourly budget exhausted/);
	});

	it("resets hourly count after the hour window expires", async () => {
		const _limiter = createRateLimiter();
		const lim = createRateLimiter();
		for (let i = 0; i < 49; i++) {
			lim.record("x");
		}
		const allowed = lim.check("x", 0, 50);
		expect(allowed.allowed).toBe(true);
		lim.record("x");
		const denied = lim.check("x", 0, 50);
		expect(denied.allowed).toBe(false);
	});
});

describe("checkRepairGate", () => {
	it("denies when autonomousFrozen is true", async () => {
		const limiter = createRateLimiter();
		const cfg = { ...TEST_CFG, autonomous: { ...TEST_CFG.autonomous, frozen: true } };
		const result = checkRepairGate(cfg, CTX_OPERATOR, limiter, "a", 0, 100);
		expect(result.allowed).toBe(false);
		expect(result.reason).toMatch(/autonomous\.frozen/);
	});

	it("denies agent when autonomous.enabled is false", async () => {
		const limiter = createRateLimiter();
		const cfg = { ...TEST_CFG, autonomous: { ...TEST_CFG.autonomous, enabled: false } };
		const result = checkRepairGate(cfg, CTX_AGENT, limiter, "a", 0, 100);
		expect(result.allowed).toBe(false);
		expect(result.reason).toMatch(/autonomous\.enabled is false/);
	});

	it("allows operator even when autonomous.enabled is false", async () => {
		const limiter = createRateLimiter();
		const cfg = { ...TEST_CFG, autonomous: { ...TEST_CFG.autonomous, enabled: false } };
		const result = checkRepairGate(cfg, CTX_OPERATOR, limiter, "a", 0, 100);
		expect(result.allowed).toBe(true);
	});
});

describe("pruneGenericEntities", () => {
	it("dry-runs and deletes generic entities without touching pinned or concrete entities", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		const accessor = asAccessor(db);
		const limiter = createRateLimiter();
		const now = new Date().toISOString();

		try {
			const insert = db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES (?, ?, ?, ?, 'default', ?, ?, ?, ?)`,
			);
			insert.run("ent-sender", "Sender", "sender", "person", 174, 0, now, now);
			insert.run("ent-signet", "Signet", "signet", "project", 5, 0, now, now);
			insert.run("ent-pinned", "Summary", "summary", "document", 3, 1, now, now);
			insert.run("ent-skill", "Skill Creator", "skill creator", "skill", 1, 0, now, now);
			db.prepare(
				`INSERT INTO skill_meta
				 (entity_id, agent_id, source, installed_at, fs_path)
				 VALUES (?, 'default', 'signet', ?, ?)`,
			).run("ent-skill", now, "/skills/skill-creator/SKILL.md");

			const dryRun = await pruneGenericEntities(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
				agentId: "default",
				dryRun: true,
			});
			expect(dryRun.outcome.status).toBe("completed");
			expect(dryRun.affected).toBe(1);
			expect(dryRun.message).toContain("Sender");

			const result = await pruneGenericEntities(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
				agentId: "default",
				dryRun: false,
			});
			expect(result.outcome.status).toBe("completed");
			expect(result.affected).toBe(1);

			const remaining = db.prepare("SELECT name FROM entities ORDER BY name").all() as Array<{ name: string }>;
			expect(remaining.map((row) => row.name)).toEqual(["Signet", "Skill Creator", "Summary"]);
		} finally {
			db.close();
		}
	});

	it("prunes Markdown-polluted and standalone structural nodes while preserving specific names", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		const accessor = asAccessor(db);
		const limiter = createRateLimiter();
		const now = new Date().toISOString();

		try {
			const insert = db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES (?, ?, ?, ?, 'default', 1, 0, ?, ?)`,
			);
			insert.run("ent-current", "Current", "current", "project", now, now);
			insert.run("ent-status", "**Status:**", "status", "document", now, now);
			insert.run("ent-project", "Current Project", "current project", "project", now, now);
			insert.run("ent-page", "Status Page", "status page", "system", now, now);
			db.prepare(
				`INSERT INTO entity_retrieval_stats
				 (agent_id, entity_id, session_count, last_session_key, updated_at, created_at)
				 VALUES ('default', 'ent-current', 1, 'session-1', ?, ?)`,
			).run(now, now);
			db.prepare(
				`INSERT INTO entity_cooccurrence
				 (agent_id, source_entity_id, target_entity_id, session_count, last_session_key, updated_at, created_at)
				 VALUES ('default', 'ent-current', 'ent-project', 1, 'session-1', ?, ?)`,
			).run(now, now);

			const dryRun = await pruneGenericEntities(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
				agentId: "default",
				dryRun: true,
			});
			expect(dryRun.outcome.status).toBe("completed");
			expect(dryRun.affected).toBe(2);
			expect(dryRun.message).toContain("Current");
			expect(dryRun.message).toContain("**Status:**");

			const result = await pruneGenericEntities(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
				agentId: "default",
				dryRun: false,
			});
			expect(result.outcome.status).toBe("completed");
			expect(result.affected).toBe(2);
			const remaining = db.prepare("SELECT name FROM entities ORDER BY name").all() as Array<{ name: string }>;
			expect(remaining.map((row) => row.name)).toEqual(["Current Project", "Status Page"]);
			expect(
				(db.prepare("SELECT COUNT(*) AS count FROM entity_retrieval_stats").get() as { count: number }).count,
			).toBe(0);
			expect((db.prepare("SELECT COUNT(*) AS count FROM entity_cooccurrence").get() as { count: number }).count).toBe(
				0,
			);
		} finally {
			db.close();
		}
	});

	it("continues scanning past recent valid entities to find older generic rows", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		const accessor = asAccessor(db);
		const limiter = createRateLimiter();
		const recent = "2026-05-11T18:00:00.000Z";
		const old = "2026-05-01T18:00:00.000Z";

		try {
			const insert = db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES (?, ?, ?, ?, 'default', ?, 0, ?, ?)`,
			);
			for (let i = 0; i < 510; i += 1) {
				insert.run(`ent-project-${i}`, `Project ${i}`, `project ${i}`, "project", 1, recent, recent);
			}
			insert.run("ent-sender-old", "Sender", "sender", "person", 12, old, old);

			const dryRun = await pruneGenericEntities(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
				agentId: "default",
				dryRun: true,
				batchSize: 1,
			});
			expect(dryRun.outcome.status).toBe("completed");
			expect(dryRun.affected).toBe(1);
			expect(dryRun.message).toContain("Sender");
		} finally {
			db.close();
		}
	});

	it("bounds inspection work and reports a resumable partial scan", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		let readCalls = 0;
		let timerFired = false;
		const accessor = asAccessor(db, undefined, () => {
			readCalls += 1;
		});
		const limiter = createRateLimiter();
		const now = "2026-05-11T18:00:00.000Z";
		setTimeout(() => {
			timerFired = true;
		}, 0);

		try {
			const insert = db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES (?, ?, ?, 'project', 'default', 1, 0, ?, ?)`,
			);
			for (let i = 0; i < 250; i += 1) {
				insert.run(`ent-valid-${String(i).padStart(3, "0")}`, `Project ${i}`, `project ${i}`, now, now);
			}

			const result = await pruneGenericEntities(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
				agentId: "default",
				dryRun: true,
				batchSize: 100,
				inspectionLimit: 205,
			});

			expect(result.outcome.status).toBe("completed");
			expect(result.affected).toBe(0);
			expect(result.details).toMatchObject({
				status: "partial",
				complete: false,
				candidateLimit: 100,
				inspectionLimit: 205,
				inspected: 205,
				matched: 0,
				remaining: "unknown",
			});
			expect((result.details as { cursor?: unknown }).cursor).toEqual({
				updatedAt: now,
				id: "ent-valid-045",
				agentId: "default",
				scanGeneration: 250,
			});
			expect(readCalls).toBe(3);
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			expect(timerFired).toBe(true);
		} finally {
			db.close();
		}
	});

	it("restarts the scan when a previously scanned entity changes behind the keyset cursor", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		let readCalls = 0;
		const accessor = asAccessor(db, undefined, () => {
			readCalls += 1;
			if (readCalls === 2) {
				db.prepare(
					`UPDATE entities
					    SET name = 'Sender', canonical_name = 'sender', updated_at = ?
					  WHERE id = 'ent-249'`,
				).run("2026-05-12T18:00:00.000Z");
			}
		});
		const limiter = createRateLimiter();
		const now = "2026-05-11T18:00:00.000Z";

		try {
			const insert = db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES (?, ?, ?, 'project', 'default', 1, 0, ?, ?)`,
			);
			for (let i = 0; i < 250; i += 1) {
				insert.run(`ent-${String(i).padStart(3, "0")}`, `Project ${i}`, `project ${i}`, now, now);
			}

			const result = await pruneGenericEntities(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
				agentId: "default",
				dryRun: false,
				candidateLimit: 100,
				inspectionLimit: 500,
			});

			expect(result.outcome.status).toBe("completed");
			expect(result.affected).toBe(0);
			expect(result.details).toMatchObject({
				status: "partial",
				complete: false,
				inspected: 100,
				matched: 0,
				reason: "changed",
				cursor: null,
			});
			expect(readCalls).toBe(2);
			expect(db.prepare("SELECT name FROM entities WHERE id = 'ent-249'").get()).toEqual({ name: "Sender" });
		} finally {
			db.close();
		}
	});

	it("resumes a keyset cursor across equal timestamps without skipping matches", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		const accessor = asAccessor(db);
		const limiter = createRateLimiter();
		const now = "2026-05-11T18:00:00.000Z";

		try {
			const insert = db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES (?, ?, ?, 'person', 'default', 1, 0, ?, ?)`,
			);
			for (let i = 0; i < 250; i += 1) {
				const name = i % 40 === 0 ? `Sender ${i}` : `Project ${i}`;
				insert.run(`ent-${String(i).padStart(3, "0")}`, name, name.toLowerCase(), now, now);
			}

			let cursor: { updatedAt: string; id: string; agentId: string; scanGeneration: number } | undefined;
			let totalMatched = 0;
			let complete = false;
			const seenCursors = new Set<string>();
			for (let pass = 0; pass < 20 && !complete; pass += 1) {
				const result = await pruneGenericEntities(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
					agentId: "default",
					dryRun: true,
					candidateLimit: 1,
					inspectionLimit: 50,
					cursor,
				});
				expect(result.outcome.status).toBe("completed");
				const details = result.details as {
					complete: boolean;
					matched: number;
					cursor: { updatedAt: string; id: string; agentId: string; scanGeneration: number } | null;
				};
				totalMatched += details.matched;
				complete = details.complete;
				if (!complete) {
					expect(details.cursor).not.toBeNull();
					cursor = details.cursor ?? undefined;
					const cursorKey = `${cursor?.updatedAt}:${cursor?.id}`;
					expect(seenCursors.has(cursorKey)).toBe(false);
					seenCursors.add(cursorKey);
				}
			}

			expect(complete).toBe(true);
			expect(totalMatched).toBe(7);
			expect(seenCursors.size).toBeGreaterThan(1);
		} finally {
			db.close();
		}
	});

	it("restarts a resumed cursor when the scan generation changes between calls", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		const accessor = asAccessor(db);
		const limiter = createRateLimiter();
		const now = "2026-05-11T18:00:00.000Z";

		try {
			const insert = db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES (?, ?, ?, 'project', 'default', 1, 0, ?, ?)`,
			);
			for (let i = 0; i < 250; i += 1) {
				const name = `Project ${i}`;
				insert.run(`ent-${String(i).padStart(3, "0")}`, name, name.toLowerCase(), now, now);
			}

			const first = await pruneGenericEntities(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
				agentId: "default",
				dryRun: true,
				candidateLimit: 100,
				inspectionLimit: 50,
			});
			const firstDetails = first.details as {
				complete: boolean;
				cursor: { updatedAt: string; id: string; agentId: string; scanGeneration: number } | null;
			};
			expect(firstDetails.complete).toBe(false);
			expect(firstDetails.cursor).not.toBeNull();
			const cursor = firstDetails.cursor;
			if (cursor === null) throw new Error("first scan did not return a cursor");

			const generationBefore = cursor.scanGeneration;
			db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES ('ent-zzz', 'Sender', 'sender', 'person', 'default', 1, 0, ?, ?)`,
			).run(now, now);
			const generationAfter = db
				.prepare("SELECT generation FROM generic_entity_prune_scan_state WHERE id = 1")
				.get() as { generation: number };
			expect(generationAfter.generation).toBeGreaterThan(generationBefore);

			const resumed = await pruneGenericEntities(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
				agentId: "default",
				dryRun: true,
				candidateLimit: 100,
				inspectionLimit: 500,
				cursor,
			});

			expect(resumed.outcome.status).toBe("completed");
			expect(resumed.details).toMatchObject({
				complete: true,
				matched: 1,
			});
			expect(resumed.message).toContain("Sender");
		} finally {
			db.close();
		}
	});

	it("stops at the server deadline without applying an unscanned plan", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		const baseAccessor = asAccessor(db);
		let readCalls = 0;
		const accessor: DbAccessor = {
			...baseAccessor,
			async withReadDbAsync<T>(fn: (rdb: ReadDb) => T | Promise<T>, options?: ReadAdmissionOptions): Promise<T> {
				readCalls += 1;
				const result = await baseAccessor.withReadDbAsync(fn, options);
				await new Promise<void>((resolve) => setTimeout(resolve, 100));
				return result;
			},
		};
		const limiter = createRateLimiter();
		const now = "2026-05-11T18:00:00.000Z";

		try {
			db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES ('ent-sender', 'Sender', 'sender', 'person', 'default', 12, 0, ?, ?)`,
			).run(now, now);

			const result = await pruneGenericEntities(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
				agentId: "default",
				dryRun: false,
				candidateLimit: 1,
				inspectionLimit: 10,
				deadlineAt: performance.now() + 50,
			});

			expect(result.outcome.status).toBe("completed");
			expect(result.affected).toBe(0);
			expect(readCalls).toBe(1);
			expect(result.details).toMatchObject({ status: "partial", complete: false, inspected: 0, reason: "deadline" });
			expect(db.prepare("SELECT COUNT(*) AS count FROM entities WHERE id = 'ent-sender'").get()).toEqual({
				count: 1,
			});
		} finally {
			db.close();
		}
	});

	it("stops on pressure raised during the final page before deleting candidates", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		const accessor = asAccessor(db, undefined, () => reportEventLoopLag(101));
		const limiter = createRateLimiter();
		const now = "2026-05-11T18:00:00.000Z";

		try {
			db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES ('ent-sender-final', 'Sender', 'sender', 'person', 'default', 1, 0, ?, ?)`,
			).run(now, now);

			const result = await pruneGenericEntities(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
				agentId: "default",
				dryRun: false,
				candidateLimit: 1,
				inspectionLimit: 10,
			});

			expect(result.outcome.status).toBe("partial");
			expect(result.affected).toBe(0);
			expect(result.details).toMatchObject({ complete: false, reason: "pressure", cursor: null });
			expect(db.prepare("SELECT COUNT(*) AS count FROM entities WHERE id = 'ent-sender-final'").get()).toEqual({
				count: 1,
			});
		} finally {
			resetPressureState();
			db.close();
		}
	});

	it("stops between pages when system pressure rises without applying partial candidates", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		let readCalls = 0;
		const accessor = asAccessor(db, undefined, () => {
			readCalls += 1;
			if (readCalls === 1) reportEventLoopLag(101);
		});
		const limiter = createRateLimiter();
		const now = "2026-05-11T18:00:00.000Z";

		try {
			const insert = db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES (?, ?, ?, 'person', 'default', 1, 0, ?, ?)`,
			);
			for (let i = 0; i < 250; i += 1) {
				insert.run(`ent-sender-${String(i).padStart(3, "0")}`, `Sender ${i}`, `sender ${i}`, now, now);
			}

			const result = await pruneGenericEntities(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
				agentId: "default",
				dryRun: false,
				candidateLimit: 200,
				inspectionLimit: 250,
			});

			expect(result.outcome.status).toBe("partial");
			expect(result.affected).toBe(0);
			expect(readCalls).toBe(1);
			expect(result.details).toMatchObject({
				status: "partial",
				complete: false,
				inspected: 100,
				reason: "pressure",
				cursor: null,
			});
			expect((db.prepare("SELECT COUNT(*) AS count FROM entities").get() as { count: number }).count).toBe(250);
		} finally {
			resetPressureState();
			db.close();
		}
	});

	it("stops at request cancellation without persisting a partial candidate set", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		const controller = new AbortController();
		let readCalls = 0;
		const accessor = asAccessor(db, undefined, () => {
			readCalls += 1;
			if (readCalls === 1) setImmediate(() => controller.abort());
		});
		const limiter = createRateLimiter();
		const now = "2026-05-11T18:00:00.000Z";

		try {
			const insert = db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, pinned,  created_at, updated_at)
				 VALUES (?, ?, ?, 'person', 'default', 1, 0, ?, ?)`,
			);
			insert.run("ent-sender", "Sender", "sender", now, now);
			for (let i = 0; i < 150; i += 1) {
				insert.run(`ent-valid-${i}`, `Project ${i}`, `project ${i}`, now, now);
			}

			const result = await pruneGenericEntities(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
				agentId: "default",
				dryRun: false,
				batchSize: 1,
				inspectionLimit: 500,
				signal: controller.signal,
			});

			expect(result.outcome.status).toBe("partial");
			expect(result.affected).toBe(0);
			expect(readCalls).toBe(1);
			expect(result.details).toMatchObject({ status: "partial", complete: false, reason: "cancelled", cursor: null });
			expect(db.prepare("SELECT COUNT(*) AS count FROM entities WHERE id = 'ent-sender'").get()).toEqual({ count: 1 });
		} finally {
			db.close();
		}
	});

	it("revalidates agent ownership and entity state before deleting scanned candidates", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		const accessor = asAccessor(db, undefined, () => {
			queueMicrotask(() => {
				db.prepare(
					`UPDATE entities
					    SET name = 'Project Phoenix', canonical_name = 'project phoenix', agent_id = 'other', updated_at = ?
					  WHERE id = 'ent-sender'`,
				).run("2026-05-12T18:00:00.000Z");
			});
		});
		const limiter = createRateLimiter();
		const now = "2026-05-11T18:00:00.000Z";

		try {
			db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES ('ent-sender', 'Sender', 'sender', 'person', 'default', 12, 0, ?, ?)`,
			).run(now, now);

			const result = await pruneGenericEntities(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
				agentId: "default",
				dryRun: false,
				candidateLimit: 1,
				inspectionLimit: 10,
			});

			expect(result.outcome.status).toBe("completed");
			expect(result.affected).toBe(0);
			expect(result.details).toMatchObject({ complete: false, reason: "changed", matched: 1, cursor: null });
			expect(db.prepare("SELECT name, agent_id FROM entities WHERE id = 'ent-sender'").get()).toEqual({
				name: "Project Phoenix",
				agent_id: "other",
			});
		} finally {
			db.close();
		}
	});
});

async function repairOwnerFixture() {
	const directory = mkdtempSync(join(tmpdir(), "repair-owner-"));
	const path = join(directory, "memory.db");
	openConnection(path, { networkFilesystem: false, now: new Date().toISOString() }).close();
	const owner = createDbOwnerClient({ dbPath: path });
	await owner.initialize(directory);
	registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: path, owner }));
	initDbAccessorLite(
		path,
		"builtin:sqlite-vec",
		() => owner.health(),
		() => {},
	);
	const db = openConnection(path, {
		networkFilesystem: false,
		lock: "external",
		joinEpoch: owner.health().coreEpoch,
		now: new Date().toISOString(),
	});
	return {
		db,
		async close() {
			db.close();
			await closeDbAccessor();
			await closeRegisteredDbOwnerMaintenance();
			await owner.close();
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

describe("requeueDeadJobs", () => {
	let db: Database;
	let accessor: DbAccessor;

	let fixture: Awaited<ReturnType<typeof repairOwnerFixture>>;
	beforeEach(async () => {
		fixture = await repairOwnerFixture();
		db = fixture.db;
		accessor = asAccessor(db);
	});
	afterEach(async () => {
		await fixture.close();
	});

	it("resets dead jobs to pending", async () => {
		insertMemory(db, "mem-1");
		insertJob(db, "job-1", "mem-1", "dead");
		insertJob(db, "job-2", "mem-1", "dead");

		const limiter = createRateLimiter();
		const result = await requeueDeadJobs(accessor, TEST_CFG, CTX_OPERATOR, limiter);

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(2);

		const statuses = db.prepare("SELECT status FROM memory_jobs WHERE memory_id = 'mem-1'").all() as Array<{
			status: string;
		}>;
		expect(statuses.every((r) => r.status === "pending")).toBe(true);
	});

	it("respects maxBatch limit", async () => {
		insertMemory(db, "mem-2");
		for (let i = 0; i < 5; i++) {
			insertJob(db, `job-b-${i}`, "mem-2", "dead");
		}

		const limiter = createRateLimiter();
		const result = await requeueDeadJobs(accessor, TEST_CFG, CTX_OPERATOR, limiter, 3);

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(3);

		const remaining = db.prepare("SELECT COUNT(*) as n FROM memory_jobs WHERE status = 'dead'").get() as { n: number };
		expect(remaining.n).toBe(2);
	});

	it("does not resurrect retired extraction jobs", async () => {
		insertMemory(db, "mem-retired");
		insertJob(db, "job-retired", "mem-retired", "dead", undefined, 3, 3, "extract");

		const result = await requeueDeadJobs(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter());

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(0);
		expect(db.prepare("SELECT status FROM memory_jobs WHERE id = 'job-retired'").get()).toEqual({ status: "dead" });
	});
});

describe("repair --max-batch aggregate cap (#1053)", () => {
	let db: Database;
	let accessor: DbAccessor;

	let fixture: Awaited<ReturnType<typeof repairOwnerFixture>>;
	beforeEach(async () => {
		fixture = await repairOwnerFixture();
		db = fixture.db;
		accessor = asAccessor(db);
	});
	afterEach(async () => {
		await fixture.close();
	});

	function seedBothQueues(count: number): void {
		const now = new Date().toISOString();
		for (let i = 0; i < count; i += 1) {
			const memId = `mem-batch-${i}`;
			insertMemory(db, memId);
			insertJob(db, `mem-job-${i}`, memId, "dead", undefined, 0, 3);
			insertSummaryJob(db, `sum-job-${i}`, "dead", now);
		}
	}

	function countMemoryByStatus(status: string): number {
		const row = db.prepare("SELECT COUNT(*) as n FROM memory_jobs WHERE status = ?").get(status) as { n: number };
		return row.n;
	}

	function countSummaryByStatus(status: string): number {
		const row = db.prepare("SELECT COUNT(*) as n FROM summary_jobs WHERE status = ?").get(status) as { n: number };
		return row.n;
	}

	describe("cancelObsoleteJobs", () => {
		it("default both-queue apply affects at most 1000 total rows (not 2000)", async () => {
			seedBothQueues(1001);

			const result = await cancelObsoleteJobs(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter(), {
				olderThanMs: 0,
			});

			expect(result.outcome.status).toBe("completed");
			expect(result.affected).toBeLessThanOrEqual(1000);
			expect(countMemoryByStatus("cancelled")).toBe(1000);
			expect(countSummaryByStatus("cancelled")).toBe(0);
		});

		it("--max-batch 50 affects at most 50 total rows across both queues", async () => {
			seedBothQueues(1001);

			const result = await cancelObsoleteJobs(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter(), {
				olderThanMs: 0,
				maxBatch: 50,
			});

			expect(result.outcome.status).toBe("completed");
			expect(result.affected).toBeLessThanOrEqual(50);
			expect(countMemoryByStatus("cancelled")).toBe(50);
			expect(countSummaryByStatus("cancelled")).toBe(0);
		});

		it("single-table selection still affects up to the requested cap from the memory table", async () => {
			seedBothQueues(1001);

			const result = await cancelObsoleteJobs(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter(), {
				olderThanMs: 0,
				maxBatch: 50,
				tables: ["memory"],
			});

			expect(result.outcome.status).toBe("completed");
			expect(result.affected).toBe(50);
			expect(countMemoryByStatus("cancelled")).toBe(50);
		});

		it("dry-run preview is selected from the same globally bounded set as apply", async () => {
			seedBothQueues(1001);

			const result = await cancelObsoleteJobs(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter(), {
				olderThanMs: 0,
				maxBatch: 50,
				dryRun: true,
			});

			expect(result.outcome.status).toBe("completed");
			expect(result.affected).toBe(0);
			expect(result.totalMatching).toBe(1001);
			expect(result.preview?.length ?? 0).toBeLessThanOrEqual(50);
			expect(result.preview?.every((id) => id.startsWith("memory_jobs:mem-job-"))).toBe(true);
			expect(countMemoryByStatus("cancelled")).toBe(0);
			expect(countSummaryByStatus("cancelled")).toBe(0);
		});
	});

	describe("pruneTerminalJobs", () => {
		it("default both-queue apply affects at most 1000 total rows (not 2000)", async () => {
			seedBothQueues(1001);

			const result = await pruneTerminalJobs(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter(), {
				retentionMs: 0,
			});

			expect(result.outcome.status).toBe("completed");
			expect(result.affected).toBeLessThanOrEqual(1000);
			expect(countMemoryByStatus("dead")).toBe(1);
			expect(countSummaryByStatus("dead")).toBe(1001);
		});

		it("--max-batch 50 affects at most 50 total rows across both queues", async () => {
			seedBothQueues(1001);

			const result = await pruneTerminalJobs(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter(), {
				retentionMs: 0,
				maxBatch: 50,
			});

			expect(result.outcome.status).toBe("completed");
			expect(result.affected).toBeLessThanOrEqual(50);
			expect(countMemoryByStatus("dead")).toBe(951);
			expect(countSummaryByStatus("dead")).toBe(1001);
		});

		it("single-table selection still affects up to the requested cap from the memory table", async () => {
			seedBothQueues(1001);

			const result = await pruneTerminalJobs(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter(), {
				retentionMs: 0,
				maxBatch: 50,
				tables: ["memory"],
			});

			expect(result.outcome.status).toBe("completed");
			expect(result.affected).toBe(50);
			expect(countMemoryByStatus("dead")).toBe(951);
		});

		it("dry-run preview is selected from the same globally bounded set as apply", async () => {
			seedBothQueues(1001);

			const result = await pruneTerminalJobs(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter(), {
				retentionMs: 0,
				maxBatch: 50,
				dryRun: true,
			});

			expect(result.outcome.status).toBe("completed");
			expect(result.affected).toBe(0);
			expect(result.totalMatching).toBe(1001);
			expect(result.preview?.length ?? 0).toBeLessThanOrEqual(50);
			expect(result.preview?.every((id) => id.startsWith("memory_jobs:mem-job-"))).toBe(true);
			expect(countMemoryByStatus("dead")).toBe(1001);
			expect(countSummaryByStatus("dead")).toBe(1001);
		});
	});
});

describe("releaseStaleLeases", () => {
	let db: Database;
	let accessor: DbAccessor;
	let owner: ReturnType<typeof createDbOwnerClient>;
	let directory: string;

	beforeEach(async () => {
		directory = mkdtempSync(join(tmpdir(), "lease-repair-owner-"));
		const path = join(directory, "memory.db");
		const initial = openConnection(path, { networkFilesystem: false, now: new Date().toISOString() });
		initial.close();
		owner = createDbOwnerClient({ dbPath: path });
		await owner.initialize(directory);
		db = openConnection(path, {
			networkFilesystem: false,
			lock: "external",
			joinEpoch: owner.health().coreEpoch,
			now: new Date().toISOString(),
		});
		accessor = asAccessor(db);
	});
	afterEach(async () => {
		db.close();
		await owner.close();
		rmSync(directory, { recursive: true, force: true });
	});

	it("releases stale leased jobs back to pending", async () => {
		insertMemory(db, "mem-3");
		const staleAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
		insertJob(db, "job-stale", "mem-3", "leased", staleAt);
		const freshAt = new Date(Date.now() - 1000).toISOString();
		insertJob(db, "job-fresh", "mem-3", "leased", freshAt);

		const cfg = { ...TEST_CFG, worker: { ...TEST_CFG.worker, leaseTimeoutMs: 5 * 60 * 1000 } };
		const limiter = createRateLimiter();
		const result = await releaseStaleLeases(accessor, cfg, CTX_OPERATOR, limiter, owner);

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(1);

		const stale = db.prepare("SELECT status, leased_at FROM memory_jobs WHERE id = 'job-stale'").get() as {
			status: string;
			leased_at: string | null;
		};
		expect(stale.status).toBe("pending");
		expect(stale.leased_at).toBeNull();

		const fresh = db.prepare("SELECT status FROM memory_jobs WHERE id = 'job-fresh'").get() as { status: string };
		expect(fresh.status).toBe("leased");
	});

	it("dead-letters stale leases that already exhausted max attempts", async () => {
		insertMemory(db, "mem-4");

		const staleAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
		insertJob(db, "job-exhausted", "mem-4", "leased", staleAt, 3, 3);

		const cfg = { ...TEST_CFG, worker: { ...TEST_CFG.worker, leaseTimeoutMs: 5 * 60 * 1000 } };
		const limiter = createRateLimiter();
		const result = await releaseStaleLeases(accessor, cfg, CTX_OPERATOR, limiter, owner);

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(1);
		expect(result.message).toContain("dead-lettered 1 exhausted job(s)");

		const job = db
			.prepare("SELECT status, leased_at, failed_at, error FROM memory_jobs WHERE id = 'job-exhausted'")
			.get() as
			| {
					status: string;
					leased_at: string | null;
					failed_at: string | null;
					error: string | null;
			  }
			| undefined;
		expect(job?.status).toBe("dead");
		expect(job?.leased_at).toBeNull();
		expect(job?.failed_at).not.toBeNull();
		expect(job?.error).toBe("lease expired before completion");
	});
});

describe("checkFtsConsistency", () => {
	let db: Database;
	let accessor: DbAccessor;
	let asyncWriterUsed = false;

	beforeEach(() => {
		db = createMigrationDb(":memory:");
		asyncWriterUsed = false;
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		accessor = asAccessor(db, () => {
			asyncWriterUsed = true;
		});
		resetFtsRebuildConfirmation();
	});

	afterEach(() => {
		db.close();
	});

	it("reports consistent FTS when counts match", async () => {
		insertMemory(db, "mem-fts-ok");
		const limiter = createRateLimiter();
		const result = await checkFtsConsistency(accessor, TEST_CFG, CTX_OPERATOR, limiter, false);

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(0);
		expect(result.message).toMatch(/consistent/);
	});

	it("runs rebuild without error when repair=true", async () => {
		insertMemory(db, "mem-fts-rebuild");
		const limiter = createRateLimiter();
		const result = await checkFtsConsistency(accessor, TEST_CFG, CTX_OPERATOR, limiter, true);
		expect(result.outcome.status).toBe("completed");
	});

	it("detects unicode61 tokenizer drift", async () => {
		insertMemory(db, "We celebrate wins together");
		installMemoriesFtsWithTokenizer(db);
		const limiter = createRateLimiter();
		const result = await checkFtsConsistency(accessor, TEST_CFG, CTX_OPERATOR, limiter, false);

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(1);
		expect(result.message).toMatch(/tokenizer drift/i);
		expect(readMemoriesFtsSql(toFtsSchemaQueryDb(db))).toContain("tokenize='unicode61'");
	});

	it("repairs unicode61 tokenizer drift to porter stemming when repair=true", async () => {
		insertMemory(db, "We celebrate wins together");
		installMemoriesFtsWithTokenizer(db);
		const limiter = createRateLimiter();
		const result = await checkFtsConsistency(accessor, TEST_CFG, CTX_OPERATOR, limiter, true);

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(1);
		expect(result.message).toMatch(/porter unicode61 tokenizer/i);

		const sql = readMemoriesFtsSql(toFtsSchemaQueryDb(db));
		expect(sql).toContain("tokenize='porter unicode61'");
	});

	it("does not treat legitimate tombstones as FTS corruption", async () => {
		insertMemory(db, "mem-fts-tombstone");
		insertMemory(db, "mem-fts-tombstone-deleted");
		db.prepare("UPDATE memories SET is_deleted = 1 WHERE id = ?").run("mem-fts-tombstone-deleted");

		const result = await checkFtsConsistency(accessor, TEST_CFG, CTX_DAEMON, createRateLimiter(), true);
		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(0);
		expect(result.message).toMatch(/consistent/);
		expect(repairAuditCount(db, "checkFtsConsistency")).toBe(0);
	});

	it("defers autonomous repair until a genuine mismatch persists", async () => {
		insertMemory(db, "mem-fts-deferred");
		insertMemory(db, "mem-fts-deferred-missing");
		installMemoriesFtsWithTokenizer(db, "mem-fts-deferred", "porter unicode61");

		const first = await checkFtsConsistency(accessor, TEST_CFG, CTX_DAEMON, createRateLimiter(), true);
		expect(first.outcome.status).toBe("completed");
		expect(first.affected).toBe(0);
		expect(first.message).toMatch(/deferred/i);
		expect(asyncWriterUsed).toBe(false);
		expect(repairAuditCount(db, "checkFtsConsistency")).toBe(0);

		const second = await checkFtsConsistency(accessor, TEST_CFG, CTX_DAEMON, createRateLimiter(), true);
		expect(second.outcome.status).toBe("completed");
		expect(second.affected).toBe(1);
		expect(second.message).toMatch(/rebuilt/i);
		expect(asyncWriterUsed).toBe(true);
		expect(repairAuditCount(db, "checkFtsConsistency")).toBe(1);
	});

	it("repairs a genuinely incomplete FTS index", async () => {
		insertMemory(db, "mem-fts-corrupt-indexed");
		insertMemory(db, "mem-fts-corrupt-missing");
		installMemoriesFtsWithTokenizer(db, "mem-fts-corrupt-indexed", "porter unicode61");

		const result = await checkFtsConsistency(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter(), true);
		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(1);
		expect(result.message).toMatch(/rebuilt/);
		expect(asyncWriterUsed).toBe(true);
		expect(repairAuditCount(db, "checkFtsConsistency")).toBe(1);
		expect(db.prepare("SELECT COUNT(*) AS count FROM memories_fts_docsize").get()).toEqual({ count: 2 });
	});

	it("coalesces concurrent FTS rebuilds through one async write", async () => {
		insertMemory(db, "mem-fts-concurrent-indexed");
		insertMemory(db, "mem-fts-concurrent-missing");
		installMemoriesFtsWithTokenizer(db, "mem-fts-concurrent-indexed", "porter unicode61");

		const results = await Promise.all([
			checkFtsConsistency(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter(), true),
			checkFtsConsistency(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter(), true),
		]);

		expect(results.filter((result) => result.affected === 1)).toHaveLength(1);
		expect(results.filter((result) => /already in progress/i.test(result.message))).toHaveLength(1);
		expect(asyncWriterUsed).toBe(true);
		expect(repairAuditCount(db, "checkFtsConsistency")).toBe(1);
	});
});

describe("rebuildDerivedIndexes", () => {
	let db: Database;
	let accessor: DbAccessor;
	let embedded: string[];
	const embed = async (content: string): Promise<number[]> => {
		embedded.push(content);
		return [0.1, 0.2, 0.3];
	};
	const rebuild = (integrity: RebuildIndexesResult["integrity"]) =>
		rebuildDerivedIndexes(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter(), embed, TEST_EMBEDDING_CFG, integrity);

	beforeEach(() => {
		db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		ensureVecTable(db);
		accessor = asAccessor(db);
		resetFtsRebuildConfirmation();
		embedded = [];
		insertMemory(db, "mem-indexed");
		insertMemory(db, "mem-missing");
		installMemoriesFtsWithTokenizer(db, "mem-indexed", "porter unicode61");
	});

	afterEach(() => {
		db.close();
	});

	it("repairs the full-text index when the integrity check passes", async () => {
		const result = await rebuild({ ok: true, messages: [] });
		expect(result.integrity.ok).toBe(true);
		expect(result.fts.repaired).toBe(true);
		expect(result.summary).toStartWith("integrity: ok · FTS: repaired");
		expect(embedded).not.toEqual([]);
	});

	it("writes nothing when the integrity check fails", async () => {
		const integrity = { ok: false, messages: ["CHECK constraint failed in broken"] };
		const result = await rebuild(integrity);
		expect(result.integrity).toEqual(integrity);
		expect(result.fts.repaired).toBe(false);
		expect(result.summary).toStartWith("blocked: integrity check found 1 issue(s)");
		expect(embedded).toEqual([]);
		expect(db.prepare("SELECT COUNT(*) AS count FROM memories_fts_docsize").get()).toEqual({ count: 1 });
		expect(repairAuditCount(db, "checkFtsConsistency")).toBe(0);
	});
});

describe("reembedMissingMemories", () => {
	let db: Database;
	let accessor: DbAccessor;

	beforeEach(() => {
		db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		db.exec("DROP INDEX IF EXISTS idx_memories_content_hash_unique");
		accessor = asAccessor(db);
	});

	afterEach(() => {
		db.close();
	});

	for (const migration of [false, true]) {
		it(`inherits stored memory compartments during ${migration ? "model migration" : "missing embedding repair"}`, async () => {
			db.prepare("SELECT vec_version()").get();
			db.exec(
				"DROP TABLE IF EXISTS vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3] distance_metric=cosine)",
			);
			insertMemory(db, "classified-repair", "default", "classified-repair-hash");
			db.prepare(
				"INSERT INTO classifications(id,name,created_at,updated_at) VALUES ('cls_repair','Repair','now','now')",
			).run();
			const compartment = compartmentFor(db, ["cls_repair"]);
			db.prepare("UPDATE memories SET compartment_id = ?, embedding_model = ? WHERE id = 'classified-repair'").run(
				compartment,
				migration ? "old-model" : null,
			);
			accessor.withWriteTx((writeDb) => ensureEmbeddingIndexState(writeDb, TEST_EMBEDDING_CFG));
			const repair = migration ? reembedModelMigration : reembedMissingMemories;
			const result = await repair(
				accessor,
				TEST_CFG,
				CTX_DAEMON,
				createRateLimiter(),
				async () => [1, 0, 0],
				TEST_EMBEDDING_CFG,
				"default",
				10,
			);
			expect(result.affected).toBe(1);
			expect(
				db.prepare("SELECT agent_id, compartment_id FROM embeddings WHERE source_id = 'classified-repair'").get(),
			).toEqual({ agent_id: "default", compartment_id: compartment });
			expect(db.prepare("SELECT count(*) n FROM vec_embeddings").get()).toEqual({ n: 0 });
			expect(db.prepare(`SELECT count(*) n FROM vec_embeddings__c${compartment}`).get()).toEqual({ n: 1 });
		});
	}

	it("preserves a committed memory when embedding persistence fails, then retries idempotently", async () => {
		insertMemory(db, "mem-write-failure");
		let failWrite = true;
		const flakyAccessor: DbAccessor = {
			...accessor,
			withWriteTx<T>(fn: (wdb: WriteDb) => T): T {
				if (failWrite) {
					failWrite = false;
					throw new Error("simulated embedding persistence failure");
				}
				return accessor.withWriteTx(fn);
			},
			withWriteTxAsync<T>(fn: (wdb: WriteDb) => T): Promise<T> {
				return Promise.resolve().then(() => flakyAccessor.withWriteTx(fn));
			},
		};

		const first = reembedMissingMemories(
			flakyAccessor,
			TEST_CFG,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			1,
			false,
		);
		await expect(first).rejects.toThrow("simulated embedding persistence failure");
		expect(db.prepare("SELECT id FROM memories WHERE id = ?").get("mem-write-failure")).toBeTruthy();
		expect(db.prepare("SELECT id FROM embeddings WHERE source_id = ?").get("mem-write-failure")).toBeNull();

		const second = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			1,
			false,
		);
		expect(second.outcome.status).toBe("completed");
		expect(second.affected).toBe(1);
		expect(db.prepare("SELECT id FROM embeddings WHERE source_id = ?").get("mem-write-failure")).toBeTruthy();
	});

	it("resolves the active profile before writing, instead of comparing the raw configured fingerprint", async () => {
		insertMemory(db, "mem-named-profile");
		const rawCfg: EmbeddingConfig = { ...TEST_EMBEDDING_CFG, model: "nomic-embed-text:v1.5" };
		accessor.withWriteTx((writeDb) => {
			ensureEmbeddingIndexState(writeDb, rawCfg);
			const namedProfile = {
				fingerprint: embeddingProfileFingerprint({ ...rawCfg, profile: "nomic-embed-text-v1.5" }),
				provider: rawCfg.provider,
				model: rawCfg.model,
				dimensions: rawCfg.dimensions,
				baseUrl: rawCfg.base_url,
				profile: "nomic-embed-text-v1.5",
			};
			writeDb
				.prepare("UPDATE embedding_index_state SET active_profile_json = ? WHERE id = 1")
				.run(JSON.stringify(namedProfile));
		});

		const seenCfgs: EmbeddingConfig[] = [];
		const result = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			createRateLimiter(),
			async (_content, cfg) => {
				seenCfgs.push(cfg);
				return [0.1, 0.2, 0.3];
			},
			rawCfg,
			"default",
			10,
			false,
		);

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(1);
		expect(db.prepare("SELECT id FROM embeddings WHERE source_id = 'mem-named-profile'").get()).toBeTruthy();
		expect(seenCfgs[0]?.profile).toBe("nomic-embed-text-v1.5");
	});

	it("reconciles canonical embedding state after a mid-write vector-index failure", async () => {
		ensureVecTable(db);
		insertMemory(db, "mem-mid-write");
		db.exec(`
			CREATE TRIGGER reject_vec_insert
			BEFORE INSERT ON vec_embeddings
			BEGIN SELECT RAISE(ABORT, 'simulated mid-write vector failure'); END
		`);

		let providerCalls = 0;
		const first = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => {
				providerCalls++;
				return [0.1, 0.2, 0.3];
			},
			TEST_EMBEDDING_CFG,
			"default",
			1,
			false,
		);

		expect(first.outcome.status).toBe("completed");
		expect(first.affected).toBe(1);
		expect(providerCalls).toBe(1);
		expect(db.prepare("SELECT id FROM memories WHERE id = 'mem-mid-write' AND is_deleted = 0").get()).toBeTruthy();
		expect(db.prepare("SELECT source_id FROM embeddings WHERE source_id = 'mem-mid-write'").all()).toHaveLength(1);
		expect(db.prepare("SELECT id FROM vec_embeddings").all()).toHaveLength(0);
		db.exec("DROP TRIGGER reject_vec_insert");
		const repaired = await resyncVectorIndex(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter());
		expect(repaired.outcome.status).toBe("completed");
		expect(repaired.affected).toBe(1);
		expect(db.prepare("SELECT id FROM vec_embeddings").all()).toHaveLength(1);
		expect(db.prepare("SELECT source_id FROM embeddings WHERE source_id = 'mem-mid-write'").all()).toHaveLength(1);
		db.prepare("UPDATE memories SET is_deleted = 1 WHERE id = 'mem-mid-write'").run();
		db.exec(`
			CREATE TRIGGER reject_vec_delete
			BEFORE DELETE ON vec_embeddings
			BEGIN SELECT RAISE(ABORT, 'simulated mid-write vector delete failure'); END
		`);
		await expect(cleanOrphanedEmbeddings(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter())).rejects.toThrow(
			"failed to reconcile vec_embeddings before orphan cleanup",
		);
		expect(db.prepare("SELECT id FROM embeddings WHERE source_id = 'mem-mid-write'").all()).toHaveLength(1);
		expect(db.prepare("SELECT id FROM vec_embeddings").all()).toHaveLength(1);

		db.exec("DROP TRIGGER reject_vec_delete");
		const cleaned = await cleanOrphanedEmbeddings(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter());
		expect(cleaned.outcome.status).toBe("completed");
		expect(cleaned.affected).toBe(1);
		expect(db.prepare("SELECT id FROM embeddings WHERE source_id = 'mem-mid-write'").all()).toHaveLength(0);
		expect(db.prepare("SELECT id FROM vec_embeddings").all()).toHaveLength(0);
	});

	it("repairs equal-hash memories without probing another agent parent", async () => {
		ensureVecTable(db);
		const sharedHash = "cross-agent-shared-hash";
		insertMemory(db, "mem-a", "agent-a", sharedHash);
		insertMemory(db, "mem-b", "agent-b", sharedHash);
		insertMemory(db, "mem-b-unique", "agent-b", "agent-b-unique-hash");
		insertEmbedding(db, {
			id: "emb-a",
			contentHash: sharedHash,
			sourceId: "mem-a",
			vector: [0.9, 0.8, 0.7],
			agentId: "agent-a",
		});
		const before = db
			.prepare("SELECT vector, chunk_text, source_id, agent_id, dimensions FROM embeddings WHERE id = 'emb-a'")
			.get();
		const selected: string[] = [];

		const result = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_AGENT,
			createRateLimiter(),
			async (content) => {
				selected.push(content);
				return [0.1, 0.2, 0.3];
			},
			TEST_EMBEDDING_CFG,
			"agent-b",
			10,
			false,
			false,
		);

		expect(selected.sort()).toEqual(["content for mem-b", "content for mem-b-unique"]);
		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(2);
		expect(result.details).toEqual({ selected: 2, failed: 0, stale: 0, crossAgentHashConflicts: 0 });
		expect(result.message).not.toContain("embedding provider returned no vectors");
		expect(
			db.prepare("SELECT source_id FROM embeddings WHERE content_hash = ? ORDER BY source_id").all(sharedHash),
		).toEqual([{ source_id: "mem-a" }, { source_id: "mem-b" }]);
		const after = db
			.prepare("SELECT vector, chunk_text, source_id, agent_id, dimensions FROM embeddings WHERE id = 'emb-a'")
			.get();
		expect(after).toEqual(before);
	});

	it("resumes parent-scoped equal-hash repairs without starving later memories", async () => {
		ensureVecTable(db);
		const sharedHash = "starving-cross-agent-hash";
		insertMemory(db, "mem-owner", "agent-a", sharedHash);
		insertMemory(db, "mem-conflict", "agent-b", sharedHash);
		insertMemory(db, "mem-repairable", "agent-b", "agent-b-repairable-hash");
		const old = new Date(Date.now() - 2_000).toISOString();
		const newer = new Date(Date.now() - 1_000).toISOString();
		db.prepare("UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?").run(old, old, "mem-conflict");
		db.prepare("UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?").run(newer, newer, "mem-repairable");
		insertEmbedding(db, {
			id: "emb-owner",
			contentHash: sharedHash,
			sourceId: "mem-owner",
			vector: [0.9, 0.8, 0.7],
			agentId: "agent-a",
		});
		const beforeOwner = db
			.prepare("SELECT vector, chunk_text, source_id, agent_id, dimensions FROM embeddings WHERE id = 'emb-owner'")
			.get();
		const providerInputs: string[] = [];
		const cfg = { ...TEST_CFG, repair: { ...TEST_CFG.repair, reembedCooldownMs: 0 } };

		const result = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_AGENT,
			createRateLimiter(),
			async (content) => {
				providerInputs.push(content);
				return [0.1, 0.2, 0.3];
			},
			TEST_EMBEDDING_CFG,
			"agent-b",
			1,
			false,
			true,
		);

		expect(providerInputs).toEqual(["content for mem-conflict"]);
		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(1);
		expect(result.details).toMatchObject({
			selected: 1,
			failed: 0,
			stale: 0,
			crossAgentHashConflicts: 0,
			status: "running",
			remaining: 1,
		});
		const operationId = result.details?.operationId;
		expect(typeof operationId).toBe("string");

		const conflict = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_AGENT,
			createRateLimiter(),
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"agent-b",
			1,
			false,
			true,
			operationId as string,
		);

		expect(conflict.outcome.status).toBe("completed");
		expect(conflict.affected).toBe(1);
		expect(conflict.details).toMatchObject({
			selected: 1,
			failed: 0,
			stale: 0,
			crossAgentHashConflicts: 0,
			status: "complete",
		});
		expect(db.prepare("SELECT source_id FROM embeddings WHERE source_id = 'mem-repairable'").get()).toBeTruthy();
		expect(db.prepare("SELECT source_id FROM embeddings WHERE source_id = 'mem-conflict'").get()).toBeTruthy();
		expect(
			db.prepare("SELECT source_id FROM embeddings WHERE content_hash = ? ORDER BY source_id").all(sharedHash),
		).toEqual([{ source_id: "mem-conflict" }, { source_id: "mem-owner" }]);
		const afterOwner = db
			.prepare("SELECT vector, chunk_text, source_id, agent_id, dimensions FROM embeddings WHERE id = 'emb-owner'")
			.get();
		expect(afterOwner).toEqual(beforeOwner);
	});

	it("skips stale vectors when content changes during provider work", async () => {
		insertMemory(db, "mem-content-race");
		let providerStarted!: () => void;
		const providerReady = new Promise<void>((resolve) => {
			providerStarted = resolve;
		});
		let releaseProvider!: () => void;
		const providerReleased = new Promise<void>((resolve) => {
			releaseProvider = resolve;
		});

		const repair = reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_DAEMON,
			createRateLimiter(),
			async () => {
				providerStarted();
				await providerReleased;
				return [0.1, 0.2, 0.3];
			},
			TEST_EMBEDDING_CFG,
			"default",
			1,
		);

		await providerReady;
		const changedHash = normalizeAndHashContent("new content for mem-content-race").contentHash;
		db.prepare("UPDATE memories SET content = ?, content_hash = ? WHERE id = ?").run(
			"new content for mem-content-race",
			changedHash,
			"mem-content-race",
		);
		releaseProvider();

		const result = await repair;
		expect(result.outcome.status).not.toBe("completed");
		expect(result.affected).toBe(0);
		expect(result.message).toMatch(/re-embedded 0/);
		expect(db.prepare("SELECT id FROM embeddings WHERE source_id = ?").get("mem-content-race")).toBeNull();
	});

	it("skips stale vectors when ownership changes during provider work", async () => {
		insertMemory(db, "mem-agent-race", "agent-a");
		let providerStarted!: () => void;
		const providerReady = new Promise<void>((resolve) => {
			providerStarted = resolve;
		});
		let releaseProvider!: () => void;
		const providerReleased = new Promise<void>((resolve) => {
			releaseProvider = resolve;
		});

		const repair = reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_DAEMON,
			createRateLimiter(),
			async () => {
				providerStarted();
				await providerReleased;
				return [0.1, 0.2, 0.3];
			},
			TEST_EMBEDDING_CFG,
			"agent-a",
			1,
		);

		await providerReady;
		db.prepare("UPDATE memories SET agent_id = ? WHERE id = ?").run("agent-b", "mem-agent-race");
		releaseProvider();

		const result = await repair;
		expect(result.outcome.status).not.toBe("completed");
		expect(result.affected).toBe(0);
		expect(result.message).toMatch(/changed during provider work/);
		expect(db.prepare("SELECT id FROM embeddings WHERE source_id = ?").get("mem-agent-race")).toBeNull();
	});

	it("does not persist a batch after durable lease ownership changes", async () => {
		insertMemory(db, "mem-lease-race");
		let providerStarted!: () => void;
		const providerReady = new Promise<void>((resolve) => {
			providerStarted = resolve;
		});
		let releaseProvider!: () => void;
		const providerReleased = new Promise<void>((resolve) => {
			releaseProvider = resolve;
		});

		const repair = reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => {
				providerStarted();
				await providerReleased;
				return [0.1, 0.2, 0.3];
			},
			TEST_EMBEDDING_CFG,
			"default",
			1,
		);

		await providerReady;
		db.prepare("UPDATE embedding_repair_budget SET lease_id = ?, lease_expires_at = ? WHERE id = 1").run(
			"replacement-lease",
			new Date(Date.now() + 60 * 60_000).toISOString(),
		);
		releaseProvider();

		const result = await repair;
		expect(result.outcome.status).not.toBe("completed");
		expect(result.affected).toBe(0);
		expect(result.message).toMatch(/lease was lost before persistence/);
		expect(result.details).toMatchObject({ leaseLost: true });
		expect(db.prepare("SELECT id FROM embeddings WHERE source_id = ?").get("mem-lease-race")).toBeNull();
	});

	it("rejects an empty memory agent_id on missing-memory repair", async () => {
		insertMemory(db, "mem-empty-agent", "");

		const result = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_DAEMON,
			createRateLimiter(),
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			1,
		);

		expect(result.affected).toBe(0);
		expect(db.prepare("SELECT agent_id FROM embeddings WHERE source_id = ?").get("mem-empty-agent")).toBeNull();
	});

	it("migrates an owned parent without overwriting another agent hash cache", async () => {
		const migrationDb = createMigrationDb(":memory:");
		runMigrations(migrationDb as unknown as Parameters<typeof runMigrations>[0]);
		ensureVecTable(migrationDb);
		const migrationAccessor = asAccessor(migrationDb);
		const now = new Date().toISOString();
		migrationDb
			.prepare(
				`INSERT INTO memories (id, content, content_hash, agent_id, embedding_model, type, created_at, updated_at, updated_by)
			 VALUES ('migration-agent-a', 'agent a content', 'shared-migration-hash', 'agent-a', 'model-a', 'fact', ?, ?, 'test')`,
			)
			.run(now, now);
		insertEmbedding(migrationDb, {
			id: "emb-agent-b",
			contentHash: "shared-migration-hash",
			sourceId: "agent-b-memory",
			vector: [0.9, 0.8, 0.7],
			agentId: "agent-b",
		});
		migrationAccessor.withWriteTx((writeDb) =>
			ensureEmbeddingIndexState(writeDb, { ...TEST_EMBEDDING_CFG, model: "model-b" }),
		);
		const before = migrationDb
			.prepare("SELECT vector, chunk_text, source_id, agent_id, dimensions FROM embeddings WHERE id = 'emb-agent-b'")
			.get();

		const result = await reembedModelMigration(
			migrationAccessor,
			TEST_CFG,
			CTX_DAEMON,
			createRateLimiter(),
			async () => [0.1, 0.2, 0.3],
			{ ...TEST_EMBEDDING_CFG, model: "model-b" },
			"agent-a",
			10,
		);

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(1);
		expect(
			migrationDb
				.prepare(
					"SELECT source_id,agent_id FROM embeddings WHERE source_type='memory' AND source_id='migration-agent-a' AND agent_id='agent-a'",
				)
				.get(),
		).toEqual({ source_id: "migration-agent-a", agent_id: "agent-a" });
		expect(migrationDb.prepare("SELECT embedding_model FROM memories WHERE id = 'migration-agent-a'").get()).toEqual({
			embedding_model: "model-b",
		});
		expect(
			migrationDb
				.prepare("SELECT vector, chunk_text, source_id, agent_id, dimensions FROM embeddings WHERE id = 'emb-agent-b'")
				.get(),
		).toEqual(before);
		migrationDb.close();
	});

	it("persists agent_id on new migration embeddings", async () => {
		const migrationDb = createMigrationDb(":memory:");
		runMigrations(migrationDb as unknown as Parameters<typeof runMigrations>[0]);
		ensureVecTable(migrationDb);
		const migrationAccessor = asAccessor(migrationDb);
		const now = new Date().toISOString();
		migrationDb
			.prepare(
				`INSERT INTO memories (id, content, content_hash, agent_id, embedding_model, type, created_at, updated_at, updated_by)
			 VALUES ('migration-agent-a-new', 'agent a content', 'agent-a-migration-hash', 'agent-a', 'model-a', 'fact', ?, ?, 'test')`,
			)
			.run(now, now);
		const target = { ...TEST_EMBEDDING_CFG, model: "model-b" };
		migrationAccessor.withWriteTx((writeDb) => ensureEmbeddingIndexState(writeDb, target));

		const result = await reembedModelMigration(
			migrationAccessor,
			TEST_CFG,
			CTX_DAEMON,
			createRateLimiter(),
			async () => [0.1, 0.2, 0.3],
			target,
			"agent-a",
			10,
		);

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(1);
		expect(
			migrationDb.prepare("SELECT agent_id FROM embeddings WHERE content_hash = ?").get("agent-a-migration-hash"),
		).toEqual({
			agent_id: "agent-a",
		});
		migrationDb.close();
	});

	it("rejects an empty memory agent_id on migration repair", async () => {
		const migrationDb = createMigrationDb(":memory:");
		runMigrations(migrationDb as unknown as Parameters<typeof runMigrations>[0]);
		ensureVecTable(migrationDb);
		const migrationAccessor = asAccessor(migrationDb);
		const now = new Date().toISOString();
		migrationDb
			.prepare(
				`INSERT INTO memories (id, content, content_hash, agent_id, embedding_model, type, created_at, updated_at, updated_by)
				 VALUES ('migration-empty-agent', 'empty agent content', 'empty-agent-hash', '', 'model-a', 'fact', ?, ?, 'test')`,
			)
			.run(now, now);
		const target = { ...TEST_EMBEDDING_CFG, model: "model-b" };
		migrationAccessor.withWriteTx((writeDb) => ensureEmbeddingIndexState(writeDb, target));

		const result = await reembedModelMigration(
			migrationAccessor,
			TEST_CFG,
			CTX_DAEMON,
			createRateLimiter(),
			async () => [0.1, 0.2, 0.3],
			target,
			"default",
			10,
		);

		expect(result.affected).toBe(0);
		expect(
			migrationDb.prepare("SELECT agent_id FROM embeddings WHERE content_hash = ?").get("empty-agent-hash"),
		).toBeNull();
		migrationDb.close();
	});

	it("skips stale vectors when promotion happens during provider work", async () => {
		insertMemory(db, "mem-promotion-race");
		accessor.withWriteTx((writeDb) => ensureEmbeddingIndexState(writeDb, TEST_EMBEDDING_CFG));
		let providerStarted!: () => void;
		const providerReady = new Promise<void>((resolve) => {
			providerStarted = resolve;
		});
		let releaseProvider!: () => void;
		const providerReleased = new Promise<void>((resolve) => {
			releaseProvider = resolve;
		});

		const repair = reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_DAEMON,
			createRateLimiter(),
			async () => {
				providerStarted();
				await providerReleased;
				return [0.1, 0.2, 0.3];
			},
			TEST_EMBEDDING_CFG,
			"default",
			1,
		);

		await providerReady;
		const promoted = { ...TEST_EMBEDDING_CFG, model: "promoted-model" };
		db.prepare("UPDATE embedding_index_state SET active_profile_json = ? WHERE id = 1").run(
			JSON.stringify({
				fingerprint: embeddingProfileFingerprint(promoted),
				provider: promoted.provider,
				model: promoted.model,
				dimensions: promoted.dimensions,
				baseUrl: promoted.base_url,
			}),
		);
		releaseProvider();

		const result = await repair;
		expect(result.outcome.status).not.toBe("completed");
		expect(result.message).toMatch(/skipped stale vectors/);
		expect(db.prepare("SELECT id FROM embeddings WHERE source_id = ?").get("mem-promotion-race")).toBeNull();
		expect(db.prepare("SELECT embedding_model FROM memories WHERE id = ?").get("mem-promotion-race")).toEqual({
			embedding_model: null,
		});
	});

	it("repairs memories even when content_hash is NULL", async () => {
		insertMemory(db, "mem-null-hash");

		const limiter = createRateLimiter();
		const result = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			limiter,
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			10,
			false,
			false,
		);

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(1);

		const embedded = db.prepare("SELECT content_hash FROM embeddings WHERE source_id = ?").get("mem-null-hash") as
			| { content_hash: string }
			| undefined;
		expect(embedded?.content_hash).toBeTruthy();
	});

	it("writes content_hash back to memories row when it was NULL -- null-hash memory does not reappear in subsequent backfill passes", async () => {
		db.exec(
			`CREATE INDEX IF NOT EXISTS idx_memories_content_hash_unique
			 ON memories(content_hash) WHERE content_hash IS NOT NULL AND is_deleted = 0`,
		);
		insertMemory(db, "mem-write-back");
		const before = db.prepare("SELECT content_hash FROM memories WHERE id = 'mem-write-back'").get() as {
			content_hash: string | null;
		};
		expect(before.content_hash).toBeNull();

		const limiter = createRateLimiter();
		await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			limiter,
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			10,
			false,
		);
		const after = db.prepare("SELECT content_hash FROM memories WHERE id = 'mem-write-back'").get() as {
			content_hash: string | null;
		};
		expect(typeof after.content_hash).toBe("string");
		expect((after.content_hash ?? "").length).toBeGreaterThan(0);
		const limiter2 = createRateLimiter();
		const second = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			limiter2,
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			10,
			false,
		);
		expect(second.message).toMatch(/no unembedded memories found/);
	});

	it("repairs equal-content parents independently without merging their evidence", async () => {
		db.exec(
			`CREATE INDEX IF NOT EXISTS idx_memories_content_hash_unique
			 ON memories(content_hash) WHERE content_hash IS NOT NULL AND is_deleted = 0`,
		);
		const now = new Date().toISOString();
		const { contentHash: hash } = normalizeAndHashContent("duplicate content for collision test");
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by)
			 VALUES (?, ?, ?, 'fact', ?, ?, 'test')`,
		).run("mem-owner", "duplicate content for collision test", hash, now, now);
		db.prepare(
			`INSERT INTO memories (id, content, type, created_at, updated_at, updated_by)
			 VALUES (?, ?, 'fact', ?, ?, 'test')`,
		).run("mem-dupe", "duplicate content for collision test", now, now);

		const limiter = createRateLimiter();
		const result = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			limiter,
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			10,
			false,
		);
		expect(result.outcome.status).toBe("completed");
		const dupe = db.prepare("SELECT content_hash FROM memories WHERE id = 'mem-dupe'").get() as {
			content_hash: string | null;
		};
		expect(dupe.content_hash).toBe(hash);
		expect(db.prepare("SELECT source_id FROM embeddings WHERE content_hash=? ORDER BY source_id").all(hash)).toEqual([
			{ source_id: "mem-dupe" },
			{ source_id: "mem-owner" },
		]);
	});

	it("keeps independent evidence-parent vectors on equal content hashes", async () => {
		ensureVecTable(db);
		const now = new Date().toISOString();
		const hash = normalizeAndHashContent("duplicate content").contentHash;

		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by)
			 VALUES (?, ?, ?, 'fact', ?, ?, 'test')`,
		).run("mem-existing", "duplicate content", hash, now, now);
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by)
			 VALUES (?, ?, ?, 'fact', ?, ?, 'test')`,
		).run("mem-target", "duplicate content", null, now, now);

		insertEmbedding(db, {
			id: "emb-existing",
			contentHash: hash,
			sourceId: "mem-existing",
			vector: [0.9, 0.9, 0.9],
		});
		db.prepare("INSERT INTO vec_embeddings(id,embedding) VALUES('emb-existing',?)").run(vectorBlob([0.9, 0.9, 0.9]));

		const limiter = createRateLimiter();
		const result = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			limiter,
			async () => [0.4, 0.5, 0.6],
			TEST_EMBEDDING_CFG,
			"default",
			10,
			false,
		);

		expect(result.outcome.status).toBe("completed");

		expect(
			db
				.prepare(
					"SELECT e.source_id FROM embeddings e JOIN vec_embeddings v ON v.id=e.id WHERE e.content_hash=? ORDER BY e.source_id",
				)
				.all(hash),
		).toEqual([{ source_id: "mem-existing" }, { source_id: "mem-target" }]);
		expect(db.prepare("SELECT vector FROM embeddings WHERE id='emb-existing'").get()).toEqual({
			vector: vectorBlob([0.9, 0.9, 0.9]),
		});
	});

	it("does not cycle-embed duplicate-hash memories — both report as embedded after one pass", async () => {
		ensureVecTable(db);
		const a = "2026-03-25T00:00:00.000Z";
		const b = "2026-03-25T00:00:01.000Z";

		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by)
			 VALUES (?, ?, ?, 'fact', ?, ?, 'test')`,
		).run("mem-dup-a", "identical content", "hash-dup", a, a);
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by)
			 VALUES (?, ?, ?, 'fact', ?, ?, 'test')`,
		).run("mem-dup-b", "identical content", "hash-dup", b, b);
		const before = await getEmbeddingGapStats(accessor, "default");
		expect(before.unembedded).toBe(2);

		const limiter = createRateLimiter();
		const first = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			limiter,
			async () => [0.7, 0.8, 0.9],
			TEST_EMBEDDING_CFG,
			"default",
			10,
			false,
		);
		expect(first.outcome.status).toBe("completed");
		const after = await getEmbeddingGapStats(accessor, "default");
		expect(after.unembedded).toBe(0);
		const rows = db.prepare("SELECT source_id FROM embeddings WHERE content_hash = ?").all("hash-dup") as Array<{
			source_id: string;
		}>;
		expect(rows.map((row) => row.source_id).sort()).toEqual(["mem-dup-a", "mem-dup-b"]);
		const limiter2 = createRateLimiter();
		const secondPass = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			limiter2,
			async () => [0.7, 0.8, 0.9],
			TEST_EMBEDDING_CFG,
			"default",
			10,
			false,
		);
		expect(secondPass.message).toMatch(/no unembedded memories found/);
	});

	it("resumes a bounded full sweep through its durable operation checkpoint", async () => {
		const now = new Date().toISOString();
		for (let i = 0; i < 5; i++) {
			db.prepare(
				`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by)
				 VALUES (?, ?, ?, 'fact', ?, ?, 'test')`,
			).run(`mem-sweep-${i}`, `content sweep ${i}`, `hash-sweep-${i}`, now, now);
		}

		const limiter = createRateLimiter();
		const cfg = { ...TEST_CFG, repair: { ...TEST_CFG.repair, reembedCooldownMs: 0 } };
		const first = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_OPERATOR,
			limiter,
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			2,
			false,
			true,
		);

		expect(first.outcome.status).toBe("completed");
		expect(first.affected).toBe(2);
		expect(first.details).toMatchObject({ status: "running", remaining: 3, batches: 1 });
		const operationId = first.details?.operationId;
		expect(typeof operationId).toBe("string");

		const second = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_OPERATOR,
			limiter,
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			2,
			false,
			true,
			operationId as string,
		);

		expect(second.outcome.status).toBe("completed");
		expect(second.affected).toBe(2);
		expect(second.details).toMatchObject({ status: "running", remaining: 1, batches: 2 });

		const third = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_OPERATOR,
			limiter,
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			2,
			false,
			true,
			operationId as string,
		);

		expect(third.outcome.status).toBe("completed");
		expect(third.affected).toBe(1);
		expect(third.details).toMatchObject({ status: "complete", remaining: 0, batches: 3 });

		const remaining = db
			.prepare(
				`SELECT COUNT(*) AS n
				 FROM memories m
				 LEFT JOIN embeddings e ON e.source_type = 'memory' AND e.source_id = m.id
				 WHERE m.is_deleted = 0 AND e.id IS NULL`,
			)
			.get() as { n: number };
		expect(remaining.n).toBe(0);
	});

	it("does not retry a provider failure while its durable backoff is active", async () => {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by)
			 VALUES (?, ?, ?, 'fact', ?, ?, 'test')`,
		).run("mem-failing", "failing content", "hash-failing", now, now);
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by)
			 VALUES (?, ?, ?, 'fact', ?, ?, 'test')`,
		).run("mem-next", "next content", "hash-next", now, now);
		const cfg = { ...TEST_CFG, repair: { ...TEST_CFG.repair, reembedCooldownMs: 0, reembedHourlyBudget: 5 } };
		let providerCalls = 0;
		const first = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => {
				providerCalls++;
				return null;
			},
			TEST_EMBEDDING_CFG,
			"default",
			1,
		);
		expect(first.outcome.status).not.toBe("completed");
		expect(providerCalls).toBe(1);

		const secondInputs: string[] = [];
		const second = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_OPERATOR,
			createRateLimiter(),
			async (content) => {
				secondInputs.push(content);
				return [0.1, 0.2, 0.3];
			},
			TEST_EMBEDDING_CFG,
			"default",
			1,
		);

		expect(second.outcome.status).toBe("completed");
		expect(secondInputs).toEqual(["next content"]);
		expect(providerCalls).toBe(1);
	});

	it("keeps a transient provider failure resumable through the same operation id", async () => {
		insertMemory(db, "mem-provider-retry", "default", "hash-provider-retry");
		const cfg = { ...TEST_CFG, repair: { ...TEST_CFG.repair, reembedCooldownMs: 0, reembedHourlyBudget: 5 } };
		let shouldFail = true;
		const first = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => {
				if (shouldFail) return null;
				return [0.1, 0.2, 0.3];
			},
			TEST_EMBEDDING_CFG,
			"default",
			1,
			false,
			true,
		);
		const operationId = first.details?.operationId;
		expect(first.outcome.status).not.toBe("completed");
		expect(typeof operationId).toBe("string");
		expect(first.details).toMatchObject({ status: "running" });

		db.prepare("UPDATE embedding_repair_backoff SET retry_at = ? WHERE memory_id = ?").run(
			new Date(Date.now() - 1).toISOString(),
			"mem-provider-retry",
		);
		shouldFail = false;
		const second = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			1,
			false,
			true,
			operationId as string,
		);

		expect(second.outcome.status).toBe("completed");
		expect(second.affected).toBe(1);
		expect(db.prepare("SELECT source_id FROM embeddings WHERE source_id = 'mem-provider-retry'").get()).toBeTruthy();
	});

	it("suppresses backoff for a failed NULL-hash memory", async () => {
		insertMemory(db, "mem-null-backoff", "default");
		insertMemory(db, "mem-null-next", "default");
		const cfg = { ...TEST_CFG, repair: { ...TEST_CFG.repair, reembedCooldownMs: 0, reembedHourlyBudget: 5 } };
		let providerCalls = 0;
		const first = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => {
				providerCalls++;
				return null;
			},
			TEST_EMBEDDING_CFG,
			"default",
			1,
		);
		expect(first.outcome.status).not.toBe("completed");
		expect(providerCalls).toBe(1);

		const secondInputs: string[] = [];
		const second = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_OPERATOR,
			createRateLimiter(),
			async (content) => {
				providerCalls++;
				secondInputs.push(content);
				return [0.1, 0.2, 0.3];
			},
			TEST_EMBEDDING_CFG,
			"default",
			1,
		);
		expect(second.outcome.status).toBe("completed");
		expect(secondInputs).toEqual(["content for mem-null-next"]);
		expect(providerCalls).toBe(2);
		expect(db.prepare("SELECT COUNT(*) AS n FROM embeddings WHERE source_id = 'mem-null-backoff'").get()).toEqual({
			n: 0,
		});
		expect(db.prepare("SELECT COUNT(*) AS n FROM embeddings WHERE source_id = 'mem-null-next'").get()).toEqual({
			n: 1,
		});
	});

	it("records a terminal checkpoint when the active profile changes before resume", async () => {
		insertMemory(db, "mem-profile-retry", "default", "hash-profile-retry");
		insertMemory(db, "mem-profile-retry-2", "default", "hash-profile-retry-2");
		const cfg = { ...TEST_CFG, repair: { ...TEST_CFG.repair, reembedCooldownMs: 0, reembedHourlyBudget: 5 } };
		const first = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			1,
			false,
			true,
		);
		const operationId = first.details?.operationId as string;
		ensureEmbeddingIndexState(db, TEST_EMBEDDING_CFG);
		db.prepare("UPDATE embedding_index_state SET active_profile_json = ? WHERE id = 1").run(
			JSON.stringify({
				fingerprint: embeddingProfileFingerprint({ ...TEST_EMBEDDING_CFG, model: "promoted-model" }),
				provider: TEST_EMBEDDING_CFG.provider,
				model: "promoted-model",
				dimensions: TEST_EMBEDDING_CFG.dimensions,
				baseUrl: TEST_EMBEDDING_CFG.base_url,
			}),
		);

		const resumed = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			1,
			false,
			true,
			operationId,
		);

		expect(resumed.outcome.status).not.toBe("completed");
		expect(resumed.message).toMatch(/does not match|profile changed/i);
		expect(
			db
				.prepare("SELECT status, last_error FROM embedding_repair_checkpoints WHERE checkpoint_id = ?")
				.get(operationId),
		).toMatchObject({ status: "failed" });
	});

	it("respects the configured cooldown between full-sweep batches", async () => {
		insertMemory(db, "mem-cooldown-1", "default", "hash-cooldown-1");
		insertMemory(db, "mem-cooldown-2", "default", "hash-cooldown-2");
		const cfg = { ...TEST_CFG, repair: { ...TEST_CFG.repair, reembedCooldownMs: 60_000, reembedHourlyBudget: 5 } };
		const first = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			1,
			false,
			true,
		);
		const operationId = first.details?.operationId as string;
		const second = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			1,
			false,
			true,
			operationId,
		);

		expect(second.outcome.status).not.toBe("completed");
		expect(second.message).toMatch(/cooldown active/);
	});

	it("reports when every selected memory is deferred by provider backoff", async () => {
		insertMemory(db, "mem-only-backoff", "default");
		const cfg = { ...TEST_CFG, repair: { ...TEST_CFG.repair, reembedCooldownMs: 0, reembedHourlyBudget: 5 } };
		const first = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => null,
			TEST_EMBEDDING_CFG,
			"default",
			1,
		);
		expect(first.outcome.status).not.toBe("completed");

		const second = await reembedMissingMemories(
			accessor,
			cfg,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => [0.1, 0.2, 0.3],
			TEST_EMBEDDING_CFG,
			"default",
			1,
		);
		expect(second.outcome.status).not.toBe("completed");
		expect(second.message).toContain("retry backoff");
		expect(db.prepare("SELECT COUNT(*) AS n FROM embeddings WHERE source_id = 'mem-only-backoff'").get()).toEqual({
			n: 0,
		});
	});

	it("rejects an invalid batch size before selecting provider work", async () => {
		insertMemory(db, "mem-invalid-batch", "default", "hash-invalid-batch");
		let providerCalls = 0;
		const result = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => {
				providerCalls++;
				return [0.1, 0.2, 0.3];
			},
			TEST_EMBEDDING_CFG,
			"default",
			0,
		);

		expect(result.outcome.status).not.toBe("completed");
		expect(result.outcome).toMatchObject({ status: "invalid", field: "batchSize" });
		expect(providerCalls).toBe(0);
	});

	it("does not persist vectors after the batch byte budget is reached", async () => {
		insertMemory(db, "mem-byte-budget", "default", "hash-byte-budget");
		let providerCalls = 0;
		const result = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => {
				providerCalls++;
				return [0.1, 0.2, 0.3];
			},
			TEST_EMBEDDING_CFG,
			"default",
			1,
			false,
			false,
			undefined,
			undefined,
			{ maxVectorBytes: 30 },
		);

		expect(result.outcome.status).not.toBe("completed");
		expect(result.details).toMatchObject({ byteLimitReached: true });
		expect(providerCalls).toBe(1);
		expect(db.prepare("SELECT source_id FROM embeddings WHERE source_id = 'mem-byte-budget'").get()).toBeNull();
	});

	it("discards provider work when the HTTP request is cancelled", async () => {
		insertMemory(db, "mem-cancelled", "default", "hash-cancelled");
		const controller = new AbortController();
		let providerCalls = 0;
		const result = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => {
				providerCalls++;
				controller.abort();
				return [0.1, 0.2, 0.3];
			},
			TEST_EMBEDDING_CFG,
			"default",
			1,
			false,
			false,
			undefined,
			undefined,
			{ signal: controller.signal },
		);

		expect(result.outcome.status).not.toBe("completed");
		expect(result.details).toMatchObject({ cancelled: true });
		expect(providerCalls).toBe(1);
		expect(db.prepare("SELECT source_id FROM embeddings WHERE source_id = 'mem-cancelled'").get()).toBeNull();
	});

	it("stops a batch when its run-time budget expires", async () => {
		insertMemory(db, "mem-time-budget", "default", "hash-time-budget");
		let providerCalls = 0;
		const result = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => {
				providerCalls++;
				await new Promise((resolve) => setTimeout(resolve, 5));
				return [0.1, 0.2, 0.3];
			},
			TEST_EMBEDDING_CFG,
			"default",
			1,
			false,
			false,
			undefined,
			undefined,
			{ runBudgetMs: 1 },
		);

		expect(result.outcome.status).not.toBe("completed");
		expect(result.details).toMatchObject({ timedOut: true });
		expect(providerCalls).toBe(1);
		expect(db.prepare("SELECT source_id FROM embeddings WHERE source_id = 'mem-time-budget'").get()).toBeNull();
	});

	it("clamps an oversized request before selecting provider work", async () => {
		const now = new Date().toISOString();
		for (let i = 0; i < 25; i++) {
			db.prepare(
				"INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by) VALUES (?, ?, ?, 'fact', ?, ?, 'test')",
			).run(`mem-cap-${i}`, `content cap ${i}`, `hash-cap-${i}`, now, now);
		}
		let providerCalls = 0;
		const result = await reembedMissingMemories(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => {
				providerCalls++;
				return [0.1, 0.2, 0.3];
			},
			TEST_EMBEDDING_CFG,
			"default",
			999,
		);
		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(20);
		expect(providerCalls).toBe(20);
		const remaining = db
			.prepare(
				"SELECT COUNT(*) AS n FROM memories m WHERE NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.source_id = m.id)",
			)
			.get() as { n: number };
		expect(remaining.n).toBe(5);
	});
});

describe("reembedModelMigration", () => {
	it("replaces complete vectors when the stored model differs", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		ensureVecTable(db);
		const accessor = asAccessor(db);
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, embedding_model, type, created_at, updated_at, updated_by) VALUES ('model-a', 'old vector', 'hash-a', 'model-a', 'fact', ?, ?, 'test')`,
		).run(now, now);
		insertEmbedding(db, {
			id: "emb-a",
			agentId: "default",
			sourceId: "model-a",
			contentHash: "hash-a",
			vector: [0.1, 0.2, 0.3],
		});
		expect((await getEmbeddingGapStats(accessor, "default")).unembedded).toBe(0);
		const result = await reembedModelMigration(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => [0.4, 0.5, 0.6],
			{ ...TEST_EMBEDDING_CFG, model: "model-b" },
			"default",
			10,
			false,
			{},
		);
		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(1);
		expect(result.totalMatching).toBe(1);
		expect(result.details).toMatchObject({
			selected: 1,
			estimatedBatches: 1,
			vectorIndexRebuildRequired: false,
			target: { provider: "ollama", model: "model-b", dimensions: 3 },
		});
		expect((await getEmbeddingGapStats(accessor, "default")).unembedded).toBe(0);
		expect(db.prepare("SELECT embedding_model FROM memories WHERE id = 'model-a'").get()).toEqual({
			embedding_model: "model-b",
		});
		expect(db.prepare("SELECT id, hex(vector) AS vector FROM embeddings WHERE source_id = 'model-a'").all()).toEqual([
			{ id: "emb-a", vector: vectorBlob([0.4, 0.5, 0.6]).toString("hex").toUpperCase() },
		]);
	});

	it("refuses a live run and leaves vectors untouched when the vec index is pinned to a different dimension", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		ensureVecTable(db);
		const accessor = asAccessor(db);
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, embedding_model, type, created_at, updated_at, updated_by) VALUES ('model-a', 'old vector', 'hash-a', 'model-a', 'fact', ?, ?, 'test')`,
		).run(now, now);
		insertEmbedding(db, { id: "emb-a", sourceId: "model-a", contentHash: "hash-a", vector: [0.1, 0.2, 0.3] });

		const result = await reembedModelMigration(
			accessor,
			TEST_CFG,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => [0.4, 0.5, 0.6],
			{ ...TEST_EMBEDDING_CFG, model: "model-b", dimensions: 3 },
			"default",
			10,
			false,
			{},
			() => 768,
		);

		expect(result.outcome.status).not.toBe("completed");
		expect(result.affected).toBe(0);
		expect(result.totalMatching).toBe(1);
		expect(result.message).toContain("restart the daemon");
		expect(result.details).toMatchObject({ vecDimensions: 768 });
		expect(db.prepare("SELECT embedding_model FROM memories WHERE id = 'model-a'").get()).toEqual({
			embedding_model: "model-a",
		});
		expect(db.prepare("SELECT vector FROM embeddings WHERE source_id = 'model-a'").get() as { vector: Buffer }).toEqual(
			{ vector: vectorBlob([0.1, 0.2, 0.3]) },
		);
		db.close();
	});

	it("skips stale migration vectors when promotion happens during provider work", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		ensureVecTable(db);
		const accessor = asAccessor(db);
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, embedding_model, type, created_at, updated_at, updated_by) VALUES ('migration-race', 'old vector', 'hash-race', 'model-a', 'fact', ?, ?, 'test')`,
		).run(now, now);
		insertEmbedding(db, {
			id: "emb-race",
			sourceId: "migration-race",
			contentHash: "hash-race",
			vector: [0.1, 0.2, 0.3],
		});
		const targetEmbeddingCfg = { ...TEST_EMBEDDING_CFG, model: "model-b" };
		accessor.withWriteTx((writeDb) => ensureEmbeddingIndexState(writeDb, targetEmbeddingCfg));

		let providerStarted!: () => void;
		const providerReady = new Promise<void>((resolve) => {
			providerStarted = resolve;
		});
		let releaseProvider!: () => void;
		const providerReleased = new Promise<void>((resolve) => {
			releaseProvider = resolve;
		});
		const repair = reembedModelMigration(
			accessor,
			TEST_CFG,
			CTX_DAEMON,
			createRateLimiter(),
			async () => {
				providerStarted();
				await providerReleased;
				return [0.4, 0.5, 0.6];
			},
			targetEmbeddingCfg,
			"default",
			10,
			false,
			false,
		);

		await providerReady;
		const promoted = { ...TEST_EMBEDDING_CFG, model: "promoted-model" };
		db.prepare("UPDATE embedding_index_state SET active_profile_json = ? WHERE id = 1").run(
			JSON.stringify({
				fingerprint: embeddingProfileFingerprint(promoted),
				provider: promoted.provider,
				model: promoted.model,
				dimensions: promoted.dimensions,
				baseUrl: promoted.base_url,
			}),
		);
		releaseProvider();

		const result = await repair;
		expect(result.outcome.status).not.toBe("completed");
		expect(result.message).toMatch(/skipped stale migration vectors/);
		expect(db.prepare("SELECT embedding_model FROM memories WHERE id = 'migration-race'").get()).toEqual({
			embedding_model: "model-a",
		});
		expect(
			db.prepare("SELECT vector FROM embeddings WHERE source_id = 'migration-race'").get() as { vector: Buffer },
		).toEqual({ vector: vectorBlob([0.1, 0.2, 0.3]) });
		db.close();
	});

	it("skips stale migration vectors when content changes during provider work", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		ensureVecTable(db);
		const accessor = asAccessor(db);
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, embedding_model, type, created_at, updated_at, updated_by) VALUES ('content-race', 'old content', 'hash-old', 'model-a', 'fact', ?, ?, 'test')`,
		).run(now, now);
		insertEmbedding(db, {
			id: "emb-content-race",
			sourceId: "content-race",
			contentHash: "hash-old",
			vector: [0.1, 0.2, 0.3],
		});
		const targetEmbeddingCfg = { ...TEST_EMBEDDING_CFG, model: "model-b" };
		accessor.withWriteTx((writeDb) => ensureEmbeddingIndexState(writeDb, targetEmbeddingCfg));

		let providerStarted!: () => void;
		const providerReady = new Promise<void>((resolve) => {
			providerStarted = resolve;
		});
		let releaseProvider!: () => void;
		const providerReleased = new Promise<void>((resolve) => {
			releaseProvider = resolve;
		});
		const repair = reembedModelMigration(
			accessor,
			TEST_CFG,
			CTX_DAEMON,
			createRateLimiter(),
			async () => {
				providerStarted();
				await providerReleased;
				return [0.4, 0.5, 0.6];
			},
			targetEmbeddingCfg,
			"default",
			10,
			false,
			false,
		);

		await providerReady;
		db.prepare("UPDATE memories SET content = ?, content_hash = ? WHERE id = ?").run(
			"new content",
			"hash-new",
			"content-race",
		);
		releaseProvider();

		const result = await repair;
		expect(result.outcome.status).not.toBe("completed");
		expect(result.affected).toBe(0);
		expect(result.message).toContain("changed during provider work");
		expect(result.details).toMatchObject({ contentChanged: 1 });
		expect(db.prepare("SELECT embedding_model FROM memories WHERE id = 'content-race'").get()).toEqual({
			embedding_model: "model-a",
		});
		expect(
			db.prepare("SELECT content_hash, chunk_text FROM embeddings WHERE source_id = 'content-race'").get(),
		).toEqual({
			content_hash: "hash-old",
			chunk_text: "chunk for content-race",
		});
		expect(db.prepare("SELECT id FROM embeddings WHERE content_hash = 'hash-new'").get()).toBeNull();
		db.close();
	});

	it("survives a per-row write failure, records partial progress, and still returns a structured result", async () => {
		const db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		ensureVecTable(db);
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, embedding_model, type, created_at, updated_at, updated_by) VALUES ('m-fail', 'a', 'hash-fail', 'model-a', 'fact', ?, ?, 'test')`,
		).run(now, now);
		const later = new Date(new Date(now).getTime() + 1000).toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, embedding_model, type, created_at, updated_at, updated_by) VALUES ('m-ok', 'b', 'hash-ok', 'model-a', 'fact', ?, ?, 'test')`,
		).run(later, later);
		insertEmbedding(db, { id: "emb-fail", sourceId: "m-fail", contentHash: "hash-fail", vector: [0.1, 0.2, 0.3] });
		insertEmbedding(db, { id: "emb-ok", sourceId: "m-ok", contentHash: "hash-ok", vector: [0.1, 0.2, 0.3] });

		const inner = asAccessor(db);
		let writeCalls = 0;
		const flaky: DbAccessor = {
			withWriteTx<T>(fn: (wdb: WriteDb) => T): T {
				writeCalls++;
				if (writeCalls === 1) throw new Error("simulated write failure");
				return inner.withWriteTx(fn);
			},
			withWriteTxAsync<T>(fn: (wdb: WriteDb) => T): Promise<T> {
				return Promise.resolve().then(() => flaky.withWriteTx(fn));
			},
			withReadDb<T>(fn: (rdb: ReadDb) => T): T {
				return inner.withReadDb(fn);
			},
			withReadDbAsync<T>(fn: (rdb: ReadDb) => Promise<T>): Promise<T> {
				return inner.withReadDbAsync(fn);
			},
			close() {
				inner.close();
			},
		};

		const result = await reembedModelMigration(
			flaky,
			TEST_CFG,
			CTX_OPERATOR,
			createRateLimiter(),
			async () => [0.4, 0.5, 0.6],
			{ ...TEST_EMBEDDING_CFG, model: "model-b" },
			"default",
			10,
			false,
			{},
		);

		expect(result.outcome.status).not.toBe("completed");
		expect(result.affected).toBe(1);
		expect((result.details as { failed: number }).failed).toBe(1);
		expect(result.message).toContain("1 failed");
		expect(db.prepare("SELECT embedding_model FROM memories WHERE id = 'm-ok'").get()).toEqual({
			embedding_model: "model-b",
		});
		expect(db.prepare("SELECT embedding_model FROM memories WHERE id = 'm-fail'").get()).toEqual({
			embedding_model: "model-a",
		});
		db.close();
	});
});

describe("cleanOrphanedEmbeddings", () => {
	let db: Database;
	let accessor: DbAccessor;

	beforeEach(() => {
		db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		db.exec("DROP INDEX IF EXISTS idx_memories_content_hash_unique");
		ensureVecTable(db);
		accessor = asAccessor(db);
	});

	afterEach(() => {
		db.close();
	});

	it("purges a dead parent embedding even when a live parent shares its hash", async () => {
		const now = new Date().toISOString();

		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, is_deleted, created_at, updated_at, updated_by)
			 VALUES (?, ?, ?, 'fact', 0, ?, ?, 'test')`,
		).run("mem-live", "shared content", "hash-shared", now, now);
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, is_deleted, created_at, updated_at, updated_by)
			 VALUES (?, ?, ?, 'fact', 1, ?, ?, 'test')`,
		).run("mem-dead", "shared content", "hash-shared", now, now);

		insertEmbedding(db, {
			id: "emb-shared",
			contentHash: "hash-shared",
			sourceId: "mem-dead",
			vector: [0.2, 0.3, 0.4],
		});
		db.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)").run(
			"emb-shared",
			vectorBlob([0.2, 0.3, 0.4]),
		);

		const limiter = createRateLimiter();
		const result = await cleanOrphanedEmbeddings(accessor, TEST_CFG, CTX_OPERATOR, limiter);

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(1);
		expect((await getEmbeddingGapStats(accessor, "default")).unembedded).toBe(1);

		const rows = db.prepare("SELECT id FROM embeddings WHERE id = ?").all("emb-shared") as Array<{ id: string }>;
		expect(rows).toHaveLength(0);
		const vecRows = db.prepare("SELECT id FROM vec_embeddings WHERE id = ?").all("emb-shared") as Array<{ id: string }>;
		expect(vecRows).toHaveLength(0);
	});

	it("removes embeddings with no source row and no active hash peer", async () => {
		insertEmbedding(db, {
			id: "emb-orphan",
			agentId: "default",
			contentHash: "hash-orphan",
			sourceId: "mem-missing",
			vector: [0.5, 0.6, 0.7],
		});
		db.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)").run(
			"emb-orphan",
			vectorBlob([0.5, 0.6, 0.7]),
		);

		const limiter = createRateLimiter();
		const result = await cleanOrphanedEmbeddings(accessor, TEST_CFG, CTX_OPERATOR, limiter);

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(1);

		const rows = db.prepare("SELECT id FROM embeddings WHERE id = ?").all("emb-orphan") as Array<{ id: string }>;
		expect(rows).toHaveLength(0);
		const vecRows = db.prepare("SELECT id FROM vec_embeddings WHERE id = ?").all("emb-orphan") as Array<{ id: string }>;
		expect(vecRows).toHaveLength(0);
	});
});

describe("getEmbeddingGapStats", () => {
	let db: Database;
	let accessor: DbAccessor;

	beforeEach(() => {
		db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		accessor = asAccessor(db);
	});

	afterEach(() => {
		db.close();
	});
	function seedCoverage(total: number, gaps: number): void {
		ensureVecTable(db);
		const now = new Date().toISOString();
		const embeddedCount = total - gaps;
		db.exec("BEGIN");
		const insertMemory = db.prepare(
			`INSERT INTO memories (id, content, type, created_at, updated_at, updated_by)
			 VALUES (?, ?, 'fact', ?, ?, 'test')`,
		);
		const insertEmbeddingRow = db.prepare(
			`INSERT INTO embeddings (id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at)
			 VALUES (?, ?, ?, ?, 'memory', ?, ?, ?)`,
		);
		for (let i = 0; i < embeddedCount; i++) {
			const id = `mem-emb-${i}`;
			insertMemory.run(id, `embedded content ${i}`, now, now);
			insertEmbeddingRow.run(`emb-${i}`, `hash-${i}`, vectorBlob([1, 2, 3]), 3, id, `chunk ${i}`, now);
		}
		for (let i = 0; i < gaps; i++) {
			insertMemory.run(`mem-gap-${i}`, `missing content ${i}`, now, now);
		}
		db.exec("COMMIT");
	}

	it("reports complete=true and exact 100% when every memory is embedded", async () => {
		seedCoverage(10, 0);
		const stats = await getEmbeddingGapStats(accessor, "default");
		expect(stats.total).toBe(10);
		expect(stats.embedded).toBe(10);
		expect(stats.unembedded).toBe(0);
		expect(stats.complete).toBe(true);
		expect(stats.coverage).toBe("100.0%");
	});

	it("never reports 100% or complete=true while gaps remain (issue #906 scenario: 2251 memories, 5 gaps)", async () => {
		seedCoverage(2251, 5);
		const stats = await getEmbeddingGapStats(accessor, "default");
		expect(stats.total).toBe(2251);
		expect(stats.embedded).toBe(2246);
		expect(stats.unembedded).toBe(5);
		expect(stats.complete).toBe(false);
		expect(stats.coverage).not.toBe("100.0%");
		expect(stats.coverage).not.toBe("100%");
		const pct = Number.parseFloat(stats.coverage.replace("%", ""));
		expect(Number.isFinite(pct)).toBe(true);
		expect(pct).toBeLessThan(100);
	});

	it("floors a single gap in a large store below 100% instead of rounding up", async () => {
		seedCoverage(2251, 1);
		const stats = await getEmbeddingGapStats(accessor, "default");
		expect(stats.unembedded).toBe(1);
		expect(stats.complete).toBe(false);
		expect(stats.coverage).toBe("99.9%");
	});

	it("reports complete coverage on an empty store", async () => {
		const stats = await getEmbeddingGapStats(accessor, "default");
		expect(stats.total).toBe(0);
		expect(stats.embedded).toBe(0);
		expect(stats.unembedded).toBe(0);
		expect(stats.complete).toBe(true);
		expect(stats.coverage).toBe("100.0%");
	});
});

describe("getDedupStats", () => {
	let db: Database;
	let accessor: DbAccessor;

	beforeEach(() => {
		db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		db.exec("DROP INDEX IF EXISTS idx_memories_content_hash_unique");
		accessor = asAccessor(db);
	});

	afterEach(() => {
		db.close();
	});

	it("returns zero stats on empty database", async () => {
		const stats = await getDedupStats(accessor, "default");
		expect(stats.exactClusters).toBe(0);
		expect(stats.exactExcess).toBe(0);
		expect(stats.totalActive).toBe(0);
	});

	it("counts exact hash clusters and excess", async () => {
		const now = new Date().toISOString();
		for (let i = 0; i < 3; i++) {
			db.prepare(
				`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance)
				 VALUES (?, ?, 'hash-A', 'fact', ?, ?, 'test', 0.5)`,
			).run(`dup-a-${i}`, "duplicate content A", now, now);
		}
		for (let i = 0; i < 2; i++) {
			db.prepare(
				`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance)
				 VALUES (?, ?, 'hash-B', 'fact', ?, ?, 'test', 0.5)`,
			).run(`dup-b-${i}`, "duplicate content B", now, now);
		}
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance)
			 VALUES (?, ?, 'hash-C', 'fact', ?, ?, 'test', 0.5)`,
		).run("unique-c", "unique content", now, now);

		const stats = await getDedupStats(accessor, "default");
		expect(stats.exactClusters).toBe(2);
		expect(stats.exactExcess).toBe(3);
		expect(stats.totalActive).toBe(6);
	});

	it("excludes pinned and manual_override memories", async () => {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance, pinned)
			 VALUES (?, ?, 'hash-pin', 'fact', ?, ?, 'test', 0.5, 1)`,
		).run("pinned-1", "content", now, now);
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance)
			 VALUES (?, ?, 'hash-pin', 'fact', ?, ?, 'test', 0.5)`,
		).run("unpinned-1", "content", now, now);

		const stats = await getDedupStats(accessor, "default");
		expect(stats.exactClusters).toBe(0);
	});

	it("excludes NULL content_hash from clustering", async () => {
		const now = new Date().toISOString();
		for (let i = 0; i < 3; i++) {
			db.prepare(
				`INSERT INTO memories (id, content, type, created_at, updated_at, updated_by, importance)
				 VALUES (?, ?, 'fact', ?, ?, 'test', 0.5)`,
			).run(`null-hash-${i}`, `content ${i}`, now, now);
		}

		const stats = await getDedupStats(accessor, "default");
		expect(stats.exactClusters).toBe(0);
		expect(stats.exactExcess).toBe(0);
	});
});

describe("deduplicateMemories", () => {
	let db: Database;
	let accessor: DbAccessor;

	let fixture: Awaited<ReturnType<typeof repairOwnerFixture>>;
	beforeEach(async () => {
		fixture = await repairOwnerFixture();
		db = fixture.db;
		accessor = asAccessor(db);
		db.exec("DROP INDEX IF EXISTS idx_memories_content_hash_unique");
	});
	afterEach(async () => {
		await fixture.close();
	});

	it("keeps reviewer tags within agent project visibility and compartment partitions", async () => {
		db.exec("INSERT INTO classifications(id,name) VALUES('cls_review','Review')");
		const compartment = compartmentFor(db, ["cls_review"]);
		for (const [id, agent, project, visibility, label] of [
			["public", "default", "atlas", "private", null],
			["reviewer", "default", "atlas", "private", compartment],
			["other-agent", "other", "atlas", "private", null],
			["other-project", "default", "other", "private", null],
			["other-visibility", "default", "atlas", "shared", null],
		] as const) {
			db.prepare(
				"INSERT INTO memories(id,content,content_hash,agent_id,project,visibility,compartment_id,tags,created_at,updated_at) VALUES(?,'equal','review-hash',?,?,?,?,?,'now','now')",
			).run(id, agent, project, visibility, label, id);
		}
		const result = await deduplicateMemories(accessor, TEST_CFG, CTX_OPERATOR, createRateLimiter(), {
			agentId: "default",
		});
		expect(result.affected).toBe(0);
		expect(
			db.prepare("SELECT id,tags FROM memories WHERE content_hash='review-hash' AND is_deleted=0 ORDER BY id").all(),
		).toEqual(
			["other-agent", "other-project", "other-visibility", "public", "reviewer"].map((id) => ({ id, tags: id })),
		);
	});

	it("removes exact duplicates and keeps the best keeper", async () => {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance, access_count, update_count)
			 VALUES (?, ?, 'hash-dup', 'fact', ?, ?, 'test', 0.3, 1, 0)`,
		).run("low-importance", "duplicate content", now, now);
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance, access_count, update_count)
			 VALUES (?, ?, 'hash-dup', 'fact', ?, ?, 'test', 0.9, 5, 3)`,
		).run("high-importance", "duplicate content", now, now);
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance, access_count, update_count)
			 VALUES (?, ?, 'hash-dup', 'fact', ?, ?, 'test', 0.5, 2, 1)`,
		).run("mid-importance", "duplicate content", now, now);

		const limiter = createRateLimiter();
		const result = await deduplicateMemories(accessor, TEST_CFG, CTX_OPERATOR, limiter, { agentId: "default" });

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(2);
		expect(result.clusters).toBe(1);
		const kept = db
			.prepare("SELECT id FROM memories WHERE content_hash = 'hash-dup' AND is_deleted = 0")
			.all() as Array<{ id: string }>;
		expect(kept).toHaveLength(1);
		expect(kept[0].id).toBe("high-importance");
		const deleted = db
			.prepare("SELECT id FROM memories WHERE content_hash = 'hash-dup' AND is_deleted = 1")
			.all() as Array<{ id: string }>;
		expect(deleted).toHaveLength(2);
		const loserReason = db
			.query<{ reason: string; metadata: string }, []>(
				"SELECT reason,metadata FROM memory_history WHERE event='deleted' LIMIT 1",
			)
			.get();
		expect(loserReason?.reason).not.toContain("high-importance");
		expect(loserReason?.metadata).toContain('"duplicateOf":"high-importance"');
	});

	it("merges tags from all duplicates into the keeper", async () => {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, tags, type, created_at, updated_at, updated_by, importance)
			 VALUES (?, ?, 'hash-tags', 'alpha,beta', 'fact', ?, ?, 'test', 0.9)`,
		).run("keeper-tags", "content", now, now);
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, tags, type, created_at, updated_at, updated_by, importance)
			 VALUES (?, ?, 'hash-tags', 'beta,gamma', 'fact', ?, ?, 'test', 0.3)`,
		).run("loser-tags", "content", now, now);

		const limiter = createRateLimiter();
		await deduplicateMemories(accessor, TEST_CFG, CTX_OPERATOR, limiter, { agentId: "default" });

		const row = db.prepare("SELECT tags FROM memories WHERE id = 'keeper-tags'").get() as { tags: string };
		const tags = row.tags.split(",");
		expect(tags).toContain("alpha");
		expect(tags).toContain("beta");
		expect(tags).toContain("gamma");
		expect(tags).toHaveLength(3);
	});

	it("skips clusters containing pinned memories", async () => {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance, pinned)
			 VALUES (?, ?, 'hash-pinned', 'fact', ?, ?, 'test', 0.5, 1)`,
		).run("pinned-mem", "content", now, now);
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance)
			 VALUES (?, ?, 'hash-pinned', 'fact', ?, ?, 'test', 0.5)`,
		).run("unpinned-mem", "content", now, now);

		const limiter = createRateLimiter();
		const result = await deduplicateMemories(accessor, TEST_CFG, CTX_OPERATOR, limiter, { agentId: "default" });
		expect(result.affected).toBe(0);
	});

	it("writes audit trail for keeper and losers", async () => {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance)
			 VALUES (?, ?, 'hash-audit', 'fact', ?, ?, 'test', 0.9)`,
		).run("audit-keeper", "content", now, now);
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance)
			 VALUES (?, ?, 'hash-audit', 'fact', ?, ?, 'test', 0.3)`,
		).run("audit-loser", "content", now, now);

		const limiter = createRateLimiter();
		await deduplicateMemories(accessor, TEST_CFG, CTX_OPERATOR, limiter, { agentId: "default" });
		const keeperHistory = db
			.prepare("SELECT event FROM memory_history WHERE memory_id = 'audit-keeper'")
			.all() as Array<{ event: string }>;
		expect(keeperHistory.some((h) => h.event === "merged")).toBe(true);

		const loserHistory = db
			.query<{ event: string; reason: string; metadata: string | null }, []>(
				"SELECT event,reason,metadata FROM memory_history WHERE memory_id='audit-loser'",
			)
			.all();
		expect(loserHistory.some((h) => h.event === "deleted")).toBe(true);
		expect(loserHistory.every((h) => !h.reason.includes("audit-keeper"))).toBe(true);
		expect(loserHistory.some((h) => h.metadata?.includes('"duplicateOf":"audit-keeper"'))).toBe(true);
	});

	it("respects dry-run mode", async () => {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance)
			 VALUES (?, ?, 'hash-dry', 'fact', ?, ?, 'test', 0.9)`,
		).run("dry-1", "content", now, now);
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance)
			 VALUES (?, ?, 'hash-dry', 'fact', ?, ?, 'test', 0.3)`,
		).run("dry-2", "content", now, now);

		const limiter = createRateLimiter();
		const result = await deduplicateMemories(accessor, TEST_CFG, CTX_OPERATOR, limiter, {
			agentId: "default",
			dryRun: true,
		});

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(0);
		expect(result.clusters).toBe(1);
		expect(result.message).toMatch(/dry run/);
		const active = db.prepare("SELECT COUNT(*) AS n FROM memories WHERE is_deleted = 0").get() as { n: number };
		expect(active.n).toBe(2);
	});

	it("is idempotent -- second run finds nothing", async () => {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance)
			 VALUES (?, ?, 'hash-idem', 'fact', ?, ?, 'test', 0.9)`,
		).run("idem-1", "content", now, now);
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance)
			 VALUES (?, ?, 'hash-idem', 'fact', ?, ?, 'test', 0.3)`,
		).run("idem-2", "content", now, now);

		const limiter = createRateLimiter();
		const cfg = {
			...TEST_CFG,
			repair: { ...TEST_CFG.repair, dedupCooldownMs: 0 },
		};

		const first = await deduplicateMemories(accessor, cfg, CTX_OPERATOR, limiter, { agentId: "default" });
		expect(first.affected).toBe(1);

		const second = await deduplicateMemories(accessor, cfg, CTX_OPERATOR, limiter, { agentId: "default" });
		expect(second.affected).toBe(0);
		expect(second.clusters).toBe(0);
	});

	it("respects policy gate -- denies when frozen", async () => {
		const frozenCfg = {
			...TEST_CFG,
			autonomous: { ...TEST_CFG.autonomous, frozen: true },
		};
		const limiter = createRateLimiter();
		const result = await deduplicateMemories(accessor, frozenCfg, CTX_OPERATOR, limiter, { agentId: "default" });
		expect(result.outcome.status).not.toBe("completed");
	});

	it("handles multiple clusters in one batch", async () => {
		const now = new Date().toISOString();
		for (let i = 0; i < 3; i++) {
			db.prepare(
				`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance)
				 VALUES (?, ?, 'hash-multi-A', 'fact', ?, ?, 'test', ?)`,
			).run(`multi-a-${i}`, "content A", now, now, 0.5 + i * 0.1);
		}
		for (let i = 0; i < 2; i++) {
			db.prepare(
				`INSERT INTO memories (id, content, content_hash, type, created_at, updated_at, updated_by, importance)
				 VALUES (?, ?, 'hash-multi-B', 'fact', ?, ?, 'test', ?)`,
			).run(`multi-b-${i}`, "content B", now, now, 0.8 - i * 0.3);
		}

		const limiter = createRateLimiter();
		const result = await deduplicateMemories(accessor, TEST_CFG, CTX_OPERATOR, limiter, { agentId: "default" });

		expect(result.outcome.status).toBe("completed");
		expect(result.clusters).toBe(2);
		expect(result.affected).toBe(3);

		const active = db.prepare("SELECT COUNT(*) AS n FROM memories WHERE is_deleted = 0").get() as { n: number };
		expect(active.n).toBe(2);
	});
});

describe("triggerRetentionSweep", () => {
	it("calls sweep on the retention handle", async () => {
		let swept = false;
		const handle = {
			sweep() {
				swept = true;
			},
		};

		const limiter = createRateLimiter();
		const result = await triggerRetentionSweep(TEST_CFG, CTX_OPERATOR, limiter, handle);

		expect(result.outcome.status).toBe("completed");
		expect(swept).toBe(true);
	});
});

describe("resyncVectorIndex", () => {
	let db: Database;
	let accessor: DbAccessor;

	beforeEach(() => {
		db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
		ensureVecTable(db);
		accessor = asAccessor(db);
	});

	afterEach(() => {
		db.close();
	});

	it("inserts missing vec rows and retains unknown-owner vec rows", async () => {
		insertMemory(db, "mem-v-1");
		insertMemory(db, "mem-v-2");

		insertEmbedding(db, {
			id: "emb-v-1",
			contentHash: "hash-v-1",
			sourceId: "mem-v-1",
			vector: [0.1, 0.2, 0.3],
		});
		insertEmbedding(db, {
			id: "emb-v-2",
			contentHash: "hash-v-2",
			sourceId: "mem-v-2",
			vector: [0.4, 0.5, 0.6],
		});

		db.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)").run(
			"emb-v-1",
			new Float32Array([0.1, 0.2, 0.3]),
		);
		db.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)").run(
			"emb-orphan",
			new Float32Array([9, 9, 9]),
		);

		const limiter = createRateLimiter();
		const result = await resyncVectorIndex(accessor, TEST_CFG, CTX_OPERATOR, limiter);

		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(1);

		const ids = db.prepare("SELECT id FROM vec_embeddings ORDER BY id").all() as Array<{ id: string }>;
		expect(ids.map((row) => row.id)).toEqual(["emb-orphan", "emb-v-1", "emb-v-2"]);
	});

	it("returns a clear error when vec table is missing", async () => {
		db.exec("DROP TABLE vec_embeddings");
		const limiter = createRateLimiter();
		const result = await resyncVectorIndex(accessor, TEST_CFG, CTX_OPERATOR, limiter);

		expect(result.outcome.status).not.toBe("completed");
		expect(result.message).toMatch(/vec_embeddings table not found/);
	});
});

it("classified FTS consistency compares the base partition and repairs its shards", async () => {
	const db = currentClassificationFixture();
	try {
		db.exec("INSERT INTO classifications(id,name) VALUES('cls_hr','HR')");
		const c = compartmentFor(db, ["cls_hr"]);
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,compartment_id,created_at,updated_at) VALUES('hidden','classifiedquartz','default',?,'now','now')",
		).run(c);
		const result = await checkFtsConsistency(asAccessor(db), TEST_CFG, CTX_OPERATOR, createRateLimiter(), false);
		expect(result.message).toContain("FTS consistent:");
		db.exec("INSERT INTO memories_fts(memories_fts) VALUES('delete-all')");
		resetFtsRebuildConfirmation();
		await checkFtsConsistency(asAccessor(db), TEST_CFG, CTX_OPERATOR, createRateLimiter(), true);
		expect(db.prepare("SELECT count(*) n FROM memories_fts WHERE memories_fts MATCH 'classifiedquartz'").get()).toEqual(
			{ n: 0 },
		);
		expect(
			db.prepare(`SELECT count(*) n FROM memories_fts__c${c} WHERE memories_fts__c${c} MATCH 'classifiedquartz'`).get(),
		).toEqual({ n: 1 });
	} finally {
		db.close();
	}
});
