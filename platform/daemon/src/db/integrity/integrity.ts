import { spawnHidden as spawn, type ChildProcess } from "@signet/core";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { IntegrityCheckResponse, IntegrityTelemetryRepairResponse } from "@signet/core-binding";
import { randomUUID } from "node:crypto";
import { INTEGRITY_PRINCIPAL, integrityBudget } from "./incremental";
import { maintenanceOwnerRequest } from "../maintenance/core-operation";
import { DbOwnerDeadlineError, DbOwnerError, type DbOwnerClient, type DbOwnerHealth } from "../owner/client";
import { runOwnerJob } from "../maintenance/maintenance";
import { logger } from "../../runtime/logging/logger";
import { resolveEmbeddedWorkerPath } from "../../runtime/update/native-runtime-assets";

export type DatabaseIntegrityState = "unknown" | "healthy" | "repaired" | "corrupt" | "unavailable" | "degraded";
export type FtsVerificationStatus = "pending" | "unverifiable" | "complete";

export interface DatabaseIntegrityProgress {
	readonly checkpointKey: string;
	readonly phase: "running" | "complete" | "cancelled" | "timed_out" | "unavailable" | "degraded";
	readonly checkedObjects: number;
	readonly skippedObjects: number;
	readonly failedObjects: number;
	readonly scannedObjects?: number;
	readonly remainingObjects: number;
	readonly lastObject: string | null;
	readonly databasePagesObserved: number;
	readonly databaseBytesObserved: number;
	readonly elapsedMs: number;
	readonly ownerQueueAdmissionMs: number;
	readonly ownerExecutionMs: number;
	readonly cancellationReason: string | null;
	readonly degradationReason: string | null;
	readonly unverifiedIndexes?: readonly string[];
}

export interface IntegrityCheckStatus {
	readonly ok: boolean;
	readonly messages: readonly string[];
}

export interface DatabaseIntegrityStatus {
	readonly checkedAt: string;
	readonly state: DatabaseIntegrityState;
	readonly phase: "pending" | "running" | "complete" | "timed_out" | "degraded";
	readonly integrity: string | null;
	readonly quickCheck: IntegrityCheckStatus;
	readonly telemetryCheck: IntegrityCheckStatus;
	readonly rebuiltIndexes: readonly string[];
	readonly durationMs: number;
	readonly repairGuidance: string | null;
	readonly ownerState: string | null;
	readonly ownerGeneration: number | null;
	readonly ftsVerification: FtsVerificationStatus;
	readonly incrementalProgress: DatabaseIntegrityProgress | null;
}

const UNKNOWN_CHECK: IntegrityCheckStatus = { ok: false, messages: ["not checked"] };
const REPAIR_GUIDANCE =
	"Stop the daemon, back up the database, and run the operator integrity repair flow before restarting.";
const INTEGRITY_CHILD_ENV_KEYS = [
	"BUN_INSPECT",
	"BUN_OPTIONS",
	"NODE_OPTIONS",
	"SIGNET_INSPECTOR_HANDOFF",
	"SIGNET_INSPECTOR_PUBLIC",
	"SIGNET_INSPECTOR_PROXY_PUBLIC",
	"SIGNET_INSPECTOR_PROXY_TARGET",
] as const;
let integrityChildActive = false;

class IntegrityChildAdmissionError extends Error {
	readonly code = "INTEGRITY_CHILD_BUSY";

	constructor() {
		super("database integrity child is already running");
		this.name = "IntegrityChildAdmissionError";
	}
}

async function withIntegrityChildSlot<Result>(run: () => Promise<Result>): Promise<Result> {
	if (integrityChildActive) throw new IntegrityChildAdmissionError();
	integrityChildActive = true;
	try {
		return await run();
	} finally {
		integrityChildActive = false;
	}
}

function childHasExited(child: ChildProcess): boolean {
	return child.exitCode !== null || child.signalCode !== null;
}

function waitForChildExit(child: ChildProcess): Promise<void> {
	if (childHasExited(child)) return Promise.resolve();
	return new Promise<void>((resolve) => {
		child.once("close", () => resolve());
		if (childHasExited(child)) resolve();
	});
}

async function terminateAndReapChild(child: ChildProcess, reaped: Promise<void>): Promise<void> {
	if (!childHasExited(child)) {
		try {
			child.kill("SIGKILL");
		} catch {}
	}
	await reaped;
	await new Promise<void>((resolve) => setImmediate(resolve));
}

function integrityChildEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
	for (const key of INTEGRITY_CHILD_ENV_KEYS) delete env[key];
	return env;
}

let latestStatus: DatabaseIntegrityStatus = {
	checkedAt: "",
	state: "unknown",
	phase: "pending",
	integrity: null,
	quickCheck: UNKNOWN_CHECK,
	telemetryCheck: UNKNOWN_CHECK,
	rebuiltIndexes: [],
	durationMs: 0,
	repairGuidance: null,
	ownerState: null,
	ownerGeneration: null,
	ftsVerification: "pending",
	incrementalProgress: null,
};

type GlobalIntegrityState = "healthy" | "corrupt" | "unavailable" | "degraded";
let globalIntegrityState: GlobalIntegrityState | null = null;
let globalIntegrityMessage: string | null = null;
let globalIntegrityGuidance: string | null = null;
let incrementalIntegrityState: DatabaseIntegrityState = "unknown";
let incrementalVerdictAt = 0;
let incrementalIntegrityMessage: string | null = null;
let globalQuickCheck: IntegrityCheckStatus = UNKNOWN_CHECK;
let incrementalQuickCheck: IntegrityCheckStatus = UNKNOWN_CHECK;

function integrityVerdict(): Pick<DatabaseIntegrityStatus, "state" | "integrity" | "quickCheck" | "repairGuidance"> {
	const state = mergeIntegrityState(globalIntegrityState, incrementalIntegrityState);
	const globalWins =
		globalIntegrityState !== null &&
		INTEGRITY_STATE_SEVERITY[globalIntegrityState] >= INTEGRITY_STATE_SEVERITY[incrementalIntegrityState];
	return {
		state,
		integrity: globalWins ? globalIntegrityMessage : incrementalIntegrityMessage,
		quickCheck: globalWins ? globalQuickCheck : incrementalQuickCheck,
		repairGuidance: state === "corrupt" ? REPAIR_GUIDANCE : globalWins ? globalIntegrityGuidance : null,
	};
}

const INTEGRITY_STATE_SEVERITY: Record<DatabaseIntegrityState, number> = {
	unknown: 0,
	healthy: 1,
	repaired: 1,
	degraded: 2,
	unavailable: 3,
	corrupt: 4,
};

function mergeIntegrityState(
	globalState: GlobalIntegrityState | null,
	incrementalState: DatabaseIntegrityState,
): DatabaseIntegrityState {
	if (globalState === null) return incrementalState;
	return INTEGRITY_STATE_SEVERITY[incrementalState] > INTEGRITY_STATE_SEVERITY[globalState]
		? incrementalState
		: globalState;
}
export function resetGlobalIntegrityLatch(): void {
	globalIntegrityState = null;
	globalIntegrityMessage = null;
	globalIntegrityGuidance = null;
	globalQuickCheck = UNKNOWN_CHECK;
}

function statusWith(
	state: DatabaseIntegrityState,
	quickCheck: IntegrityCheckStatus,
	telemetryCheck: IntegrityCheckStatus,
	rebuiltIndexes: readonly string[],
	phase: DatabaseIntegrityStatus["phase"] = "complete",
	durationMs = 0,
	repairGuidance: string | null = state === "corrupt" ? REPAIR_GUIDANCE : null,
	owner?: DbOwnerClient,
): DatabaseIntegrityStatus {
	const health = owner?.health();
	return {
		checkedAt: new Date().toISOString(),
		state,
		phase,
		integrity: null,
		quickCheck,
		telemetryCheck,
		rebuiltIndexes,
		durationMs,
		repairGuidance,
		ownerState: health?.state ?? null,
		ownerGeneration: health?.generation ?? null,
		ftsVerification: latestStatus.ftsVerification,
		incrementalProgress: null,
	};
}
function boundedScanCoverage(scannedObjects: number): string[] {
	if (scannedObjects === 0) return [];
	const tables = scannedObjects === 1 ? "1 large table was" : `${scannedObjects} large tables were`;
	return [
		`${tables} verified in bounded rowid and index batches instead of quick_check; rows and index entries were cross-checked, but b-tree page structure was not`,
	];
}

export function updateDatabaseIntegrityStatus(
	progress: DatabaseIntegrityProgress,
	errors: readonly string[] = [],
	owner?: DbOwnerClient,
): void {
	const health = owner?.health();
	const failed = progress.failedObjects > 0 || errors.length > 0;
	if (health?.staleEpoch) return;
	const operationalFailure = progress.phase === "unavailable" || progress.phase === "timed_out";
	const degraded = progress.phase === "degraded" || progress.degradationReason !== null;
	const ftsVerification: FtsVerificationStatus =
		progress.skippedObjects > 0 ? "unverifiable" : progress.phase === "complete" ? "complete" : "pending";
	const state: DatabaseIntegrityState =
		operationalFailure && progress.failedObjects === 0
			? "unavailable"
			: failed
				? "corrupt"
				: degraded
					? "degraded"
					: progress.phase === "complete"
						? "healthy"
						: "unknown";
	const phase: DatabaseIntegrityStatus["phase"] =
		globalIntegrityState === "degraded"
			? "degraded"
			: progress.phase === "timed_out"
				? "timed_out"
				: progress.phase === "running"
					? "running"
					: progress.phase === "degraded"
						? "degraded"
						: "complete";
	const incrementalIntegrity =
		errors.length > 0
			? errors.join("; ")
			: failed
				? "incremental integrity check failed"
				: degraded
					? progress.degradationReason
					: operationalFailure
						? "incremental integrity check unavailable"
						: null;
	incrementalIntegrityState = state;
	incrementalVerdictAt = Date.now();
	incrementalIntegrityMessage = incrementalIntegrity;
	incrementalQuickCheck = failed
		? { ok: false, messages: errors.length > 0 ? errors : ["incremental integrity check failed"] }
		: progress.phase === "complete"
			? { ok: true, messages: boundedScanCoverage(progress.scannedObjects ?? 0) }
			: UNKNOWN_CHECK;
	latestStatus = {
		...latestStatus,
		...integrityVerdict(),
		checkedAt: new Date().toISOString(),
		phase,
		durationMs: progress.elapsedMs,
		ownerState: health?.state ?? latestStatus.ownerState,
		ownerGeneration: health?.generation ?? latestStatus.ownerGeneration,
		ftsVerification,
		incrementalProgress: progress,
	};
}
export function degradedIntegritySweepBefore(verifiedAt: number): DatabaseIntegrityProgress | null {
	return incrementalIntegrityState === "degraded" && incrementalVerdictAt < verifiedAt
		? latestStatus.incrementalProgress
		: null;
}

export function invalidateDegradedIntegritySweep(previous: DatabaseIntegrityProgress | null): void {
	if (previous === null || latestStatus.incrementalProgress !== previous || incrementalIntegrityState !== "degraded")
		return;
	incrementalIntegrityState = "unknown";
	incrementalIntegrityMessage = null;
	incrementalQuickCheck = UNKNOWN_CHECK;
	latestStatus = { ...latestStatus, incrementalProgress: null };
}

export function publishDatabaseIntegrityStatus(
	state: "healthy" | GlobalIntegrityState,
	messages: readonly string[] = [],
	owner?: DbOwnerClient,
	repairGuidance: string | null = null,
): void {
	const shouldReplaceLatch =
		globalIntegrityState === null || INTEGRITY_STATE_SEVERITY[state] >= INTEGRITY_STATE_SEVERITY[globalIntegrityState];
	if (shouldReplaceLatch) {
		globalIntegrityState = state;
		globalIntegrityGuidance = repairGuidance;
		globalQuickCheck =
			state === "healthy"
				? { ok: true, messages: [] }
				: state === "corrupt"
					? { ok: false, messages: messages.length > 0 ? messages : ["global integrity check failed"] }
					: UNKNOWN_CHECK;
		globalIntegrityMessage =
			messages.length > 0
				? messages.join("; ")
				: state === "degraded"
					? "degraded:integrity-unverified"
					: state === "healthy"
						? null
						: "global integrity check failed";
	}
	const verdict = integrityVerdict();
	const health = owner?.health();
	latestStatus = {
		...latestStatus,
		...verdict,
		checkedAt: new Date().toISOString(),
		phase: verdict.state === "degraded" ? "degraded" : "complete",
		ownerState: health?.state ?? latestStatus.ownerState,
		ownerGeneration: health?.generation ?? latestStatus.ownerGeneration,
	};
}
export function getDatabaseIntegrityStatus(ownerHealth?: DbOwnerHealth | null): DatabaseIntegrityStatus {
	if (ownerHealth === undefined) return latestStatus;
	return {
		...latestStatus,
		ownerState: ownerHealth?.state ?? null,
		ownerGeneration: ownerHealth?.generation ?? null,
	};
}

export interface DatabaseIntegrityWorkerResult {
	readonly quickCheck: IntegrityCheckStatus;
	readonly telemetryCheck?: IntegrityCheckStatus;
}

export interface DatabaseIntegrityWorkerMessage {
	readonly type: "result";
	readonly result: DatabaseIntegrityWorkerResult;
}

export interface DeferredIntegrityCheckOptions {
	readonly workerPath?: string;
	readonly timeoutMs?: number;
	readonly ownerTimeoutMs?: number;
	readonly onWorkerStarted?: () => void;
	readonly owner?: DbOwnerClient;
}

const DEFAULT_INTEGRITY_TIMEOUT_MS = 30_000;
let deferredIntegrityRun: Promise<DatabaseIntegrityStatus> | null = null;

class IntegrityCheckTimeoutError extends Error {
	readonly timedOut = true;

	constructor(timeoutMs: number) {
		super(`database integrity check exceeded ${timeoutMs}ms`);
		this.name = "IntegrityCheckTimeoutError";
	}
}

interface KillableChildOutput {
	readonly stdout: string;
	readonly stderr: string;
}

interface KillableChildOptions {
	readonly executable: string;
	readonly args: readonly string[];
	readonly env: NodeJS.ProcessEnv;
	readonly timeoutMs: number;
	readonly timeoutError: () => Error;
	readonly onLine?: (line: string) => boolean;
	readonly errorMessage?: (code: number | null, stderr: string) => string;
}
async function runKillableChild(options: KillableChildOptions): Promise<KillableChildOutput> {
	const child = spawn(options.executable, [...options.args], {
		env: options.env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const reaped = waitForChildExit(child);
	let stopPromise: Promise<void> | undefined;
	const stop = (): Promise<void> => {
		if (stopPromise !== undefined) return stopPromise;
		stopPromise = terminateAndReapChild(child, reaped);
		return stopPromise;
	};
	try {
		return await new Promise<KillableChildOutput>((resolve, reject) => {
			let settled = false;
			let stdout = "";
			let stdoutBuffer = "";
			let stderr = "";
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				void stop().then(
					() => reject(options.timeoutError()),
					(error) => reject(error),
				);
			}, options.timeoutMs);
			const fail = (error: Error): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(error);
			};
			const complete = (): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve({ stdout, stderr });
			};
			child.stdout?.setEncoding("utf8");
			child.stdout?.on("data", (chunk: string) => {
				stdout += chunk;
				stdoutBuffer += chunk;
				const lines = stdoutBuffer.split("\n");
				stdoutBuffer = lines.pop() ?? "";
				for (const line of lines) {
					if (line.length === 0) continue;
					try {
						if (options.onLine?.(line) === true) complete();
					} catch (error: unknown) {
						fail(error instanceof Error ? error : new Error(String(error)));
					}
					if (settled) return;
				}
			});
			child.stderr?.setEncoding("utf8");
			child.stderr?.on("data", (chunk: string) => {
				stderr += chunk;
			});
			child.once("error", fail);
			child.once("close", (code) => {
				if (settled) return;
				clearTimeout(timer);
				if (code !== 0) {
					fail(
						new Error(options.errorMessage?.(code, stderr) ?? `integrity child exited with code ${code ?? "unknown"}`),
					);
					return;
				}
				if (options.onLine !== undefined) {
					fail(new Error("integrity child exited without a result"));
					return;
				}
				complete();
			});
			child.stderr?.resume();
		});
	} finally {
		await stop();
	}
}

async function runIntegrityWorkerCheck(
	dbPath: string,
	timeoutMs: number,
	options: Partial<DeferredIntegrityCheckOptions>,
): Promise<DatabaseIntegrityWorkerResult> {
	return await withIntegrityChildSlot(async () => {
		const startedAt = Date.now();
		const embeddedWorkerPath = resolveEmbeddedWorkerPath("database-integrity-worker");
		const workerPath = options.workerPath ?? embeddedWorkerPath ?? workerPathFromModule();
		const workerArgs = options.workerPath === undefined && embeddedWorkerPath !== null ? [] : [workerPath];
		let result: DatabaseIntegrityWorkerResult | undefined;
		await runKillableChild({
			executable: process.execPath,
			args: workerArgs,
			env: integrityChildEnv({ SIGNET_DATABASE_INTEGRITY_DB_PATH: dbPath }),
			timeoutMs,
			timeoutError: () => new IntegrityCheckTimeoutError(timeoutMs),
			onLine: (line) => {
				if (line === "started") {
					options.onWorkerStarted?.();
					return false;
				}
				try {
					const message = JSON.parse(line) as DatabaseIntegrityWorkerMessage;
					if (message.type !== "result") return false;
					result = message.result;
					return true;
				} catch {
					return false;
				}
			},
		});
		if (result === undefined) throw new Error("database integrity worker exited without a result");
		logger.info("startup-recovery", "Database integrity check complete", { elapsedMs: Date.now() - startedAt });
		return result;
	});
}

function workerPathFromModule(): string {
	const moduleDir = dirname(fileURLToPath(import.meta.url));
	const bundled = join(moduleDir, "database-integrity-worker.js");
	if (existsSync(bundled)) return bundled;
	return join(moduleDir, "database-integrity-worker.ts");
}

async function runOwnerTypedIntegrityCheck(
	owner: DbOwnerClient,
	mode: "quick" | "full" | "table",
	deadlineMs: number,
	table?: string,
): Promise<IntegrityCheckResponse> {
	return await runOwnerJob<IntegrityCheckResponse>(
		owner,
		maintenanceOwnerRequest({
			op: "integrity.check",
			payload: {
				principal: INTEGRITY_PRINCIPAL,
				mode,
				...(table === undefined ? {} : { table }),
				budget: integrityBudget(deadlineMs),
			},
		}),
		"integrity.check",
		"maintenance",
		{ deadlineMs, waitForOwnerCompletionOnDeadline: true },
	);
}
export function checkStatus(result: IntegrityCheckResponse): IntegrityCheckStatus {
	return {
		ok: result.ok && result.phase === "complete",
		messages: result.ok && result.phase === "complete" ? [] : result.messages,
	};
}

export function runDeferredIntegrityCheck(
	dbPath: string,
	options: Partial<DeferredIntegrityCheckOptions> = {},
): Promise<DatabaseIntegrityStatus> {
	if (deferredIntegrityRun !== null) return deferredIntegrityRun;
	const run = runDeferredIntegrityCheckInternal(dbPath, options);
	deferredIntegrityRun = run;
	const clear = (): void => {
		if (deferredIntegrityRun === run) deferredIntegrityRun = null;
	};
	run.then(clear, clear);
	return run;
}

async function runOwnerDeferredIntegrityCheck(
	options: Partial<DeferredIntegrityCheckOptions>,
): Promise<DatabaseIntegrityStatus> {
	const owner = options.owner;
	if (owner === undefined) throw new Error("owner integrity check requires a DB owner");
	const timeoutMs = options.timeoutMs ?? DEFAULT_INTEGRITY_TIMEOUT_MS;
	const ownerTimeoutMs = options.ownerTimeoutMs ?? Math.min(timeoutMs, DEFAULT_INTEGRITY_TIMEOUT_MS);
	const startedAt = Date.now();
	latestStatus = statusWith("unknown", UNKNOWN_CHECK, UNKNOWN_CHECK, [], "running", 0, null, owner);
	logger.info("startup-recovery", "Deferred database integrity check started through the DB owner", {
		timeoutMs,
		ownerTimeoutMs,
	});
	const progressTimer = setInterval(() => {
		const health = owner.health();
		logger.info("startup-recovery", "Database integrity owner work in progress", {
			elapsedMs: Date.now() - startedAt,
			budgetMs: ownerTimeoutMs,
			ownerState: health.state,
			ownerGeneration: health.generation,
		});
	}, 1_000);
	try {
		const status = await repairTelemetryIndexes({
			repairTimeoutMs: ownerTimeoutMs,
			owner,
		});
		latestStatus = { ...status, durationMs: Date.now() - startedAt };
		logger.info("startup-recovery", "Deferred database integrity check complete through the DB owner", {
			state: latestStatus.state,
			durationMs: latestStatus.durationMs,
			ownerState: latestStatus.ownerState,
			ownerGeneration: latestStatus.ownerGeneration,
		});
		return latestStatus;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (owner.health().staleEpoch) return latestStatus;
		const timedOut = error instanceof DbOwnerDeadlineError || error instanceof IntegrityCheckTimeoutError;
		latestStatus = statusWith(
			"unavailable",
			{ ok: false, messages: [message] },
			UNKNOWN_CHECK,
			[],
			timedOut ? "timed_out" : "complete",
			Date.now() - startedAt,
			REPAIR_GUIDANCE,
			owner,
		);
		logger.error("startup-recovery", "Owner-routed database integrity check failed", undefined, {
			error: message,
			ownerState: latestStatus.ownerState,
			ownerGeneration: latestStatus.ownerGeneration,
		});
		return latestStatus;
	} finally {
		clearInterval(progressTimer);
	}
}

async function runDeferredIntegrityCheckInternal(
	dbPath: string,
	options: Partial<DeferredIntegrityCheckOptions>,
): Promise<DatabaseIntegrityStatus> {
	if (options.owner !== undefined) return await runOwnerDeferredIntegrityCheck(options);
	const timeoutMs = options.timeoutMs ?? DEFAULT_INTEGRITY_TIMEOUT_MS;
	const startedAt = Date.now();
	latestStatus = statusWith("unknown", UNKNOWN_CHECK, UNKNOWN_CHECK, [], "running", 0);
	logger.info("startup-recovery", "Deferred database integrity check started", { timeoutMs });
	try {
		const result = await runIntegrityWorkerCheck(dbPath, timeoutMs, options);
		const databaseIntegrity = statusWith(
			!result.quickCheck.ok ? "corrupt" : result.telemetryCheck?.ok ? "healthy" : "degraded",
			result.quickCheck,
			result.telemetryCheck ?? UNKNOWN_CHECK,
			[],
			"complete",
			0,
			!result.quickCheck.ok ? REPAIR_GUIDANCE : null,
		);

		latestStatus = { ...databaseIntegrity, durationMs: Date.now() - startedAt };
		logger.info("startup-recovery", "Deferred database integrity check complete", {
			state: latestStatus.state,
			durationMs: latestStatus.durationMs,
		});
		return latestStatus;
	} catch (error) {
		latestStatus = statusWith(
			"unavailable",
			{ ok: false, messages: [error instanceof Error ? error.message : String(error)] },
			UNKNOWN_CHECK,
			[],
			error instanceof IntegrityCheckTimeoutError ? "timed_out" : "complete",
			Date.now() - startedAt,
			REPAIR_GUIDANCE,
		);
		logger.error("startup-recovery", "Deferred database integrity check failed", undefined, {
			error: latestStatus.quickCheck.messages[0],
			durationMs: latestStatus.durationMs,
		});
		return latestStatus;
	}
}
export interface IntegrityRepairOptions {
	readonly repairTimeoutMs?: number;
	readonly owner?: DbOwnerClient;
	readonly actor?: string;
	readonly reason?: string;
	readonly expectedSchemaVersion?: number;
}
export async function repairTelemetryIndexes(options?: IntegrityRepairOptions): Promise<DatabaseIntegrityStatus> {
	if (options && ("dbPath" in options || "repairWorkerPath" in options || "repairRuntimePath" in options))
		throw new TypeError("Repair children are retired; use the DB owner");
	const owner = options?.owner;
	if (options === undefined || owner === undefined) {
		latestStatus = statusWith(
			"unavailable",
			UNKNOWN_CHECK,
			UNKNOWN_CHECK,
			[],
			"complete",
			0,
			"Integrity repair requires the DB owner",
		);
		return latestStatus;
	}
	const deadlineMs = options.repairTimeoutMs ?? DEFAULT_INTEGRITY_TIMEOUT_MS;
	let quick: IntegrityCheckStatus = UNKNOWN_CHECK;
	let telemetry: IntegrityCheckStatus = UNKNOWN_CHECK;
	let rebuiltIndexes: readonly string[] = [];
	try {
		quick = checkStatus(await runOwnerTypedIntegrityCheck(owner, "quick", deadlineMs));
		if (!quick.ok) {
			latestStatus = statusWith("corrupt", quick, telemetry, [], "complete", 0, REPAIR_GUIDANCE, owner);
			return latestStatus;
		}
		const detected = await runOwnerTypedIntegrityCheck(owner, "table", deadlineMs, "telemetry_events");
		telemetry = checkStatus(detected);
		if (telemetry.ok) {
			latestStatus = statusWith("healthy", quick, telemetry, [], "complete", 0, null, owner);
			return latestStatus;
		}
		const repair = await runOwnerJob<IntegrityTelemetryRepairResponse>(
			owner,
			maintenanceOwnerRequest({
				op: "integrity.telemetryRepair",
				payload: {
					requestId: randomUUID(),
					now: new Date().toISOString(),
					principal: INTEGRITY_PRINCIPAL,
					actor: options.actor ?? "daemon.integrity",
					reason: options.reason ?? "Targeted telemetry integrity check failed",
					expectedCheck: detected,
					expectedSchemaVersion: options.expectedSchemaVersion ?? detected.schemaVersion,
				},
			}),
			"integrity.telemetryRepair",
			"maintenance",
			{ deadlineMs, waitForOwnerCompletionOnDeadline: true },
		);
		rebuiltIndexes = repair.reindexed;
		telemetry = checkStatus(await runOwnerTypedIntegrityCheck(owner, "table", deadlineMs, "telemetry_events"));
		quick = checkStatus(await runOwnerTypedIntegrityCheck(owner, "quick", deadlineMs));
		latestStatus = statusWith(
			quick.ok && telemetry.ok ? (repair.repairCommitted ? "repaired" : "healthy") : "corrupt",
			quick,
			telemetry,
			rebuiltIndexes,
			"complete",
			0,
			quick.ok && telemetry.ok ? null : REPAIR_GUIDANCE,
			owner,
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const timedOut = error instanceof DbOwnerDeadlineError || /deadline/i.test(message);
		const corrupt =
			error instanceof DbOwnerError &&
			typeof error.sqliteCode === "number" &&
			[11, 26].includes(error.sqliteCode & 255);
		if (corrupt) quick = { ok: false, messages: [message] };
		telemetry = { ok: false, messages: [...telemetry.messages, message] };
		latestStatus = statusWith(
			timedOut ? "unavailable" : corrupt || (quick.ok && !telemetry.ok) ? "corrupt" : "unavailable",
			quick,
			telemetry,
			rebuiltIndexes,
			timedOut ? "timed_out" : "complete",
			0,
			REPAIR_GUIDANCE,
			owner,
		);
	}
	return latestStatus;
}
