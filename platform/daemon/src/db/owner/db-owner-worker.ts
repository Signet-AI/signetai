import { requireSourcePurgeGeneration } from "../../sources/lifecycle/source-deletion-receipts";
import {
	compartmentForWrite,
	configureEvidencePurgeConnection,
	syncEmbeddingCompartment,
	inFlightClassificationSql,
} from "@signet/core-binding";
import { indexProjectMode } from "../../embeddings/vectors/projection";
import { settlePromotedModel, type EmbeddingModelPromotion } from "../../embeddings/index/model-owner";
import { registerInlineDomainCommand, registerInlineIsolationCommand } from "./runtime";
import { expandScopeSlots, hasScopeSlots } from "./statement-scope";
import { DbOwnerFrameTooLargeError, DbOwnerLineBuffer, encodeDbOwnerMessage } from "./line-buffer";
import { ScopedHeadCache } from "../../dreaming/head/scoped-cache";
import type { Database as BunDatabase } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
	coreCall,
	coreOperationMutates,
	isolationCommand,
	open,
	openConnection,
	ownerOrphaned,
	type Connection,
	type CoreHandle,
	type HeadInspection,
	type MaintenanceCommand,
	type DomainCommand,
	type OwnerAdmission,
	domainCall,
	domainCommand,
	maintenanceCall,
} from "@signet/core-binding";
import { DbOwnerEpochRetiredError, DbOwnerError } from "./errors";

import { deleteEmbeddingsInTx, resolveWriteCompartmentParameterInTx, vectorToBlob } from "./helpers";
import { dirname, resolve } from "node:path";
import {
	attempt as attemptOrUndefined,
	rollbackActiveTransaction,
	TransactionRollbackError,
	transactionActive,
	withWritePrincipal,
	activeVectorProjectionTable,
	resolveSqliteJournalConfig,
	requireReadScope,
	readScopeSql,
	resolveWorkspaceLayout,
	withFtsAdmissionWrites,
	flushFtsAdmissionWrites,
	FTS_BASES,
	hasPendingFtsAdmissionRepair,
	repairFtsAdmissionStepInTx,
	forgetDeletedTurnWordsInTx,
} from "@signet/core";
import { type ReadDb, readVecEmbeddingDimensions, type WriteDb } from "./accessor";
import type {
	DbOwnerCommand,
	DbOwnerEvent,
	DbOwnerRelabelState,
	DbOwnerJob,
	DbOwnerJobMetrics,
	DbOwnerNativeMemoryIndex,
	DbOwnerParameter,
	DbOwnerRecallPayload,
	DbOwnerSerializedError,
	DbOwnerStatement,
} from "./protocol";
import {
	DB_OWNER_MAX_DEADLINE_MS,
	DB_OWNER_MAX_MAINTENANCE_DEADLINE_MS,
	DB_OWNER_MAX_QUEUE_DEPTH,
	DB_OWNER_MAX_RESULT_BYTES,
	DB_OWNER_MAX_TRANSACTION_STATEMENTS,
	DB_OWNER_MAX_WORK_UNITS,
	dbOwnerStartMark,
	serializeError,
} from "./protocol";
import type { PragmaDb } from "../maintenance/vacuum";
import {
	awaitEmbeddingProviderAvailable,
	recordEmbeddingProviderFailure,
} from "../../inference/embeddings/circuit-breaker";
import { getDreamingHygieneCandidatesInDb } from "../../ontology/graph/hygiene";
import type { EmbeddingConfig } from "../../config/memory-config";
import { type MemoryArtifactUpsertFields, upsertMemoryArtifactInTx } from "../../sources/lifecycle/memory-lineage";
import { NATIVE_MEMORY_BRIDGE_SOURCE_NODE_ID } from "../../sources/providers/native-memory/constants";
import {
	applyObsidianSourceStructureInTx,
	applyObsidianSourceStructurePurgeInTx,
	isObsidianSourceFileIndexedInTx,
	purgeObsidianSourceFileStructureInTx,
} from "../../sources/providers/obsidian/graph";
import { enqueueDreamingAttentionInTx } from "../../dreaming/passes/attention";
import {
	readableSourceHasEligibleEvidence,
	sourceHasEligibleUnconsumedEvidence,
} from "../../dreaming/evidence/consumption";
import { DREAMING_SURPRISAL_SELECTOR_VERSION, selectDreamingSurprisalInDb } from "../../dreaming/passes/surprisal";
import type { writeSessionTranscriptRow } from "../../transcripts/store/session-transcripts";
import {
	indexSourceArtifactStructureInTx,
	purgeSourceArtifactStructureInTx,
} from "../../sources/lifecycle/artifact-graph";
import { purgeSourceBatchInTx } from "../../sources/lifecycle/purge-tx";
import { applySourceSnapshotImportInTx } from "../../sources/lifecycle/snapshots";
import { commitTranscriptImportOwned } from "../../transcripts/import/commit";
import { applyVectorRepairBatch, VectorRepairAbortError } from "../../embeddings/vectors/repair-owner";

interface SqliteRunResult {
	readonly changes: number;
	readonly lastInsertRowid?: number | bigint;
}

interface SqliteStatement {
	finalize?(): void;
	all<Row = unknown>(...params: readonly unknown[]): Row[];
	get(...params: readonly unknown[]): Record<string, unknown> | null | undefined;
	run(...params: readonly unknown[]): SqliteRunResult;
}

interface SqliteDatabase {
	readonly inTransaction: boolean;
	prepare(sql: string): SqliteStatement;
	exec(sql: string): void;
	loadExtension?(path: string): void;
	close(throwOnError?: boolean): void;
}

interface JobExecutionContext {
	readonly lane: DbOwnerJob["lane"];
	readonly jobId: string;
	deadlineAt: number;
	committed: boolean;
}

const RETIRING_ERROR = {
	name: "DbOwnerError",
	code: "DB_OWNER_RETIRING",
	message: "DB owner is retiring; commit refused",
} satisfies DbOwnerSerializedError;

class DbOwnerCancellationRequested extends Error {
	constructor() {
		super("DB owner job cancelled before commit");
		this.name = "DB_OWNER_CANCELLED";
	}
}

const PARENT_SHUTDOWN_GRACE_MS = 10_000;
const OWNER_EXIT_FLUSH_GRACE_MS = 10_000;
const ORPHAN_EXIT_CODE = 1;

export function shouldRecordDbOwnerCancellation(
	jobId: string,
	activeJobId: string | null,
	foregroundJobs: readonly Pick<DbOwnerJob, "id">[],
	maintenanceJobs: readonly Pick<DbOwnerJob, "id">[],
): boolean {
	if (jobId === activeJobId) return false;
	return foregroundJobs.some((job) => job.id === jobId) || maintenanceJobs.some((job) => job.id === jobId);
}

function ownerAdmission(
	command: MaintenanceCommand | DomainCommand,
	job: Pick<DbOwnerJob, "deadlineAt" | "enqueuedAt">,
): OwnerAdmission {
	const grantedMs = Math.max(1, Math.floor(job.deadlineAt - job.enqueuedAt));
	const remainingMs = Math.min(grantedMs, Math.max(1, Math.floor(job.deadlineAt - Date.now())));
	if (command.op === "integrity.step" && remainingMs * 2 < Math.min(command.payload.limits.deadlineMs, grantedMs))
		throw Object.assign(new Error("Integrity slice deadline was consumed by the owner queue"), {
			code: "DB_OWNER_DEADLINE",
		});
	return { grantedMs, waitedMs: grantedMs - remainingMs };
}

export function runDbOwnerWorker(): void {
	const dbPath = process.env.SIGNET_DB_OWNER_DB_PATH;
	if (dbPath === undefined) throw new Error("DB owner requires SIGNET_DB_OWNER_DB_PATH");
	const ownerDbPath = dbPath;
	const cancellationRegistryPath = process.env.SIGNET_DB_OWNER_CANCEL_REGISTRY;
	const retirementPath = process.env.SIGNET_DB_OWNER_RETIREMENT_PATH;
	function cancellationRequested(jobId: string): boolean {
		if (cancellationRegistryPath === undefined) return false;
		try {
			return readFileSync(cancellationRegistryPath, "utf8").includes(`${jobId}\n`);
		} catch {
			return false;
		}
	}
	const authorityInstance = randomUUID();
	let authorityEpoch = 0n;
	let authorityEpochReady = false;
	let staleEpoch = false;
	const expectedParent = Number(process.env.SIGNET_DB_OWNER_PARENT_PID);
	if (!Number.isSafeInteger(expectedParent) || expectedParent <= 0)
		throw new Error("DB owner requires SIGNET_DB_OWNER_PARENT_PID");
	if (process.ppid !== expectedParent) process.exit(1);
	const parentPid = expectedParent;
	let parentShutdownGrace: ReturnType<typeof setTimeout> | undefined;
	const awaitParentShutdown = (): void => {
		if (parentShutdownGrace !== undefined) return;
		parentShutdownGrace = setTimeout(() => closeAndExit(0), PARENT_SHUTDOWN_GRACE_MS);
		parentShutdownGrace.unref();
	};
	process.on("SIGTERM", awaitParentShutdown);
	process.on("SIGINT", awaitParentShutdown);
	let db = undefined as unknown as SqliteDatabase;
	let readDb: SqliteDatabase | undefined;
	let coreConnection: Connection;
	let coreHandle: CoreHandle;
	let domainRegistrations: ReadonlyMap<string, { readonly mutating: boolean; readonly ownerKind?: string }>;
	const scopedHeads = new ScopedHeadCache((key) => {
		writeTemporary(() => {
			coreConnection.prepare("DELETE FROM temp.signet_head_dependencies WHERE cache_key=?").run(key);
			coreConnection.prepare("DELETE FROM temp.signet_head_scopes WHERE cache_key=?").run(key);
		});
	});
	const writeTemporary = (run: () => void): void => {
		coreConnection.exec("SAVEPOINT owner_temporary_write");
		try {
			run();
			coreConnection.exec("RELEASE owner_temporary_write");
		} catch (error) {
			if (transactionActive(coreConnection) !== false) {
				try {
					coreConnection.exec("ROLLBACK TO owner_temporary_write; RELEASE owner_temporary_write");
				} catch (cleanup) {
					if (transactionActive(coreConnection) !== false) throw new TransactionRollbackError(error, cleanup);
				}
			}
			throw error;
		}
	};
	let headDataVersion: unknown;
	let releaseStatements = (): void => {};
	const headClassificationScopes = new Map<string, string>();
	let parentWatch: ReturnType<typeof setInterval> | undefined;
	let ftsRepairTimer: ReturnType<typeof setTimeout> | undefined;
	let ftsRepairDue = true;
	let ftsRepairBackoff = 25;
	let ftsRepairCursor = 0;
	let workspaceRoot: string | undefined;
	function bindTranscriptWorkspace(candidate: string): string {
		if (!candidate) throw new Error("Transcript operation requires an explicit workspace");
		const layout = resolveWorkspaceLayout(candidate);
		if (resolve(layout.database) !== resolve(ownerDbPath))
			throw new Error("Transcript workspace does not match its database owner");
		if (workspaceRoot && workspaceRoot !== layout.root)
			throw new Error("Transcript workspace changed within one owner");
		workspaceRoot = layout.root;
		return workspaceRoot;
	}
	const terminate = (code: number): never => {
		try {
			try {
				readDb?.close(true);
			} finally {
				if (db !== undefined) db.close(true);
			}
		} finally {
			process.exit(code);
		}
	};
	let exiting = false;
	function retire(code: number, frames: readonly string[]): void {
		if (exiting) return;
		exiting = true;
		coreHandle?.retireWrites();
		if (parentWatch !== undefined) clearInterval(parentWatch);
		if (ftsRepairTimer !== undefined) clearTimeout(ftsRepairTimer);
		if (graceTimer !== undefined) clearTimeout(graceTimer);
		const exit = (): void => {
			terminate(code);
		};
		setTimeout(exit, OWNER_EXIT_FLUSH_GRACE_MS);
		for (const frame of frames) process.stdout.write(frame);
		if (attemptOrUndefined(() => process.stdout.end(exit)) === undefined) exit();
	}
	const closeAndExit = (code: number): void => {
		retire(code, []);
	};
	function rollbackFailed(error: unknown): boolean {
		return (
			error instanceof TransactionRollbackError ||
			(error instanceof Error && "code" in error && error.code === "ROLLBACK_FAILED")
		);
	}
	function retiresOwner(error: unknown): boolean {
		return rollbackFailed(error) || orphanedBy(error);
	}
	function orphanedBy(error: unknown): boolean {
		return (
			(typeof error === "object" && error !== null && "code" in error && error.code === "OWNER_ORPHANED") ||
			process.ppid !== parentPid ||
			ownerOrphaned()
		);
	}
	function terminalError(
		jobId: string | null,
		error: DbOwnerSerializedError,
		metrics?: { readonly startedAt: number; readonly finishedAt: number },
		outcome: "failed" | "owner_died" = "failed",
	): readonly string[] {
		if (jobId === null) return [];
		return [
			...encodeDbOwnerMessage(
				JSON.stringify({
					type: "result",
					jobId,
					outcome,
					error,
					metrics,
					authorityVersion: `${authorityInstance}:${authorityEpoch}`,
				}),
			),
		];
	}
	function exitAsOrphan(
		jobId: string | null,
		metrics?: { readonly startedAt: number; readonly finishedAt: number },
	): void {
		retire(
			ORPHAN_EXIT_CODE,
			terminalError(
				jobId,
				{ name: "DbOwnerError", code: "OWNER_ORPHANED", message: "DB owner parent exited; commit refused" },
				metrics,
			),
		);
	}
	function exitWithPoisonedConnection(
		jobId: string | null,
		error: unknown,
		metrics?: { readonly startedAt: number; readonly finishedAt: number },
	): void {
		const original = error instanceof TransactionRollbackError ? error.original : error;
		const diagnostic = error instanceof TransactionRollbackError ? error.cleanup : error;
		writeDiagnostic(`DB owner rollback failed with a transaction still active; retiring: ${String(diagnostic)}`);
		retire(1, terminalError(jobId, serializeError(original), metrics));
	}

	let relabelStateFailureReported = false;
	function readRelabelState(): DbOwnerRelabelState | undefined {
		try {
			const state = coreCall<DbOwnerRelabelState>(db, "isolation.relabel_state", {});
			relabelStateFailureReported = false;
			return state;
		} catch (error) {
			if (!relabelStateFailureReported) {
				relabelStateFailureReported = true;
				writeDiagnostic(`DB owner job state unavailable; readers query it directly: ${String(error)}`);
			}
			return undefined;
		}
	}

	function send(event: DbOwnerEvent): void {
		if (exiting) return;
		let relabelState: DbOwnerRelabelState | undefined;
		if (authorityEpochReady && event.type === "result" && !orphanedBy(undefined) && !ownerWritesRetired()) {
			const epoch = db.prepare("SELECT epoch FROM temp.signet_authority_epoch WHERE id=1").get()?.epoch;
			if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0)
				throw new Error("Invalid authority epoch");
			if (BigInt(epoch) !== authorityEpoch) {
				scopedHeads.clear();
				headClassificationScopes.clear();
			}
			authorityEpoch = BigInt(epoch);
			const dirty = db.prepare("SELECT cache_key FROM temp.signet_head_dirty").all<{ cache_key: string }>();
			for (const row of dirty) scopedHeads.invalidate(row.cache_key);
			if (dirty.length > 0) writeTemporary(() => coreConnection.exec("DELETE FROM temp.signet_head_dirty"));
			if (activeJob?.jobId === event.jobId && activeJob.lane !== "read") {
				try {
					flushFtsAdmissionWrites(db);
				} catch (error) {
					if (
						!(error instanceof Error && "code" in error && error.code === RETIRING_ERROR.code && ownerWritesRetired())
					)
						throw error;
					retireWrites();
				}
			}
			relabelState = readRelabelState();
		}
		let frames: Iterable<string>;
		try {
			frames = encodeDbOwnerMessage(
				JSON.stringify({
					...event,
					coreEpoch: event.type === "result" ? coreConnection.epoch : undefined,
					relabelState,
					authorityVersion: `${authorityInstance}:${authorityEpoch}`,
				}),
			);
		} catch (error) {
			if (!(error instanceof DbOwnerFrameTooLargeError) || event.type !== "result") throw error;
			send({
				type: "result",
				jobId: event.jobId,
				outcome: "failed",
				error: { name: error.code, message: error.message },
			});
			return;
		}
		for (const frame of frames) process.stdout.write(frame);
	}
	function writeDiagnostic(message: string): void {
		process.stderr.write(`${message}\n`);
	}
	send({ type: "ready", pid: process.pid });

	const startupStarted = process.env.SIGNET_DB_OWNER_TEST_STARTUP_STARTED;
	const startupRelease = process.env.SIGNET_DB_OWNER_TEST_STARTUP_RELEASE;
	if (startupStarted !== undefined && startupRelease !== undefined) {
		writeFileSync(startupStarted, "started\n");
		const signal = new Int32Array(new SharedArrayBuffer(4));
		while (!existsSync(startupRelease)) Atomics.wait(signal, 0, 0, 5);
	}

	try {
		coreHandle = open(dbPath, {
			networkFilesystem: resolveSqliteJournalConfig({ directory: dirname(dbPath) }).networkFilesystem,
			now: new Date().toISOString(),
			deferMigrations: true,
			bindToParent: expectedParent,
			retirementPath,
		});
		coreConnection = coreHandle.connection();
		domainRegistrations = new Map(
			coreHandle
				.call<readonly { name: string; mutating: boolean; ownerKind?: string }[]>("operations", {})
				.map((entry) => [entry.name, entry]),
		);
		db = coreConnection;
		registerInlineIsolationCommand((command) => isolationCommand(coreHandle, command));
		registerInlineDomainCommand((command, deadlineAt) =>
			domainCommand(coreHandle, command, ownerAdmission(command, { deadlineAt, enqueuedAt: Date.now() })),
		);
	} catch (error) {
		send({ type: "fatal", error: serializeError(error) });
		terminate(1);
	}
	if (db === undefined) terminate(1);
	parentWatch = setInterval(() => {
		if (process.ppid !== parentPid) exitAsOrphan(activeJob?.jobId ?? null);
	}, 50);
	parentWatch.unref();

	const BUSY_RETRIES = 3;
	const BUSY_BACKOFF_MS = 50;
	const isBusyError = (error: unknown): boolean => {
		const code = error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
		const message = error instanceof Error ? error.message : String(error);
		return code === "SQLITE_BUSY" || message.includes("SQLITE_BUSY") || message.includes("database is locked");
	};
	const wait = (milliseconds: number): void => {
		const signal = new Int32Array(new SharedArrayBuffer(4));
		Atomics.wait(signal, 0, 0, milliseconds);
	};
	const commit = (context?: JobExecutionContext): void => {
		if (context !== undefined && cancellationRequested(context.jobId)) {
			throw new DbOwnerCancellationRequested();
		}
		const commitMarker = process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED;
		const commitPauseMs = Number.parseInt(process.env.SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS ?? "0", 10);
		const commitResultPauseMs = Number.parseInt(process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS ?? "0", 10);
		const commitResultGate = process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_GATE;

		if (commitMarker !== undefined) writeFileSync(commitMarker, commitPauseMs > 0 ? "waiting\n" : "started\n");
		if (Number.isFinite(commitPauseMs) && commitPauseMs > 0) {
			Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS");
			wait(Math.min(commitPauseMs, 60_000));
		}
		db.exec("COMMIT");
		if (context !== undefined) context.committed = true;
		if (commitMarker !== undefined && Number.isFinite(commitPauseMs) && commitPauseMs > 0) {
			writeFileSync(commitMarker, "completed\n");
			Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_STARTED");
		}
		if (
			Number.isFinite(commitResultPauseMs) &&
			commitResultPauseMs > 0 &&
			commitResultGate !== undefined &&
			existsSync(commitResultGate)
		) {
			rmSync(commitResultGate, { force: true });
			Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS");
			if (commitMarker !== undefined) writeFileSync(commitMarker, "result-wait\n");
			wait(Math.min(commitResultPauseMs, 60_000));
		}
	};
	const withBusyRetry = <Result>(operation: () => Result, context?: JobExecutionContext): Result => {
		for (let attempt = 0; ; attempt += 1) {
			try {
				db.exec("BEGIN IMMEDIATE");
				const result = operation();
				commit(context);
				return result;
			} catch (error) {
				rollbackActiveTransaction(db, error);
				if (!isBusyError(error) || attempt >= BUSY_RETRIES) throw error;
				wait(BUSY_BACKOFF_MS * 2 ** attempt);
			}
		}
	};

	const cancelled = new Set<string>();
	const foregroundQueue: DbOwnerJob[] = [];
	const maintenanceQueue: DbOwnerJob[] = [];
	let foregroundStreak = 0;
	const MAX_FOREGROUND_BURST = 32;
	const FOREGROUND_GRACE_MS = 15;
	const MAINTENANCE_STARVATION_MS = 250;
	const FTS_REPAIR_STARVATION_MS = 500;
	let lastForegroundAt = 0;
	let lastMaintenanceAt = Date.now();
	let graceTimer: ReturnType<typeof setTimeout> | undefined;
	function maintenanceHoldMs(): number {
		if (foregroundQueue.length > 0 || maintenanceQueue.length === 0) return 0;
		const now = Date.now();
		if (now - lastMaintenanceAt >= MAINTENANCE_STARVATION_MS) return 0;
		return Math.max(0, FOREGROUND_GRACE_MS - (now - lastForegroundAt));
	}
	let lastFtsRepairAt = 0;
	let ftsRepairBacklog = false;
	function ftsRepairHoldMs(): number {
		if (!ftsRepairBacklog) return 0;
		const now = Date.now();
		if (now - lastFtsRepairAt >= FTS_REPAIR_STARVATION_MS) return 0;
		const lastTurnAt = foregroundQueue.length > 0 ? Math.max(lastFtsRepairAt, lastMaintenanceAt) : lastFtsRepairAt;
		if (now - lastTurnAt >= MAINTENANCE_STARVATION_MS) return 0;
		if (foregroundQueue.length > 0 || maintenanceQueue.length > 0) return FOREGROUND_GRACE_MS;
		return Math.max(0, FOREGROUND_GRACE_MS - (now - lastForegroundAt));
	}
	let activeJob: JobExecutionContext | null = null;
	let writeBlocked = false;
	let draining = false;

	let metadataStreak = 0;
	function metadataRead(job: DbOwnerJob): boolean {
		return job.lane === "read" && job.request.kind === "query" && job.request.statement.readonly === true;
	}
	function nextForeground(): DbOwnerJob | undefined {
		const metadataIndex = foregroundQueue.findIndex(metadataRead);
		const corpusIndex = foregroundQueue.findIndex((job) => !metadataRead(job));
		if (metadataIndex >= 0 && (metadataStreak < 8 || corpusIndex < 0)) {
			metadataStreak = Math.min(8, metadataStreak + 1);
			return foregroundQueue.splice(metadataIndex, 1)[0];
		}
		metadataStreak = 0;
		return foregroundQueue.splice(Math.max(0, corpusIndex), 1)[0];
	}
	function nextJob(): DbOwnerJob | undefined {
		if (foregroundQueue.length > 0 && (maintenanceQueue.length === 0 || foregroundStreak < MAX_FOREGROUND_BURST)) {
			foregroundStreak += 1;
			return nextForeground();
		}
		if (maintenanceQueue.length > 0) {
			foregroundStreak = 0;
			return maintenanceQueue.shift();
		}
		if (foregroundQueue.length > 0) {
			foregroundStreak += 1;
			return nextForeground();
		}
		return undefined;
	}

	function bindParameter(value: DbOwnerParameter, writeBatch = false): unknown {
		if (typeof value === "object" && value !== null && value.type === "compartment") {
			if (!writeBatch) throw new Error("compartment_parameter_requires_batch");
			return resolveWriteCompartmentParameterInTx(db, value);
		}
		if (typeof value === "object" && value !== null && value.type === "bytes") {
			return Buffer.from(value.base64, "base64");
		}
		return value;
	}

	function resultLimitError(name: string, message: string): Error {
		const error = new Error(message);
		error.name = name;
		return error;
	}

	function enforceResultLimit(statement: DbOwnerStatement, value: unknown): unknown {
		const maxResultBytes = statement.maxResultBytes ?? DB_OWNER_MAX_RESULT_BYTES;
		if (!Number.isInteger(maxResultBytes) || maxResultBytes <= 0 || maxResultBytes > DB_OWNER_MAX_RESULT_BYTES) {
			throw resultLimitError(
				"DB_OWNER_RESULT_LIMIT_INVALID",
				`DB owner maxResultBytes must be an integer from 1 to ${DB_OWNER_MAX_RESULT_BYTES}`,
			);
		}
		const serialized = JSON.stringify(value) ?? "null";
		const resultBytes = Buffer.byteLength(serialized, "utf8");
		if (resultBytes > maxResultBytes) {
			throw resultLimitError(
				"DB_OWNER_RESULT_TOO_LARGE",
				`DB owner result is ${resultBytes} bytes, above the ${maxResultBytes}-byte limit; page the query or reduce its columns (${statement.sql.replace(/\s+/g, " ").trim().slice(0, 160)})`,
			);
		}
		return value;
	}

	function executeStatement(
		statement: DbOwnerStatement,
		context?: JobExecutionContext,
		writeTransaction = false,
	): unknown {
		const bound = () => {
			const scoped = expandScopeSlots(db, statement.sql, statement.params ?? []);
			return {
				prepared: db.prepare(scoped.sql),
				params: scoped.params.map((value) => bindParameter(value, writeTransaction)),
			};
		};
		if ((statement.result === "all" || statement.result === "get") && statement.readonly !== false) {
			const read = () => {
				const { prepared, params } = bound();
				return enforceResultLimit(
					statement,
					statement.result === "all" ? prepared.all(...params) : prepared.get(...params),
				);
			};
			return hasScopeSlots(statement.sql) && !coreConnection.inTransaction ? withReadTransaction(read) : read();
		}
		if (statement.result === "all" || statement.result === "get") {
			return withBusyRetry(() => {
				const { prepared, params } = bound();
				return enforceResultLimit(
					statement,
					statement.result === "all" ? prepared.all(...params) : prepared.get(...params),
				);
			}, context);
		}
		if (statement.transactional === false) {
			const { prepared, params } = bound();
			const result = prepared.run(...params);
			if (context !== undefined) context.committed = true;
			return enforceResultLimit(statement, result);
		}

		return withBusyRetry(() => {
			const { prepared, params } = bound();
			return enforceResultLimit(statement, prepared.run(...params));
		}, context);
	}

	function withReadTransaction<Result>(read: () => Result): Result {
		if (coreConnection.inTransaction) return read();
		coreConnection.exec("BEGIN");
		try {
			const result = read();
			coreConnection.exec("COMMIT");
			return result;
		} catch (error) {
			rollbackActiveTransaction(coreConnection, error);
			throw error;
		}
	}

	function executeReadOnlyStatement(statement: DbOwnerStatement): unknown {
		if (statement.result === "run") throw new Error("DB owner readonly statements must return rows");
		const reuse = /^(SELECT|WITH)\b/i.test(statement.sql.trimStart());
		const readonlyDb =
			(reuse ? readDb : undefined) ??
			openConnection(ownerDbPath, {
				networkFilesystem: false,
				now: new Date().toISOString(),
				readonly: true,
			});
		try {
			if (readonlyDb !== readDb) {
				configureEvidencePurgeConnection(readonlyDb);
				if (reuse) readDb = readonlyDb;
			}
			const scopedRead = hasScopeSlots(statement.sql);
			if (scopedRead) readonlyDb.exec("BEGIN");
			try {
				const scoped = expandScopeSlots(readonlyDb, statement.sql, statement.params ?? []);
				const params = scoped.params.map((value) => bindParameter(value));
				const prepared = readonlyDb.prepare(scoped.sql);
				try {
					return statement.result === "all"
						? enforceResultLimit(statement, prepared.all(...params))
						: enforceResultLimit(statement, prepared.get(...params));
				} finally {
					prepared.finalize?.();
				}
			} finally {
				if (scopedRead) readonlyDb.exec("COMMIT");
			}
		} finally {
			if (readonlyDb !== readDb) readonlyDb.close(true);
		}
	}

	function executeTransaction(
		statements: readonly DbOwnerStatement[],
		context?: JobExecutionContext,
	): readonly unknown[] {
		if (statements.length === 0 || statements.length > DB_OWNER_MAX_TRANSACTION_STATEMENTS) {
			throw new Error(`DB owner transaction must contain 1 to ${DB_OWNER_MAX_TRANSACTION_STATEMENTS} statements`);
		}
		return withBusyRetry(() => {
			const results: unknown[] = [];
			for (const statement of statements) {
				const result = executeStatement({ ...statement, transactional: false }, context, true);
				results.push(result);
				if (
					statement?.requireChanges === true &&
					typeof result === "object" &&
					result !== null &&
					"changes" in result &&
					result.changes === 0
				) {
					throw new Error("DB owner transaction precondition changed zero rows");
				}
			}
			return enforceResultLimit({ sql: "DB_OWNER_TRANSACTION", result: "all" }, results) as readonly unknown[];
		}, context);
	}

	function executeBatch(
		statements: readonly DbOwnerStatement[],
		requireChanges: boolean,
		context?: JobExecutionContext,
		embeddingProjection?: import("../../embeddings/vectors/projection").EmbeddingProjectionRequest,
		vectorShardSwap?: import("./protocol").DbOwnerVectorShardSwap,
		embeddingModelPromotion?: EmbeddingModelPromotion,
		embeddingDeletes: readonly string[] = [],
	): readonly unknown[] {
		if (embeddingProjection?.repair && embeddingProjection.ftsBase === undefined)
			throw new Error("Vector admission repair requires a standalone owner operation");
		if (statements.length === 0 && embeddingDeletes.length === 0)
			throw new Error("DB owner batch must contain at least one statement");
		db.exec("BEGIN IMMEDIATE");
		try {
			deleteEmbeddingsInTx(db, embeddingDeletes);
			const results: unknown[] = [];
			for (const statement of statements) {
				if (statement.result !== "run") throw new Error("DB owner batches only support run statements");
				const result = executeStatementWithoutTransaction(statement);
				if ((requireChanges || statement.requireChanges === true) && result.changes === 0) {
					const error = new Error("DB owner batch precondition changed zero rows");
					error.name = "DB_OWNER_NO_CHANGES";
					throw error;
				}
				results.push(result);
			}
			if (vectorShardSwap) coreCall(db, "shards.swap_vector_shards", vectorShardSwap);
			if (embeddingModelPromotion) {
				const remaining = context ? context.deadlineAt - Date.now() : 0;
				if (remaining <= 0) throw new DbOwnerError("DB_OWNER_DEADLINE", "Embedding model promotion deadline exceeded");
				settlePromotedModel(db, embeddingModelPromotion, remaining);
			}
			if (embeddingProjection)
				coreCall(db, "shards.project", {
					principal: { kind: "local" },
					now: new Date().toISOString(),
					mode: indexProjectMode(embeddingProjection),
					store: embeddingProjection.store,
					projection: embeddingProjection.projection,
				});
			commit(context);
			return enforceResultLimit({ sql: "db-owner-batch", result: "all" }, results) as readonly unknown[];
		} catch (error) {
			rollbackActiveTransaction(db, error);
			throw error;
		}
	}

	function executeStatementWithoutTransaction(statement: DbOwnerStatement): SqliteRunResult {
		const scoped = expandScopeSlots(db, statement.sql, statement.params ?? []);
		const params = scoped.params.map((value) => bindParameter(value, true));
		return db.prepare(scoped.sql).run(...params);
	}

	async function executeSessionTranscriptWrite(
		request: Extract<DbOwnerJob["request"], { readonly kind: "session_transcript_write" }>,
		context: JobExecutionContext,
	): Promise<ReturnType<typeof writeSessionTranscriptRow>> {
		const { writeSessionTranscriptRow } = await import("../../transcripts/store/session-transcripts");
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = writeSessionTranscriptRow(db as never, request.input);
			commit(context);
			return result;
		} catch (error) {
			rollbackActiveTransaction(db, error);
			throw error;
		}
	}

	function executeTranscriptBulkCommit(
		request: Extract<DbOwnerJob["request"], { readonly kind: "transcript_bulk_commit" }>,
		context: JobExecutionContext,
	): unknown {
		return commitTranscriptImportOwned(request.input, (operation) =>
			withBusyRetry(() => operation(db as never), context),
		);
	}

	function executeSourceSnapshotImport(
		job: Extract<DbOwnerJob["request"], { readonly kind: "source_snapshot_import" }>,
		context?: JobExecutionContext,
	): unknown {
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = applySourceSnapshotImportInTx(db as unknown as BunDatabase, job.input);
			commit(context);
			return result;
		} catch (error) {
			rollbackActiveTransaction(db, error);
			throw error;
		}
	}

	function executeVectorRepair(
		request: Extract<DbOwnerJob["request"], { readonly kind: "vector_repair" }>,
		context: JobExecutionContext,
	): unknown {
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = applyVectorRepairBatch(db as never, request.input, {
				shouldAbort: () => {
					if (cancellationRequested(context.jobId)) throw new VectorRepairAbortError();
					if (Date.now() >= context.deadlineAt)
						throw new VectorRepairAbortError("vector repair owner deadline exceeded");
					return false;
				},
			});
			commit(context);
			return result;
		} catch (error) {
			rollbackActiveTransaction(db, error);
			if (error instanceof VectorRepairAbortError) throw new DbOwnerCancellationRequested();
			throw error;
		}
	}

	function executeDreamingHygieneAttention(
		request: Extract<DbOwnerJob["request"], { readonly kind: "dreaming_hygiene_attention" }>,
		context?: JobExecutionContext,
	): number {
		const candidates = getDreamingHygieneCandidatesInDb(db as never, request.input);
		db.exec("BEGIN IMMEDIATE");
		try {
			for (const candidate of candidates) {
				enqueueDreamingAttentionInTx(db as never, {
					agentId: request.input.agentId,
					kind: "hygiene",
					compartmentId: request.input.compartmentId,
					subjectRef: candidate.subjectRef,
					details: candidate.details,
					priority: candidate.priority,
					reopen: false,
				});
			}
			commit(context);
			return candidates.length;
		} catch (error) {
			rollbackActiveTransaction(db, error);
			throw error;
		}
	}

	function executeDreamingSurprisalAttention(
		request: Extract<DbOwnerJob["request"], { readonly kind: "dreaming_surprisal_attention" }>,
		context?: JobExecutionContext,
	): unknown {
		if (request.input.config.enabled === false) return null;
		const selection = selectDreamingSurprisalInDb(
			db as never,
			request.input.agentId,
			request.input.config,
			null,
			request.input.compartmentId,
		);
		if (selection.candidates.length === 0) return selection;
		db.exec("BEGIN IMMEDIATE");
		try {
			for (const candidate of selection.candidates) {
				enqueueDreamingAttentionInTx(db as never, {
					agentId: request.input.agentId,
					kind: "surprisal",
					compartmentId: request.input.compartmentId,
					subjectRef: `memory:${candidate.id}`,
					details: {
						selector: DREAMING_SURPRISAL_SELECTOR_VERSION,
						score: candidate.score.toFixed(6),
						rank: String(candidate.rank),
						sampleSize: String(candidate.sampleSize),
						dimensions: String(candidate.dimensions),
						capturedAt: candidate.capturedAt,
					},
					priority: Math.round(60 + candidate.score * 40),
					reopen: false,
				});
			}
			commit(context);
			return selection;
		} catch (error) {
			rollbackActiveTransaction(db, error);
			throw error;
		}
	}

	async function executeDreamingEpisodicBacklog(
		request: Extract<DbOwnerJob["request"], { readonly kind: "dreaming_episodic_backlog" }>,
	): Promise<number> {
		const { getDreamingEpisodicTokenBacklogInDb } = await import("../../dreaming/passes/dreaming");
		return await getDreamingEpisodicTokenBacklogInDb(
			db as never,
			request.input.agentId,
			request.input.compartmentId ?? null,
		);
	}

	async function executeDreamingEpisodicBacklogProbe(
		request: Extract<DbOwnerJob["request"], { readonly kind: "dreaming_episodic_backlog_probe" }>,
	): Promise<unknown> {
		const { probeDreamingEpisodicBacklogInDb } = await import("../../dreaming/passes/dreaming");
		return await probeDreamingEpisodicBacklogInDb(
			db as never,
			request.input.agentId,
			request.input.tokenThreshold,
			request.input.maxSources,
			request.input.compartmentId ?? null,
		);
	}

	async function executeDreamingEpisodicBacklogExists(
		request: Extract<DbOwnerJob["request"], { readonly kind: "dreaming_episodic_backlog_exists" }>,
	): Promise<boolean> {
		const { hasDreamingEpisodicBacklogInDb } = await import("../../dreaming/passes/dreaming");
		return hasDreamingEpisodicBacklogInDb(db as never, request.input.agentId, request.input.compartmentId ?? null);
	}

	async function executeDreamingEvidenceSearch(
		request: Extract<DbOwnerJob["request"], { readonly kind: "dreaming_evidence_search" }>,
	): Promise<unknown> {
		const { searchDreamingEvidenceInDb } = await import("../../dreaming/operations/capabilities");
		return searchDreamingEvidenceInDb(db, request.input);
	}

	async function executeDreamingEvidenceSource(
		request: Extract<DbOwnerJob["request"], { readonly kind: "dreaming_evidence_source" }>,
	): Promise<unknown> {
		const { readDreamingEvidenceSourceInDb } = await import("../../dreaming/operations/capabilities");
		return readDreamingEvidenceSourceInDb(db as never, request.input);
	}

	async function executeDreamingEvidenceReview(
		request: Extract<DbOwnerJob["request"], { readonly kind: "dreaming_evidence_review" }>,
	): Promise<unknown> {
		const { reviewDreamingEvidenceInDb } = await import("../../dreaming/evidence/consumption");
		return reviewDreamingEvidenceInDb(db as never, request.input);
	}

	async function executeDreamingPassFinalize(
		request: Extract<DbOwnerJob["request"], { readonly kind: "dreaming_pass_finalize" }>,
		context: JobExecutionContext,
	): Promise<null> {
		const { finalizeDreamingPassInDb } = await import("../../dreaming/passes/dreaming");
		withBusyRetry(() => {
			finalizeDreamingPassInDb(db as never, request.input);
			return null;
		}, context);
		if (request.input.mode === "incremental-content") {
			try {
				const { publishMemoryHead } = await import("../../dreaming/head/owner");
				const publication = publishMemoryHead(db, coreHandle, dirname(dirname(ownerDbPath)), request.input.agentId);
				if (publication.publication === "pending") {
					console.warn(
						`Dreaming pass ${request.input.passId} completed; MEMORY.md projection remains pending for agent ${request.input.agentId}`,
					);
				}
			} catch (error) {
				if (retiresOwner(error)) throw error;
				console.warn(
					`Dreaming pass ${request.input.passId} completed; MEMORY.md projection retry failed for agent ${request.input.agentId}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		return null;
	}

	async function executeDreamingReviewDue(
		request: Extract<DbOwnerJob["request"], { readonly kind: "dreaming_review_due" }>,
	): Promise<unknown> {
		const { collectDreamingReviewDueInDb } = await import("../../dreaming/operations/capabilities");
		return collectDreamingReviewDueInDb(db as never, request.input);
	}

	async function executeDreamingEvidenceClassify(
		request: Extract<DbOwnerJob["request"], { readonly kind: "dreaming_evidence_classify" }>,
	): Promise<unknown> {
		const { collectRejectedDreamingEvidenceInDb } = await import("../../dreaming/evidence/retry");
		return collectRejectedDreamingEvidenceInDb(
			db as never,
			request.input.agentId,
			request.input.result as never,
			request.input.operations as never,
			request.input.passId,
		);
	}

	async function executeDreamingEvidenceRequeue(
		request: Extract<DbOwnerJob["request"], { readonly kind: "dreaming_evidence_requeue" }>,
		context: JobExecutionContext,
	): Promise<number> {
		const { autoRequeueRepairedDreamingEvidenceInDb } = await import("../../dreaming/evidence/retry");
		db.exec("BEGIN IMMEDIATE");
		try {
			const affected = autoRequeueRepairedDreamingEvidenceInDb(db as never, request.input.policy, request.input.nowMs);
			commit(context);
			return affected;
		} catch (error) {
			rollbackActiveTransaction(db, error);
			throw error;
		}
	}

	function executeSourceArtifactUpsert(
		request: Extract<
			DbOwnerJob["request"],
			{ readonly kind: "source_artifact_upsert" | "source_artifact_upsert_batch" }
		>,
		context?: JobExecutionContext,
	): { readonly upserted: number } {
		const inputs = request.kind === "source_artifact_upsert" ? [request.input] : request.input;
		if (inputs.length === 0 || inputs.length > 50) throw new Error("DB owner artifact batch must contain 1 to 50 rows");
		db.exec("BEGIN IMMEDIATE");
		try {
			for (const input of inputs) {
				upsertMemoryArtifactInTx(db as unknown as BunDatabase, input.fields, {
					conflictGuardSourceId: input.conflictGuardSourceId,
				});
			}
			commit(context);
			return { upserted: inputs.length };
		} catch (error) {
			rollbackActiveTransaction(db, error);
			throw error;
		}
	}

	function executeSourceEvidenceEligibility(
		request: Extract<DbOwnerJob["request"], { readonly kind: "source_evidence_eligibility" }>,
	): boolean {
		if (request.input.scope)
			return readableSourceHasEligibleEvidence(
				db as unknown as ReadDb,
				requireReadScope(request.input.scope),
				request.input.sourceEntryId,
				request.input.legacyObsidianRoot,
			);
		return sourceHasEligibleUnconsumedEvidence(
			db as unknown as ReadDb,
			request.input.agentId,
			request.input.sourceEntryId,
			request.input.legacyObsidianRoot,
		);
	}

	async function executeDreamingEvidenceCoverage(
		request: Extract<DbOwnerJob["request"], { readonly kind: "dreaming_evidence_coverage" }>,
	): Promise<unknown> {
		const { scanDreamingEvidenceCoverageStep } = await import("../../dreaming/evidence/coverage");
		return scanDreamingEvidenceCoverageStep(db as unknown as ReadDb, request.input);
	}

	function executeSourceGraph(
		request: Extract<
			DbOwnerJob["request"],
			{ readonly kind: "source_graph_index" | "source_graph_file_purge" | "source_graph_purge" }
		>,
		context?: JobExecutionContext,
	): unknown {
		db.exec("BEGIN IMMEDIATE");
		try {
			let result: unknown;
			if (request.kind === "source_graph_index") {
				result = applyObsidianSourceStructureInTx(db as unknown as WriteDb, request.input);
			} else if (request.kind === "source_graph_file_purge") {
				result = purgeObsidianSourceFileStructureInTx(db as unknown as WriteDb, request.input);
			} else {
				result = applyObsidianSourceStructurePurgeInTx(db as unknown as WriteDb, request.input);
			}
			commit(context);
			return result;
		} catch (error) {
			rollbackActiveTransaction(db, error);
			throw error;
		}
	}

	function nativeMemoryArtifactFields(input: DbOwnerNativeMemoryIndex): MemoryArtifactUpsertFields {
		const sourcePath = input.sourcePath.replace(/\\/g, "/");
		const capturedAt = Number.isFinite(input.sourceMtimeMs)
			? new Date(input.sourceMtimeMs).toISOString()
			: new Date().toISOString();
		return {
			agentId: input.agentId,
			sourcePath,
			sourceSha256: input.sourceHash,
			author: input.author,
			sourceKind: input.sourceKind,
			sessionId: `native:${input.harness}:${sourcePath}`,
			sessionKey: `native:${input.harness}`,
			sessionToken: `native:${input.harness}`,
			project: null,
			harness: input.harness,
			capturedAt,
			startedAt: capturedAt,
			endedAt: capturedAt,
			manifestPath: null,
			sourceNodeId: NATIVE_MEMORY_BRIDGE_SOURCE_NODE_ID,
			memorySentence: `Indexed ${input.harness} native memory from ${sourcePath.split("/").at(-1) ?? sourcePath}.`,
			memorySentenceQuality: "fallback",
			content: input.content,
			updatedAt: new Date().toISOString(),
			sourceMtimeMs: input.sourceMtimeMs,
			sourceId: input.sourceId,
			sourceRoot: input.sourceRoot,
			sourceExternalId: input.sourceExternalId,
			sourceParentPath: input.sourceParentPath,
			sourceMetaJson: input.sourceMetaJson,
		};
	}

	interface NativeMemoryEmbeddingResult {
		readonly embedded: number;
		readonly skipped: number;
		readonly providerUnavailable: boolean;
	}

	async function executeNativeMemoryEmbeddings(
		input: DbOwnerNativeMemoryIndex,
		database: SqliteDatabase,
		context?: JobExecutionContext,
	): Promise<NativeMemoryEmbeddingResult> {
		const embedding = input.embedding;
		if (embedding === undefined || input.sourceId === null || embedding.config.provider === "none")
			return { embedded: 0, skipped: 0, providerUnavailable: false };
		const { fetchEmbedding } = await import("../../inference/embeddings/fetch");
		const providerKey = `${embedding.config.provider}:${embedding.config.model}:${embedding.config.base_url ?? ""}`;
		let providerGate: Awaited<ReturnType<typeof awaitEmbeddingProviderAvailable>> | null = null;
		const ensureProviderAvailable = async (): Promise<boolean> => {
			if (providerGate !== null) return providerGate.available;
			providerGate = await awaitEmbeddingProviderAvailable(providerKey, undefined, 10_000);
			return providerGate.available;
		};
		const vecTable = activeVectorProjectionTable(database);
		const vecSchema = database
			.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
			.get(vecTable) as { sql?: string } | null;
		const vecDimensions = readVecEmbeddingDimensions(vecSchema?.sql);
		const currentHashes = new Set<string>();
		let embedded = 0;
		let skipped = 0;
		for (const chunk of embedding.chunks) {
			const contentHash = createHash("sha256")
				.update(`${input.agentId}\n${chunk.id}\n${chunk.chunkText}`)
				.digest("hex");
			const embeddingId = createHash("sha256")
				.update(`source_chunk:${input.agentId}:${chunk.id}`)
				.digest("hex")
				.slice(0, 32);
			currentHashes.add(contentHash);
			const existing = database
				.prepare(
					"SELECT id, content_hash FROM embeddings WHERE source_type IN (?, ?) AND source_id = ? AND agent_id = ? LIMIT 1",
				)
				.get("source_chunk", "obsidian_chunk", chunk.id, input.agentId) as { id: string; content_hash: string } | null;
			if (existing?.content_hash === contentHash) {
				skipped++;
				continue;
			}
			if (!(await ensureProviderAvailable()))
				return {
					embedded,
					skipped: embedding.chunks.length - embedded,
					providerUnavailable: true,
				};
			let failureCause = "provider_unavailable";
			const timeoutMs = context === undefined ? 30_000 : Math.max(1, Math.min(30_000, context.deadlineAt - Date.now()));
			const vector = await fetchEmbedding(chunk.chunkText, embedding.config as EmbeddingConfig, "document", {
				usage: { source: "artifact-index", agentId: input.agentId },
				timeoutMs,
				onFailure: (cause) => {
					failureCause = cause;
				},
			});
			if (vector === null || vector.length === 0) {
				if (failureCause === "provider_unavailable" || failureCause === "timeout") {
					recordEmbeddingProviderFailure(providerKey, 10_000);
					return {
						embedded,
						skipped: embedding.chunks.length - embedded,
						providerUnavailable: true,
					};
				}
				skipped++;
				continue;
			}
			database.exec("BEGIN IMMEDIATE");
			try {
				if (existing !== null) deleteEmbeddingsInTx(database, [existing.id]);
				database
					.prepare(
						`INSERT INTO embeddings
					 (id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id,compartment_id)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?,?)
					 ON CONFLICT(id) DO UPDATE SET vector = excluded.vector, dimensions = excluded.dimensions,
					 source_type = excluded.source_type, source_id = excluded.source_id, chunk_text = excluded.chunk_text,
					 created_at = excluded.created_at, agent_id = excluded.agent_id,compartment_id=excluded.compartment_id`,
					)
					.run(
						embeddingId,
						contentHash,
						vectorToBlob(vector),
						vector.length,
						"source_chunk",
						chunk.id,
						chunk.chunkText,
						new Date().toISOString(),
						input.agentId,
						compartmentForWrite(db, { agentId: input.agentId, sourceId: chunk.id }),
					);
				if (vecDimensions === vector.length) {
					for (const stored of database.prepare("SELECT id FROM embeddings WHERE id=?").all(embeddingId))
						if (typeof stored === "object" && stored !== null && "id" in stored && typeof stored.id === "string")
							syncEmbeddingCompartment(db, "embeddings", stored.id, vecTable);
				}
				database.exec("COMMIT");
				if (context) context.committed = true;
			} catch (error) {
				rollbackActiveTransaction(database, error);
				throw error;
			}
			embedded++;
		}
		const fileKey = `${input.sourceId}:${input.sourceExternalId ?? input.sourcePath}`;
		withBusyRetry(() => {
			const stale = database
				.prepare(
					"SELECT id, content_hash FROM embeddings WHERE source_type = ? AND source_id >= ? AND source_id < ? AND agent_id = ?",
				)
				.all<{ readonly id: string; readonly content_hash: string }>(
					"source_chunk",
					`${fileKey}#`,
					`${fileKey}$`,
					input.agentId,
				);
			deleteEmbeddingsInTx(
				database,
				stale.filter((row) => !currentHashes.has(row.content_hash)).map((row) => row.id),
			);
		}, context);
		return { embedded, skipped, providerUnavailable: false };
	}

	async function executeNativeMemoryIndex(
		request: Extract<DbOwnerJob["request"], { readonly kind: "source_native_memory_index" }>,
		context?: JobExecutionContext,
	): Promise<{
		readonly artifactChanged: boolean;
		readonly graphIndexed: boolean;
		readonly embeddingProviderUnavailable: boolean;
	}> {
		const input = request.input;
		const sourcePath = input.sourcePath.replace(/\\/g, "/");
		const embeddingResult = await executeNativeMemoryEmbeddings(input, db, context);

		const checkpoint = embeddingResult.providerUnavailable
			? (input.checkpointOnProviderFailure ?? input.checkpoint)
			: input.checkpoint;
		const existing = db
			.prepare(
				"SELECT source_sha256 FROM memory_artifacts WHERE agent_id = ? AND source_path = ? AND COALESCE(is_deleted, 0) = 0 LIMIT 1",
			)
			.get(input.agentId, sourcePath) as { source_sha256: string } | null | undefined;
		const artifactChanged = existing?.source_sha256 !== input.sourceHash;
		const graphCurrent =
			input.graph !== undefined &&
			!artifactChanged &&
			isObsidianSourceFileIndexedInTx(db as unknown as WriteDb, {
				agentId: input.agentId,
				sourceId: input.graph.sourceId,
				filePath: sourcePath,
			});
		const graphIndexed = input.graph !== undefined && !graphCurrent;
		db.exec("BEGIN IMMEDIATE");
		try {
			if (artifactChanged) upsertMemoryArtifactInTx(db as unknown as BunDatabase, nativeMemoryArtifactFields(input));
			if (checkpoint !== undefined) {
				db.prepare(
					`UPDATE source_sync_failures
					 SET resolved_at = datetime('now'), last_observed_at = datetime('now')
					 WHERE agent_id = ? AND source_key = ? AND phase = 'content'
					   AND item_path = ? AND resolved_at IS NULL`,
				).run(input.agentId, checkpoint.sourceKey, sourcePath);
			}
			if (graphIndexed && input.graph !== undefined) {
				applyObsidianSourceStructureInTx(db as unknown as WriteDb, {
					agentId: input.agentId,
					sourceId: input.graph.sourceId,
					sourceName: input.graph.sourceName,
					root: input.graph.root,
					filePath: sourcePath,
					content: input.content,
				});
			}
			if (checkpoint !== undefined) {
				db.prepare(
					`INSERT INTO source_sync_checkpoints
					 (agent_id, source_key, phase, cursor, frontier, scanned, complete, updated_at)
					 VALUES (?, ?, 'content', ?, ?, ?, ?, datetime('now'))
					 ON CONFLICT(agent_id, source_key, phase) DO UPDATE SET
					 cursor = excluded.cursor,
					 frontier = excluded.frontier,
					 scanned = excluded.scanned,
					 complete = excluded.complete,
					 updated_at = excluded.updated_at`,
				).run(
					input.agentId,
					checkpoint.sourceKey,
					checkpoint.cursor,
					checkpoint.frontier === null ? null : JSON.stringify(checkpoint.frontier),
					checkpoint.scanned,
					checkpoint.complete ? 1 : 0,
				);
			}
			commit(context);
			return {
				artifactChanged,
				graphIndexed,
				embeddingProviderUnavailable: embeddingResult.providerUnavailable,
			};
		} catch (error) {
			rollbackActiveTransaction(db, error);
			throw error;
		}
	}

	function executeSourceArtifactIndex(
		request: Extract<DbOwnerJob["request"], { readonly kind: "source_artifact_index" }>,
		context?: JobExecutionContext,
	): unknown {
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = indexSourceArtifactStructureInTx(db as unknown as WriteDb, request.input);
			commit(context);
			return result;
		} catch (error) {
			rollbackActiveTransaction(db, error);
			throw error;
		}
	}

	function executeSourceArtifactPurge(
		request: Extract<DbOwnerJob["request"], { readonly kind: "source_artifact_purge" }>,
		context?: JobExecutionContext,
	): unknown {
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = purgeSourceArtifactStructureInTx(db as unknown as WriteDb, request.input);
			commit(context);
			return result;
		} catch (error) {
			rollbackActiveTransaction(db, error);
			throw error;
		}
	}

	let recallAccessorReady = false;

	async function executeRecall(payload: DbOwnerRecallPayload): Promise<unknown> {
		if (writeBlocked) {
			const error = new Error("DB owner writes are blocked while database integrity is unresolved");
			error.name = "DB_OWNER_WRITES_BLOCKED";
			throw error;
		}
		if (!recallAccessorReady) {
			const { initDbAccessorAsync } = await import("./accessor");
			await initDbAccessorAsync(ownerDbPath, {
				connection: coreConnection,
			});
			recallAccessorReady = true;
		}
		const { getDbAccessor, withScopedReadSession } = await import("./accessor");
		const { resolveActiveEmbeddingConfig } = await import("../../embeddings/index/state");
		const { hybridRecall } = await import("../../recall/search/memory-search");
		const config = payload.config as Parameters<typeof hybridRecall>[1];
		const agentId = payload.agentId ?? (await import("../../agents/identity/agent-id")).resolveDaemonAgentId();
		if (config.pipelineV2.reranker.enabled && config.pipelineV2.reranker.useExtractionModel) {
			const { resolveWorkspacePath } = await import("@signet/core");
			const { getOrCreateInferenceRouter } = await import("../../inference/router/router");
			const { initInferenceProviderResolver } = await import("../../inference/router/llm");
			const router = getOrCreateInferenceRouter(resolveWorkspacePath().path);
			initInferenceProviderResolver((workload) => {
				switch (workload) {
					case "memoryExtraction":
						return router.createWorkloadProvider("memory_extraction", agentId);
					case "sessionSynthesis":
						return router.createWorkloadProvider("session_synthesis", agentId);
					case "aggregateRecall":
						return router.createWorkloadProvider("aggregate_recall", agentId);
					case "repair":
						return router.createWorkloadProvider("repair", agentId);
					case "interactive":
						return router.createWorkloadProvider("interactive", agentId);
					case "default":
						return router.createWorkloadProvider("default", agentId);
				}
			});
		}
		const embedding = await getDbAccessor().withReadDbAsync(
			async (db) => resolveActiveEmbeddingConfig(db, config.embedding),
			{ siteToken: "db:recall.embedding.config.read", operation: "recall.resolve-active-embedding" },
		);
		const query = payload.query;
		const queryEmbedding: Promise<readonly number[] | null> =
			payload.queryEmbedding !== undefined
				? Promise.resolve(payload.queryEmbedding)
				: query === undefined
					? Promise.resolve(null)
					: import("../../inference/embeddings/fetch").then(({ fetchEmbedding }) =>
							fetchEmbedding(query, embedding, "query", {
								usage: { source: "recall", agentId },
							}),
						);
		queryEmbedding.catch(() => undefined);
		const params = payload.params as Parameters<typeof hybridRecall>[0];
		const recall = await withScopedReadSession(() =>
			hybridRecall(
				ownerWritesRetired() ? { ...params, trackRecallAccess: false } : params,
				{ ...config, embedding },
				async () => {
					const vector = await queryEmbedding;
					return vector === null ? null : [...vector];
				},
			),
		);
		if (payload.redactPointers === undefined) return recall;
		const { publicRecallResponse } = await import("../../recall/search/public-response");
		return { recall, response: await redactPointers(publicRecallResponse(recall), payload.redactPointers) };
	}

	async function redactPointers(
		value: unknown,
		redaction: import("../../recall/scope/pointers").PointerRedaction,
	): Promise<unknown> {
		const { redactPointerValue } = await import("../../recall/scope/pointers");
		return redactPointerValue(JSON.parse(JSON.stringify(value) ?? "null"), redaction, (command) =>
			isolationCommand(coreHandle, command),
		);
	}

	async function executeInitialization(agentsDir: string | undefined, context?: JobExecutionContext): Promise<unknown> {
		const startedMarker = process.env.SIGNET_DB_OWNER_TEST_INIT_STARTED;
		const releaseMarker = process.env.SIGNET_DB_OWNER_TEST_INIT_RELEASE;
		if (startedMarker !== undefined && releaseMarker !== undefined) {
			writeFileSync(startedMarker, "started\n");
			while (!existsSync(releaseMarker)) await new Promise((resolve) => setTimeout(resolve, 5));
		}
		const { initDbAccessorAsync } = await import("./accessor");
		let sequence = 0;
		let lastProgressAt = 0;
		const initialization = await initDbAccessorAsync(ownerDbPath, {
			agentsDir,
			connection: coreConnection,
			deadlineAt: context?.deadlineAt,
			onMigrationProgress:
				context === undefined
					? undefined
					: (progress) => {
							const now = Date.now();
							if (progress.completedOperations !== 0 && progress.phase !== "complete" && now - lastProgressAt < 250)
								return;
							lastProgressAt = now;
							send({ type: "migration_progress", jobId: context.jobId, sequence: ++sequence, progress });
						},
			onMigrationsComplete:
				context === undefined
					? undefined
					: () => {
							context.deadlineAt = Date.now() + 60_000;
							send({ type: "migrations_complete", jobId: context.jobId });
							return context.deadlineAt;
						},
		});
		recallAccessorReady = true;
		try {
			const { refreshQueryPlannerStatisticsOnOpen } = await import("../maintenance/query-planner-statistics");
			refreshQueryPlannerStatisticsOnOpen(db);
		} catch (error) {
			if (retiresOwner(error)) throw error;
			writeDiagnostic(
				`[db-owner] query planner statistics refresh failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (context !== undefined) context.committed = true;
		return {
			initialized: true,
			pendingVecBackfill: initialization.pendingVecBackfill,
			...(initialization.extensionPath !== undefined ? { extensionPath: initialization.extensionPath } : {}),
		};
	}

	function installAuthorityEpoch(): void {
		authorityEpochReady = true;
	}

	function installHeadInvalidation(): void {
		db.exec(
			"CREATE TEMP TABLE IF NOT EXISTS signet_head_dependencies(cache_key TEXT NOT NULL, agent_id TEXT NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL, compartment_id INTEGER, PRIMARY KEY(cache_key,kind,source_id,compartment_id)); CREATE INDEX IF NOT EXISTS temp.signet_head_dependency_source ON signet_head_dependencies(kind,source_id,agent_id,compartment_id); CREATE TEMP TABLE IF NOT EXISTS signet_head_scopes(cache_key TEXT PRIMARY KEY,agent_id TEXT NOT NULL,compartments_json TEXT); CREATE TEMP TABLE IF NOT EXISTS signet_head_dirty(cache_key TEXT PRIMARY KEY)",
		);
		for (const [table, kind, id] of [
			["memories", "memory", "id"],
			["memory_artifacts", "artifact", "source_path"],
			["session_transcripts", "transcript", "session_key"],
			["session_summaries", "summary", "id"],
		]) {
			if (
				table === undefined ||
				kind === undefined ||
				id === undefined ||
				!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
			)
				continue;
			const columns = db
				.prepare(`PRAGMA table_info("${table}")`)
				.all<{ name: string }>()
				.map((row) => row.name);
			if (
				![
					"agent_id",
					"compartment_id",
					id,
					...(table === "memory_artifacts" ? ["source_node_id", "session_id", "session_key", "session_token"] : []),
				].every((column) => columns.includes(column))
			)
				continue;
			for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
				const readable = (reference: string) =>
					`d.source_id IN (${(table === "memory_artifacts" ? ["source_path", "source_node_id", "session_id", "session_key", "session_token"] : [id]).map((column) => `${reference}.${column}`).join(",")}) AND d.agent_id=${reference}.agent_id AND (${reference}.compartment_id IS NULL OR s.compartments_json IS NULL OR EXISTS(SELECT 1 FROM json_each(s.compartments_json) WHERE value=${reference}.compartment_id))`;
				const changed =
					operation === "DELETE"
						? readable("OLD")
						: operation === "INSERT"
							? readable("NEW")
							: `((${readable("OLD")}) OR (${readable("NEW")}))`;
				const evidenceChanged =
					operation === "UPDATE"
						? ` AND (${columns
								.filter((column) => !["last_accessed", "access_count"].includes(column))
								.map((column) => {
									const name = `"${column.replaceAll('"', '""')}"`;
									return `OLD.${name} IS NOT NEW.${name}`;
								})
								.join(" OR ")})`
						: "";
				db.exec(
					`CREATE TEMP TRIGGER IF NOT EXISTS signet_head_${table}_${operation} AFTER ${operation} ON main.${table} BEGIN INSERT INTO signet_head_dirty SELECT DISTINCT d.cache_key FROM signet_head_dependencies d JOIN signet_head_scopes s ON s.cache_key=d.cache_key WHERE d.kind='${kind}' AND (${changed})${evidenceChanged} AND NOT EXISTS(SELECT 1 FROM signet_head_dirty WHERE cache_key=d.cache_key); END`,
				);
			}
		}
		for (const table of [
			"memory_md_heads",
			"memory_head_revisions",
			"memory_head_entries",
			"memory_head_revision_entries",
		]) {
			if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
			const columns = db
				.prepare(`PRAGMA table_info("${table}")`)
				.all<{ name: string }>()
				.map((row) => row.name);
			if (!columns.includes("agent_id") || (table !== "memory_md_heads" && !columns.includes("compartment_id")))
				continue;
			for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
				const reference = operation === "DELETE" ? "OLD" : "NEW";
				const changed =
					operation === "UPDATE"
						? ` AND (${columns
								.filter(
									(column) =>
										!["created_at", "updated_at", "lease_token", "lease_owner", "lease_expires_at"].includes(column),
								)
								.map((column) => {
									const name = `"${column.replaceAll('"', '""')}"`;
									return `OLD.${name} IS NOT NEW.${name}`;
								})
								.join(" OR ")})`
						: "";
				const readable = (row: string) =>
					`s.agent_id=${row}.agent_id AND (${table === "memory_md_heads" ? "1=1" : `${row}.compartment_id IS NULL OR s.compartments_json IS NULL OR EXISTS(SELECT 1 FROM json_each(s.compartments_json) WHERE value=${row}.compartment_id)`})`;
				const agentMatch =
					operation === "UPDATE" ? `((${readable("OLD")}) OR (${readable("NEW")}))` : readable(reference);
				db.exec(
					`CREATE TEMP TRIGGER IF NOT EXISTS signet_head_${table}_${operation} AFTER ${operation} ON main.${table} BEGIN INSERT INTO signet_head_dirty SELECT cache_key FROM signet_head_scopes s WHERE ${agentMatch}${changed} AND NOT EXISTS(SELECT 1 FROM signet_head_dirty WHERE cache_key=s.cache_key); END`,
				);
			}
		}
	}

	function ownerWritesRetired(): boolean {
		return staleEpoch || (retirementPath !== undefined && existsSync(retirementPath));
	}

	function requireOwnerForExternalWrite(): void {
		if (orphanedBy(undefined)) throw new DbOwnerError("OWNER_ORPHANED", "DB owner parent exited; write refused");
		if (exiting) throw new DbOwnerError(RETIRING_ERROR.code, RETIRING_ERROR.message);
		if (ownerWritesRetired()) throw new DbOwnerEpochRetiredError();
	}

	async function execute(job: DbOwnerJob, context: JobExecutionContext): Promise<unknown> {
		if (staleEpoch && job.lane !== "read" && job.lane !== "verify") throw new DbOwnerEpochRetiredError();
		if (job.request.kind !== "initialize" && job.lane !== "verify" && coreConnection.epoch === 0) {
			throw Object.assign(new Error("DB owner must initialize before serving jobs"), {
				code: "DB_OWNER_NOT_INITIALIZED",
			});
		}
		if (job.request.kind === "board_thread_delete") {
			if (job.lane !== "write") throw new Error("Board deletion requires the write owner lane");
			const { deleteBoardThreadInTx } = await import("../../agents/board/board");
			if (cancellationRequested(job.id)) throw new DbOwnerCancellationRequested();
			const remaining = context.deadlineAt - Date.now();
			if (remaining <= 0) throw new DbOwnerError("DB_OWNER_DEADLINE", "Board deletion deadline exceeded");
			const { threadId, principal } = job.request;
			coreConnection.exec("BEGIN IMMEDIATE");
			try {
				const result = deleteBoardThreadInTx(
					coreConnection,
					threadId,
					principal,
					job.id,
					new Date().toISOString(),
					remaining,
				);
				commit(context);
				return result;
			} catch (error) {
				rollbackActiveTransaction(coreConnection, error);
				throw error;
			}
		}
		if (job.request.kind === "agent_purge_head") {
			if (job.lane !== "maintenance") throw new Error("Agent head retirement requires the maintenance owner lane");
			const { retireMemoryHead } = await import("../../dreaming/head/owner");
			const check = () => {
				if (cancellationRequested(job.id)) throw new DbOwnerCancellationRequested();
				if (Date.now() >= context.deadlineAt)
					throw new DbOwnerError("DB_OWNER_DEADLINE", "Agent head retirement deadline exceeded");
				requireOwnerForExternalWrite();
			};
			check();
			const root = bindTranscriptWorkspace(job.request.workspace);
			const result = await retireMemoryHead(coreConnection, root, job.request.checkpoint, check);
			if (result.outcome === "removed") context.committed = true;
			return result;
		}
		if (job.request.kind === "domain") {
			const { command, ownerKind } = job.request;
			if (cancellationRequested(job.id)) throw new DbOwnerCancellationRequested();
			if (Date.now() >= context.deadlineAt)
				throw new DbOwnerError("DB_OWNER_DEADLINE", "Domain operation deadline exceeded");
			const registration = domainRegistrations.get(command.op);
			if (!registration || registration.ownerKind !== ownerKind) throw new DbOwnerError("UNSUPPORTED", command.op);
			if (registration.mutating && (job.lane === "read" || job.lane === "verify"))
				throw new Error("Mutating domain operation requires a writable owner lane");
			const result = domainCommand(
				coreHandle,
				command,
				ownerAdmission(command, { enqueuedAt: job.enqueuedAt, deadlineAt: context.deadlineAt }),
			);
			if (registration.mutating) context.committed = true;
			return result;
		}
		if (
			job.request.kind === "offline" ||
			job.request.kind === "integrity" ||
			job.request.kind === "startup_recovery" ||
			job.request.kind === "cli_telemetry" ||
			job.request.kind === "storage_snapshot"
		) {
			if (cancellationRequested(job.id)) throw new DbOwnerCancellationRequested();
			if (Date.now() >= context.deadlineAt)
				throw Object.assign(new Error("Core operation deadline exceeded"), { code: "DB_OWNER_DEADLINE" });
			const { op, payload } = job.request.command;
			if (
				"requestId" in payload &&
				(job.lane === "read" ||
					(job.lane === "verify" && (job.request.kind !== "integrity" || coreConnection.epoch <= 0)))
			)
				throw new Error("Mutating core operation requires a writable owner lane");
			const result = maintenanceCall(coreHandle, op, payload, ownerAdmission(job.request.command, job));
			if ("requestId" in payload) context.committed = true;
			return result;
		}
		if (job.request.kind === "session_start_candidates") {
			if (job.lane !== "read") throw new Error("Candidate pools require the read lane");
			const scope = requireReadScope(job.request.scope);
			const limit = job.request.limit;
			if (!Number.isSafeInteger(limit) || limit < 0 || limit > 10000) throw new Error("Invalid candidate pool limit");
			const { activeMemoryStateSql } = await import("../../recall/search/memory-search");
			const visible = readScopeSql("m", scope, { current: true });
			const orderIndex =
				(scope.reach.kind === "shared" || scope.reach.kind === "all") &&
				scope.projects === null &&
				scope.compartments === "all" &&
				!scope.inFlightUserId
					? " INDEXED BY idx_memories_created"
					: "";
			return executeReadOnlyStatement({
				readonly: true,
				result: "all",
				params: [...visible.args, limit],
				sql: `WITH candidate_window AS MATERIALIZED (
			 SELECT m.rowid AS candidate_rowid,m.created_at FROM memories m${orderIndex}
			 WHERE 1=1${activeMemoryStateSql("m")}${visible.sql}
			 ORDER BY m.created_at DESC LIMIT ?
			) SELECT m.id,m.content,m.type,m.importance,m.tags,m.pinned,m.project,m.created_at,
			 m.source_type,m.source_id,COALESCE(m.access_count,0) AS access_count
			 FROM candidate_window c JOIN memories m ON m.rowid=c.candidate_rowid ORDER BY c.created_at DESC`,
			});
		}
		if (job.request.kind === "initialize") {
			const value = await executeInitialization(job.request.agentsDir, context);
			const { statementOwner } = await import("./accessor");
			const statements = statementOwner(coreConnection);
			db = withFtsAdmissionWrites(db, statements);
			releaseStatements = statements.release;
			installAuthorityEpoch();
			writeTemporary(installHeadInvalidation);
			return value;
		}
		if (job.request.kind === "auth_observations") {
			if (job.lane === "read" || job.request.observations.length > 128)
				throw new Error("Invalid authentication observation batch");
			const until = performance.now() + 20;
			let applied = 0;
			db.exec("BEGIN IMMEDIATE");
			try {
				for (const observation of job.request.observations) {
					if (applied > 0 && performance.now() >= until) break;
					if (!/^[a-zA-Z0-9_-]{1,128}$/.test(observation.id) || !Number.isFinite(Date.parse(observation.at)))
						throw new Error("Invalid authentication observation");
					const table =
						observation.kind === "api_key"
							? "api_keys"
							: observation.kind === "session"
								? "auth_sessions"
								: observation.kind === "device"
									? "devices"
									: null;
					if (table === null) throw new Error("Invalid authentication observation kind");
					const column = table === "devices" ? "last_seen_at" : "last_used_at";
					db.prepare(`UPDATE ${table} SET ${column}=? WHERE id=? AND (${column} IS NULL OR ${column}<=?)`).run(
						observation.at,
						observation.id,
						new Date(Date.parse(observation.at) - 60000).toISOString(),
					);
					applied++;
				}
				commit(context);
				return applied;
			} catch (error) {
				rollbackActiveTransaction(db, error);
				throw error;
			}
		}
		if (job.request.kind === "query") {
			if (job.request.redactPointers !== undefined && job.request.statement.result === "run")
				throw new Error("Pointer redaction requires a row result");
			const value = job.request.statement.readonly
				? executeReadOnlyStatement(job.request.statement)
				: executeStatement(job.request.statement, context);
			if (job.request.redactPointers === undefined || value === undefined) return value;
			return await redactPointers(value, job.request.redactPointers);
		}
		if (job.request.kind === "content_read" && "body" in job.request) {
			const { redactResponseJson } = await import("../../recall/scope/pointers");
			return redactResponseJson(job.request.body, job.request.redaction, (command) =>
				isolationCommand(coreHandle, command),
			);
		}
		if ("command" in job.request) {
			const mutating = coreOperationMutates(job.request.command.op);
			if (mutating && (job.lane === "read" || job.lane === "verify"))
				throw new Error("Mutating core operation requires a writable owner lane");
			const result = isolationCommand(coreHandle, job.request.command);
			if (mutating) context.committed = true;
			return result;
		}
		if (job.request.kind === "queue_requeue") {
			if (job.lane !== "write" && job.lane !== "maintenance")
				throw new Error("Queue repair requires a writable owner lane");
			const { requeueDeadJobsInTx } = await import("../maintenance/repair-actions");
			const request = job.request;
			return withBusyRetry(() => requeueDeadJobsInTx(db, request.context, request.options, request.reader), context);
		}
		if (job.request.kind === "operator_job") {
			const { executeOperatorJob } = await import("../../runtime/operator/jobs-owner");
			const result = executeOperatorJob(db, job.request.request);
			context.committed = true;
			return result;
		}
		if (job.request.kind === "database_probe") {
			if (job.lane !== "read") throw new Error("Database probes require the read lane");
			return db.prepare("SELECT 1").get();
		}
		if (job.request.kind === "memory_head") {
			const {
				headReader,
				headTarget,
				memoryHeadInputError,
				publishMemoryHead,
				requireMemoryHeadAgentId,
				nativeHeadCommitCommand,
			} = await import("../../dreaming/head/owner");
			const request = job.request.request;
			if (request.action === "validate") return memoryHeadInputError(db, request.input);
			if (request.action === "inspect") {
				requireMemoryHeadAgentId(request.agentId);
				if (Buffer.byteLength(request.content) > 262144) throw new Error("Memory file exceeds inspection budget");
				const scope = requireReadScope(request.readScope);
				if (scope.inFlightUserId === "") throw new Error("In-flight reader identity required");
				const inspect = () =>
					coreCall<{
						readonly result: HeadInspection;
						readonly dependencies: readonly (readonly [string, string])[];
					}>(coreConnection, "head.inspectOwnerProjection", {
						agentId: request.agentId,
						content: request.content,
						reach: scope.reach,
						compartments: scope.compartments === "all" ? null : scope.compartments,
						projects: scope.projects,
						inFlightUserId: scope.inFlightUserId ?? null,
					});
				const version = db.prepare("PRAGMA data_version").get()?.data_version;
				if (version !== headDataVersion) {
					scopedHeads.clear();
					headClassificationScopes.clear();
					headDataVersion = version;
				}
				const head = db
					.prepare("SELECT revision,revision_id,content_hash,is_current FROM memory_md_heads WHERE agent_id=?")
					.get(request.agentId);
				const epoch = db.prepare("SELECT epoch FROM temp.signet_authority_epoch WHERE id=1").get()?.epoch;
				const { inFlightUserId, ...readerScope } = scope;
				let classificationScope = "";
				if (inFlightUserId !== undefined) {
					const scopeKey = JSON.stringify([request.agentId, inFlightUserId, epoch]);
					if (Buffer.byteLength(scopeKey) > 512) return inspect().result;
					const known = headClassificationScopes.get(scopeKey);
					if (known !== undefined) classificationScope = known;
					else {
						const blocked = db
							.prepare(
								`SELECT j.id FROM org_jobs j WHERE ${inFlightClassificationSql("j")} AND json_extract(CASE WHEN json_valid(j.params_json) THEN j.params_json ELSE '{}' END,'$.target.agentId')=? ORDER BY j.id LIMIT 129`,
							)
							.all<{ id: string }>(inFlightUserId, inFlightUserId, request.agentId);
						if (
							blocked.length > 128 ||
							blocked.some((row) => typeof row.id !== "string" || Buffer.byteLength(row.id) > 128)
						)
							return inspect().result;
						classificationScope =
							blocked.length === 0 ? "" : createHash("sha256").update(JSON.stringify(blocked)).digest("hex");
						if (headClassificationScopes.size >= 2048) headClassificationScopes.clear();
						headClassificationScopes.set(scopeKey, classificationScope);
					}
				}
				const key = createHash("sha256")
					.update(JSON.stringify([request.agentId, readerScope, classificationScope]))
					.digest("hex");
				const fence = JSON.stringify([head, epoch, createHash("sha256").update(request.content).digest("hex")]);
				const cached = scopedHeads.get(key, fence);
				if (cached !== undefined) return cached;
				const { result, dependencies } = inspect();
				if (
					result.generated === true &&
					(result.status === "current" || result.status === "stale") &&
					(typeof result.content === "string" || result.content === null) &&
					dependencies.length <= 12800 &&
					dependencies.reduce((bytes, [kind, id]) => bytes + Buffer.byteLength(JSON.stringify([kind, id, null])), 0) <=
						262144 &&
					Buffer.byteLength(JSON.stringify(scope)) <= 32768 &&
					scope.projects === null
				) {
					scopedHeads.set(key, fence, { generated: true, status: result.status, content: result.content });
					try {
						writeTemporary(() => {
							if (scopedHeads.get(key, fence) === undefined) return;
							coreConnection
								.prepare("INSERT INTO temp.signet_head_scopes(cache_key,agent_id,compartments_json) VALUES(?,?,?)")
								.run(key, request.agentId, scope.compartments === "all" ? null : JSON.stringify(scope.compartments));
							coreConnection
								.prepare(
									"INSERT INTO temp.signet_head_dependencies(cache_key,agent_id,kind,source_id) VALUES(?,?,'head',?)",
								)
								.run(key, request.agentId, request.agentId);
							for (const [kind, id] of dependencies) {
								coreConnection
									.prepare(
										"INSERT INTO temp.signet_head_dependencies(cache_key,agent_id,kind,source_id,compartment_id) VALUES(?,?,?,?,?)",
									)
									.run(key, request.agentId, kind, id, null);
							}
						});
					} catch (error) {
						scopedHeads.invalidate(key);
						throw error;
					}
				}
				return result;
			}
			const root = dirname(dirname(ownerDbPath));
			const now = new Date().toISOString();
			if (request.action === "read") {
				const target = headTarget(request.agentId);
				return domainCall(coreHandle, "head.read", {
					reader: headReader(target.agentId, now),
					target,
					input: { passId: request.passId ?? null },
				});
			}
			if (job.lane !== "write") throw new Error("Memory head mutation requires the write lane");
			if (request.action === "publish") {
				const result = publishMemoryHead(db, coreHandle, root, request.agentId);
				context.committed = result.publication === "completed";
				return result;
			}
			if (request.action !== "commit") throw new Error("Unsupported memory head action");
			const command = nativeHeadCommitCommand(db, request.input, `${authorityInstance}:${job.id}`, now);
			const committed = domainCall(coreHandle, command.op, command.payload, ownerAdmission(command, job));
			context.committed = true;
			if (committed.code === "INVALID_HEAD") return { ...committed, ...memoryHeadInputError(db, request.input) };
			if (committed.code !== "COMMITTED" || command.payload.target.scope.compartmentId !== null) return committed;
			const publication = publishMemoryHead(db, coreHandle, root, request.input.agentId, committed.revision);
			return publication.ok
				? committed
				: { ...committed, ok: false, code: "PUBLICATION_PENDING", error: publication.publicationError };
		}
		if (job.request.kind === "transaction") return executeTransaction(job.request.transaction.statements, context);
		if (job.request.kind === "batch")
			return executeBatch(
				job.request.statements,
				job.request.requireChanges === true,
				context,
				job.request.embeddingProjection,
				job.request.vectorShardSwap,
				job.request.embeddingModelPromotion,
				job.request.embeddingDeletes,
			);
		if (job.request.kind === "source_snapshot_import") return executeSourceSnapshotImport(job.request, context);
		if (job.request.kind === "vector_repair") return executeVectorRepair(job.request, context);
		if (job.request.kind === "session_transcript_lifecycle") {
			const { updateTranscriptLifecycleInTx } = await import("../../transcripts/store/session-transcripts");
			const input = job.request.input;
			return withBusyRetry(() => updateTranscriptLifecycleInTx(db, input), context);
		}
		if (job.request.kind === "transcript_capture_transition") {
			const input = job.request.input;
			const { planLiveTurnInDb, transitionTranscriptCaptureInTx, waitingLiveTurnsInDb } = await import(
				"../../transcripts/capture/owner"
			);
			if (input.action === "commit-turn" || input.action === "abandon-turn" || input.action === "defer-turn") {
				if (job.lane !== "write") throw new Error("Capture commit requires a writable owner lane");
				if (cancellationRequested(job.id)) throw new DbOwnerCancellationRequested();
				const remaining = context.deadlineAt - Date.now();
				if (remaining <= 0) throw new DbOwnerError("DB_OWNER_DEADLINE", "Capture commit deadline exceeded");
				const { lease, source, scope, lifecycleToken } = input.job;
				const header = {
					requestId: `capture:${input.action}:${lease.leaseToken}`,
					now: input.action === "abandon-turn" ? new Date().toISOString() : input.at,
					deadlineMs: remaining,
					actor: { kind: "continuation", continuation: { kind: "capture", lease, source, lifecycleToken } },
					target: { kind: "agent", scope },
				} as const;
				try {
					if (input.action === "commit-turn")
						return withBusyRetry(() => transitionTranscriptCaptureInTx(db, input), context);
					const command: DomainCommand =
						input.action === "abandon-turn"
							? { op: "capture.drop", payload: { ...header, input: {} } }
							: { op: "capture.defer", payload: { ...header, input: {} } };
					const result = domainCommand(coreHandle, command, ownerAdmission(command, job));
					context.committed = true;
					return result;
				} catch (error) {
					if (error instanceof Error && "code" in error && error.code === "AUTHORITY_CHANGED")
						throw new DbOwnerError("AUTHORITY_CHANGED", "Transcript capture lease was lost before its turn committed");
					throw error;
				}
			}
			if (input.action === "plan-turn") {
				if (job.lane !== "write") throw new Error("Capture plan requires a writable owner lane");
				if (cancellationRequested(job.id)) throw new DbOwnerCancellationRequested();
				const deadlineMs = context.deadlineAt - Date.now();
				if (deadlineMs <= 0) throw new DbOwnerError("DB_OWNER_DEADLINE", "Capture plan deadline exceeded");
				const { lease, source, scope, lifecycleToken } = input.grant;
				const command = {
					op: "capture.dropConflictingTurn",
					payload: {
						requestId: `capture:plan:${lease.leaseToken}`,
						now: new Date().toISOString(),
						deadlineMs,
						actor: { kind: "continuation", continuation: { kind: "capture", lease, source, lifecycleToken } },
						target: { kind: "agent", scope },
						input: { jobId: lease.jobId },
					},
				} as const satisfies DomainCommand;
				const dropped = domainCall(coreHandle, command.op, command.payload, ownerAdmission(command, job));
				context.committed = dropped !== null;
				return planLiveTurnInDb(db, input.grant, dropped);
			}
			if (input.action === "waiting-turns") return waitingLiveTurnsInDb(db, input);
			return withBusyRetry(() => transitionTranscriptCaptureInTx(db, input), context);
		}
		if (job.request.kind === "transcript_capture_enqueue") {
			if (job.lane !== "write") throw new Error("Capture enqueue requires a writable owner lane");
			const { prepareCaptureAdmission, discardRejectedHookSnapshotInTx, TranscriptCaptureBacklogFullError } =
				await import("../../transcripts/capture/owner");
			const input = job.request.input;
			try {
				const ready = prepareCaptureAdmission(db, input);
				if (ready.kind === "receipt") return ready.id;
				if (cancellationRequested(job.id)) throw new DbOwnerCancellationRequested();
				const deadlineMs = context.deadlineAt - Date.now();
				if (deadlineMs <= 0) throw new DbOwnerError("DB_OWNER_DEADLINE", "Capture enqueue deadline exceeded");
				const prepared = {
					...ready.prepared,
					comparison: ready.prepared.comparison ?? null,
					input: {
						...ready.prepared.input,
						workspaceRoots: [...ready.prepared.input.workspaceRoots],
					},
				};
				const { agentId, project, sessionKey } = prepared.input;
				const payload = {
					requestId: job.id,
					now: new Date().toISOString(),
					deadlineMs,
					actor: { kind: "principal", principal: { kind: "local" } },
					target: { kind: "agent", scope: { agentId, project, sessionKey, compartmentId: null } },
					input: { prepared },
				} as const;
				const command: DomainCommand = prepared.input.upload
					? { op: "capture.enqueueHook", payload }
					: { op: "capture.enqueue", payload };
				const result = domainCommand(coreHandle, command, ownerAdmission(command, job));
				context.committed = true;
				return result;
			} catch (error) {
				if (error instanceof Error && error.message === "inline transcript capture budget exceeded (67108864 bytes)")
					throw new TranscriptCaptureBacklogFullError(64 * 1024 * 1024);
				const discarded = withBusyRetry(() => {
					if (!discardRejectedHookSnapshotInTx(db, input, error)) throw error;
					return error;
				}, context);
				throw discarded;
			}
		}

		if (job.request.kind === "session_transcript_capture") {
			const { captureSessionTranscriptOwned } = await import("../../transcripts/store/session-transcripts");
			requireOwnerForExternalWrite();
			const root = bindTranscriptWorkspace(job.request.input.input.basePath);
			const result = await captureSessionTranscriptOwned(db, job.request.input, root, requireOwnerForExternalWrite);
			context.committed = true;
			return result;
		}
		if (job.request.kind === "session_transcript_delete") {
			const { deleteSessionTranscriptOwned } = await import("../../transcripts/store/session-transcripts");
			const root = bindTranscriptWorkspace(job.request.input.basePath);
			return await deleteSessionTranscriptOwned(
				db,
				job.request.input,
				root,
				(operation) => withBusyRetry(operation, context),
				context.deadlineAt,
				job.request.prefixStep,
			);
		}
		if (job.request.kind === "transcript_bulk_commit") return executeTranscriptBulkCommit(job.request, context);
		if (job.request.kind === "session_limits")
			return coreCall(db, "isolation.session_limits", { sessionId: job.request.sessionId, now: job.request.now });
		if (job.request.kind === "session_finalizer_author") {
			const { readSessionFinalizerAuthorInTx } = await import("./helpers");
			return readSessionFinalizerAuthorInTx(db, job.request.agentId, job.request.sessionKey);
		}
		if (job.request.kind === "session_checkpoint_write") {
			const { writeSessionCheckpointInTx } = await import("../../transcripts/store/session-transcripts");
			const request = job.request;
			return withBusyRetry(() => writeSessionCheckpointInTx(db, request.input, request.maxPerSession), context);
		}
		if (job.request.kind === "transcript_read") {
			if (job.lane !== "read") throw new Error("Transcript reads require the read lane");
			const { executeTranscriptRead, isTranscriptReadDb } = await import("../../transcripts/store/transcript-reader");
			if (!isTranscriptReadDb(db)) throw new Error("Transcript reads require an owner transaction");
			return executeTranscriptRead(db, job.request.input);
		}
		if (job.request.kind === "transcript_turn_stage") {
			if (job.lane !== "write") throw new Error("Transcript staging requires the write lane");
			const { transitionTurnCaptureStageInTx } = await import("../../transcripts/capture/owner");
			const { input } = job.request;
			return withBusyRetry(() => transitionTurnCaptureStageInTx(db, input), context);
		}
		if (job.request.kind === "transcript_conversion") {
			const { input } = job.request;
			if (job.lane !== (input.op === "backlog" ? "read" : "maintenance"))
				throw new Error("Transcript conversion requires the maintenance lane");
			const { executeTranscriptConversion } = await import("../../transcripts/store/turn-conversion-owner");
			const { isTranscriptReadDb } = await import("../../transcripts/store/transcript-reader");
			if (!isTranscriptReadDb(db)) throw new Error("Transcript conversion requires an owner transaction");
			const turns = db;
			if (input.op === "backlog") return executeTranscriptConversion(turns, input);
			return withBusyRetry(() => executeTranscriptConversion(turns, input), context);
		}
		if (job.request.kind === "transcript_turn_cleanup") {
			if (job.lane !== "maintenance") throw new Error("Transcript cleanup requires the maintenance lane");
			const { cleanTurnRowsBatch } = await import("../../transcripts/store/turn-rows");
			const { isTranscriptReadDb } = await import("../../transcripts/store/transcript-reader");
			if (!isTranscriptReadDb(db)) throw new Error("Transcript cleanup requires an owner transaction");
			const { after, open } = job.request;
			const turns = db;
			return withBusyRetry(() => cleanTurnRowsBatch(turns, after, open), context);
		}
		if (job.request.kind === "transcript_index_merge") {
			if (job.lane !== "maintenance") throw new Error("Transcript index merge requires the maintenance lane");
			const { from } = job.request;
			return withBusyRetry(() => forgetDeletedTurnWordsInTx(db, from), context);
		}
		if (job.request.kind === "session_transcript_write")
			return await executeSessionTranscriptWrite(job.request, context);
		if (job.request.kind === "dreaming_hygiene_attention") return executeDreamingHygieneAttention(job.request, context);
		if (job.request.kind === "dreaming_surprisal_attention")
			return executeDreamingSurprisalAttention(job.request, context);
		if (job.request.kind === "dreaming_episodic_backlog") return await executeDreamingEpisodicBacklog(job.request);
		if (job.request.kind === "dreaming_episodic_backlog_probe")
			return await executeDreamingEpisodicBacklogProbe(job.request);
		if (job.request.kind === "dreaming_episodic_backlog_exists")
			return await executeDreamingEpisodicBacklogExists(job.request);
		if (job.request.kind === "dreaming_read_scope") {
			const { readDreamingScopeInDb } = await import("../../dreaming/operations/capabilities");
			return readDreamingScopeInDb(db, job.request.input);
		}
		if (job.request.kind === "dreaming_graph_read") {
			const { readDreamingGraphInDb } = await import("../../dreaming/operations/capabilities");
			return readDreamingGraphInDb(db, job.request.input);
		}
		if (job.request.kind === "dreaming_evidence_search") return await executeDreamingEvidenceSearch(job.request);
		if (job.request.kind === "dreaming_evidence_prepare") {
			if (job.lane !== "write") throw new Error("Dreaming evidence preparation requires the write lane");
			const { prepareDreamingEvidenceInDb } = await import("../../dreaming/operations/capabilities");
			const input = job.request.input;
			return withBusyRetry(() => prepareDreamingEvidenceInDb(db, input), context);
		}
		if (job.request.kind === "dreaming_imported_source_attention") {
			if (job.lane !== "write") throw new Error("Imported source attention requires the write lane");
			const { importedSourceAttentionUpsert } = await import("../../dreaming/evidence/consumption");
			const input = job.request;
			return withBusyRetry(() => {
				importedSourceAttentionUpsert(db, input.agentId, input.sourceId);
				return { ok: true };
			}, context);
		}
		if (job.request.kind === "dreaming_evidence_source") return await executeDreamingEvidenceSource(job.request);
		if (job.request.kind === "dreaming_evidence_review") return await executeDreamingEvidenceReview(job.request);
		if (job.request.kind === "dreaming_pass_finalize") return executeDreamingPassFinalize(job.request, context);
		if (job.request.kind === "dreaming_review_due") return await executeDreamingReviewDue(job.request);
		if (job.request.kind === "dreaming_evidence_classify") return await executeDreamingEvidenceClassify(job.request);
		if (job.request.kind === "dreaming_evidence_manual_requeue") {
			if (job.lane !== "write") throw new Error("Manual requeue requires the write lane");
			const input = job.request.input;
			const { requestDreamingEvidenceRequeueInDb } = await import("../../dreaming/passes/dreaming");
			const { requestDreamingReviewedEvidenceRequeueInTx } = await import("../../dreaming/evidence/reviews");
			db.exec("BEGIN IMMEDIATE");
			try {
				const changed = input.reviewed
					? requestDreamingReviewedEvidenceRequeueInTx(
							db,
							input.agentId,
							input.sourceKind,
							input.sourceId,
							input.readScope,
						)
					: requestDreamingEvidenceRequeueInDb(db, input.agentId, input.sourceKind, input.sourceId, input.readScope);
				commit(context);
				return changed;
			} catch (error) {
				rollbackActiveTransaction(db, error);
				throw error;
			}
		}
		if (job.request.kind === "dreaming_evidence_requeue")
			return await executeDreamingEvidenceRequeue(job.request, context);
		if (job.request.kind === "embedding_migration_progress") {
			const { readEmbeddingIndexMigrationProgress } = await import("../../embeddings/index/state");
			return readEmbeddingIndexMigrationProgress(
				db as never,
				job.request.configuredBaseUrl === undefined
					? undefined
					: ({ base_url: job.request.configuredBaseUrl } as never),
			);
		}
		if (job.request.kind === "health_ready") {
			const { getQueueHealth } = await import("../../telemetry/diagnostics/diagnostics");
			return {
				migrationsOk: !coreConnection.hasPendingMigrations(),
				queueHealth: getQueueHealth(db as never),
			};
		}
		if (job.request.kind === "diagnostics") {
			const { getDiagnostics } = await import("../../telemetry/diagnostics/diagnostics");
			return getDiagnostics(db as never, {
				record: () => {},
				stats: job.request.trackerStats,
			});
		}
		if (job.request.kind === "source_artifact_upsert" || job.request.kind === "source_artifact_upsert_batch")
			return executeSourceArtifactUpsert(job.request, context);
		if (job.request.kind === "source_purge") {
			const input = job.request.input;
			if ("imported" in input) {
				const { markImportedSourceUnsupportedInTx } = await import("../../sources/lifecycle/imported-lifecycle");
				return withBusyRetry(() => markImportedSourceUnsupportedInTx(db, input), context);
			}
			const admission = input.admission;
			if (admission) {
				if (!input.agentId) throw new Error("Source deletion requires a resolved agent");
				requireSourcePurgeGeneration(
					bindTranscriptWorkspace(admission.workspace),
					input.agentId,
					input.sourceId,
					admission.generation,
				);
			}
			db.exec("BEGIN IMMEDIATE");
			try {
				const result = purgeSourceBatchInTx(db, input);
				commit(context);
				return result;
			} catch (error) {
				rollbackActiveTransaction(db, error);
				throw error;
			}
		}
		if (job.request.kind === "reflection_generate") {
			const { txCreateDailyReflections } = await import("../../workers/reflection-owner");
			const input = job.request.input;
			return withBusyRetry(() => txCreateDailyReflections(db, input), context);
		}
		if (job.request.kind === "diagnostics_schema")
			return (await import("../../telemetry/diagnostics/diagnostics")).readDatabaseSchemaAsync(db, job.request.scope);
		if (job.request.kind === "diagnostics_sample")
			return (await import("../../telemetry/diagnostics/diagnostics")).readTableSampleAsync(
				db,
				job.request.table,
				job.request.limit,
				job.request.offset,
				job.request.scope,
			);
		if (job.request.kind === "search_telemetry_export_page")
			return (await import("../../telemetry/diagnostics/diagnostics")).readSearchTelemetryExportPage(
				job.request.query,
				job.request.cursor,
				db,
			);
		if (job.request.kind === "search_telemetry_read")
			return (await import("../../telemetry/diagnostics/diagnostics")).readScopedSearchTelemetry(job.request.query, db);
		if (job.request.kind === "queue_diagnostics_read")
			return (await import("../../telemetry/diagnostics/queue")).getQueueDiagnosticsSnapshot(db, {
				scope: job.request.scope,
				fresh: true,
			});

		if (job.request.kind === "reflection_list") {
			const { readReflectionsInOwner } = await import("../../workers/reflection-owner");
			return readReflectionsInOwner(db, job.request.scope, job.request.input);
		}
		if (job.request.kind === "reflection_get") {
			const { readReflectionInOwner } = await import("../../workers/reflection-owner");
			return readReflectionInOwner(db, job.request.scope, job.request.id);
		}
		if (job.request.kind === "connector_errors") {
			const { connectorErrorsInOwner } = await import("../../auth/audit-owner");
			return connectorErrorsInOwner(db, ownerDbPath, job.request.input);
		}
		if (job.request.kind === "organization_purge_plan") {
			const { planOffboardPurgeInTx } = await import("../../auth/organization-purge");
			return planOffboardPurgeInTx(db, job.request.userId, job.request.scope, job.request.classificationId);
		}
		if (job.request.kind === "organization_memory_purge") {
			const { purgeAuthoredPageInTx } = await import("../../auth/organization-purge");
			const { header, input } = job.request;
			return withBusyRetry(() => purgeAuthoredPageInTx(db, header, input), context);
		}
		if (job.request.kind === "source_evidence_eligibility") return executeSourceEvidenceEligibility(job.request);
		if (job.request.kind === "dreaming_evidence_coverage") return await executeDreamingEvidenceCoverage(job.request);
		if (
			job.request.kind === "source_graph_index" ||
			job.request.kind === "source_graph_file_purge" ||
			job.request.kind === "source_graph_purge"
		)
			return executeSourceGraph(job.request, context);
		if (job.request.kind === "source_artifact_index") return executeSourceArtifactIndex(job.request, context);
		if (job.request.kind === "source_native_memory_index") return executeNativeMemoryIndex(job.request, context);
		if (job.request.kind === "source_artifact_purge") return executeSourceArtifactPurge(job.request, context);
		if (job.request.kind === "vector_backfill") {
			if (!Number.isInteger(job.request.expectedDimensions) || job.request.expectedDimensions <= 0) {
				throw new RangeError("DB owner vector backfill dimensions must be a positive integer");
			}
			if (
				job.request.afterId !== undefined &&
				(typeof job.request.afterId !== "string" || job.request.afterId.length > 512)
			)
				throw new RangeError("DB owner vector backfill cursor is invalid");
			if (
				job.request.budgetMs !== undefined &&
				(!Number.isInteger(job.request.budgetMs) || job.request.budgetMs < 1 || job.request.budgetMs > 1_000)
			)
				throw new RangeError("DB owner vector backfill budget must be 1 to 1000 ms");
			const { backfillVecEmbeddings } = await import("./accessor");
			const slice = backfillVecEmbeddings(db as never, job.request.expectedDimensions, context.deadlineAt, {
				maxBatches: job.request.maxBatches,
				batchSize: job.request.batchSize,
				afterId: job.request.afterId,
				budgetMs: job.request.budgetMs,
				log: writeDiagnostic,
				warn: writeDiagnostic,
			});
			if (context !== undefined) context.committed = true;
			return { completed: true, ...slice };
		}
		if (job.request.kind === "vacuum_conversion") {
			const { convertToIncrementalVacuum } = await import("../maintenance/vacuum");
			requireOwnerForExternalWrite();
			const pauseMs = Number.parseInt(process.env.SIGNET_TEST_DB_OWNER_VACUUM_PAUSE_MS ?? "0", 10);
			const activeFile = process.env.SIGNET_TEST_DB_OWNER_VACUUM_ACTIVE_FILE;
			const converted = convertToIncrementalVacuum(db as unknown as PragmaDb, {
				dbPath: ownerDbPath,
				log: () => {},
				beforeVacuum: () => {
					if (activeFile) writeFileSync(activeFile, `${Date.now()}\n`);
					if (Number.isFinite(pauseMs) && pauseMs > 0) {
						const wait = new Int32Array(new SharedArrayBuffer(4));
						Atomics.wait(wait, 0, 0, Math.min(pauseMs, 60_000));
					}
				},
			});
			if (context !== undefined && converted) context.committed = true;
			return {
				converted,
			};
		}
		if (job.request.kind === "incremental_vacuum") {
			const pages = Math.max(1, Math.min(10_000, Math.trunc(job.request.pages)));
			db.exec(`PRAGMA incremental_vacuum(${pages})`);
			if (context !== undefined) context.committed = true;
			const row = db.prepare("PRAGMA freelist_count").get() as { freelist_count?: number } | undefined;
			return typeof row?.freelist_count === "number" ? row.freelist_count : 0;
		}
		if (job.request.kind === "recall") return await executeRecall(job.request.payload);
		const durationMs = Math.max(0, Math.floor(job.request.durationMs));
		const wait = new Int32Array(new SharedArrayBuffer(4));
		Atomics.wait(wait, 0, 0, durationMs);
		return { sleptMs: durationMs };
	}

	function result(
		jobId: string,
		outcome: "completed" | "cancelled" | "timed_out",
		value?: unknown,
		metrics?: DbOwnerJobMetrics,
	): void {
		send({
			type: "result",
			jobId,
			outcome,
			...(value === undefined ? {} : { result: value }),
			...(metrics === undefined ? {} : { metrics }),
		});
	}

	function failed(jobId: string, name: string, message: string): void {
		send({ type: "result", jobId, outcome: "failed", error: { name, message } });
	}

	function scheduleFtsRepair(delay = 25): void {
		if (ftsRepairTimer !== undefined) return;
		ftsRepairTimer = setTimeout(() => {
			ftsRepairTimer = undefined;
			ftsRepairDue = true;
			runNext();
		}, delay);
	}
	function repairFtsBatch(): void {
		ftsRepairDue = false;
		if (coreConnection.epoch === 0) return;
		if (staleEpoch || exiting) return;
		if (writeBlocked) {
			scheduleFtsRepair(1000);
			return;
		}
		try {
			let pending = false;
			for (let offset = 0; offset < FTS_BASES.length; offset++) {
				const base = FTS_BASES[(ftsRepairCursor + offset) % FTS_BASES.length];
				if (base === undefined || !hasPendingFtsAdmissionRepair(db, base)) continue;
				ftsRepairCursor = (ftsRepairCursor + offset + 1) % FTS_BASES.length;
				lastFtsRepairAt = Date.now();
				db.exec("PRAGMA busy_timeout=0");
				db.exec("BEGIN IMMEDIATE");
				try {
					const deadline = performance.now() + 20;
					const { updated } = repairFtsAdmissionStepInTx(db, base, 100, deadline);
					const full = updated >= 100 || performance.now() >= deadline;
					db.exec("COMMIT");
					ftsRepairBacklog = full && hasPendingFtsAdmissionRepair(db, base);
				} catch (error) {
					rollbackActiveTransaction(db, error);
					throw error;
				}
				pending = true;
				break;
			}
			ftsRepairBackoff = 25;
			if (pending) scheduleFtsRepair();
		} catch (error) {
			if (orphanedBy(error instanceof TransactionRollbackError ? error.original : error)) {
				exitAsOrphan(null);
				return;
			}
			if (rollbackFailed(error)) {
				exitWithPoisonedConnection(null, error);
				return;
			}
			scheduleFtsRepair(ftsRepairBackoff);
			ftsRepairBackoff = Math.min(1000, ftsRepairBackoff * 2);
			writeDiagnostic("FTS partition repair deferred; durable progress is retained");
		}
		db.exec("PRAGMA busy_timeout=5000");
	}
	function runNext(): void {
		if (draining) return;
		draining = true;
		const next = async (): Promise<void> => {
			if (exiting) return;
			if (orphanedBy(undefined)) {
				exitAsOrphan(null);
				return;
			}
			const repairHold = ftsRepairDue ? ftsRepairHoldMs() : 0;
			if (repairHold > 0) {
				ftsRepairDue = false;
				scheduleFtsRepair(repairHold);
			}
			if (ftsRepairDue) repairFtsBatch();
			if (exiting) return;
			releaseStatements();
			const hold = maintenanceHoldMs();
			if (hold > 0) {
				draining = false;
				if (graceTimer === undefined)
					graceTimer = setTimeout(() => {
						graceTimer = undefined;
						runNext();
					}, hold);
				return;
			}
			const job = nextJob();
			if (job === undefined) {
				draining = false;
				return;
			}
			if (job.workloadClass === "maintenance") lastMaintenanceAt = Date.now();
			const startedAt = Date.now();
			const context: JobExecutionContext = {
				jobId: job.id,
				lane: job.lane,
				deadlineAt: job.commitDeadlineAt ?? job.deadlineAt,
				committed: false,
			};
			activeJob = context;
			send({ type: "started", jobId: job.id, workloadClass: job.workloadClass });
			try {
				const startMark =
					job.commitDeadlineAt === undefined || cancellationRegistryPath === undefined
						? undefined
						: dbOwnerStartMark(cancellationRegistryPath, job.id);
				if (startMark !== undefined) writeFileSync(startMark, "");
				if (cancelled.delete(job.id) || cancellationRequested(job.id)) {
					if (startMark !== undefined) rmSync(startMark, { force: true });
					result(job.id, "cancelled");
				} else if (Date.now() >= context.deadlineAt) {
					result(job.id, "timed_out");
				} else {
					const value = await withWritePrincipal(job.writePrincipal, () => execute(job, context));
					if (job.lane === "read" && Date.now() >= job.deadlineAt && !context.committed)
						result(job.id, "timed_out", undefined, { startedAt, finishedAt: Date.now() });
					else if (cancellationRequested(job.id) && !context.committed) result(job.id, "cancelled");
					else
						result(job.id, "completed", value, {
							startedAt,
							finishedAt: Date.now(),
						});
				}
			} catch (error) {
				if (typeof error === "object" && error !== null && "code" in error && error.code === "STALE_EPOCH") {
					retireWrites();
				}
				if (orphanedBy(error instanceof TransactionRollbackError ? error.original : error)) {
					exitAsOrphan(job.id, { startedAt, finishedAt: Date.now() });
				} else if (rollbackFailed(error)) {
					exitWithPoisonedConnection(job.id, error, { startedAt, finishedAt: Date.now() });
				} else if (error instanceof DbOwnerCancellationRequested) {
					result(job.id, "cancelled", undefined, { startedAt, finishedAt: Date.now() });
				} else {
					const failure = serializeError(error);
					send({
						type: "result",
						jobId: job.id,
						outcome: "failed",
						error:
							failure.code === RETIRING_ERROR.code && ownerWritesRetired()
								? serializeError(new DbOwnerEpochRetiredError())
								: failure,
						metrics: { startedAt, finishedAt: Date.now() },
					});
				}
			} finally {
				if (job.workloadClass !== "maintenance") lastForegroundAt = Date.now();
				activeJob = null;
				if (!exiting) {
					if (job.lane !== "read") scheduleFtsRepair();
					setImmediate(() => void next());
				}
			}
		};
		setImmediate(() => void next());
	}

	function retireWrites(): void {
		coreHandle.retireWrites();
		staleEpoch = true;
	}

	function shutdown(): void {
		const frames = activeJob?.committed
			? terminalError(
					activeJob.jobId,
					{
						name: "DbOwnerError",
						code: "DB_OWNER_COMMITTED_WITHOUT_RESULT",
						message: "DB owner shut down after committing changes, before reporting the job result",
					},
					undefined,
					"owner_died",
				)
			: terminalError(activeJob?.jobId ?? null, RETIRING_ERROR);
		retire(0, frames);
	}

	function handle(command: DbOwnerCommand): void {
		if (command.type === "shutdown") {
			shutdown();
			return;
		}
		if (exiting) return;
		if (command.type === "cancel") {
			if (!shouldRecordDbOwnerCancellation(command.jobId, activeJob?.jobId ?? null, foregroundQueue, maintenanceQueue))
				return;
			cancelled.add(command.jobId);
			return;
		}
		if (command.type === "retire_writes") {
			retireWrites();
			return;
		}
		if (command.type === "set_write_blocked") {
			writeBlocked = command.blocked;
			return;
		}
		if (writeBlocked && command.job.lane !== "read" && command.job.allowWriteBlocked !== true) {
			failed(
				command.job.id,
				"DB_OWNER_WRITES_BLOCKED",
				"DB owner writes are blocked while database integrity is unresolved",
			);
			return;
		}
		const maxDeadlineMs =
			command.job.lane === "maintenance" || command.job.lane === "verify"
				? DB_OWNER_MAX_MAINTENANCE_DEADLINE_MS
				: DB_OWNER_MAX_DEADLINE_MS;
		if (command.job.deadlineAt - command.job.enqueuedAt > maxDeadlineMs) {
			failed(command.job.id, "DB_OWNER_WORK_BUDGET", `DB owner deadline exceeds ${maxDeadlineMs}ms`);
			return;
		}
		if (
			!Number.isFinite(command.job.estimatedWorkUnits) ||
			command.job.estimatedWorkUnits < 0 ||
			command.job.estimatedWorkUnits > DB_OWNER_MAX_WORK_UNITS
		) {
			failed(command.job.id, "DB_OWNER_WORK_BUDGET", `DB owner work budget exceeds ${DB_OWNER_MAX_WORK_UNITS} units`);
			return;
		}
		const workloadClass =
			command.job.workloadClass ??
			(command.job.lane === "maintenance" || command.job.lane === "verify" ? "maintenance" : "foreground");
		const queue = workloadClass === "foreground" ? foregroundQueue : maintenanceQueue;
		if (queue.length >= DB_OWNER_MAX_QUEUE_DEPTH) {
			failed(
				command.job.id,
				"DB_OWNER_QUEUE_FULL",
				`DB owner ${workloadClass} queue is full at ${DB_OWNER_MAX_QUEUE_DEPTH} jobs`,
			);
			return;
		}
		queue.push(command.job.workloadClass === workloadClass ? command.job : { ...command.job, workloadClass });
		runNext();
	}

	scheduleFtsRepair();
	const input = new DbOwnerLineBuffer(undefined, (head, reason) => {
		const jobId = /^\{"type":"submit","job":\{"id":"([^"\\]+)"/.exec(head)?.[1];
		const message =
			reason === "DB_OWNER_FRAME_TOO_LARGE"
				? "DB owner protocol frame exceeds its byte limit"
				: "DB owner protocol message was malformed";
		if (jobId === undefined) writeDiagnostic(`${message}; rejected an unattributed frame`);
		else failed(jobId, reason, message);
	});
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		let lines: readonly string[];
		try {
			lines = input.read(chunk);
		} catch (error) {
			send({ type: "fatal", error: serializeError(error) });
			closeAndExit(1);
			return;
		}
		for (const line of lines) {
			if (line.length === 0) continue;
			try {
				handle(JSON.parse(line) as DbOwnerCommand);
			} catch (error) {
				send({ type: "fatal", error: serializeError(error) });
				process.exitCode = 1;
			}
		}
	});
	process.stdin.on("end", () => {
		if (process.ppid !== parentPid) exitAsOrphan(activeJob?.jobId ?? null);
		else shutdown();
	});
}

const entrypoint = process.argv[1] ?? "";
if (
	entrypoint.endsWith("db-owner-worker.ts") ||
	entrypoint.endsWith("db-owner-worker.js") ||
	entrypoint.endsWith("db-owner-worker.mjs")
) {
	if (process.env.SIGNET_MIGRATION_VERIFIER !== undefined) {
		void import("../integrity/migration-verifier-process").then(({ runMigrationVerifierWorker }) =>
			runMigrationVerifierWorker(),
		);
	} else if (process.env.SIGNET_DB_OWNER_DB_PATH !== undefined) {
		runDbOwnerWorker();
	}
}
