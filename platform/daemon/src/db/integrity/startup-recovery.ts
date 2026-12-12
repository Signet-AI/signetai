import { randomUUID } from "node:crypto";
import { attemptAsync } from "@signet/core";
import type { RecoveryPhase, RecoveryStartupStepRequest } from "@signet/core-binding";
import type { DatabaseIntegrityStatus } from "./integrity";
import type { DbAccessor } from "../owner/accessor";
import type { DbOwnerClient } from "../owner/client";
import { getDbOwnerForAccessor } from "../owner/runtime";
import { coreOperation } from "../maintenance/core-operation";
import { logger } from "../../runtime/logging/logger";

export interface StartupRecoveryReport {
	readonly recoveryPhase: "draining" | "complete";
	readonly walCheckpointed: boolean;
	readonly databaseIntegrity: DatabaseIntegrityStatus;
	readonly documentLeasesRecovered: number;
	readonly prospectiveLeasesRecovered: number;
	readonly deadJobsPurged: number;
	readonly stagingRowsCleaned: number;
	readonly orphanedPassesSwept: number;
	readonly acpDeliveriesReconciled: number;
	readonly durationMs: number;
}

export interface StartupRecoveryOptions {
	readonly owner?: DbOwnerClient;
	readonly signal?: AbortSignal;
}

export interface StartupRecoveryProgress {
	readonly phase: "pending" | "draining" | "complete" | "failed";
	readonly operation: string;
	readonly processed: number;
	readonly batches: number;
	readonly ownerState: string | null;
	readonly ownerGeneration: number | null;
	readonly updatedAt: string;
}

const DEAD_JOB_RETENTION_DAYS = 7;
const BATCH_SIZE = 500;
const JOB_MAX_TOTAL = 50_000;
const STAGING_MAX_TOTAL = 200_000;
const ACP_PENDING_GRACE_MS = 30_000;

const PENDING_INTEGRITY: DatabaseIntegrityStatus = {
	checkedAt: "",
	state: "unknown",
	phase: "pending",
	integrity: null,
	quickCheck: { ok: false, messages: ["not checked"] },
	telemetryCheck: { ok: false, messages: ["not checked"] },
	rebuiltIndexes: [],
	durationMs: 0,
	repairGuidance: null,
	ownerState: null,
	ownerGeneration: null,
	ftsVerification: "pending",
	incrementalProgress: null,
};

let activeRecovery: Promise<StartupRecoveryReport> | null = null;
let lastCompletedRecovery: StartupRecoveryReport | null = null;
let lastRecoveryFailure: Error | null = null;

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

async function runOwnerStartupRecovery(owner: DbOwnerClient, signal?: AbortSignal): Promise<StartupRecoveryReport> {
	const startedAt = Date.now();
	const recoveryStartedAt = new Date(Math.floor(startedAt / 1_000) * 1_000).toISOString();
	const recoveryEpoch = owner.health().coreEpoch;
	if (recoveryEpoch === undefined || recoveryEpoch <= 0)
		throw new Error("Startup recovery requires a ready DB owner epoch");
	const principal = { kind: "workspaceMaintenance", operatorId: "daemon-startup-recovery", local: true } as const;
	const phases: readonly {
		readonly phase: Exclude<RecoveryPhase, "lease_repair">;
		readonly cap: number;
		readonly cutoff?: string;
	}[] = [
		{ phase: "jobs", cap: JOB_MAX_TOTAL },
		{ phase: "documents", cap: JOB_MAX_TOTAL },
		{
			phase: "dead_jobs",
			cap: JOB_MAX_TOTAL,
			cutoff: new Date(startedAt - DEAD_JOB_RETENTION_DAYS * 86_400_000).toISOString(),
		},
		{ phase: "staging_duplicates", cap: STAGING_MAX_TOTAL },
		{ phase: "dreaming_passes", cap: JOB_MAX_TOTAL, cutoff: recoveryStartedAt },
		{ phase: "acp_deliveries", cap: JOB_MAX_TOTAL },
	];
	const counts: Record<Exclude<RecoveryPhase, "lease_repair">, number> = {
		jobs: 0,
		documents: 0,
		dead_jobs: 0,
		staging_duplicates: 0,
		dreaming_passes: 0,
		acp_deliveries: 0,
	};
	let complete = true;
	for (const { phase, cap, cutoff } of phases) {
		const phaseStartedAt = Date.now();
		const now = new Date(phaseStartedAt).toISOString();
		const phaseCutoff =
			phase === "acp_deliveries" ? new Date(phaseStartedAt - ACP_PENDING_GRACE_MS).toISOString() : cutoff;
		let cursor: string | undefined;
		let phaseComplete = false;
		for (let scanned = 0; scanned < cap; scanned += BATCH_SIZE) {
			const payload: RecoveryStartupStepRequest = {
				requestId: randomUUID(),
				now,
				principal,
				recoveryEpoch,
				phase,
				limit: Math.min(BATCH_SIZE, cap - scanned),
				...(cursor === undefined ? {} : { cursor }),
				...(phaseCutoff === undefined ? {} : { cutoff: phaseCutoff }),
			};
			const result = await coreOperation(
				owner,
				{ op: "recovery.startupStep", payload },
				{ deadlineMs: 30_000, signal },
			);
			counts[phase] += result.affected;
			await yieldToEventLoop();
			if (result.complete) {
				phaseComplete = true;
				break;
			}
			if (result.cursor === undefined || result.cursor === null || result.cursor === cursor) break;
			cursor = result.cursor;
		}
		complete &&= phaseComplete;
		const health = owner.health();
		logger.info("startup-recovery", "Owner startup recovery progress", {
			operation: phase,
			processed: counts[phase],
			complete: phaseComplete,
			ownerState: health.state,
			ownerGeneration: health.generation,
		});
	}
	return {
		recoveryPhase: complete ? "complete" : "draining",
		walCheckpointed: false,
		databaseIntegrity: PENDING_INTEGRITY,
		documentLeasesRecovered: counts.documents,
		prospectiveLeasesRecovered: counts.jobs,
		deadJobsPurged: counts.dead_jobs,
		stagingRowsCleaned: counts.staging_duplicates,
		orphanedPassesSwept: counts.dreaming_passes,
		acpDeliveriesReconciled: counts.acp_deliveries,
		durationMs: Date.now() - startedAt,
	};
}

function pendingReport(): StartupRecoveryReport {
	return {
		recoveryPhase: "draining",
		walCheckpointed: false,
		databaseIntegrity: PENDING_INTEGRITY,
		documentLeasesRecovered: 0,
		prospectiveLeasesRecovered: 0,
		deadJobsPurged: 0,
		stagingRowsCleaned: 0,
		orphanedPassesSwept: 0,
		acpDeliveriesReconciled: 0,
		durationMs: 0,
	};
}
export function runStartupRecoveryAsync(
	accessor: DbAccessor,
	options: StartupRecoveryOptions = {},
): Promise<StartupRecoveryReport> {
	if (activeRecovery !== null) return activeRecovery;
	lastCompletedRecovery = null;
	lastRecoveryFailure = null;
	const run = (async () => {
		const owner = options.owner ?? (await getDbOwnerForAccessor(accessor));
		return await runOwnerStartupRecovery(owner, options.signal);
	})();
	const trackedRun = run.then(
		(report) => {
			lastCompletedRecovery = report;
			return report;
		},
		(error: unknown) => {
			lastRecoveryFailure = error instanceof Error ? error : new Error(String(error));
			throw lastRecoveryFailure;
		},
	);
	activeRecovery = trackedRun;
	const clear = (): void => {
		if (activeRecovery === trackedRun) activeRecovery = null;
	};
	trackedRun.then(clear, clear);
	return trackedRun;
}
export function getStartupRecoveryCompletion(): Promise<StartupRecoveryReport> {
	if (activeRecovery !== null) return activeRecovery;
	if (lastRecoveryFailure !== null) return Promise.reject(lastRecoveryFailure);
	return Promise.resolve(lastCompletedRecovery ?? pendingReport());
}

export async function observeStartupRecoveryCompletion(
	observer: (report: StartupRecoveryReport) => void,
): Promise<void> {
	await attemptAsync(async () => {
		try {
			observer(await getStartupRecoveryCompletion());
		} catch (error) {
			logger.warn("startup-recovery", "Startup recovery observer failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	});
}
export function runStartupRecovery(accessor: DbAccessor, options: StartupRecoveryOptions = {}): StartupRecoveryReport {
	const report = pendingReport();
	logger.info("startup-recovery", "Deferring startup recovery until the event loop can serve requests");
	void runStartupRecoveryAsync(accessor, options)
		.then((completed) => Object.assign(report, completed))
		.catch((err) => {
			logger.warn("startup-recovery", "Asynchronous startup recovery failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		});
	return report;
}
