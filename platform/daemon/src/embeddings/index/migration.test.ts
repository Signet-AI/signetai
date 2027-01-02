import { migrationAt } from "../../../../core/binding/test/migrations/fixture.ts";
const classificationSchema = migrationAt(177);
const embeddingIndexGenerations = migrationAt(91);

import { openConnection, type Connection as Database } from "@signet/core-binding";
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeVectorProjectionTable } from "@signet/core";
import { findSqliteVecExtension } from "../../../../core/binding/test/sqlite-vec";
import { syncVecInsert } from "../../db/owner/helpers";

import type { DbAccessor, ReadDb, SqliteStatement, WriteDb } from "../../db/owner/accessor";
import { backfillVecEmbeddings, closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { ownerBatch } from "../../db/owner/sql";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { promoteStagingIndex, stageEmbeddingBatch, stagingCoverage, startEmbeddingIndexMigration } from "./migration";
import { beginEmbeddingIndexBuild, ensureEmbeddingIndexState, readEmbeddingIndexState } from "./state";

const VEC_EXTENSION = findSqliteVecExtension();

function failIndexStateUpdateOnce(raw: Database): WriteDb {
	let failed = false;
	return Object.assign(
		{ core: raw.core.bind(raw) },
		{
			exec(sql: string): void {
				raw.exec(sql);
			},
			prepare(sql: string): SqliteStatement {
				const statement = raw.prepare(sql) as unknown as SqliteStatement;
				if (!sql.includes("UPDATE embedding_index_state")) return statement;
				return {
					run(...params: unknown[]) {
						if (!failed) {
							failed = true;
							throw new Error("simulated index-state update failure");
						}
						return statement.run(...params);
					},
					get(...params: unknown[]) {
						return statement.get(...params);
					},
					all<Row = unknown>(...params: unknown[]) {
						return statement.all<Row>(...params);
					},
				};
			},
		},
	);
}

function addScopeColumns(raw: Database): void {
	raw.exec("CREATE VIEW IF NOT EXISTS agent_erasure_fence AS SELECT NULL AS agent_id WHERE 0");
	for (const table of ["memories", "embeddings", "embeddings_staging", "embedding_index_failures"]) {
		if (!raw.prepare("SELECT 1 FROM sqlite_master WHERE name=? AND type='table'").get(table)) continue;
		const present = new Set(
			raw
				.prepare(`PRAGMA table_info(${table})`)
				.all()
				.map((row) => row.name),
		);
		for (const [column, type] of [
			["agent_id", "TEXT DEFAULT 'default'"],
			["compartment_id", "INTEGER"],
			["source_type", "TEXT"],
			["source_id", "TEXT"],
		] as const) {
			if (!present.has(column)) raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
		}
	}
}

function testAccessor(raw: Database, db: WriteDb, withClassifications = false): DbAccessor {
	addScopeColumns(raw);
	if (withClassifications) {
		raw.exec(
			"INSERT OR IGNORE INTO memories(id,agent_id,type,content,created_at,updated_at) SELECT source_id,agent_id,'fact',chunk_text,created_at,created_at FROM embeddings WHERE source_type='memory' AND agent_id IS NOT NULL",
		);
	}

	return {
		withWriteTxAsync: async (fn) => raw.transaction(() => fn(db))(),
		withReadDb: (fn) => fn(raw as unknown as ReadDb),
		withReadDbAsync: async (fn) => fn(raw as unknown as ReadDb),
		close: () => undefined,
		checkpointWal: () => undefined,
		incrementalVacuum: () => 0,
	};
}

function ownedEmbeddingFixture(db: Database): Database {
	for (const table of ["embeddings", "embeddings_staging"]) {
		const columns = db.prepare<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
		if (columns.length > 0 && !columns.some((row) => row.name === "agent_id"))
			db.exec(`ALTER TABLE ${table} ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'default'`);
	}
	for (const table of ["embeddings", "embeddings_staging"]) {
		db.exec(
			`UPDATE ${table} SET agent_id=(SELECT agent_id FROM memories WHERE memories.id=${table}.source_id) WHERE agent_id IS NULL AND source_type='memory'`,
		);
	}
	return db;
}

function activeKnn(db: Database, vector: readonly number[], k: number): string[] {
	const table = activeVectorProjectionTable(db);
	return db
		.prepare<{ source_id: string }, [Float32Array, number]>(
			`SELECT e.source_id FROM ${table} v JOIN embeddings e ON e.id = v.id WHERE v.embedding MATCH ? AND k = ? ORDER BY v.distance`,
		)
		.all(new Float32Array(vector), k)
		.map((row) => row.source_id);
}

function testTransaction<T>(raw: Database, db: WriteDb, fn: (writeDb: WriteDb) => T): T {
	raw.exec("BEGIN IMMEDIATE");
	try {
		const result = fn(db);
		raw.exec("COMMIT");
		return result;
	} catch (error) {
		raw.exec("ROLLBACK");
		throw error;
	}
}

describe("staging embedding coverage", () => {
	it("requires every active row, including source chunks, at the staged dimensions", () => {
		const raw = openConnection(":memory:", { repair: true, networkFilesystem: false, now: new Date().toISOString() });
		raw.exec(`
			DROP TABLE IF EXISTS memories;
			DROP TABLE IF EXISTS memories;
			CREATE TABLE memories (id TEXT PRIMARY KEY, embedding_model TEXT);
			DROP TABLE IF EXISTS embeddings;
			DROP TABLE IF EXISTS embeddings;
			CREATE TABLE embeddings (id TEXT, content_hash TEXT, dimensions INTEGER, created_at TEXT);
			DROP TABLE IF EXISTS embeddings_staging;
			DROP TABLE IF EXISTS embeddings_staging;
			CREATE TABLE embeddings_staging (id TEXT, content_hash TEXT, dimensions INTEGER);
			INSERT INTO embeddings VALUES ('m1', 'memory-hash', 768, '2026-01-01');
			INSERT INTO embeddings VALUES ('s1', 'source-hash', 768, '2026-01-02');
			INSERT INTO embeddings_staging VALUES ('m2', 'memory-hash', 1024);
		`);
		addScopeColumns(raw);
		const db = raw as unknown as ReadDb;
		expect(stagingCoverage(db, 1024)).toEqual({
			active: 2,
			staged: 1,
			missing: 1,
			wrongDimensions: 0,
			quarantined: 0,
			ready: false,
		});

		raw.exec("INSERT INTO embeddings_staging(id,content_hash,dimensions) VALUES ('s2', 'source-hash', 768)");
		expect(stagingCoverage(db, 1024)).toEqual({
			active: 2,
			staged: 2,
			missing: 0,
			wrongDimensions: 1,
			quarantined: 0,
			ready: false,
		});

		raw.exec("UPDATE embeddings_staging SET dimensions = 1024 WHERE id = 's2'");
		expect(stagingCoverage(db, 1024)).toEqual({
			active: 2,
			staged: 2,
			missing: 0,
			wrongDimensions: 0,
			quarantined: 0,
			ready: true,
		});
	});

	it("does not promote an empty replacement when every active row is quarantined", () => {
		const raw = openConnection(":memory:", { repair: true, networkFilesystem: false, now: new Date().toISOString() });
		raw.exec(`
			DROP TABLE IF EXISTS embeddings;
			DROP TABLE IF EXISTS embeddings;
			CREATE TABLE embeddings (id TEXT, content_hash TEXT, dimensions INTEGER);
			DROP TABLE IF EXISTS embeddings_staging;
			DROP TABLE IF EXISTS embeddings_staging;
			CREATE TABLE embeddings_staging (id TEXT, content_hash TEXT, dimensions INTEGER);
			CREATE TABLE embedding_index_failures (
				content_hash TEXT,
				target_fingerprint TEXT,
				retry_policy TEXT
			);
			INSERT INTO embeddings VALUES
				('active-a', 'hash-a', 768), ('active-b', 'hash-b', 768);
			INSERT INTO embedding_index_failures VALUES
				('hash-a', 'target-profile', 'quarantined'),
				('hash-b', 'target-profile', 'quarantined');
		`);

		addScopeColumns(raw);
		expect(stagingCoverage(raw as unknown as ReadDb, 768, "target-profile")).toEqual({
			active: 2,
			staged: 0,
			missing: 2,
			wrongDimensions: 0,
			quarantined: 2,
			ready: false,
		});
	});

	it("prunes obsolete staged rows while active writes and purges continue", async () => {
		const raw = openConnection(":memory:", { networkFilesystem: false, now: new Date().toISOString() });
		raw.exec(`
			DROP TABLE IF EXISTS embeddings;
			CREATE TABLE embeddings (
				id TEXT PRIMARY KEY, content_hash TEXT UNIQUE, vector BLOB, dimensions INTEGER,
				source_type TEXT, source_id TEXT, chunk_text TEXT, created_at TEXT, agent_id TEXT
			);
			DROP TABLE IF EXISTS embeddings_staging;
			CREATE TABLE embeddings_staging (
				id TEXT PRIMARY KEY, content_hash TEXT UNIQUE, vector BLOB, dimensions INTEGER,
				source_type TEXT, source_id TEXT, chunk_text TEXT, created_at TEXT, agent_id TEXT
			);
			DROP TABLE IF EXISTS vec_embeddings_staging;
			CREATE TABLE vec_embeddings_staging (id TEXT PRIMARY KEY, embedding BLOB);
			INSERT INTO embeddings VALUES
				('memory-embedding', 'memory-hash', X'00', 768, 'memory', 'memory-1', 'memory text', '2026-01-01', 'agent-a'),
				('source-embedding', 'source-hash', X'00', 768, 'source_chunk', 'chunk-1', 'source text', '2026-01-01', 'agent-a');
		`);
		const db = raw as unknown as WriteDb;
		const config = {
			provider: "ollama",
			model: "nomic-embed-text",
			dimensions: 768,
			base_url: "http://127.0.0.1:11434",
		} as const;
		ensureEmbeddingIndexState(db, config);
		beginEmbeddingIndexBuild(db, { ...config, model: "qwen3-embedding:0.6b", dimensions: 4 });
		const accessor = testAccessor(raw, db, true);

		const stagingCfg = { ...config, model: "qwen3-embedding:0.6b", dimensions: 4 };
		const pending = await stageEmbeddingBatch({
			accessor,
			configured: stagingCfg,
			fetchEmbedding: async () => {
				raw.exec(
					"UPDATE embedding_index_state SET staging_profile_json=json_set(staging_profile_json,'$.fingerprint','replaced') WHERE id=1",
				);
				return [1, 0, 0, 1];
			},
			batchSize: 10,
		});
		expect(pending.staged).toBe(0);
		expect(raw.prepare("SELECT id FROM embeddings_staging").all()).toEqual([]);
		beginEmbeddingIndexBuild(db, stagingCfg);
		const first = await stageEmbeddingBatch({
			accessor,
			configured: stagingCfg,
			fetchEmbedding: async (text) => [text.length, 0, 0, 1],
			batchSize: 10,
		});
		expect(first.coverage).toEqual({
			active: 2,
			staged: 2,
			missing: 0,
			wrongDimensions: 0,
			quarantined: 0,
			ready: true,
		});
		expect(raw.prepare("SELECT COUNT(*) AS count FROM vec_embeddings_staging").get()).toEqual({ count: 2 });
		raw.exec("DELETE FROM embeddings WHERE id = 'source-embedding'");
		const second = await stageEmbeddingBatch({
			accessor,
			configured: { ...config, model: "qwen3-embedding:0.6b", dimensions: 4 },
			fetchEmbedding: async () => [0, 0, 0, 0],
			batchSize: 10,
		});
		expect(second.coverage).toEqual({
			active: 1,
			staged: 1,
			missing: 0,
			wrongDimensions: 0,
			quarantined: 0,
			ready: true,
		});
		expect(raw.prepare("SELECT id FROM vec_embeddings_staging").all()).toHaveLength(1);
	});

	it("fails closed when the target provider returns the wrong vector dimension", async () => {
		const raw = openConnection(":memory:", { networkFilesystem: false, now: new Date().toISOString() });
		raw.exec(`
			DROP TABLE IF EXISTS embeddings;
			DROP TABLE IF EXISTS embeddings;
			CREATE TABLE embeddings (id TEXT PRIMARY KEY, content_hash TEXT UNIQUE, vector BLOB, dimensions INTEGER, source_type TEXT, source_id TEXT, chunk_text TEXT, created_at TEXT, agent_id TEXT);
			DROP TABLE IF EXISTS embeddings_staging;
			DROP TABLE IF EXISTS embeddings_staging;
			CREATE TABLE embeddings_staging (id TEXT PRIMARY KEY, content_hash TEXT UNIQUE, vector BLOB, dimensions INTEGER, source_type TEXT, source_id TEXT, chunk_text TEXT, created_at TEXT, agent_id TEXT);
			DROP TABLE IF EXISTS vec_embeddings_staging;
			CREATE TABLE vec_embeddings_staging (id TEXT PRIMARY KEY, embedding BLOB);
			INSERT INTO embeddings VALUES ('memory-embedding', 'memory-hash', X'00', 768, 'memory', 'memory-1', 'memory text', '2026-01-01', 'default');
		`);
		const db = raw as unknown as WriteDb;
		const config = {
			provider: "ollama",
			model: "nomic-embed-text",
			dimensions: 768,
			base_url: "http://127.0.0.1:11434",
		} as const;
		ensureEmbeddingIndexState(db, config);
		beginEmbeddingIndexBuild(db, { ...config, model: "qwen3-embedding:0.6b", dimensions: 4 });
		const accessor = testAccessor(raw, db, true);

		await expect(
			stageEmbeddingBatch({
				accessor,
				configured: { ...config, model: "qwen3-embedding:0.6b", dimensions: 4 },
				fetchEmbedding: async () => [1, 2, 3],
				batchSize: 10,
			}),
		).rejects.toThrow("expected 4");
		expect(stagingCoverage(raw as unknown as ReadDb, 4).ready).toBe(false);
	});

	it("quarantines a context-limit row and continues staging later rows", async () => {
		const raw = openConnection(":memory:", { networkFilesystem: false, now: new Date().toISOString() });
		raw.exec(`
			DROP TABLE IF EXISTS embeddings;
			CREATE TABLE embeddings (
				id TEXT PRIMARY KEY, content_hash TEXT UNIQUE, vector BLOB, dimensions INTEGER,
				source_type TEXT, source_id TEXT, chunk_text TEXT, created_at TEXT, agent_id TEXT
			);
			DROP TABLE IF EXISTS embeddings_staging;
			CREATE TABLE embeddings_staging (
				id TEXT PRIMARY KEY, content_hash TEXT UNIQUE, vector BLOB, dimensions INTEGER,
				source_type TEXT, source_id TEXT, chunk_text TEXT, created_at TEXT, agent_id TEXT
			);
			DROP TABLE IF EXISTS vec_embeddings_staging;
			CREATE TABLE vec_embeddings_staging (id TEXT PRIMARY KEY, embedding BLOB);
			CREATE TABLE IF NOT EXISTS embedding_index_failures (
				id INTEGER PRIMARY KEY AUTOINCREMENT, content_hash TEXT NOT NULL,
				source_type TEXT NOT NULL, source_id TEXT NOT NULL, agent_id TEXT,
				target_fingerprint TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
				failure_class TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1,
				retry_policy TEXT NOT NULL DEFAULT 'quarantined', first_failed_at TEXT NOT NULL,
				last_failed_at TEXT NOT NULL, UNIQUE(agent_id,source_type,source_id,content_hash,target_fingerprint)
			);
			INSERT INTO embeddings VALUES
				('poison', 'poison-hash', X'00', 768, 'memory', 'memory-poison', 'poison', '2026-01-01', 'agent-a'),
				('later-a', 'later-hash-a', X'00', 768, 'memory', 'memory-a', 'later-a', '2026-01-02', 'agent-a'),
				('later-b', 'later-hash-b', X'00', 768, 'memory', 'memory-b', 'later-b', '2026-01-03', 'agent-a');
		`);
		const db = raw as unknown as WriteDb;
		const active = {
			provider: "ollama",
			model: "custom-a",
			dimensions: 768,
			base_url: "http://127.0.0.1:11434",
		} as const;
		const desired = { ...active, model: "custom-b", dimensions: 4 };
		ensureEmbeddingIndexState(db, active);
		beginEmbeddingIndexBuild(db, desired);
		const accessor = testAccessor(raw, db, true);
		let fetches = 0;
		const first = await stageEmbeddingBatch({
			accessor,
			configured: desired,
			fetchEmbedding: async (text, _cfg, _role, opts) => {
				fetches++;
				if (text === "poison") {
					opts?.onFailure?.("context_limit");
					return null;
				}
				return [1, 0, 0, 0];
			},
			batchSize: 10,
		});
		expect(first.coverage).toEqual({
			active: 3,
			staged: 2,
			missing: 1,
			wrongDimensions: 0,
			quarantined: 1,
			ready: true,
		});
		expect(raw.prepare("SELECT source_id, failure_class, retry_policy FROM embedding_index_failures").all()).toEqual([
			{ source_id: "memory-poison", failure_class: "context_limit", retry_policy: "quarantined" },
		]);
		expect(fetches).toBe(3);

		const second = await stageEmbeddingBatch({
			accessor,
			configured: desired,
			fetchEmbedding: async () => {
				fetches++;
				return [1, 0, 0, 0];
			},
			batchSize: 10,
		});
		expect(second.staged).toBe(0);
		expect(second.coverage?.ready).toBe(true);
		expect(fetches).toBe(3);

		raw.exec("DELETE FROM embeddings WHERE id = 'poison'");
		const afterPurge = await stageEmbeddingBatch({
			accessor,
			configured: desired,
			fetchEmbedding: async () => [1, 0, 0, 0],
			batchSize: 10,
		});
		expect(afterPurge.coverage).toEqual({
			active: 2,
			staged: 2,
			missing: 0,
			wrongDimensions: 0,
			quarantined: 0,
			ready: true,
		});
	});
});

describe("staging promotion", () => {
	it("rolls back the profile and metadata together when the owner rejects the promotion witness", async () => {
		const root = mkdtempSync(join(tmpdir(), "embed-promotion-owner-"));
		try {
			await initTestDbAccessor(join(root, "memory", "memories.db"), { agentsDir: root });
			const accessor = getDbAccessor();
			const owner = await getDbOwnerForAccessor(accessor);
			const now = new Date().toISOString();
			const active = { model: "old-model", fingerprint: "old-profile", dimensions: 3 };
			const promoted = { model: "new-model", fingerprint: "new-profile", dimensions: 3 };
			await accessor.withWriteTxAsync((db) => {
				db.prepare(
					"INSERT INTO embedding_index_state(id,active_profile_json,state,created_at,updated_at) VALUES(1,?,'ready',?,?) ON CONFLICT(id) DO UPDATE SET active_profile_json=excluded.active_profile_json",
				).run(JSON.stringify(active), now, now);
				db.prepare(
					"INSERT INTO memories(id,content,embedding_model,agent_id,created_at,updated_at) VALUES('model-memory','evidence','old-model','default',?,?)",
				).run(now, now);
				db.prepare(`INSERT INTO embeddings(id,source_id,content_hash,agent_id,source_type,dimensions,vector,created_at,chunk_text)
					VALUES('model-vector','model-memory','fixture-hash','default','memory',3,X'0000803F0000000000000000',?,'evidence')`).run(
					now,
				);
			});
			const promote = (fingerprint: string) =>
				ownerBatch(
					owner,
					[
						{
							sql: "UPDATE embedding_index_state SET active_profile_json=?,state='ready',staging_profile_json=NULL WHERE id=1",
							params: [JSON.stringify(promoted)],
							requireChanges: true,
						},
					],
					{
						operation: "embedding-index.promote",
						lane: "maintenance",
						deadlineMs: 60_000,
						embeddingModelPromotion: { model: promoted.model, fingerprint },
					},
				);
			const state = () =>
				accessor.withReadDbAsync((db) => ({
					profile: db.prepare("SELECT active_profile_json FROM embedding_index_state WHERE id=1").get(),
					memory: db.prepare("SELECT embedding_model FROM memories WHERE id='model-memory'").get(),
				}));
			await expect(promote("stale-profile")).rejects.toMatchObject({ code: "AUTHORITY_CHANGED" });
			expect(await state()).toEqual({
				profile: { active_profile_json: JSON.stringify(active) },
				memory: { embedding_model: active.model },
			});
			await promote(promoted.fingerprint);
			expect(await state()).toEqual({
				profile: { active_profile_json: JSON.stringify(promoted) },
				memory: { embedding_model: promoted.model },
			});
		} finally {
			await closeDbAccessor();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("settles stage rows and their vectors through the running DB owner", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-stage-owner-"));
		const active = { provider: "ollama", model: "old-model", dimensions: 3, base_url: "http://127.0.0.1:9" } as const;
		const staged = { ...active, model: "new-model" };
		try {
			await initTestDbAccessor(join(root, "memory", "memories.db"), { agentsDir: root });
			const accessor = getDbAccessor();
			await accessor.withWriteTxAsync((db) => {
				const now = new Date().toISOString();
				ensureEmbeddingIndexState(db, active);
				beginEmbeddingIndexBuild(db, staged);
				db.exec(
					"DROP TABLE IF EXISTS vec_embeddings_staging; CREATE VIRTUAL TABLE vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
				);
				db.prepare(
					"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,agent_id,created_at) VALUES('active-stage','active-hash',zeroblob(12),3,'source_chunk','artifact:one','source evidence','default',?)",
				).run(now);
				db.prepare(`INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,agent_id,created_at)
					VALUES ('unresolved-stage','unresolved-hash',zeroblob(12),3,'source_chunk','artifact:unknown','unresolved evidence',NULL,?),
					       ('purged-stage','purged-hash',zeroblob(12),3,'source_chunk','artifact:purge','purging evidence','purging',?)`).run(
					now,
					now,
				);
				db.prepare(
					"INSERT INTO agent_purge_progress(agent_id,job_id,generation,phase,updated_at) VALUES ('purging','purge-fixture',1,'fenced',?)",
				).run(now);
				db.prepare(`INSERT INTO embeddings_staging(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,agent_id,created_at)
					SELECT id,content_hash,vector,dimensions,source_type,source_id,chunk_text,agent_id,created_at
					FROM embeddings WHERE id='unresolved-stage'`).run();
			});
			const owner = await getDbOwnerForAccessor(accessor);
			const step = () =>
				stageEmbeddingBatch({
					accessor,
					owner,
					configured: staged,
					batchSize: 8,
					fetchEmbedding: async () => [0, 1, 0],
				});
			expect(await step()).toMatchObject({ staged: 1, coverage: { active: 2, missing: 1, ready: false } });
			expect(
				await accessor.withReadDbAsync((db) =>
					db
						.prepare(
							"SELECT s.source_id,s.agent_id,hex(s.vector) AS vector FROM embeddings_staging s JOIN vec_embeddings_staging v ON v.id=s.id",
						)
						.all(),
				),
			).toEqual([{ source_id: "artifact:one", agent_id: "default", vector: "000000000000803F00000000" }]);
			await accessor.withWriteTxAsync((db) => db.prepare("DELETE FROM embeddings WHERE id='active-stage'").run());
			expect(await step()).toMatchObject({ staged: 0, coverage: { active: 1, staged: 0, missing: 1, ready: false } });
			expect(
				await accessor.withReadDbAsync((db) => db.prepare("SELECT count(*) AS n FROM vec_embeddings_staging").get()),
			).toEqual({ n: 0 });
		} finally {
			await closeDbAccessor();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("swaps full index slots while retaining the previous active slot", async () => {
		const raw = openConnection(":memory:", { repair: true, networkFilesystem: false, now: new Date().toISOString() });
		embeddingIndexGenerations(raw as unknown as Parameters<typeof embeddingIndexGenerations>[0]);
		raw.exec(`
				DROP TABLE IF EXISTS embeddings;
			CREATE TABLE embeddings (id TEXT, content_hash TEXT, dimensions INTEGER, source_type TEXT, source_id TEXT, created_at TEXT);
			DROP TABLE IF EXISTS embeddings_staging;
			CREATE TABLE embeddings_staging (id TEXT, content_hash TEXT UNIQUE, dimensions INTEGER, source_type TEXT, source_id TEXT, created_at TEXT);
			DROP TABLE IF EXISTS vec_embeddings;
			CREATE TABLE vec_embeddings (id TEXT, embedding BLOB);
			DROP TABLE IF EXISTS vec_embeddings_staging;
			CREATE TABLE vec_embeddings_staging (id TEXT, embedding BLOB);
			`);
		const db = raw as unknown as WriteDb;
		const config = {
			provider: "ollama",
			model: "nomic-embed-text",
			dimensions: 768,
			base_url: "http://127.0.0.1:11434",
		} as const;
		ensureEmbeddingIndexState(db, config);
		beginEmbeddingIndexBuild(db, { ...config, model: "qwen3-embedding:0.6b", dimensions: 1024 });
		raw.exec(`
				INSERT INTO memories (id, embedding_model, content, created_at, updated_at) VALUES ('memory-1', 'nomic-embed-text', 'Fixture memory', '2026-01-01', '2026-01-01');
			INSERT INTO embeddings VALUES ('old', 'content', 768, 'memory', 'memory-1', '2026-01-01');
			INSERT INTO embeddings_staging VALUES ('new', 'content', 1024, 'memory', 'memory-1', '2026-01-01');
			INSERT INTO vec_embeddings VALUES ('old', X'00');
			INSERT INTO vec_embeddings_staging VALUES ('new', X'01');
		`);
		const accessor = {
			...testAccessor(raw, db),
			withWriteTxAsync: async <T>(fn: (write: WriteDb) => T) => testTransaction(raw, db, fn),
		};
		ownedEmbeddingFixture(raw);
		expect(await promoteStagingIndex(accessor)).toBe(true);
		expect(raw.prepare("SELECT embedding_model FROM memories WHERE id='memory-1'").get()).toEqual({
			embedding_model: "qwen3-embedding:0.6b",
		});
		expect(raw.prepare("SELECT id, dimensions FROM embeddings").get()).toEqual({ id: "new", dimensions: 1024 });
		expect(raw.prepare("SELECT id, dimensions FROM embeddings_staging").get()).toEqual({ id: "old", dimensions: 768 });
		expect(raw.prepare("SELECT id FROM vec_embeddings").get()).toEqual({ id: "new" });
		expect(raw.prepare("SELECT id FROM vec_embeddings_staging").get()).toEqual({ id: "old" });
	});

	it("keeps the promoted sqlite-vec virtual table queryable", async () => {
		if (!VEC_EXTENSION) return;
		const raw = openConnection(":memory:", { repair: true, networkFilesystem: false, now: new Date().toISOString() });
		raw.prepare("SELECT vec_version()").get();
		embeddingIndexGenerations(raw as unknown as Parameters<typeof embeddingIndexGenerations>[0]);
		raw.exec(`
			DROP TABLE IF EXISTS embeddings;
			CREATE TABLE embeddings (id TEXT, content_hash TEXT, vector BLOB, dimensions INTEGER, source_type TEXT, source_id TEXT, created_at TEXT);
			DROP TABLE IF EXISTS embeddings_staging;
			CREATE TABLE embeddings_staging (id TEXT, content_hash TEXT UNIQUE, vector BLOB, dimensions INTEGER, source_type TEXT, source_id TEXT, created_at TEXT);
			DROP TABLE IF EXISTS vec_embeddings;
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3] distance_metric=cosine);
			DROP TABLE IF EXISTS vec_embeddings_staging;
			CREATE VIRTUAL TABLE vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3] distance_metric=cosine);
		`);
		const db = raw as unknown as WriteDb;
		const config = {
			provider: "ollama",
			model: "nomic-embed-text",
			dimensions: 3,
			base_url: "http://127.0.0.1:11434",
		} as const;
		ensureEmbeddingIndexState(db, config);
		beginEmbeddingIndexBuild(db, { ...config, model: "qwen3-embedding:0.6b" });
		raw.exec(`
			INSERT INTO memories (id, embedding_model, content, created_at, updated_at) VALUES ('memory-1', 'nomic-embed-text', 'Fixture memory', '2026-01-01', '2026-01-01');
			INSERT INTO embeddings VALUES ('old', 'content', X'0000803F0000000000000000', 3, 'memory', 'memory-1', '2026-01-01');
			INSERT INTO embeddings_staging VALUES ('new', 'content', X'000000000000803F00000000', 3, 'memory', 'memory-1', '2026-01-01');
		`);
		raw.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)").run("old", new Float32Array([1, 0, 0]));
		raw
			.prepare("INSERT INTO vec_embeddings_staging (id, embedding) VALUES (?, ?)")
			.run("new", new Float32Array([0, 1, 0]));
		addScopeColumns(raw);
		classificationSchema(raw);
		const accessor: DbAccessor = {
			withWriteTx: (fn) => testTransaction(raw, db, fn),
			withWriteTxAsync: async (fn) => testTransaction(raw, db, fn),
			withReadDb: (fn) => fn(raw as unknown as ReadDb),
			withReadDbAsync: async (fn) => fn(raw as unknown as ReadDb),
			close: () => undefined,
			checkpointWal: () => undefined,
			incrementalVacuum: () => 0,
		};

		expect(await promoteStagingIndex(accessor)).toBe(true);
		const nearest = raw
			.prepare("SELECT id FROM vec_embeddings_staging WHERE embedding MATCH ? AND k = 1")
			.get(new Float32Array([0, 1, 0]));
		expect(nearest).toEqual({ id: "new" });
	});

	it("finds a memory embedded after the projection moved to the staging slot", async () => {
		if (!VEC_EXTENSION) return;
		const raw = openConnection(":memory:", { repair: true, networkFilesystem: false, now: new Date().toISOString() });
		raw.prepare("SELECT vec_version()").get();
		embeddingIndexGenerations(raw as unknown as Parameters<typeof embeddingIndexGenerations>[0]);
		raw.exec(`
			DROP TABLE IF EXISTS embeddings;
			CREATE TABLE embeddings (id TEXT, content_hash TEXT, vector BLOB, dimensions INTEGER, source_type TEXT, source_id TEXT, created_at TEXT);
			DROP TABLE IF EXISTS embeddings_staging;
			CREATE TABLE embeddings_staging (id TEXT, content_hash TEXT UNIQUE, vector BLOB, dimensions INTEGER, source_type TEXT, source_id TEXT, created_at TEXT);
			DROP TABLE IF EXISTS vec_embeddings;
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3] distance_metric=cosine);
			DROP TABLE IF EXISTS vec_embeddings_staging;
			CREATE VIRTUAL TABLE vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3] distance_metric=cosine);
		`);
		const db = raw as unknown as WriteDb;
		const config = {
			provider: "ollama",
			model: "nomic-embed-text",
			dimensions: 3,
			base_url: "http://127.0.0.1:11434",
		} as const;
		ensureEmbeddingIndexState(db, config);
		beginEmbeddingIndexBuild(db, { ...config, model: "qwen3-embedding:0.6b" });
		raw.exec(`
			INSERT INTO memories (id, embedding_model, content, created_at, updated_at) VALUES ('memory-1', 'nomic-embed-text', 'Fixture memory', '2026-01-01', '2026-01-01');
			INSERT INTO embeddings VALUES ('old', 'content', X'0000803F0000000000000000', 3, 'memory', 'memory-1', '2026-01-01');
			INSERT INTO embeddings_staging VALUES ('new', 'content', X'000000000000803F00000000', 3, 'memory', 'memory-1', '2026-01-01');
		`);
		raw.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)").run("old", new Float32Array([1, 0, 0]));
		raw
			.prepare("INSERT INTO vec_embeddings_staging (id, embedding) VALUES (?, ?)")
			.run("new", new Float32Array([0, 1, 0]));
		addScopeColumns(raw);
		classificationSchema(raw);
		const accessor: DbAccessor = {
			withWriteTx: (fn) => testTransaction(raw, db, fn),
			withWriteTxAsync: async (fn) => testTransaction(raw, db, fn),
			withReadDb: (fn) => fn(raw as unknown as ReadDb),
			withReadDbAsync: async (fn) => fn(raw as unknown as ReadDb),
			close: () => undefined,
			checkpointWal: () => undefined,
			incrementalVacuum: () => 0,
		};
		expect(await promoteStagingIndex(accessor)).toBe(true);
		expect(readEmbeddingIndexState(raw as unknown as ReadDb)?.active.projectionSlot).toBe("staging");

		raw.exec(`
			INSERT INTO memories (id, embedding_model, content, created_at, updated_at) VALUES ('memory-2', 'qwen3-embedding:0.6b', 'Fixture memory', '2026-01-01', '2026-01-01');
			INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,created_at) VALUES ('fresh', 'fresh-content', X'00000000000000000000803F', 3, 'memory', 'memory-2', '2026-01-02');
		`);
		syncVecInsert(db, "fresh", [0, 0, 1]);

		expect(activeKnn(ownedEmbeddingFixture(raw), [0, 0, 1], 1)).toEqual(["memory-2"]);
	});

	it("heals a vector stranded in the inactive slot on the startup backfill", async () => {
		if (!VEC_EXTENSION) return;
		const raw = openConnection(":memory:", { repair: true, networkFilesystem: false, now: new Date().toISOString() });
		raw.prepare("SELECT vec_version()").get();
		embeddingIndexGenerations(raw as unknown as Parameters<typeof embeddingIndexGenerations>[0]);
		raw.exec(`
			DROP TABLE IF EXISTS embeddings;
			CREATE TABLE embeddings (id TEXT, content_hash TEXT, vector BLOB, dimensions INTEGER, source_type TEXT, source_id TEXT, created_at TEXT);
			DROP TABLE IF EXISTS embeddings_staging;
			CREATE TABLE embeddings_staging (id TEXT, content_hash TEXT UNIQUE, vector BLOB, dimensions INTEGER, source_type TEXT, source_id TEXT, created_at TEXT);
			DROP TABLE IF EXISTS vec_embeddings;
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3] distance_metric=cosine);
			DROP TABLE IF EXISTS vec_embeddings_staging;
			CREATE VIRTUAL TABLE vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3] distance_metric=cosine);
		`);
		const db = raw as unknown as WriteDb;
		const config = {
			provider: "ollama",
			model: "nomic-embed-text",
			dimensions: 3,
			base_url: "http://127.0.0.1:11434",
		} as const;
		ensureEmbeddingIndexState(db, config);
		beginEmbeddingIndexBuild(db, { ...config, model: "qwen3-embedding:0.6b" });
		raw.exec(`
			INSERT INTO memories (id, embedding_model, content, created_at, updated_at) VALUES ('memory-1', 'nomic-embed-text', 'Fixture memory', '2026-01-01', '2026-01-01');
			INSERT INTO embeddings VALUES ('old', 'content', X'0000803F0000000000000000', 3, 'memory', 'memory-1', '2026-01-01');
			INSERT INTO embeddings_staging VALUES ('new', 'content', X'000000000000803F00000000', 3, 'memory', 'memory-1', '2026-01-01');
		`);
		raw.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)").run("old", new Float32Array([1, 0, 0]));
		raw
			.prepare("INSERT INTO vec_embeddings_staging (id, embedding) VALUES (?, ?)")
			.run("new", new Float32Array([0, 1, 0]));
		addScopeColumns(raw);
		classificationSchema(raw);
		const accessor: DbAccessor = {
			withWriteTx: (fn) => testTransaction(raw, db, fn),
			withWriteTxAsync: async (fn) => testTransaction(raw, db, fn),
			withReadDb: (fn) => fn(raw as unknown as ReadDb),
			withReadDbAsync: async (fn) => fn(raw as unknown as ReadDb),
			close: () => undefined,
			checkpointWal: () => undefined,
			incrementalVacuum: () => 0,
		};
		expect(await promoteStagingIndex(accessor)).toBe(true);
		expect(readEmbeddingIndexState(raw as unknown as ReadDb)?.active.projectionSlot).toBe("staging");

		raw.exec(`
			INSERT INTO memories (id, embedding_model, content, created_at, updated_at) VALUES ('memory-2', 'qwen3-embedding:0.6b', 'Fixture memory', '2026-01-01', '2026-01-01');
			INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,created_at) VALUES ('fresh', 'fresh-content', X'00000000000000000000803F', 3, 'memory', 'memory-2', '2026-01-02');
		`);
		raw.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)").run("fresh", new Float32Array([0, 0, 1]));
		expect(activeKnn(ownedEmbeddingFixture(raw), [0, 0, 1], 5)).not.toContain("memory-2");

		backfillVecEmbeddings(raw, 3, undefined, { log: () => undefined });

		expect(activeKnn(ownedEmbeddingFixture(raw), [0, 0, 1], 1)).toEqual(["memory-2"]);
	});

	it("rolls back vec rebuild when index state commit fails after vector insertion", async () => {
		if (!VEC_EXTENSION) return;
		const raw = openConnection(":memory:", { repair: true, networkFilesystem: false, now: new Date().toISOString() });
		raw.prepare("SELECT vec_version()").get();
		embeddingIndexGenerations(raw as unknown as Parameters<typeof embeddingIndexGenerations>[0]);
		raw.exec(`
			DROP TABLE IF EXISTS embeddings;
			CREATE TABLE embeddings (id TEXT, content_hash TEXT UNIQUE, vector BLOB, dimensions INTEGER, source_type TEXT, source_id TEXT, created_at TEXT);
			DROP TABLE IF EXISTS embeddings_staging;
			CREATE TABLE embeddings_staging (id TEXT, content_hash TEXT UNIQUE, vector BLOB, dimensions INTEGER, source_type TEXT, source_id TEXT, created_at TEXT);
			DROP TABLE IF EXISTS vec_embeddings;
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3] distance_metric=cosine);
			DROP TABLE IF EXISTS vec_embeddings_staging;
			CREATE VIRTUAL TABLE vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3] distance_metric=cosine);
		`);
		const db = raw as unknown as WriteDb;
		const active = {
			provider: "ollama",
			model: "nomic-embed-text",
			dimensions: 3,
			base_url: "http://127.0.0.1:11434",
		} as const;
		const staged = { ...active, model: "qwen3-embedding:0.6b" };
		ensureEmbeddingIndexState(db, active);
		beginEmbeddingIndexBuild(db, staged);
		raw.exec(`
			INSERT INTO memories (id, embedding_model, content, created_at, updated_at) VALUES ('memory-1', 'nomic-embed-text', 'Fixture memory', '2026-01-01', '2026-01-01');
			INSERT INTO embeddings VALUES ('old', 'shared-content', X'0000803F0000000000000000', 3, 'memory', 'memory-1', '2026-01-01');
			INSERT INTO embeddings_staging VALUES ('new', 'shared-content', X'000000000000803F00000000', 3, 'memory', 'memory-1', '2026-01-01');
		`);
		raw.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)").run("old", new Float32Array([1, 0, 0]));
		raw
			.prepare("INSERT INTO vec_embeddings_staging (id, embedding) VALUES (?, ?)")
			.run("new", new Float32Array([0, 1, 0]));

		const failingDb = failIndexStateUpdateOnce(raw);
		addScopeColumns(raw);
		classificationSchema(raw);
		const accessor: DbAccessor = {
			withWriteTx: (fn) => testTransaction(raw, failingDb, fn),
			withWriteTxAsync: async (fn) => testTransaction(raw, failingDb, fn),
			withReadDb: (fn) => fn(raw as unknown as ReadDb),
			withReadDbAsync: async (fn) => fn(raw as unknown as ReadDb),
			close: () => undefined,
			checkpointWal: () => undefined,
			incrementalVacuum: () => 0,
		};

		await expect(promoteStagingIndex(accessor)).rejects.toThrow("simulated index-state update failure");
		expect(readEmbeddingIndexState(raw as unknown as ReadDb)?.state).toBe("building");
		expect(raw.prepare("SELECT id, content_hash FROM embeddings").get()).toEqual({
			id: "old",
			content_hash: "shared-content",
		});
		expect(raw.prepare("SELECT id, content_hash FROM embeddings_staging").get()).toEqual({
			id: "new",
			content_hash: "shared-content",
		});
		expect(raw.prepare("SELECT id FROM vec_embeddings").get()).toEqual({ id: "old" });
		expect(raw.prepare("SELECT id FROM vec_embeddings_staging").get()).toEqual({ id: "new" });
		expect(raw.prepare("SELECT embedding_model FROM memories WHERE id = 'memory-1'").get()).toEqual({
			embedding_model: "nomic-embed-text",
		});
	});
});

describe("staging migration lifecycle", () => {
	it("fails loudly when the killable owner is omitted", async () => {
		const accessor = {} as DbAccessor;
		await expect(
			startEmbeddingIndexMigration({
				accessor,
				configured: { provider: "ollama", model: "custom-embed", dimensions: 3, base_url: "http://127.0.0.1:11434" },
				fetchEmbedding: async () => [0, 0, 0],
				checkProvider: async () => ({ available: true }),
				pollMs: 1,
				batchSize: 1,
			}),
		).rejects.toThrow("Embedding migration requires owner");
	});
});
