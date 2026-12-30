import type { RetentionPageResult, RetentionPhase } from "@signet/core-binding";
import type { DbOwnerMaintenance } from "../db/maintenance/maintenance";
import { refreshQueryPlannerStatisticsThroughOwner } from "../db/maintenance/query-planner-statistics";
import type { DbAccessor } from "../db/owner/accessor";
import { getDbOwnerForAccessor } from "../db/owner/runtime";
import { classificationCall, continuation, mutation } from "../memory/classifications/classifications";
import { startDependencyHistoryCompaction } from "../ontology/history/compaction";
import { logger } from "../runtime/logging/logger";
import { awaitPressureClear, isSystemPressureHigh } from "../telemetry/pressure/system-pressure";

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

export async function runRetentionSweepOnce(
	accessor: DbAccessor,
	cfg: RetentionConfig = DEFAULT_RETENTION,
	ownerMaintenance?: DbOwnerMaintenance,
): Promise<RetentionSweepResult> {
	if (ownerMaintenance && !(await ownerMaintenance.queueIsHealthy())) return EMPTY_RETENTION_RESULT;
	const normalizedCfg = normalizeRetentionConfig(cfg);
	const owner = ownerMaintenance?.owner ?? (await getDbOwnerForAccessor(accessor));
	if (ownerMaintenance) {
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
	const cutoff = (age: number) => new Date(now - age).toISOString();
	const limit = normalizedCfg.batchLimit;
	const retain = async (phase: RetentionPhase, cutoff: string): Promise<RetentionPageResult> => {
		await awaitPressureClear();
		const deadlineMs = 5000;
		return owner.submit<RetentionPageResult>(
			{
				kind: "domain",
				ownerKind: "agent_remove",
				command: {
					op: "memory.retentionPage",
					payload: {
						requestId: crypto.randomUUID(),
						now: new Date(now).toISOString(),
						deadlineMs,
						actor: { kind: "scheduler" },
						target: { kind: "workspace" },
						input: { phase, cutoff, page: { limit, cursor: null } },
					},
				},
			},
			{ operation: "memory.retentionPage", lane: "maintenance", deadlineMs, estimatedWorkUnits: limit },
		).result;
	};
	const tombstones = await retain("tombstones", cutoff(normalizedCfg.tombstoneRetentionMs));
	const telemetryCutoff = cutoff(normalizedCfg.telemetryRetentionMs ?? 90 * 24 * 60 * 60 * 1000);
	const telemetry = await owner.submit<readonly { readonly rowid: number }[]>(
		{
			kind: "query",
			statement: {
				sql: "DELETE FROM session_recall_events WHERE rowid IN (SELECT rowid FROM session_recall_events WHERE created_at < ? ORDER BY rowid LIMIT ?) RETURNING rowid",
				params: [telemetryCutoff, limit],
				result: "all",
				readonly: false,
			},
		},
		{ operation: "retention.recall-telemetry", lane: "maintenance", deadlineMs: 5000, estimatedWorkUnits: limit },
	).result;
	const history = await retain("history", cutoff(normalizedCfg.historyRetentionMs));
	const completedJobCutoff = cutoff(normalizedCfg.completedJobRetentionMs);
	const deadJobCutoff = cutoff(normalizedCfg.deadJobRetentionMs);
	const completedJobs = await retain("completed_jobs", completedJobCutoff);
	const deadJobs = await retain("dead_jobs", deadJobCutoff);
	const completedCaptures = await retain("completed_captures", completedJobCutoff);
	const deadCaptures = await retain("dead_captures", deadJobCutoff);
	if (ownerMaintenance) {
		try {
			await refreshQueryPlannerStatisticsThroughOwner(owner);
		} catch (error) {
			logger.warn("retention", "Query planner statistics refresh failed (non-fatal)", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return {
		sessionRecallEventsPurged: telemetry.length,
		graphLinksPurged: tombstones.graphLinksPurged ?? 0,
		embeddingsPurged: tombstones.embeddingsPurged ?? 0,
		tombstonesPurged: tombstones.progress.changed,
		historyPurged: history.progress.changed,
		completedJobsPurged: completedJobs.progress.changed,
		deadJobsPurged: deadJobs.progress.changed,
		completedTranscriptCaptureJobsPurged: completedCaptures.progress.changed,
		deadTranscriptCaptureJobsPurged: deadCaptures.progress.changed,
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
