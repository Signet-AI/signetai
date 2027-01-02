import { requireSourcePurgeGeneration } from "../../sources/lifecycle/source-deletion-receipts";
import type {
	MarkImportedSourceUnsupportedInput,
	MarkImportedSourceUnsupportedResult,
} from "../../sources/lifecycle/imported-lifecycle";
import { stat } from "node:fs/promises";
import {
	coreCall,
	coreOperationMutates,
	domainParentCall,
	type DomainCommand,
	type IsolationCommand,
} from "@signet/core-binding";
import { cachedAuthority, cachedAuthorityQuery } from "../../auth/authority-cache";
import { deleteEmbeddingsInTx, resolveWriteCompartmentParameterInTx } from "./helpers";
import { expandScopeSlots } from "./statement-scope";
import { forgetDeletedTurnWordsInTx, resolveWorkspaceLayout } from "@signet/core";
import { openTurnWrites } from "../../transcripts/store/open-turn-writes";
import type { CaptureEnqueueInput } from "../../transcripts/capture/owner";
import { purgeAuthoredPageInTx } from "../../auth/organization-purge";
import type { AuthoredPurgeProgress, DomainWriteHeader, PurgeAuthoredMemoryPagePayload } from "@signet/core-binding";
import type { DbAccessor, ReadDb, WriteDb } from "./accessor";
import { getDbAccessor, getDbAccessorPath, hasDbAccessor, resolveSqliteAgentsDir } from "./accessor";
import { isDbAccessorClosing, registerDbAccessorCloseParticipant } from "./accessor-lifecycle";
import { DbOwnerClosedError, DbOwnerError, DbOwnerReplacingError } from "./errors";
import {
	createDbOwnerClient,
	DbOwnerAdmissionError,
	type DbOwnerClient,
	type DbOwnerClientOptions,
	DbOwnerDiedError,
	type DbOwnerJobHandle,
	type DbOwnerSubmitOptions,
} from "./client";
import {
	closeRegisteredDbOwnerMaintenance,
	getDbOwnerMaintenance,
	isDbOwnerMaintenanceClosing,
	submitRegisteredDbOwnerJob,
	withRegisteredDbOwnerMaintenance,
} from "../maintenance/maintenance";
import type {
	DbOwnerDreamingEvidenceCoverage,
	DbOwnerDreamingEvidenceCoverageResult,
	DbOwnerJob,
	DbOwnerNativeMemoryIndex,
	DbOwnerParameter,
	DbOwnerRequest,
	DbOwnerSourceArtifactIndex,
	DbOwnerSourceArtifactPurge,
	DbOwnerSourceArtifactUpsert,
	DbOwnerSourceEvidenceEligibility,
	DbOwnerSourceGraphFilePurge,
	DbOwnerSourceGraphIndex,
	DbOwnerSourceGraphPurge,
	DbOwnerSourcePurge,
	DbOwnerSourceSnapshotImport,
	DbOwnerStatement,
	DbOwnerTranscriptBulkCommit,
	DbOwnerWorkloadClass,
} from "./protocol";
import type {
	SessionTranscriptWriteInput,
	writeSessionTranscriptRow,
} from "../../transcripts/store/session-transcripts";
import { purgeSourceBatchInTx } from "../../sources/lifecycle/purge-tx";
import { commitTranscriptImportOwned } from "../../transcripts/import/commit";
import { applyVectorRepairBatch } from "../../embeddings/vectors/repair-owner";
import { MigrationControlBoundary } from "../maintenance/workspace-writer-barrier";

let isolatedTestAccessor: DbAccessor | null = null;
export function registerDbOwnerIsolatedTestAccessor(accessor: DbAccessor): void {
	if (hasDbAccessor()) return;
	isolatedTestAccessor = accessor;
}

function invokeAccessor<Result>(
	accessor: DbAccessor,
	methodName: "withReadDb" | "withWriteTx",
	callback: (db: ReadDb | WriteDb) => Result,
): Result {
	const method = Reflect.get(accessor, methodName);
	if (typeof method !== "function") throw new Error(`Isolated test accessor is missing ${methodName}`);
	return method.call(accessor, callback);
}

function invokeAccessorAsync<Result>(
	accessor: DbAccessor,
	methodName: "withReadDbAsync" | "withWriteDbAsync" | "withWriteTxAsync",
	callback: (db: ReadDb | WriteDb) => Result,
): Promise<Result> {
	const method = Reflect.get(accessor, methodName);
	if (typeof method !== "function") throw new Error(`Isolated test accessor is missing ${methodName}`);
	return method.call(accessor, callback) as Promise<Result>;
}

function inlineParameter(
	value: DbOwnerParameter,
	db: ReadDb | WriteDb,
	writeTransaction: boolean,
): string | number | boolean | null | Uint8Array {
	if (typeof value !== "object" || value === null) return value;
	if (value.type === "compartment") {
		if (!writeTransaction || !("exec" in db)) throw new Error("compartment_parameter_requires_owner");
		return resolveWriteCompartmentParameterInTx(db, value);
	}
	return Uint8Array.from(Buffer.from(value.base64, "base64"));
}

function inlineStatement(db: ReadDb | WriteDb, statement: DbOwnerStatement, writeTransaction = false): unknown {
	const scoped = expandScopeSlots(db, statement.sql, statement.params ?? []);
	const params = scoped.params.map((value) => inlineParameter(value, db, writeTransaction));
	const prepared = db.prepare(scoped.sql);
	if (statement.result === "all") return prepared.all(...params);
	if (statement.result === "get") return prepared.get(...params);
	return prepared.run(...params);
}

export interface InlineDbOwnerAccess {
	readonly read: <Result>(callback: (db: ReadDb) => Result) => Result;
	readonly write: <Result>(callback: (db: WriteDb) => Result) => Result;
}

export interface DbOwnerDomainOperation<Result> {
	readonly runWithOwner: (owner: DbOwnerClient) => Promise<Result>;
	readonly runInline: (access: InlineDbOwnerAccess) => Result | Promise<Result>;
}

function inlineDbOwnerAccess(accessor: DbAccessor): InlineDbOwnerAccess {
	return {
		read: <Result>(callback: (db: ReadDb) => Result): Result =>
			invokeAccessor(accessor, "withReadDb", callback as (db: ReadDb | WriteDb) => Result),
		write: <Result>(callback: (db: WriteDb) => Result): Result =>
			invokeAccessor(accessor, "withWriteTx", callback as (db: ReadDb | WriteDb) => Result),
	};
}

export async function runDbOwnerDomainOperation<Result>(
	accessor: DbAccessor,
	operation: DbOwnerDomainOperation<Result>,
): Promise<Result> {
	if (process.env.SIGNET_DB_OWNER_WORKER === "1" || !hasDbAccessor()) {
		return await operation.runInline(inlineDbOwnerAccess(accessor));
	}
	return await operation.runWithOwner(await getDbOwner(getDbAccessorPath()));
}

function unreachableInlineRequest(request: never): never {
	throw new Error(`Unreachable inline DB owner request: ${String(request)}`);
}

let inlineIsolationCommand: ((command: IsolationCommand) => unknown) | null = null;

export function registerInlineIsolationCommand(execute: ((command: IsolationCommand) => unknown) | null): void {
	inlineIsolationCommand = execute;
}

let inlineDomainCommand: ((command: DomainCommand, deadlineAt: number) => unknown) | null = null;

export function registerInlineDomainCommand(execute: typeof inlineDomainCommand): void {
	inlineDomainCommand = execute;
}

async function executeInlineOwnerRequest(
	accessor: DbAccessor,
	request: DbOwnerRequest,
	deadlineAt: number,
	lane: DbOwnerJob["lane"],
): Promise<unknown> {
	if (
		"command" in request &&
		(request.kind === "classification" ||
			request.kind === "content_read" ||
			request.kind === "graph_read" ||
			request.kind === "embedding_projection" ||
			request.kind === "vector_search" ||
			request.kind === "recall")
	) {
		if (!inlineIsolationCommand || coreOperationMutates(request.command.op))
			throw new Error(`Unsupported inline owner request: ${request.kind}`);
		return inlineIsolationCommand(request.command);
	}
	if (request.kind === "content_read" && "body" in request) {
		const isolate = inlineIsolationCommand;
		if (isolate === null) throw new Error("Unsupported inline owner request: pointer redaction");
		const { redactResponseJson } = await import("../../recall/scope/pointers");
		return redactResponseJson(request.body, request.redaction, isolate);
	}
	if (
		request.kind === "domain" &&
		request.ownerKind === "memory_write" &&
		request.command.op === "memory.recordAccess"
	) {
		if (lane !== "write") throw new DbOwnerError("UNSUPPORTED", "memory.recordAccess requires the write lane");
		const { input, ...header } = request.command.payload;
		return await invokeAccessorAsync(accessor, "withWriteTxAsync", (db) => {
			const remaining = deadlineAt - Date.now();
			if (remaining <= 0) throw new DbOwnerError("DB_OWNER_DEADLINE", "Recall access deadline exceeded");
			return domainParentCall(
				db,
				"memory.recordAccess",
				{ ...header, deadlineMs: Math.min(header.deadlineMs, remaining) },
				input,
			);
		});
	}
	if (request.kind === "domain" && inlineDomainCommand !== null) {
		const execute = inlineDomainCommand;
		if (!coreOperationMutates(request.command.op)) return execute(request.command, deadlineAt);
		if (lane !== "write") throw new DbOwnerError("UNSUPPORTED", `${request.command.op} requires the write lane`);
		return await invokeAccessorAsync(accessor, "withWriteDbAsync", () => execute(request.command, deadlineAt));
	}
	if (request.kind === "query") {
		const redaction = request.redactPointers;
		const isolate = inlineIsolationCommand;
		if (redaction !== undefined && (request.statement.result === "run" || isolate === null))
			throw new Error("Unsupported inline owner request: pointer redaction");
		const value =
			request.statement.readonly === false ||
			(request.statement.result === "run" && request.statement.transactional !== false)
				? await invokeAccessorAsync(accessor, "withWriteTxAsync", (db) => inlineStatement(db, request.statement))
				: request.statement.result === "run"
					? await invokeAccessorAsync(accessor, "withWriteDbAsync", (db) => inlineStatement(db, request.statement))
					: await invokeAccessorAsync(accessor, "withReadDbAsync", (db) => inlineStatement(db, request.statement));
		if (redaction === undefined || value === undefined) return value;
		if (isolate === null) throw new Error("Unsupported inline owner request: pointer redaction");
		const { redactPointerValue } = await import("../../recall/scope/pointers");
		return redactPointerValue(JSON.parse(JSON.stringify(value) ?? "null"), redaction, isolate);
	}
	if (request.kind === "transaction") {
		return await invokeAccessorAsync(accessor, "withWriteTxAsync", (db) => {
			const results: unknown[] = [];
			for (const statement of request.transaction.statements) {
				const result = inlineStatement(db, statement, true);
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
			return results;
		});
	}
	if (request.kind === "batch") {
		return await invokeAccessorAsync(accessor, "withWriteTxAsync", (db) => {
			if (request.embeddingDeletes) {
				if (!("exec" in db)) throw new Error("Embedding deletion requires owner write access");
				deleteEmbeddingsInTx(db, request.embeddingDeletes);
			}
			const results = request.statements.map((statement) => inlineStatement(db, statement, true));
			if (request.vectorShardSwap) coreCall(db, "shards.swap_vector_shards", request.vectorShardSwap);
			if (
				request.requireChanges === true ||
				request.statements.some((statement) => statement.requireChanges === true)
			) {
				for (const result of results) {
					if (typeof result === "object" && result !== null && "changes" in result && result.changes === 0) {
						throw new Error("DB owner batch precondition changed zero rows");
					}
				}
			}
			return results;
		});
	}
	if (request.kind === "vector_repair") {
		return await invokeAccessorAsync(accessor, "withWriteTxAsync", (db) =>
			applyVectorRepairBatch(db as never, request.input),
		);
	}
	if (request.kind === "session_transcript_lifecycle") {
		const { updateTranscriptLifecycleInTx } = await import("../../transcripts/store/session-transcripts");
		return await invokeAccessorAsync(accessor, "withWriteTxAsync", (db) => {
			if (!("exec" in db)) throw new Error("Transcript lifecycle requires owner write access");
			return updateTranscriptLifecycleInTx(db, request.input);
		});
	}
	if (request.kind === "session_transcript_capture") {
		const { captureSessionTranscriptOwned } = await import("../../transcripts/store/session-transcripts");
		return await invokeAccessor(accessor, "withReadDb", (db) =>
			captureSessionTranscriptOwned(db, request.input, request.input.input.basePath),
		);
	}
	if (request.kind === "session_transcript_delete") {
		const { deleteSessionTranscriptOwned } = await import("../../transcripts/store/session-transcripts");
		const db = await invokeAccessorAsync(accessor, "withWriteDbAsync", (db) => db);
		if (!("exec" in db)) throw new Error("Transcript deletion requires owner write access");
		return deleteSessionTranscriptOwned(
			db,
			request.input,
			request.input.basePath,
			(operation) =>
				invokeAccessorAsync(accessor, "withWriteTxAsync", (tx) => {
					if (tx !== db) throw new Error("Transcript deletion write handle changed");
					return operation();
				}),
			deadlineAt,
			request.prefixStep,
		);
	}
	if (request.kind === "session_limits")
		return await invokeAccessorAsync(accessor, "withReadDbAsync", (db) =>
			coreCall(db, "isolation.session_limits", { sessionId: request.sessionId, now: request.now }),
		);
	if (request.kind === "session_finalizer_author") {
		const { readSessionFinalizerAuthorInTx } = await import("./helpers");
		return await invokeAccessorAsync(accessor, "withReadDbAsync", (db) =>
			readSessionFinalizerAuthorInTx(db, request.agentId, request.sessionKey),
		);
	}
	if (request.kind === "session_checkpoint_write") {
		const { writeSessionCheckpointInTx } = await import("../../transcripts/store/session-transcripts");
		return await invokeAccessorAsync(accessor, "withWriteTxAsync", (db) => {
			if (!("exec" in db)) throw new Error("Checkpoints require owner write access");
			return writeSessionCheckpointInTx(db, request.input, request.maxPerSession);
		});
	}
	if (request.kind === "transcript_read") {
		const { executeTranscriptRead, isTranscriptReadDb } = await import("../../transcripts/store/transcript-reader");
		return await invokeAccessorAsync(accessor, "withReadDbAsync", (db) => {
			if (!isTranscriptReadDb(db)) throw new Error("Transcript reads require an owner transaction");
			return executeTranscriptRead(db, request.input);
		});
	}
	if (request.kind === "transcript_turn_stage") {
		const { transitionTurnCaptureStageInTx } = await import("../../transcripts/capture/owner");
		return await invokeAccessorAsync(accessor, "withWriteTxAsync", (db) => {
			if (!("exec" in db)) throw new Error("Transcript staging requires owner write access");
			return transitionTurnCaptureStageInTx(db, request.input);
		});
	}
	if (request.kind === "transcript_turn_cleanup") {
		const { cleanTurnRowsBatch } = await import("../../transcripts/store/turn-rows");
		const { isTranscriptReadDb } = await import("../../transcripts/store/transcript-reader");
		return await invokeAccessorAsync(accessor, "withWriteTxAsync", (db) => {
			if (!isTranscriptReadDb(db)) throw new Error("Transcript cleanup requires an owner transaction");
			return cleanTurnRowsBatch(db, request.after, request.open);
		});
	}
	if (request.kind === "transcript_index_merge") {
		return await invokeAccessorAsync(accessor, "withWriteTxAsync", (db) => {
			if (!("exec" in db)) throw new Error("Transcript index merge requires owner write access");
			return forgetDeletedTurnWordsInTx(db, request.from);
		});
	}
	if (request.kind === "session_transcript_write") {
		const { writeSessionTranscriptRow } = await import("../../transcripts/store/session-transcripts");
		return await invokeAccessorAsync(accessor, "withWriteTxAsync", (db) =>
			writeSessionTranscriptRow(db as WriteDb, request.input),
		);
	}
	if (request.kind === "transcript_bulk_commit") {
		return await commitTranscriptImportOwned(request.input, (operation) =>
			invokeAccessorAsync(accessor, "withWriteTxAsync", (db) => {
				if (!("exec" in db)) throw new Error("Transcript import requires owner write access");
				return operation(db);
			}),
		);
	}
	if (request.kind === "source_purge") {
		const input = request.input;
		const admission = "admission" in input ? input.admission : undefined;
		const markUnsupported =
			"imported" in input
				? (await import("../../sources/lifecycle/imported-lifecycle")).markImportedSourceUnsupportedInTx
				: null;
		if (admission) {
			if (!input.agentId) throw new Error("Source deletion requires a resolved agent");
			requireSourcePurgeGeneration(admission.workspace, input.agentId, input.sourceId, admission.generation);
		}
		return await invokeAccessorAsync(accessor, "withWriteTxAsync", (db) => {
			if (!("exec" in db)) throw new Error("Source purge requires owner write access");
			if ("imported" in input && markUnsupported) return markUnsupported(db, input);
			return purgeSourceBatchInTx(db, input);
		});
	}
	if (request.kind === "reflection_generate") {
		const { txCreateDailyReflections } = await import("../../workers/reflection-owner");
		return await invokeAccessorAsync(accessor, "withWriteTxAsync", (db) => {
			if (!("exec" in db)) throw new Error("Reflection generation requires owner write access");
			return txCreateDailyReflections(db, request.input);
		});
	}
	if (request.kind === "diagnostics_schema")
		return invokeAccessorAsync(accessor, "withReadDbAsync", async (db) =>
			(await import("../../telemetry/diagnostics/diagnostics")).readDatabaseSchemaAsync(db, request.scope),
		);
	if (request.kind === "diagnostics_sample")
		return invokeAccessorAsync(accessor, "withReadDbAsync", async (db) =>
			(await import("../../telemetry/diagnostics/diagnostics")).readTableSampleAsync(
				db,
				request.table,
				request.limit,
				request.offset,
				request.scope,
			),
		);
	if (request.kind === "search_telemetry_export_page")
		return invokeAccessorAsync(accessor, "withReadDbAsync", async (db) =>
			(await import("../../telemetry/diagnostics/diagnostics")).readSearchTelemetryExportPage(
				request.query,
				request.cursor,
				db,
			),
		);
	if (request.kind === "search_telemetry_read")
		return invokeAccessorAsync(accessor, "withReadDbAsync", async (db) =>
			(await import("../../telemetry/diagnostics/diagnostics")).readScopedSearchTelemetry(request.query, db),
		);
	if (request.kind === "queue_diagnostics_read")
		return invokeAccessorAsync(accessor, "withReadDbAsync", async (db) =>
			(await import("../../telemetry/diagnostics/queue")).getQueueDiagnosticsSnapshot(db, {
				scope: request.scope,
				fresh: true,
			}),
		);

	if (request.kind === "reflection_list") {
		const { readReflectionsInOwner } = await import("../../workers/reflection-owner");
		return await invokeAccessorAsync(accessor, "withReadDbAsync", (db) =>
			readReflectionsInOwner(db, request.scope, request.input),
		);
	}
	if (request.kind === "reflection_get") {
		const { readReflectionInOwner } = await import("../../workers/reflection-owner");
		return await invokeAccessorAsync(accessor, "withReadDbAsync", (db) =>
			readReflectionInOwner(db, request.scope, request.id),
		);
	}
	if (request.kind === "organization_memory_purge")
		return await invokeAccessorAsync(accessor, "withWriteTxAsync", (db) => {
			if (!("exec" in db)) throw new Error("Purge requires writer");
			return purgeAuthoredPageInTx(db, request.header, request.input);
		});
	switch (request.kind) {
		case "session_start_candidates":
		case "transcript_capture_transition":
		case "transcript_capture_enqueue":
		case "transcript_conversion":
		case "fts_partition":
		case "connector_errors":
		case "organization_purge_plan":
		case "operator_job":
		case "queue_requeue":
		case "initialize":
		case "recall":
		case "source_snapshot_import":
		case "source_graph_index":
		case "source_graph_file_purge":
		case "source_graph_purge":
		case "source_artifact_index":
		case "source_native_memory_index":
		case "source_artifact_purge":
		case "source_artifact_upsert":
		case "source_artifact_upsert_batch":
		case "dreaming_hygiene_attention":
		case "dreaming_surprisal_attention":
		case "dreaming_episodic_backlog":
		case "dreaming_episodic_backlog_probe":
		case "dreaming_episodic_backlog_exists":
		case "dreaming_read_scope":
		case "dreaming_graph_read":
		case "dreaming_evidence_search":
		case "dreaming_evidence_prepare":
		case "dreaming_imported_source_attention":
		case "dreaming_evidence_source":
		case "dreaming_evidence_review":
		case "memory_head":
		case "dreaming_pass_finalize":
		case "dreaming_review_due":
		case "dreaming_evidence_classify":
		case "dreaming_evidence_manual_requeue":
		case "dreaming_evidence_requeue":
		case "embedding_migration_progress":
		case "health_ready":
		case "auth_observations":
		case "database_probe":
		case "diagnostics":
		case "vector_backfill":
		case "vacuum_conversion":
		case "incremental_vacuum":
		case "source_evidence_eligibility":
		case "dreaming_evidence_coverage":
		case "sleep":
		case "offline":
		case "integrity":
		case "startup_recovery":
		case "cli_telemetry":
		case "storage_snapshot":
		case "board_thread_delete":
		case "agent_purge_head":
		case "domain":
			throw new Error(`Unsupported inline owner request: ${request.kind}`);
		default:
			return unreachableInlineRequest(request);
	}
}

function inlineOwner(accessor: DbAccessor): DbOwnerClient {
	const migrationControl = new MigrationControlBoundary(`inline-db-owner:${process.pid}`);
	const submit = <Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions): DbOwnerJobHandle<Result> => {
		const now = Date.now();
		const job: DbOwnerJob = {
			id: `isolated-test:${now}`,
			operation: options.operation,
			lane: options.lane,
			workloadClass: options.workloadClass ?? "foreground",
			enqueuedAt: now,
			deadlineAt: now + (options.commitDeadlineMs ?? options.deadlineMs),
			estimatedWorkUnits: options.estimatedWorkUnits ?? 1,
			cancellation: "pending",
			request,
		};
		return {
			job,
			result: executeInlineOwnerRequest(accessor, request, job.deadlineAt, job.lane) as Promise<Result>,
			cancel: () => undefined,
		};
	};
	return {
		start: async () => undefined,
		initialize: async () => ({ initialized: true, pendingVecBackfill: false }),
		retireWrites: () => {
			throw new Error("Inline accessors do not own a joined writer");
		},
		submit,
		setWriteBlocked: () => undefined,
		awaitResult: async <Result>(handle: DbOwnerJobHandle<Result>) => await handle.result,
		cancel: () => undefined,
		health: () => ({
			state: "ready",
			initialization: "ready",
			databaseReady: true,
			pid: null,
			generation: 0,
			queuedJobs: 0,
			foregroundQueuedJobs: 0,
			maintenanceQueuedJobs: 0,
			activeJobId: null,
			activeWorkloadClass: null,
			foregroundOldestAgeMs: null,
			maintenanceOldestAgeMs: null,
			lastError: null,
		}),
		close: async () => undefined,
		migrationControl: () => migrationControl,
	};
}

const clients = new Map<string, { owner: DbOwnerClient; identity: string }>();
const retiredClientClosures = new Map<string, Promise<void>>();
const closingOwners = new Map<string | undefined, Promise<void>>();
const lifetimes = new Map<string, AbortController>();
const closedAccessors = new WeakSet<DbAccessor>();

function assertOwnerAdmissionOpen(dbPath?: string): void {
	if (isDbAccessorClosing() || closingOwners.has(undefined) || closingOwners.has(dbPath)) {
		throw new DbOwnerClosedError();
	}
}

function dbOwnerLifetime(dbPath: string): AbortSignal {
	assertOwnerAdmissionOpen(dbPath);
	let lifetime = lifetimes.get(dbPath);
	if (lifetime === undefined) {
		lifetime = new AbortController();
		lifetimes.set(dbPath, lifetime);
	}
	return lifetime.signal;
}

function assertOwnerOpen(signal: AbortSignal): void {
	if (isDbAccessorClosing() || signal.aborted) throw new DbOwnerClosedError();
}

async function dbIdentity(dbPath: string): Promise<string> {
	try {
		const metadata = await stat(dbPath);
		return `${metadata.dev}:${metadata.ino}`;
	} catch {
		return dbPath;
	}
}

export async function registerDbOwnerClient(dbPath: string, owner: DbOwnerClient): Promise<void> {
	const signal = dbOwnerLifetime(dbPath);
	const identity = await dbIdentity(dbPath);
	assertOwnerOpen(signal);
	if (retiredClientClosures.has(dbPath)) throw new DbOwnerReplacingError();
	const current = clients.get(dbPath);
	if (current !== undefined && current.owner !== owner)
		throw new Error("A different DB owner is already registered for this workspace");
	clients.set(dbPath, { owner, identity });
}

async function resolveDbOwnerClient(
	dbPath: string,
	signal: AbortSignal,
	startup?: Pick<DbOwnerClientOptions, "workerPath" | "migrationControl" | "workerRole">,
): Promise<DbOwnerClient> {
	const prepare = async (owner: DbOwnerClient): Promise<DbOwnerClient> => {
		if (startup !== undefined) await owner.start();
		assertOwnerOpen(signal);
		return owner;
	};
	const identity = await dbIdentity(dbPath);
	assertOwnerOpen(signal);
	const retiredClosure = retiredClientClosures.get(dbPath);
	if (retiredClosure !== undefined) {
		if (startup === undefined) throw new DbOwnerReplacingError();
		await retiredClosure;
		assertOwnerOpen(signal);
	}
	const current = clients.get(dbPath);
	if (current !== undefined) {
		const health = current.owner.health();
		if (health.staleEpoch) return prepare(current.owner);
		if (current.identity === dbPath) current.identity = identity;
		if (startup === undefined) {
			if (current.identity !== identity) throw new DbOwnerDiedError("DB owner database was replaced");
			return prepare(current.owner);
		}
		if (
			current.identity === identity &&
			health.state !== "closed" &&
			health.state !== "dead" &&
			health.state !== "failed"
		)
			return prepare(current.owner);
		clients.delete(dbPath);
		await retireClient(dbPath, current.owner);
		assertOwnerOpen(signal);
	}
	const existing = clients.get(dbPath);
	if (existing !== undefined) return prepare(existing.owner);
	const owner = createDbOwnerClient({ dbPath, ...startup });
	clients.set(dbPath, { owner, identity });
	return prepare(owner);
}

export async function startDbOwnerWithRole(
	dbPath: string,
	workerRole: "generic" | "recall",
	options: Pick<DbOwnerClientOptions, "workerPath" | "migrationControl"> = {},
): Promise<DbOwnerClient> {
	const signal = dbOwnerLifetime(dbPath);
	return await resolveDbOwnerClient(dbPath, signal, { workerRole, ...options });
}
export async function startDbOwner(
	dbPath = resolveWorkspaceLayout(resolveSqliteAgentsDir()).database,
): Promise<DbOwnerClient> {
	return await startDbOwnerWithRole(dbPath, "generic");
}
export async function startDbRecallOwner(
	dbPath = resolveWorkspaceLayout(resolveSqliteAgentsDir()).database,
): Promise<DbOwnerClient> {
	return await startDbOwnerWithRole(dbPath, "recall");
}

async function getCurrentProcessOwner(): Promise<DbOwnerClient> {
	if (isolatedTestAccessor !== null) return inlineOwner(isolatedTestAccessor);
	const { getDbAccessor } = await import("./accessor");
	return inlineOwner(getDbAccessor());
}

function registeredOwnerError(): DbOwnerClosedError {
	return new DbOwnerClosedError("DB owner maintenance is no longer registered");
}

function registeredOwnerProxy(owner: DbOwnerClient): DbOwnerClient {
	const activeJobs = new Set<string>();
	const currentOwner = (): DbOwnerClient => {
		if (getDbOwnerMaintenance()?.owner !== owner) throw registeredOwnerError();
		return owner;
	};
	return {
		start: async (): Promise<void> => {
			const started = await withRegisteredDbOwnerMaintenance(async (maintenance) => {
				if (maintenance.owner !== owner) throw registeredOwnerError();
				await maintenance.owner.start();
				return true;
			});
			if (started === undefined) throw registeredOwnerError();
		},
		initialize: async (agentsDir?: string) => {
			const initialized = await withRegisteredDbOwnerMaintenance((maintenance) => {
				if (maintenance.owner !== owner) throw registeredOwnerError();
				return maintenance.owner.initialize(agentsDir);
			});
			if (initialized === undefined) throw registeredOwnerError();
			return initialized;
		},
		submit: <Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions): DbOwnerJobHandle<Result> => {
			const handle = submitRegisteredDbOwnerJob<Result>(owner, request, options);
			if (handle === null) throw registeredOwnerError();
			activeJobs.add(handle.job.id);
			const completion = handle.metrics ?? handle.result;
			const release = (): void => {
				activeJobs.delete(handle.job.id);
			};
			void completion.then(release, release);
			return handle;
		},
		retireWrites: () => currentOwner().retireWrites(),
		setWriteBlocked: (blocked: boolean): void => {
			currentOwner().setWriteBlocked(blocked);
		},
		awaitResult: async <Result>(handle: DbOwnerJobHandle<Result>, timeoutMs?: number): Promise<Result> => {
			if (!activeJobs.has(handle.job.id)) currentOwner();
			return await owner.awaitResult(handle, timeoutMs);
		},
		cancel: (jobId: string): void => {
			if (!activeJobs.has(jobId)) currentOwner();
			owner.cancel(jobId);
		},
		health: (): ReturnType<DbOwnerClient["health"]> => currentOwner().health(),
		authorityVersion: () => currentOwner().authorityVersion?.() ?? null,
		relabelState: () => currentOwner().relabelState?.() ?? null,
		migrationControl: () => currentOwner().migrationControl(),
		close: async (): Promise<void> => {
			const maintenance = getDbOwnerMaintenance();
			if (maintenance === null || maintenance.owner !== owner) throw registeredOwnerError();
			await closeRegisteredDbOwnerMaintenance();
		},
	};
}
export async function getDbOwner(dbPath?: string): Promise<DbOwnerClient> {
	if (process.env.SIGNET_DB_OWNER_WORKER === "1") return await getCurrentProcessOwner();
	assertOwnerAdmissionOpen(dbPath);
	if (isDbOwnerMaintenanceClosing()) throw new DbOwnerClosedError();
	const registered = getDbOwnerMaintenance()?.owner;
	if (registered !== undefined) return registeredOwnerProxy(registered);
	if (hasDbAccessor()) {
		const path = getDbAccessorPath();
		if (!clients.has(path) && !retiredClientClosures.has(path) && closedAccessors.has(getDbAccessor()))
			throw new DbOwnerClosedError();
		return await resolveDbOwnerClient(path, dbOwnerLifetime(path));
	}
	if (dbPath !== undefined && (clients.has(dbPath) || retiredClientClosures.has(dbPath))) {
		return await resolveDbOwnerClient(dbPath, dbOwnerLifetime(dbPath));
	}
	if (isolatedTestAccessor !== null) return inlineOwner(isolatedTestAccessor);
	throw new DbOwnerError("DB_OWNER_NOT_INITIALIZED", "DB owner is not initialized");
}
export async function getDbRecallOwner(dbPath?: string): Promise<DbOwnerClient> {
	return getDbOwner(dbPath);
}
export async function getDbOwnerForAccessor(accessor: DbAccessor): Promise<DbOwnerClient> {
	if (process.env.SIGNET_DB_OWNER_WORKER === "1") return inlineOwner(accessor);
	if (hasDbAccessor()) return await getDbOwner(getDbAccessorPath());
	registerDbOwnerIsolatedTestAccessor(accessor);
	return inlineOwner(accessor);
}

export const DB_OWNER_READ_DEADLINE_MS = 15_000;

export interface DbOwnerSqlOptions {
	readonly embeddingDeletes?: readonly string[];
	readonly embeddingProjection?: import("../../embeddings/vectors/projection").EmbeddingProjectionRequest;
	readonly operation: string;
	readonly lane?: "read" | "write" | "maintenance";
	readonly workloadClass?: DbOwnerWorkloadClass;
	readonly deadlineMs?: number;
	readonly estimatedWorkUnits?: number;
	readonly signal?: AbortSignal;
}

function submitOptions(options: DbOwnerSqlOptions): DbOwnerSubmitOptions {
	const workloadClass = /^(?:sources|maintenance|vacuum)\./.test(options.operation)
		? "maintenance"
		: options.workloadClass;
	return {
		operation: options.operation,
		lane: options.lane ?? "write",
		workloadClass,
		deadlineMs: options.deadlineMs ?? 5_000,
		estimatedWorkUnits: options.estimatedWorkUnits,
	};
}

export async function submitWithAdmission<Result>(
	owner: DbOwnerClient,
	request: Parameters<DbOwnerClient["submit"]>[0],
	options: DbOwnerSqlOptions,
): Promise<Result> {
	const signal = options.signal;
	const throwIfAborted = (): void => {
		if (!signal?.aborted) return;
		throw signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError");
	};
	throwIfAborted();
	const submit = submitOptions(options);
	const deadlineAt = Date.now() + submit.deadlineMs;
	for (;;) {
		try {
			throwIfAborted();
			const handle = owner.submit<Result>(request, submit);
			void handle.result.catch(() => {});
			const onAbort = (): void => handle.cancel();
			signal?.addEventListener("abort", onAbort, { once: true });
			try {
				return await owner.awaitResult(handle);
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
		} catch (error) {
			if (!(error instanceof DbOwnerAdmissionError) || error.code !== "DB_OWNER_QUEUE_FULL") throw error;
			throwIfAborted();
			const remainingMs = deadlineAt - Date.now();
			if (remainingMs <= 0) throw error;
			await new Promise<void>((resolve) => setTimeout(resolve, Math.min(25, remainingMs)));
		}
	}
}

export function dbOwnerRedactedQuery<Row = unknown>(
	statement: DbOwnerStatement,
	redactPointers: import("../../recall/scope/pointers").PointerRedaction,
	options: DbOwnerSqlOptions,
): Promise<Row>;
export async function dbOwnerRedactedQuery(
	statement: DbOwnerStatement,
	redactPointers: import("../../recall/scope/pointers").PointerRedaction,
	options: DbOwnerSqlOptions,
): Promise<unknown> {
	if (statement.result === "run") throw new Error("Pointer redaction requires a row result");
	return await submitQuery(await getDbOwner(), statement, options, redactPointers);
}

function submitQuery(
	owner: DbOwnerClient,
	statement: DbOwnerStatement,
	options: DbOwnerSqlOptions,
	redactPointers?: import("../../recall/scope/pointers").PointerRedaction,
): Promise<unknown> {
	return submitWithAdmission<unknown>(
		owner,
		{ kind: "query", statement, ...(redactPointers === undefined ? {} : { redactPointers }) },
		{ ...options, lane: options.lane ?? "read" },
	);
}

function authorityStamp(owner: DbOwnerClient): string | null {
	const health = owner.health();
	const version = owner.authorityVersion?.();
	return health.state === "ready" && version
		? JSON.stringify([getDbAccessorPath(), health.pid, health.generation, version])
		: null;
}
export async function dbOwnerSessionLimits(
	sessionId: string,
	validUntil: (value: unknown) => string | null,
): Promise<unknown> {
	const owner = await getDbOwner();
	return await cachedAuthority(
		JSON.stringify(["session_limits", sessionId]),
		() => authorityStamp(owner),
		async () => {
			const value = await submitWithAdmission<unknown>(
				owner,
				{ kind: "session_limits", sessionId, now: new Date().toISOString() },
				{ operation: "organization.session-limits", lane: "read" },
			);
			return { value, validUntil: validUntil(value) };
		},
	);
}
export function dbOwnerQuery<Row = unknown>(statement: DbOwnerStatement, options: DbOwnerSqlOptions): Promise<Row>;
export async function dbOwnerQuery(statement: DbOwnerStatement, options: DbOwnerSqlOptions): Promise<unknown> {
	const owner = await getDbOwner();
	return await cachedAuthorityQuery(
		statement,
		() => authorityStamp(owner),
		() => submitQuery(owner, statement, options),
	);
}

export async function dbOwnerCaptureTransition(
	owner: DbOwnerClient,
	input: Exclude<
		import("../../transcripts/capture/owner").CaptureTransitionInput,
		| import("../../transcripts/capture/owner").LiveTurnPlanInput
		| import("../../transcripts/capture/owner").WaitingLiveTurnsInput
	>,
	options: DbOwnerSqlOptions,
): Promise<number> {
	if (input.action === "settle") {
		const deadlineMs = options.deadlineMs ?? 5_000;
		const result = await submitWithAdmission<import("@signet/core-binding").DomainProgress>(
			owner,
			{
				kind: "domain",
				ownerKind: "transcript_capture_transition",
				command: {
					op: "capture.settleUpload",
					payload: {
						requestId: crypto.randomUUID(),
						now: new Date().toISOString(),
						deadlineMs,
						actor: { kind: "scheduler" },
						target: { kind: "workspace" },
						input: {
							page: { limit: 16, cursor: null },
							...(input.idleBefore === undefined ? {} : { idleBefore: input.idleBefore }),
						},
					},
				},
			},
			{ ...options, deadlineMs, lane: "write", estimatedWorkUnits: 4096 },
		);
		return result.changed;
	}
	return submitWithAdmission(
		owner,
		{ kind: "transcript_capture_transition", input },
		{ ...options, lane: "write", estimatedWorkUnits: 4096 },
	);
}
export async function dbOwnerWaitingLiveTurns(
	owner: DbOwnerClient,
	input: import("../../transcripts/capture/owner").WaitingLiveTurnsInput,
	options: DbOwnerSqlOptions,
): Promise<readonly import("../../transcripts/capture/owner").WaitingLiveTurns[]> {
	return submitWithAdmission(
		owner,
		{ kind: "transcript_capture_transition", input },
		{ ...options, lane: "write", estimatedWorkUnits: 4096 },
	);
}

export async function dbOwnerPlanLiveTurn(
	owner: DbOwnerClient,
	input: import("../../transcripts/capture/owner").LiveTurnPlanInput,
	options: DbOwnerSqlOptions,
): Promise<import("../../transcripts/capture/owner").LiveTurnPlan> {
	return submitWithAdmission(
		owner,
		{ kind: "transcript_capture_transition", input },
		{ ...options, lane: "write", estimatedWorkUnits: 4096 },
	);
}
export async function dbOwnerEnqueueTranscriptCapture(
	owner: DbOwnerClient,
	input: CaptureEnqueueInput,
	options: DbOwnerSqlOptions,
): Promise<string | null> {
	return submitWithAdmission(
		owner,
		{ kind: "transcript_capture_enqueue", input },
		{ ...options, lane: "write", workloadClass: "foreground", estimatedWorkUnits: 1 },
	);
}
export async function dbOwnerTranscriptOperation<Result>(
	owner: DbOwnerClient,
	request: Extract<
		DbOwnerRequest,
		{ readonly kind: "session_transcript_delete" | "session_transcript_capture" | "session_transcript_lifecycle" }
	>,
	options: DbOwnerSqlOptions,
): Promise<Result> {
	const admission = { ...options, lane: "write" } as const;
	if (request.kind !== "session_transcript_delete") return await submitWithAdmission<Result>(owner, request, admission);
	const { computeStoredFence } = await import("../../transcripts/content/client");
	for (;;) {
		const result = await submitWithAdmission<
			Result & { rowPrefix?: import("../../transcripts/store/session-transcripts").DeletionPrefixHead }
		>(owner, request, admission);
		if (!result.rowPrefix) return result;
		const { key, generation, revision, harness, count, hash, bytes } = result.rowPrefix;
		await computeStoredFence(
			{ op: "deletion-fence", harness, count, hash },
			bytes,
			async (message) => {
				if (message.kind !== "fence") throw new Error("Expected a transcript fence step");
				const prefixStep = { key, generation, revision, ...message.step };
				const page = await submitWithAdmission<
					import("../../transcripts/store/session-transcripts").DeletionPrefixPage | null
				>(owner, { ...request, prefixStep }, admission);
				return page ?? undefined;
			},
			options.signal ?? new AbortController().signal,
		);
	}
}

export async function dbOwnerReadTranscript(
	owner: DbOwnerClient,
	input: import("../../transcripts/store/transcript-reader").TranscriptReadRequest,
	options: DbOwnerSqlOptions,
): Promise<ReturnType<typeof import("../../transcripts/store/transcript-reader").executeTranscriptRead>> {
	return await submitWithAdmission(owner, { kind: "transcript_read", input }, { ...options, lane: "read" });
}

export async function dbOwnerTurnCaptureStage(
	owner: DbOwnerClient,
	input: import("../../transcripts/capture/owner").TurnCaptureStageInput,
	options: DbOwnerSqlOptions,
): Promise<ReturnType<typeof import("../../transcripts/capture/owner").transitionTurnCaptureStageInTx>> {
	return submitWithAdmission(owner, { kind: "transcript_turn_stage", input }, { ...options, lane: "write" });
}

export async function dbOwnerCleanTurnRows(
	owner: DbOwnerClient,
	after: import("../../transcripts/store/turn-rows").TurnCleanupCursor | null,
	converting: import("../../transcripts/store/turn-rows").TurnCleanupCursor | null = null,
): Promise<ReturnType<typeof import("../../transcripts/store/turn-rows").cleanTurnRowsBatch>> {
	return submitWithAdmission(
		owner,
		{ kind: "transcript_turn_cleanup", after, open: [...openTurnWrites, ...(converting ? [converting] : [])] },
		{
			operation: "transcripts.turn-cleanup",
			lane: "maintenance",
		},
	);
}

export async function dbOwnerForgetDeletedWords(owner: DbOwnerClient, from: number): Promise<number | null> {
	return submitWithAdmission(
		owner,
		{ kind: "transcript_index_merge", from },
		{ operation: "transcripts.index-merge", lane: "maintenance" },
	);
}

export async function dbOwnerConvertTranscript(
	owner: DbOwnerClient,
	input: import("../../transcripts/store/turn-conversion-owner").ConversionRequest,
	options: Pick<DbOwnerSqlOptions, "deadlineMs" | "signal">,
): Promise<import("../../transcripts/store/turn-conversion-owner").ConversionReply> {
	return submitWithAdmission(
		owner,
		{ kind: "transcript_conversion", input },
		input.op === "backlog"
			? { ...options, operation: "diagnostics.transcript-conversion", lane: "read" }
			: { ...options, operation: `maintenance.transcript-conversion.${input.op}`, lane: "maintenance" },
	);
}

export async function dbOwnerWriteSessionTranscript(
	owner: DbOwnerClient,
	input: SessionTranscriptWriteInput,
	options: DbOwnerSqlOptions,
): Promise<ReturnType<typeof writeSessionTranscriptRow>> {
	return await submitWithAdmission(
		owner,
		{ kind: "session_transcript_write", input },
		{ ...options, lane: "write", workloadClass: "foreground", estimatedWorkUnits: 1 },
	);
}

export async function dbOwnerBatch(
	statements: readonly DbOwnerStatement[],
	options: DbOwnerSqlOptions,
): Promise<readonly unknown[]> {
	const owner = await getDbOwner();
	return await submitWithAdmission<readonly unknown[]>(
		owner,
		{
			kind: "batch",
			statements,
			embeddingDeletes: options.embeddingDeletes,
			embeddingProjection: options.embeddingProjection,
		},
		options,
	);
}

export async function dbOwnerVacuumConversion(
	owner: DbOwnerClient,
	options: { readonly deadlineMs?: number } = {},
): Promise<{ readonly converted: boolean }> {
	return await submitWithAdmission<{ readonly converted: boolean }>(
		owner,
		{ kind: "vacuum_conversion" },
		{
			operation: "vacuum.conversion",
			lane: "maintenance",
			deadlineMs: options.deadlineMs ?? 15 * 60_000,
			estimatedWorkUnits: 1,
		},
	);
}

export async function dbOwnerIncrementalVacuum(
	owner: DbOwnerClient,
	pages: number,
	options: { readonly deadlineMs?: number } = {},
): Promise<number> {
	const boundedPages = Math.max(1, Math.min(10_000, Math.trunc(pages)));
	return await submitWithAdmission<number>(
		owner,
		{ kind: "incremental_vacuum", pages: boundedPages },
		{
			operation: "vacuum.incremental",
			lane: "maintenance",
			deadlineMs: options.deadlineMs ?? 60_000,
			estimatedWorkUnits: boundedPages,
		},
	);
}
export async function dbOwnerTransaction(
	statements: readonly DbOwnerStatement[],
	options: DbOwnerSqlOptions,
): Promise<readonly unknown[]> {
	const owner = await getDbOwner();
	return await submitWithAdmission<readonly unknown[]>(
		owner,
		{ kind: "transaction", transaction: { statements } },
		{
			...options,
			lane: options.lane ?? "write",
		},
	);
}

export async function dbOwnerSourceSnapshotImport(
	input: DbOwnerSourceSnapshotImport,
	options: DbOwnerSqlOptions,
): Promise<{ readonly imported: number }> {
	const owner = await getDbOwner();
	return await submitWithAdmission<{ readonly imported: number }>(
		owner,
		{ kind: "source_snapshot_import", input },
		{ ...options, lane: options.lane ?? "write" },
	);
}

export async function dbOwnerTranscriptBulkCommit(
	input: DbOwnerTranscriptBulkCommit,
	options: DbOwnerSqlOptions,
): Promise<readonly unknown[]> {
	const owner = await getDbOwner();
	return await submitWithAdmission(
		owner,
		{ kind: "transcript_bulk_commit", input },
		{
			...options,
			lane: options.lane ?? "write",
			estimatedWorkUnits: options.estimatedWorkUnits ?? input.commits.length,
		},
	);
}
export async function dbOwnerSourcePurge(
	input: DbOwnerSourcePurge,
	options: DbOwnerSqlOptions,
): Promise<ReturnType<typeof purgeSourceBatchInTx>> {
	const owner = await getDbOwner();
	return await submitWithAdmission<ReturnType<typeof purgeSourceBatchInTx>>(
		owner,
		{ kind: "source_purge", input },
		{ ...options, lane: options.lane ?? "write" },
	);
}

export async function dbOwnerMarkImportedSourceUnsupported(
	input: MarkImportedSourceUnsupportedInput,
): Promise<MarkImportedSourceUnsupportedResult> {
	return await submitWithAdmission(
		await getDbOwner(),
		{ kind: "source_purge", input: { ...input, imported: true } },
		{ operation: "sources.import.markUnsupported", lane: "write" },
	);
}

export async function dbOwnerDiagnosticSchema(
	scope?: import("../../recall/scope/read-scope").ReadScope,
	accessor?: DbAccessor,
): Promise<import("../../telemetry/diagnostics/diagnostics").DatabaseSchemaResponse> {
	return submitWithAdmission(
		accessor ? await getDbOwnerForAccessor(accessor) : await getDbOwner(),
		{ kind: "diagnostics_schema", scope },
		{ operation: "diagnostics.schema", lane: "read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
	);
}
export async function dbOwnerDiagnosticSample(
	table: string,
	limit: number,
	offset: number,
	scope?: import("../../recall/scope/read-scope").ReadScope,
	accessor?: DbAccessor,
): ReturnType<typeof import("../../telemetry/diagnostics/diagnostics").readTableSampleAsync> {
	return submitWithAdmission(
		accessor ? await getDbOwnerForAccessor(accessor) : await getDbOwner(),
		{ kind: "diagnostics_sample", scope, table, limit, offset },
		{ operation: "diagnostics.sample", lane: "read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
	);
}
export async function dbOwnerSearchTelemetry(
	query: import("../../telemetry/search/memory-search").MemorySearchTelemetryQuery,
	accessor?: DbAccessor,
): ReturnType<typeof import("../../telemetry/diagnostics/diagnostics").readScopedSearchTelemetry> {
	return submitWithAdmission(
		accessor ? await getDbOwnerForAccessor(accessor) : await getDbOwner(),
		{ kind: "search_telemetry_read", query },
		{ operation: "telemetry.memory-search.read", lane: "read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
	);
}
export async function dbOwnerSearchTelemetryExportPage(
	query: import("../../telemetry/search/memory-search").MemorySearchTelemetryQuery,
	cursor?: import("../../telemetry/search/memory-search").MemorySearchTelemetryCursor,
	accessor?: DbAccessor,
): ReturnType<typeof import("../../telemetry/diagnostics/diagnostics").readSearchTelemetryExportPage> {
	return submitWithAdmission(
		accessor ? await getDbOwnerForAccessor(accessor) : await getDbOwner(),
		{ kind: "search_telemetry_export_page", query, cursor },
		{ operation: "telemetry.memory-search.export-page", lane: "read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
	);
}

export async function dbOwnerQueueDiagnostics(
	scope: import("../../recall/scope/read-scope").ReadScope,
	accessor?: DbAccessor,
): Promise<import("../../telemetry/diagnostics/queue").QueueDiagnosticsSnapshot> {
	return submitWithAdmission(
		accessor ? await getDbOwnerForAccessor(accessor) : await getDbOwner(),
		{ kind: "queue_diagnostics_read", scope },
		{ operation: "diagnostics.queue.read", lane: "read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
	);
}
export async function dbOwnerReflectionList(
	scope: import("../../recall/scope/read-scope").ReadScope,
	input: import("../../workers/reflection-owner").ReflectionListInput,
): Promise<readonly import("../../workers/reflection-owner").ReflectionRow[]> {
	return submitWithAdmission(
		await getDbOwner(),
		{ kind: "reflection_list", scope, input },
		{ operation: "reflection.list", lane: "read", deadlineMs: 3000 },
	);
}
export async function dbOwnerReflectionGet(
	scope: import("../../recall/scope/read-scope").ReadScope,
	id: string,
): Promise<import("../../workers/reflection-owner").ReflectionRow | null> {
	return submitWithAdmission(
		await getDbOwner(),
		{ kind: "reflection_get", scope, id },
		{ operation: "reflection.get", lane: "read", deadlineMs: 3000 },
	);
}
export async function dbOwnerOrganizationPurgePlan(
	userId: string,
	scope: import("../../recall/scope/read-scope").ReadScope,
	classificationId?: string,
): Promise<Record<string, number>> {
	return submitWithAdmission(
		await getDbOwner(),
		{ kind: "organization_purge_plan", userId, scope, classificationId },
		{ operation: "organization.purge-plan", lane: "read", deadlineMs: 15_000 },
	);
}
export async function dbOwnerOrganizationPurge(
	header: DomainWriteHeader,
	input: PurgeAuthoredMemoryPagePayload,
): Promise<AuthoredPurgeProgress> {
	return submitWithAdmission(
		await getDbOwner(),
		{ kind: "organization_memory_purge", header, input },
		{ operation: "organization.purge-memory", lane: "write", deadlineMs: header.deadlineMs },
	);
}
export async function dbOwnerSourceArtifactUpsert(
	input: DbOwnerSourceArtifactUpsert,
	options: DbOwnerSqlOptions,
): Promise<{ readonly upserted: number }> {
	const owner = await getDbOwner();
	return await submitWithAdmission<{ readonly upserted: number }>(
		owner,
		{ kind: "source_artifact_upsert", input },
		{ ...options, lane: options.lane ?? "write" },
	);
}

export async function dbOwnerSourceArtifactUpsertBatch(
	input: readonly DbOwnerSourceArtifactUpsert[],
	options: DbOwnerSqlOptions,
): Promise<{ readonly upserted: number }> {
	const owner = await getDbOwner();
	return await submitWithAdmission<{ readonly upserted: number }>(
		owner,
		{ kind: "source_artifact_upsert_batch", input },
		{ ...options, lane: options.lane ?? "write", estimatedWorkUnits: options.estimatedWorkUnits ?? input.length },
	);
}

export async function dbOwnerSourceGraphIndex(
	input: DbOwnerSourceGraphIndex,
	options: DbOwnerSqlOptions,
): Promise<unknown> {
	const owner = await getDbOwner();
	return await submitWithAdmission<unknown>(
		owner,
		{ kind: "source_graph_index", input },
		{ ...options, lane: options.lane ?? "write" },
	);
}

export async function dbOwnerSourceGraphFilePurge(
	input: DbOwnerSourceGraphFilePurge,
	options: DbOwnerSqlOptions,
): Promise<unknown> {
	const owner = await getDbOwner();
	return await submitWithAdmission<unknown>(
		owner,
		{ kind: "source_graph_file_purge", input },
		{ ...options, lane: options.lane ?? "write" },
	);
}

export async function dbOwnerSourceGraphPurge(
	input: DbOwnerSourceGraphPurge,
	options: DbOwnerSqlOptions,
): Promise<unknown> {
	const owner = await getDbOwner();
	return await submitWithAdmission<unknown>(
		owner,
		{ kind: "source_graph_purge", input },
		{ ...options, lane: options.lane ?? "write" },
	);
}

export async function dbOwnerSourceArtifactIndex(
	input: DbOwnerSourceArtifactIndex,
	options: DbOwnerSqlOptions,
): Promise<unknown> {
	const owner = await getDbOwner();
	return await submitWithAdmission<unknown>(
		owner,
		{ kind: "source_artifact_index", input },
		{ ...options, lane: options.lane ?? "write" },
	);
}

export async function dbOwnerSourceNativeMemoryIndex(
	input: DbOwnerNativeMemoryIndex,
	options: DbOwnerSqlOptions,
): Promise<{
	readonly artifactChanged: boolean;
	readonly graphIndexed: boolean;
	readonly embeddingProviderUnavailable: boolean;
}> {
	const owner = await getDbOwner();
	return await submitWithAdmission<{
		readonly artifactChanged: boolean;
		readonly graphIndexed: boolean;
		readonly embeddingProviderUnavailable: boolean;
	}>(owner, { kind: "source_native_memory_index", input }, { ...options, lane: options.lane ?? "write" });
}

export async function dbOwnerSourceArtifactPurge(
	input: DbOwnerSourceArtifactPurge,
	options: DbOwnerSqlOptions,
): Promise<unknown> {
	const owner = await getDbOwner();
	return await submitWithAdmission<unknown>(
		owner,
		{ kind: "source_artifact_purge", input },
		{ ...options, lane: options.lane ?? "write" },
	);
}

export function ownerStatement(
	sql: string,
	params: readonly DbOwnerParameter[] = [],
	result: "all" | "get" | "run" = "run",
): DbOwnerStatement {
	return { sql, params, result };
}

function retireClient(dbPath: string, owner: DbOwnerClient): Promise<void> {
	const closing = owner.close().finally(() => {
		if (retiredClientClosures.get(dbPath) === closing) retiredClientClosures.delete(dbPath);
	});
	retiredClientClosures.set(dbPath, closing);
	return closing;
}

export function closeDbOwner(dbPath?: string): Promise<void> {
	const current = closingOwners.get(dbPath);
	if (current !== undefined) return current;
	if (hasDbAccessor() && (dbPath === undefined || getDbAccessorPath() === dbPath)) closedAccessors.add(getDbAccessor());
	if (dbPath === undefined) isolatedTestAccessor = null;
	const paths = dbPath === undefined ? new Set([...lifetimes.keys(), ...retiredClientClosures.keys()]) : [dbPath];
	const closing: Promise<void>[] = [];
	for (const path of paths) {
		lifetimes.get(path)?.abort();
		lifetimes.delete(path);
		const entry = clients.get(path);
		clients.delete(path);
		const pending = entry === undefined ? retiredClientClosures.get(path) : retireClient(path, entry.owner);
		if (pending !== undefined) closing.push(pending);
	}
	const completion = Promise.all(closing)
		.then(() => undefined)
		.finally(() => closingOwners.delete(dbPath));
	closingOwners.set(dbPath, completion);
	return completion;
}

registerDbAccessorCloseParticipant({
	name: "db-owner",
	order: 100,
	close: closeDbOwner,
});

export async function dbOwnerSourceEvidenceEligibility(
	input: DbOwnerSourceEvidenceEligibility,
	options: DbOwnerSqlOptions,
): Promise<boolean> {
	const owner = await getDbOwner();
	return await submitWithAdmission<boolean>(
		owner,
		{ kind: "source_evidence_eligibility", input },
		{ ...options, lane: "read" },
	);
}

export async function dbOwnerDreamingEvidenceCoverage(
	owner: DbOwnerClient,
	input: DbOwnerDreamingEvidenceCoverage,
	options: DbOwnerSqlOptions,
): Promise<DbOwnerDreamingEvidenceCoverageResult> {
	return await submitWithAdmission<DbOwnerDreamingEvidenceCoverageResult>(
		owner,
		{ kind: "dreaming_evidence_coverage", input },
		{ ...options, lane: "read" },
	);
}

export async function dbOwnerSessionFinalizerAuthor(
	accessor: DbAccessor,
	agentId: string,
	sessionKey: string,
): Promise<import("../../auth/audit-owner").WriteAuthor> {
	return await submitWithAdmission(
		await getDbOwnerForAccessor(accessor),
		{ kind: "session_finalizer_author", agentId, sessionKey },
		{ operation: "session.finalizer.author", lane: "read", deadlineMs: 5000, estimatedWorkUnits: 1 },
	);
}
export async function dbOwnerCheckpoint(
	accessor: DbAccessor,
	input: import("../../sessions/checkpoints").WriteCheckpointParams,
	maxPerSession: number,
): Promise<void> {
	await submitWithAdmission(
		await getDbOwnerForAccessor(accessor),
		{ kind: "session_checkpoint_write", input, maxPerSession },
		{
			operation: "sessions.checkpoint.write",
			lane: "write",
			workloadClass: "foreground",
			deadlineMs: 5000,
			estimatedWorkUnits: 1,
		},
	);
}
