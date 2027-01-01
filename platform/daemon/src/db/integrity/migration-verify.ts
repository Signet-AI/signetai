import type { DbOwnerClient } from "../owner/client";
import { DB_OWNER_MAX_MAINTENANCE_DEADLINE_MS } from "../owner/protocol";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
	incrementMigrationVerifyAttempt,
	markMigrationVerifyTerminal,
	MIGRATION_VERIFY_FAILED_STATUS,
	MIGRATION_VERIFY_PARKED_STATUS,
	readMigrationVerifyCheckpoint,
	resolveParkedMigrationVerify,
	settleMigrationVerifyAttempt,
	startMigrationVerifyAttempt,
	type MigrationVerifyCheckpoint,
	type ParkedMigrationResolution,
} from "./incremental";
import {
	checkStatus,
	integritySweepBefore,
	getDatabaseIntegrityStatus,
	discardIntegritySweepVerdict,
	type DatabaseIntegrityProgress,
	type IntegrityCheckStatus,
} from "./integrity";
import { MIGRATION_VERIFY_OPERATOR_COMMAND } from "./migration-verify-command";
import { verifyWithHelper } from "./migration-verifier-process";
import { runOwnerJob } from "../maintenance/maintenance";
import { maintenanceOwnerRequest } from "../maintenance/core-operation";
import { INTEGRITY_PRINCIPAL, committedFullIntegrityBudget, fullIntegrityBudget, integrityBudget } from "./incremental";
import {
	MAINTENANCE_CAPS,
	type IntegrityCheckpointResolveParkedResponse,
	type IntegrityCheckResponse,
	type IntegrityFullCheckResponse,
	type MaintenanceCommand,
	type MigrationVerifier,
	type OperationOutcome,
} from "@signet/core-binding";

export const MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS = 300_000;
export const MIGRATION_VERIFY_RETRY_INTERVAL_MS = 30 * 60_000;
export const MIGRATION_VERIFY_MAX_INCOMPLETE_ATTEMPTS = 8;
export const MIGRATION_VERIFY_SETUP_REJECTION_MAX_ATTEMPTS = 3;
const MIGRATION_VERIFY_SCAN_BYTES_PER_SECOND = 64 * 1024 * 1024;
export { MIGRATION_VERIFY_PARKED_STATUS, MIGRATION_VERIFY_FAILED_STATUS, MIGRATION_VERIFY_OPERATOR_COMMAND };
export const MIGRATION_VERIFY_OPERATOR_GUIDANCE = `Run \`${MIGRATION_VERIFY_OPERATOR_COMMAND}\` to re-verify the database and release the retained rollback backup.`;

export function migrationVerifyVerdictPath(backupPath: string): string {
	return `${backupPath}.verdict.json`;
}

function cutAtBytes(text: string, limit: number): string {
	let bytes = 0;
	let out = "";
	for (const char of text) {
		bytes += Buffer.byteLength(char);
		if (bytes > limit) return out;
		out += char;
	}
	return out;
}

export function readMigrationVerifySidecarStatus(backupPath: string): string | undefined {
	try {
		const parsed = JSON.parse(readFileSync(migrationVerifyVerdictPath(backupPath), "utf8")) as {
			status?: unknown;
		};
		return typeof parsed.status === "string" ? parsed.status : undefined;
	} catch {
		return undefined;
	}
}

function writeMigrationVerifyTerminalVerdict(
	backupPath: string,
	status: typeof MIGRATION_VERIFY_PARKED_STATUS | typeof MIGRATION_VERIFY_FAILED_STATUS,
	messages: readonly string[],
	log?: (message: string, details?: Record<string, unknown>) => void,
): boolean {
	const verdictPath = migrationVerifyVerdictPath(backupPath);
	const tempPath = `${verdictPath}.tmp-${process.pid}`;
	const verdict = {
		status,
		classifiedAt: new Date().toISOString(),
		findingsCount: messages.length,
		firstFinding: messages[0] === undefined ? undefined : cutAtBytes(messages[0].replace(/\s+/g, " ").trim(), 300),
	};
	try {
		writeFileSync(tempPath, `${JSON.stringify(verdict)}\n`, "utf8");
		renameSync(tempPath, verdictPath);
		return true;
	} catch (error) {
		log?.("Migration integrity terminal verdict sidecar write failed", {
			status,
			verdictPath,
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
}

export interface MigrationVerifyResult {
	readonly phase: "pass" | "incomplete" | "failed";
	readonly admitted: boolean;
	readonly messages: readonly string[];
	readonly elapsedMs: number;
	readonly attemptDeadlineMs: number;
}

export interface MigrationVerifyOptions {
	readonly owner: DbOwnerClient;
	readonly attemptDeadlineMs?: number;
	readonly onProgress?: (result: MigrationVerifyResult) => void | Promise<void>;
	readonly onWorkerSettled?: () => void | Promise<void>;
	readonly onAdmissionFailure?: (error: unknown) => void;
}

export function migrationVerifyAttemptDeadlineMs(databaseSizeBytes: number): number {
	const sizeBytes = Number.isFinite(databaseSizeBytes) ? Math.max(0, databaseSizeBytes) : 0;
	const sizeAllowanceMs = Math.ceil(sizeBytes / MIGRATION_VERIFY_SCAN_BYTES_PER_SECOND) * 1000;
	const sizeDerivedBudgetMs = MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS + sizeAllowanceMs;
	return Math.min(
		Math.max(sizeDerivedBudgetMs, MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS),
		DB_OWNER_MAX_MAINTENANCE_DEADLINE_MS,
	);
}

type SqliteErrorCode = string | number;

function sqliteErrorCode(error: unknown): SqliteErrorCode | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const record = error as Record<string, unknown>;
	const value = record.sqliteCode ?? record.code;
	return typeof value === "string" || typeof value === "number" ? value : undefined;
}

function isSqliteCorruptionCode(code: SqliteErrorCode): boolean {
	if (typeof code === "number") return (code & 0xff) === 11 || (code & 0xff) === 26;
	const normalized = code.toUpperCase();
	return (
		normalized === "11" ||
		normalized === "26" ||
		normalized.startsWith("SQLITE_CORRUPT") ||
		normalized === "SQLITE_NOTADB"
	);
}

function isCorruptionError(error: unknown): boolean {
	const code = sqliteErrorCode(error);
	if (code !== undefined) return isSqliteCorruptionCode(code);
	const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
	return ["database disk image is malformed", "file is not a database", "database disk image malformed"].some(
		(signature) => message.includes(signature),
	);
}

async function integrityAttempt(
	check: () => Promise<IntegrityCheckResponse>,
): Promise<Pick<MigrationVerifyResult, "phase" | "messages">> {
	try {
		const { phase, ok, messages } = await check();
		return { phase: phase !== "complete" ? "incomplete" : ok ? "pass" : "failed", messages };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const isDeadline = message.includes("exceeded its deadline") || message.includes("DB_OWNER_DEADLINE");
		return { phase: isDeadline || !isCorruptionError(error) ? "incomplete" : "failed", messages: [message] };
	}
}

export async function runMigrationIntegrityVerify(options: MigrationVerifyOptions): Promise<MigrationVerifyResult> {
	const attemptDeadlineMs = options.attemptDeadlineMs ?? MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS;
	const startedAt = Date.now();
	let admitted = true;
	const attempt = await integrityAttempt(() =>
		runOwnerJob<IntegrityCheckResponse>(
			options.owner,
			maintenanceOwnerRequest({
				op: "integrity.check",
				payload: { principal: INTEGRITY_PRINCIPAL, mode: "full", budget: fullIntegrityBudget(attemptDeadlineMs) },
			}),
			"integrity.migration-verify.global",
			"maintenance",
			{
				deadlineMs: attemptDeadlineMs,
				estimatedWorkUnits: 64,
				admission: "reject",
				onOwnerJobSettled: options.onWorkerSettled,
				onOwnerJobAdmissionFailure: (error): void => {
					admitted = false;
					options.onAdmissionFailure?.(error);
				},
			},
		),
	);
	const result: MigrationVerifyResult = {
		...attempt,
		admitted,
		elapsedMs: Date.now() - startedAt,
		attemptDeadlineMs,
	};
	await options.onProgress?.(result);
	return result;
}

export interface MigrationVerifyCheckpointStore {
	readonly read: () => Promise<MigrationVerifyCheckpoint>;
	readonly incrementIncompleteAttempt: () => Promise<number>;
	readonly markTerminal: (
		status: typeof MIGRATION_VERIFY_PARKED_STATUS | typeof MIGRATION_VERIFY_FAILED_STATUS | "complete",
	) => Promise<void>;
}

export interface MigrationVerifyGateOptions {
	readonly owner: DbOwnerClient;
	readonly backupPath: string;
	readonly supervisor?: { readonly database: string; readonly signal: AbortSignal; readonly onStart: () => void };
	readonly databaseSizeBytes?: number;
	readonly checkpointStore?: MigrationVerifyCheckpointStore;
	readonly runAttempt?: () => Promise<MigrationVerifyResult>;
	readonly pruneBackup: () => unknown;
	readonly scheduleNextAttempt?: (callback: () => void, delayMs: number) => void;
	readonly onProgress?: (result: MigrationVerifyResult) => void | Promise<void>;
	readonly onWorkerSettled?: () => void | Promise<void>;
	readonly onAdmissionFailure?: (error: unknown) => void;
	readonly publishStatus?: (
		state: "healthy" | "corrupt" | "degraded",
		messages?: readonly string[],
		repairGuidance?: string,
	) => void;
	readonly armWriteBlock?: () => void;
	readonly resetGlobalLatch?: () => void;
	readonly log?: (message: string, details?: Record<string, unknown>) => void;
	readonly continuation?: () => Promise<MigrationVerifyGateResult>;
	readonly onContinuationRejection?: (callback: () => Promise<unknown>, error: unknown) => void;
}

export interface MigrationVerifyGateResult {
	readonly phase: MigrationVerifyResult["phase"] | "parked" | "terminal";
	readonly attemptCount: number;
	readonly admitted: boolean;
	readonly scheduled: boolean;
}

function defaultScheduleNextAttempt(callback: () => void): void {
	const timer = setTimeout(callback, MIGRATION_VERIFY_RETRY_INTERVAL_MS);
	(timer as unknown as { unref?: () => void }).unref?.();
}

export function migrationVerifyCheckpointKey(backupPath: string): string {
	return `database.migration-verify:${basename(backupPath)}`;
}

function ownerCheckpointStore(owner: DbOwnerClient, backupPath: string): MigrationVerifyCheckpointStore {
	const checkpointKey = migrationVerifyCheckpointKey(backupPath);
	return {
		read: () => readMigrationVerifyCheckpoint(owner, checkpointKey, MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS),
		incrementIncompleteAttempt: () =>
			incrementMigrationVerifyAttempt(owner, checkpointKey, MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS),
		markTerminal: (status) =>
			markMigrationVerifyTerminal(owner, status, checkpointKey, MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS),
	};
}

export interface MigrationVerifySetupRetryOptions {
	readonly run: () => Promise<unknown>;
	readonly publishStatus?: (state: "degraded", messages: readonly string[]) => void;
	readonly scheduleNextAttempt?: (callback: () => void, delayMs: number) => void;
	readonly logWarn?: (message: string, details: Record<string, unknown>) => void;
	readonly logError?: (message: string, error: Error, details: Record<string, unknown>) => void;
}

export interface MigrationVerifySetupRetryController {
	readonly run: () => void;
	readonly handleRejection: (callback: () => Promise<unknown>, error: unknown) => void;
}
export function createMigrationVerifySetupRetry(
	options: MigrationVerifySetupRetryOptions,
): MigrationVerifySetupRetryController {
	const schedule = options.scheduleNextAttempt ?? defaultScheduleNextAttempt;
	let rejectionAttempts = 0;

	const handleRejection = (callback: () => Promise<unknown>, error: unknown): void => {
		const attemptCount = rejectionAttempts + 1;
		rejectionAttempts = attemptCount;
		const rejectionError = error instanceof Error ? error : new Error(String(error));
		options.publishStatus?.("degraded", ["degraded:integrity-unverified"]);
		if (attemptCount >= MIGRATION_VERIFY_SETUP_REJECTION_MAX_ATTEMPTS) {
			options.logError?.("Migration integrity verify setup rejected; retry cap reached", rejectionError, {
				attemptCount,
				maxAttempts: MIGRATION_VERIFY_SETUP_REJECTION_MAX_ATTEMPTS,
			});
			return;
		}
		options.logWarn?.("Migration integrity verify setup rejected; retry scheduled", {
			attemptCount,
			retryDelayMs: MIGRATION_VERIFY_RETRY_INTERVAL_MS,
			error: rejectionError.message,
		});
		schedule(() => run(callback), MIGRATION_VERIFY_RETRY_INTERVAL_MS);
	};
	const run = (callback: () => Promise<unknown>): void => {
		void Promise.resolve()
			.then(callback)
			.then(() => {
				rejectionAttempts = 0;
			})
			.catch((error: unknown) => handleRejection(callback, error));
	};

	return {
		run: () => run(options.run),
		handleRejection,
	};
}
export async function runMigrationIntegrityVerifyGate(
	options: MigrationVerifyGateOptions,
): Promise<MigrationVerifyGateResult> {
	const startedAt = Date.now();
	try {
		return await verifyMigrationIntegrity(options);
	} catch (error) {
		if (!isCorruptionError(error)) throw error;
		await recordMigrationVerifyFailure(options, async () => {}, {
			phase: "failed",
			admitted: false,
			messages: [error instanceof Error ? error.message : String(error)],
			elapsedMs: Date.now() - startedAt,
			attemptDeadlineMs: MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS,
		});
		return { phase: "failed", attemptCount: 0, admitted: false, scheduled: false };
	}
}

async function runSupervisedAttempt(
	options: MigrationVerifyGateOptions,
	supervisor: NonNullable<MigrationVerifyGateOptions["supervisor"]>,
	verifier: MigrationVerifier,
	attemptDeadlineMs: number,
): Promise<MigrationVerifyResult> {
	const startedAt = Date.now();
	let check: IntegrityCheckResponse | undefined;
	let messages: readonly string[] = [];
	try {
		try {
			check = await verifyWithHelper({
				...supervisor,
				owner: options.owner,
				verifier,
				budget: fullIntegrityBudget(attemptDeadlineMs),
				log: options.log,
			});
			messages = check.messages;
		} catch (error) {
			messages = [error instanceof Error ? error.message : String(error)];
		}
		try {
			supervisor.signal.throwIfAborted();
			await settleMigrationVerifyAttempt(options.owner, { verifier, check }, supervisor.signal);
		} catch (error) {
			if (isCorruptionError(error)) throw error;
			check = undefined;
			messages = [...messages, error instanceof Error ? error.message : String(error)];
		}
		const result: MigrationVerifyResult = {
			phase: check === undefined ? "incomplete" : check.ok ? "pass" : "failed",
			admitted: true,
			messages,
			elapsedMs: Date.now() - startedAt,
			attemptDeadlineMs,
		};
		await options.onProgress?.(result);
		return result;
	} finally {
		await options.onWorkerSettled?.();
	}
}

async function verifyMigrationIntegrity(options: MigrationVerifyGateOptions): Promise<MigrationVerifyGateResult> {
	const store = options.checkpointStore ?? ownerCheckpointStore(options.owner, options.backupPath);
	const checkpoint = await store.read();
	if (checkpoint.status === MIGRATION_VERIFY_PARKED_STATUS || checkpoint.status === MIGRATION_VERIFY_FAILED_STATUS) {
		const failed = checkpoint.status === MIGRATION_VERIFY_FAILED_STATUS;
		if (failed) options.publishStatus?.("corrupt", ["global integrity verification previously failed"]);
		else
			options.publishStatus?.(
				"degraded",
				[MIGRATION_VERIFY_PARKED_STATUS, MIGRATION_VERIFY_OPERATOR_GUIDANCE],
				MIGRATION_VERIFY_OPERATOR_GUIDANCE,
			);
		if (failed) options.armWriteBlock?.();
		options.log?.("Migration integrity verify terminal state retained", {
			phase: checkpoint.status,
			attemptCount: checkpoint.attemptCount,
		});
		return { phase: "terminal", attemptCount: checkpoint.attemptCount, admitted: false, scheduled: false };
	}
	if (checkpoint.status === "complete") {
		await completeMigrationVerifyPass(
			options,
			async () => {},
			{ phase: "pass", admitted: false, messages: [], elapsedMs: 0, attemptDeadlineMs: 0 },
			sweepBefore(checkpoint),
		);
		return { phase: "pass", attemptCount: checkpoint.attemptCount, admitted: false, scheduled: false };
	}

	const attemptDeadlineMs = migrationVerifyAttemptDeadlineMs(options.databaseSizeBytes ?? 0);
	const supervisor = options.supervisor;
	if (supervisor === undefined) options.publishStatus?.("degraded", ["degraded:integrity-unverified"]);
	supervisor?.signal.throwIfAborted();
	const ownerEpoch = supervisor === undefined ? undefined : options.owner.health().coreEpoch;
	if (supervisor !== undefined && ownerEpoch === undefined)
		throw new Error("Migration verifier requires a live owner epoch");
	const started =
		ownerEpoch === undefined
			? undefined
			: await startMigrationVerifyAttempt(
					options.owner,
					migrationVerifyCheckpointKey(options.backupPath),
					5_000,
					ownerEpoch,
				);
	const attemptCount = started?.checkpoint.attemptCount ?? (await store.incrementIncompleteAttempt());
	const verifier = started?.verifier;
	if (verifier == null && supervisor !== undefined)
		options.publishStatus?.("degraded", ["degraded:integrity-unverified"]);
	if (verifier != null) supervisor?.onStart();
	const previousSweep = getDatabaseIntegrityStatus().incrementalProgress;
	const result =
		verifier != null && supervisor !== undefined
			? await runSupervisedAttempt(options, supervisor, verifier, attemptDeadlineMs)
			: await (
					options.runAttempt ??
					(() =>
						runMigrationIntegrityVerify({
							owner: options.owner,
							attemptDeadlineMs,
							onProgress: options.onProgress,
							onWorkerSettled: options.onWorkerSettled,
							onAdmissionFailure: options.onAdmissionFailure,
						}))
				)();
	if (options.runAttempt !== undefined) await options.onProgress?.(result);

	if (result.phase === "pass") {
		await completeMigrationVerifyPass(
			options,
			verifier == null ? () => store.markTerminal("complete") : async () => {},
			result,
			previousSweep,
		);
		return { phase: "pass", attemptCount, admitted: result.admitted, scheduled: false };
	}
	if (result.phase === "failed") {
		await recordMigrationVerifyFailure(
			options,
			verifier == null ? () => store.markTerminal(MIGRATION_VERIFY_FAILED_STATUS) : async () => {},
			result,
		);
		return { phase: "failed", attemptCount, admitted: result.admitted, scheduled: false };
	}
	if (supervisor?.signal.aborted)
		return { phase: "incomplete", attemptCount, admitted: result.admitted, scheduled: false };
	if (verifier != null) options.publishStatus?.("degraded", ["degraded:integrity-unverified"]);

	options.log?.("degraded:integrity-unverified", {
		attemptCount,
		rollbackBackup: "retained",
	});
	if (attemptCount >= MIGRATION_VERIFY_MAX_INCOMPLETE_ATTEMPTS) {
		writeMigrationVerifyTerminalVerdict(
			options.backupPath,
			MIGRATION_VERIFY_PARKED_STATUS,
			result.messages,
			options.log,
		);
		await store.markTerminal(MIGRATION_VERIFY_PARKED_STATUS);
		options.publishStatus?.(
			"degraded",
			[MIGRATION_VERIFY_PARKED_STATUS, MIGRATION_VERIFY_OPERATOR_GUIDANCE],
			MIGRATION_VERIFY_OPERATOR_GUIDANCE,
		);
		options.log?.("degraded:integrity-unverified", {
			attemptCount,
			rollbackBackup: "retained",
			operatorSignal: true,
		});
		return { phase: "parked", attemptCount, admitted: result.admitted, scheduled: false };
	}

	const schedule = options.scheduleNextAttempt ?? defaultScheduleNextAttempt;
	const continuation = options.continuation ?? (() => runMigrationIntegrityVerifyGate(options));
	schedule(() => {
		void continuation().catch((error) => {
			if (options.onContinuationRejection !== undefined) {
				options.onContinuationRejection(continuation, error);
				return;
			}
			options.log?.("Migration integrity verify continuation rejected", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}, MIGRATION_VERIFY_RETRY_INTERVAL_MS);
	options.log?.("Migration integrity verify incomplete; next attempt scheduled", {
		attemptCount,
		intervalMs: MIGRATION_VERIFY_RETRY_INTERVAL_MS,
		elapsedMs: result.elapsedMs,
	});
	return { phase: "incomplete", attemptCount, admitted: result.admitted, scheduled: true };
}

type MigrationVerifyOutcomeEffects = Pick<
	MigrationVerifyGateOptions,
	"backupPath" | "pruneBackup" | "publishStatus" | "armWriteBlock" | "resetGlobalLatch" | "log"
>;

const sweepBefore = ({ updatedAt }: MigrationVerifyCheckpoint): DatabaseIntegrityProgress | null =>
	updatedAt === undefined ? null : integritySweepBefore(Date.parse(updatedAt));

async function completeMigrationVerifyPass(
	effects: MigrationVerifyOutcomeEffects,
	recordComplete: () => Promise<unknown>,
	result: MigrationVerifyResult,
	previousSweep: DatabaseIntegrityProgress | null,
): Promise<void> {
	await rm(migrationVerifyVerdictPath(effects.backupPath), { force: true });
	await recordComplete();
	try {
		await effects.pruneBackup();
	} catch (error) {
		effects.log?.("Global integrity check passed but rollback backup prune failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		throw error;
	}
	discardIntegritySweepVerdict(previousSweep);
	if (getDatabaseIntegrityStatus().state !== "corrupt") effects.resetGlobalLatch?.();
	effects.publishStatus?.("healthy");
	effects.log?.("Global integrity check passed; rollback backup pruned", { elapsedMs: result.elapsedMs });
}

async function recordMigrationVerifyFailure(
	effects: MigrationVerifyOutcomeEffects,
	recordFailed: () => Promise<unknown>,
	result: MigrationVerifyResult,
): Promise<boolean> {
	effects.publishStatus?.("corrupt", result.messages);
	const stored = writeMigrationVerifyTerminalVerdict(
		effects.backupPath,
		MIGRATION_VERIFY_FAILED_STATUS,
		result.messages,
		effects.log,
	);
	effects.armWriteBlock?.();
	let persistenceError: unknown;
	try {
		await recordFailed();
	} catch (error) {
		persistenceError = error;
		effects.log?.("Global integrity check failed; terminal checkpoint persistence rejected", {
			error: error instanceof Error ? error.message : String(error),
			status: MIGRATION_VERIFY_FAILED_STATUS,
		});
	}
	if (persistenceError !== undefined) throw persistenceError;
	effects.log?.("Global integrity check FAILED; rollback backup retained", {
		messages: result.messages,
		elapsedMs: result.elapsedMs,
	});
	return stored;
}

export type ParkedMigrationReverifyRefusal =
	| "unavailable"
	| "in_progress"
	| "no_backup"
	| "not_parked"
	| "failed_terminal";

export class ParkedMigrationReverifyRefused extends Error {
	constructor(
		readonly reason: ParkedMigrationReverifyRefusal,
		message: string,
	) {
		super(message);
		this.name = "ParkedMigrationReverifyRefused";
	}
}

export const MAX_REVERIFY_REASON_BYTES = 2000;

export function parkedReverifyOutcome(result: ParkedMigrationReverifyResult): OperationOutcome {
	if (result.status === "pass") return { status: "completed" };
	const reason = result.messages.join("; ");
	return result.status === "failed"
		? { status: "failed", code: "integrity_failed", reason }
		: { status: "unavailable", reason, retryAfterMs: 1000 };
}

export function parkedReverifyRefusal(error: ParkedMigrationReverifyRefused) {
	const outcome: OperationOutcome = { status: "refused", kind: "conflict", reason: error.message };
	return { error: error.message, reason: error.reason, outcome };
}

export interface ParkedMigrationVerification {
	readonly readCheckpoint: (key: string) => Promise<MigrationVerifyCheckpoint>;
	readonly resolveParked: (
		key: string,
		resolution: ParkedMigrationResolution,
	) => Promise<IntegrityCheckpointResolveParkedResponse>;
	readonly checkPending?: (deadlineMs: number) => Promise<IntegrityCheckResponse>;
	readonly pendingBackupPath: () => string | null;
	readonly databaseSizeBytes: () => Promise<number>;
	readonly pruneBackup: (backupPath: string) => readonly string[];
	readonly publishStatus?: MigrationVerifyGateOptions["publishStatus"];
	readonly armWriteBlock?: () => void;
	readonly resetGlobalLatch?: () => void;
	readonly log?: (message: string, details?: Record<string, unknown>) => void;
	readonly onStart?: () => void;
	readonly onSettle?: () => void;
	readonly resweep?: () => void;
}

export interface ParkedMigrationReverifyRuntime
	extends Omit<ParkedMigrationVerification, "readCheckpoint" | "resolveParked" | "checkPending"> {
	readonly owner: DbOwnerClient;
}

export interface ParkedMigrationReverifyRequest {
	readonly actor: string;
	readonly reason: string;
}

export interface ParkedMigrationReverifyResult {
	readonly status: "pass" | "failed" | "incomplete";
	readonly checkpointKey: string;
	readonly checkpointStatus: string;
	readonly backup: string;
	readonly releasedBackups: readonly string[];
	readonly resultStored: boolean;
	readonly messages: readonly string[];
	readonly elapsedMs: number;
	readonly attemptDeadlineMs: number;
	readonly auditId: string | null;
	readonly migrationBackupPending: boolean;
	readonly ftsStartupRecovery: "next_start" | "blocked";
}

let parkedReverifyRuntime: ParkedMigrationReverifyRuntime | null = null;
let parkedReverifyInFlight: AbortController | null = null;

export function registerParkedMigrationReverify(runtime: ParkedMigrationReverifyRuntime | null): void {
	parkedReverifyRuntime = runtime;
}

export function cancelParkedMigrationReverify(reason = "Daemon is shutting down"): void {
	parkedReverifyInFlight?.abort(new Error(reason));
}

async function withManualVerification<Result>(
	run: (runtime: ParkedMigrationReverifyRuntime, signal: AbortSignal) => Promise<Result>,
): Promise<Result> {
	const runtime = parkedReverifyRuntime;
	if (runtime === null)
		throw new ParkedMigrationReverifyRefused("unavailable", "Integrity maintenance has not started yet; retry shortly");
	if (parkedReverifyInFlight !== null)
		throw new ParkedMigrationReverifyRefused("in_progress", "A manual integrity verification is already running");
	const controller = new AbortController();
	parkedReverifyInFlight = controller;
	try {
		return await run(runtime, controller.signal);
	} finally {
		parkedReverifyInFlight = null;
	}
}

export async function reverifyParkedMigration(
	request: ParkedMigrationReverifyRequest,
): Promise<ParkedMigrationReverifyResult> {
	return await withManualVerification((runtime, signal) =>
		verifyParkedMigration(
			{
				...runtime,
				readCheckpoint: (key) => readMigrationVerifyCheckpoint(runtime.owner, key, 5_000),
				resolveParked: (key, resolution) =>
					resolveParkedMigrationVerify(runtime.owner, key, {
						...resolution,
						signal,
						onDispatchedFailure: runtime.resweep,
					}),
			},
			request,
		),
	);
}

export interface OperatorIntegrityCheckResult {
	readonly ok: boolean;
	readonly messages: readonly string[];
	readonly quickCheck: IntegrityCheckStatus;
	readonly fullCheck: IntegrityCheckStatus;
	readonly clearedFindings: readonly string[];
}

const manualActor = (actor: string): string => cutAtBytes(actor.trim(), 200) || "operator";

export async function runOperatorIntegrityCheck(
	request: ParkedMigrationReverifyRequest,
): Promise<OperatorIntegrityCheckResult> {
	return await withManualVerification(async (runtime, signal) => {
		const { owner } = runtime;
		runtime.onStart?.();
		try {
			const previousSweep = getDatabaseIntegrityStatus().incrementalProgress;
			const deadlineMs = migrationVerifyAttemptDeadlineMs(await runtime.databaseSizeBytes());
			const submit = <Response>(
				command: MaintenanceCommand,
				jobDeadlineMs = deadlineMs,
				onDispatchedFailure?: () => void,
			): Promise<Response> =>
				runOwnerJob<Response>(owner, maintenanceOwnerRequest(command), command.op, "maintenance", {
					deadlineMs: jobDeadlineMs,
					estimatedWorkUnits: 64,
					admission: "reject",
					signal,
					onDispatchedFailure,
					waitForOwnerCompletionOnDeadline: true,
				});
			const principal = INTEGRITY_PRINCIPAL;
			const budget = committedFullIntegrityBudget(deadlineMs);
			const { initialization, staleEpoch } = owner.health();
			const recordable = initialization === "ready" && staleEpoch !== true;
			const { check, clearedFindings, sweepRestarted } = recordable
				? await submit<IntegrityFullCheckResponse>(
						{
							op: "integrity.fullCheck",
							payload: {
								requestId: randomUUID(),
								now: new Date().toISOString(),
								principal,
								actor: manualActor(request.actor),
								reason: cutAtBytes(request.reason.trim(), MAX_REVERIFY_REASON_BYTES) || "manual integrity check",
								budget,
							},
						},
						deadlineMs,
						runtime.resweep,
					)
				: {
						check: await submit<IntegrityCheckResponse>({
							op: "integrity.check",
							payload: { principal, mode: "full", budget },
						}),
						clearedFindings: [],
						sweepRestarted: false,
					};
			const fullCheck = checkStatus(check);
			const quickCheck = fullCheck.ok
				? fullCheck
				: await submit<IntegrityCheckResponse>(
						{
							op: "integrity.check",
							payload: { principal, mode: "quick", budget: integrityBudget(MAINTENANCE_CAPS.maxDeadlineMs) },
						},
						MAINTENANCE_CAPS.maxDeadlineMs,
					).then(checkStatus, (error: unknown) => ({
						ok: false,
						messages: [error instanceof Error ? error.message : String(error)],
					}));
			if (fullCheck.ok) discardIntegritySweepVerdict(previousSweep);
			if (sweepRestarted) runtime.resweep?.();
			runtime.log?.("Manual database integrity check finished", {
				ok: fullCheck.ok,
				problems: fullCheck.messages.length,
				clearedFindings,
			});
			return { ok: fullCheck.ok, messages: fullCheck.messages, quickCheck, fullCheck, clearedFindings };
		} finally {
			runtime.onSettle?.();
		}
	});
}

export async function verifyParkedMigration(
	runtime: ParkedMigrationVerification,
	request: ParkedMigrationReverifyRequest,
): Promise<ParkedMigrationReverifyResult> {
	const backupPath = runtime.pendingBackupPath();
	if (backupPath === null)
		throw new ParkedMigrationReverifyRefused("no_backup", "No migration rollback backup is awaiting verification");
	const key = migrationVerifyCheckpointKey(backupPath);
	const checkpoint = await runtime.readCheckpoint(key);
	if (checkpoint.status === MIGRATION_VERIFY_FAILED_STATUS)
		throw new ParkedMigrationReverifyRefused(
			"failed_terminal",
			"Migration verification found corruption; this state is terminal. Restore the database from a verified backup.",
		);
	const { checkPending } = runtime;
	const checksPending = checkpoint.status === "running" && checkPending !== undefined;
	if (!checksPending && checkpoint.status !== MIGRATION_VERIFY_PARKED_STATUS && checkpoint.status !== "complete")
		throw new ParkedMigrationReverifyRefused(
			"not_parked",
			checkpoint.status === "running"
				? "Migration verification is still pending; the daemon verifies it automatically"
				: `Migration verification is ${checkpoint.status}, not parked`,
		);
	const actor = manualActor(request.actor);
	const reason = request.reason.trim() || "manual migration verification";
	const requestId = randomUUID();
	let releasedBackups: readonly string[] = [];
	const effects: MigrationVerifyOutcomeEffects = {
		backupPath,
		pruneBackup: () => {
			releasedBackups = runtime.pruneBackup(backupPath);
		},
		publishStatus: runtime.publishStatus,
		armWriteBlock: runtime.armWriteBlock,
		resetGlobalLatch: runtime.resetGlobalLatch,
		log: runtime.log,
	};
	const startedAt = Date.now();
	let attemptDeadlineMs = 0;
	let messages: readonly string[] = [];
	let status: string = checkpoint.status;
	let auditId: string | null = null;
	let previousSweep = checkpoint.status === "complete" ? sweepBefore(checkpoint) : null;
	if (checksPending) {
		attemptDeadlineMs = DB_OWNER_MAX_MAINTENANCE_DEADLINE_MS;
		const attempt = await integrityAttempt(() => checkPending(attemptDeadlineMs));
		messages = attempt.messages;
		if (attempt.phase === "pass") status = "complete";
		if (attempt.phase === "failed") status = MIGRATION_VERIFY_FAILED_STATUS;
	}
	if (checkpoint.status === MIGRATION_VERIFY_PARKED_STATUS) {
		runtime.onStart?.();
		try {
			attemptDeadlineMs = migrationVerifyAttemptDeadlineMs(await runtime.databaseSizeBytes());
			try {
				previousSweep = getDatabaseIntegrityStatus().incrementalProgress;
				const resolved = await runtime.resolveParked(key, { requestId, actor, reason, deadlineMs: attemptDeadlineMs });
				status = resolved.checkpoint.status;
				messages = resolved.messages;
				auditId = resolved.auditId ?? null;
				if (resolved.sweepRestarted) runtime.resweep?.();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				runtime.log?.("Manual migration verification owner reply failed; checking durable status", {
					error: message,
				});
				status = (await runtime.readCheckpoint(key)).status;
				if (status !== "complete") messages = [message];
				if (status !== MIGRATION_VERIFY_PARKED_STATUS) auditId = `integrity:${requestId}`;
			}
		} finally {
			runtime.onSettle?.();
		}
	}
	const result: MigrationVerifyResult = {
		phase: status === "complete" ? "pass" : status === MIGRATION_VERIFY_FAILED_STATUS ? "failed" : "incomplete",
		admitted: true,
		messages,
		elapsedMs: Date.now() - startedAt,
		attemptDeadlineMs,
	};
	let resultStored = true;
	if (result.phase === "pass") await completeMigrationVerifyPass(effects, async () => {}, result, previousSweep);
	else if (result.phase === "failed")
		resultStored = (await recordMigrationVerifyFailure(effects, async () => {}, result)) || !checksPending;
	else
		runtime.log?.("Manual migration verification incomplete; checkpoint stays parked", {
			messages,
			elapsedMs: result.elapsedMs,
		});
	const pending = runtime.pendingBackupPath() !== null;
	return {
		status: result.phase,
		checkpointKey: key,
		checkpointStatus: status,
		backup: basename(backupPath),
		releasedBackups,
		resultStored,
		messages,
		elapsedMs: result.elapsedMs,
		attemptDeadlineMs,
		auditId,
		migrationBackupPending: pending,
		ftsStartupRecovery: result.phase === "pass" && !pending ? "next_start" : "blocked",
	};
}
