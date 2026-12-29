import { z } from "zod";
import { classificationCall, continuation, mutation } from "../memory/classifications/classifications";
import { pruneSessionRecallEventsInTx } from "../db/owner/helpers";
import { withWritePrincipal } from "@signet/core";
import { type DbAccessor, type WriteDb, prepareTypedStatement } from "../db/owner/accessor";
import type { DbOwnerMaintenance } from "../db/maintenance/maintenance";
import { startDependencyHistoryCompaction } from "../ontology/history/compaction";
import { refreshQueryPlannerStatisticsThroughOwner } from "../db/maintenance/query-planner-statistics";

async function writeTx<T>(accessor: DbAccessor, fn: (db: WriteDb) => T): Promise<T> {
	const writer = accessor.withWriteTxAsync;
	if (!writer) throw new Error("async write API is unavailable");
	return writer(fn);
}
interface MemoryRow {
	readonly id: unknown;
	readonly type: unknown;
	readonly category: unknown;
	readonly content: unknown;
	readonly confidence: unknown;
	readonly importance: unknown;
	readonly source_id: unknown;
	readonly source_type: unknown;
	readonly tags: unknown;
	readonly who: unknown;
	readonly why: unknown;
	readonly project: unknown;
	readonly content_hash: unknown;
	readonly normalized_content: unknown;
	readonly extraction_status: unknown;
	readonly embedding_model: unknown;
	readonly extraction_model: unknown;
	readonly update_count: unknown;
	readonly created_at: unknown;
	readonly agent_id: unknown;
	readonly [key: string]: unknown;
}
import { countChanges, syncVecDeleteByEmbeddingIds } from "../db/owner/helpers";
import { logger } from "../runtime/logging/logger";
import { isSystemPressureHigh } from "../telemetry/pressure/system-pressure";
import { txDecrementEntityMentions } from "../ontology/graph/transactions";
import { runWriteBatches } from "../db/maintenance/yielding-writes";
import { txDeleteMemoryTemporalEdges } from "../recall/temporal/edges";

export interface RetentionConfig {
	readonly intervalMs: number;
	readonly tombstoneRetentionMs: number;
	readonly historyRetentionMs: number;
	readonly completedJobRetentionMs: number;
	readonly deadJobRetentionMs: number;
	readonly batchLimit: number;
	readonly telemetryRetentionMs?: number;
}

export function retentionPurged(result: RetentionSweepResult): number {
	return (
		result.graphLinksPurged +
		result.embeddingsPurged +
		result.tombstonesPurged +
		result.historyPurged +
		result.completedJobsPurged +
		result.deadJobsPurged +
		result.completedTranscriptCaptureJobsPurged +
		result.deadTranscriptCaptureJobsPurged +
		result.sessionRecallEventsPurged
	);
}

export const DEFAULT_RETENTION: RetentionConfig = {
	intervalMs: 6 * 60 * 60 * 1000,
	tombstoneRetentionMs: 30 * 24 * 60 * 60 * 1000,
	historyRetentionMs: 180 * 24 * 60 * 60 * 1000,
	completedJobRetentionMs: 14 * 24 * 60 * 60 * 1000,
	deadJobRetentionMs: 30 * 24 * 60 * 60 * 1000,
	batchLimit: 500,
	telemetryRetentionMs: 90 * 24 * 60 * 60 * 1000,
};

export interface RetentionHandle {
	stop(): void;
	readonly running: boolean;
	sweep(): Promise<RetentionSweepResult>;
}

export interface RetentionSweepResult {
	graphLinksPurged: number;
	embeddingsPurged: number;
	tombstonesPurged: number;
	historyPurged: number;
	completedJobsPurged: number;
	deadJobsPurged: number;
	completedTranscriptCaptureJobsPurged: number;
	deadTranscriptCaptureJobsPurged: number;
	sessionRecallEventsPurged: number;
}

const EMPTY_RETENTION_RESULT: RetentionSweepResult = {
	graphLinksPurged: 0,
	embeddingsPurged: 0,
	tombstonesPurged: 0,
	historyPurged: 0,
	completedJobsPurged: 0,
	deadJobsPurged: 0,
	completedTranscriptCaptureJobsPurged: 0,
	deadTranscriptCaptureJobsPurged: 0,
	sessionRecallEventsPurged: 0,
};

function purgeGraphLinks(db: WriteDb, cutoff: string, limit: number): number {
	const expiredIds = db
		.prepare(
			`SELECT id FROM memories
			 WHERE is_deleted = 1 AND deleted_at IS NOT NULL AND deleted_at < ?
			 AND NOT EXISTS (SELECT 1 FROM agent_write_fence f WHERE f.agent_id=memories.agent_id)
			 LIMIT ?`,
		)
		.all(cutoff, limit) as Array<{ id: string }>;

	if (expiredIds.length === 0) return 0;

	const placeholders = expiredIds.map(() => "?").join(", ");
	const ids = expiredIds.map((r) => r.id);
	const removed = prepareTypedStatement<{ entity_id: string }>(
		db,
		`DELETE FROM memory_entity_mentions
		 WHERE memory_id IN (${placeholders}) RETURNING entity_id`,
	).all(...ids);
	txDecrementEntityMentions(db, { entityIds: removed.map((row) => row.entity_id) });
	return removed.length;
}

function purgeEmbeddings(db: WriteDb, cutoff: string, limit: number): number {
	const expiredIds = db
		.prepare(
			`SELECT id FROM memories
			 WHERE is_deleted = 1 AND deleted_at IS NOT NULL AND deleted_at < ?
			 AND NOT EXISTS (SELECT 1 FROM agent_write_fence f WHERE f.agent_id=memories.agent_id)
			 LIMIT ?`,
		)
		.all(cutoff, limit) as Array<{ id: string }>;

	if (expiredIds.length === 0) return 0;

	const placeholders = expiredIds.map(() => "?").join(", ");
	const ids = expiredIds.map((r) => r.id);
	const embRows = db
		.prepare(
			`SELECT id FROM embeddings
			 WHERE source_type = 'memory' AND source_id IN (${placeholders})`,
		)
		.all(...ids) as Array<{ id: string }>;
	const vectorsDeleted = syncVecDeleteByEmbeddingIds(
		db,
		embRows.map((r) => r.id),
	);
	if (!vectorsDeleted) {
		throw new Error("failed to reconcile vec_embeddings before retention purge");
	}

	const result = db
		.prepare(
			`DELETE FROM embeddings
			 WHERE source_type = 'memory' AND source_id IN (${placeholders})`,
		)
		.run(...ids);
	return countChanges(result);
}
export function archiveToCold(
	db: WriteDb,
	memoryIds: ReadonlyArray<string>,
	reason: string,
	coldSourceId?: string,
): void {
	if (memoryIds.length === 0) return;
	const tableExists = db
		.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories_cold'`)
		.get();
	if (!tableExists) {
		logger.warn("retention", "memories_cold table missing — skipping archival (run migrations)", {
			count: memoryIds.length,
		});
		return;
	}

	const placeholders = memoryIds.map(() => "?").join(", ");
	const now = new Date().toISOString();
	const rows = db.prepare(`SELECT * FROM memories WHERE id IN (${placeholders})`).all(...memoryIds) as MemoryRow[];
	const stmt = db.prepare(`
		INSERT INTO memories_cold (
			archive_id, memory_id, type, category, content, confidence, importance,
			source_id, source_type, tags, who, why, project,
			content_hash, normalized_content, extraction_status,
			embedding_model, extraction_model, update_count,
			original_created_at, archived_at, archived_reason,
			cold_source_id, agent_id, original_row_json, compartment_id, author_user_id, provenance_resolved
		)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);

	for (const row of rows) {
		stmt.run(
			crypto.randomUUID(),
			row.id,
			row.type,
			row.category,
			row.content,
			row.confidence,
			row.importance,
			row.source_id,
			row.source_type,
			row.tags,
			row.who,
			row.why,
			row.project,
			row.content_hash,
			row.normalized_content,
			row.extraction_status,
			row.embedding_model,
			row.extraction_model,
			row.update_count,
			row.created_at,
			now,
			reason,
			coldSourceId ?? null,
			z.string().min(1).parse(row.agent_id),
			JSON.stringify(row),
			z.number().int().positive().nullable().parse(row.compartment_id),
			z.string().nullable().parse(row.author_user_id),
			1,
		);
	}
}

function purgeTombstones(db: WriteDb, cutoff: string, limit: number): number {
	const expiredIds = db
		.prepare(
			`SELECT id FROM memories
			 WHERE is_deleted = 1 AND deleted_at IS NOT NULL AND deleted_at < ?
			 AND NOT EXISTS (SELECT 1 FROM agent_write_fence f WHERE f.agent_id=memories.agent_id)
			 LIMIT ?`,
		)
		.all(cutoff, limit) as Array<{ id: string }>;

	if (expiredIds.length === 0) return 0;

	const placeholders = expiredIds.map(() => "?").join(", ");
	const ids = expiredIds.map((r) => r.id);
	archiveToCold(db, ids, "retention_decay");
	txDeleteMemoryTemporalEdges(db, ids);
	db.prepare(`DELETE FROM memories WHERE id IN (${placeholders})`).run(...ids);

	return expiredIds.length;
}
function purgeExpiredRows(
	db: WriteDb,
	table: string,
	where: string,
	cutoff: string,
	limit: number,
	allowMissingTable = false,
): number {
	try {
		const deleted = db
			.prepare(
				`DELETE FROM ${table}
				 WHERE id IN (SELECT id FROM ${table} WHERE ${where} LIMIT ?)
				 RETURNING id`,
			)
			.all(cutoff, limit) as Array<{ id: string }>;
		return deleted.length;
	} catch (error) {
		if (allowMissingTable && error instanceof Error && error.message.includes("no such table")) return 0;
		throw error;
	}
}

function clampNumber(value: number, fallback: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return fallback;
	return Math.max(min, Math.min(max, Math.trunc(value)));
}

function normalizeRetentionConfig(cfg: RetentionConfig): RetentionConfig {
	return {
		telemetryRetentionMs: clampNumber(
			cfg.telemetryRetentionMs ?? 90 * 24 * 60 * 60 * 1000,
			90 * 24 * 60 * 60 * 1000,
			0,
			3650 * 24 * 60 * 60 * 1000,
		),
		intervalMs: clampNumber(cfg.intervalMs, DEFAULT_RETENTION.intervalMs, 60_000, 7 * 24 * 60 * 60 * 1000),
		tombstoneRetentionMs: clampNumber(
			cfg.tombstoneRetentionMs,
			DEFAULT_RETENTION.tombstoneRetentionMs,
			0,
			3650 * 24 * 60 * 60 * 1000,
		),
		historyRetentionMs: clampNumber(
			cfg.historyRetentionMs,
			DEFAULT_RETENTION.historyRetentionMs,
			0,
			3650 * 24 * 60 * 60 * 1000,
		),
		completedJobRetentionMs: clampNumber(
			cfg.completedJobRetentionMs,
			DEFAULT_RETENTION.completedJobRetentionMs,
			0,
			3650 * 24 * 60 * 60 * 1000,
		),
		deadJobRetentionMs: clampNumber(
			cfg.deadJobRetentionMs,
			DEFAULT_RETENTION.deadJobRetentionMs,
			0,
			3650 * 24 * 60 * 60 * 1000,
		),
		batchLimit: clampNumber(cfg.batchLimit, DEFAULT_RETENTION.batchLimit, 1, 10_000),
	};
}

export function runRetentionSweepOnce(
	...args: Parameters<typeof executeRetentionSweep>
): ReturnType<typeof executeRetentionSweep> {
	return withWritePrincipal(undefined, () => executeRetentionSweep(...args));
}

async function executeRetentionSweep(
	accessor: DbAccessor,
	cfg: RetentionConfig = DEFAULT_RETENTION,
	ownerMaintenance?: DbOwnerMaintenance,
): Promise<RetentionSweepResult> {
	if (ownerMaintenance && !(await ownerMaintenance.queueIsHealthy())) return EMPTY_RETENTION_RESULT;
	const normalizedCfg = normalizeRetentionConfig(cfg);
	if (ownerMaintenance) {
		const owner = ownerMaintenance.owner;
		const pending = await classificationCall(
			mutation({ op: "recover", principal: { kind: "local" }, cursor: null }),
			owner,
		);
		if (pending.op !== "recover") throw new Error("classification_response_mismatch");
		for (const { jobId, agentId } of pending.result.jobs.slice(0, 4)) {
			const principal = continuation(jobId, agentId);
			try {
				await classificationCall(mutation({ op: "execute", principal, jobId }), owner);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				await classificationCall(mutation({ op: "record-error", principal, jobId, error: message }), owner);
				logger.warn("retention", "Recompute batch failed; continuing retention", { jobId, error: message });
			}
		}
	}
	const now = Date.now();
	const tombstoneCutoff = new Date(now - normalizedCfg.tombstoneRetentionMs).toISOString();
	const historyCutoff = new Date(now - normalizedCfg.historyRetentionMs).toISOString();
	const completedJobCutoff = new Date(now - normalizedCfg.completedJobRetentionMs).toISOString();
	const deadJobCutoff = new Date(now - normalizedCfg.deadJobRetentionMs).toISOString();
	const { graphLinksPurged, embeddingsPurged, tombstonesPurged } = await writeTx(accessor, (db) => {
		const graphLinks = purgeGraphLinks(db, tombstoneCutoff, normalizedCfg.batchLimit);
		const embeddings = purgeEmbeddings(db, tombstoneCutoff, normalizedCfg.batchLimit);
		const tombstones = purgeTombstones(db, tombstoneCutoff, normalizedCfg.batchLimit);
		return { graphLinksPurged: graphLinks, embeddingsPurged: embeddings, tombstonesPurged: tombstones };
	});
	const telemetryCutoff = new Date(
		now - (normalizedCfg.telemetryRetentionMs ?? 90 * 24 * 60 * 60 * 1000),
	).toISOString();
	const sessionRecallEventsPurged = await writeTx(accessor, (db) =>
		pruneSessionRecallEventsInTx(db, telemetryCutoff, normalizedCfg.batchLimit),
	);
	const steps = [
		{
			table: "memory_history",
			where: "created_at < ? AND event NOT IN ('supersede_detached','supersede_restored')",
			cutoff: historyCutoff,
			allowMissingTable: false,
		},
		{
			table: "memory_jobs",
			where: "status = 'completed' AND completed_at IS NOT NULL AND completed_at < ?",
			cutoff: completedJobCutoff,
			allowMissingTable: false,
		},
		{
			table: "memory_jobs",
			where: "status = 'dead' AND failed_at IS NOT NULL AND failed_at < ?",
			cutoff: deadJobCutoff,
			allowMissingTable: false,
		},
		{
			table: "transcript_capture_jobs",
			where: "status = 'completed' AND completed_at IS NOT NULL AND completed_at < ?",
			cutoff: completedJobCutoff,
			allowMissingTable: true,
		},
		{
			table: "transcript_capture_jobs",
			where: "status IN ('dead', 'dropped') AND updated_at IS NOT NULL AND updated_at < ?",
			cutoff: deadJobCutoff,
			allowMissingTable: true,
		},
	] as const;
	const postRetention = await runWriteBatches(
		accessor,
		steps,
		(db, step) =>
			purgeExpiredRows(db, step.table, step.where, step.cutoff, normalizedCfg.batchLimit, step.allowMissingTable),
		{ label: "retention sweep", maxPerTx: 1 },
	);
	if (postRetention.error) throw new Error(postRetention.error);
	const [
		historyPurged,
		completedJobsPurged,
		deadJobsPurged,
		completedTranscriptCaptureJobsPurged,
		deadTranscriptCaptureJobsPurged,
	] = postRetention.items;
	if (ownerMaintenance) {
		try {
			await refreshQueryPlannerStatisticsThroughOwner(ownerMaintenance.owner);
		} catch (error) {
			logger.warn("retention", "Query planner statistics refresh failed (non-fatal)", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	return {
		sessionRecallEventsPurged,
		graphLinksPurged,
		embeddingsPurged,
		tombstonesPurged,
		historyPurged,
		completedJobsPurged,
		deadJobsPurged,
		completedTranscriptCaptureJobsPurged,
		deadTranscriptCaptureJobsPurged,
	};
}

export function startRetentionWorker(
	accessor: DbAccessor,
	cfg: RetentionConfig = DEFAULT_RETENTION,
	ownerMaintenance?: DbOwnerMaintenance,
): RetentionHandle {
	const normalizedCfg = normalizeRetentionConfig(cfg);
	let running = true;
	let timer: ReturnType<typeof setTimeout> | null = null;

	async function doSweep(): Promise<RetentionSweepResult> {
		const result = await runRetentionSweepOnce(accessor, normalizedCfg, ownerMaintenance);
		const total = retentionPurged(result);

		if (total > 0) {
			logger.info("retention", "Sweep completed", { ...result });
		}
		return result;
	}

	async function runScheduledSweep(): Promise<void> {
		if (running && !isSystemPressureHigh()) {
			await doSweep().catch((e) => {
				logger.warn("retention", "Sweep error", {
					error: e instanceof Error ? e.message : String(e),
				});
			});
		}
		if (running) timer = setTimeout(runScheduledSweep, normalizedCfg.intervalMs);
	}
	timer = setTimeout(runScheduledSweep, 60_000);
	const dependencyHistoryCompaction = ownerMaintenance
		? startDependencyHistoryCompaction(ownerMaintenance.owner, {
				idleIntervalMs: normalizedCfg.intervalMs,
				queueIsHealthy: ownerMaintenance.queueIsHealthy,
			})
		: null;

	logger.info("retention", "Worker started", {
		intervalMs: normalizedCfg.intervalMs,
		tombstoneDays: Math.round(normalizedCfg.tombstoneRetentionMs / 86400000),
		historyDays: Math.round(normalizedCfg.historyRetentionMs / 86400000),
	});

	return {
		get running() {
			return running;
		},
		stop() {
			running = false;
			if (timer !== null) {
				clearTimeout(timer);
				timer = null;
			}
			void dependencyHistoryCompaction?.stop();
			logger.info("retention", "Worker stopped");
		},
		sweep: doSweep,
	};
}
