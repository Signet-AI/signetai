import { randomUUID } from "node:crypto";
import type {
	IntegrityCheckpoint,
	IntegrityCheckpointStatus,
	IntegrityCheckpointGetResponse,
	IntegrityCheckpointAttemptResponse,
	IntegrityCheckpointTerminalResponse,
	MigrationVerifierResult,
	IntegrityCheckpointResolveParkedRequest,
	IntegrityCheckpointResolveParkedResponse,
	IntegrityStepResponse,
} from "@signet/core-binding";
import { MAINTENANCE_CAPS } from "@signet/core-binding";
import { DbOwnerDeadlineError, DbOwnerError, type DbOwnerClient } from "../owner/client";
import { runOwnerJob, type DbOwnerMaintenanceOptions } from "../maintenance/maintenance";
import { maintenanceOwnerRequest } from "../maintenance/core-operation";
import { updateDatabaseIntegrityStatus, type DatabaseIntegrityProgress } from "./integrity";

export const INCREMENTAL_INTEGRITY_CHECKPOINT_TABLE = "db_integrity_checkpoints";
export const MIGRATION_VERIFY_PARKED_STATUS = "degraded:integrity-unverified" as const;
export const MIGRATION_VERIFY_FAILED_STATUS = "failed:integrity-unverified" as const;
export const INTEGRITY_PRINCIPAL = {
	kind: "workspaceMaintenance",
	operatorId: "daemon.integrity",
	local: true,
} as const;
export const integrityBudget = (deadlineMs: number, maxRows = MAINTENANCE_CAPS.maxBudgetRows) => ({
	maxRows,
	maxBytes: MAINTENANCE_CAPS.maxBudgetBytes,
	maxWorkUnits: MAINTENANCE_CAPS.maxWorkUnits,
	deadlineMs: Math.min(MAINTENANCE_CAPS.maxDeadlineMs, deadlineMs),
});

export const fullIntegrityBudget = (deadlineMs: number) => ({
	...integrityBudget(1),
	maxWorkUnits: MAINTENANCE_CAPS.maxFullCheckWorkUnits,
	deadlineMs,
});

export type IncrementalIntegrityPhase = "running" | "complete" | "cancelled" | "timed_out" | "unavailable" | "degraded";
export function nextIncrementalIntegrityRetryDelay(phase: IncrementalIntegrityPhase, previousDelayMs: number): number {
	if (phase === "running") return 1_000;
	if (phase !== "timed_out" && phase !== "unavailable") return 0;
	return Math.min(30_000, Number.isFinite(previousDelayMs) && previousDelayMs >= 1_000 ? previousDelayMs * 2 : 1_000);
}
export interface IncrementalIntegrityProgress extends DatabaseIntegrityProgress {
	readonly checkpointKey: string;
	readonly phase: IncrementalIntegrityPhase;
	readonly checkedObjects: number;
	readonly failedObjects: number;
	readonly scannedObjects: number;
	readonly remainingObjects: number;
	readonly lastObject: string | null;
	readonly unverifiedIndexes: readonly string[];
}
export interface IncrementalIntegrityResult extends IncrementalIntegrityProgress {
	readonly errors: readonly string[];
}
export interface IncrementalIntegrityOptions {
	readonly owner: DbOwnerClient;
	readonly checkpointKey?: string;
	readonly tablesPerRun?: number;
	readonly ownerDeadlineMs?: number;
	readonly runBudgetMs?: number;
	readonly maxWorkUnits?: number;
	readonly largeTableRows?: number;
	readonly scanChunkRows?: number;
	readonly signal?: AbortSignal;
	readonly onProgress?: (progress: IncrementalIntegrityProgress) => void | Promise<void>;
	readonly onObjectScan?: (object: {
		readonly name: string;
		readonly type: "table" | "index" | "view" | "trigger";
	}) => void | Promise<void>;
}
function bounded(value: number | undefined, fallback: number, maximum: number): number {
	if (value === undefined) return fallback;
	if (!Number.isFinite(value) || value < 1) throw new RangeError("integrity budget must be positive");
	return Math.min(maximum, Math.floor(value));
}
export const INTEGRITY_SWEEP_CHECKPOINT_KEY = "database.quick-check.v2";

function checkpointKey(value = INTEGRITY_SWEEP_CHECKPOINT_KEY): string {
	if (!/^[A-Za-z0-9._:-]{1,200}$/.test(value)) throw new RangeError("invalid integrity checkpoint key");
	return value;
}
function objectFromCursor(
	encoded: string,
): { readonly name: string; readonly type: "table" | "index" | "view" | "trigger" } | null {
	const separator = encoded.indexOf("\u001f");
	const cursor = separator === -1 ? encoded : encoded.slice(0, separator);
	if (cursor === "\uffff:telemetry_integrity") return { name: "telemetry_events", type: "table" };
	const at = cursor.lastIndexOf(":");
	const type = cursor.slice(at + 1);
	return at > 0 && (type === "table" || type === "index" || type === "view" || type === "trigger")
		? { name: cursor.slice(0, at), type }
		: null;
}
async function getCheckpoint(
	owner: DbOwnerClient,
	key: string,
	options: DbOwnerMaintenanceOptions,
): Promise<IntegrityCheckpoint | undefined> {
	const result = await runOwnerJob<IntegrityCheckpointGetResponse>(
		owner,
		maintenanceOwnerRequest({
			op: "integrity.checkpointGet",
			payload: { principal: INTEGRITY_PRINCIPAL, checkpointKey: key },
		}),
		"integrity.checkpointGet",
		"maintenance",
		options,
	);
	return result.checkpoint ?? undefined;
}
export async function runIncrementalDatabaseIntegrityCheck(
	options: IncrementalIntegrityOptions,
): Promise<IncrementalIntegrityResult> {
	const key = checkpointKey(options.checkpointKey);
	const slices = Math.min(bounded(options.tablesPerRun, 8, 64), bounded(options.maxWorkUnits, 8, 64));
	const ownerDeadlineMs = bounded(options.ownerDeadlineMs, 1_000, 5_000);
	const runBudgetMs = bounded(options.runBudgetMs, 5_000, 60_000);
	const scanChunkRows = bounded(options.scanChunkRows, 20_000, 100_000);
	const largeTableRows = bounded(options.largeTableRows, 100_000, 1_000_000);
	const started = Date.now();
	let queueMs = 0;
	let executionMs = 0;
	let cp: IntegrityCheckpoint | undefined;
	let remaining = 0;
	let phase: IncrementalIntegrityPhase = "running";
	let reason: string | null = null;
	const errors: string[] = [];
	const jobOptions = (): DbOwnerMaintenanceOptions => ({
		deadlineMs: Math.max(1, Math.min(ownerDeadlineMs, runBudgetMs - (Date.now() - started))),
		signal: options.signal,
		estimatedWorkUnits: 1,
		waitForOwnerCompletionOnDeadline: true,
		onOwnerMetrics: (metrics) => {
			queueMs += metrics.queueAdmissionMs;
			executionMs += metrics.ownerExecutionMs;
		},
	});
	const progress = (): IncrementalIntegrityResult => {
		const object = objectFromCursor(cp?.objectCursor || cp?.cursor || "");
		return {
			checkpointKey: key,
			phase,
			checkedObjects: cp?.checkedTables ?? 0,
			skippedObjects: cp?.skippedTables ?? 0,
			failedObjects: cp?.failedTables ?? 0,
			scannedObjects: cp?.scannedTables ?? 0,
			remainingObjects: remaining,
			lastObject: object === null ? null : `${object.type}:${object.name}`,
			unverifiedIndexes: cp?.unverifiedIndexes ?? [],
			databasePagesObserved: cp?.pagesChecked ?? 0,
			databaseBytesObserved: cp?.bytesChecked ?? 0,
			elapsedMs: Date.now() - started,
			ownerQueueAdmissionMs: queueMs,
			ownerExecutionMs: executionMs,
			cancellationReason: reason,
			degradationReason: phase === "degraded" ? reason : null,
			errors,
		};
	};
	const emit = async (): Promise<void> => {
		const state = progress();
		updateDatabaseIntegrityStatus(state, errors, options.owner);
		await options.onProgress?.(state);
	};
	try {
		if (!options.signal?.aborted) cp = await getCheckpoint(options.owner, key, jobOptions());
		await emit();
		for (let i = 0; i < slices; i++) {
			if (options.signal?.aborted) {
				phase = "cancelled";
				reason = "aborted before the next table checkpoint";
				break;
			}
			if (Date.now() - started >= runBudgetMs) {
				phase = "timed_out";
				reason = "maintenance run budget exhausted at an object checkpoint";
				break;
			}
			const result = await runOwnerJob<IntegrityStepResponse>(
				options.owner,
				maintenanceOwnerRequest({
					op: "integrity.step",
					payload: {
						requestId: randomUUID(),
						now: new Date().toISOString(),
						principal: INTEGRITY_PRINCIPAL,
						checkpointKey: key,
						scope: { kind: "workspaceBackup", principal: INTEGRITY_PRINCIPAL },
						limits: integrityBudget(jobOptions().deadlineMs ?? ownerDeadlineMs),
						largeTableRows,
						scanChunkRows,
					},
				}),
				"integrity.step",
				"maintenance",
				jobOptions(),
			).catch((error: unknown) => {
				if (error instanceof DbOwnerError && error.code === "CONFLICT") return undefined;
				throw error;
			});
			if (result === undefined) {
				cp = await getCheckpoint(options.owner, key, jobOptions());
				continue;
			}
			const before = cp;
			cp = result.checkpoint;
			remaining = result.remaining;
			const object = objectFromCursor(cp.objectCursor || cp.cursor);
			if (object !== null && (before?.objectCursor || before?.cursor) !== (cp.objectCursor || cp.cursor))
				await options.onObjectScan?.(object);
			for (const message of result.messages) errors.push(`${object?.name ?? "database"}: ${message}`);
			if (result.phase === "timed_out" || result.phase === "cancelled" || result.phase === "unavailable")
				phase = result.phase;
			if (result.status === "complete") phase = "complete";
			else if (result.status !== "running" && !result.hasMore) {
				phase = "degraded";
				const indexes = cp.unverifiedIndexes;
				reason =
					indexes.length > 0
						? `${result.status}: not verifiable with bounded probes: ${indexes.join(", ")}`
						: result.status;
			}
			await emit();
			if (!result.hasMore || phase !== "running") break;
		}
		if (phase === "running") reason = "maintenance object budget exhausted at an object checkpoint";
	} catch (error) {
		reason = error instanceof Error ? error.message : String(error);
		phase =
			error instanceof DbOwnerDeadlineError || /deadline/i.test(reason)
				? "timed_out"
				: options.signal?.aborted
					? "cancelled"
					: "unavailable";
		errors.push(reason);
	}
	await emit();
	return progress();
}
export interface MigrationVerifyCheckpoint {
	readonly attemptCount: number;
	readonly status: IntegrityCheckpointStatus;
	readonly updatedAt?: string;
}
export async function readMigrationVerifyCheckpoint(
	owner: DbOwnerClient,
	key = "database.migration-verify",
	deadlineMs = 5_000,
): Promise<MigrationVerifyCheckpoint> {
	const cp = await getCheckpoint(owner, checkpointKey(key), { deadlineMs });
	return cp === undefined
		? { attemptCount: 0, status: "running" }
		: { attemptCount: cp.attemptCount, status: cp.status, updatedAt: cp.updatedAt };
}
export async function incrementMigrationVerifyAttempt(
	owner: DbOwnerClient,
	key = "database.migration-verify",
	deadlineMs = 5_000,
): Promise<number> {
	return (await startMigrationVerifyAttempt(owner, key, deadlineMs)).checkpoint.attemptCount;
}
export async function startMigrationVerifyAttempt(
	owner: DbOwnerClient,
	key: string,
	deadlineMs: number,
	verifierEpoch?: number,
): Promise<IntegrityCheckpointAttemptResponse> {
	const cp = await readMigrationVerifyCheckpoint(owner, key, deadlineMs);
	return await runOwnerJob<IntegrityCheckpointAttemptResponse>(
		owner,
		maintenanceOwnerRequest({
			op: "integrity.checkpointAttempt",
			payload: {
				requestId: randomUUID(),
				now: new Date().toISOString(),
				principal: INTEGRITY_PRINCIPAL,
				checkpointKey: checkpointKey(key),
				expectedStatus: cp.status,
				...(verifierEpoch === undefined ? {} : { verifierEpoch }),
			},
		}),
		"integrity.checkpointAttempt",
		"maintenance",
		{ deadlineMs },
	);
}
export async function markMigrationVerifyTerminal(
	owner: DbOwnerClient,
	status: typeof MIGRATION_VERIFY_PARKED_STATUS | typeof MIGRATION_VERIFY_FAILED_STATUS | "complete",
	key = "database.migration-verify",
	deadlineMs = 5_000,
): Promise<void> {
	const cp = await readMigrationVerifyCheckpoint(owner, key, deadlineMs);
	await writeMigrationVerifyCheckpoint(owner, key, cp.status, status, { deadlineMs });
}
export async function settleMigrationVerifyAttempt(
	owner: DbOwnerClient,
	verification: MigrationVerifierResult,
	signal?: AbortSignal,
): Promise<void> {
	const status =
		verification.check == null ? "running" : verification.check.ok ? "complete" : MIGRATION_VERIFY_FAILED_STATUS;
	await writeMigrationVerifyCheckpoint(
		owner,
		verification.verifier.checkpointKey,
		"running",
		status,
		{ deadlineMs: 5_000, signal },
		verification,
	);
}
async function writeMigrationVerifyCheckpoint(
	owner: DbOwnerClient,
	key: string,
	expectedStatus: IntegrityCheckpointStatus,
	status: IntegrityCheckpointStatus,
	options: DbOwnerMaintenanceOptions,
	verification?: MigrationVerifierResult,
): Promise<void> {
	await runOwnerJob<IntegrityCheckpointTerminalResponse>(
		owner,
		maintenanceOwnerRequest({
			op: "integrity.checkpointTerminal",
			payload: {
				requestId: randomUUID(),
				now: new Date().toISOString(),
				principal: INTEGRITY_PRINCIPAL,
				checkpointKey: checkpointKey(key),
				expectedStatus,
				status,
				...(verification === undefined ? {} : { verification }),
			},
		}),
		"integrity.checkpointTerminal",
		"maintenance",
		options,
	);
}
export const PARKED_RESOLUTION_COMMIT_MS = 5_000;

export interface ParkedMigrationResolution {
	readonly requestId: string;
	readonly actor: string;
	readonly reason: string;
	readonly deadlineMs: number;
}

export const committedFullIntegrityBudget = (deadlineMs: number) => ({
	...fullIntegrityBudget(Math.max(1_000, deadlineMs - PARKED_RESOLUTION_COMMIT_MS)),
	maxRows: MAINTENANCE_CAPS.maxBudgetRows,
});

export function parkedResolutionPayload(
	key: string,
	resolution: ParkedMigrationResolution,
): IntegrityCheckpointResolveParkedRequest {
	return {
		requestId: resolution.requestId,
		now: new Date().toISOString(),
		principal: INTEGRITY_PRINCIPAL,
		checkpointKey: checkpointKey(key),
		actor: resolution.actor,
		reason: resolution.reason,
		budget: committedFullIntegrityBudget(resolution.deadlineMs),
	};
}

export async function resolveParkedMigrationVerify(
	owner: DbOwnerClient,
	key: string,
	request: ParkedMigrationResolution & Pick<DbOwnerMaintenanceOptions, "signal" | "onDispatchedFailure">,
): Promise<IntegrityCheckpointResolveParkedResponse> {
	return await runOwnerJob<IntegrityCheckpointResolveParkedResponse>(
		owner,
		maintenanceOwnerRequest({
			op: "integrity.checkpointResolveParked",
			payload: parkedResolutionPayload(key, request),
		}),
		"integrity.checkpointResolveParked",
		"maintenance",
		{
			deadlineMs: request.deadlineMs,
			estimatedWorkUnits: 64,
			admission: "reject",
			signal: request.signal,
			onDispatchedFailure: request.onDispatchedFailure,
			waitForOwnerCompletionOnDeadline: true,
		},
	);
}
