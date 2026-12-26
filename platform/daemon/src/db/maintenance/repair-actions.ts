import type { OperationOutcome } from "@signet/core-binding";
import { QUEUE_BATCH } from "../../runtime/operator/queue-batch";
import { linkMemoryToEntities, previewMemoryEntityLinks } from "../../recall/graph/inline-entity-linker.js";
import {
	ACTIVE_EMBEDDING_PROFILE_SQL,
	countUnhinted,
	countUnlinked,
	DEDUP_AGENT,
	DEDUP_IDENTITY,
	DEDUP_MEMBER,
	DEDUP_UNPROTECTED,
	EMBEDDING_INDEX_STATE_TABLE_SQL,
	enqueueHintBatch,
	semanticCandidatesSql,
	semanticIdentityNeighborsSql,
	semanticUnchangedSql,
	semanticWindowSql,
	unlinkedMemories,
} from "./repair-selection";
import type { SemanticDedupCursorKey } from "./repair-cursor";
import {
	memoriesFtsNeedsTokenizerRepair,
	readMemoriesFtsIndexRowCount,
	readMemoriesFtsSql,
	recreateMemoriesFts,
	readMemoriesFtsCanonicalRowCount,
	inheritEmbeddingCompartment,
} from "@signet/core-binding";
import { activeVectorProjectionTable } from "@signet/core";

import type { ReadScope } from "../../recall/scope/read-scope";
import { readableJobPredicate } from "../../telemetry/diagnostics/queue";
import { type QuarantinedCaptureFilter, requeueQuarantinedCapturesInTx } from "../../transcripts/capture/owner";
import { normalizeAndHashContent } from "../../recall/text/content-normalization";
import type { IntegrityCheckStatus } from "../integrity/integrity";
import type { DbAccessor, ReadDb, SyncDbCallSiteToken, WriteDb } from "../owner/accessor";
import { toFtsSchemaQueryDb } from "../owner/accessor";
import {
	getDbOwnerMaintenance,
	isDbOwnerMaintenanceClosing,
	type DbOwnerMaintenance,
	ownerQueryAll,
	ownerQueryOne,
	withRegisteredDbOwnerMaintenance,
} from "./maintenance";
import { DbOwnerDeadlineError, type DbOwnerError, isDbOwnerUnavailable } from "../owner/client";
import {
	countChanges,
	evidenceCompartmentInTx,
	readLiveVecDimensions,
	syncVecDeleteBySourceExceptHash,
	syncVecInsert,
	tableExists,
	vectorToBlob,
} from "../owner/helpers";
import {
	type UnembeddedRow,
	countEmbeddingMigrationRows,
	listAllUnembeddedMemories,
	countUnembeddedMemories,
	listEmbeddingMigrationRows,
	listEmbeddingMigrationSources,
	listUnembeddedMemories,
} from "../../embeddings/index/coverage";
import { type EmbeddingMigrationCoverage, stagingCoverage } from "../../embeddings/index/migration";
import {
	isActiveEmbeddingConfig,
	readEmbeddingIndexState,
	resolveActiveEmbeddingConfig,
} from "../../embeddings/index/state";
import { embeddingProfileFingerprint } from "../../embeddings/index/profile";
import {
	acquireEmbeddingRepairLease,
	finishEmbeddingRepairLease,
	isEmbeddingRepairLeaseActive,
	loadEmbeddingRepairFailures,
	type EmbeddingRepairCheckpoint,
	type EmbeddingRepairKey,
	type EmbeddingRepairLease,
	type EmbeddingRepairState,
	ensureEmbeddingRepairCheckpoint,
	readEmbeddingRepairCheckpoint,
	readEmbeddingRepairState,
	updateEmbeddingRepairCheckpoint,
} from "../../embeddings/index/repair-state";
import { classifyEntityQuality } from "../../ontology/graph/entity-quality";
import { logger } from "../../runtime/logging/logger";
import { reconcileOntologyContradictionsInTx } from "../../ontology/contradictions/state";
import type { EmbeddingConfig, PipelineV2Config } from "../../config/memory-config";
import { randomUUID } from "node:crypto";
import { coreOperation } from "./core-operation";
import type { DbOwnerClient } from "../owner/client";
import { INTEGRITY_PRINCIPAL } from "../integrity/incremental";
import { isSystemPressureHigh } from "../../telemetry/pressure/system-pressure";
import { insertHistoryEvent } from "../../memory/transactions";
import { runVectorRepair, type VectorRepairOptions, type VectorRepairResult } from "../../embeddings/vectors/repair";
import { yieldEvery } from "../../runtime/concurrency/async-yield";

export interface RepairContext {
	readonly reason: string;
	readonly actor: string;
	readonly actorType: "operator" | "agent" | "daemon";
	readonly requestId?: string;
}

export interface RepairResult {
	readonly action: string;
	readonly outcome: OperationOutcome;
	readonly affected: number;
	readonly message: string;
	readonly preview?: readonly string[];
	readonly totalMatching?: number;
	readonly details?: Readonly<Record<string, unknown>>;
}
export interface JobFilterOptions {
	readonly readScope?: ReadScope;
	readonly dryRun?: boolean;
	readonly ids?: readonly string[];
	readonly tables?: readonly ("memory" | "summary" | "capture")[];
	readonly olderThanMs?: number;
	readonly errorPattern?: string;
	readonly retentionMs?: number;
	readonly maxBatch?: number;
}

export interface RepairGateCheck {
	readonly allowed: boolean;
	readonly reason?: string;
	readonly kind?: "cooldown" | "budget" | "policy";
	readonly retryAfterMs?: number;
}

export const COMPLETED: OperationOutcome = { status: "completed" };

export function refusal(gate: RepairGateCheck): OperationOutcome {
	return {
		status: "refused",
		kind: gate.kind ?? "policy",
		reason: gate.reason ?? "denied by policy gate",
		...(gate.retryAfterMs === undefined ? {} : { retryAfterMs: gate.retryAfterMs }),
	};
}

export function repairCompleted(result: RepairResult): boolean {
	return result.outcome.status === "completed";
}

interface RateLimiterEntry {
	lastRunAt: number;
	hourlyCount: number;
	hourResetAt: number;
}

export interface RateLimiter {
	check(action: string, cooldownMs: number, hourlyBudget: number): RepairGateCheck;
	record(action: string): void;
}

export function createRateLimiter(): RateLimiter {
	const state = new Map<string, RateLimiterEntry>();

	return {
		check(action: string, cooldownMs: number, hourlyBudget: number): RepairGateCheck {
			const now = Date.now();
			const entry = state.get(action);

			if (!entry) return { allowed: true };

			if (now - entry.lastRunAt < cooldownMs) {
				const remainingMs = cooldownMs - (now - entry.lastRunAt);
				return {
					allowed: false,
					reason: `cooldown active, ${remainingMs}ms remaining`,
					kind: "cooldown",
					retryAfterMs: remainingMs,
				};
			}
			const effectiveCount = now >= entry.hourResetAt ? 0 : entry.hourlyCount;
			if (effectiveCount >= hourlyBudget) {
				return {
					allowed: false,
					reason: `hourly budget exhausted (${hourlyBudget} runs/hr)`,
					kind: "budget",
					retryAfterMs: entry.hourResetAt - now,
				};
			}

			return { allowed: true };
		},

		record(action: string): void {
			const now = Date.now();
			const entry = state.get(action);

			if (!entry) {
				state.set(action, {
					lastRunAt: now,
					hourlyCount: 1,
					hourResetAt: now + 60 * 60 * 1000,
				});
				return;
			}
			if (now >= entry.hourResetAt) {
				entry.hourlyCount = 1;
				entry.hourResetAt = now + 60 * 60 * 1000;
			} else {
				entry.hourlyCount++;
			}
			entry.lastRunAt = now;
		},
	};
}

export function checkRepairGate(
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	action: string,
	cooldownMs: number,
	hourlyBudget: number,
): RepairGateCheck {
	if (cfg.autonomous.frozen) {
		return { allowed: false, reason: "autonomous.frozen is set" };
	}
	if (ctx.actorType === "agent" && !cfg.autonomous.enabled) {
		return {
			allowed: false,
			reason: "autonomous.enabled is false; agents cannot trigger repairs",
		};
	}
	if (ctx.actorType === "operator" || ctx.actorType === "daemon") {
		return { allowed: true };
	}

	return limiter.check(action, cooldownMs, hourlyBudget);
}

function writeRepairAudit(db: WriteDb, action: string, ctx: RepairContext, affected: number, message: string): void {
	insertHistoryEvent(db, {
		memoryId: "system",
		workspaceAudit: true,
		event: "none",
		oldContent: null,
		newContent: null,
		changedBy: ctx.actor,
		reason: ctx.reason,
		metadata: JSON.stringify({ repairAction: action, affected, message }),
		createdAt: new Date().toISOString(),
		actorType: ctx.actorType,
		requestId: ctx.requestId,
	});
}

const DEFAULT_REQUEUE_BATCH = QUEUE_BATCH.requeueDefault;
const FTS_HOURLY_BUDGET = 5;

async function withRepairWriteTx<T>(
	accessor: DbAccessor,
	fn: (db: WriteDb) => T,
	operationId: SyncDbCallSiteToken,
	signal?: AbortSignal,
): Promise<T> {
	if (accessor.withWriteTxAsync) {
		// DYNAMIC_SITE_TOKEN: each repair action supplies its stable semantic operation ID.
		return accessor.withWriteTxAsync(fn, { siteToken: operationId, operation: operationId, signal });
	}
	throw new Error("async write API is unavailable");
}
let ftsMismatchPendingRebuild = false;
let ftsRebuildInFlight = false;
export function resetFtsRebuildConfirmation(): void {
	ftsMismatchPendingRebuild = false;
	ftsRebuildInFlight = false;
}
const PREVIEW_CAP = 100;
const MAX_BATCH_HARD_CAP = QUEUE_BATCH.localMax;
const RETIRED_SUMMARY_REPAIR_MESSAGE =
	"summary worker retired; session transcripts are completed at session end and delivered directly to Dreaming";

function rejectRetiredSummaryRepair(
	action: string,
	options: { readonly tables?: readonly ("memory" | "summary" | "capture")[] },
): RepairResult | null {
	if (!options.tables?.includes("summary")) return null;
	return {
		action,
		outcome: { status: "refused", kind: "retired", reason: RETIRED_SUMMARY_REPAIR_MESSAGE },
		affected: 0,
		message: RETIRED_SUMMARY_REPAIR_MESSAGE,
	};
}
export async function requeueDeadJobs(
	accessor: DbAccessor,
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	maxBatchOrOptions: number | JobFilterOptions = DEFAULT_REQUEUE_BATCH,
): Promise<RepairResult> {
	const action = "requeueDeadJobs";
	const options: JobFilterOptions =
		typeof maxBatchOrOptions === "number" ? { maxBatch: maxBatchOrOptions } : maxBatchOrOptions;
	const dryRun = options.dryRun === true;
	const retired = rejectRetiredSummaryRepair(action, options);
	if (retired) return retired;

	const gate = checkRepairGate(cfg, ctx, limiter, action, cfg.repair.requeueCooldownMs, cfg.repair.requeueHourlyBudget);
	if (!gate.allowed) {
		return { action, outcome: refusal(gate), affected: 0, message: gate.reason ?? "denied by policy gate" };
	}

	const result = await withRepairWriteTx(
		accessor,
		(db) => requeueDeadJobsInTx(db, ctx, options),
		"db:repair.requeue-dead.write",
	);

	if (!dryRun) limiter.record(action);
	const capturesAffected = "capturesAffected" in result ? result.capturesAffected : undefined;
	logger.info("pipeline", "repair: requeued dead memory jobs", {
		affected: result.affected,
		dryRun,
		previewCount: result.preview.length,
		totalMatching: result.totalMatching,
		actor: ctx.actor,
		reason: ctx.reason,
	});
	return {
		action,
		outcome: COMPLETED,
		affected: dryRun ? 0 : result.affected,
		message:
			capturesAffected === undefined
				? dryRun
					? `dry-run: ${result.totalMatching} memory job(s) match requeue filter; preview shows ${result.preview.length}`
					: `requeued ${result.affected} dead memory job(s) to pending`
				: dryRun
					? `dry-run: ${result.totalMatching} dead memory job(s) or quarantined transcript capture(s) match requeue filter; preview shows ${result.preview.length}`
					: `requeued ${result.affected - capturesAffected} dead memory job(s) and ${capturesAffected} quarantined transcript capture(s) to pending`,
		preview: dryRun ? result.preview : undefined,
		totalMatching: dryRun ? result.totalMatching : undefined,
	};
}

export async function releaseStaleLeases(
	accessor: DbAccessor,
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	owner?: DbOwnerClient | null,
): Promise<RepairResult> {
	const action = "releaseStaleLeases";
	const gate = checkRepairGate(cfg, ctx, limiter, action, cfg.repair.requeueCooldownMs, cfg.repair.requeueHourlyBudget);

	if (!gate.allowed) {
		return {
			action,
			outcome: refusal(gate),
			affected: 0,
			message: gate.reason ?? "denied by policy gate",
		};
	}

	const cutoff = new Date(Date.now() - cfg.worker.leaseTimeoutMs).toISOString();

	if (owner === undefined) {
		const result = await withRegisteredDbOwnerMaintenance((maintenance) =>
			releaseStaleLeases(accessor, cfg, ctx, limiter, maintenance.owner),
		);
		if (result !== undefined) return result;
		throw new Error("DB owner unavailable for stale lease repair");
	}
	if (owner === null) throw new Error("DB owner unavailable for stale lease repair");
	const epoch = owner.health().coreEpoch;
	if (epoch === undefined || epoch <= 0) throw new Error("Lease repair requires an admitted owner epoch");
	const now = new Date().toISOString();
	let cursor: string | undefined;
	let pending = 0;
	let dead = 0;
	const deadline = Date.now() + 30_000;
	do {
		const page = await coreOperation(
			owner,
			{
				op: "recovery.startupStep",
				payload: {
					requestId: randomUUID(),
					now,
					principal: INTEGRITY_PRINCIPAL,
					recoveryEpoch: epoch,
					phase: "lease_repair",
					limit: 1000,
					cutoff,
					cursor,
					leaseAudit: {
						actor: ctx.actor,
						actorType: ctx.actorType,
						reason: ctx.reason,
						repairRequestId: ctx.requestId,
					},
				},
			},
			{ deadlineMs: Math.max(1, deadline - Date.now()) },
		);
		pending += page.pending ?? 0;
		dead += page.dead ?? 0;
		cursor = page.cursor ?? undefined;
		if (page.complete) break;
		if (cursor === undefined) throw new Error("Lease repair returned incomplete without a continuation");
		if (Date.now() >= deadline) throw new Error("Lease repair deadline exceeded after committed progress");
	} while (cursor !== undefined);
	const result = {
		recovered: { pending, dead, total: pending + dead },
		msg:
			dead > 0
				? `released ${pending} stale lease(s) back to pending and dead-lettered ${dead} exhausted job(s)`
				: `released ${pending} stale lease(s) back to pending`,
	};

	limiter.record(action);
	logger.info("pipeline", "repair: released stale leases", {
		affected: result.recovered.total,
		pending: result.recovered.pending,
		dead: result.recovered.dead,
		cutoff,
		actor: ctx.actor,
		reason: ctx.reason,
	});

	return {
		action,
		outcome: COMPLETED,
		affected: result.recovered.total,
		message: result.msg,
	};
}
export async function checkFtsConsistency(
	accessor: DbAccessor,
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	repair = false,
	ownerMaintenance?: DbOwnerMaintenance | null,
): Promise<RepairResult> {
	const action = "checkFtsConsistency";
	if (ownerMaintenance === undefined) {
		const registeredResult = await withRegisteredDbOwnerMaintenance((maintenance) =>
			checkFtsConsistency(accessor, cfg, ctx, limiter, repair, maintenance),
		);
		if (registeredResult !== undefined) return registeredResult;
		if (isDbOwnerMaintenanceClosing()) {
			return {
				action,
				outcome: { status: "unavailable", reason: "DB owner maintenance is closing", retryAfterMs: 1000 },
				affected: 0,
				message: "DB owner maintenance is closing",
			};
		}
		return await checkFtsConsistency(accessor, cfg, ctx, limiter, repair, null);
	}
	const gate = checkRepairGate(cfg, ctx, limiter, action, cfg.repair.reembedCooldownMs, FTS_HOURLY_BUDGET);

	if (!gate.allowed) {
		return {
			action,
			outcome: refusal(gate),
			affected: 0,
			message: gate.reason ?? "denied by policy gate",
		};
	}

	const { memCount, ftsCount, ftsMissing, tokenizerDrift } = await accessor.withReadDbAsync(
		async (db) => {
			const memRow = { n: readMemoriesFtsCanonicalRowCount(toFtsSchemaQueryDb(db)) };
			let ftsN: number | null = null;
			try {
				ftsN = readMemoriesFtsIndexRowCount(toFtsSchemaQueryDb(db));
			} catch {}
			const missing = ftsN === null;
			const ftsSql = missing ? null : readMemoriesFtsSql(toFtsSchemaQueryDb(db));
			return {
				memCount: memRow.n,
				ftsCount: ftsN ?? 0,
				ftsMissing: missing,
				tokenizerDrift: memoriesFtsNeedsTokenizerRepair(ftsSql),
			};
		},
		{ siteToken: "db:repair.fts-consistency.read" },
	);
	if (ftsMissing) {
		limiter.record(action);
		const msg = repair
			? "FTS index state missing — restart daemon to trigger self-healing rebuild"
			: "FTS index state missing — run with repair=true or restart daemon";
		logger.warn("pipeline", "repair: FTS index state missing", {
			memCount,
			actor: ctx.actor,
		});
		return {
			action,
			outcome: COMPLETED,
			affected: 0,
			message: msg,
		};
	}

	if (tokenizerDrift) {
		if (repair) {
			if (ftsRebuildInFlight) {
				limiter.record(action);
				return {
					action,
					outcome: COMPLETED,
					affected: 0,
					message: "FTS rebuild already in progress",
				};
			}
			ftsRebuildInFlight = true;
			try {
				if (ownerMaintenance) {
					await ownerMaintenance.rebuildFts({
						checkpointKey: "fts.memories.repair",
						audit: {
							action,
							actor: ctx.actor,
							reason: ctx.reason,
							actorType: ctx.actorType,
							requestId: ctx.requestId,
							message: "FTS recreated with the porter unicode61 tokenizer",
						},
					});
				} else {
					await withRepairWriteTx(
						accessor,
						(db) => {
							recreateMemoriesFts(db);
							writeRepairAudit(db, action, ctx, 1, "FTS recreated with the porter unicode61 tokenizer");
						},
						"db:repair.fts.tokenizer-rebuild",
					);
				}
			} finally {
				ftsRebuildInFlight = false;
			}
			ftsMismatchPendingRebuild = false;
		}

		limiter.record(action);
		const message = repair
			? "FTS tokenizer drift detected — recreated with the porter unicode61 tokenizer"
			: "FTS tokenizer drift detected — run with repair=true to recreate";
		logger.warn("pipeline", "repair: FTS tokenizer drift", {
			memCount,
			ftsCount,
			repaired: repair,
			actor: ctx.actor,
		});
		return {
			action,
			outcome: COMPLETED,
			affected: 1,
			message,
		};
	}
	const mismatch = memCount !== ftsCount;

	let rebuilt = false;
	if (mismatch && repair) {
		const confirmed = ctx.actorType === "operator" || ftsMismatchPendingRebuild;
		if (confirmed) {
			if (ftsRebuildInFlight) {
				limiter.record(action);
				return {
					action,
					outcome: COMPLETED,
					affected: 0,
					message: "FTS rebuild already in progress",
				};
			}
			ftsRebuildInFlight = true;
			try {
				if (ownerMaintenance) {
					await ownerMaintenance.rebuildFts({
						checkpointKey: "fts.memories.repair",
						audit: {
							action,
							actor: ctx.actor,
							reason: ctx.reason,
							actorType: ctx.actorType,
							requestId: ctx.requestId,
							message: `FTS rebuilt: ${memCount} canonical vs ${ftsCount} indexed rows`,
						},
					});
				} else {
					await withRepairWriteTx(
						accessor,
						(db) => {
							recreateMemoriesFts(db);
							writeRepairAudit(db, action, ctx, 1, `FTS rebuilt: ${memCount} canonical vs ${ftsCount} indexed rows`);
						},
						"db:repair.fts.rebuild",
					);
				}
			} finally {
				ftsRebuildInFlight = false;
			}
			ftsMismatchPendingRebuild = false;
			rebuilt = true;
		} else {
			ftsMismatchPendingRebuild = true;
			logger.warn("pipeline", "repair: FTS mismatch observed, deferring rebuild until it persists", {
				memCount,
				ftsCount,
				actor: ctx.actor,
			});
		}
	} else if (!mismatch) {
		ftsMismatchPendingRebuild = false;
	}

	limiter.record(action);

	const message = mismatch
		? rebuilt
			? `FTS mismatch: ${memCount} canonical vs ${ftsCount} indexed rows — rebuilt`
			: `FTS mismatch: ${memCount} canonical vs ${ftsCount} indexed rows (rebuild deferred until mismatch persists)`
		: `FTS consistent: ${memCount} canonical, ${ftsCount} indexed rows`;

	logger.info("pipeline", "repair: FTS consistency check", {
		memCount,
		ftsCount,
		mismatch,
		repaired: rebuilt,
		actor: ctx.actor,
	});

	return {
		action,
		outcome: COMPLETED,
		affected: rebuilt ? 1 : 0,
		message,
	};
}
export async function triggerRetentionSweep(
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	retentionHandle: { sweep(): Promise<unknown> },
): Promise<RepairResult> {
	const action = "triggerRetentionSweep";
	const gate = checkRepairGate(cfg, ctx, limiter, action, cfg.repair.requeueCooldownMs, cfg.repair.requeueHourlyBudget);

	if (!gate.allowed) {
		return {
			action,
			outcome: refusal(gate),
			affected: 0,
			message: gate.reason ?? "denied by policy gate",
		};
	}

	await retentionHandle.sweep();
	limiter.record(action);

	logger.info("pipeline", "repair: retention sweep triggered", {
		actor: ctx.actor,
		reason: ctx.reason,
	});

	return {
		action,
		outcome: COMPLETED,
		affected: 0,
		message: "retention sweep triggered",
	};
}

export interface EmbeddingGapStats {
	readonly unembedded: number;
	readonly total: number;
	readonly embedded: number;
	readonly complete: boolean;
	readonly coverage: string;
	readonly staging: EmbeddingMigrationCoverage | null;
	readonly repair: EmbeddingRepairState | null;
}

export interface EmbeddingRepairStats {
	readonly gap: EmbeddingGapStats;
	readonly migration: number;
	readonly orphaned: number;
}

function orphanedEmbeddingQuery(agentId?: string): { join: string; where: string; args: string[] } {
	return {
		join: "",
		where: `e.source_type='memory' AND (m.id IS NULL OR m.is_deleted=1 OR (e.agent_id IS NOT NULL AND e.agent_id<>m.agent_id))${agentId === undefined ? "" : " AND (e.agent_id=? OR (e.agent_id IS NULL AND m.agent_id=?))"}`,
		args: agentId === undefined ? [] : [agentId, agentId],
	};
}

function countOrphanedEmbeddings(db: ReadDb, agentId?: string): number {
	const query = orphanedEmbeddingQuery(agentId);
	const row = db
		.prepare(
			`SELECT COUNT(*) AS n FROM embeddings e
			 LEFT JOIN memories m ON e.source_type = 'memory' AND e.source_id = m.id
			 ${query.join}
			 WHERE ${query.where}`,
		)
		.get(...query.args) as { n: number } | undefined;
	return row?.n ?? 0;
}

export async function getEmbeddingGapStats(accessor: DbAccessor, agentId: string): Promise<EmbeddingGapStats> {
	const repair = await readEmbeddingRepairState(accessor, agentId);
	return await accessor.withReadDbAsync(
		async (db) => {
			const totalRow = db
				.prepare(
					"SELECT COUNT(*) as n FROM memories WHERE is_deleted = 0 AND COALESCE(NULLIF(agent_id, ''), 'default') = ?",
				)
				.get(agentId) as { n: number };
			const total = totalRow.n;
			const unembedded = countUnembeddedMemories(db, agentId);
			const embedded = total - unembedded;
			const state = tableExists(db, "embedding_index_state") ? readEmbeddingIndexState(db) : null;
			const staging =
				state?.staging && tableExists(db, "embeddings_staging")
					? stagingCoverage(db, state.staging.dimensions, state.staging.fingerprint)
					: null;
			const complete = unembedded === 0 && (staging === null || staging.ready);
			const pct = total > 0 ? (embedded / total) * 100 : 100;
			const displayed = complete ? pct : Math.floor(pct * 10) / 10;

			return {
				unembedded,
				total,
				embedded,
				complete,
				coverage: `${displayed.toFixed(1)}%`,
				staging,
				repair,
			};
		},
		{ siteToken: "db:repair.embedding-gap.read" },
	);
}

export async function getEmbeddingRepairStats(
	accessor: DbAccessor,
	embeddingCfg: EmbeddingConfig,
	agentId: string,
): Promise<EmbeddingRepairStats> {
	const gap = await getEmbeddingGapStats(accessor, agentId);
	const migration = await accessor.withReadDbAsync(
		async (db) => countEmbeddingMigrationRows(db, embeddingCfg.model, embeddingCfg.dimensions, false, agentId),
		{ siteToken: "db:repair.embedding-migration.read" },
	);
	const orphaned = await accessor.withReadDbAsync(async (db) => countOrphanedEmbeddings(db, agentId), {
		siteToken: "db:repair.orphaned-embeddings.read",
	});
	return { gap, migration, orphaned };
}

const MAX_REEMBED_BATCH = 20;
const DEFAULT_REEMBED_BATCH = MAX_REEMBED_BATCH;
const DEFAULT_REEMBED_BYTES = 4 * 1024 * 1024;
const MAX_REEMBED_BYTES = 16 * 1024 * 1024;
const DEFAULT_REEMBED_RUN_BUDGET_MS = 30_000;
const MAX_REEMBED_RUN_BUDGET_MS = 120_000;

export interface ReembedOptions {
	readonly maxVectorBytes?: number;
	readonly runBudgetMs?: number;
	readonly signal?: AbortSignal;
}

interface ReembedEmbeddingOptions {
	readonly signal?: AbortSignal;
}

type ReembedEmbeddingFunction = (
	content: string,
	cfg: EmbeddingConfig,
	options?: ReembedEmbeddingOptions,
) => Promise<number[] | null>;

function normalizeBoundedRepairOption(value: number | undefined, fallback: number, maximum: number): number {
	if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
	return Math.min(maximum, Math.floor(value));
}

function normalizeRepairAgentId(agentId: string | null | undefined): string {
	const trimmed = agentId?.trim();
	return trimmed && trimmed.length > 0 ? trimmed : "default";
}

interface ReembedBatchOutcome {
	readonly selected: number;
	readonly written: number;
	readonly failed: number;
	readonly stale: number;
	readonly crossAgentHashConflicts: number;
	readonly profileChanged: boolean;
	readonly leaseLost: boolean;
	readonly cancelled: boolean;
	readonly timedOut: boolean;
	readonly byteLimitReached: boolean;
	readonly successful: readonly EmbeddingRepairKey[];
	readonly failedKeys: readonly EmbeddingRepairKey[];
}

type MissingMemorySelector = (db: ReadDb, limit: number, model?: string, now?: string) => ReadonlyArray<UnembeddedRow>;

async function reembedMissingMemoriesBatch(
	accessor: DbAccessor,
	embeddingFn: ReembedEmbeddingFunction,
	embeddingCfg: EmbeddingConfig,
	batchSize: number,
	agentId: string,
	repairLease?: EmbeddingRepairLease,
	options?: ReembedOptions,
): Promise<ReembedBatchOutcome> {
	return reembedMissingMemoriesBatchWithSelector(
		accessor,
		embeddingFn,
		embeddingCfg,
		batchSize,
		(db, limit, model, now) => listUnembeddedMemories(db, limit, agentId, model, now),
		agentId,
		repairLease,
		options,
	);
}

async function reembedAllMissingMemoriesBatch(
	accessor: DbAccessor,
	embeddingFn: ReembedEmbeddingFunction,
	embeddingCfg: EmbeddingConfig,
	batchSize: number,
	options?: ReembedOptions,
): Promise<ReembedBatchOutcome> {
	return reembedMissingMemoriesBatchWithSelector(
		accessor,
		embeddingFn,
		embeddingCfg,
		batchSize,
		listAllUnembeddedMemories,
		undefined,
		undefined,
		options,
	);
}

async function reembedMissingMemoriesBatchWithSelector(
	accessor: DbAccessor,
	embeddingFn: ReembedEmbeddingFunction,
	embeddingCfg: EmbeddingConfig,
	batchSize: number,
	select: MissingMemorySelector,
	agentId?: string,
	repairLease?: EmbeddingRepairLease,
	options?: ReembedOptions,
): Promise<ReembedBatchOutcome> {
	const selectedAt = new Date().toISOString();
	const unembedded = await accessor.withReadDbAsync(
		async (db) => select(db, batchSize, embeddingCfg.model, selectedAt),
		{
			siteToken: "db:repair.missing-memory-selection.read",
		},
	);
	return reembedMissingMemoriesBatchForRows(accessor, embeddingFn, embeddingCfg, unembedded, repairLease, options);
}

async function reembedMissingMemoriesBatchForRows(
	accessor: DbAccessor,
	embeddingFn: ReembedEmbeddingFunction,
	embeddingCfg: EmbeddingConfig,
	unembedded: ReadonlyArray<UnembeddedRow>,
	repairLease?: EmbeddingRepairLease,
	options: ReembedOptions = {},
): Promise<ReembedBatchOutcome> {
	if (unembedded.length === 0) {
		return {
			selected: 0,
			written: 0,
			failed: 0,
			stale: 0,
			crossAgentHashConflicts: 0,
			profileChanged: false,
			leaseLost: false,
			cancelled: false,
			timedOut: false,
			byteLimitReached: false,
			successful: [],
			failedKeys: [],
		};
	}

	const failureKey = (memory: UnembeddedRow): EmbeddingRepairKey => ({
		id: memory.id,
		contentHash: memory.contentHash ?? normalizeAndHashContent(memory.content).contentHash,
	});
	const persistedFailures = await loadEmbeddingRepairFailures(accessor, unembedded.map(failureKey), embeddingCfg.model);
	const now = Date.now();
	const repairable = unembedded.filter((memory) => {
		if (memory.knownCrossAgentHashConflict === 1) return false;
		const key = failureKey(memory);
		const failure = persistedFailures.get(`${key.id}:${key.contentHash}:${embeddingCfg.model}`);
		return failure === undefined || failure.retryAt <= now;
	});
	const knownCrossAgentHashConflicts = unembedded.filter((memory) => memory.knownCrossAgentHashConflict === 1).length;
	const selectedEligible = repairable.length + knownCrossAgentHashConflicts;
	const failedKeys: EmbeddingRepairKey[] = [];
	const results: Array<{
		memory: UnembeddedRow;
		vector: readonly number[];
	}> = [];
	const maxBytes = normalizeBoundedRepairOption(options.maxVectorBytes, DEFAULT_REEMBED_BYTES, MAX_REEMBED_BYTES);
	const runBudgetMs = normalizeBoundedRepairOption(
		options.runBudgetMs,
		DEFAULT_REEMBED_RUN_BUDGET_MS,
		MAX_REEMBED_RUN_BUDGET_MS,
	);
	const startedAt = Date.now();
	let bytesUsed = 0;
	let cancelled = options.signal?.aborted === true;
	let timedOut = false;
	let byteLimitReached = false;

	for (const mem of repairable) {
		if (cancelled) break;
		if (Date.now() - startedAt >= runBudgetMs) {
			timedOut = true;
			break;
		}
		const contentBytes = new TextEncoder().encode(mem.content).byteLength;
		if (bytesUsed + contentBytes >= maxBytes) {
			byteLimitReached = true;
			break;
		}
		try {
			const vec = await embeddingFn(
				mem.content,
				embeddingCfg,
				options.signal === undefined ? undefined : { signal: options.signal },
			);
			if (options.signal?.aborted === true) {
				cancelled = true;
				break;
			}
			if (Date.now() - startedAt >= runBudgetMs) {
				timedOut = true;
				break;
			}
			if (vec) {
				const vectorBytes = vec.length * Float32Array.BYTES_PER_ELEMENT;
				if (bytesUsed + contentBytes + vectorBytes > maxBytes) {
					byteLimitReached = true;
					break;
				}
				bytesUsed += contentBytes + vectorBytes;
				results.push({ memory: mem, vector: vec });
			} else {
				failedKeys.push(failureKey(mem));
			}
		} catch (err) {
			if (options.signal?.aborted === true) {
				cancelled = true;
				break;
			}
			failedKeys.push(failureKey(mem));
			logger.warn("pipeline", "re-embed: embedding failed", {
				memoryId: mem.id,
				error: (err as Error).message,
			});
		}
	}

	if (cancelled || timedOut) {
		return {
			selected: selectedEligible,
			written: 0,
			failed: 0,
			stale: 0,
			crossAgentHashConflicts: knownCrossAgentHashConflicts,
			profileChanged: false,
			leaseLost: false,
			cancelled,
			timedOut,
			byteLimitReached: false,
			successful: [],
			failedKeys: [],
		};
	}

	if (results.length === 0) {
		return {
			selected: selectedEligible,
			written: 0,
			failed: failedKeys.length,
			stale: 0,
			crossAgentHashConflicts: knownCrossAgentHashConflicts,
			profileChanged: false,
			leaseLost: false,
			cancelled: false,
			timedOut: false,
			byteLimitReached,
			successful: [],
			failedKeys,
		};
	}

	const writeOutcome = await withRepairWriteTx(
		accessor,
		(db) => commitRepairEmbeddingsInTx(db, results, embeddingCfg, repairLease),
		"db:repair.reembed-missing.write",
	);

	return {
		selected: selectedEligible,
		written: writeOutcome.count,
		failed: failedKeys.length,
		stale: writeOutcome.stale,
		crossAgentHashConflicts: knownCrossAgentHashConflicts + writeOutcome.crossAgentHashConflicts,
		profileChanged: writeOutcome.profileChanged,
		leaseLost: writeOutcome.leaseLost,
		cancelled: false,
		timedOut: false,
		byteLimitReached,
		successful: writeOutcome.successful,
		failedKeys,
	};
}
export function commitRepairEmbeddingsInTx(
	db: WriteDb,
	results: readonly { memory: UnembeddedRow; vector: readonly number[] }[],
	embeddingCfg: EmbeddingConfig,
	repairLease?: EmbeddingRepairLease,
) {
	if (repairLease !== undefined && !isEmbeddingRepairLeaseActive(db, repairLease)) {
		return {
			count: 0,
			stale: 0,
			crossAgentHashConflicts: 0,
			profileChanged: false,
			leaseLost: true,
			successful: [],
		};
	}
	if (!isActiveEmbeddingConfig(db, embeddingCfg)) {
		return {
			count: 0,
			stale: 0,
			crossAgentHashConflicts: 0,
			profileChanged: true,
			leaseLost: false,
			successful: [],
		};
	}
	const now = new Date().toISOString();
	let count = 0;
	let stale = 0;
	const crossAgentHashConflicts = 0;
	const successful: EmbeddingRepairKey[] = [];
	const readCurrentMemory = db.prepare(
		"SELECT content, content_hash, agent_id FROM memories WHERE id = ? AND is_deleted = 0",
	);
	const writeHash = db.prepare("UPDATE memories SET content_hash = ? WHERE id = ? AND content_hash IS NULL");
	const readEmbeddingByHash = db.prepare(
		"SELECT id, agent_id FROM embeddings WHERE content_hash = ? AND source_type='memory' AND source_id=? AND (agent_id=? OR agent_id IS NULL) LIMIT 1",
	);

	for (const { memory, vector } of results) {
		const current = readCurrentMemory.get(memory.id) as
			| { content: string; content_hash: string | null; agent_id: string | null }
			| null
			| undefined;
		if (current == null) {
			stale++;
			continue;
		}
		if (current.content !== memory.content || current.content_hash !== memory.contentHash) {
			stale++;
			continue;
		}
		if (
			!current.agent_id?.trim() ||
			normalizeRepairAgentId(current.agent_id) !== normalizeRepairAgentId(memory.agentId)
		) {
			stale++;
			continue;
		}

		const contentHash =
			typeof current.content_hash === "string" && current.content_hash.trim().length > 0
				? current.content_hash
				: normalizeAndHashContent(current.content).contentHash;
		const memoryAgentId = normalizeRepairAgentId(current.agent_id);
		if (current.content_hash == null) {
			writeHash.run(contentHash, memory.id);
		}
		const existing = readEmbeddingByHash.get(contentHash, memory.id, memoryAgentId) as { id: string } | undefined;
		if (existing) inheritEmbeddingCompartment(db, "embeddings", existing.id);

		const embId = existing?.id ?? crypto.randomUUID();
		const blob = vectorToBlob(vector);
		syncVecDeleteBySourceExceptHash(db, "memory", memory.id, contentHash);
		db.prepare(
			`DELETE FROM embeddings
				 WHERE source_type = 'memory' AND source_id = ?
				   AND content_hash <> ?`,
		).run(memory.id, contentHash);
		db.prepare(
			`INSERT INTO embeddings
					 (id, content_hash, vector, dimensions, source_type,
					  source_id, chunk_text, created_at, agent_id, compartment_id)
					 VALUES (?, ?, ?, ?, 'memory', ?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET
					   vector = excluded.vector,
					   dimensions = excluded.dimensions,
					   source_type = excluded.source_type,
					   chunk_text = excluded.chunk_text,
					   created_at = excluded.created_at,
					   compartment_id = excluded.compartment_id`,
		).run(
			embId,
			contentHash,
			blob,
			vector.length,
			memory.id,
			memory.content,
			now,
			memoryAgentId,
			evidenceCompartmentInTx(db, memoryAgentId, [{ kind: "memory", id: memory.id }]),
		);
		const actualRow = db
			.prepare(
				"SELECT id FROM embeddings WHERE content_hash = ? AND source_type='memory' AND source_id=? AND agent_id=?",
			)
			.get(contentHash, memory.id, memoryAgentId) as { id: string } | undefined;
		if (actualRow) {
			syncVecInsert(db, actualRow.id, vector);
			count++;
			successful.push({ id: memory.id, contentHash });
		}
	}

	return { count, stale, crossAgentHashConflicts, profileChanged: false, leaseLost: false, successful };
}

export async function reembedMissingMemories(
	accessor: DbAccessor,
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	embeddingFn: ReembedEmbeddingFunction,
	embeddingCfg: EmbeddingConfig,
	agentId: string,
	batchSize: number = DEFAULT_REEMBED_BATCH,
	dryRun = false,
	runToCompletion = false,
	operationId?: string,
	existingLease?: EmbeddingRepairLease,
	options?: ReembedOptions,
): Promise<RepairResult> {
	const action = "reembedMissingMemories";
	const normalizedAgentId = normalizeRepairAgentId(agentId);
	if (!Number.isFinite(batchSize) || batchSize <= 0 || !Number.isInteger(batchSize)) {
		return {
			action,
			outcome: { status: "invalid", field: "batchSize", reason: "must be a positive integer" },
			affected: 0,
			message: "batchSize must be a positive integer",
		};
	}
	const effectiveCooldownMs = cfg.repair.reembedCooldownMs;
	const gate = checkRepairGate(cfg, ctx, limiter, action, effectiveCooldownMs, cfg.repair.reembedHourlyBudget);

	if (!gate.allowed) {
		return {
			action,
			outcome: refusal(gate),
			affected: 0,
			message: gate.reason ?? "denied by policy gate",
		};
	}

	const normalizedBatchSize =
		Number.isFinite(batchSize) && batchSize > 0
			? Math.min(MAX_REEMBED_BATCH, Math.max(1, Math.floor(batchSize)))
			: DEFAULT_REEMBED_BATCH;
	const resolvedEmbeddingCfg = await accessor.withReadDbAsync(
		async (db) => resolveActiveEmbeddingConfig(db, embeddingCfg),
		{ siteToken: "db:repair.active-embedding-config.read" },
	);
	const resolvedProfileFingerprint = embeddingProfileFingerprint(resolvedEmbeddingCfg);

	if (dryRun) {
		const initialStats = await getEmbeddingGapStats(accessor, normalizedAgentId);
		return {
			action,
			outcome: COMPLETED,
			affected: 0,
			message: `dry run: ${Math.min(normalizedBatchSize, initialStats.unembedded)} memories in this batch, ${initialStats.unembedded} total unembedded`,
		};
	}

	const checkpointId = runToCompletion ? (operationId ?? `embedding-repair-${crypto.randomUUID()}`) : undefined;
	let checkpoint: EmbeddingRepairCheckpoint | null = null;
	if (checkpointId !== undefined) {
		checkpoint =
			operationId === undefined
				? await ensureEmbeddingRepairCheckpoint(
						accessor,
						checkpointId,
						normalizedAgentId,
						resolvedEmbeddingCfg.model,
						resolvedProfileFingerprint,
					)
				: await readEmbeddingRepairCheckpoint(accessor, checkpointId);
		if (checkpoint === null) {
			return {
				action,
				outcome: { status: "invalid", field: "operationId", reason: "not found" },
				affected: 0,
				message: `embedding repair operation ${checkpointId} was not found`,
			};
		}
		if (checkpoint.agentId !== normalizedAgentId || checkpoint.model !== resolvedEmbeddingCfg.model) {
			const mismatch = `embedding repair operation ${checkpointId} does not match the requested agent or model`;
			await updateEmbeddingRepairCheckpoint(accessor, checkpointId, {
				batches: 0,
				status: "failed",
				lastError: mismatch,
			});
			return {
				action,
				outcome: { status: "refused", kind: "conflict", reason: mismatch },
				affected: 0,
				message: mismatch,
			};
		}
		if (checkpoint.profileFingerprint === null) {
			checkpoint = await updateEmbeddingRepairCheckpoint(accessor, checkpointId, {
				batches: 0,
				profileFingerprint: resolvedProfileFingerprint,
			});
		} else if (checkpoint.profileFingerprint !== resolvedProfileFingerprint) {
			const mismatch = `embedding repair operation ${checkpointId} does not match the active embedding profile`;
			await updateEmbeddingRepairCheckpoint(accessor, checkpointId, {
				batches: 0,
				status: "failed",
				lastError: mismatch,
			});
			return {
				action,
				outcome: { status: "refused", kind: "conflict", reason: mismatch },
				affected: 0,
				message: mismatch,
			};
		}
		if (checkpoint.status === "complete") {
			return {
				action,
				outcome: COMPLETED,
				affected: checkpoint.written,
				message: `embedding repair operation ${checkpointId} is already complete`,
				details: { operationId: checkpointId, status: checkpoint.status, remaining: 0, batches: checkpoint.batches },
			};
		}
		if (checkpoint.status === "failed") {
			return {
				action,
				outcome: {
					status: "failed",
					code: "repair_failed",
					reason: checkpoint.lastError ?? `embedding repair operation ${checkpointId} failed`,
				},
				affected: checkpoint.written,
				message: checkpoint.lastError ?? `embedding repair operation ${checkpointId} failed`,
				details: { operationId: checkpointId, status: checkpoint.status, batches: checkpoint.batches },
			};
		}
	}

	const initialStats = await getEmbeddingGapStats(accessor, normalizedAgentId);
	if (initialStats.unembedded === 0) {
		if (checkpointId !== undefined) {
			checkpoint = await updateEmbeddingRepairCheckpoint(accessor, checkpointId, { batches: 0, status: "complete" });
		}
		return {
			action,
			outcome: COMPLETED,
			affected: 0,
			message: "no unembedded memories found",
			...(checkpointId === undefined
				? {}
				: {
						details: { operationId: checkpointId, status: "complete", remaining: 0, batches: checkpoint?.batches ?? 0 },
					}),
		};
	}

	const admission =
		existingLease === undefined
			? await acquireEmbeddingRepairLease(accessor, effectiveCooldownMs, cfg.repair.reembedHourlyBudget)
			: { allowed: true, lease: existingLease };
	if (!admission.allowed || admission.lease === undefined) {
		return {
			action,
			outcome: {
				status: "refused",
				kind: admission.kind ?? "conflict",
				reason: admission.reason ?? "embedding repair admission denied",
			},
			affected: 0,
			message: admission.reason ?? "embedding repair admission denied",
			...(checkpointId === undefined ? {} : { details: { operationId: checkpointId, status: "running" } }),
		};
	}

	const lease = admission.lease;
	let outcome: ReembedBatchOutcome | null = null;
	let thrown: unknown = null;
	try {
		outcome = await reembedMissingMemoriesBatch(
			accessor,
			embeddingFn,
			resolvedEmbeddingCfg,
			normalizedBatchSize,
			normalizedAgentId,
			lease,
			options,
		);
	} catch (error) {
		thrown = error;
	}

	let finishError: unknown = null;
	try {
		await finishEmbeddingRepairLease(accessor, lease, {
			successful: outcome?.successful ?? [],
			failed: outcome?.failedKeys ?? [],
			affected: outcome?.written ?? 0,
			agentId: normalizedAgentId,
			model: resolvedEmbeddingCfg.model,
			pollMs: cfg.embeddingTracker.pollMs,
			eligibility: outcome?.profileChanged === true ? false : (db) => isActiveEmbeddingConfig(db, resolvedEmbeddingCfg),
			...(thrown instanceof Error
				? { error: thrown.message }
				: outcome?.cancelled
					? { error: "embedding repair cancelled" }
					: outcome?.timedOut
						? { error: "embedding repair batch time budget exceeded" }
						: outcome?.byteLimitReached
							? { error: "embedding repair batch byte budget reached" }
							: {}),
		});
	} catch (error) {
		finishError = error;
	}

	if (thrown !== null || finishError !== null) {
		if (checkpointId !== undefined) {
			await updateEmbeddingRepairCheckpoint(accessor, checkpointId, {
				status: "failed",
				lastError:
					thrown instanceof Error
						? thrown.message
						: finishError instanceof Error
							? finishError.message
							: String(thrown ?? finishError),
			});
		}
		throw thrown ?? finishError;
	}

	if (outcome === null || outcome.selected === 0) {
		const remaining = (await getEmbeddingGapStats(accessor, normalizedAgentId)).unembedded;
		if (remaining > 0) {
			return {
				action,
				outcome: {
					status: "refused",
					kind: "cooldown",
					reason: "no eligible unembedded memories; persisted retry backoff is still active",
				},
				affected: 0,
				message: "no eligible unembedded memories; persisted retry backoff is still active",
				...(checkpointId === undefined ? {} : { details: { operationId: checkpointId, status: "running", remaining } }),
			};
		}
		if (checkpointId !== undefined) {
			checkpoint = await updateEmbeddingRepairCheckpoint(accessor, checkpointId, { batches: 0, status: "complete" });
		}
		return {
			action,
			outcome: COMPLETED,
			affected: 0,
			message: "no unembedded memories found",
			...(checkpointId === undefined
				? {}
				: {
						details: { operationId: checkpointId, status: "complete", remaining: 0, batches: checkpoint?.batches ?? 0 },
					}),
		};
	}

	const attempted = outcome.selected;
	const written = outcome.written;
	const failed = outcome.failed;
	const stale = outcome.stale;
	const crossAgentHashConflicts = outcome.crossAgentHashConflicts;
	const remaining = (await getEmbeddingGapStats(accessor, normalizedAgentId)).unembedded;
	const noProgress = written === 0;
	const operationStatus: "running" | "complete" | "failed" =
		outcome.leaseLost || outcome.profileChanged || crossAgentHashConflicts > 0 || (noProgress && stale > 0)
			? "failed"
			: remaining === 0
				? "complete"
				: "running";
	const conflictMessage =
		crossAgentHashConflicts > 0
			? `${crossAgentHashConflicts} selected memory(s) could not be persisted because their content hash is owned by another agent under the current global uniqueness constraint`
			: "";
	const progressMessage = outcome.leaseLost
		? "embedding repair lease was lost before persistence"
		: outcome.profileChanged
			? "embedding profile changed during provider work; skipped stale vectors"
			: outcome.cancelled
				? "embedding repair was cancelled before persistence"
				: outcome.timedOut
					? `embedding repair batch time budget exceeded after ${written} persisted memories`
					: outcome.byteLimitReached
						? `embedding repair batch byte budget reached after ${written} persisted memories`
						: written === 0
							? crossAgentHashConflicts > 0
								? conflictMessage
								: stale > 0
									? `re-embedded 0 of ${attempted} memories because ${stale} changed during provider work`
									: `embedding provider returned no vectors for ${attempted} memories`
							: failed > 0
								? `re-embedded ${written} of ${attempted} memories in one bounded batch (${failed} failed, ${remaining} still missing)`
								: `re-embedded ${written} of ${attempted} memories in one bounded batch (${remaining} still missing)`;
	const resultMessage = conflictMessage.length > 0 ? `${progressMessage}; ${conflictMessage}` : progressMessage;

	if (checkpointId !== undefined) {
		checkpoint = await updateEmbeddingRepairCheckpoint(accessor, checkpointId, {
			status: operationStatus,
			selected: attempted,
			written,
			failed,
			stale,
			crossAgentHashConflicts,
			lastError:
				operationStatus === "failed" || failed > 0 || outcome.cancelled || outcome.timedOut || outcome.byteLimitReached
					? resultMessage
					: null,
		});
	}

	if (written > 0) {
		await withRepairWriteTx(
			accessor,
			(db) => {
				writeRepairAudit(db, action, ctx, written, resultMessage);
			},
			"db:repair.reembed-missing.audit",
		);
		limiter.record(action);
	}

	logger.info("pipeline", "repair: re-embedded missing memories", {
		affected: written,
		attempted,
		failed,
		remaining,
		batches: 1,
		runToCompletion,
		operationId: checkpointId,
		actor: ctx.actor,
		reason: ctx.reason,
	});

	return {
		action,
		outcome:
			operationStatus === "failed" || crossAgentHashConflicts > 0 || failed > 0
				? { status: "failed", code: "repair_incomplete", reason: resultMessage }
				: outcome.cancelled || outcome.timedOut || outcome.byteLimitReached
					? { status: "partial", reason: resultMessage }
					: COMPLETED,
		affected: written,
		message:
			checkpointId === undefined ? resultMessage : `${resultMessage}; operation ${checkpointId} is ${operationStatus}`,
		details: {
			selected: attempted,
			failed,
			stale,
			crossAgentHashConflicts,
			...(outcome.cancelled ? { cancelled: true } : {}),
			...(outcome.timedOut ? { timedOut: true } : {}),
			...(outcome.byteLimitReached ? { byteLimitReached: true } : {}),
			...(outcome.leaseLost ? { leaseLost: true } : {}),
			...(checkpointId === undefined
				? {}
				: { operationId: checkpointId, status: operationStatus, remaining, batches: checkpoint?.batches ?? 1 }),
		},
	};
}

export async function reembedModelMigration(
	accessor: DbAccessor,
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	embeddingFn: (content: string, cfg: EmbeddingConfig) => Promise<number[] | null>,
	embeddingCfg: EmbeddingConfig,
	agentId: string,
	batchSize = DEFAULT_REEMBED_BATCH,
	dryRun = false,
	selection: { readonly all?: boolean; readonly cursor?: string } = {},
	readVecDimensions: (db: ReadDb) => number | null = readLiveVecDimensions,
): Promise<RepairResult> {
	const action = "reembedModelMigration";
	const all = selection.all === true;
	const gate = checkRepairGate(cfg, ctx, limiter, action, 0, cfg.repair.reembedHourlyBudget);
	if (!gate.allowed)
		return { action, outcome: refusal(gate), affected: 0, message: gate.reason ?? "denied by policy gate" };
	const size =
		Number.isFinite(batchSize) && batchSize > 0 ? Math.min(500, Math.floor(batchSize)) : DEFAULT_REEMBED_BATCH;
	const { rows, totalMatching, sources, liveVecDimensions } = await accessor.withReadDbAsync(
		async (db) => ({
			rows: listEmbeddingMigrationRows(
				db,
				embeddingCfg.model,
				embeddingCfg.dimensions,
				all,
				size,
				agentId,
				selection.cursor,
			),
			totalMatching: countEmbeddingMigrationRows(db, embeddingCfg.model, embeddingCfg.dimensions, all, agentId),
			sources: listEmbeddingMigrationSources(db, embeddingCfg.model, embeddingCfg.dimensions, all, agentId),
			liveVecDimensions: readVecDimensions(db),
		}),
		{ siteToken: "db:repair.embedding-migration-selection.read" },
	);
	const vecDimensionMismatch = liveVecDimensions !== null && liveVecDimensions !== embeddingCfg.dimensions;
	const details = {
		selected: totalMatching,
		selectedThisBatch: rows.length,
		agentId,
		sources: sources.map((source) => ({ ...source, provider: "not-recorded" })),
		target: { provider: embeddingCfg.provider, model: embeddingCfg.model, dimensions: embeddingCfg.dimensions },
		estimatedBatches: Math.ceil(totalMatching / size),
		vecDimensions: liveVecDimensions,
		vectorIndexRebuildRequired: sources.some(
			(source) => source.dimensions !== null && source.dimensions !== embeddingCfg.dimensions,
		),
	};
	if (dryRun)
		return {
			action,
			outcome: COMPLETED,
			affected: 0,
			message: `dry run: ${totalMatching} memories selected; ${rows.length} in the next batch`,
			totalMatching,
			details,
		};
	if (vecDimensionMismatch) {
		return {
			action,
			outcome: {
				status: "failed",
				code: "vector_dimension_mismatch",
				reason: "restart the daemon to resize the vector index",
			},
			affected: 0,
			message: `vector index is FLOAT[${liveVecDimensions}] but the configured target is FLOAT[${embeddingCfg.dimensions}]; restart the daemon to resize the vector index, then re-run the migration`,
			totalMatching,
			details,
		};
	}
	let written = 0;
	let failed = 0;
	let contentChanged = 0;
	let ownershipChanged = 0;
	let crossAgentConflict = 0;
	let profileChanged = false;
	for (const row of rows) {
		let vector: number[] | null;
		try {
			vector = await embeddingFn(row.content, embeddingCfg);
		} catch (error) {
			failed++;
			logger.warn("pipeline", "re-embed migration: embedding failed", {
				memoryId: row.id,
				error: error instanceof Error ? error.message : String(error),
			});
			continue;
		}
		if (!vector || vector.length !== embeddingCfg.dimensions) {
			failed++;
			continue;
		}
		try {
			const writeOutcome = await withRepairWriteTx(
				accessor,
				(
					db,
				): {
					wrote: boolean;
					profileChanged: boolean;
					contentChanged: boolean;
					ownershipChanged: boolean;
					crossAgentConflict: boolean;
				} => {
					if (!isActiveEmbeddingConfig(db, embeddingCfg))
						return {
							wrote: false,
							profileChanged: true,
							contentChanged: false,
							ownershipChanged: false,
							crossAgentConflict: false,
						};
					const current = db
						.prepare("SELECT content, content_hash, agent_id FROM memories WHERE id = ? AND is_deleted = 0")
						.get(row.id) as { content: string; content_hash: string | null; agent_id: string | null } | null;
					if (!current)
						return {
							wrote: false,
							profileChanged: false,
							contentChanged: false,
							ownershipChanged: false,
							crossAgentConflict: false,
						};
					if (current.content_hash !== row.contentHash || current.content !== row.content) {
						return {
							wrote: false,
							profileChanged: false,
							contentChanged: true,
							ownershipChanged: false,
							crossAgentConflict: false,
						};
					}
					if (
						!current.agent_id?.trim() ||
						normalizeRepairAgentId(current.agent_id) !== normalizeRepairAgentId(row.agentId)
					) {
						return {
							wrote: false,
							profileChanged: false,
							contentChanged: false,
							ownershipChanged: true,
							crossAgentConflict: false,
						};
					}
					const memoryAgentId = normalizeRepairAgentId(current.agent_id);
					const existing = db
						.prepare(
							"SELECT id FROM embeddings WHERE content_hash=? AND source_type='memory' AND source_id=? AND (agent_id=? OR agent_id IS NULL)",
						)
						.get(current.content_hash, row.id, memoryAgentId) as { id: string } | undefined;
					if (existing) inheritEmbeddingCompartment(db, "embeddings", existing.id);
					const id = existing?.id ?? crypto.randomUUID();
					db.prepare(
						`INSERT INTO embeddings (id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id, compartment_id) VALUES (?, ?, ?, ?, 'memory', ?, ?, datetime('now'), ?, ?) ON CONFLICT(id) DO UPDATE SET vector=excluded.vector, dimensions=excluded.dimensions, source_id=excluded.source_id, chunk_text=excluded.chunk_text, created_at=excluded.created_at, compartment_id=excluded.compartment_id`,
					).run(
						id,
						current.content_hash,
						vectorToBlob(vector),
						vector.length,
						row.id,
						row.content,
						memoryAgentId,
						evidenceCompartmentInTx(db, memoryAgentId, [{ kind: "memory", id: row.id }]),
					);
					const embedding = db
						.prepare(
							"SELECT id FROM embeddings WHERE content_hash = ? AND source_type='memory' AND source_id=? AND agent_id=?",
						)
						.get(current.content_hash, row.id, memoryAgentId) as { id: string } | undefined;
					if (!embedding)
						return {
							wrote: false,
							profileChanged: false,
							contentChanged: false,
							ownershipChanged: false,
							crossAgentConflict: false,
						};
					syncVecInsert(db, embedding.id, vector);
					db.prepare("UPDATE memories SET embedding_model = ? WHERE id = ?").run(embeddingCfg.model, row.id);
					return {
						wrote: true,
						profileChanged: false,
						contentChanged: false,
						ownershipChanged: false,
						crossAgentConflict: false,
					};
				},
				"db:repair.reembed-migration.write",
			);
			if (writeOutcome.profileChanged) {
				profileChanged = true;
				break;
			}
			if (writeOutcome.contentChanged) {
				contentChanged++;
				continue;
			}
			if (writeOutcome.ownershipChanged) {
				ownershipChanged++;
				continue;
			}
			if (writeOutcome.crossAgentConflict) {
				crossAgentConflict++;
				continue;
			}
			if (writeOutcome.wrote) written++;
		} catch (error) {
			failed++;
			logger.warn("pipeline", "re-embed migration: write failed", {
				memoryId: row.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	const message = `re-embedded ${written} of ${rows.length} selected memories${
		failed > 0 ? ` (${failed} failed)` : ""
	}${contentChanged > 0 ? ` (${contentChanged} changed during provider work)` : ""}${
		ownershipChanged > 0 ? ` (${ownershipChanged} ownership change(s) during provider work)` : ""
	}${crossAgentConflict > 0 ? ` (${crossAgentConflict} cross-agent hash conflict(s) skipped)` : ""}`;
	if (profileChanged) {
		return {
			action,
			outcome: { status: "skipped", reason: "embedding profile changed during provider work" },
			affected: written,
			message: "embedding profile changed during provider work; skipped stale migration vectors",
			totalMatching,
			details: { ...details, failed, contentChanged, ownershipChanged, crossAgentConflict },
		};
	}
	if (written > 0) {
		try {
			await withRepairWriteTx(
				accessor,
				(db) => writeRepairAudit(db, action, ctx, written, message),
				"db:repair.reembed-migration.audit",
			);
		} catch (error) {
			logger.warn("pipeline", "re-embed migration: audit write failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		limiter.record(action);
	}
	const clean = failed === 0 && contentChanged === 0 && ownershipChanged === 0 && crossAgentConflict === 0;
	return {
		action,
		outcome: clean ? COMPLETED : { status: "failed", code: "repair_incomplete", reason: message },
		affected: written,
		message,
		totalMatching,
		details: {
			...details,
			failed,
			contentChanged,
			ownershipChanged,
			crossAgentConflict,
			cursor: clean ? (rows.at(-1)?.id ?? selection.cursor ?? null) : (selection.cursor ?? null),
		},
	};
}
export async function cleanOrphanedEmbeddings(
	accessor: DbAccessor,
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	maxBatch = Number.MAX_SAFE_INTEGER,
	agentId?: string,
	options?: Omit<VectorRepairOptions, "agentId" | "batchSize">,
): Promise<VectorRepairResult> {
	const action = "cleanOrphanedEmbeddings";
	const gate = checkRepairGate(cfg, ctx, limiter, action, cfg.repair.requeueCooldownMs, cfg.repair.requeueHourlyBudget);

	if (!gate.allowed) {
		return {
			action,
			outcome: refusal(gate),
			affected: 0,
			message: gate.reason ?? "denied by policy gate",
			operation: "clean-orphans",
			agentId: normalizeRepairAgentId(agentId),
			checkpointId: "not-created",
			phase: "orphan-embeddings",
			status: "failed",
			cursor: null,
			processed: 0,
			skipped: 0,
			failed: 0,
			remaining: 0,
			remainingStatus: "none",
			batches: 0,
		};
	}

	const result = await runVectorRepair(accessor, ctx, "clean-orphans", {
		agentId: normalizeRepairAgentId(agentId),
		batchSize: maxBatch,
		...options,
	});
	if (result.outcome.status === "failed" && result.failed > 0 && options?.throwOnFailure !== false) {
		throw new Error("failed to reconcile vec_embeddings before orphan cleanup");
	}
	if (repairCompleted(result)) limiter.record(action);
	logger.info("pipeline", "repair: cleaned orphaned embeddings", {
		affected: result.affected,
		processed: result.processed,
		remaining: result.remaining,
		checkpointId: result.checkpointId,
		agentId: result.agentId,
		actor: ctx.actor,
		reason: ctx.reason,
	});
	return result;
}
export async function resyncVectorIndex(
	accessor: DbAccessor,
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	agentId = "default",
	options?: Omit<VectorRepairOptions, "agentId">,
): Promise<VectorRepairResult> {
	const action = "resyncVectorIndex";
	const gate = checkRepairGate(cfg, ctx, limiter, action, cfg.repair.reembedCooldownMs, cfg.repair.reembedHourlyBudget);

	if (!gate.allowed) {
		return {
			action,
			outcome: refusal(gate),
			affected: 0,
			message: gate.reason ?? "denied by policy gate",
			operation: "resync",
			agentId: normalizeRepairAgentId(agentId),
			checkpointId: "not-created",
			phase: "missing-vectors",
			status: "failed",
			cursor: null,
			processed: 0,
			skipped: 0,
			failed: 0,
			remaining: 0,
			remainingStatus: "none",
			batches: 0,
		};
	}

	const result = await runVectorRepair(accessor, ctx, "resync", {
		agentId: normalizeRepairAgentId(agentId),
		...options,
	});
	if (repairCompleted(result)) limiter.record(action);
	logger.info("pipeline", "repair: resynced vec index", {
		affected: result.affected,
		processed: result.processed,
		remaining: result.remaining,
		checkpointId: result.checkpointId,
		agentId: result.agentId,
		actor: ctx.actor,
		reason: ctx.reason,
	});
	return result;
}

export interface DedupStats {
	readonly exactClusters: number;
	readonly exactExcess: number;
	readonly totalActive: number;
}

const DEDUP_COLUMNS = `m.id, m.content, ${DEDUP_IDENTITY} AS identity, m.tags, m.importance,
	m.access_count, m.update_count, m.updated_at`;
const SEMANTIC_CANDIDATE_CAP = 100;
const SEMANTIC_BUDGET_MS = 10_000;
const SEMANTIC_QUERY_DEADLINE_MS = 5_000;
const SEMANTIC_WINDOW = 64;
const SEMANTIC_NEIGHBORS = 5;
const SEMANTIC_START: SemanticDedupCursorKey = { createdAt: "~", id: "~" };

export async function getDedupStats(accessor: DbAccessor, agentId: string): Promise<DedupStats> {
	return await accessor.withReadDbAsync(
		async (db) => {
			const row = db
				.prepare(
					`SELECT COUNT(*) AS clusters, COALESCE(SUM(excess), 0) AS excess_total
				 FROM (
					SELECT COUNT(*) - 1 AS excess
					FROM memories m
					WHERE m.is_deleted = 0 AND ${DEDUP_UNPROTECTED}
					  AND m.content_hash IS NOT NULL
					  AND ${DEDUP_AGENT}
					GROUP BY m.content_hash, ${DEDUP_IDENTITY}
					HAVING COUNT(*) > 1
				 )`,
				)
				.get(agentId) as { clusters: number; excess_total: number } | undefined;

			const totalRow = db
				.prepare(
					"SELECT COUNT(*) AS n FROM memories WHERE is_deleted = 0 AND COALESCE(NULLIF(agent_id, ''), 'default') = ?",
				)
				.get(agentId) as { n: number };

			return {
				exactClusters: row?.clusters ?? 0,
				exactExcess: row?.excess_total ?? 0,
				totalActive: totalRow.n,
			};
		},
		{ siteToken: "db:repair.dedup-stats.read" },
	);
}

interface DedupCandidate {
	readonly id: string;
	readonly content: string;
	readonly identity: string;
	readonly tags: string | null;
	readonly importance: number;
	readonly access_count: number;
	readonly update_count: number;
	readonly updated_at: string;
}

export interface DedupResult extends RepairResult {
	readonly clusters: number;
}

function scoreDedupCandidate(c: DedupCandidate): number {
	let s = c.importance * 3;
	s += Math.min(c.access_count, 50) / 50;
	s += Math.min(c.update_count, 20) / 20;
	const updatedMs = new Date(c.updated_at).getTime();
	s += updatedMs / 1e15;
	return s;
}

function mergeTags(existing: string | null, incoming: string | null): string | null {
	const a = existing
		? existing
				.split(",")
				.map((t) => t.trim())
				.filter(Boolean)
		: [];
	const b = incoming
		? incoming
				.split(",")
				.map((t) => t.trim())
				.filter(Boolean)
		: [];
	const merged = [...new Set([...a, ...b])];
	return merged.length > 0 ? merged.join(",") : null;
}

function processCluster(
	db: WriteDb,
	candidates: readonly DedupCandidate[],
	ctx: RepairContext,
	duplicates: (loser: DedupCandidate, keeper: DedupCandidate) => boolean = () => true,
): { keeperId: string; removed: number } | null {
	if (candidates.length < 2) return null;
	let bestIdx = 0;
	let bestScore = Number.NEGATIVE_INFINITY;
	for (let i = 0; i < candidates.length; i++) {
		const score = scoreDedupCandidate(candidates[i]);
		if (score > bestScore) {
			bestScore = score;
			bestIdx = i;
		}
	}

	const keeper = candidates[bestIdx];
	const losers = candidates.filter((candidate, i) => i !== bestIdx && duplicates(candidate, keeper));
	if (losers.length === 0) return null;
	const now = new Date().toISOString();
	let mergedTags = keeper.tags;
	for (const loser of losers) {
		mergedTags = mergeTags(mergedTags, loser.tags);
	}

	if (mergedTags !== keeper.tags) {
		db.prepare("UPDATE memories SET tags = ?, updated_at = ? WHERE id = ?").run(mergedTags, now, keeper.id);
	}
	insertHistoryEvent(db, {
		memoryId: keeper.id,
		event: "merged",
		oldContent: null,
		newContent: null,
		changedBy: ctx.actor,
		reason: `dedup: merged ${losers.length} duplicate(s)`,
		metadata: JSON.stringify({
			mergedFrom: losers.map((l) => l.id),
			mergedTags,
			identity: keeper.identity,
		}),
		createdAt: now,
		actorType: ctx.actorType,
		requestId: ctx.requestId,
	});
	for (const loser of losers) {
		db.prepare("UPDATE memories SET is_deleted = 1, deleted_at = ?, updated_at = ? WHERE id = ?").run(
			now,
			now,
			loser.id,
		);

		insertHistoryEvent(db, {
			memoryId: loser.id,
			event: "deleted",
			oldContent: loser.content,
			newContent: null,
			changedBy: ctx.actor,
			reason: "dedup: duplicate",
			metadata: JSON.stringify({ duplicateOf: keeper.id, identity: keeper.identity }),
			createdAt: now,
			actorType: ctx.actorType,
			requestId: ctx.requestId,
		});
	}

	return { keeperId: keeper.id, removed: losers.length };
}

export async function deduplicateMemories(
	accessor: DbAccessor,
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	options: {
		readonly agentId: string;
		readonly batchSize?: number;
		readonly semanticThreshold?: number;
		readonly dryRun?: boolean;
		readonly semanticEnabled?: boolean;
		readonly semanticBudgetMs?: number;
		readonly cursor?: SemanticDedupCursorKey;
	},
): Promise<DedupResult> {
	const action = "deduplicateMemories";
	const semanticEnabled = options.semanticEnabled ?? false;
	const maintenance = semanticEnabled ? getDbOwnerMaintenance() : null;
	if (semanticEnabled && !maintenance) {
		const reason = "DB owner maintenance is unavailable";
		return {
			action,
			outcome: { status: "unavailable", reason, retryAfterMs: 1000 },
			affected: 0,
			clusters: 0,
			message: reason,
		};
	}
	const threshold = options.semanticThreshold ?? cfg.repair.dedupSemanticThreshold;
	const search = async (maxClusters: number): Promise<SemanticSearch | undefined> =>
		maintenance
			? await findSemanticDuplicates(
					maintenance.owner,
					options.agentId,
					threshold,
					maxClusters,
					options.semanticBudgetMs ?? SEMANTIC_BUDGET_MS,
					options.cursor ?? SEMANTIC_START,
				)
			: undefined;
	const gate = checkRepairGate(cfg, ctx, limiter, action, cfg.repair.dedupCooldownMs, cfg.repair.dedupHourlyBudget);

	if (!gate.allowed) {
		return {
			action,
			outcome: refusal(gate),
			affected: 0,
			clusters: 0,
			message: gate.reason ?? "denied by policy gate",
		};
	}

	const batchSize = options.batchSize ?? cfg.repair.dedupBatchSize;
	const dryRun = options.dryRun ?? false;
	const hashClusters = await accessor.withReadDbAsync(
		async (db) => {
			return db
				.prepare(
					`SELECT m.content_hash, ${DEDUP_IDENTITY} AS identity, COUNT(*) AS cnt
				 FROM memories m
				 WHERE m.is_deleted = 0 AND ${DEDUP_UNPROTECTED}
				   AND m.content_hash IS NOT NULL
				   AND ${DEDUP_AGENT}
				 GROUP BY m.content_hash, identity
				 HAVING COUNT(*) > 1
				 ORDER BY cnt DESC
				 LIMIT ?`,
				)
				.all<{ content_hash: string; identity: string; cnt: number }>(options.agentId, batchSize);
		},
		{ siteToken: "db:repair.exact-duplicate-candidates.read" },
	);

	if (dryRun) {
		const totalExcess = hashClusters.reduce((sum, c) => sum + c.cnt - 1, 0);
		const semantic = await search(batchSize);
		const semanticClusterCount = semantic?.clusters.length ?? 0;
		const outcome = semanticOutcome(semantic);
		if (outcome.status !== "unavailable") limiter.record(action);
		const parts = [`${hashClusters.length} exact cluster(s), ${totalExcess} excess duplicate(s)`];
		if (semantic) {
			parts.push(`${semanticClusterCount} semantic cluster(s)${semanticStopNote(semantic)}`);
		}
		return {
			action,
			outcome,
			affected: 0,
			clusters: hashClusters.length + semanticClusterCount,
			message: `dry run: ${parts.join(", ")}`,
			...semanticDetails(semantic),
		};
	}

	let totalRemoved = 0;
	let totalClusters = 0;
	let writeFailure: OperationOutcome | undefined;
	const stopAtFailedWrite = (error: unknown): null => {
		const failed = "a deduplication write failed";
		logger.error("pipeline", failed, error instanceof Error ? error : new Error(String(error)), { action });
		writeFailure = isDbOwnerUnavailable(error)
			? { status: "unavailable", reason: "a deduplication write did not finish", retryAfterMs: 1000 }
			: { status: "failed", code: "agent_repair_failed", reason: failed };
		return null;
	};
	for (const cluster of hashClusters) {
		const removed = await withRepairWriteTx(
			accessor,
			(db) => {
				const candidates = db
					.prepare(
						`SELECT ${DEDUP_COLUMNS} FROM memories m
					 WHERE m.content_hash = ? AND ${DEDUP_MEMBER} AND ${DEDUP_UNPROTECTED}`,
					)
					.all<DedupCandidate>(cluster.content_hash, options.agentId, cluster.identity);

				const result = processCluster(db, candidates, ctx);
				return result?.removed ?? 0;
			},
			"db:repair.deduplicate.exact.write",
		).catch(stopAtFailedWrite);

		if (removed === null) break;
		if (removed > 0) {
			totalRemoved += removed;
			totalClusters++;
		}
	}
	let semantic: SemanticSearch | undefined;
	if (semanticEnabled && hashClusters.length > 0) {
		semantic = {
			clusters: [],
			examined: 0,
			failure: null,
			comparing: null,
			stoppedEarly: true,
			cursor: options.cursor ?? SEMANTIC_START,
		};
	} else if (semanticEnabled) {
		semantic = await search(batchSize);

		for (const cluster of semantic?.clusters ?? []) {
			const removed = await withRepairWriteTx(
				accessor,
				(db) => {
					const unchanged = db.prepare(semanticUnchangedSql(DEDUP_COLUMNS, activeVectorProjectionTable(db)));
					const [seed, ...neighbors] = cluster.members;
					const reread = (member: SemanticMember, reference: SemanticMember): DedupCandidate[] =>
						unchanged.all<DedupCandidate>(
							member.id,
							options.agentId,
							cluster.identity,
							member.content,
							reference.embeddingId,
							member.embeddingId,
							threshold,
						);
					const [current] = reread(seed, seed);
					if (!current) return 0;
					const candidates = [current, ...neighbors.flatMap((neighbor) => reread(neighbor, seed))];
					const members = new Map(cluster.members.map((member) => [member.id, member]));
					const matchesKeeper = (loser: DedupCandidate, keeper: DedupCandidate): boolean => {
						const member = members.get(loser.id);
						const reference = members.get(keeper.id);
						return member !== undefined && reference !== undefined && reread(member, reference).length > 0;
					};

					const result = processCluster(db, candidates, ctx, matchesKeeper);
					return result?.removed ?? 0;
				},
				"db:repair.deduplicate.semantic.write",
			).catch(stopAtFailedWrite);

			if (removed === null) {
				if (semantic) semantic = { ...semantic, stoppedEarly: true, cursor: options.cursor ?? SEMANTIC_START };
				break;
			}
			if (removed > 0) {
				totalRemoved += removed;
				totalClusters++;
			}
		}
	}

	const outcome = writeFailure ?? semanticOutcome(semantic);
	if (outcome.status !== "unavailable" || totalRemoved > 0) limiter.record(action);
	const stopNote = semantic ? semanticStopNote(semantic) : "";
	const msg = `deduplicated ${totalRemoved} memory/memories across ${totalClusters} cluster(s)${stopNote}`;

	logger.info("pipeline", "repair: deduplication complete", {
		affected: totalRemoved,
		clusters: totalClusters,
		semanticEnabled,
		actor: ctx.actor,
		reason: ctx.reason,
	});

	return {
		action,
		outcome,
		affected: totalRemoved,
		clusters: totalClusters,
		message: msg,
		...semanticDetails(semantic),
	};
}

interface SemanticMember {
	readonly id: string;
	readonly content: string;
	readonly embeddingId: string;
}

interface SemanticCandidate extends SemanticMember {
	readonly identity: string;
	readonly createdAt: string;
}

interface SemanticCluster {
	readonly identity: string;
	readonly members: readonly [SemanticMember, ...SemanticMember[]];
}

interface SemanticSearch {
	readonly clusters: readonly SemanticCluster[];
	readonly examined: number;
	readonly failure: DbOwnerError | null;
	readonly comparing: string | null;
	readonly stoppedEarly: boolean;
	readonly cursor: SemanticDedupCursorKey | null;
}

function semanticStopNote(search: SemanticSearch): string {
	const timedOut = search.comparing ? `; comparing ${search.comparing} timed out` : "";
	return search.stoppedEarly ? ` (semantic search stopped early after ${search.examined} candidate(s)${timedOut})` : "";
}

function semanticOutcome(search: SemanticSearch | undefined): OperationOutcome {
	if (!search?.failure) return COMPLETED;
	const timedOut = search.comparing
		? `memory ${search.comparing} timed out and was not compared`
		: search.cursor
			? "the similarity search timed out"
			: "the similarity search timed out before it could start";
	return repairErrorOutcome(search.failure, timedOut, "the similarity search failed");
}

function repairErrorOutcome(error: unknown, timedOut: string, failed: string): OperationOutcome {
	if (error instanceof DbOwnerDeadlineError) return { status: "partial", reason: timedOut };
	if (isDbOwnerUnavailable(error))
		return { status: "unavailable", reason: "DB owner is unavailable", retryAfterMs: 1000 };
	return { status: "failed", code: "agent_repair_failed", reason: failed };
}

function semanticDetails(search: SemanticSearch | undefined): Pick<RepairResult, "details"> {
	if (!search) return {};
	return {
		details: {
			semanticExamined: search.examined,
			semanticStoppedEarly: search.stoppedEarly,
			cursor: search.cursor,
		},
	};
}

type QueryBudget = () => { readonly deadlineMs: number };

async function semanticVectorTable(owner: DbOwnerClient, budget: QueryBudget): Promise<string> {
	const present = await ownerQueryOne<{ readonly name: string }>(
		owner,
		"repair.semantic-duplicates.schema",
		EMBEDDING_INDEX_STATE_TABLE_SQL,
		[],
		budget(),
	);
	const state = present
		? await ownerQueryOne<{ readonly active_profile_json?: unknown }>(
				owner,
				"repair.semantic-duplicates.projection",
				ACTIVE_EMBEDDING_PROFILE_SQL,
				[],
				budget(),
			)
		: undefined;
	return activeVectorProjectionTable({ prepare: () => ({ get: () => state }) });
}

interface SemanticHit {
	readonly id: string | null;
	readonly embeddingId: string | null;
	readonly content: string | null;
	readonly distance: number;
}

async function findSemanticNeighbors(
	owner: DbOwnerClient,
	table: string,
	agentId: string,
	seed: SemanticCandidate,
	threshold: number,
	budget: QueryBudget,
): Promise<readonly SemanticMember[]> {
	const qualifying = (hits: readonly SemanticHit[]): readonly SemanticMember[] =>
		hits
			.flatMap(({ id, embeddingId, content, distance }) =>
				id !== null && embeddingId !== null && content !== null && id !== seed.id && 1 - distance >= threshold
					? [{ id, embeddingId, content }]
					: [],
			)
			.slice(0, SEMANTIC_NEIGHBORS);
	const window = await ownerQueryAll<SemanticHit>(
		owner,
		"repair.semantic-duplicates.window",
		semanticWindowSql(table),
		[seed.embeddingId, SEMANTIC_WINDOW, agentId, seed.identity],
		budget(),
	);
	const near = qualifying(window);
	const farthest = window.at(-1);
	const crowded = window.length === SEMANTIC_WINDOW && farthest !== undefined && 1 - farthest.distance >= threshold;
	if (near.length === SEMANTIC_NEIGHBORS || !crowded) return near;

	return qualifying(
		await ownerQueryAll<SemanticHit>(
			owner,
			"repair.semantic-duplicates.identity-neighbors",
			semanticIdentityNeighborsSql(table),
			[seed.embeddingId, SEMANTIC_NEIGHBORS + 1, agentId, seed.identity],
			budget(),
		),
	);
}

async function findSemanticDuplicates(
	owner: DbOwnerClient,
	agentId: string,
	threshold: number,
	maxClusters: number,
	budgetMs: number,
	after: SemanticDedupCursorKey,
): Promise<SemanticSearch> {
	const clusters: SemanticCluster[] = [];
	const seen = new Set<string>();
	const deadlineAt = Date.now() + budgetMs;
	const budget: QueryBudget = () => {
		const left = deadlineAt - Date.now();
		if (left <= 0) throw new DbOwnerDeadlineError("repair.semantic-duplicates");
		return { deadlineMs: Math.min(SEMANTIC_QUERY_DEADLINE_MS, left) };
	};
	let examined = 0;
	let comparing: SemanticCandidate | null = null;
	let failure: DbOwnerError | null = null;
	let stoppedEarly = false;
	let position = after;

	try {
		const table = await semanticVectorTable(owner, budget);
		const candidates = await ownerQueryAll<SemanticCandidate>(
			owner,
			"repair.semantic-duplicates.candidates",
			semanticCandidatesSql(table),
			[agentId, after.createdAt, after.createdAt, after.id, SEMANTIC_CANDIDATE_CAP + 1],
			budget(),
		);

		stoppedEarly = candidates.length > SEMANTIC_CANDIDATE_CAP;
		for (const candidate of candidates.slice(0, SEMANTIC_CANDIDATE_CAP)) {
			const fresh = !seen.has(candidate.id);
			if (fresh && clusters.length >= maxClusters) {
				stoppedEarly = true;
				break;
			}
			if (fresh) {
				budget();
				comparing = candidate;
				const found = await findSemanticNeighbors(owner, table, agentId, candidate, threshold, budget);
				const neighbors = found.filter(({ id }) => !seen.has(id));
				comparing = null;
				examined++;
				if (neighbors.length > 0) {
					const members = [candidate, ...neighbors] as const;
					for (const member of members) seen.add(member.id);
					clusters.push({ identity: candidate.identity, members });
				}
			}
			position = { createdAt: candidate.createdAt, id: candidate.id };
		}
	} catch (error) {
		if (!isDbOwnerUnavailable(error)) throw error;
		failure = error;
		stoppedEarly = true;
		if (!(error instanceof DbOwnerDeadlineError)) {
			return { clusters: [], examined, failure, comparing: null, stoppedEarly, cursor: null };
		}
		if (comparing && examined === 0) position = { createdAt: comparing.createdAt, id: comparing.id };
	}

	const cursor = stoppedEarly && position !== after ? position : null;
	return { clusters, examined, failure, comparing: comparing?.id ?? null, stoppedEarly, cursor };
}
export function combineRepairResults(action: string, results: readonly RepairResult[]): RepairResult {
	return {
		action,
		outcome: results.find((result) => !repairCompleted(result))?.outcome ?? COMPLETED,
		affected: results.reduce((total, result) => total + result.affected, 0),
		message: results.map((result) => result.message).join("; "),
		details: { agents: results.length },
	};
}

export async function repairAgents(
	action: string,
	allRequested: boolean,
	agents: readonly string[],
	run: (agentId: string) => Promise<RepairResult>,
): Promise<RepairResult> {
	const results: RepairResult[] = [];
	for (const [index, agentId] of agents.entries()) {
		let thrown = false;
		let result: RepairResult;
		try {
			result = await run(agentId);
		} catch (error) {
			if (!allRequested) throw error;
			const message = `repair failed for agent ${agentId}`;
			logger.error("pipeline", message, error instanceof Error ? error : new Error(String(error)), { action });
			thrown = true;
			const outcome = repairErrorOutcome(error, `repair for agent ${agentId} timed out`, message);
			result = { action, outcome, affected: 0, message };
		}
		if (!allRequested) return result;
		results.push(result);
		if (thrown || result.outcome.status === "failed" || result.outcome.status === "unavailable") {
			return {
				...combineRepairResults(action, results),
				outcome: result.outcome,
				details: { agents: agents.length, failedAgent: agentId, agentsNotReached: agents.slice(index + 1) },
			};
		}
	}
	const [only] = results;
	return results.length === 1 && only ? only : combineRepairResults(action, results);
}

export async function pruneChunkGroupEntities(
	accessor: DbAccessor,
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	options: { readonly agentId: string; readonly batchSize?: number; readonly dryRun?: boolean },
): Promise<RepairResult> {
	const action = "pruneChunkGroupEntities";
	const gate = checkRepairGate(cfg, ctx, limiter, action, 60_000, 5);
	if (!gate.allowed) {
		return { action, outcome: refusal(gate), affected: 0, message: gate.reason ?? "denied by policy gate" };
	}

	const batchSize = options.batchSize ?? 500;

	const total = await accessor.withReadDbAsync(
		async (db) =>
			(
				db
					.prepare(
						"SELECT COUNT(*) as n FROM entities WHERE entity_type = 'chunk_group' AND agent_id = ? AND COALESCE(pinned, 0) = 0",
					)
					.get(options.agentId) as { n: number }
			).n,
		{ siteToken: "db:repair.chunk-group-count.read" },
	);

	if (options.dryRun) {
		return {
			action,
			outcome: COMPLETED,
			affected: total,
			message: `dry-run: would delete ${total} chunk_group entities`,
		};
	}

	const affected = await withRepairWriteTx(
		accessor,
		(db) => {
			const ids = db
				.prepare(
					"SELECT id FROM entities WHERE entity_type = 'chunk_group' AND agent_id = ? AND COALESCE(pinned, 0) = 0 LIMIT ?",
				)
				.all(options.agentId, batchSize) as { id: string }[];
			if (ids.length === 0) return 0;
			const placeholders = ids.map(() => "?").join(",");
			db.prepare(`DELETE FROM entities WHERE id IN (${placeholders})`).run(...ids.map((r) => r.id));
			writeRepairAudit(db, action, ctx, ids.length, `deleted ${ids.length} chunk_group entities`);
			return ids.length;
		},
		"db:repair.prune-chunk-groups.write",
	);

	limiter.record(action);
	logger.info("pipeline", "repair: pruned chunk_group entities", { affected, actor: ctx.actor });
	return { action, outcome: COMPLETED, affected, message: `deleted ${affected} chunk_group entities` };
}
export async function pruneSingletonExtractedEntities(
	accessor: DbAccessor,
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	options: {
		readonly agentId: string;
		readonly batchSize?: number;
		readonly dryRun?: boolean;
		readonly maxMentions?: number;
	},
): Promise<RepairResult> {
	const action = "pruneSingletonExtractedEntities";
	const gate = checkRepairGate(cfg, ctx, limiter, action, 60_000, 10);
	if (!gate.allowed) {
		return { action, outcome: refusal(gate), affected: 0, message: gate.reason ?? "denied by policy gate" };
	}

	const batchSize = options.batchSize ?? 200;
	const maxMentions = options.maxMentions ?? 1;

	const candidates = await accessor.withReadDbAsync(
		async (db) =>
			db
				.prepare(
					`SELECT e.id FROM entities e
				 WHERE e.entity_type = 'extracted'
				   AND e.agent_id = ?
				   AND COALESCE(e.pinned, 0) = 0
				   AND e.mentions <= ?
				   AND NOT EXISTS (SELECT 1 FROM entity_aspects WHERE entity_id = e.id LIMIT 1)
				   AND NOT EXISTS (
				     -- Entity has no attributes connected via aspects (non-null aspect_id path)
				     SELECT 1 FROM entity_attributes ea
				     JOIN entity_aspects asp ON asp.id = ea.aspect_id
				     WHERE asp.entity_id = e.id LIMIT 1
				   )
				   AND NOT EXISTS (
				     -- Entity has no stub attributes (aspect_id IS NULL)
				     SELECT 1 FROM entity_attributes ea
				     WHERE ea.aspect_id IS NULL
				       AND ea.memory_id IN (
				         SELECT memory_id FROM memory_entity_mentions WHERE entity_id = e.id
				       )
				     LIMIT 1
				   )
				 LIMIT ?`,
				)
				.all(options.agentId, maxMentions, batchSize) as { id: string }[],
		{ siteToken: "db:repair.singleton-entity-candidates.read" },
	);

	if (options.dryRun) {
		return {
			action,
			outcome: COMPLETED,
			affected: candidates.length,
			message: `dry-run: would delete ${candidates.length} singleton extracted entities`,
		};
	}

	if (candidates.length === 0) {
		return { action, outcome: COMPLETED, affected: 0, message: "no singleton extracted entities found" };
	}

	const affected = await withRepairWriteTx(
		accessor,
		(db) => {
			const ids = candidates.map((r) => r.id);
			const placeholders = ids.map(() => "?").join(",");
			db.prepare(`DELETE FROM memory_entity_mentions WHERE entity_id IN (${placeholders})`).run(...ids);
			db.prepare(
				`DELETE FROM relations WHERE source_entity_id IN (${placeholders}) OR target_entity_id IN (${placeholders})`,
			).run(...ids, ...ids);
			db.prepare(`DELETE FROM entities WHERE id IN (${placeholders})`).run(...ids);
			writeRepairAudit(db, action, ctx, ids.length, `deleted ${ids.length} singleton extracted entities`);
			return ids.length;
		},
		"db:repair.prune-singleton-entities.write",
	);

	limiter.record(action);
	logger.info("pipeline", "repair: pruned singleton extracted entities", {
		affected,
		actor: ctx.actor,
	});
	return {
		action,
		outcome: COMPLETED,
		affected,
		message: `deleted ${affected} singleton extracted entities`,
	};
}

interface GenericEntityCandidate {
	readonly id: string;
	readonly name: string;
	readonly entity_type: string;
	readonly updated_at: string;
	reason?: string;
}

export interface GenericEntityCursor {
	readonly updatedAt: string;
	readonly id: string;
	readonly agentId?: string;
	readonly scanGeneration?: number;
}

export interface PruneGenericEntitiesOptions {
	readonly batchSize?: number;
	readonly candidateLimit?: number;
	readonly inspectionLimit?: number;
	readonly dryRun?: boolean;
	readonly agentId: string;
	readonly cursor?: GenericEntityCursor;
	readonly deadlineAt?: number;
	readonly signal?: AbortSignal;
}

export const GENERIC_ENTITY_DEFAULT_INSPECTION_LIMIT = 1_000;
export const GENERIC_ENTITY_MAX_INSPECTION_LIMIT = 5_000;
const GENERIC_ENTITY_MAX_SCAN_DURATION_MS = 5_000;
const GENERIC_ENTITY_MAX_CANDIDATE_LIMIT = 500;
const GENERIC_ENTITY_SCAN_PAGE_SIZE = 100;

type GenericEntityStopReason =
	| "candidate_limit"
	| "inspection_limit"
	| "deadline"
	| "cancelled"
	| "pressure"
	| "changed";

function normalizeGenericEntityCursor(value: unknown): GenericEntityCursor | null | undefined {
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const cursor = value as {
		updatedAt?: unknown;
		updated_at?: unknown;
		id?: unknown;
		agentId?: unknown;
		scanGeneration?: unknown;
	};
	const updatedAt = typeof cursor.updatedAt === "string" ? cursor.updatedAt : cursor.updated_at;
	if (
		typeof updatedAt !== "string" ||
		updatedAt.length === 0 ||
		typeof cursor.id !== "string" ||
		cursor.id.length === 0 ||
		(typeof cursor.agentId !== "undefined" && (typeof cursor.agentId !== "string" || cursor.agentId.length === 0)) ||
		(typeof cursor.scanGeneration !== "undefined" &&
			(typeof cursor.scanGeneration !== "number" ||
				!Number.isSafeInteger(cursor.scanGeneration) ||
				cursor.scanGeneration < 0)) ||
		(cursor.agentId === undefined) !== (cursor.scanGeneration === undefined)
	) {
		return null;
	}
	return {
		updatedAt,
		id: cursor.id,
		agentId: cursor.agentId,
		scanGeneration: cursor.scanGeneration,
	};
}

function readGenericEntityPruneScanGeneration(db: ReadDb | WriteDb): number {
	const row = db.prepare("SELECT generation FROM generic_entity_prune_scan_state WHERE id = 1").get();
	const generation = row?.generation;
	if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) {
		throw new Error("generic entity prune scan generation is unavailable");
	}
	return generation;
}

function genericEntityScanDetails(
	candidateLimit: number,
	inspectionLimit: number,
	inspected: number,
	matched: number,
	cursor: Pick<GenericEntityCursor, "updatedAt" | "id"> | undefined,
	agentId: string,
	scanGeneration: number | undefined,
	complete: boolean,
	stopReason: GenericEntityStopReason | undefined,
): Readonly<Record<string, unknown>> {
	return {
		status: complete ? "complete" : "partial",
		complete,
		candidateLimit,
		inspectionLimit,
		inspected,
		matched,
		remaining: complete ? 0 : "unknown",
		cursor: cursor === undefined || scanGeneration === undefined ? null : { ...cursor, agentId, scanGeneration },
		...(complete || stopReason === undefined ? {} : { reason: stopReason }),
	};
}

function deleteEntityGraphRows(db: WriteDb, ids: readonly string[]): void {
	if (ids.length === 0) return;
	const placeholders = ids.map(() => "?").join(",");
	const aspectIds = db
		.prepare(`SELECT id FROM entity_aspects WHERE entity_id IN (${placeholders})`)
		.all(...ids) as Array<{ id: string }>;
	if (aspectIds.length > 0) {
		const aspectPlaceholders = aspectIds.map(() => "?").join(",");
		db.prepare(`DELETE FROM entity_attributes WHERE aspect_id IN (${aspectPlaceholders})`).run(
			...aspectIds.map((row) => row.id),
		);
	}
	db.prepare(`DELETE FROM memory_entity_mentions WHERE entity_id IN (${placeholders})`).run(...ids);
	db.prepare(
		`DELETE FROM relations WHERE source_entity_id IN (${placeholders}) OR target_entity_id IN (${placeholders})`,
	).run(...ids, ...ids);
	db.prepare(
		`DELETE FROM entity_dependencies WHERE source_entity_id IN (${placeholders}) OR target_entity_id IN (${placeholders})`,
	).run(...ids, ...ids);
	db.prepare(`DELETE FROM entity_retrieval_stats WHERE entity_id IN (${placeholders})`).run(...ids);
	db.prepare(
		`DELETE FROM entity_cooccurrence WHERE source_entity_id IN (${placeholders}) OR target_entity_id IN (${placeholders})`,
	).run(...ids, ...ids);
	db.prepare(`DELETE FROM entity_aspects WHERE entity_id IN (${placeholders})`).run(...ids);
	db.prepare(`DELETE FROM entities WHERE id IN (${placeholders})`).run(...ids);
}
export async function pruneGenericEntities(
	accessor: DbAccessor,
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	options: PruneGenericEntitiesOptions,
): Promise<RepairResult> {
	const action = "pruneGenericEntities";
	const gate = checkRepairGate(cfg, ctx, limiter, action, 60_000, 10);
	if (!gate.allowed) {
		return { action, outcome: refusal(gate), affected: 0, message: gate.reason ?? "denied by policy gate" };
	}

	const candidateLimitInput = options?.candidateLimit ?? options?.batchSize ?? 100;
	const candidateLimit = Number.isFinite(candidateLimitInput)
		? Math.max(1, Math.min(Math.floor(candidateLimitInput), GENERIC_ENTITY_MAX_CANDIDATE_LIMIT))
		: 100;
	const defaultInspectionLimit = Math.min(
		GENERIC_ENTITY_MAX_INSPECTION_LIMIT,
		Math.max(GENERIC_ENTITY_DEFAULT_INSPECTION_LIMIT, candidateLimit * 10),
	);
	const inspectionLimitInput = options?.inspectionLimit ?? defaultInspectionLimit;
	const inspectionLimit = Number.isFinite(inspectionLimitInput)
		? Math.max(1, Math.min(Math.floor(inspectionLimitInput), GENERIC_ENTITY_MAX_INSPECTION_LIMIT))
		: defaultInspectionLimit;
	const agentId = options.agentId;
	const scanStartedAt = performance.now();
	const defaultDeadlineAt = scanStartedAt + GENERIC_ENTITY_MAX_SCAN_DURATION_MS;
	const deadlineAt =
		typeof options?.deadlineAt === "number" && Number.isFinite(options.deadlineAt)
			? Math.min(options.deadlineAt, defaultDeadlineAt)
			: defaultDeadlineAt;
	const normalizedCursor = normalizeGenericEntityCursor(options?.cursor);
	if (normalizedCursor === null) {
		return {
			action,
			outcome: { status: "invalid", field: "cursor", reason: "must include non-empty updatedAt and id strings" },
			affected: 0,
			message: "cursor must include non-empty updatedAt and id strings",
		};
	}

	const candidates: GenericEntityCandidate[] = [];
	let cursor: Pick<GenericEntityCursor, "updatedAt" | "id"> | undefined = normalizedCursor;
	let scanGeneration = normalizedCursor?.scanGeneration;
	if (normalizedCursor && (normalizedCursor.agentId !== agentId || normalizedCursor.scanGeneration === undefined)) {
		cursor = undefined;
	}
	let inspected = 0;
	let matched = 0;
	let complete = false;
	let stopReason: GenericEntityStopReason | undefined;
	const yieldBetweenPages = yieldEvery(1);

	while (inspected < inspectionLimit && candidates.length < candidateLimit && !complete) {
		if (options?.signal?.aborted) {
			stopReason = "cancelled";
			break;
		}
		if (isSystemPressureHigh()) {
			stopReason = "pressure";
			break;
		}
		if (performance.now() >= deadlineAt) {
			stopReason = "deadline";
			break;
		}

		const pageLimit = Math.min(GENERIC_ENTITY_SCAN_PAGE_SIZE, inspectionLimit - inspected);
		let page: {
			readonly rows: GenericEntityCandidate[];
			readonly generationBefore: number;
			readonly generationAfter: number;
		};
		try {
			page = await accessor.withReadDbAsync(
				async (db) => {
					const generationBefore = readGenericEntityPruneScanGeneration(db);
					const query = cursor
						? `SELECT e.id, e.name, e.entity_type, e.updated_at
						   FROM entities e
						  WHERE e.agent_id = ?
						    AND COALESCE(e.pinned, 0) = 0
						    AND e.entity_type NOT IN ('skill')
						    AND NOT EXISTS (SELECT 1 FROM skill_meta sm WHERE sm.entity_id = e.id)
						    AND (e.updated_at < ? OR (e.updated_at = ? AND e.id < ?))
						  ORDER BY e.updated_at DESC, e.id DESC
						  LIMIT ?`
						: `SELECT e.id, e.name, e.entity_type, e.updated_at
						   FROM entities e
						  WHERE e.agent_id = ?
						    AND COALESCE(e.pinned, 0) = 0
						    AND e.entity_type NOT IN ('skill')
						    AND NOT EXISTS (SELECT 1 FROM skill_meta sm WHERE sm.entity_id = e.id)
						  ORDER BY e.updated_at DESC, e.id DESC
						  LIMIT ?`;
					const statement = db.prepare(query);
					const values = cursor
						? [agentId, cursor.updatedAt, cursor.updatedAt, cursor.id, pageLimit + 1]
						: [agentId, pageLimit + 1];
					const rows = statement.all(...values) as GenericEntityCandidate[];
					const generationAfter = readGenericEntityPruneScanGeneration(db);
					return { rows, generationBefore, generationAfter };
				},
				{
					siteToken: "db:repair.generic-entity-candidates.read",
					operation: "repair.pruneGenericEntities.scan",
					signal: options?.signal,
				},
			);
		} catch (error) {
			if (options?.signal?.aborted) {
				stopReason = "cancelled";
				break;
			}
			throw error;
		}

		if (performance.now() >= deadlineAt) {
			stopReason = "deadline";
			break;
		}
		if (page.generationBefore !== page.generationAfter) {
			stopReason = "changed";
			cursor = undefined;
			candidates.length = 0;
			break;
		}
		if (scanGeneration === undefined) {
			scanGeneration = page.generationAfter;
		} else if (page.generationAfter !== scanGeneration) {
			if (inspected === 0) {
				cursor = undefined;
				scanGeneration = page.generationAfter;
				continue;
			}
			stopReason = "changed";
			cursor = undefined;
			candidates.length = 0;
			break;
		}
		const rows = page.rows;
		if (rows.length === 0) {
			complete = true;
			break;
		}

		const hasMore = rows.length > pageLimit;
		const pageRows = rows.slice(0, pageLimit);
		let processedRows = 0;
		for (const row of pageRows) {
			processedRows += 1;
			inspected += 1;
			cursor = { updatedAt: row.updated_at, id: row.id };
			const quality = classifyEntityQuality(row.name, row.entity_type);
			if (!quality.ok) {
				matched += 1;
				candidates.push({ ...row, reason: quality.reason });
			}
			if (candidates.length >= candidateLimit) {
				stopReason = "candidate_limit";
				break;
			}
			if (inspected >= inspectionLimit) {
				stopReason = "inspection_limit";
				break;
			}
			if (options?.signal?.aborted) {
				stopReason = "cancelled";
				break;
			}
			if (performance.now() >= deadlineAt) {
				stopReason = "deadline";
				break;
			}
		}

		if (stopReason !== undefined) {
			complete = !hasMore && processedRows === pageRows.length;
			break;
		}
		if (!hasMore) {
			complete = true;
			break;
		}
		await yieldBetweenPages();
	}

	const scanDetails = (): Readonly<Record<string, unknown>> =>
		genericEntityScanDetails(
			candidateLimit,
			inspectionLimit,
			inspected,
			matched,
			cursor,
			agentId,
			scanGeneration,
			complete,
			stopReason,
		);
	const partialSuffix = !complete ? `; partial scan after ${inspected} inspected row(s), resume with cursor` : "";

	if (options?.dryRun ?? true) {
		const preview = candidates
			.slice(0, 10)
			.map((row) => `${row.name} (${row.reason ?? "invalid"})`)
			.join(", ");
		return {
			action,
			outcome: COMPLETED,
			affected: candidates.length,
			message: `dry-run: would delete ${candidates.length} generic/non-concrete entities${preview ? `: ${preview}` : ""}${partialSuffix}`,
			details: scanDetails(),
		};
	}

	if (options?.signal?.aborted || isSystemPressureHigh()) {
		stopReason = options?.signal?.aborted ? "cancelled" : "pressure";
		complete = false;
		cursor = normalizedCursor;
		return {
			action,
			outcome: { status: "partial", reason: `stopped before persistence (${stopReason})` },
			affected: 0,
			message: `partial scan stopped before persistence (${stopReason}); no changes applied`,
			details: scanDetails(),
		};
	}

	if (candidates.length === 0) {
		return {
			action,
			outcome: COMPLETED,
			affected: 0,
			message: `no generic/non-concrete entities found${partialSuffix}`,
			details: scanDetails(),
		};
	}

	let affected: number;
	let skippedChanged = 0;
	let scanChanged = false;
	try {
		const outcome = await withRepairWriteTx(
			accessor,
			(db) => {
				if (readGenericEntityPruneScanGeneration(db) !== scanGeneration) {
					scanChanged = true;
					cursor = undefined;
					return 0;
				}
				const candidatesById = new Map(candidates.map((row) => [row.id, row]));
				const placeholders = candidates.map(() => "?").join(",");
				const currentRows = db
					.prepare(
						`SELECT e.id, e.name, e.entity_type, e.updated_at
						   FROM entities e
						  WHERE e.agent_id = ?
						    AND COALESCE(e.pinned, 0) = 0
						    AND e.entity_type NOT IN ('skill')
						    AND NOT EXISTS (SELECT 1 FROM skill_meta sm WHERE sm.entity_id = e.id)
						    AND e.id IN (${placeholders})`,
					)
					.all(agentId, ...candidates.map((row) => row.id)) as GenericEntityCandidate[];
				const ids = currentRows
					.filter((row) => {
						const scanned = candidatesById.get(row.id);
						return (
							scanned !== undefined &&
							row.name === scanned.name &&
							row.entity_type === scanned.entity_type &&
							row.updated_at === scanned.updated_at &&
							!classifyEntityQuality(row.name, row.entity_type).ok
						);
					})
					.map((row) => row.id);
				skippedChanged = candidates.length - ids.length;
				if (ids.length === 0) return 0;

				deleteEntityGraphRows(db, ids);
				for (const entityId of ids) reconcileOntologyContradictionsInTx(db, { agentId, entityId });
				writeRepairAudit(
					db,
					action,
					ctx,
					ids.length,
					`deleted ${ids.length} generic/non-concrete entities for agent ${agentId}`,
				);
				return ids.length;
			},
			"db:repair.prune-generic-entities.write",
			options?.signal,
		);
		affected = outcome;
	} catch (error) {
		if (options?.signal?.aborted) {
			stopReason = "cancelled";
			complete = false;
			return {
				action,
				outcome: COMPLETED,
				affected: 0,
				message: "partial scan stopped before persistence (cancelled); no changes applied",
				details: scanDetails(),
			};
		}
		throw error;
	}

	if (scanChanged) {
		stopReason = "changed";
		complete = false;
		return {
			action,
			outcome: COMPLETED,
			affected: 0,
			message: "partial scan changed before persistence; no changes applied",
			details: scanDetails(),
		};
	}

	limiter.record(action);
	logger.info("pipeline", "repair: pruned generic/non-concrete entities", {
		affected,
		skippedChanged,
		agentId,
		actor: ctx.actor,
	});
	return {
		action,
		outcome: COMPLETED,
		affected,
		message: `deleted ${affected} generic/non-concrete entities${skippedChanged > 0 ? `; skipped ${skippedChanged} changed before deletion` : ""}${partialSuffix}`,
		details: { ...scanDetails(), skippedChanged },
	};
}

export interface DeadMemory {
	readonly id: string;
	readonly content: string;
	readonly confidence: number;
	readonly last_accessed: string | null;
	readonly importance: number;
	readonly reason: "low_confidence" | "never_accessed" | "stale";
}

export const DEAD_MEMORY_DEFAULT_CONFIDENCE = 0.1;
export const DEAD_MEMORY_DEFAULT_ACCESS_DAYS = 90;

export interface DeadMemoryOpts {
	readonly maxConfidence?: number;
	readonly maxAccessDays?: number;
	readonly limit?: number;
}

const DEAD_MEMORY_PREDICATE = `is_deleted = 0
	   AND pinned = 0
	   AND COALESCE(NULLIF(agent_id, ''), 'default') = ?
	   AND importance <= 0.8
	   AND (
	     confidence < ?
	     OR (last_accessed IS NULL AND julianday('now') - julianday(created_at) > ?)
	     OR (last_accessed IS NOT NULL AND julianday('now') - julianday(last_accessed) > ?)
	   )`;

function deadMemoryParams(agentId: string, opts: DeadMemoryOpts): readonly [string, number, number, number] {
	const maxDays = opts.maxAccessDays ?? DEAD_MEMORY_DEFAULT_ACCESS_DAYS;
	return [agentId, opts.maxConfidence ?? DEAD_MEMORY_DEFAULT_CONFIDENCE, maxDays, maxDays];
}

export function findDeadMemories(db: ReadDb, agentId: string, opts: DeadMemoryOpts = {}): DeadMemory[] {
	const maxConf = opts.maxConfidence ?? DEAD_MEMORY_DEFAULT_CONFIDENCE;
	const limit = opts.limit ?? 200;

	const rows = db
		.prepare(
			`SELECT id, content, confidence, last_accessed, importance
			 FROM memories
			 WHERE ${DEAD_MEMORY_PREDICATE}
			 ORDER BY confidence ASC, last_accessed ASC NULLS FIRST
			 LIMIT ?`,
		)
		.all(...deadMemoryParams(agentId, opts), limit) as Array<{
		id: string;
		content: string;
		confidence: number;
		last_accessed: string | null;
		importance: number;
	}>;

	return rows.map((row) => {
		let reason: DeadMemory["reason"];
		if (row.confidence < maxConf) {
			reason = "low_confidence";
		} else if (row.last_accessed === null) {
			reason = "never_accessed";
		} else {
			reason = "stale";
		}
		return { ...row, reason };
	});
}
export async function forgetDeadMemories(
	accessor: DbAccessor,
	agentId: string,
	ids: readonly string[],
	ctx: RepairContext,
	opts: DeadMemoryOpts = {},
): Promise<number> {
	if (ids.length === 0) return 0;
	const now = new Date().toISOString();
	return await withRepairWriteTx(
		accessor,
		(db) => {
			const stmt = db.prepare(
				`UPDATE memories SET is_deleted = 1, deleted_at = ? WHERE id = ? AND ${DEAD_MEMORY_PREDICATE} RETURNING id`,
			);
			const params = deadMemoryParams(agentId, opts);
			let total = 0;
			for (const id of ids) {
				if (stmt.get(now, id, ...params)) total++;
			}
			writeRepairAudit(
				db,
				"forget-dead-memories",
				ctx,
				total,
				`soft-deleted ${total} dead memories for agent ${agentId}`,
			);
			return total;
		},
		"db:repair.forget-dead-memories.write",
	);
}

export interface IntegrityCheckResult {
	readonly ok: boolean;
	readonly messages: readonly string[];
	readonly quickCheck: IntegrityCheckStatus;
	readonly fullCheck: IntegrityCheckStatus;
}

function readIntegrityCheck(db: ReadDb, pragma: "quick_check" | "integrity_check"): IntegrityCheckStatus {
	const key = pragma === "quick_check" ? "quick_check" : "integrity_check";
	const rows = db.prepare(`PRAGMA ${pragma}`).all() as ReadonlyArray<Record<string, unknown>>;
	const messages = rows.map((row) => String(row[key] ?? ""));
	if (messages.length === 1 && messages[0] === "ok") return { ok: true, messages: [] };
	return { ok: false, messages };
}
export async function integrityCheck(accessor: DbAccessor): Promise<IntegrityCheckResult> {
	return await accessor.withReadDbAsync(
		async (db) => {
			const quickCheck = readIntegrityCheck(db, "quick_check");
			const fullCheck = readIntegrityCheck(db, "integrity_check");
			return { ok: fullCheck.ok, messages: fullCheck.messages, quickCheck, fullCheck };
		},
		{ siteToken: "db:repair.integrity-check.read" },
	);
}

export interface RebuildIndexesResult {
	readonly integrity: { ok: boolean; messages: readonly string[] };
	readonly fts: { repaired: boolean; message: string };
	readonly embeddings: {
		readonly reembedded: number;
		readonly totalMissing: number;
		readonly crossAgentHashConflicts: number;
	};
	readonly summary: string;
}
export async function rebuildDerivedIndexes(
	accessor: DbAccessor,
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	embeddingFn: (content: string, cfg: EmbeddingConfig) => Promise<number[] | null>,
	embeddingCfg: EmbeddingConfig,
): Promise<RebuildIndexesResult> {
	const integrity = await integrityCheck(accessor);
	if (!integrity.ok) {
		return {
			integrity,
			fts: { repaired: false, message: "not checked: the database failed its integrity check" },
			embeddings: { reembedded: 0, totalMissing: 0, crossAgentHashConflicts: 0 },
			summary: `blocked: integrity check found ${integrity.messages.length} issue(s); back up the database and run a verified repair before rebuilding indexes`,
		};
	}
	const ftsResult = await checkFtsConsistency(accessor, cfg, ctx, limiter, true);
	const reembedResult = await reembedAllMissingMemoriesBatch(accessor, embeddingFn, embeddingCfg, 200);

	const parts: string[] = ["integrity: ok"];
	if (ftsResult.affected > 0) {
		parts.push("FTS: repaired");
	} else {
		parts.push("FTS: consistent");
	}
	parts.push(
		reembedResult.crossAgentHashConflicts > 0
			? `embeddings: re-embedded ${reembedResult.written} of ${reembedResult.selected} missing; ${reembedResult.crossAgentHashConflicts} selected memory(s) could not be persisted under the current global uniqueness constraint because their content hash is owned by another agent`
			: `embeddings: re-embedded ${reembedResult.written} of ${reembedResult.selected} missing`,
	);

	return {
		integrity,
		fts: { repaired: ftsResult.affected > 0, message: ftsResult.message },
		embeddings: {
			reembedded: reembedResult.written,
			totalMissing: reembedResult.selected - reembedResult.written,
			crossAgentHashConflicts: reembedResult.crossAgentHashConflicts,
		},
		summary: parts.join(" · "),
	};
}

export function requeueDeadJobsInTx(db: WriteDb, ctx: RepairContext, options: JobFilterOptions = {}) {
	const action = "requeueDeadJobs";
	const dryRun = options.dryRun === true;
	const maxBatch = options.maxBatch ?? DEFAULT_REQUEUE_BATCH;

	const wantsMemory = !options.tables || options.tables.includes("memory");
	const selected = wantsMemory
		? buildDeadRequeueSql(db, "memory_jobs", maxBatch, options)
		: { sql: "", params: [], ids: [], totalMatching: 0 };
	const ids = selected.ids;
	const wantsCapture = options.tables?.includes("capture") === true;
	const captures = wantsCapture
		? requeueQuarantinedCapturesInTx(db, quarantinedCaptureFilter(options, dryRun, maxBatch), new Date().toISOString())
		: { affected: 0, preview: [] as readonly string[], totalMatching: 0 };
	const totalMatching = selected.totalMatching + captures.totalMatching;
	if (dryRun) {
		return {
			affected: 0,
			preview: [...ids.map((row) => row.id), ...captures.preview].slice(0, PREVIEW_CAP),
			totalMatching,
			...(wantsCapture ? { capturesAffected: 0 } : {}),
		};
	}
	if (ids.length === 0) {
		if (captures.affected > 0)
			writeRepairAudit(
				db,
				action,
				ctx,
				captures.affected,
				`requeued ${captures.affected} quarantined transcript capture(s) to pending`,
			);
		return {
			affected: captures.affected,
			preview: [] as readonly string[],
			totalMatching,
			...(wantsCapture ? { capturesAffected: captures.affected } : {}),
		};
	}
	const placeholders = ids.map(() => "?").join(", ");
	const now = new Date().toISOString();
	const changed = db
		.prepare(`UPDATE memory_jobs SET status = 'pending', attempts = 0, updated_at = ? WHERE id IN (${placeholders})`)
		.run(now, ...ids.map((row) => row.id));
	const affected = countChanges(changed);
	writeRepairAudit(
		db,
		action,
		ctx,
		affected + captures.affected,
		captures.affected > 0
			? `requeued ${affected} dead memory job(s) and ${captures.affected} quarantined transcript capture(s) to pending`
			: `requeued ${affected} dead memory job(s) to pending`,
	);
	return {
		affected: affected + captures.affected,
		preview: [] as readonly string[],
		totalMatching,
		...(wantsCapture ? { capturesAffected: captures.affected } : {}),
	};
}

function quarantinedCaptureFilter(
	options: JobFilterOptions,
	dryRun: boolean,
	maxBatch: number,
): QuarantinedCaptureFilter {
	const reach = options.readScope?.reach;
	return {
		dryRun,
		maxBatch,
		ids: options.ids,
		agentId: reach && reach.kind !== "all" ? reach.agentId : undefined,
		projects: options.readScope?.projects ?? null,
		olderThan:
			options.olderThanMs !== undefined && options.olderThanMs > 0
				? new Date(Date.now() - options.olderThanMs).toISOString()
				: undefined,
		errorPattern: options.errorPattern,
		readScope: options.readScope,
	};
}

export function cancelObsoleteJobsInTx(db: WriteDb, ctx: RepairContext, options: JobFilterOptions = {}) {
	const action = "cancelObsoleteJobs";
	const dryRun = options.dryRun === true;
	const olderThanMs = options.olderThanMs ?? 30 * 24 * 60 * 60 * 1000;
	const wantsMemory = !options.tables || options.tables.includes("memory");

	if (!tableExists(db, "job_cancellations")) {
		throw new Error("job_cancellations table missing; run migrations");
	}

	const selection = {
		...options,
		olderThanMs,
		maxBatch: options.maxBatch ?? MAX_BATCH_HARD_CAP,
	};
	const targets: Array<{
		readonly table: "memory_jobs";
		readonly rows: readonly CancelPruneMatchRow[];
		readonly totalMatching: number;
	}> = [];
	const remaining = Math.min(selection.maxBatch ?? MAX_BATCH_HARD_CAP, MAX_BATCH_HARD_CAP);
	if (wantsMemory) {
		const r = buildCancelPruneSql(db, "memory_jobs", ["dead", "completed"], {
			...selection,
			maxBatch: remaining,
		});
		targets.push({ table: "memory_jobs", rows: r.rows, totalMatching: r.totalMatching });
	}

	const totalMatching = targets.reduce((acc, t) => acc + t.totalMatching, 0);

	if (dryRun) {
		const previewIds: string[] = [];
		for (const t of targets) {
			for (const r of t.rows) previewIds.push(`${t.table}:${r.id}`);
			if (previewIds.length >= PREVIEW_CAP) break;
		}
		return {
			affected: 0,
			preview: previewIds.slice(0, PREVIEW_CAP),
			totalMatching,
		};
	}

	let affected = 0;
	const previewIds: string[] = [];
	for (const t of targets) {
		for (const row of t.rows) {
			const cancellationId = `cancel-${t.table}-${row.id}-${Date.now()}`;
			const now = new Date().toISOString();
			db.prepare(
				`INSERT INTO job_cancellations
					 (id, source_table, source_id, status_before, payload_json,
					  reason, actor, actor_type, request_id, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				cancellationId,
				t.table,
				row.id,
				String(row.payload.status ?? ""),
				JSON.stringify(row.payload),
				ctx.reason,
				ctx.actor,
				ctx.actorType,
				ctx.requestId ?? null,
				now,
			);

			db.prepare(`UPDATE ${t.table} SET status = 'cancelled' WHERE id = ?`).run(row.id);
			affected += 1;
			if (previewIds.length < PREVIEW_CAP) previewIds.push(`${t.table}:${row.id}`);
		}
	}
	writeRepairAudit(db, action, ctx, affected, `cancelled ${affected} obsolete job(s)`);
	return { affected, preview: previewIds, totalMatching };
}

export function pruneTerminalJobsInTx(db: WriteDb, ctx: RepairContext, options: JobFilterOptions = {}) {
	const action = "pruneTerminalJobs";
	const dryRun = options.dryRun === true;
	const wantsMemory = !options.tables || options.tables.includes("memory");

	if (!tableExists(db, "job_archive")) {
		throw new Error("job_archive table missing; run migrations");
	}

	const targets: Array<{
		readonly table: "memory_jobs";
		readonly statusList: readonly string[];
		readonly cutoff: number;
	}> = [];
	if (wantsMemory) {
		targets.push({
			table: "memory_jobs",
			statusList: ["dead", "cancelled", "completed"],
			cutoff: options.retentionMs ?? 90 * 24 * 60 * 60 * 1000,
		});
	}

	const perTable: Array<{
		readonly rows: readonly CancelPruneMatchRow[];
		readonly totalMatching: number;
	}> = [];
	let totalMatching = 0;
	let remaining = Math.min(options.maxBatch ?? MAX_BATCH_HARD_CAP, MAX_BATCH_HARD_CAP);
	for (const t of targets) {
		const selection: JobFilterOptions = {
			...options,
			olderThanMs: t.cutoff,
			maxBatch: remaining,
		};
		const r = buildCancelPruneSql(db, t.table, t.statusList, selection);
		perTable.push({ rows: r.rows, totalMatching: r.totalMatching });
		totalMatching += r.totalMatching;
		remaining = Math.max(0, remaining - r.rows.length);
	}

	if (dryRun) {
		const previewIds: string[] = [];
		for (let i = 0; i < perTable.length; i += 1) {
			const t = targets[i];
			if (!t) continue;
			const pt = perTable[i];
			if (!pt) continue;
			for (const row of pt.rows) previewIds.push(`${t.table}:${row.id}`);
			if (previewIds.length >= PREVIEW_CAP) break;
		}
		return {
			affected: 0,
			preview: previewIds.slice(0, PREVIEW_CAP),
			totalMatching,
		};
	}

	let affected = 0;
	const previewIds: string[] = [];
	for (let i = 0; i < perTable.length; i += 1) {
		const t = targets[i];
		if (!t) continue;
		const pt = perTable[i];
		if (!pt) continue;
		for (const row of pt.rows) {
			const archiveId = `archive-${t.table}-${row.id}-${Date.now()}`;
			const now = new Date().toISOString();
			db.prepare(
				`INSERT INTO job_archive
					 (id, source_table, source_id, status, payload_json,
					  archived_at, archived_by, reason, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				archiveId,
				t.table,
				row.id,
				String(row.payload.status ?? ""),
				JSON.stringify(row.payload),
				now,
				ctx.actor,
				ctx.reason,
				now,
			);
			db.prepare(`DELETE FROM ${t.table} WHERE id = ?`).run(row.id);
			affected += 1;
			if (previewIds.length < PREVIEW_CAP) previewIds.push(`${t.table}:${row.id}`);
		}
	}
	writeRepairAudit(db, action, ctx, affected, `pruned ${affected} terminal job(s)`);
	return { affected, preview: previewIds, totalMatching };
}

interface DeadMatchRow {
	readonly id: string;
}

interface BuiltSql {
	readonly sql: string;
	readonly params: readonly unknown[];
	readonly ids: readonly DeadMatchRow[];
	readonly totalMatching: number;
}
function buildDeadRequeueWhere(
	db: ReadDb,
	table: "memory_jobs",
	options: JobFilterOptions,
): { where: string[]; params: unknown[] } | null {
	if (!tableExists(db, table)) {
		return null;
	}

	const where: string[] = ["status = 'dead'"];
	const params: unknown[] = [];
	if (options.readScope) {
		const scope = readableJobPredicate(options.readScope);
		where.push(`1=1 ${scope.sql}`);
		params.push(...scope.args);
	}
	if (table === "memory_jobs") {
		where.push("job_type <> 'extract'");
	}

	if (options.ids && options.ids.length > 0) {
		const placeholders = options.ids.map(() => "?").join(", ");
		where.push(`id IN (${placeholders})`);
		params.push(...options.ids);
	}
	if (options.olderThanMs !== undefined && options.olderThanMs > 0) {
		const cutoff = new Date(Date.now() - options.olderThanMs).toISOString();
		where.push("created_at < ?");
		params.push(cutoff);
	}
	if (options.errorPattern !== undefined && options.errorPattern !== "") {
		where.push("error LIKE ?");
		params.push(`%${options.errorPattern}%`);
	}

	return { where, params };
}

function countDeadRequeueMatches(db: ReadDb, table: "memory_jobs", options: JobFilterOptions): number {
	const built = buildDeadRequeueWhere(db, table, options);
	if (!built) return 0;
	const countStmt = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${built.where.join(" AND ")}`);
	const row = countStmt.get(...built.params) as { cnt: number } | undefined;
	return row?.cnt ?? 0;
}

function buildDeadRequeueSql(db: ReadDb, table: "memory_jobs", limit: number, options: JobFilterOptions): BuiltSql {
	const totalMatching = countDeadRequeueMatches(db, table, options);
	if (limit <= 0) {
		return { sql: "", params: [], ids: [], totalMatching };
	}
	const built = buildDeadRequeueWhere(db, table, options);
	if (!built) {
		return { sql: "", params: [], ids: [], totalMatching };
	}
	const baseWhere = `WHERE ${built.where.join(" AND ")}`;
	const stmt = db.prepare(`SELECT id FROM ${table} ${baseWhere} ORDER BY created_at ASC LIMIT ?`);
	const ids = stmt.all(...built.params, limit) as unknown as DeadMatchRow[];
	return { sql: "", params: [...built.params, limit], ids, totalMatching };
}

interface CancelPruneMatchRow {
	readonly id: string;
	readonly payload: Record<string, unknown>;
}

interface CancelPruneBuilt {
	readonly rows: readonly CancelPruneMatchRow[];
	readonly totalMatching: number;
}
function buildCancelPruneSql(
	db: ReadDb,
	table: "memory_jobs",
	statusList: readonly string[],
	options: JobFilterOptions & { retentionMsByStatus?: Record<string, number> },
): CancelPruneBuilt {
	if (!tableExists(db, table)) {
		return { rows: [], totalMatching: 0 };
	}
	if (statusList.length === 0) return { rows: [], totalMatching: 0 };

	const placeholders = statusList.map(() => "?").join(", ");
	const where: string[] = [`status IN (${placeholders})`];
	const params: unknown[] = [...statusList];
	if (options.readScope) {
		const scope = readableJobPredicate(options.readScope);
		where.push(`1=1 ${scope.sql}`);
		params.push(...scope.args);
	}

	if (options.ids && options.ids.length > 0) {
		const ph = options.ids.map(() => "?").join(", ");
		where.push(`id IN (${ph})`);
		params.push(...options.ids);
	}
	if (options.olderThanMs !== undefined && options.olderThanMs > 0) {
		const cutoff = new Date(Date.now() - options.olderThanMs).toISOString();
		where.push("created_at < ?");
		params.push(cutoff);
	}
	if (options.errorPattern !== undefined && options.errorPattern !== "") {
		where.push("error LIKE ?");
		params.push(`%${options.errorPattern}%`);
	}

	const baseWhere = `WHERE ${where.join(" AND ")}`;

	const countStmt = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} ${baseWhere}`);
	const totalMatching = (countStmt.get(...params) as { cnt: number } | undefined)?.cnt ?? 0;

	const limit = Math.min(options.maxBatch ?? MAX_BATCH_HARD_CAP, MAX_BATCH_HARD_CAP);
	const stmt = db.prepare(`SELECT * FROM ${table} ${baseWhere} ORDER BY created_at ASC LIMIT ?`);
	const rawRows = stmt.all(...params, limit) as Array<Record<string, unknown>>;
	const rows: CancelPruneMatchRow[] = rawRows.map((r) => ({
		id: String(r.id ?? ""),
		payload: r,
	}));
	return { rows, totalMatching };
}

interface CancelResultMeta {
	readonly affected: number;
	readonly preview: readonly string[];
	readonly totalMatching: number;
}
export async function cancelObsoleteJobs(
	accessor: DbAccessor,
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	options: JobFilterOptions = {},
): Promise<RepairResult> {
	const action = "cancelObsoleteJobs";
	const retired = rejectRetiredSummaryRepair(action, options);
	if (retired) return retired;

	const dryRun = options.dryRun === true;

	const gate = checkRepairGate(cfg, ctx, limiter, action, cfg.repair.requeueCooldownMs, cfg.repair.requeueHourlyBudget);
	if (!gate.allowed) {
		return {
			action,
			outcome: refusal(gate),
			affected: 0,
			message: gate.reason ?? "denied by policy gate",
		};
	}

	const result = await withRepairWriteTx<CancelResultMeta>(
		accessor,
		(db) => cancelObsoleteJobsInTx(db, ctx, options),
		"db:repair.cancel-obsolete-jobs.write",
	);

	if (!dryRun) limiter.record(action);
	logger.info("pipeline", "repair: cancelled obsolete jobs", {
		affected: result.affected,
		dryRun,
		previewCount: result.preview.length,
		totalMatching: result.totalMatching,
		actor: ctx.actor,
		reason: ctx.reason,
	});

	return {
		action,
		outcome: COMPLETED,
		affected: dryRun ? 0 : result.affected,
		message: dryRun
			? `dry-run: ${result.totalMatching} job(s) match cancel filter; preview shows ${result.preview.length}`
			: `cancelled ${result.affected} obsolete job(s)`,
		preview: dryRun ? result.preview : undefined,
		totalMatching: dryRun ? result.totalMatching : undefined,
	};
}

interface PruneResultMeta {
	readonly affected: number;
	readonly preview: readonly string[];
	readonly totalMatching: number;
}
export async function pruneTerminalJobs(
	accessor: DbAccessor,
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	options: JobFilterOptions = {},
): Promise<RepairResult> {
	const action = "pruneTerminalJobs";
	const retired = rejectRetiredSummaryRepair(action, options);
	if (retired) return retired;

	const dryRun = options.dryRun === true;

	const gate = checkRepairGate(cfg, ctx, limiter, action, cfg.repair.requeueCooldownMs, cfg.repair.requeueHourlyBudget);
	if (!gate.allowed) {
		return {
			action,
			outcome: refusal(gate),
			affected: 0,
			message: gate.reason ?? "denied by policy gate",
		};
	}

	const result = await withRepairWriteTx<PruneResultMeta>(
		accessor,
		(db) => pruneTerminalJobsInTx(db, ctx, options),
		"db:repair.prune-terminal-jobs.write",
	);

	if (!dryRun) limiter.record(action);
	logger.info("pipeline", "repair: pruned terminal jobs", {
		affected: result.affected,
		dryRun,
		previewCount: result.preview.length,
		totalMatching: result.totalMatching,
		actor: ctx.actor,
		reason: ctx.reason,
	});

	return {
		action,
		outcome: COMPLETED,
		affected: dryRun ? 0 : result.affected,
		message: dryRun
			? `dry-run: ${result.totalMatching} job(s) match prune filter; preview shows ${result.preview.length}`
			: `pruned ${result.affected} terminal job(s) (archived)`,
		preview: dryRun ? result.preview : undefined,
		totalMatching: dryRun ? result.totalMatching : undefined,
	};
}

export interface EntityLinkBatch {
	readonly processed: number;
	readonly linked: number;
	readonly entities: number;
	readonly aspects: number;
	readonly attributes: number;
	readonly memories: number;
	readonly cursor: string;
	readonly remaining: number;
}

export async function relinkEntityBatch(
	accessor: DbAccessor,
	request: { readonly agentId: string; readonly batchSize: number; readonly cursor: string; readonly dryRun: boolean },
): Promise<EntityLinkBatch> {
	const { agentId, batchSize, cursor, dryRun } = request;
	return await withRepairWriteTx(
		accessor,
		(db) => {
			const batch = unlinkedMemories(db, agentId, cursor, batchSize);
			const totals = { linked: 0, entities: 0, aspects: 0, attributes: 0, memories: 0 };
			for (const memory of batch) {
				const result = dryRun
					? previewMemoryEntityLinks(db, memory.id, memory.content, agentId)
					: linkMemoryToEntities(db, memory.id, memory.content, agentId);
				totals.linked += result.linked;
				totals.entities += result.entityIds.length;
				totals.aspects += result.aspects;
				totals.attributes += result.attributes;
				if (result.linked > 0) totals.memories += 1;
			}
			const next = batch.at(-1)?.id ?? cursor;
			return {
				...totals,
				processed: batch.length,
				cursor: next,
				remaining: dryRun ? countUnlinked(db, agentId) : countUnlinked(db, agentId, next),
			};
		},
		dryRun ? "db:repair.relink-entities.preview" : "db:repair.relink-entities.write",
	);
}

export async function backfillHintBatch(
	accessor: DbAccessor,
	request: { readonly batchSize: number; readonly cursor: string },
): Promise<{
	readonly enqueued: number;
	readonly processed: number;
	readonly cursor: string;
	readonly remaining: number;
}> {
	return await withRepairWriteTx(
		accessor,
		(db) => {
			const batch = enqueueHintBatch(db, request.cursor, request.batchSize);
			return { ...batch, remaining: countUnhinted(db, batch.cursor) };
		},
		"db:repair.backfill-hints.enqueue",
	);
}
