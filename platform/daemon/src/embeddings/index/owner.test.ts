import { Database } from "bun:sqlite";
import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { openConnection } from "@signet/core-binding";
import { findSqliteVecExtension } from "../../../../core/binding/test/sqlite-vec";
import type { DbAccessor, WriteDb } from "../../db/owner/accessor";
import {
	createDbOwnerClient,
	DbOwnerDeadlineError,
	DbOwnerError,
	type DbOwnerClient,
	type DbOwnerJobHandle,
	type DbOwnerSubmitOptions,
} from "../../db/owner/client";
import type { DbOwnerRequest } from "../../db/owner/protocol";
import { stageEmbeddingBatch, startEmbeddingIndexMigration } from "./migration";
import { ownerReadAll, ownerRun } from "../../db/owner/sql";
import { embeddingProfileFingerprint, recommendedEmbeddingProfileId } from "./profile";
import { ensureEmbeddingIndexState } from "./state";
import { projectEmbeddingRows, repairVectorAdmissionThroughOwner } from "../vectors/projection";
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

	async function resumedProjectionRebuild(prefix: string, lastId: string) {
		const extension = findSqliteVecExtension();
		if (extension === null) throw new Error("sqlite-vec required");
		const rawDirectory = mkdtempSync(join(tmpdir(), prefix));
		directory = rawDirectory;
		const path = join(rawDirectory, "memories.db");
		const rebuildConfig: EmbeddingConfig = { ...activeConfig, model: "rebuild-embed" };
		const raw = openConnection(path, { networkFilesystem: false, now: new Date().toISOString() });
		raw.prepare("SELECT vec_version()").get();
		raw.exec(`DROP TABLE IF EXISTS vec_embeddings;DROP TABLE IF EXISTS vec_embeddings_staging;
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[4] distance_metric=cosine);
			CREATE VIRTUAL TABLE vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[4] distance_metric=cosine);
		`);
		ensureEmbeddingIndexState(raw as unknown as WriteDb, activeConfig);
		const insertEmbedding = raw.prepare(
			"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id) VALUES (?,?,?,4,'memory',?,'chunk','now','default')",
		);
		for (let index = 0; index < 3; index++)
			insertEmbedding.run(`embedding-${index}`, `hash-${index}`, new Float32Array([1, 0, 0, 0]), `memory-${index}`);
		raw
			.prepare(
				"UPDATE embedding_index_state SET staging_profile_json = ?, state = 'building', migration_phase = 'projection', projection_cursor_last_id = ?, projection_cursor_slot = 'staging' WHERE id = 1",
			)
			.run(
				JSON.stringify({
					fingerprint: embeddingProfileFingerprint({
						...rebuildConfig,
						profile: recommendedEmbeddingProfileId(rebuildConfig),
					}),
					provider: rebuildConfig.provider,
					model: rebuildConfig.model,
					dimensions: 4,
					baseUrl: rebuildConfig.base_url,
					projectionSlot: "staging",
					projectionRebuild: true,
				}),
				lastId,
			);
		raw.close();
		const started = createDbOwnerClient({ dbPath: path });
		owner = started;
		await started.initialize(rawDirectory);
		await repairVectorAdmissionThroughOwner(started);
		const { generation } = await projectEmbeddingRows(started, {
			store: "embeddings",
			projection: "vec_embeddings_staging",
			ids: [],
		});
		const recorded = await ownerRun(
			started,
			"UPDATE embedding_index_state SET projection_cursor_generation = ? WHERE id = 1",
			[generation],
			{ operation: "test.cursor-generation", lane: "write", deadlineMs: 5000 },
		);
		expect(recorded.changes).toBe(1);
		return { extension, path, rebuildConfig, owner: started };
	}

	const extension = findSqliteVecExtension();
	let path = "";
	let stagedCommitGate = "";
	async function prepareStagingFixture(count: number, pauseStagingCommit = false): Promise<void> {
		if (extension === null) return;
		const rawDirectory = mkdtempSync(join(tmpdir(), "signet-embedding-owner-"));
		directory = rawDirectory;
		path = join(rawDirectory, "memories.db");
		const raw = openConnection(path, { networkFilesystem: false, now: new Date().toISOString() });
		raw.exec("PRAGMA journal_mode = WAL");
		raw.prepare("SELECT vec_version()").get();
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
				`import { mock } from "bun:test";
import { existsSync, rmSync } from "node:fs";
const gate = ${JSON.stringify(stagedCommitGate)};
const bindingPath = ${JSON.stringify(fileURLToPath(import.meta.resolve("@signet/core-binding")))};
const binding = await import(bindingPath);
const dispatch = binding.domainCommand;
mock.module(bindingPath, () => ({
  ...binding,
  domainCommand(...params: Parameters<typeof dispatch>) {
    const result = dispatch(...params);
    const command = params[1];
    if (command.op === "memory.stageEmbeddings" && command.payload.input.items.length > 0 && existsSync(gate)) {
      rmSync(gate);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
    return result;
  },
}));
const { runDbOwnerWorker } = await import(${JSON.stringify(fileURLToPath(new URL("../../db/owner/db-owner-worker.ts", import.meta.url)))});
runDbOwnerWorker();
`,
			);
		}
		owner = createDbOwnerClient({ dbPath: path, workerPath });
		await owner.initialize(rawDirectory);
	}

	it("preserves the active index until the operator explicitly skips ownerless vectors", async () => {
		if (extension === null) throw new Error("sqlite-vec required");
		await prepareStagingFixture(2);
		if (owner === null) throw new Error("owner required");
		const realOwner = owner;
		const options = { operation: "test.ownerless-migration", lane: "write", deadlineMs: 5_000 } as const;
		await ownerRun(
			realOwner,
			`INSERT INTO embeddings
			(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id) VALUES
			('unowned-null','null-hash',zeroblob(16),4,'source_chunk','missing:one','','old',NULL),
			('unowned-blank','blank-hash',zeroblob(16),4,'source_chunk','missing:two','','old',' '),
			('unowned-tab','tab-hash',zeroblob(16),4,'source_chunk','missing:three','','old',char(9))`,
			[],
			options,
		);
		let skipOwnerlessMigrationRows = false;
		const handle = await startEmbeddingIndexMigration({
			accessor: ownerAccessor(),
			configured: stagingConfig,
			readConfigured: () => ({ ...stagingConfig, skipOwnerlessMigrationRows }),
			owner: realOwner,
			fetchEmbedding: async () => [0.25, 0.75],
			checkProvider: async () => ({ available: true }),
			pollMs: 20,
			batchSize: 1,
		});
		if (handle === null) throw new Error("migration required");
		try {
			const blocked = await waitForOwnerState(path, extension, (state) => state.last_error !== null);
			expect(blocked.state).toBe("building");
			expect(blocked.last_error).toContain("3 ownerless");
			expect(blocked.staged_count).toBe(2);
			expect(blocked.active_profile_json).toContain(activeConfig.model);
			expect(
				await ownerReadAll(realOwner, "SELECT migration_phase FROM embedding_index_state", [], {
					...options,
					lane: "read",
				}),
			).toEqual([{ migration_phase: "blocked-ownerless" }]);
			skipOwnerlessMigrationRows = true;
			const promoted = await waitForOwnerState(path, extension, (state) => state.state === "ready");
			expect(promoted.active_profile_json).toContain(stagingConfig.model);
			expect(promoted.last_error).toBeNull();
			expect(
				await ownerReadAll(realOwner, "SELECT agent_id FROM embeddings ORDER BY agent_id", [], {
					...options,
					lane: "read",
				}),
			).toEqual([{ agent_id: "agent-a" }, { agent_id: "agent-b" }]);
			expect(promoted.staged_count).toBe(5);
		} finally {
			await handle.stop();
		}
	});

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
		const raw = openConnection(path, { networkFilesystem: false, now: new Date().toISOString() });
		raw.prepare("SELECT vec_version()").get();
		raw.exec(`DROP TABLE IF EXISTS vec_embeddings;DROP TABLE IF EXISTS vec_embeddings_staging;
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
			INSERT INTO embeddings(id,source_id,content_hash,vector,dimensions,source_type,chunk_text,created_at,agent_id) VALUES ('new','new-memory','new-hash',zeroblob(12),3,'memory','','now','default');
			INSERT INTO embeddings_staging(id,source_id,content_hash,vector,dimensions,source_type,chunk_text,created_at,agent_id) VALUES ('old','old-memory','old-hash',zeroblob(12),3,'memory','','now','default');
		`);
		raw.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)").run("old", new Float32Array([1, 0, 0]));
		raw
			.prepare("INSERT INTO vec_embeddings_staging (id, embedding) VALUES (?, ?)")
			.run("new", new Float32Array([0, 1, 0]));
		raw.close();

		owner = createDbOwnerClient({ dbPath: path });
		await owner.initialize();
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

	it("stops a projection rebuild whose projection generation moved under it", async () => {
		const extension = findSqliteVecExtension();
		if (extension === null) throw new Error("sqlite-vec required");
		const rawDirectory = mkdtempSync(join(tmpdir(), "signet-embedding-owner-stale-rebuild-"));
		directory = rawDirectory;
		const path = join(rawDirectory, "memories.db");
		const rebuildConfig: EmbeddingConfig = { ...activeConfig, model: "rebuild-embed" };
		const raw = openConnection(path, { networkFilesystem: false, now: new Date().toISOString() });
		raw.prepare("SELECT vec_version()").get();
		raw.exec(`DROP TABLE IF EXISTS vec_embeddings;DROP TABLE IF EXISTS vec_embeddings_staging;
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[4] distance_metric=cosine);
			CREATE VIRTUAL TABLE vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[4] distance_metric=cosine);
		`);
		ensureEmbeddingIndexState(raw as unknown as WriteDb, activeConfig);
		const insertEmbedding = raw.prepare(
			"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id) VALUES (?,?,?,4,'memory',?,'chunk','now','default')",
		);
		for (let index = 0; index < 3; index++)
			insertEmbedding.run(`embedding-${index}`, `hash-${index}`, new Float32Array([1, 0, 0, 0]), `memory-${index}`);
		raw.prepare("UPDATE embedding_index_state SET staging_profile_json = ?, state = 'building' WHERE id = 1").run(
			JSON.stringify({
				fingerprint: embeddingProfileFingerprint({
					...rebuildConfig,
					profile: recommendedEmbeddingProfileId(rebuildConfig),
				}),
				provider: rebuildConfig.provider,
				model: rebuildConfig.model,
				dimensions: 4,
				baseUrl: rebuildConfig.base_url,
				projectionSlot: "staging",
				projectionRebuild: true,
			}),
		);
		raw.close();

		owner = createDbOwnerClient({ dbPath: path });
		await owner.initialize(rawDirectory);
		const realOwner = owner;
		let moved = false;
		const movingOwner: DbOwnerClient = {
			...realOwner,
			submit: <Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions): DbOwnerJobHandle<Result> => {
				const handle = realOwner.submit<Result>(request, options);
				if (
					request.kind !== "embedding_projection" ||
					request.command.op !== "index.project" ||
					request.command.payload.mode.kind !== "reset"
				)
					return handle;
				return {
					...handle,
					result: handle.result.then(async (value) => {
						const bumped = await ownerRun(
							realOwner,
							"UPDATE vector_shard_repairs SET active_generation=active_generation+1 WHERE projection='vec_embeddings_staging'",
							[],
							{ operation: "test.move-generation", lane: "write", deadlineMs: 5000 },
						);
						moved = bumped.changes === 1;
						return value;
					}),
				};
			},
		};
		const handle = await startEmbeddingIndexMigration({
			accessor: ownerAccessor(),
			configured: rebuildConfig,
			fetchEmbedding: async () => [1, 0, 0, 0],
			checkProvider: async () => ({ available: true }),
			pollMs: 10,
			batchSize: 1,
			owner: movingOwner,
		});
		expect(handle).toBeNull();
		expect(moved).toBe(true);
		const verify = new Database(path);
		verify.loadExtension(extension);
		expect(verify.prepare("SELECT state FROM embedding_index_state WHERE id = 1").get()).toEqual({ state: "building" });
		expect(verify.prepare("SELECT COUNT(*) AS count FROM vec_embeddings_staging").get()).toEqual({ count: 0 });
		verify.close();
	}, 30_000);

	it("fences a resumed projection rebuild from its first page", async () => {
		const {
			extension,
			path,
			rebuildConfig,
			owner: realOwner,
		} = await resumedProjectionRebuild("signet-embedding-owner-resumed-rebuild-", "embedding-0");
		const pages: (number | null | undefined)[] = [];
		let moved = false;
		const movingOwner: DbOwnerClient = {
			...realOwner,
			submit: <Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions): DbOwnerJobHandle<Result> => {
				if (
					request.kind !== "embedding_projection" ||
					request.command.op !== "index.project" ||
					request.command.payload.mode.kind !== "sync"
				)
					return realOwner.submit<Result>(request, options);
				const { mode, expectedGeneration } = request.command.payload;
				if (mode.ids.length > 0) pages.push(expectedGeneration);
				const handle = realOwner.submit<Result>(request, options);
				if (moved || mode.ids.length > 0) return handle;
				return {
					...handle,
					result: handle.result.then(async (value) => {
						const bumped = await ownerRun(
							realOwner,
							"UPDATE vector_shard_repairs SET active_generation=active_generation+1 WHERE projection='vec_embeddings_staging'",
							[],
							{ operation: "test.move-generation", lane: "write", deadlineMs: 5000 },
						);
						moved = bumped.changes === 1;
						return value;
					}),
				};
			},
		};
		const handle = await startEmbeddingIndexMigration({
			accessor: ownerAccessor(),
			configured: rebuildConfig,
			fetchEmbedding: async () => [1, 0, 0, 0],
			checkProvider: async () => ({ available: true }),
			pollMs: 10,
			batchSize: 1,
			owner: movingOwner,
		});
		expect(handle).toBeNull();
		expect(moved).toBe(true);
		expect(pages.length).toBeGreaterThan(0);
		expect(pages.every((generation) => typeof generation === "number")).toBe(true);
		const verify = new Database(path);
		verify.loadExtension(extension);
		expect(verify.prepare("SELECT state FROM embedding_index_state WHERE id = 1").get()).toEqual({ state: "building" });
		expect(verify.prepare("SELECT COUNT(*) AS count FROM vec_embeddings_staging").get()).toEqual({ count: 0 });
		verify.close();
	}, 30_000);

	it("restarts a resumed projection rebuild whose generation moved while it was stopped", async () => {
		const {
			extension,
			path,
			rebuildConfig,
			owner: started,
		} = await resumedProjectionRebuild("signet-embedding-owner-moved-rebuild-", "embedding-1");
		const bumped = await ownerRun(
			started,
			"UPDATE vector_shard_repairs SET active_generation=active_generation+1 WHERE projection='vec_embeddings_staging'",
			[],
			{ operation: "test.move-generation", lane: "write", deadlineMs: 5000 },
		);
		expect(bumped.changes).toBe(1);
		const handle = await startEmbeddingIndexMigration({
			accessor: ownerAccessor(),
			configured: rebuildConfig,
			fetchEmbedding: async () => [1, 0, 0, 0],
			checkProvider: async () => ({ available: true }),
			pollMs: 10,
			batchSize: 1,
			owner: started,
		});
		expect(handle).toBeNull();
		const verify = new Database(path);
		verify.loadExtension(extension);
		expect(verify.prepare("SELECT COUNT(*) AS count FROM vec_embeddings_staging").get()).toEqual({ count: 3 });
		expect(
			verify
				.prepare(
					"SELECT state, projection_cursor_last_id, projection_cursor_generation FROM embedding_index_state WHERE id = 1",
				)
				.get(),
		).toEqual({ state: "ready", projection_cursor_last_id: null, projection_cursor_generation: null });
		verify.close();
	}, 30_000);

	it("restarts a resumed projection rebuild whose cursor belongs to another slot", async () => {
		const {
			extension,
			path,
			rebuildConfig,
			owner: started,
		} = await resumedProjectionRebuild("signet-embedding-owner-slot-rebuild-", "embedding-1");
		const moved = await ownerRun(
			started,
			"UPDATE embedding_index_state SET projection_cursor_slot = 'active' WHERE id = 1",
			[],
			{ operation: "test.move-slot", lane: "write", deadlineMs: 5000 },
		);
		expect(moved.changes).toBe(1);
		const handle = await startEmbeddingIndexMigration({
			accessor: ownerAccessor(),
			configured: rebuildConfig,
			fetchEmbedding: async () => [1, 0, 0, 0],
			checkProvider: async () => ({ available: true }),
			pollMs: 10,
			batchSize: 1,
			owner: started,
		});
		expect(handle).toBeNull();
		const verify = new Database(path);
		verify.loadExtension(extension);
		expect(verify.prepare("SELECT COUNT(*) AS count FROM vec_embeddings_staging").get()).toEqual({ count: 3 });
		expect(verify.prepare("SELECT state FROM embedding_index_state WHERE id = 1").get()).toEqual({ state: "ready" });
		verify.close();
	}, 30_000);

	it("routes provider exhaustion failure persistence through the owner", async () => {
		const extension = findSqliteVecExtension();
		if (extension === null) return;
		const rawDirectory = mkdtempSync(join(tmpdir(), "signet-embedding-owner-exhaustion-"));
		directory = rawDirectory;
		const path = join(rawDirectory, "memories.db");
		const raw = openConnection(path, { networkFilesystem: false, now: new Date().toISOString() });
		raw.prepare("SELECT vec_version()").get();
		raw.exec(`DROP TABLE IF EXISTS vec_embeddings;DROP TABLE IF EXISTS vec_embeddings_staging;
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[4] distance_metric=cosine);
			CREATE VIRTUAL TABLE vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[2] distance_metric=cosine);
		`);
		ensureEmbeddingIndexState(raw as unknown as WriteDb, activeConfig);
		raw.close();

		owner = createDbOwnerClient({ dbPath: path });
		await owner.initialize();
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
