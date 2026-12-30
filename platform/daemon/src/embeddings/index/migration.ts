import {
	coreCall,
	domainParentCall,
	syncEmbeddingCompartment,
	type ChangedRows,
	type DomainWriteHeader,
	type StageEmbeddings,
} from "@signet/core-binding";
import { projectEmbeddingRows, repairVectorAdmissionThroughOwner } from "../vectors/projection";
import { randomUUID } from "node:crypto";
import {
	type DbAccessor,
	DbWriteQueueFullError,
	prepareTypedStatement,
	type ReadDb,
	type WriteDb,
} from "../../db/owner/accessor";
import {
	DB_OWNER_SURVIVABLE_CODES,
	DbOwnerError,
	isDbOwnerUnavailable,
	type DbOwnerClient,
} from "../../db/owner/client";
import { ownerBatch, ownerReadAll, ownerReadOne, ownerRun } from "../../db/owner/sql";
import type { EmbeddingFetchOptions } from "../../inference/embeddings/fetch";
import { type EmbeddingIndexState, type PersistedEmbeddingProfile, readEmbeddingIndexState } from "./state";
import { settlePromotedModel } from "./model-owner";
import {
	MAX_CONSECUTIVE_PROVIDER_FAILURES,
	MAX_PROVIDER_BACKOFF_MS,
	MAX_CONSECUTIVE_NO_PROGRESS_TICKS,
	persistEmbeddingIndexFailure,
} from "./state";
import {
	embeddingProfileFingerprint,
	embeddingProfileFingerprintsEqual,
	nativeEmbeddingRuntimeId,
	recommendedEmbeddingProfileId,
	type EmbeddingRole,
} from "./profile";
import { logger } from "../../runtime/logging/logger";
import type { EmbeddingConfig } from "../../config/memory-config";
import type { PipelineCauseFamily } from "../../runtime/logging/pipeline-operation";
import { awaitEmbeddingProviderAvailable } from "../../inference/embeddings/circuit-breaker";

const STAGING_VECTOR_TABLE = "vec_embeddings_staging";
const ACTIVE_VECTOR_TABLE = "vec_embeddings";
const NOT_ERASING = "NOT EXISTS (SELECT 1 FROM agent_erasure_fence p WHERE p.agent_id=e.agent_id)";
const OWNERLESS =
	"COALESCE(trim(e.agent_id,char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)), '') = ''";
const MIGRATION_ELIGIBLE = `NOT (${OWNERLESS}) AND ${NOT_ERASING}`;
const ACTIVE_COUNTS = `SELECT COUNT(*) AS n, COUNT(*) FILTER (WHERE ${OWNERLESS}) AS ownerless FROM embeddings e WHERE ${NOT_ERASING}`;
const MISSING_COUNTS = `SELECT COUNT(*) AS n FROM embeddings e
 LEFT JOIN embeddings_staging s ON s.content_hash = e.content_hash AND s.source_type IS e.source_type AND s.source_id IS e.source_id AND s.agent_id IS e.agent_id AND s.compartment_id IS e.compartment_id
 WHERE s.id IS NULL AND ${NOT_ERASING}`;
const VECTOR_REBUILD_BATCH_SIZE = 50;
const VECTOR_REBUILD_RETRY_DELAY_MS = 100;
const MAX_VECTOR_REBUILD_RETRIES_WITHOUT_CANCELLATION = 3;
const MAX_CONSECUTIVE_OWNER_FAILURES = 6;

interface ActiveEmbeddingRow {
	readonly id: string;
	readonly compartment_id: number | null;
	readonly content_hash: string;
	readonly source_type: string;
	readonly source_id: string;
	readonly chunk_text: string;
	readonly agent_id: string | null;
}

export interface EmbeddingMigrationCoverage {
	readonly active: number;
	readonly staged: number;
	readonly missing: number;
	readonly wrongDimensions: number;
	readonly quarantined: number;
	readonly ownerless?: number;
	readonly ready: boolean;
}

function canPromoteCoverage(coverage: Omit<EmbeddingMigrationCoverage, "ready">, skipOwnerless = false): boolean {
	const ownerless = coverage.ownerless ?? 0;
	return (
		(skipOwnerless || ownerless === 0) &&
		coverage.missing === coverage.quarantined + ownerless &&
		coverage.wrongDimensions === 0 &&
		coverage.active === coverage.staged + coverage.quarantined + ownerless &&
		(coverage.active === ownerless || coverage.staged > 0)
	);
}

export interface EmbeddingIndexMigrationStats {
	readonly running: boolean;
	readonly staged: number;
	readonly failed: number;
	readonly coverage: EmbeddingMigrationCoverage | null;
}

export interface EmbeddingIndexMigrationHandle {
	stop(): Promise<void>;
	getStats(): EmbeddingIndexMigrationStats;
}

function assertDimensions(dimensions: number): number {
	if (!Number.isInteger(dimensions) || dimensions <= 0) throw new Error("Invalid staging embedding dimensions");
	return dimensions;
}

function configForProfile(profile: PersistedEmbeddingProfile, configured: EmbeddingConfig): EmbeddingConfig {
	return {
		...configured,
		provider: profile.provider,
		model: profile.model,
		dimensions: profile.dimensions,
		base_url: profile.baseUrl,
		profile: profile.profile ?? "legacy-raw",
		runtime: profile.provider === "native" && profile.runtime === "onnxruntime" ? "onnxruntime" : "wasm",
		indexGeneration: "staging",
	};
}

function tableExists(db: ReadDb, name: string): boolean {
	return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) != null;
}

async function withQueuedWrite<T>(accessor: DbAccessor, fn: (db: WriteDb) => T): Promise<T> {
	const enqueue = accessor.withWriteTxAsync;
	if (!enqueue) throw new Error("Async database writes are unavailable for embedding migration");
	return enqueue(fn);
}

function isVecVirtualTable(db: ReadDb, name: string): boolean {
	const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as
		| { sql?: string }
		| undefined;
	return typeof row?.sql === "string" && /^CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql);
}

function createVectorIndex(db: WriteDb, table: "vec_embeddings" | "vec_embeddings_staging", dimensions: number): void {
	coreCall(db, "shards.reset_vector_shards", { projection: table });
	db.exec(`
		CREATE VIRTUAL TABLE ${table} USING vec0(
			id TEXT PRIMARY KEY,
			embedding FLOAT[${assertDimensions(dimensions)}] distance_metric=cosine
		)
	`);
}

function vectorTableForSlot(slot: "active" | "staging" | undefined): "vec_embeddings" | "vec_embeddings_staging" {
	return slot === "staging" ? STAGING_VECTOR_TABLE : ACTIVE_VECTOR_TABLE;
}

function isTerminalMigrationFailure(
	cause: PipelineCauseFamily | undefined,
): cause is "context_limit" | "invalid_input" {
	return cause === "context_limit" || cause === "invalid_input";
}

function migrationFailureCount(db: ReadDb, targetFingerprint: string | undefined): number {
	if (!targetFingerprint || !tableExists(db, "embedding_index_failures")) return 0;
	return (
		(
			db
				.prepare(
					`SELECT COUNT(*) AS n FROM embedding_index_failures f INNER JOIN embeddings e ON e.content_hash = f.content_hash AND e.source_type IS f.source_type AND e.source_id IS f.source_id AND e.agent_id IS f.agent_id WHERE f.target_fingerprint = ? AND f.retry_policy = 'quarantined' AND ${MIGRATION_ELIGIBLE}`,
				)
				.get(targetFingerprint) as { n: number } | undefined
		)?.n ?? 0
	);
}
export function resetStagingVectorIndex(db: WriteDb, dimensions: number, projectionSlot?: "active" | "staging"): void {
	const projectionTable = vectorTableForSlot(projectionSlot);
	db.exec(`DROP TABLE IF EXISTS ${projectionTable}`);
	createVectorIndex(db, projectionTable, dimensions);
}

function isDuplicateVectorProjectionRow(error: unknown): boolean {
	return error instanceof Error && /vec_embeddings.*primary key/i.test(error.message);
}

function ownerMaintenanceOptions(
	operation: string,
	estimatedWorkUnits?: number,
): {
	readonly operation: string;
	readonly lane: "maintenance";
	readonly deadlineMs: number;
	readonly estimatedWorkUnits?: number;
} {
	return {
		operation,
		lane: "maintenance",
		deadlineMs: 60_000,
		...(estimatedWorkUnits === undefined ? {} : { estimatedWorkUnits }),
	};
}

async function ownerReadState(owner: DbOwnerClient): Promise<EmbeddingIndexState | null> {
	const row = await ownerReadOne<{
		readonly active_profile_json: string;
		readonly staging_profile_json: string | null;
		readonly state: "ready" | "building" | "failed";
		readonly last_error: string | null;
	}>(
		owner,
		"SELECT active_profile_json, staging_profile_json, state, last_error FROM embedding_index_state WHERE id = 1",
		[],
		ownerMaintenanceOptions("embedding-index.state.read"),
	);
	if (row === null) return null;
	return readEmbeddingIndexStateFromRow(row);
}

function readEmbeddingIndexStateFromRow(row: {
	readonly active_profile_json: string;
	readonly staging_profile_json: string | null;
	readonly state: "ready" | "building" | "failed";
	readonly last_error: string | null;
}): ReturnType<typeof readEmbeddingIndexState> {
	try {
		const active = JSON.parse(row.active_profile_json) as PersistedEmbeddingProfile;
		const staging =
			row.staging_profile_json === null ? null : (JSON.parse(row.staging_profile_json) as PersistedEmbeddingProfile);
		return {
			active,
			staging: staging && staging.projectionSlot === undefined ? { ...staging, projectionSlot: "staging" } : staging,
			state: row.state,
			lastError: row.last_error,
		};
	} catch {
		return null;
	}
}

async function ownerTableExists(owner: DbOwnerClient, name: string): Promise<boolean> {
	return (
		((await ownerReadOne<{ readonly present: number }>(
			owner,
			"SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
			[name],
			ownerMaintenanceOptions("embedding-index.table-exists"),
		)) ?? null) !== null
	);
}

async function ownerStateColumns(owner: DbOwnerClient): Promise<Set<string>> {
	const rows = await ownerReadAll<{ readonly name: string }>(
		owner,
		"PRAGMA table_info(embedding_index_state)",
		[],
		ownerMaintenanceOptions("embedding-index.state-columns"),
	);
	return new Set(rows.map((row) => row.name));
}

async function ownerUpdateProgress(owner: DbOwnerClient, values: Record<string, unknown>): Promise<void> {
	const columns = await ownerStateColumns(owner);
	const entries = Object.entries(values).filter(([column]) => columns.has(column));
	if (entries.length === 0) return;
	await ownerRun(
		owner,
		`UPDATE embedding_index_state SET ${entries.map(([column]) => `${column} = ?`).join(", ")} WHERE id = 1`,
		entries.map(([, value]) => value),
		ownerMaintenanceOptions("embedding-index.progress"),
	);
}

interface ProjectionCursor {
	readonly lastId: string | null;
	readonly generation: number | null;
}

interface PersistedProjectionCursor extends ProjectionCursor {
	readonly slot: string | null;
}

async function ownerProjectionCursor(owner: DbOwnerClient): Promise<PersistedProjectionCursor> {
	const columns = await ownerStateColumns(owner);
	if (!columns.has("projection_cursor_last_id")) return { lastId: null, generation: null, slot: null };
	const generation = columns.has("projection_cursor_generation")
		? "projection_cursor_generation"
		: "NULL AS projection_cursor_generation";
	const row = await ownerReadOne<{
		readonly projection_cursor_last_id: string | null;
		readonly projection_cursor_slot: string | null;
		readonly projection_cursor_generation: number | null;
	}>(
		owner,
		`SELECT projection_cursor_last_id, projection_cursor_slot, ${generation} FROM embedding_index_state WHERE id = 1`,
		[],
		ownerMaintenanceOptions("embedding-index.cursor-read"),
	);
	return {
		lastId: row?.projection_cursor_last_id ?? null,
		generation: row?.projection_cursor_generation ?? null,
		slot: row?.projection_cursor_slot ?? null,
	};
}

async function updateProgressThroughAccessor(accessor: DbAccessor, values: Record<string, unknown>): Promise<void> {
	await withQueuedWrite(accessor, (db) => {
		const columns = new Set(
			(db.prepare("PRAGMA table_info(embedding_index_state)").all() as Array<{ name?: string }>)
				.map((row) => row.name)
				.filter((name): name is string => typeof name === "string"),
		);
		const entries = Object.entries(values).filter(([column]) => columns.has(column));
		if (entries.length === 0) return;
		db.prepare(
			`UPDATE embedding_index_state SET ${entries.map(([column]) => `${column} = ?`).join(", ")} WHERE id = 1`,
		).run(...entries.map(([, value]) => value));
	});
}

async function projectionCursorThroughAccessor(accessor: DbAccessor): Promise<PersistedProjectionCursor> {
	return accessor.withReadDbAsync(
		async (db) => {
			const columns = (db.prepare("PRAGMA table_info(embedding_index_state)").all() as Array<{ name?: string }>).map(
				(row) => row.name,
			);
			if (!columns.includes("projection_cursor_last_id")) return { lastId: null, generation: null, slot: null };
			const row = db
				.prepare("SELECT projection_cursor_last_id, projection_cursor_slot FROM embedding_index_state WHERE id = 1")
				.get() as { projection_cursor_last_id?: string | null; projection_cursor_slot?: string | null } | undefined;
			return {
				lastId: row?.projection_cursor_last_id ?? null,
				generation: null,
				slot: row?.projection_cursor_slot ?? null,
			};
		},
		{ siteToken: "db:embedding.index.projection-cursor" },
	);
}

async function ownerIsVecVirtualTable(owner: DbOwnerClient, name: string): Promise<boolean> {
	const row = await ownerReadOne<{ readonly sql: string | null }>(
		owner,
		"SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
		[name],
		ownerMaintenanceOptions("embedding-index.table-kind"),
	);
	return typeof row?.sql === "string" && /^CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql);
}

async function resetStagingVectorIndexThroughOwner(
	owner: DbOwnerClient,
	store: "embeddings" | "embeddings_staging",
	dimensions: number,
	projectionSlot?: "active" | "staging",
): Promise<number> {
	const reset = await projectEmbeddingRows(owner, {
		store,
		projection: vectorTableForSlot(projectionSlot),
		ids: [],
		resetDimensions: assertDimensions(dimensions),
	});
	return reset.generation;
}

async function rebuildVectorIndexThroughOwner(
	owner: DbOwnerClient,
	projectionSlot: "active" | "staging" | undefined,
	dimensions: number,
	batchSize = VECTOR_REBUILD_BATCH_SIZE,
	shouldContinue?: () => boolean,
	resume: ProjectionCursor = { lastId: null, generation: null },
	persistCursor?: (lastId: string, generation: number) => Promise<void>,
): Promise<void> {
	const canCancel = shouldContinue !== undefined;
	const isRunning = shouldContinue ?? (() => true);
	const limit = Math.max(1, Math.min(50, Math.floor(batchSize)));
	const table = vectorTableForSlot(projectionSlot);
	let lastId: string | null = resume.lastId;
	let initialized = resume.lastId !== null;
	let generation: number | undefined;
	let retries = 0;

	while (true) {
		if (!isRunning()) throw new Error("Embedding vector rebuild stopped");
		try {
			if (!initialized) {
				generation = await resetStagingVectorIndexThroughOwner(owner, "embeddings", dimensions, projectionSlot);
				initialized = true;
			}
			if (generation === undefined) {
				const current = (await projectEmbeddingRows(owner, { store: "embeddings", projection: table, ids: [] }))
					.generation;
				if (current !== resume.generation) {
					logger.warn("embedding", "Projection generation moved while the rebuild was stopped; restarting it", {
						resumedFrom: resume.generation,
						current,
					});
					lastId = null;
					initialized = false;
					continue;
				}
				generation = current;
			}
			const rows: readonly { readonly id: string; readonly vector_hex: string }[] = await ownerReadAll<{
				readonly id: string;
				readonly vector_hex: string;
			}>(
				owner,
				lastId === null
					? "SELECT id, hex(vector) AS vector_hex FROM embeddings ORDER BY id LIMIT ?"
					: "SELECT id, hex(vector) AS vector_hex FROM embeddings WHERE id > ? ORDER BY id LIMIT ?",
				lastId === null ? [limit] : [lastId, limit],
				ownerMaintenanceOptions("embedding-index.rebuild.read", limit),
			);
			if (rows.length === 0) return;
			generation = (
				await projectEmbeddingRows(owner, {
					store: "embeddings",
					projection: table,
					ids: rows.map((r) => r.id),
					expectedGeneration: generation,
				})
			).generation;
			lastId = rows[rows.length - 1]?.id ?? null;
			if (lastId !== null) await persistCursor?.(lastId, generation);
			retries = 0;
		} catch (error) {
			if (!isRunning()) throw error;
			if (!canCancel && retries >= MAX_VECTOR_REBUILD_RETRIES_WITHOUT_CANCELLATION) throw error;
			retries++;
			logger.warn("embedding", "Owner vector projection rebuild failed; retrying the current chunk", {
				error: error instanceof Error ? error.message : String(error),
				retry: retries,
			});
			await new Promise<void>((resolve) => setTimeout(resolve, VECTOR_REBUILD_RETRY_DELAY_MS));
		}
	}
}
async function rebuildVectorIndex(
	accessor: DbAccessor,
	projectionSlot: "active" | "staging" | undefined,
	dimensions: number,
	batchSize = VECTOR_REBUILD_BATCH_SIZE,
	shouldContinue?: () => boolean,
	owner?: DbOwnerClient,
	resume: ProjectionCursor = { lastId: null, generation: null },
	persistCursor?: (lastId: string, generation: number | null) => Promise<void>,
): Promise<void> {
	if (owner)
		return rebuildVectorIndexThroughOwner(
			owner,
			projectionSlot,
			dimensions,
			batchSize,
			shouldContinue,
			resume,
			persistCursor,
		);
	const canCancel = shouldContinue !== undefined;
	const isRunning = shouldContinue ?? (() => true);
	const limit = Math.max(1, Math.floor(batchSize));
	let lastId: string | null = resume.lastId;
	let initialized = resume.lastId !== null;
	let retries = 0;

	while (true) {
		if (!isRunning()) throw new Error("Embedding vector rebuild stopped");
		try {
			if (!initialized) {
				await withQueuedWrite(accessor, (db) => {
					const projectionTable = vectorTableForSlot(projectionSlot);
					db.exec(`DROP TABLE IF EXISTS ${projectionTable}`);
					createVectorIndex(db, projectionTable, dimensions);
				});
				initialized = true;
			}

			const rows = await accessor.withReadDbAsync(
				async (db) => {
					const query =
						lastId === null
							? "SELECT id, vector FROM embeddings ORDER BY id LIMIT ?"
							: "SELECT id, vector FROM embeddings WHERE id > ? ORDER BY id LIMIT ?";
					return (lastId === null ? db.prepare(query).all(limit) : db.prepare(query).all(lastId, limit)) as Array<{
						readonly id: string;
						readonly vector: Uint8Array;
					}>;
				},
				{ siteToken: "db:embedding.index.rebuild-vector-batch" },
			);
			if (rows.length === 0) return;

			await withQueuedWrite(accessor, (db) => {
				const projectionTable = vectorTableForSlot(projectionSlot);
				const existing = db.prepare(`SELECT 1 FROM ${projectionTable} WHERE id = ?`);
				const canonical = db.prepare("SELECT 1 FROM embeddings WHERE id = ?");
				for (const row of rows) {
					const vector = new Float32Array(
						row.vector.buffer,
						row.vector.byteOffset,
						row.vector.byteLength / Float32Array.BYTES_PER_ELEMENT,
					);
					if (vector.length !== dimensions)
						throw new Error(`Embedding ${row.id} has ${vector.length} dimensions, expected ${dimensions}`);
					if (canonical.get(row.id) == null || existing.get(row.id) != null) continue;
					try {
						syncEmbeddingCompartment(db, "embeddings", row.id, projectionTable);
					} catch (error) {
						if (!isDuplicateVectorProjectionRow(error)) throw error;
					}
				}
			});
			lastId = rows[rows.length - 1]?.id ?? null;
			if (lastId !== null) await persistCursor?.(lastId, null);
			retries = 0;
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("Embedding ")) throw error;
			if (!isRunning()) throw error;
			if (!canCancel && retries >= MAX_VECTOR_REBUILD_RETRIES_WITHOUT_CANCELLATION) throw error;
			retries++;
			logger.warn("embedding", "Vector projection rebuild failed; retrying the current chunk", {
				error: error instanceof Error ? error.message : String(error),
				retry: retries,
			});
			await new Promise<void>((resolve) => setTimeout(resolve, VECTOR_REBUILD_RETRY_DELAY_MS));
		}
	}
}

async function completeProjectionRebuild(
	accessor: DbAccessor,
	profile: PersistedEmbeddingProfile,
	batchSize?: number,
	shouldContinue?: () => boolean,
	owner?: DbOwnerClient,
): Promise<void> {
	const slot = profile.projectionSlot ?? "active";
	const persisted = owner ? await ownerProjectionCursor(owner) : await projectionCursorThroughAccessor(accessor);
	const cursor: ProjectionCursor = persisted.slot === slot ? persisted : { lastId: null, generation: null };
	const persistCursor = owner
		? async (lastId: string, generation: number | null) =>
				await ownerUpdateProgress(owner, {
					migration_phase: "projection",
					projection_cursor_last_id: lastId,
					projection_cursor_slot: slot,
					projection_cursor_generation: generation,
				})
		: async (lastId: string) =>
				await updateProgressThroughAccessor(accessor, {
					migration_phase: "projection",
					projection_cursor_last_id: lastId,
					projection_cursor_slot: slot,
				});
	if (owner)
		await ownerUpdateProgress(owner, {
			migration_phase: "projection",
			projection_cursor_slot: slot,
			provider_endpoint: profile.baseUrl,
		});
	else
		await updateProgressThroughAccessor(accessor, {
			migration_phase: "projection",
			projection_cursor_slot: slot,
			provider_endpoint: profile.baseUrl,
		});
	await rebuildVectorIndex(
		accessor,
		profile.projectionSlot,
		profile.dimensions,
		batchSize,
		shouldContinue,
		owner,
		cursor,
		persistCursor,
	);
	if (owner) {
		await ownerBatch(
			owner,
			[
				{
					sql: `UPDATE embedding_index_state
						SET active_profile_json = ?, staging_profile_json = NULL,
						    state = 'ready', last_error = NULL, updated_at = ?
						WHERE id = 1 AND state = 'building'`,
					params: [JSON.stringify({ ...profile, projectionRebuild: undefined }), new Date().toISOString()],
					requireChanges: true,
				},
			],
			{
				...ownerMaintenanceOptions("embedding-index.promote-complete"),
				embeddingModelPromotion: { model: profile.model, fingerprint: profile.fingerprint },
			},
		);
		await ownerUpdateProgress(owner, {
			migration_phase: null,
			projection_cursor_last_id: null,
			projection_cursor_slot: null,
			projection_cursor_generation: null,
			no_progress_ticks: 0,
		});
		return;
	}
	const completed = await withQueuedWrite(accessor, (db) => {
		const state = readEmbeddingIndexState(db);
		if (
			state?.state !== "building" ||
			!state.staging?.projectionRebuild ||
			state.staging.fingerprint !== profile.fingerprint
		)
			return false;
		db.prepare(
			`UPDATE embedding_index_state
			 SET active_profile_json = ?, staging_profile_json = NULL,
			     state = 'ready', last_error = NULL, updated_at = ?
			 WHERE id = 1`,
		).run(JSON.stringify({ ...profile, projectionRebuild: undefined }), new Date().toISOString());
		settlePromotedModel(db, profile, 5_000);
		return true;
	});
	if (!completed) throw new Error("Embedding vector rebuild state changed before completion");
	await updateProgressThroughAccessor(accessor, {
		migration_phase: null,
		projection_cursor_last_id: null,
		projection_cursor_slot: null,
		projection_cursor_generation: null,
		no_progress_ticks: 0,
	});
}

export function stagingCoverage(
	db: ReadDb,
	dimensions: number,
	targetFingerprint?: string,
): EmbeddingMigrationCoverage {
	const totals = prepareTypedStatement<{ readonly n: number; readonly ownerless: number }>(db, ACTIVE_COUNTS).get();
	const active = totals?.n ?? 0;
	const ownerless = totals?.ownerless ?? 0;
	const staged =
		(db.prepare("SELECT COUNT(*) AS n FROM embeddings_staging").get() as { n: number } | undefined)?.n ?? 0;
	const missing = (db.prepare(MISSING_COUNTS).get() as { n: number } | undefined)?.n ?? 0;
	const wrongDimensions =
		(
			db.prepare("SELECT COUNT(*) AS n FROM embeddings_staging WHERE dimensions != ?").get(dimensions) as
				| { n: number }
				| undefined
		)?.n ?? 0;
	const quarantined = migrationFailureCount(db, targetFingerprint);
	const coverage = { active, staged, missing, wrongDimensions, quarantined, ...(ownerless > 0 ? { ownerless } : {}) };
	return { ...coverage, ready: canPromoteCoverage(coverage) };
}

async function ownerStagingCoverage(
	owner: DbOwnerClient,
	dimensions: number,
	targetFingerprint?: string,
): Promise<EmbeddingMigrationCoverage> {
	const totals = await ownerReadOne<{ readonly n: number; readonly ownerless: number }>(
		owner,
		ACTIVE_COUNTS,
		[],
		ownerMaintenanceOptions("embedding-index.coverage"),
	);
	const active = totals?.n ?? 0;
	const ownerless = totals?.ownerless ?? 0;
	const staged =
		(
			await ownerReadOne<{ readonly n: number }>(
				owner,
				"SELECT COUNT(*) AS n FROM embeddings_staging",
				[],
				ownerMaintenanceOptions("embedding-index.coverage"),
			)
		)?.n ?? 0;
	const missing =
		(
			await ownerReadOne<{ readonly n: number }>(
				owner,
				MISSING_COUNTS,
				[],
				ownerMaintenanceOptions("embedding-index.coverage"),
			)
		)?.n ?? 0;
	const wrongDimensions =
		(
			await ownerReadOne<{ readonly n: number }>(
				owner,
				"SELECT COUNT(*) AS n FROM embeddings_staging WHERE dimensions != ?",
				[dimensions],
				ownerMaintenanceOptions("embedding-index.coverage"),
			)
		)?.n ?? 0;
	let quarantined = 0;
	if (targetFingerprint !== undefined && (await ownerTableExists(owner, "embedding_index_failures"))) {
		quarantined =
			(
				await ownerReadOne<{ readonly n: number }>(
					owner,
					`SELECT COUNT(*) AS n FROM embedding_index_failures f
					 INNER JOIN embeddings e ON e.content_hash = f.content_hash AND e.source_type IS f.source_type AND e.source_id IS f.source_id AND e.agent_id IS f.agent_id
					 WHERE f.target_fingerprint = ? AND f.retry_policy = 'quarantined' AND ${MIGRATION_ELIGIBLE}`,
					[targetFingerprint],
					ownerMaintenanceOptions("embedding-index.coverage"),
				)
			)?.n ?? 0;
	}
	const coverage = { active, staged, missing, wrongDimensions, quarantined, ...(ownerless > 0 ? { ownerless } : {}) };
	return { ...coverage, ready: canPromoteCoverage(coverage) };
}

function stagingPayload(
	profile: PersistedEmbeddingProfile,
	batch: readonly { row: ActiveEmbeddingRow; vector: number[] }[],
) {
	const header: DomainWriteHeader = {
		requestId: randomUUID(),
		now: new Date().toISOString(),
		deadlineMs: 5_000,
		actor: { kind: "principal", principal: { kind: "local" } },
		target: { kind: "workspace" },
	};
	const input: StageEmbeddings = {
		profileId: profile.fingerprint,
		slot: profile.projectionSlot ?? "staging",
		model: profile.model,
		dimensions: profile.dimensions,
		items: batch.map(({ row, vector }) => {
			if (!row.agent_id?.trim()) throw new Error("agent_required");
			return {
				activeId: row.id,
				agentId: row.agent_id,
				compartmentId: row.compartment_id,
				sourceType: row.source_type,
				sourceId: row.source_id,
				contentHash: row.content_hash,
				chunkText: row.chunk_text,
				vector,
			};
		}),
	};
	return { header, input };
}

async function stageThroughOwner(
	owner: DbOwnerClient,
	profile: PersistedEmbeddingProfile,
	batch: readonly { row: ActiveEmbeddingRow; vector: number[] }[],
): Promise<number> {
	const { header, input } = stagingPayload(profile, batch);
	const job = owner.submit<ChangedRows>(
		{
			kind: "domain",
			ownerKind: "memory_write",
			command: { op: "memory.stageEmbeddings", payload: { ...header, input } },
		},
		{
			...ownerMaintenanceOptions("embedding-index.stage.write", Math.max(1, batch.length)),
			deadlineMs: header.deadlineMs,
			lane: "write",
		},
	);
	return (await job.result).changed;
}

async function pruneStagingRowsThroughOwner(owner: DbOwnerClient): Promise<void> {
	const state = await ownerReadState(owner);
	if (state?.state === "building" && state.staging) await stageThroughOwner(owner, state.staging, []);
}

async function recordMigrationFailureThroughOwner(
	owner: DbOwnerClient,
	row: ActiveEmbeddingRow,
	profile: PersistedEmbeddingProfile,
	failureClass: "context_limit" | "invalid_input",
): Promise<void> {
	if (!(await ownerTableExists(owner, "embedding_index_failures"))) return;
	const now = new Date().toISOString();
	await ownerRun(
		owner,
		`INSERT INTO embedding_index_failures
			(content_hash, source_type, source_id, agent_id, target_fingerprint, provider, model,
			 failure_class, attempts, retry_policy, first_failed_at, last_failed_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'quarantined', ?, ?)
			ON CONFLICT(agent_id,source_type,source_id,content_hash,target_fingerprint) DO UPDATE SET
			 source_type = excluded.source_type, source_id = excluded.source_id, agent_id = excluded.agent_id,
			 provider = excluded.provider, model = excluded.model, failure_class = excluded.failure_class,
			 attempts = embedding_index_failures.attempts + 1, retry_policy = 'quarantined', last_failed_at = excluded.last_failed_at`,
		[
			row.content_hash,
			row.source_type,
			row.source_id,
			row.agent_id,
			profile.fingerprint,
			profile.provider,
			profile.model,
			failureClass,
			now,
			now,
		],
		ownerMaintenanceOptions("embedding-index.record-failure"),
	);
}

async function stageEmbeddingBatchThroughOwner(input: {
	readonly owner: DbOwnerClient;
	readonly configured: EmbeddingConfig;
	readonly readConfigured?: () => EmbeddingConfig;
	readonly fetchEmbedding: (
		text: string,
		cfg: EmbeddingConfig,
		role?: EmbeddingRole,
		opts?: EmbeddingFetchOptions,
	) => Promise<number[] | null>;
	readonly batchSize: number;
}): Promise<{ staged: number; coverage: EmbeddingMigrationCoverage | null }> {
	const state = await ownerReadState(input.owner);
	if (state?.state !== "building" || !state.staging) return { staged: 0, coverage: null };
	const profile = state.staging;
	const configured = input.readConfigured ? input.readConfigured() : input.configured;
	const provider = configForProfile(profile, configured);
	await pruneStagingRowsThroughOwner(input.owner);
	const hasFailures = await ownerTableExists(input.owner, "embedding_index_failures");
	const failureFilter = hasFailures
		? ` AND NOT EXISTS (SELECT 1 FROM embedding_index_failures f WHERE f.content_hash = e.content_hash AND f.source_type IS e.source_type AND f.source_id IS e.source_id AND f.agent_id IS e.agent_id AND f.target_fingerprint = ? AND f.retry_policy = 'quarantined')`
		: "";
	const rows = await ownerReadAll<ActiveEmbeddingRow>(
		input.owner,
		`SELECT e.id, e.compartment_id, e.content_hash, e.source_type, e.source_id, e.chunk_text, e.agent_id
		 FROM embeddings e LEFT JOIN embeddings_staging s ON s.content_hash = e.content_hash AND s.source_type IS e.source_type AND s.source_id IS e.source_id AND s.agent_id IS e.agent_id AND s.compartment_id IS e.compartment_id
		 WHERE (s.id IS NULL OR s.dimensions != ?) AND ${MIGRATION_ELIGIBLE}${failureFilter}
		 ORDER BY e.created_at ASC LIMIT ?`,
		hasFailures ? [profile.dimensions, profile.fingerprint, input.batchSize] : [profile.dimensions, input.batchSize],
		ownerMaintenanceOptions("embedding-index.stage.read", input.batchSize),
	);
	let staged = 0;
	const pending: Array<{ readonly row: ActiveEmbeddingRow; readonly vector: number[] }> = [];
	let pendingSince = 0;
	const flush = async (): Promise<void> => {
		if (pending.length === 0) return;
		const batch = pending.splice(0);
		staged += await stageThroughOwner(input.owner, profile, batch);
	};
	for (const row of rows) {
		if (pending.length >= 8 || (pending.length > 0 && Date.now() - pendingSince >= 50)) await flush();
		try {
			let failureCause: PipelineCauseFamily | undefined;
			const vector = await input.fetchEmbedding(row.chunk_text, provider, "document", {
				usage: { source: "artifact-index", agentId: row.agent_id ?? undefined },
				onFailure: (cause) => {
					failureCause = cause;
				},
			});
			if (!vector) {
				if (isTerminalMigrationFailure(failureCause))
					await recordMigrationFailureThroughOwner(input.owner, row, profile, failureCause);
				continue;
			}
			if (vector.length !== profile.dimensions)
				throw new Error(
					`Staging provider returned ${vector.length} dimensions for ${profile.model}; expected ${profile.dimensions}`,
				);
			if (pending.length === 0) pendingSince = Date.now();
			pending.push({ row, vector });
		} catch (error) {
			await flush();
			throw error;
		}
	}
	await flush();
	return { staged, coverage: await ownerStagingCoverage(input.owner, profile.dimensions, profile.fingerprint) };
}
async function pruneStagingRows(accessor: DbAccessor): Promise<void> {
	await withQueuedWrite(accessor, (db) => {
		const state = readEmbeddingIndexState(db);
		if (state?.state !== "building" || !state.staging) return;
		const { header, input } = stagingPayload(state.staging, []);
		domainParentCall(db, "memory.stageEmbeddings", header, input);
	});
}

async function recordMigrationFailure(
	accessor: DbAccessor,
	row: ActiveEmbeddingRow,
	profile: PersistedEmbeddingProfile,
	failureClass: "context_limit" | "invalid_input",
): Promise<void> {
	await withQueuedWrite(accessor, (db) => {
		if (!tableExists(db, "embedding_index_failures")) return;
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO embedding_index_failures
			 (content_hash, source_type, source_id, agent_id, target_fingerprint, provider, model,
			  failure_class, attempts, retry_policy, first_failed_at, last_failed_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'quarantined', ?, ?)
			 ON CONFLICT(agent_id,source_type,source_id,content_hash,target_fingerprint) DO UPDATE SET
			   source_type = excluded.source_type, source_id = excluded.source_id, agent_id = excluded.agent_id,
			   provider = excluded.provider, model = excluded.model, failure_class = excluded.failure_class,
			   attempts = embedding_index_failures.attempts + 1, retry_policy = 'quarantined',
			   last_failed_at = excluded.last_failed_at`,
		).run(
			row.content_hash,
			row.source_type,
			row.source_id,
			row.agent_id,
			profile.fingerprint,
			profile.provider,
			profile.model,
			failureClass,
			now,
			now,
		);
	});
}

export async function stageEmbeddingBatch(input: {
	readonly accessor: DbAccessor;
	readonly configured: EmbeddingConfig;
	readonly readConfigured?: () => EmbeddingConfig;
	readonly fetchEmbedding: (
		text: string,
		cfg: EmbeddingConfig,
		role?: EmbeddingRole,
		opts?: EmbeddingFetchOptions,
	) => Promise<number[] | null>;
	readonly batchSize: number;
	readonly owner?: DbOwnerClient;
}): Promise<{ staged: number; coverage: EmbeddingMigrationCoverage | null }> {
	if (input.owner) return stageEmbeddingBatchThroughOwner({ ...input, owner: input.owner });
	const state = await input.accessor.withReadDbAsync(async (db) => readEmbeddingIndexState(db), {
		siteToken: "db:embedding.index.stage-read-state",
	});
	if (state?.state !== "building" || !state.staging) return { staged: 0, coverage: null };
	const profile = state.staging;
	const vectorTable = vectorTableForSlot(profile.projectionSlot);
	const configured = input.readConfigured ? input.readConfigured() : input.configured;
	const provider = configForProfile(profile, configured);
	await pruneStagingRows(input.accessor);
	const rows = await input.accessor.withReadDbAsync(
		async (db) => {
			if (!tableExists(db, vectorTable)) throw new Error("Staging vector index is unavailable");
			const hasFailures = tableExists(db, "embedding_index_failures");
			const failureFilter = hasFailures
				? ` AND NOT EXISTS (
					SELECT 1 FROM embedding_index_failures f
					WHERE f.content_hash = e.content_hash AND f.source_type IS e.source_type AND f.source_id IS e.source_id AND f.agent_id IS e.agent_id
					  AND f.target_fingerprint = ?
					  AND f.retry_policy = 'quarantined'
				)`
				: "";
			return db
				.prepare(
					`SELECT e.id, e.compartment_id, e.content_hash, e.source_type, e.source_id, e.chunk_text, e.agent_id
				 FROM embeddings e
				 LEFT JOIN embeddings_staging s ON s.content_hash = e.content_hash AND s.source_type IS e.source_type AND s.source_id IS e.source_id AND s.agent_id IS e.agent_id AND s.compartment_id IS e.compartment_id
				 WHERE (s.id IS NULL OR s.dimensions != ?) AND ${MIGRATION_ELIGIBLE}
				 ${failureFilter}
				 ORDER BY e.created_at ASC
				 LIMIT ?`,
				)
				.all(
					...(hasFailures
						? [profile.dimensions, profile.fingerprint, input.batchSize]
						: [profile.dimensions, input.batchSize]),
				) as ActiveEmbeddingRow[];
		},
		{ siteToken: "db:embedding.index.stage-read-batch" },
	);

	let staged = 0;
	for (const row of rows) {
		let failureCause: PipelineCauseFamily | undefined;
		const vector = await input.fetchEmbedding(row.chunk_text, provider, "document", {
			usage: { source: "artifact-index", agentId: row.agent_id ?? undefined },
			onFailure: (cause) => {
				failureCause = cause;
			},
		});
		if (!vector) {
			if (isTerminalMigrationFailure(failureCause)) {
				await recordMigrationFailure(input.accessor, row, profile, failureCause);
			}
			continue;
		}
		if (vector.length !== profile.dimensions) {
			throw new Error(
				`Staging provider returned ${vector.length} dimensions for ${profile.model}; expected ${profile.dimensions}`,
			);
		}
		const applied = await withQueuedWrite(input.accessor, (db) => {
			const { header, input } = stagingPayload(profile, [{ row, vector }]);
			return domainParentCall(db, "memory.stageEmbeddings", header, input).changed === 1;
		});
		if (applied) staged++;
	}

	const coverage = await input.accessor.withReadDbAsync(
		async (db) => stagingCoverage(db, profile.dimensions, profile.fingerprint),
		{ siteToken: "db:embedding.index.stage-coverage" },
	);
	return { staged, coverage };
}

async function promoteStagingIndexThroughOwner(owner: DbOwnerClient, skipOwnerless = false): Promise<boolean> {
	const state = await ownerReadState(owner);
	if (state?.state !== "building" || !state.staging || state.staging.projectionRebuild) return false;
	const coverage = await ownerStagingCoverage(owner, state.staging.dimensions, state.staging.fingerprint);
	if (!canPromoteCoverage(coverage, skipOwnerless)) return false;
	const ownerless = coverage.ownerless ?? 0;
	const stagingVectorTable = vectorTableForSlot(state.staging.projectionSlot);
	const activeVectorTable = vectorTableForSlot(state.active.projectionSlot);
	if (!(await ownerTableExists(owner, stagingVectorTable))) return false;
	await ownerUpdateProgress(owner, {
		migration_phase: "promoting",
		progress_staged: coverage.staged,
		progress_total: coverage.active - ownerless,
		provider_endpoint: state.staging.baseUrl,
	});
	const rebuildVectorIndex =
		(await ownerIsVecVirtualTable(owner, activeVectorTable)) &&
		(await ownerIsVecVirtualTable(owner, stagingVectorTable));
	const statements: Array<{
		readonly sql: string;
		readonly params?: readonly unknown[];
		readonly requireChanges?: boolean;
	}> = [
		{
			sql: `UPDATE embedding_index_state SET staging_profile_json = ?, state = 'building', last_error = NULL, updated_at = ? WHERE id = 1 AND state = 'building' AND staging_profile_json = ?`,
			params: [JSON.stringify(state.staging), new Date().toISOString(), JSON.stringify(state.staging)],
			requireChanges: true,
		},
		{ sql: "ALTER TABLE embeddings_staging RENAME TO embeddings_next" },
		{ sql: "ALTER TABLE embeddings RENAME TO embeddings_staging" },
		{ sql: "ALTER TABLE embeddings_next RENAME TO embeddings" },
	];
	if (rebuildVectorIndex) {
		statements.push({
			sql: "UPDATE embedding_index_state SET active_profile_json=?,staging_profile_json=NULL,state='ready',last_error=NULL,updated_at=? WHERE id=1",
			params: [JSON.stringify({ ...state.staging, projectionRebuild: undefined }), new Date().toISOString()],
		});
	} else {
		statements.push(
			{ sql: `ALTER TABLE ${stagingVectorTable} RENAME TO vec_embeddings_next` },
			{ sql: `ALTER TABLE ${activeVectorTable} RENAME TO vec_embeddings_old` },
			{ sql: "ALTER TABLE vec_embeddings_next RENAME TO vec_embeddings" },
			{ sql: "ALTER TABLE vec_embeddings_old RENAME TO vec_embeddings_staging" },
			{
				sql: `UPDATE embedding_index_state SET active_profile_json = ?, staging_profile_json = NULL, state = 'ready', last_error = NULL, updated_at = ? WHERE id = 1 AND state = 'building'`,
				params: [JSON.stringify({ ...state.staging, projectionSlot: "active" }), new Date().toISOString()],
			},
		);
	}
	await ownerBatch(owner, statements, {
		...ownerMaintenanceOptions("embedding-index.promote", statements.length),
		embeddingModelPromotion: { model: state.staging.model, fingerprint: state.staging.fingerprint },
		...(rebuildVectorIndex ? {} : { vectorShardSwap: { active: activeVectorTable, staging: stagingVectorTable } }),
	});

	if (ownerless > 0) logger.warn("embedding", "Skipped ownerless vectors during model migration", { ownerless });
	await ownerRun(owner, "PRAGMA incremental_vacuum", [], ownerMaintenanceOptions("embedding-index.incremental-vacuum"));
	return true;
}

async function beginEmbeddingIndexBuildThroughOwner(
	owner: DbOwnerClient,
	cfg: EmbeddingConfig,
): Promise<EmbeddingIndexState> {
	const current = await ownerReadState(owner);
	if (current === null) throw new Error("Embedding index state is unavailable in DB owner");
	const stagingConfig: EmbeddingConfig = { ...cfg, profile: recommendedEmbeddingProfileId(cfg) };
	const staging = {
		...profileForStorageForOwner(stagingConfig),
		projectionSlot: current.active.projectionSlot === "staging" ? ("active" as const) : ("staging" as const),
	};
	const activeMatchesTarget = embeddingProfileFingerprintsEqual(current.active.fingerprint, staging.fingerprint);
	if (activeMatchesTarget) {
		const normalizedActive = { ...current.active, fingerprint: staging.fingerprint, baseUrl: cfg.base_url };
		if (current.state !== "building") {
			await ownerUpdateProgress(owner, { provider_endpoint: cfg.base_url });
			await ownerRun(
				owner,
				"UPDATE embedding_index_state SET active_profile_json = ? WHERE id = 1",
				[JSON.stringify(normalizedActive)],
				ownerMaintenanceOptions("embedding-index.normalize-profile"),
			);
			return { active: normalizedActive, staging: null, state: "ready", lastError: null };
		}
		const projectionRebuild = current.staging?.projectionRebuild === true;
		const statements: Array<{
			readonly sql: string;
			readonly params?: readonly unknown[];
			readonly requireChanges?: boolean;
		}> = projectionRebuild
			? [
					{ sql: "ALTER TABLE embeddings RENAME TO embeddings_next" },
					{ sql: "ALTER TABLE embeddings_staging RENAME TO embeddings" },
					{ sql: "ALTER TABLE embeddings_next RENAME TO embeddings_staging" },
					{ sql: "DELETE FROM embeddings_staging" },
				]
			: [{ sql: "DELETE FROM embeddings_staging" }];
		statements.push({
			sql: "UPDATE embedding_index_state SET active_profile_json = ?, staging_profile_json = NULL, state = 'ready', last_error = NULL, updated_at = ? WHERE id = 1 AND state = 'building'",
			params: [JSON.stringify(normalizedActive), new Date().toISOString()],
			requireChanges: true,
		});
		const stagingVectorTable = vectorTableForSlot(current.staging?.projectionSlot);
		await ownerBatch(owner, statements, {
			...ownerMaintenanceOptions("embedding-index.abandon"),
			...((await ownerIsVecVirtualTable(owner, stagingVectorTable))
				? {
						embeddingProjection: {
							store: "embeddings_staging",
							projection: stagingVectorTable,
							ids: [],
							resetDimensions: staging.dimensions,
						},
					}
				: {}),
		});
		await ownerUpdateProgress(owner, {
			migration_phase: null,
			progress_staged: 0,
			progress_total: 0,
			projection_cursor_last_id: null,
			projection_cursor_slot: null,
			projection_cursor_generation: null,
			no_progress_ticks: 0,
			provider_endpoint: cfg.base_url,
		});
		return { active: normalizedActive, staging: null, state: "ready", lastError: null };
	}
	if (
		current.state === "building" &&
		current.staging !== null &&
		embeddingProfileFingerprintsEqual(current.staging.fingerprint, staging.fingerprint)
	)
		return current;
	await ownerBatch(
		owner,
		[
			{ sql: "DELETE FROM embeddings_staging" },
			{
				sql: "UPDATE embedding_index_state SET staging_profile_json = ?, state = 'building', last_error = NULL, updated_at = ? WHERE id = 1",
				params: [JSON.stringify(staging), new Date().toISOString()],
				requireChanges: true,
			},
		],
		ownerMaintenanceOptions("embedding-index.begin"),
	);
	await ownerUpdateProgress(owner, {
		migration_phase: "staging",
		progress_staged: 0,
		progress_total: await ownerReadAll<{ readonly n: number }>(
			owner,
			"SELECT COUNT(*) AS n FROM embeddings",
			[],
			ownerMaintenanceOptions("embedding-index.progress-total"),
		).then((rows) => rows[0]?.n ?? 0),
		projection_cursor_last_id: null,
		projection_cursor_slot: null,
		projection_cursor_generation: null,
		no_progress_ticks: 0,
		provider_endpoint: cfg.base_url,
	});
	return { active: current.active, staging, state: "building", lastError: null };
}

function profileForStorageForOwner(cfg: EmbeddingConfig): PersistedEmbeddingProfile {
	return {
		fingerprint: embeddingProfileFingerprintForOwner(cfg),
		provider: cfg.provider,
		model: cfg.model,
		dimensions: assertDimensions(cfg.dimensions),
		baseUrl: cfg.base_url,
		...(cfg.profile ? { profile: cfg.profile } : {}),
		...(nativeEmbeddingRuntimeId(cfg) ? { runtime: "onnxruntime" as const } : {}),
	};
}

function embeddingProfileFingerprintForOwner(cfg: EmbeddingConfig): string {
	return embeddingProfileFingerprint(cfg);
}
export async function promoteStagingIndex(
	accessor: DbAccessor,
	options?: {
		readonly vectorBatchSize?: number;
		readonly shouldContinue?: () => boolean;
		readonly owner?: DbOwnerClient;
	},
): Promise<boolean> {
	if (options?.shouldContinue && !options.shouldContinue()) return false;
	if (options?.owner) return promoteStagingIndexThroughOwner(options.owner);
	const plan = await withQueuedWrite(accessor, (db) => {
		const state = readEmbeddingIndexState(db);
		if (state?.state !== "building" || !state.staging) return null;
		if (state.staging.projectionRebuild) return null;
		if (!stagingCoverage(db, state.staging.dimensions, state.staging.fingerprint).ready) return null;
		if (!tableExists(db, vectorTableForSlot(state.staging.projectionSlot))) return null;

		const stagingVectorTable = vectorTableForSlot(state.staging.projectionSlot);
		const activeVectorTable = vectorTableForSlot(state.active.projectionSlot);
		db.exec("ALTER TABLE embeddings_staging RENAME TO embeddings_next");
		db.exec("ALTER TABLE embeddings RENAME TO embeddings_staging");
		db.exec("ALTER TABLE embeddings_next RENAME TO embeddings");
		if (isVecVirtualTable(db, activeVectorTable) && isVecVirtualTable(db, stagingVectorTable)) {
			db.prepare(
				"UPDATE embedding_index_state SET active_profile_json=?,staging_profile_json=NULL,state='ready',last_error=NULL,updated_at=? WHERE id=1",
			).run(JSON.stringify({ ...state.staging, projectionRebuild: undefined }), new Date().toISOString());
		} else {
			db.exec(`ALTER TABLE ${stagingVectorTable} RENAME TO vec_embeddings_next`);
			db.exec(`ALTER TABLE ${activeVectorTable} RENAME TO vec_embeddings_old`);
			db.exec("ALTER TABLE vec_embeddings_next RENAME TO vec_embeddings");
			db.exec("ALTER TABLE vec_embeddings_old RENAME TO vec_embeddings_staging");
			db.prepare(
				`UPDATE embedding_index_state
				 SET active_profile_json = ?, staging_profile_json = NULL,
				     state = 'ready', last_error = NULL, updated_at = ?
				 WHERE id = 1`,
			).run(JSON.stringify({ ...state.staging, projectionSlot: "active" }), new Date().toISOString());
			coreCall(db, "shards.swap_vector_shards", { active: activeVectorTable, staging: stagingVectorTable });
		}
		settlePromotedModel(db, state.staging, 5_000);
		return true;
	});
	if (plan === null) return false;

	if (accessor.incrementalVacuumAsync)
		await accessor.incrementalVacuumAsync({ siteToken: "db:embedding.index.promote-incremental-vacuum" });
	return true;
}
export async function startEmbeddingIndexMigration(input: {
	readonly paused?: boolean;
	readonly accessor: DbAccessor;
	readonly configured: EmbeddingConfig;
	readonly readConfigured?: () => EmbeddingConfig;
	readonly fetchEmbedding: (
		text: string,
		cfg: EmbeddingConfig,
		role?: EmbeddingRole,
		opts?: EmbeddingFetchOptions,
	) => Promise<number[] | null>;
	readonly checkProvider: (cfg: EmbeddingConfig) => Promise<{ available: boolean }>;
	readonly pollMs: number;
	readonly batchSize: number;
	readonly onPromoted?: () => void;
	readonly owner?: DbOwnerClient;
}): Promise<EmbeddingIndexMigrationHandle | null> {
	if (input.owner) await repairVectorAdmissionThroughOwner(input.owner);
	if (input.paused || input.configured.provider === "none") return null;
	const migrationOwner = input.owner;
	if (!migrationOwner) throw new Error("Embedding migration requires owner");

	let running = true;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let staged = 0;
	let failed = 0;
	let coverage: EmbeddingMigrationCoverage | null = null;
	let consecutiveFailures = 0;
	let consecutiveOwnerFailures = 0;
	let noProgressTicks = 0;
	let nextDelayMs = input.pollMs;
	let tickPromise: Promise<void> | null = null;

	const before = await ownerReadState(migrationOwner);
	const initial = await beginEmbeddingIndexBuildThroughOwner(migrationOwner, input.configured);
	const staging = initial.staging;
	if (initial.state !== "building" || !staging) return null;
	if (staging.projectionRebuild) {
		try {
			await completeProjectionRebuild(input.accessor, staging, undefined, undefined, migrationOwner);
			await ownerRun(
				migrationOwner,
				"PRAGMA incremental_vacuum",
				[],
				ownerMaintenanceOptions("embedding-index.incremental-vacuum"),
			);
			input.onPromoted?.();
		} catch (error) {
			logger.warn("embedding", "Interrupted vector projection rebuild remains queued for retry", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return null;
	}
	const resumeExistingBuild =
		before?.state === "building" &&
		before.staging !== null &&
		before.staging !== undefined &&
		embeddingProfileFingerprintsEqual(before.staging.fingerprint, staging.fingerprint);
	try {
		if (resumeExistingBuild) {
			const hasStagingVectorIndex = await ownerTableExists(migrationOwner, vectorTableForSlot(staging.projectionSlot));
			if (!hasStagingVectorIndex) throw new Error("Staging vector index is unavailable while resuming a build");
		} else {
			await resetStagingVectorIndexThroughOwner(
				migrationOwner,
				"embeddings_staging",
				staging.dimensions,
				staging.projectionSlot,
			);
		}
	} catch (error) {
		await ownerRun(
			migrationOwner,
			"UPDATE embedding_index_state SET state = 'failed', last_error = ?, updated_at = ? WHERE id = 1",
			[error instanceof Error ? error.message : String(error), new Date().toISOString()],
			ownerMaintenanceOptions("embedding-index.fail"),
		);
		return null;
	}

	const tick = async (): Promise<void> => {
		if (!running) return;
		nextDelayMs = input.pollMs;
		try {
			const state = await ownerReadState(migrationOwner);
			if (state?.state !== "building" || !state.staging) return;
			if (state.staging.projectionRebuild) {
				try {
					await completeProjectionRebuild(input.accessor, state.staging, undefined, () => running, migrationOwner);
					await ownerRun(
						migrationOwner,
						"PRAGMA incremental_vacuum",
						[],
						ownerMaintenanceOptions("embedding-index.incremental-vacuum"),
					);
					running = false;
					input.onPromoted?.();
				} catch (error) {
					logger.warn("embedding", "Interrupted vector projection rebuild remains queued for retry", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
				return;
			}
			const configured = input.readConfigured ? input.readConfigured() : input.configured;
			const restarted = await beginEmbeddingIndexBuildThroughOwner(migrationOwner, configured);
			if (restarted.state !== "building" || !restarted.staging) {
				running = false;
				return;
			}
			const currentStaging = restarted.staging;
			if (currentStaging.fingerprint !== state.staging.fingerprint) {
				logger.warn(
					"embedding",
					"Embedding config changed during migration; restarting the staging build with the current profile",
				);
				await resetStagingVectorIndexThroughOwner(
					migrationOwner,
					"embeddings_staging",
					currentStaging.dimensions,
					currentStaging.projectionSlot,
				);
				consecutiveFailures = 0;
				return;
			}
			const skipOwnerless = configured.skipOwnerlessMigrationRows === true;
			const wasBlocked = state.lastError?.startsWith("blocked-ownerless:") ?? false;
			if (wasBlocked && skipOwnerless && running && (await promoteStagingIndexThroughOwner(migrationOwner, true))) {
				running = false;
				input.onPromoted?.();
				return;
			}
			const providerCfg = configForProfile(state.staging, configured);
			const providerKey = `${providerCfg.provider}:${providerCfg.model}:${providerCfg.base_url ?? ""}`;
			const gate = await awaitEmbeddingProviderAvailable(
				providerKey,
				async () => (await input.checkProvider(providerCfg)).available,
				input.pollMs,
				() => logger.warn("embedding", "Embedding provider unavailable; retrying index migration"),
			);
			if (!gate.available) {
				consecutiveFailures++;
				failed++;
				if (!wasBlocked && consecutiveFailures >= MAX_CONSECUTIVE_PROVIDER_FAILURES) {
					const message = `Embedding provider unavailable after ${consecutiveFailures} consecutive checks; aborting the build`;
					logger.error("embedding", message);
					const nextAttemptAt = new Date(
						Date.now() + Math.min(input.pollMs * 2 ** Math.min(consecutiveFailures, 6), MAX_PROVIDER_BACKOFF_MS),
					).toISOString();
					await ownerRun(
						migrationOwner,
						"UPDATE embedding_index_state SET state = 'failed', last_error = ?, updated_at = ? WHERE id = 1",
						[
							persistEmbeddingIndexFailure(message, { cause: "provider-unavailable", nextAttemptAt }),
							new Date().toISOString(),
						],
						ownerMaintenanceOptions("embedding-index.fail"),
					);
					running = false;
					return;
				}
				nextDelayMs = Math.min(input.pollMs * 2 ** Math.min(consecutiveFailures, 6), MAX_PROVIDER_BACKOFF_MS);
				return;
			}
			consecutiveFailures = 0;
			const result = await stageEmbeddingBatch({ ...input, owner: migrationOwner });
			staged += result.staged;
			coverage = result.coverage;
			const ownerless = coverage?.ownerless ?? 0;
			const blocked = !skipOwnerless && ownerless > 0 && coverage !== null && canPromoteCoverage(coverage, true);
			const promotable = coverage !== null && canPromoteCoverage(coverage, skipOwnerless);
			if (coverage !== null && !blocked && !promotable && result.staged === 0) {
				noProgressTicks++;
			} else {
				noProgressTicks = 0;
			}
			if (coverage !== null) {
				await ownerUpdateProgress(migrationOwner, {
					migration_phase: blocked ? "blocked-ownerless" : "staging",
					last_error: blocked
						? `blocked-ownerless: ${ownerless} ownerless vectors; set embedding.skipOwnerlessMigrationRows to true in agent.yaml to skip them.`
						: null,
					progress_staged: coverage.staged,
					progress_total: coverage.active,
					no_progress_ticks: noProgressTicks,
					provider_endpoint: providerCfg.base_url,
				});
			}
			if (noProgressTicks >= MAX_CONSECUTIVE_NO_PROGRESS_TICKS) {
				const message = `Embedding migration made no staging progress for ${noProgressTicks} consecutive ticks`;
				await ownerRun(
					migrationOwner,
					"UPDATE embedding_index_state SET state = 'failed', last_error = ?, updated_at = ? WHERE id = 1",
					[message, new Date().toISOString()],
					ownerMaintenanceOptions("embedding-index.no-progress"),
				);
				running = false;
				return;
			}
			if (blocked) nextDelayMs = Math.max(input.pollMs, 1_000);
			if (promotable && running && (await promoteStagingIndexThroughOwner(migrationOwner, skipOwnerless))) {
				running = false;
				input.onPromoted?.();
			}
			consecutiveOwnerFailures = 0;
		} catch (error) {
			if (
				isDbOwnerUnavailable(error) &&
				(DB_OWNER_SURVIVABLE_CODES.has(String(error.code)) ||
					error.code === "DB_OWNER_DIED" ||
					error.code === "DB_OWNER_START_TIMEOUT") &&
				++consecutiveOwnerFailures < MAX_CONSECUTIVE_OWNER_FAILURES
			) {
				failed++;
				nextDelayMs = Math.min(
					Math.max(input.pollMs, 100) * 2 ** Math.min(consecutiveOwnerFailures - 1, 2),
					MAX_PROVIDER_BACKOFF_MS,
				);
				logger.warn("embedding", "Transient DB owner failure; resuming durable embedding migration", {
					attempt: consecutiveOwnerFailures,
				});
				return;
			}
			if (error instanceof DbWriteQueueFullError) {
				nextDelayMs = Math.min(Math.max(input.pollMs, 100), MAX_PROVIDER_BACKOFF_MS);
				logger.warn("embedding", "Embedding migration write admission is full; retrying later");
				return;
			}
			if (!running || (error instanceof Error && error.message === "DbAccessor is closed")) {
				running = false;
				return;
			}
			const pendingProjection =
				!(error instanceof DbOwnerError) &&
				(await (async () => {
					const current = await ownerReadState(migrationOwner);
					return current?.state === "building" && current.staging?.projectionRebuild === true;
				})());
			if (pendingProjection) {
				logger.warn("embedding", "Vector projection rebuild remains queued for retry", {
					error: error instanceof Error ? error.message : String(error),
				});
				return;
			}
			consecutiveFailures++;
			failed++;
			try {
				await ownerRun(
					migrationOwner,
					"UPDATE embedding_index_state SET state = 'failed', last_error = ?, updated_at = ? WHERE id = 1",
					[error instanceof Error ? error.message : String(error), new Date().toISOString()],
					ownerMaintenanceOptions("embedding-index.fail"),
				);
			} catch (persistError) {
				logger.warn("embedding", "Failed to persist embedding migration failure", {
					error: persistError instanceof Error ? persistError.message : String(persistError),
				});
			}
			running = false;
		} finally {
			if (running) timer = setTimeout(scheduleTick, nextDelayMs);
		}
	};

	const scheduleTick = (): void => {
		const promise = tick();
		tickPromise = promise;
		void promise
			.catch((error: unknown) => {
				running = false;
				logger.warn("embedding", "Embedding migration tick failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => {
				if (tickPromise === promise) tickPromise = null;
			});
	};
	scheduleTick();

	return {
		async stop(): Promise<void> {
			running = false;
			if (timer) clearTimeout(timer);
			if (tickPromise) await tickPromise;
		},
		getStats: () => ({ running, staged, failed, coverage }),
	};
}
