import { DbOwnerClosedError, DbOwnerError, DbOwnerEpochRetiredError } from "./errors";
import { observeRequestOwnerJob } from "../observability/request-profile";
import { randomUUID } from "node:crypto";
import {
	DB_OWNER_FRAME_PART_CHARS,
	DbOwnerFrameTooLargeError,
	DbOwnerLineBuffer,
	encodeDbOwnerBytes,
	encodeDbOwnerMessage,
} from "./line-buffer";
import {
	spawnHidden as spawn,
	type ChildProcess,
	currentWritePrincipal,
	recordClassifiedDestination,
} from "@signet/core";
import { appendFileSync, existsSync, readdirSync, readFileSync, rm, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEmbeddedWorkerPath } from "../../runtime/update/native-runtime-assets";
import { plainValueChars } from "../../transcripts/content/compute";
import { computeContent } from "../../transcripts/content/client";
import { MigrationControlBoundary } from "../maintenance/workspace-writer-barrier";
import type {
	DbOwnerRelabelState,
	DbOwnerCommand,
	DbOwnerEvent,
	DbOwnerJob,
	DbOwnerJobMetrics,
	DbOwnerLane,
	DbOwnerRequest,
	DbOwnerSerializedError,
	DbOwnerFailureCause,
	DbOwnerWorkloadClass,
} from "./protocol";
import {
	DB_OWNER_MAX_DEADLINE_MS,
	DB_OWNER_MAX_MAINTENANCE_DEADLINE_MS,
	DB_OWNER_MAX_QUEUE_DEPTH,
	DB_OWNER_MAX_RESULT_BYTES,
	DB_OWNER_MAX_WORK_UNITS,
	dbOwnerStartMark,
} from "./protocol";

export type { DbOwnerLane, DbOwnerRequest, DbOwnerWorkloadClass } from "./protocol";

function serializeSubmission(job: DbOwnerJob): string | Promise<Uint8Array> {
	const submission = { type: "submit", job };
	const chars = plainValueChars(submission, DB_OWNER_FRAME_PART_CHARS);
	if (chars === null || chars <= DB_OWNER_FRAME_PART_CHARS) return JSON.stringify(submission);
	return computeContent({ op: "json", value: submission });
}

export type DbOwnerHealthState = "starting" | "ready" | "dead" | "failed" | "closed" | "retired";
export type DbOwnerInitializationState = "not_started" | "running" | "migrating" | "ready" | "failed";
export const MAX_DB_OWNER_PENDING_JOBS = DB_OWNER_MAX_QUEUE_DEPTH;
export const MAX_DB_OWNER_FOREGROUND_JOBS = DB_OWNER_MAX_QUEUE_DEPTH;
export const MAX_DB_OWNER_MAINTENANCE_JOBS = DB_OWNER_MAX_QUEUE_DEPTH;
export const MAX_DB_OWNER_WORK_UNITS = DB_OWNER_MAX_WORK_UNITS;
export const MAX_DB_OWNER_DEADLINE_MS = DB_OWNER_MAX_DEADLINE_MS;
export const MAX_DB_OWNER_RESULT_BYTES = DB_OWNER_MAX_RESULT_BYTES;
const dbOwnerWallClockNow = Date.now.bind(Date);
export const DB_OWNER_LIVENESS_STALE_MS = 5_000;
export const DB_OWNER_HARD_DEADLINE_GRACE_MS = 1_000;
export const DB_OWNER_MIGRATION_STALL_MS = 30_000;
const DB_OWNER_CLOSE_WAIT_MS = 5_000;
const DB_OWNER_CLOSE_FORCE_KILL_AFTER_MS = 250;

export interface DbOwnerLaneHealth {
	readonly state: DbOwnerHealthState;
	readonly pid: number | null;
	readonly generation: number;
	readonly queuedJobs: number;
	readonly activeJobId: string | null;
	readonly activeWorkloadClass: DbOwnerWorkloadClass | null;
	readonly foregroundQueuedJobs: number;
	readonly maintenanceQueuedJobs: number;
	readonly foregroundOldestAgeMs: number | null;
	readonly maintenanceOldestAgeMs: number | null;
	readonly lastError: string | null;
}

export interface DbOwnerHealth {
	readonly migration?: import("@signet/core").MigrationProgress | null;
	readonly lastMeasuredAtMs?: number | null;
	readonly state: DbOwnerHealthState;
	readonly initialization: DbOwnerInitializationState;
	readonly databaseReady: boolean;
	readonly staleEpoch?: boolean;
	readonly coreEpoch?: number;
	readonly pid: number | null;
	readonly generation: number;
	readonly queuedJobs: number;
	readonly foregroundQueuedJobs: number;
	readonly maintenanceQueuedJobs: number;
	readonly activeJobId: string | null;
	readonly activeWorkloadClass: DbOwnerWorkloadClass | null;
	readonly foregroundOldestAgeMs: number | null;
	readonly maintenanceOldestAgeMs: number | null;
	readonly lanes?: {
		readonly read: DbOwnerLaneHealth;
		readonly write: DbOwnerLaneHealth;
		readonly maintenance: DbOwnerLaneHealth;
	};
	readonly lastError: string | null;
}

export interface DbOwnerSubmitOptions {
	readonly operation: string;
	readonly lane: DbOwnerLane;
	readonly workloadClass?: DbOwnerWorkloadClass;
	readonly deadlineMs: number;
	readonly commitDeadlineMs?: number;
	readonly estimatedWorkUnits?: number;
}

export interface DbOwnerJobHandle<Result> {
	readonly job: DbOwnerJob;
	readonly result: Promise<Result>;
	readonly metrics?: Promise<DbOwnerJobMetrics | undefined>;
	readonly dispatched?: () => boolean;
	readonly cancel: () => void;
}

export interface DbOwnerInitializationResult {
	readonly initialized: true;
	readonly pendingVecBackfill: boolean;
	readonly extensionPath?: string | null;
}

export interface DbOwnerClient {
	start(): Promise<void>;
	initialize(agentsDir?: string): Promise<DbOwnerInitializationResult>;
	retireWrites(): void;
	submit<Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions): DbOwnerJobHandle<Result>;
	setWriteBlocked(blocked: boolean): void;
	awaitResult<Result>(handle: DbOwnerJobHandle<Result>, timeoutMs?: number): Promise<Result>;
	cancel(jobId: string): void;
	health(): DbOwnerHealth;
	authorityVersion?(): string | null;
	relabelState?(): DbOwnerRelabelState | null;
	close(): Promise<void>;
	migrationControl(): MigrationControlBoundary;
}

export { DbOwnerError, DbOwnerEpochRetiredError } from "./errors";

export class DbOwnerDeadlineError extends DbOwnerError {
	constructor(jobId: string) {
		super("DB_OWNER_DEADLINE", `DB owner job ${jobId} exceeded its deadline`);
		this.name = "DbOwnerDeadlineError";
	}
}

export class DbOwnerMigrationStalledError extends DbOwnerError {
	constructor(version: number) {
		super(
			"DB_OWNER_MIGRATION_STALLED",
			`Migration ${version} made no observable database progress for ${DB_OWNER_MIGRATION_STALL_MS}ms`,
		);
		this.name = "DB_OWNER_MIGRATION_STALLED";
	}
}

export class DbOwnerRetiredError extends DbOwnerError {
	constructor(job: Pick<DbOwnerJob, "id" | "operation" | "lane" | "enqueuedAt">, startedAt: number) {
		super(
			"owner_retired",
			`DB owner generation retired after job ${job.id} exceeded its hard deadline (${job.operation}, ${job.lane} lane, waited ${startedAt - job.enqueuedAt} ms, ran ${dbOwnerWallClockNow() - startedAt} ms)`,
		);
		this.name = "DbOwnerRetiredError";
	}
}

export class DbOwnerCancelledError extends DbOwnerError {
	constructor(jobId: string) {
		super("DB_OWNER_CANCELLED", `DB owner job ${jobId} was cancelled`);
		this.name = "DbOwnerCancelledError";
	}
}

export class DbOwnerDiedError extends DbOwnerError {
	constructor(
		message = "DB owner process died; pending jobs failed closed",
		code: string | number = "DB_OWNER_DIED",
		causeFamily?: DbOwnerFailureCause,
		sqliteCode?: string | number,
	) {
		super(code, message, causeFamily, sqliteCode);
		this.name = "DbOwnerDiedError";
	}
}

export class DbOwnerAdmissionError extends DbOwnerError {
	constructor(code: "DB_OWNER_QUEUE_FULL" | "DB_OWNER_WORK_BUDGET", message: string) {
		super(code, message);
		this.name = "DbOwnerAdmissionError";
	}
}

export class DbOwnerWritesBlockedError extends DbOwnerError {
	constructor() {
		super("DB_OWNER_WRITES_BLOCKED", "DB owner writes are blocked while database integrity is unresolved");
		this.name = "DbOwnerWritesBlockedError";
	}
}
export const DB_OWNER_SURVIVABLE_CODES: ReadonlySet<string> = new Set([
	"DB_OWNER_DEADLINE",
	"DB_OWNER_CANCELLED",
	"DB_OWNER_QUEUE_FULL",
	"DB_OWNER_WORK_BUDGET",
	"owner_retired",
] as const);

const DB_OWNER_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
	...DB_OWNER_SURVIVABLE_CODES,
	"DB_OWNER_DIED",
	"DB_OWNER_START_TIMEOUT",
	"DB_OWNER_CLOSED",
	"DB_OWNER_REPLACING",
	"DB_OWNER_WRITES_BLOCKED",
	"DB_OWNER_MIGRATION_STALLED",
	"DB_OWNER_NOT_INITIALIZED",
	"DB_OWNER_RETIRING",
	"STALE_EPOCH",
]);

export function isDbOwnerUnavailable(error: unknown): error is DbOwnerError {
	return (
		error instanceof DbOwnerError &&
		(error instanceof DbOwnerDiedError || DB_OWNER_UNAVAILABLE_CODES.has(String(error.code)))
	);
}

interface PendingJob<Result> {
	readonly job: DbOwnerJob;
	readonly resolve: (value: Result | PromiseLike<Result>) => void;
	readonly reject: (reason?: unknown) => void;
	timer: ReturnType<typeof setTimeout>;
	readonly commitTimer?: ReturnType<typeof setTimeout>;
	readonly expire: () => void;
	progressSequence: number;
	startedAt: number;
	migrationsComplete: boolean;
	readonly resolveMetrics: (value: DbOwnerJobMetrics | undefined) => void;
	settled: boolean;
	dispatched: boolean;
	dispatching: boolean;
	largeMessageChars: number;
	readonly deadlineMs: number;
}

export interface DbOwnerClientOptions {
	readonly dbPath: string;
	readonly workerPath?: string;
	readonly sqlitePath?: string;
	readonly startupTimeoutMs?: number;
	readonly workerRole?: "generic" | "recall";
	readonly onRetire?: () => Promise<void> | undefined;
	readonly migrationControl?: MigrationControlBoundary;
}

const DEFAULT_DB_OWNER_START_TIMEOUT_MS = 15_000;
export const DB_OWNER_LARGE_MESSAGE_BUDGET_CHARS = 128 * 1024 * 1024;
export const DB_OWNER_CANCEL_REGISTRY_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
const CANCEL_REGISTRY_PREFIX = ".db-owner-cancel-";

function sweepStaleCancellationRegistries(directory: string): void {
	const cutoff = Date.now() - DB_OWNER_CANCEL_REGISTRY_MAX_AGE_MS;
	let entries: string[];
	try {
		entries = readdirSync(directory);
	} catch {
		return;
	}
	for (const entry of entries) {
		if (!entry.startsWith(CANCEL_REGISTRY_PREFIX)) continue;
		const path = join(directory, entry);
		try {
			if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
		} catch {}
	}
}

function resolveStartupTimeoutMs(options: DbOwnerClientOptions): number {
	const configured = options.startupTimeoutMs ?? process.env.SIGNET_DB_OWNER_START_TIMEOUT_MS;
	const timeoutMs = configured === undefined ? DEFAULT_DB_OWNER_START_TIMEOUT_MS : Number(configured);
	if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
		throw new DbOwnerError(
			"DB_OWNER_START_TIMEOUT_INVALID",
			"DB owner startup timeout must be a positive integer in milliseconds",
		);
	}
	return timeoutMs;
}

export function dbOwnerWorkerArguments(workerPath?: string): readonly string[] {
	if (workerPath !== undefined) return [workerPath];
	if (resolveEmbeddedWorkerPath("db-owner-worker") !== null) {
		return [];
	}
	const directory = dirname(fileURLToPath(import.meta.url));
	const bundled = join(directory, "db-owner-worker.js");
	return [existsSync(bundled) ? bundled : join(directory, "db-owner-worker.ts")];
}

function ownerIsDead(owner: ChildProcess): boolean {
	if (owner.exitCode !== null || owner.signalCode !== null || owner.killed) return true;
	if (process.platform !== "linux" || owner.pid === undefined) return false;
	try {
		const status = readFileSync(`/proc/${owner.pid}/status`, "utf8");
		return /^(?:State:\s+Z|CoreDumping:\s+1)/m.test(status);
	} catch {
		return false;
	}
}

function messageFromError(error: DbOwnerSerializedError): DbOwnerError {
	if (error.code === "STALE_EPOCH") return new DbOwnerEpochRetiredError();
	return new DbOwnerError(error.code ?? error.name, error.message, error.causeFamily, error.sqliteCode);
}

export function createDbOwnerClient(options: DbOwnerClientOptions): DbOwnerClient {
	let child: ChildProcess | null = null;
	let activeChildClose: Promise<void> | null = null;
	let retiredChildClose: Promise<void> | null = null;
	const retiredWaiters = new Set<() => void>();
	let startPromise: Promise<void> | null = null;
	let startupResolve: (() => void) | null = null;
	let startupReject: ((error: unknown) => void) | null = null;
	let closed = false;
	let closePromise: Promise<void> | null = null;
	let generation = 0;
	let state: DbOwnerHealthState = "dead";
	let pid: number | null = null;
	let activeJobId: string | null = null;
	let lastError: string | null = null;
	let lastMeasuredAtMs: number | null = null;
	let authorityVersion: string | null = null;
	let relabelState: DbOwnerRelabelState | null = null;
	let livenessTimer: ReturnType<typeof setInterval> | null = null;
	let livenessPending = false;
	let initialization: DbOwnerInitializationState = "not_started";
	let everInitialized = false;
	let migration: import("@signet/core").MigrationProgress | null = null;
	let initializationAgentsDir: string | undefined;
	let recovery: Promise<void> | null = null;
	const hardDeadlineTimers = new Map<string, ReturnType<typeof setTimeout>>();
	let sequence = 0;
	const input = new DbOwnerLineBuffer();
	let largeMessageChars = 0;
	const largeMessageQueue: { readonly jobId: string; readonly chars: number }[] = [];
	let stderr = "";
	let writeBlocked = false;
	let staleEpoch = false;
	let schemaRefusal: DbOwnerError | null = null;
	let coreEpoch: number | undefined;
	const migrationControl =
		options.migrationControl ?? new MigrationControlBoundary(`db-owner:${options.dbPath}:${process.pid}`);
	sweepStaleCancellationRegistries(dirname(options.dbPath));
	const cancellationRegistryPath = join(
		dirname(options.dbPath),
		`${CANCEL_REGISTRY_PREFIX}${process.pid}-${randomUUID()}`,
	);
	const retirementPath = `${cancellationRegistryPath}.retired`;
	const pending = new Map<string, PendingJob<unknown>>();
	const abandonedMetrics = new Map<string, (value: DbOwnerJobMetrics | undefined) => void>();
	const abandonedWorkloadClasses = new Map<string, DbOwnerWorkloadClass>();

	function unlinkCancellationRegistry(): void {
		const paths =
			staleEpoch && child === null && retiredChildClose === null
				? [cancellationRegistryPath, retirementPath]
				: [cancellationRegistryPath];
		for (const path of paths) {
			try {
				unlinkSync(path);
			} catch {}
		}
	}

	function recordCancellation(jobId: string): boolean {
		try {
			appendFileSync(cancellationRegistryPath, `${jobId}\n`);
			return true;
		} catch {
			return false;
		}
	}

	function diagnostic(message: string): string {
		return stderr.trim().length === 0 ? message : `${message}; child stderr: ${stderr.trim()}`;
	}

	function currentHealth(): DbOwnerHealth {
		const now = dbOwnerWallClockNow();
		const jobs = [...pending.values()].filter((entry) => entry.job.id !== activeJobId);
		const count = (workloadClass: DbOwnerWorkloadClass): number =>
			jobs.filter((entry) => entry.job.workloadClass === workloadClass).length;
		const oldestAge = (workloadClass: DbOwnerWorkloadClass): number | null => {
			const oldest = jobs
				.filter((entry) => entry.job.workloadClass === workloadClass)
				.reduce<number | null>(
					(value, entry) => (value === null ? entry.job.enqueuedAt : Math.min(value, entry.job.enqueuedAt)),
					null,
				);
			return oldest === null ? null : Math.max(0, now - oldest);
		};
		return {
			state: staleEpoch ? "retired" : state,
			initialization,
			migration,
			lastMeasuredAtMs,
			databaseReady: initialization === "ready" && !staleEpoch,
			staleEpoch,
			coreEpoch: state === "ready" ? coreEpoch : undefined,
			pid,
			generation,
			queuedJobs: jobs.length,
			foregroundQueuedJobs: count("foreground"),
			maintenanceQueuedJobs: count("maintenance"),
			activeJobId,
			activeWorkloadClass: activeJobId === null ? null : (pending.get(activeJobId)?.job.workloadClass ?? null),
			foregroundOldestAgeMs: oldestAge("foreground"),
			maintenanceOldestAgeMs: oldestAge("maintenance"),
			lastError: staleEpoch ? "another owner took over this workspace" : lastError,
		};
	}

	let frameTail: Promise<void> = Promise.resolve();
	let framedWrites = 0;

	function writableStdin(owner: ChildProcess) {
		const stdin = owner.stdin;
		if (
			child !== owner ||
			stdin === null ||
			stdin === undefined ||
			ownerIsDead(owner) ||
			stdin.destroyed ||
			stdin.writableEnded
		) {
			return null;
		}
		return stdin;
	}

	async function writeFrames(owner: ChildProcess, frames: Iterable<string | Uint8Array>): Promise<void> {
		let previous: string | Uint8Array | null = null;
		let started = false;
		const interrupted = () =>
			started ? new Error("DB owner input closed during a multi-part message") : new DbOwnerDiedError();
		for (const frame of frames) {
			if (previous !== null) {
				const stdin = writableStdin(owner);
				if (stdin === null) throw interrupted();
				stdin.write(previous);
				started = true;
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
			previous = frame;
		}
		const stdin = writableStdin(owner);
		if (stdin === null) throw interrupted();
		await new Promise<void>((resolve, reject) => {
			stdin.write(previous ?? "", (error?: Error | null) => {
				if (error === undefined || error === null) resolve();
				else reject(error);
			});
		});
	}

	function write(owner: ChildProcess, command: DbOwnerCommand | string | Uint8Array): Promise<void> {
		const stdin = writableStdin(owner);
		if (stdin === null) return Promise.reject(new DbOwnerDiedError());
		let frames: Iterable<string | Uint8Array>;
		try {
			frames =
				command instanceof Uint8Array
					? encodeDbOwnerBytes(command)
					: encodeDbOwnerMessage(typeof command === "string" ? command : JSON.stringify(command));
		} catch (error) {
			return Promise.reject(error);
		}
		if (framedWrites > 0 || !Array.isArray(frames)) {
			const previous = frameTail;
			framedWrites++;
			const queued = (async () => {
				try {
					await Promise.allSettled([previous]);
					await writeFrames(owner, frames);
				} finally {
					framedWrites--;
				}
			})();
			frameTail = queued;
			return queued;
		}
		return new Promise<void>((resolve, reject) => {
			try {
				let previous: string | Uint8Array | null = null;
				for (const frame of frames) {
					if (previous !== null) stdin.write(previous);
					previous = frame;
				}
				stdin.write(previous ?? "", (error?: Error | null) => {
					if (error === undefined || error === null) resolve();
					else reject(error);
				});
			} catch (error) {
				reject(error);
			}
		});
	}

	function settle(jobId: string, callback: (job: PendingJob<unknown>) => void): void {
		const job = pending.get(jobId);
		if (job === undefined) return;
		pending.delete(jobId);
		clearTimeout(job.timer);
		clearTimeout(job.commitTimer);
		if (job.job.commitDeadlineAt !== undefined)
			rm(dbOwnerStartMark(cancellationRegistryPath, jobId), { force: true }, () => {});
		if (activeJobId === jobId) activeJobId = null;
		callback(job);
		releaseLargeMessage(job);
	}

	function admitLargeMessage(jobId: string, entry: PendingJob<unknown>, chars: number): boolean {
		if (entry.largeMessageChars > 0 || chars <= DB_OWNER_FRAME_PART_CHARS) return true;
		dropSettledLargeMessages();
		if (
			largeMessageQueue.length > 0 ||
			(largeMessageChars > 0 && largeMessageChars + chars > DB_OWNER_LARGE_MESSAGE_BUDGET_CHARS)
		) {
			clearTimeout(entry.timer);
			largeMessageQueue.push({ jobId, chars });
			return false;
		}
		largeMessageChars += chars;
		entry.largeMessageChars = chars;
		return true;
	}

	function dropSettledLargeMessages(): void {
		for (let next = largeMessageQueue[0]; next !== undefined; next = largeMessageQueue[0]) {
			const queued = pending.get(next.jobId);
			if (queued !== undefined && !queued.settled) return;
			largeMessageQueue.shift();
		}
	}

	function releaseLargeMessage(entry: PendingJob<unknown>): void {
		if (entry.largeMessageChars > 0) {
			largeMessageChars -= entry.largeMessageChars;
			entry.largeMessageChars = 0;
		}
		dropSettledLargeMessages();
		for (let next = largeMessageQueue[0]; next !== undefined; next = largeMessageQueue[0]) {
			if (largeMessageChars > 0 && largeMessageChars + next.chars > DB_OWNER_LARGE_MESSAGE_BUDGET_CHARS) return;
			largeMessageQueue.shift();
			const queued = pending.get(next.jobId);
			if (queued === undefined || queued.settled) continue;
			largeMessageChars += next.chars;
			queued.largeMessageChars = next.chars;
			queued.timer = setTimeout(queued.expire, queued.deadlineMs);
			dispatch(next.jobId);
		}
	}

	function rejectAll(error: Error, dispatchedOnly = false): void {
		for (const jobId of pending.keys()) {
			const entry = pending.get(jobId);
			if (entry === undefined || (dispatchedOnly && !entry.dispatched && !entry.dispatching)) continue;
			settle(jobId, (job) => {
				job.resolveMetrics(undefined);
				if (!job.settled) {
					job.settled = true;
					const mayHaveWritten = job.job.lane !== "read" && (job.dispatched || job.dispatching);
					job.reject(closed && !mayHaveWritten ? new DbOwnerClosedError() : error);
				}
			});
		}
	}

	function retireOwner(
		error: Error,
		owner: ChildProcess | null = child,
		nextState: "dead" | "failed" = "dead",
		dispatchedOnly = false,
	): void {
		if (owner !== null && child !== owner) return;
		for (const timer of hardDeadlineTimers.values()) clearTimeout(timer);
		hardDeadlineTimers.clear();
		const retired = child;
		const retiredClose = activeChildClose;
		const companionClose = options.onRetire?.();
		child = null;
		activeChildClose = null;
		if (companionClose !== undefined) retiredChildClose = Promise.all([retiredClose, companionClose]).then(() => {});
		else if (retiredClose !== null) retiredChildClose = retiredClose;
		pid = null;
		activeJobId = null;
		input.reset();
		startPromise = null;
		state = closed ? "closed" : nextState;
		lastError = error.message;
		if (initialization === "running" || initialization === "migrating") initialization = "failed";
		const rejectStartup = startupReject;
		startupResolve = null;
		startupReject = null;
		rejectStartup?.(error);
		if (!closed) rejectAll(error, dispatchedOnly);
		for (const resolveMetrics of abandonedMetrics.values()) resolveMetrics(undefined);
		abandonedMetrics.clear();
		abandonedWorkloadClasses.clear();
		unlinkCancellationRegistry();
		if (retired !== null) {
			try {
				retired.kill("SIGKILL");
			} catch {}
		}
	}

	function startLivenessMonitor(): void {
		if (livenessTimer !== null) return;
		livenessTimer = setInterval(() => {
			if (
				closed ||
				state !== "ready" ||
				initialization !== "ready" ||
				livenessPending ||
				pending.size > 0 ||
				abandonedMetrics.size > 0
			)
				return;
			if (lastMeasuredAtMs !== null && dbOwnerWallClockNow() - lastMeasuredAtMs < 1000) return;
			try {
				livenessPending = true;
				const probe = submit(
					{ kind: "database_probe" },
					{ operation: "owner.liveness", lane: "read", deadlineMs: 500 },
				);
				void probe.result.then(
					() => {
						livenessPending = false;
					},
					(error: unknown) => {
						livenessPending = false;
						lastError = error instanceof Error ? error.message : "Owner liveness probe failed";
					},
				);
			} catch (error) {
				livenessPending = false;
				lastError = error instanceof Error ? error.message : "Owner liveness admission failed";
			}
		}, 1000);
		livenessTimer.unref();
	}

	function armHardDeadline(owner: ChildProcess, entry: PendingJob<unknown>, deadlineAt: number): void {
		const jobId = entry.job.id;
		const previous = hardDeadlineTimers.get(jobId);
		if (previous !== undefined) clearTimeout(previous);
		const timer = setTimeout(
			() => {
				if (closed || child !== owner || !hardDeadlineTimers.has(jobId)) return;
				retireOwner(new DbOwnerRetiredError(entry.job, entry.startedAt), owner, "failed", true);
				initialization = "not_started";
				const replacement = start();
				recovery = replacement;
				void replacement.then(
					() => {
						if (recovery === replacement) recovery = null;
					},
					(error: unknown) => {
						if (recovery === replacement) recovery = null;
						if (closed) return;
						lastError = error instanceof Error ? error.message : String(error);
						if (child !== null) return;
						state = "failed";
						initialization = "failed";
					},
				);
			},
			Math.max(0, deadlineAt + DB_OWNER_HARD_DEADLINE_GRACE_MS - dbOwnerWallClockNow()),
		);
		hardDeadlineTimers.set(jobId, timer);
	}

	function handleEvent(owner: ChildProcess, event: DbOwnerEvent): void {
		if (child !== owner) return;
		if (event.type === "result") {
			relabelState = event.relabelState ?? null;
			coreEpoch =
				Number.isSafeInteger(event.coreEpoch) && typeof event.coreEpoch === "number" && event.coreEpoch > 0
					? event.coreEpoch
					: undefined;
		}
		authorityVersion =
			typeof event.authorityVersion === "string" && /^[a-f0-9-]{36}:[0-9]{1,40}$/.test(event.authorityVersion)
				? event.authorityVersion
				: null;
		if (event.type !== "fatal") lastMeasuredAtMs = dbOwnerWallClockNow();
		if (event.type === "ready") {
			startLivenessMonitor();
			state = "ready";
			pid = event.pid;
			void write(owner, { type: "set_write_blocked", blocked: writeBlocked }).catch((error: unknown) => {
				if (child !== owner || closed) return;
				retireOwner(error instanceof Error ? error : new Error(String(error)), owner, "dead", true);
			});
			startupResolve?.();
			startupResolve = null;
			startupReject = null;
			return;
		}
		if (event.type === "started") {
			const entry = pending.get(event.jobId);
			if (entry !== undefined) {
				activeJobId = event.jobId;
				entry.startedAt = dbOwnerWallClockNow();
				armHardDeadline(owner, entry, entry.job.deadlineAt);
			}
			return;
		}
		if (event.type === "migration_progress") {
			const entry = pending.get(event.jobId);
			if (
				entry?.job.request.kind !== "initialize" ||
				entry.migrationsComplete ||
				event.sequence <= entry.progressSequence
			)
				return;
			if (
				!Number.isSafeInteger(event.sequence) ||
				!Number.isSafeInteger(event.progress.version) ||
				event.progress.version < 1 ||
				typeof event.progress.name !== "string" ||
				event.progress.name.length > 256 ||
				(event.progress.phase !== "running" && event.progress.phase !== "complete") ||
				!Number.isSafeInteger(event.progress.completedOperations) ||
				event.progress.completedOperations < 0
			)
				throw new Error("Invalid migration progress");
			if (
				migration !== null &&
				(migration.name !== "Pre-migration backup" || event.progress.name === migration.name) &&
				(event.progress.version < migration.version ||
					(event.progress.version === migration.version &&
						event.progress.name === migration.name &&
						event.progress.completedOperations <= migration.completedOperations &&
						event.progress.phase === migration.phase))
			)
				return;
			entry.progressSequence = event.sequence;
			migration = event.progress;
			initialization = "migrating";
			clearTimeout(entry.timer);
			const hardTimer = hardDeadlineTimers.get(event.jobId);
			if (hardTimer !== undefined) clearTimeout(hardTimer);
			hardDeadlineTimers.delete(event.jobId);
			entry.timer = setTimeout(() => {
				if (child !== owner || closed) return;
				retireOwner(new DbOwnerMigrationStalledError(event.progress.version), owner, "failed");
			}, DB_OWNER_MIGRATION_STALL_MS);
			return;
		}
		if (event.type === "migrations_complete") {
			const entry = pending.get(event.jobId);
			if (entry?.job.request.kind !== "initialize" || entry.migrationsComplete) return;
			entry.migrationsComplete = true;
			migration = null;
			initialization = "running";
			clearTimeout(entry.timer);
			entry.timer = setTimeout(entry.expire, 60_000);
			armHardDeadline(owner, entry, dbOwnerWallClockNow() + 60_000);
			return;
		}
		if (event.type === "fatal") {
			const fatalError = messageFromError(event.error);
			if (fatalError.code === "DB_SCHEMA_TOO_NEW") {
				schemaRefusal = fatalError;
				initialization = "failed";
				retireOwner(fatalError, owner, "failed");
				return;
			}
			retireOwner(
				new DbOwnerDiedError(fatalError.message, fatalError.code, fatalError.causeFamily, fatalError.sqliteCode),
				owner,
				"failed",
				true,
			);
			return;
		}
		if (event.outcome === "failed" && event.error?.code === "STALE_EPOCH") {
			if (!staleEpoch) void options.onRetire?.();
			staleEpoch = true;
			lastError = "another owner took over this workspace";
		}
		const hardTimer = hardDeadlineTimers.get(event.jobId);
		if (hardTimer !== undefined) clearTimeout(hardTimer);
		hardDeadlineTimers.delete(event.jobId);
		const pendingJob = pending.get(event.jobId);
		pendingJob?.resolveMetrics(event.metrics);
		const abandonedResolveMetrics = abandonedMetrics.get(event.jobId);
		if (abandonedResolveMetrics !== undefined) {
			abandonedMetrics.delete(event.jobId);
			abandonedResolveMetrics(event.metrics);
		}
		abandonedWorkloadClasses.delete(event.jobId);
		if (pendingJob?.job.request.kind === "initialize") {
			if (event.outcome === "completed") {
				initialization = "ready";
				everInitialized = true;
			} else initialization = event.outcome === "cancelled" ? "not_started" : "failed";
		}
		settle(event.jobId, (job) => {
			if (job.settled) return;
			job.settled = true;
			if (event.outcome === "completed" && job.job.lane === "read" && dbOwnerWallClockNow() >= job.job.deadlineAt) {
				job.reject(new DbOwnerDeadlineError(event.jobId));
			} else if (event.outcome === "completed") {
				job.resolve(event.result as never);
			} else if (event.outcome === "cancelled") {
				job.reject(new DbOwnerCancelledError(event.jobId));
			} else if (event.outcome === "timed_out") {
				job.reject(new DbOwnerDeadlineError(event.jobId));
			} else {
				job.reject(
					event.error === undefined
						? new DbOwnerError("DB_OWNER_JOB_FAILED", "DB owner job failed")
						: messageFromError(event.error),
				);
			}
		});
	}

	function handleStdout(owner: ChildProcess, chunk: string): void {
		if (closed || child !== owner) return;
		let lines: readonly string[];
		try {
			lines = input.read(chunk);
		} catch (error) {
			retireOwner(error instanceof Error ? error : new Error(String(error)), owner, "failed", true);
			return;
		}
		for (const line of lines) {
			if (line.length === 0) continue;
			try {
				handleEvent(owner, JSON.parse(line) as DbOwnerEvent);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				retireOwner(
					new DbOwnerDiedError(`DB owner emitted malformed protocol output: ${message}`),
					owner,
					"failed",
					true,
				);
				break;
			}
		}
	}

	function handleExit(owner: ChildProcess, code: number | null, signal: NodeJS.Signals | null, detail?: string): void {
		if (child !== owner) return;
		const expected = closed;
		if (expected) {
			child = null;
			pid = null;
			activeJobId = null;
			input.reset();
			startPromise = null;
			state = "closed";
			lastError = null;
			unlinkCancellationRegistry();
			return;
		}
		const message = signal === null ? `DB owner exited with code ${code ?? "unknown"}` : `DB owner killed by ${signal}`;
		retireOwner(
			new DbOwnerDiedError(detail === undefined ? diagnostic(message) : `${message}; child stderr: ${detail}`),
			owner,
			state === "starting" || state === "failed" ? "failed" : "dead",
			true,
		);
	}

	function handleTransportError(owner: ChildProcess, error: Error): void {
		if (child !== owner || closed) return;
		setImmediate(() => {
			if (child !== owner || closed) return;
			const message = error.message;
			retireOwner(
				new DbOwnerDiedError(stderr.trim().length === 0 ? message : `${message}; child stderr: ${stderr.trim()}`),
				owner,
				state === "starting" ? "failed" : "dead",
				true,
			);
		});
	}

	async function start(): Promise<void> {
		if (closed) throw new DbOwnerClosedError();
		if (schemaRefusal !== null) throw schemaRefusal;
		if (state === "ready" && child !== null) {
			const owner = child;
			if (ownerIsDead(owner)) {
				retireOwner(new DbOwnerDiedError(), owner, "dead", true);
				return await start();
			}
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			if (child !== owner || state !== "ready") return await start();
			if (everInitialized && initialization === "not_started" && startPromise === null) {
				startPromise = reinitialize();
				recovery = startPromise;
				await finishStart(startPromise);
			}
			return;
		}
		if (staleEpoch) throw new DbOwnerEpochRetiredError();
		if (startPromise !== null) return await startPromise;
		const retiredClose = retiredChildClose;
		if (retiredClose !== null) {
			await new Promise<void>((resolve) => {
				retiredWaiters.add(resolve);
				void retiredClose.then(() => {
					retiredWaiters.delete(resolve);
					resolve();
				});
			});
			if (closed) throw new DbOwnerClosedError();
			if (retiredChildClose === retiredClose) retiredChildClose = null;
			return await start();
		}
		const timeoutMs = resolveStartupTimeoutMs(options);
		const mustReinitialize = everInitialized && initialization !== "running" && initialization !== "migrating";
		if (mustReinitialize) initialization = "not_started";
		state = "starting";
		coreEpoch = undefined;
		relabelState = null;
		lastError = null;
		stderr = "";
		generation++;
		startPromise = new Promise<void>((resolve, reject) => {
			startupResolve = resolve;
			startupReject = reject;
			const workerEnv: NodeJS.ProcessEnv = {
				...process.env,
				SIGNET_DB_OWNER_DB_PATH: options.dbPath,
				SIGNET_DB_OWNER_WORKER: "1",
				...(options.sqlitePath === undefined ? {} : { SIGNET_DB_OWNER_SQLITE_PATH: options.sqlitePath }),
				SIGNET_DB_OWNER_CANCEL_REGISTRY: cancellationRegistryPath,
				SIGNET_DB_OWNER_RETIREMENT_PATH: retirementPath,
				SIGNET_DB_OWNER_PARENT_PID: String(process.pid),
			};
			delete workerEnv.SIGNET_DAEMON_ENTRYPOINT;
			const owner = spawn(process.execPath, dbOwnerWorkerArguments(options.workerPath), {
				env: workerEnv,
				stdio: ["pipe", "pipe", "pipe"],
			});
			child = owner;
			activeChildClose = new Promise<void>((resolve) => {
				owner.once("close", () => resolve());
			});
			const appendStderr = (chunk: string): void => {
				stderr = `${stderr}${chunk}`.slice(-8_192);
			};
			owner.stdout?.setEncoding("utf8");
			owner.stdout?.on("data", (chunk: string) => handleStdout(owner, chunk));
			owner.stdin?.on("error", (error: Error) => handleTransportError(owner, error));
			owner.stderr?.setEncoding("utf8");
			owner.stderr?.on("data", appendStderr);
			owner.once("error", (error: Error) => handleTransportError(owner, error));
			owner.once("close", (code, signal) => handleExit(owner, code, signal, stderr.trim() || undefined));
			const timer = setTimeout(() => {
				if (state !== "ready") {
					const error = new DbOwnerError(
						"DB_OWNER_START_TIMEOUT",
						diagnostic(`DB owner did not become ready within ${timeoutMs}ms`),
					);
					retireOwner(error, owner, "failed", true);
				}
			}, timeoutMs);
			const resolveStartup = startupResolve;
			const rejectStartup = startupReject;
			startupResolve = () => {
				clearTimeout(timer);
				resolveStartup?.();
			};
			startupReject = (error: unknown) => {
				clearTimeout(timer);
				rejectStartup?.(error);
			};
		});
		if (mustReinitialize) {
			startPromise = startPromise.then(reinitialize);
			recovery = startPromise;
		}
		await finishStart(startPromise);
	}

	async function reinitialize(): Promise<void> {
		const owner = child;
		try {
			await initialize(initializationAgentsDir);
		} catch (error) {
			if (error instanceof DbOwnerDeadlineError && owner !== null) retireOwner(error, owner, "failed", true);
			throw error;
		}
	}

	async function finishStart(current: Promise<void>): Promise<void> {
		try {
			await current;
		} finally {
			if (startPromise === current) startPromise = null;
			if (recovery === current) recovery = null;
		}
	}

	function dispatch(jobId: string): void {
		const prepared =
			recovery !== null && pending.get(jobId)?.job.request.kind !== "initialize" ? recovery.then(start) : start();
		void prepared.then(
			async () => {
				const entry = pending.get(jobId);
				if (entry === undefined || entry.settled) return;
				if (recovery !== null && entry.job.request.kind !== "initialize") {
					dispatch(jobId);
					return;
				}
				const owner = child;
				if (owner === null || state !== "ready") {
					dispatch(jobId);
					return;
				}
				const serialized = serializeSubmission(entry.job);
				let submission: string | Uint8Array;
				if (typeof serialized === "string") submission = serialized;
				else {
					try {
						submission = await serialized;
					} catch (error) {
						settle(jobId, (job) => {
							job.resolveMetrics(undefined);
							if (!job.settled) {
								job.settled = true;
								job.reject(error);
							}
						});
						return;
					}
					const current = pending.get(jobId);
					if (current === undefined || current.settled) return;
					if (child !== owner || state !== "ready") {
						dispatch(jobId);
						return;
					}
				}
				if (!admitLargeMessage(jobId, entry, submission.length)) return;
				entry.dispatching = true;
				void write(owner, submission).then(
					() => {
						const current = pending.get(jobId);
						if (current === undefined || current.settled) return;
						current.dispatching = false;
						if (child !== owner) {
							settle(jobId, (job) => {
								job.resolveMetrics(undefined);
								if (!job.settled) {
									job.settled = true;
									job.reject(new DbOwnerDiedError());
								}
							});
							return;
						}
						current.dispatched = true;
					},
					(error: unknown) => {
						const current = pending.get(jobId);
						if (error instanceof DbOwnerFrameTooLargeError) {
							settle(jobId, (job) => {
								job.resolveMetrics(undefined);
								if (!job.settled) {
									job.settled = true;
									job.reject(new DbOwnerError(error.code, error.message));
								}
							});
							return;
						}
						if (error instanceof DbOwnerDiedError && current !== undefined) current.dispatching = false;
						if (child !== owner || closed) return;
						const transportError =
							error instanceof DbOwnerDiedError
								? error
								: new DbOwnerDiedError(error instanceof Error ? error.message : String(error));
						retireOwner(transportError, owner, state === "starting" ? "failed" : "dead", true);
						if (child === owner || pending.get(jobId)?.settled === true) return;
						dispatch(jobId);
					},
				);
			},
			(error: unknown) => {
				const entry = pending.get(jobId);
				if (
					error instanceof DbOwnerRetiredError &&
					entry !== undefined &&
					!entry.dispatched &&
					!entry.dispatching &&
					!closed
				) {
					dispatch(jobId);
					return;
				}
				settle(jobId, (entry) => {
					entry.resolveMetrics(undefined);
					if (!entry.settled) {
						entry.settled = true;
						entry.reject(error);
					}
				});
			},
		);
	}

	function submit<Result>(request: DbOwnerRequest, submitOptions: DbOwnerSubmitOptions): DbOwnerJobHandle<Result> {
		if (closed) throw new DbOwnerClosedError();
		if (staleEpoch && submitOptions.lane !== "read" && submitOptions.lane !== "verify")
			throw new DbOwnerEpochRetiredError();
		if (writeBlocked && submitOptions.lane !== "read" && submitOptions.lane !== "verify")
			throw new DbOwnerWritesBlockedError();
		if (!Number.isFinite(submitOptions.deadlineMs) || submitOptions.deadlineMs <= 0) {
			throw new RangeError("DB owner deadlineMs must be a positive finite number");
		}
		const maxDeadlineMs =
			submitOptions.lane === "maintenance" || submitOptions.lane === "verify"
				? DB_OWNER_MAX_MAINTENANCE_DEADLINE_MS
				: MAX_DB_OWNER_DEADLINE_MS;
		if (submitOptions.deadlineMs > maxDeadlineMs) {
			throw new DbOwnerAdmissionError(
				"DB_OWNER_WORK_BUDGET",
				`DB owner deadlineMs exceeds the ${maxDeadlineMs}ms admission limit for the ${submitOptions.lane} lane`,
			);
		}
		const estimatedWorkUnits = submitOptions.estimatedWorkUnits ?? 1;
		if (!Number.isFinite(estimatedWorkUnits) || estimatedWorkUnits < 0) {
			throw new RangeError("DB owner estimatedWorkUnits must be a non-negative finite number");
		}
		if (estimatedWorkUnits > MAX_DB_OWNER_WORK_UNITS) {
			throw new DbOwnerAdmissionError(
				"DB_OWNER_WORK_BUDGET",
				`DB owner estimatedWorkUnits exceeds the ${MAX_DB_OWNER_WORK_UNITS}-unit admission limit`,
			);
		}
		const workloadClass =
			submitOptions.workloadClass ??
			(submitOptions.lane === "maintenance" || submitOptions.lane === "verify" ? "maintenance" : "foreground");
		const classJobs =
			[...pending.values()].filter((entry) => entry.job.workloadClass === workloadClass).length +
			[...abandonedWorkloadClasses.values()].filter((entry) => entry === workloadClass).length;
		const maxClassJobs = workloadClass === "foreground" ? MAX_DB_OWNER_FOREGROUND_JOBS : MAX_DB_OWNER_MAINTENANCE_JOBS;
		if (classJobs >= maxClassJobs) {
			throw new DbOwnerAdmissionError(
				"DB_OWNER_QUEUE_FULL",
				`DB owner ${workloadClass} admission queue is full at ${maxClassJobs} admitted jobs`,
			);
		}
		const releaseAdmission = migrationControl.admit("db-owner");
		let admissionReleased = false;
		const release = (): void => {
			if (admissionReleased) return;
			admissionReleased = true;
			releaseAdmission();
		};
		const now = dbOwnerWallClockNow();
		const job: DbOwnerJob = {
			id: `db-owner-${process.pid}-${++sequence}`,
			writePrincipal: currentWritePrincipal(),
			operation: submitOptions.operation,
			lane: submitOptions.lane,
			...(submitOptions.lane === "verify" ? { allowWriteBlocked: true } : {}),
			workloadClass,
			enqueuedAt: now,
			deadlineAt: now + submitOptions.deadlineMs,
			...(submitOptions.commitDeadlineMs === undefined
				? {}
				: { commitDeadlineAt: now + submitOptions.commitDeadlineMs }),
			estimatedWorkUnits,
			cancellation: "pending",
			request,
		};
		let pendingJob: PendingJob<Result> | null = null;
		let resolveMetrics: (value: DbOwnerJobMetrics | undefined) => void = () => {};
		const metrics = new Promise<DbOwnerJobMetrics | undefined>((resolve) => {
			resolveMetrics = resolve;
		});
		const result = new Promise<Result>((resolve, reject) => {
			const expire = (): void => {
				const entry = pending.get(job.id);
				if (entry === undefined || entry.settled) return;
				lastError = `deadline exceeded for ${job.id}`;
				const owner = child;
				const dispatched = entry.dispatched || entry.dispatching;
				if (dispatched) recordCancellation(job.id);
				settle(job.id, (settledJob) => {
					if (dispatched) {
						abandonedMetrics.set(job.id, settledJob.resolveMetrics);
						abandonedWorkloadClasses.set(job.id, settledJob.job.workloadClass);
					} else {
						settledJob.resolveMetrics(undefined);
					}
					if (!settledJob.settled) {
						settledJob.settled = true;
						settledJob.reject(new DbOwnerDeadlineError(job.id));
					}
				});
				if (dispatched && owner !== null && state === "ready") {
					void write(owner, { type: "cancel", jobId: job.id }).catch(() => {});
				}
			};
			const timer = setTimeout(expire, submitOptions.deadlineMs);
			pendingJob = {
				...(submitOptions.commitDeadlineMs === undefined
					? {}
					: {
							commitTimer: setTimeout(
								() => cancel(job.id, new DbOwnerDeadlineError(job.id)),
								submitOptions.commitDeadlineMs,
							),
						}),
				expire,
				progressSequence: 0,
				startedAt: now,
				migrationsComplete: false,
				job,
				resolve,
				reject,
				timer,
				resolveMetrics,
				settled: false,
				dispatched: false,
				dispatching: false,
				largeMessageChars: 0,
				deadlineMs: submitOptions.deadlineMs,
			};
			pending.set(job.id, pendingJob as PendingJob<unknown>);
			void metrics.then(release, release);
			if (request.kind === "initialize") initialization = "running";
			dispatch(job.id);
		});
		observeRequestOwnerJob(request, submitOptions.lane, submitOptions.operation, now, metrics);
		return {
			job,
			result: result.catch((error: unknown) => {
				recordClassifiedDestination(error);
				throw error;
			}),
			metrics,
			dispatched: () => pendingJob !== null && (pendingJob.dispatched || pendingJob.dispatching),
			cancel: () => cancel(job.id),
		};
	}

	function cancel(jobId: string, reason: DbOwnerError = new DbOwnerCancelledError(jobId)): void {
		const entry = pending.get(jobId);
		if (entry === undefined || entry.settled) return;
		const active = activeJobId === jobId;
		const recorded = recordCancellation(jobId);
		if (active) {
			return;
		}
		const dispatched = entry.dispatched || entry.dispatching;
		if (dispatched && entry.job.commitDeadlineAt !== undefined) {
			if (!recorded || existsSync(dbOwnerStartMark(cancellationRegistryPath, jobId))) return;
		}
		settle(jobId, (job) => {
			if (dispatched) {
				abandonedMetrics.set(jobId, job.resolveMetrics);
				abandonedWorkloadClasses.set(jobId, job.job.workloadClass);
			} else {
				job.resolveMetrics(undefined);
			}
			if (!job.settled) {
				job.settled = true;
				job.reject(reason);
			}
		});
		if (state === "ready" && child !== null) void write(child, { type: "cancel", jobId }).catch(() => {});
	}

	function setWriteBlocked(blocked: boolean): void {
		writeBlocked = blocked;
		if (blocked) {
			for (const entry of [...pending.values()]) {
				if (entry.job.lane !== "read" && entry.job.lane !== "verify") cancel(entry.job.id);
			}
		}
		if (state !== "ready" || child === null) return;
		const owner = child;
		void write(owner, { type: "set_write_blocked", blocked }).catch((error: unknown) => {
			if (child !== owner || closed) return;
			retireOwner(error instanceof Error ? error : new Error(String(error)), owner, "dead", true);
		});
	}

	async function awaitResult<Result>(handle: DbOwnerJobHandle<Result>, timeoutMs?: number): Promise<Result> {
		if (timeoutMs === undefined) return await handle.result;
		return await new Promise<Result>((resolve, reject) => {
			const timer = setTimeout(() => {
				handle.cancel();
				reject(new DbOwnerDeadlineError(handle.job.id));
			}, timeoutMs);
			handle.result.then(
				(value) => {
					clearTimeout(timer);
					resolve(value);
				},
				(error: unknown) => {
					clearTimeout(timer);
					reject(error);
				},
			);
		});
	}

	async function close(): Promise<void> {
		if (closePromise !== null) return closePromise;
		for (const timer of hardDeadlineTimers.values()) clearTimeout(timer);
		hardDeadlineTimers.clear();
		if (livenessTimer !== null) clearInterval(livenessTimer);
		livenessTimer = null;
		migrationControl.beginDrain();
		const owner = child;
		const ownerClose = activeChildClose;
		const retiredClose = retiredChildClose;
		closed = true;
		for (const resolve of retiredWaiters) resolve();
		retiredWaiters.clear();
		startupReject?.(new DbOwnerClosedError());
		startupResolve = null;
		startupReject = null;
		state = "failed";
		lastError = "DB owner client is closing; active job outcome may be unknown";
		rejectAll(new DbOwnerDiedError(lastError));
		for (const resolveMetrics of abandonedMetrics.values()) resolveMetrics(undefined);
		abandonedMetrics.clear();
		abandonedWorkloadClasses.clear();
		if (owner !== null) {
			void write(owner, { type: "shutdown" }).catch(() => {});
		}
		const closeEvents = [ownerClose, retiredClose].filter((event): event is Promise<void> => event !== null);
		const completion = (async (): Promise<void> => {
			let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
			let closeWaitTimer: ReturnType<typeof setTimeout> | null = null;
			if (owner !== null) {
				forceKillTimer = setTimeout(() => {
					try {
						owner.kill("SIGKILL");
					} catch {}
				}, DB_OWNER_CLOSE_FORCE_KILL_AFTER_MS);
			}
			const exited = await Promise.race([
				Promise.all(closeEvents).then(() => true),
				new Promise<boolean>((resolve) => {
					closeWaitTimer = setTimeout(() => resolve(false), DB_OWNER_CLOSE_WAIT_MS);
				}),
			]);
			if (forceKillTimer !== null) clearTimeout(forceKillTimer);
			if (closeWaitTimer !== null) clearTimeout(closeWaitTimer);
			if (!exited) {
				try {
					owner?.kill("SIGKILL");
				} catch {}
				const message = `DB owner process ${owner?.pid ?? pid ?? "unknown"} did not exit within ${DB_OWNER_CLOSE_WAIT_MS}ms after shutdown; the database lock remains held until it exits`;
				lastError = message;
				void Promise.all(closeEvents)
					.then(() => {
						if (retiredChildClose === retiredClose) retiredChildClose = null;
						if (child === null && retiredChildClose === null) {
							state = "closed";
							pid = null;
							lastError = null;
							unlinkCancellationRegistry();
						}
					})
					.catch(() => {});
				throw new DbOwnerDiedError(message);
			}
			if (retiredChildClose === retiredClose) retiredChildClose = null;
			state = "closed";
			pid = null;
			lastError = null;
			unlinkCancellationRegistry();
		})();
		closePromise = completion;
		return completion;
	}

	async function initialize(agentsDir?: string): Promise<DbOwnerInitializationResult> {
		initializationAgentsDir = agentsDir;
		migration = null;
		const handle = submit<DbOwnerInitializationResult>(
			{ kind: "initialize", agentsDir },
			{ operation: "db.initialize", lane: "maintenance", deadlineMs: 60_000, estimatedWorkUnits: 10_000 },
		);
		try {
			return await handle.result;
		} catch (error) {
			if (error instanceof DbOwnerCancelledError && initialization === "running") initialization = "not_started";
			throw error;
		}
	}

	return {
		start,
		initialize,
		submit,
		retireWrites() {
			if (staleEpoch) return;
			void options.onRetire?.();
			staleEpoch = true;
			lastError = "another owner took over this workspace";
			if (child !== null) {
				const owner = child;
				try {
					appendFileSync(retirementPath, "", { mode: 0o600 });
				} catch (error) {
					retireOwner(error instanceof Error ? error : new Error(String(error)), owner, "dead", true);
					return;
				}
				void write(owner, { type: "retire_writes" }).catch((error: unknown) => {
					if (child === owner)
						retireOwner(error instanceof Error ? error : new Error(String(error)), owner, "dead", true);
				});
			}
		},
		setWriteBlocked,
		awaitResult,
		cancel: (jobId) => cancel(jobId),
		health: currentHealth,
		authorityVersion: () => (state === "ready" ? authorityVersion : null),
		relabelState: () => (state === "ready" ? relabelState : null),
		close,
		migrationControl: () => migrationControl,
	};
}
