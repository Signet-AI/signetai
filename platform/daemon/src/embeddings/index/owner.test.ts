import { Database } from "bun:sqlite";
import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { runMigrations } from "@signet/core";
import { findSqliteVecExtension } from "../../../../core/src/__tests__/sqlite-vec";
import { migrationFixtureDb } from "../../db/owner/test-support/migration-fixture-db";
import type { DbAccessor, WriteDb } from "../../db/owner/accessor";
import { createDbOwnerClient, DbOwnerDeadlineError, DbOwnerError, type DbOwnerClient } from "../../db/owner/client";
import { stageEmbeddingBatch, startEmbeddingIndexMigration } from "./migration";
import { ownerRun } from "../../db/owner/sql";
import { embeddingProfileFingerprint } from "./profile";
import { ensureEmbeddingIndexState } from "./state";
import type { EmbeddingConfig } from "../../config/memory-config";

const activeConfig: EmbeddingConfig = {
	provider: "ollama",
	model: "nomic-embed-text",
	dimensions: 4,
	base_url: "http://127.0.0.1:11434",
};
const stagingConfig: EmbeddingConfig = {
	...activeConfig,
	model: "qwen3-embedding:0.6b",
	dimensions: 2,
};

function ownerAccessor(): DbAccessor {
	return {
		withWriteTxAsync: async () => {
			throw new Error("owner test must not use the daemon write accessor");
		},
		withReadDbAsync: async () => {
			throw new Error("owner test must not use the daemon read accessor");
		},
		close: () => undefined,
	};
}

interface OwnerStateSnapshot {
	readonly state: string;
	readonly active_profile_json: string;
	readonly staging_profile_json: string | null;
	readonly last_error: string | null;
	readonly projection_cursor_last_id: string | null;
	readonly projection_cursor_slot: string | null;
	readonly staged_count: number;
}

function readOwnerState(path: string, extension: string): OwnerStateSnapshot {
	const database = new Database(path);
	database.exec("PRAGMA busy_timeout = 1000");
	database.loadExtension(extension);
	const state = database
		.prepare(
			"SELECT state, active_profile_json, staging_profile_json, last_error, projection_cursor_last_id, projection_cursor_slot, (SELECT count(*) FROM embeddings_staging) AS staged_count FROM embedding_index_state WHERE id = 1",
		)
		.get() as OwnerStateSnapshot;
	database.close();
	return state;
}

async function waitForOwnerState(
	path: string,
	extension: string,
	predicate: (state: OwnerStateSnapshot) => boolean,
	timeoutMs = 5_000,
): Promise<OwnerStateSnapshot> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		const state = readOwnerState(path, extension);
		if (predicate(state)) return state;
		await new Promise<void>((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("DB owner state did not reach the expected checkpoint");
}

describe("embedding index DB-owner routing", () => {
	let owner: ReturnType<typeof createDbOwnerClient> | null = null;
	let directory: string | null = null;
	let stagingObserver: Database | null = null;

	afterEach(async () => {
		stagingObserver?.close();
		stagingObserver = null;
		await owner?.close();
		owner = null;
		if (directory !== null) rmSync(directory, { recursive: true, force: true });
		directory = null;
	});

	const extension = findSqliteVecExtension();
	let path = "";
	let stagedCommitGate = "";
	async function prepareStagingFixture(count: number, pauseStagingCommit = false): Promise<void> {
		if (extension === null) return;
		const rawDirectory = mkdtempSync(join(tmpdir(), "signet-embedding-owner-"));
		directory = rawDirectory;
		path = join(rawDirectory, "memories.db");
		const raw = new Database(path);
		raw.exec("PRAGMA journal_mode = WAL");
		raw.loadExtension(extension);
		runMigrations(migrationFixtureDb(raw));
		raw.exec(`
			DROP TABLE IF EXISTS vec_embeddings;
			DROP TABLE IF EXISTS vec_embeddings_staging;
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[4] distance_metric=cosine);
			CREATE VIRTUAL TABLE vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[2] distance_metric=cosine);
			INSERT INTO agents(id,name,created_at,updated_at) VALUES('agent-a','A','now','now'),('agent-b','B','now','now');
		`);
		const insertMemory = raw.prepare(
			"INSERT INTO memories (id, content, type, agent_id, embedding_model, created_at, updated_at, updated_by) VALUES (?, ?, 'fact', ?, ?, 'now', 'now', 'fixture')",
		);
		const insertEmbedding = raw.prepare(
			"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		);
		const insertProjection = raw.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)");
		raw.exec("BEGIN");
		for (let index = 0; index < count; index++) {
			const id = `memory-${index}`;
			const embeddingId = `embedding-${index}`;
			const agentId = index % 2 === 0 ? "agent-a" : "agent-b";
			insertMemory.run(id, `owner-routed embedding ${index}`, agentId, "nomic-embed-text");
			insertEmbedding.run(
				embeddingId,
				`hash-${index}`,
				new Float32Array([1, 0, 0, 0]),
				4,
				"memory",
				id,
				`owner-routed embedding ${index}`,
				"2026-01-01",
				agentId,
			);
			insertProjection.run(embeddingId, new Float32Array([1, 0, 0, 0]));
		}
		raw.exec("COMMIT");
		ensureEmbeddingIndexState(raw as unknown as WriteDb, activeConfig);
		raw.close();
		let workerPath: string | undefined;
		if (pauseStagingCommit) {
			stagedCommitGate = join(rawDirectory, "staged-commit");
			workerPath = join(rawDirectory, "staging-worker.ts");
			writeFileSync(
				workerPath,
				`process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS = "500";
process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_GATE = ${JSON.stringify(stagedCommitGate)};
const { runDbOwnerWorker } = await import(${JSON.stringify(fileURLToPath(new URL("../../db/owner/db-owner-worker.ts", import.meta.url)))});
runDbOwnerWorker();
`,
			);
		}
		owner = createDbOwnerClient({ dbPath: path, workerPath });
		await owner.start();
	}

	for (const transient of [true, false]) {
		it(`${transient ? "resumes transient" : "stops permanent"} owner failures without losing staging`, async () => {
			if (extension === null) throw new Error("sqlite-vec required");
			await prepareStagingFixture(12);
			if (owner === null) throw new Error("owner required");
			const realOwner = owner;
			const failuresAt: number[] = [];
			let armed = false;
			const faultOwner: DbOwnerClient = {
				...realOwner,
				submit(request, options) {
					if (armed && failuresAt.length < (transient ? 2 : 1)) {
						failuresAt.push(Date.now());
						throw transient
							? new DbOwnerDeadlineError("fixture")
							: new DbOwnerError("SQLITE_ERROR", "permanent fixture failure");
					}
					return realOwner.submit(request, options);
				},
			};
			const handle = await startEmbeddingIndexMigration({
				accessor: ownerAccessor(),
				configured: stagingConfig,
				owner: faultOwner,
				fetchEmbedding: async () => [0.25, 0.75],
				checkProvider: async () => {
					armed = true;
					return { available: true };
				},
				pollMs: 10,
				batchSize: 8,
			});
			if (handle === null) throw new Error("migration required");
			try {
				const state = await waitForOwnerState(path, extension, (state) => {
					if (transient && !handle.getStats().running && state.state !== "ready")
						throw new Error(`Transient owner error stopped migration in ${state.state}`);
					return state.state === (transient ? "ready" : "failed");
				});
				expect(failuresAt).toHaveLength(transient ? 2 : 1);
				if (transient) {
					expect(failuresAt[1] - failuresAt[0]).toBeGreaterThanOrEqual(100);
					expect(state.staged_count).toBe(12);
				} else {
					expect(state.last_error).toContain("permanent fixture failure");
				}
			} finally {
				await handle.stop();
			}
		});
	}

	describe("transient owner retry exhaustion", () => {
		beforeAll(async () => prepareStagingFixture(12));
		it("stops after six failures with increasing backoff and durable failed state", async () => {
			if (extension === null || owner === null) throw new Error("vector owner required");
			const realOwner = owner;
			let armed = false;
			const failuresAt: number[] = [];
			const faultOwner: DbOwnerClient = {
				...realOwner,
				submit(request, options) {
					if (armed && failuresAt.length < 6) {
						failuresAt.push(Date.now());
						throw new DbOwnerDeadlineError("exhaustion fixture");
					}
					return realOwner.submit(request, options);
				},
			};
			const handle = await startEmbeddingIndexMigration({
				accessor: ownerAccessor(),
				configured: stagingConfig,
				owner: faultOwner,
				fetchEmbedding: async () => [0.25, 0.75],
				checkProvider: async () => {
					armed = true;
					return { available: true };
				},
				pollMs: 1,
				batchSize: 8,
			});
			if (handle === null) throw new Error("migration required");
			try {
				const state = await waitForOwnerState(
					path,
					extension,
					(state) => state.state === "failed" && !handle.getStats().running,
					4000,
				);
				expect(failuresAt).toHaveLength(6);
				for (let i = 1; i < failuresAt.length; i++)
					expect(failuresAt[i] - failuresAt[i - 1]).toBeGreaterThanOrEqual(100 * 2 ** Math.min(i - 1, 2));
				expect(state.last_error).toContain("exhaustion fixture");
				expect(handle.getStats().running).toBe(false);
			} finally {
				await handle.stop();
			}
		});
	});

	describe("staging recovery", () => {
		beforeAll(async () => prepareStagingFixture(205, true));

		it("recovers staged embeddings and atomically promotes without daemon SQLite calls", async () => {
			if (extension === null) return;
			if (owner === null) throw new Error("recovery fixture owner did not start");
			expect(owner.health()).toMatchObject({ state: "ready", generation: 1 });
			stagingObserver = new Database(path, { readonly: true });
			const versions = new Set<unknown>();
			let fetched = 0;
			const handle = await startEmbeddingIndexMigration({
				accessor: ownerAccessor(),
				configured: stagingConfig,
				fetchEmbedding: async () => {
					if (++fetched === 1) writeFileSync(stagedCommitGate, "armed");
					versions.add(stagingObserver?.prepare("PRAGMA data_version").get()?.data_version);
					return [0.25, 0.75];
				},
				checkProvider: async () => ({ available: true }),
				pollMs: 10,
				batchSize: 205,
				owner,
			});
			if (handle === null) throw new Error("owner migration did not start");
			let crashedDuringStaging = false;
			await waitForOwnerState(path, extension, (state) => {
				if (state.last_error) throw new Error(state.last_error);
				if (
					state.state !== "building" ||
					state.staged_count <= 0 ||
					state.staged_count >= 205 ||
					existsSync(stagedCommitGate)
				)
					return false;
				const pid = owner?.health().pid;
				if (pid === null || pid === undefined) throw new Error("owner did not publish a pid before staging crash");
				process.kill(pid, "SIGKILL");
				crashedDuringStaging = true;
				return true;
			});
			expect(crashedDuringStaging).toBe(true);
			await waitForOwnerState(path, extension, (state) => {
				if (state.last_error) throw new Error(state.last_error);
				return state.state === "ready" && state.active_profile_json.includes(stagingConfig.model);
			});
			expect(owner.health().generation).toBeGreaterThan(1);
			await handle.stop();
			expect(versions.size).toBeLessThanOrEqual(50);

			const verify = new Database(path);
			verify.loadExtension(extension);
			const state = verify
				.prepare(
					"SELECT state, active_profile_json, last_error, projection_cursor_last_id, projection_cursor_slot FROM embedding_index_state WHERE id = 1",
				)
				.get() as {
				state: string;
				active_profile_json: string;
				last_error: string | null;
				projection_cursor_last_id: string | null;
				projection_cursor_slot: string | null;
			};
			const active = JSON.parse(state.active_profile_json) as { model: string; dimensions: number };
			expect(state.state, state.last_error ?? "").toBe("ready");
			expect(active.model).toBe(stagingConfig.model);
			expect(active.dimensions).toBe(stagingConfig.dimensions);
			expect(state.projection_cursor_last_id).toBeNull();
			expect(state.projection_cursor_slot).toBeNull();
			expect(verify.prepare("SELECT COUNT(*) AS count FROM embeddings").get()).toEqual({ count: 205 });
			expect(verify.prepare("SELECT COUNT(*) AS count FROM embeddings_staging").get()).toEqual({ count: 205 });
			expect(verify.prepare("SELECT COUNT(*) AS count FROM vec_embeddings_staging").get()).toEqual({ count: 205 });
			expect(
				verify.prepare("SELECT agent_id, COUNT(*) AS count FROM embeddings GROUP BY agent_id ORDER BY agent_id").all(),
			).toEqual([
				{ agent_id: "agent-a", count: 103 },
				{ agent_id: "agent-b", count: 102 },
			]);
			verify.close();
		});
	});

	describe("staging batch durability", () => {
		beforeAll(async () => prepareStagingFixture(9));

		it("persists fetched rows on provider failure but rejects rows whose ownership changed", async () => {
			if (extension === null) return;
			const batchOwner = owner;
			if (batchOwner === null) throw new Error("staging fixture owner did not start");
			await ownerRun(
				batchOwner,
				"UPDATE embedding_index_state SET state='building',staging_profile_json=? WHERE id=1",
				[
					JSON.stringify({
						...stagingConfig,
						fingerprint: embeddingProfileFingerprint(stagingConfig),
						projectionSlot: "staging",
					}),
				],
				{ operation: "fixture.begin", lane: "write" },
			);
			let fetched = 0;
			await expect(
				stageEmbeddingBatch({
					accessor: ownerAccessor(),
					owner: batchOwner,
					configured: stagingConfig,
					batchSize: 9,
					fetchEmbedding: async () => {
						if (++fetched === 3) {
							await ownerRun(batchOwner, "UPDATE embeddings SET agent_id='agent-a' WHERE id='embedding-1'", [], {
								operation: "fixture.move",
								lane: "write",
							});
							throw new Error("provider interrupted");
						}
						return [0.25, 0.75];
					},
				}),
			).rejects.toThrow("provider interrupted");
			await batchOwner.close();
			const verify = new Database(path, { readonly: true });
			try {
				verify.loadExtension(extension);
				expect(verify.prepare("SELECT id,agent_id,dimensions FROM embeddings_staging ORDER BY id").all()).toEqual([
					{ id: "embedding-0", agent_id: "agent-a", dimensions: 2 },
				]);
				expect(verify.prepare("SELECT id FROM vec_embeddings_staging").all()).toEqual([{ id: "embedding-0" }]);
			} finally {
				verify.close();
			}
		});
	});

	describe("owner recovery exhaustion", () => {
		beforeAll(async () => prepareStagingFixture(64, true));

		it("fails after six lost owner generations without discarding staged rows", async () => {
			if (extension === null) return;
			const recoveryOwner = owner;
			if (recoveryOwner === null) throw new Error("recovery fixture owner did not start");
			const handle = await startEmbeddingIndexMigration({
				accessor: ownerAccessor(),
				owner: recoveryOwner,
				configured: stagingConfig,
				fetchEmbedding: async () => {
					writeFileSync(stagedCommitGate, "armed");
					return [0.25, 0.75];
				},
				checkProvider: async () => ({ available: true }),
				pollMs: 10,
				batchSize: 64,
			});
			if (handle === null) throw new Error("recovery migration did not start");
			let killed = 0;
			let staged = 0;
			try {
				const state = await waitForOwnerState(
					path,
					extension,
					(snapshot) => {
						if (snapshot.state === "failed") return true;
						if (snapshot.staged_count > staged && !existsSync(stagedCommitGate)) {
							const pid = recoveryOwner.health().pid;
							if (pid === null) throw new Error("owner pid missing before crash");
							staged = snapshot.staged_count;
							process.kill(pid, "SIGKILL");
							killed++;
						}
						return false;
					},
					20_000,
				);
				expect(killed).toBe(6);
				expect(state.last_error).toContain("SIGKILL");
				expect(state.staged_count).toBeGreaterThan(0);
				expect(state.staged_count).toBeLessThan(64);
			} finally {
				await handle.stop();
			}
		}, 30_000);
	});

	it("recovers endpoint-only building state through the DB owner without losing active recall", async () => {
		const extension = findSqliteVecExtension();
		if (extension === null) return;
		const rawDirectory = mkdtempSync(join(tmpdir(), "signet-embedding-owner-endpoint-recovery-"));
		directory = rawDirectory;
		const path = join(rawDirectory, "memories.db");
		const oldConfig: EmbeddingConfig = {
			provider: "ollama",
			model: "custom-embed",
			dimensions: 3,
			base_url: "http://127.0.0.1:11434",
		};
		const currentConfig = { ...oldConfig, base_url: "http://192.168.1.10:11434" };
		const raw = new Database(path);
		raw.loadExtension(extension);
		raw.exec(`
			CREATE TABLE memories (id TEXT PRIMARY KEY, embedding_model TEXT);
			CREATE TABLE embeddings (id TEXT PRIMARY KEY, source_id TEXT);
			CREATE TABLE embeddings_staging (id TEXT PRIMARY KEY, source_id TEXT);
			CREATE TABLE embedding_index_state (
				id INTEGER PRIMARY KEY CHECK (id = 1), active_profile_json TEXT NOT NULL,
				staging_profile_json TEXT, state TEXT NOT NULL, last_error TEXT,
				created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
				migration_phase TEXT, progress_staged INTEGER NOT NULL DEFAULT 0,
				progress_total INTEGER NOT NULL DEFAULT 0, projection_cursor_last_id TEXT,
				projection_cursor_slot TEXT, no_progress_ticks INTEGER NOT NULL DEFAULT 0,
				provider_endpoint TEXT
			);
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3] distance_metric=cosine);
			CREATE VIRTUAL TABLE vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3] distance_metric=cosine);
		`);
		ensureEmbeddingIndexState(raw as unknown as WriteDb, oldConfig);
		const active = JSON.parse(
			(
				raw.prepare("SELECT active_profile_json FROM embedding_index_state WHERE id = 1").get() as {
					active_profile_json: string;
				}
			).active_profile_json,
		) as Record<string, unknown>;
		active.fingerprint = JSON.stringify({
			profile: "custom:ollama:custom-embed",
			provider: oldConfig.provider,
			model: oldConfig.model,
			dimensions: oldConfig.dimensions,
			baseUrl: oldConfig.base_url,
		});
		const staging = {
			...active,
			fingerprint: JSON.stringify({
				profile: "custom:ollama:custom-embed",
				provider: oldConfig.provider,
				model: oldConfig.model,
				dimensions: oldConfig.dimensions,
			}),
			baseUrl: currentConfig.base_url,
			projectionSlot: "staging",
			projectionRebuild: true,
		};
		raw
			.prepare(
				"UPDATE embedding_index_state SET active_profile_json = ?, staging_profile_json = ?, state = 'building' WHERE id = 1",
			)
			.run(JSON.stringify(active), JSON.stringify(staging));
		raw.exec(`
			INSERT INTO embeddings VALUES ('new', 'new-memory');
			INSERT INTO embeddings_staging VALUES ('old', 'old-memory');
		`);
		raw.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)").run("old", new Float32Array([1, 0, 0]));
		raw
			.prepare("INSERT INTO vec_embeddings_staging (id, embedding) VALUES (?, ?)")
			.run("new", new Float32Array([0, 1, 0]));
		raw.close();

		owner = createDbOwnerClient({ dbPath: path });
		const handle = await startEmbeddingIndexMigration({
			accessor: ownerAccessor(),
			configured: currentConfig,
			fetchEmbedding: async () => [1, 0, 0],
			checkProvider: async () => ({ available: true }),
			pollMs: 10,
			batchSize: 1,
			owner,
		});
		expect(handle).toBeNull();
		const state = await waitForOwnerState(path, extension, (snapshot) => snapshot.state === "ready");
		expect(state.staging_profile_json).toBeNull();
		expect(JSON.parse(state.active_profile_json).baseUrl).toBe(currentConfig.base_url);

		const verify = new Database(path);
		verify.loadExtension(extension);
		expect(verify.prepare("SELECT id FROM embeddings").get()).toEqual({ id: "old" });
		expect(verify.prepare("SELECT COUNT(*) AS count FROM embeddings_staging").get()).toEqual({ count: 0 });
		expect(verify.prepare("SELECT id FROM vec_embeddings").get()).toEqual({ id: "old" });
		expect(verify.prepare("SELECT COUNT(*) AS count FROM vec_embeddings_staging").get()).toEqual({ count: 0 });
		verify.close();
	});

	it("routes provider exhaustion failure persistence through the owner", async () => {
		const extension = findSqliteVecExtension();
		if (extension === null) return;
		const rawDirectory = mkdtempSync(join(tmpdir(), "signet-embedding-owner-exhaustion-"));
		directory = rawDirectory;
		const path = join(rawDirectory, "memories.db");
		const raw = new Database(path);
		raw.loadExtension(extension);
		raw.exec(`
			CREATE TABLE embeddings (
				id TEXT PRIMARY KEY, content_hash TEXT UNIQUE, vector BLOB, dimensions INTEGER,
				source_type TEXT, source_id TEXT, chunk_text TEXT, created_at TEXT, agent_id TEXT
			);
			CREATE TABLE embeddings_staging (
				id TEXT PRIMARY KEY, content_hash TEXT UNIQUE, vector BLOB, dimensions INTEGER,
				source_type TEXT, source_id TEXT, chunk_text TEXT, created_at TEXT, agent_id TEXT
			);
			CREATE TABLE embedding_index_state (
				id INTEGER PRIMARY KEY CHECK (id = 1), active_profile_json TEXT NOT NULL,
				staging_profile_json TEXT, state TEXT NOT NULL, last_error TEXT,
				created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
				migration_phase TEXT, progress_staged INTEGER NOT NULL DEFAULT 0,
				progress_total INTEGER NOT NULL DEFAULT 0, projection_cursor_last_id TEXT,
				projection_cursor_slot TEXT, no_progress_ticks INTEGER NOT NULL DEFAULT 0,
				provider_endpoint TEXT
			);
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[4] distance_metric=cosine);
			CREATE VIRTUAL TABLE vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[2] distance_metric=cosine);
		`);
		ensureEmbeddingIndexState(raw as unknown as WriteDb, activeConfig);
		raw.close();

		owner = createDbOwnerClient({ dbPath: path });
		let providerChecks = 0;
		const handle = await startEmbeddingIndexMigration({
			accessor: ownerAccessor(),
			configured: stagingConfig,
			fetchEmbedding: async () => [0.25, 0.75],
			checkProvider: async () => {
				providerChecks++;
				return { available: false };
			},
			pollMs: 1,
			batchSize: 1,
			owner,
		});
		if (handle === null) throw new Error("owner exhaustion migration did not start");

		const state = await waitForOwnerState(path, extension, (snapshot) => snapshot.state === "failed");
		expect(providerChecks).toBeGreaterThanOrEqual(1);
		expect(JSON.parse(state.last_error ?? "{}").message).toBe(
			"Embedding provider unavailable after 6 consecutive checks; aborting the build",
		);
		await handle.stop();
	});
});
