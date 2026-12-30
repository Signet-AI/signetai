import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { join } from "node:path";
import { attemptAsync, resolveWorkspaceLayout } from "@signet/core";
import type { DbAccessor } from "../../db/owner/accessor";
import type { ReadScope } from "../../recall/scope/read-scope";
import { runWriteTxAsync } from "../../db/owner/accessor";
import { DbOwnerCancelledError, DbOwnerDeadlineError } from "../../db/owner/client";
import {
	dbOwnerEnqueueTranscriptCapture,
	dbOwnerCaptureTransition,
	dbOwnerCleanTurnRows,
	getDbOwnerForAccessor,
} from "../../db/owner/runtime";
import { readHookUploadTranscript, type HookUploadScope } from "./hook-uploads";
import { recordSkillsFromContent } from "./skill-transcript-scan";
export { TranscriptCaptureBacklogFullError } from "./owner";
import {
	type CaptureAuthor,
	CRASH_MARKER_SQL,
	LIVE_INDEX_IDENTITY_PREFIX,
	LIVE_INDEX_RANGE_SQL,
	LIVE_TURN_DROP_REASONS,
	LIVE_TURNS_RANGE_SQL,
} from "./owner";
import { logger } from "../../runtime/logging/logger";
import { TranscriptCapturePressureError } from "./queue";
import { isNoiseSession } from "../../sessions/noise";
import { awaitPressureClear, isSystemPressureHigh } from "../../telemetry/pressure/system-pressure";
import { getStoredSessionTranscriptInfoAsync } from "../store/session-transcripts";
import { computeContent } from "../content/client";
import type { CanonicalSnapshot } from "../content/compute";
import type { TranscriptSkillScan, TranscriptSourceRead } from "../content/compute";
import { ClientTranscriptRefusedError, isPermanentTranscriptRefusal, statClientTranscriptFile } from "./client-file";
import { indexCanonicalTranscriptJsonl } from "../../sources/lifecycle/memory-lineage";
import { pruneTranscriptAudit } from "../store/audit";
import {
	TranscriptCapturePendingError,
	captureTranscriptOwned,
	commitSnapshotRows,
	transcriptStorage,
} from "../store/lifecycle";
import { writeCanonicalTranscriptFromSnapshot } from "./capture";
import {
	TranscriptLockTimeoutError,
	canonicalTranscriptRelativePath,
	withTranscriptFileLock,
	type TranscriptSourceFormat,
} from "../store/jsonl";

export type TranscriptCaptureJobStatus =
	| "pending"
	| "processing"
	| "completed"
	| "failed"
	| "dead"
	| "quarantined"
	| "deferred"
	| "dropped";

export interface TranscriptCaptureJobInput {
	readonly agentId: string;
	readonly harness: string;
	readonly sessionKey: string | null;
	readonly sessionId: string;
	readonly project: string | null;
	readonly transcript: string;
	readonly rawTranscript?: string | null;
	readonly transcriptPath?: string | null;
	readonly basePath: string;
	readonly workspaceRoots: readonly string[];
	readonly capturedAt: string;
	readonly endedAt: string | null;
	readonly maxAttempts?: number;
	readonly upload?: HookUploadScope;
	readonly expectedSourceSha256?: string;
	readonly uploadBytes?: number;
}

interface TranscriptCaptureJobRow {
	readonly id: string;
	readonly agentId: string;
	readonly harness: string;
	readonly sessionKey: string | null;
	readonly sessionId: string;
	readonly project: string | null;
	readonly transcript: string;
	readonly rawTranscript: string;
	readonly transcriptPath: string | null;
	readonly sourceIdentity: string | null;
	readonly sourceSha256: string | null;
	readonly sourceSizeBytes: number | null;
	readonly sourceMtimeMs: number | null;
	readonly capturedAt: string;
	readonly endedAt: string | null;
	readonly attempts: number;
	readonly maxAttempts: number;
	readonly previouslyCompleted: boolean;
	readonly lifecycleToken: string;
}

type ResolvedText =
	| { readonly raw: string }
	| { readonly sourceEvidence: string | null; readonly skills: TranscriptSkillScan };

type ResolvedTranscript = ResolvedText & {
	readonly snapshot: string;
	readonly empty: boolean;
	readonly sourceFormat: TranscriptSourceFormat;
	readonly sourceSha256: string;
	readonly sourceSizeBytes: number | null;
	readonly sourceMtimeMs: number | null;
	readonly sessionCompleted: boolean;
	readonly fromStoredContent: boolean;
};

interface TranscriptCaptureResult {
	readonly auditPath: string | null;
	readonly sourceFormat: string | null;
	readonly sourceSha256: string;
	readonly sourceSizeBytes: number | null;
	readonly sourceMtimeMs: number | null;
	readonly supersedesLiveIndex?: boolean;
}

class CanonicalTranscriptMismatchError extends Error {
	readonly name = "CanonicalTranscriptMismatchError";
}

export interface TranscriptCaptureWorkerHandle {
	stop(): Promise<void>;
	nudge(): void;
	wakeIn(delayMs: number): void;
	readonly running: boolean;
}

const activeCaptureWorkers = new WeakMap<DbAccessor, TranscriptCaptureWorkerHandle>();
const liveCapture = z.object({
	schema: z.literal("signet.live-turns.v1"),
	author: z.object({ userId: z.string().nullable(), credential: z.string().min(1) }),
	dropped: z.enum(LIVE_TURN_DROP_REASONS).optional(),
	turns: z
		.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string() }))
		.min(1)
		.max(2),
});

export interface TranscriptCaptureStatusSummary {
	readonly pending: number;
	readonly processing: number;
	readonly completed: number;
	readonly failed: number;
	readonly dead: number;
	readonly oldestPendingAt: string | null;
	readonly lastError: string | null;
}

export interface TranscriptCaptureJobReceipt {
	readonly id: string;
	readonly status: TranscriptCaptureJobStatus;
	readonly error: string | null;
}
const DEFAULT_MAX_ATTEMPTS = 5;
const POLL_INTERVAL_MS = 30_000;
const FAILURE_SETTLE_RETRY_MS = 1_000;
const MAX_JOBS_PER_DRAIN_TICK = 5;
const CONTENTION_RETRY_MIN_MS = 250;
const CONTENTION_RETRY_MAX_MS = 30_000;
const SESSION_BARRIER_MS = 2_000;
const SESSION_BARRIER_FINAL_CHECK_MS = 250;
export const LIVE_INDEX_IDLE_MS = 2_000;
export const LIVE_INDEX_UNANSWERED_MS = 30_000;
export const LIVE_INDEX_MAX_WAIT_MS = 60_000;

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function nowIso(): string {
	return new Date().toISOString();
}

function scalarString(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function scalarNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function normalizeMaxAttempts(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_ATTEMPTS;
	return Math.max(1, Math.min(20, Math.trunc(value)));
}

function sha256(value: string | Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
}

function sourceLockPath(basePath: string, agentId: string, sourceIdentity: string): string {
	const token = sha256(`${agentId}\0${sourceIdentity}`).slice(0, 32);
	return join(resolveWorkspaceLayout(basePath).runtime, "locks", `transcript-capture-${token}`);
}

function sourceIdentityFor(input: TranscriptCaptureJobInput, sourcePath: string | null): string {
	if (sourcePath) return `file:${input.harness.trim().toLowerCase()}:${sourcePath}`;
	if (input.sessionKey?.trim()) return `session:${input.sessionKey.trim()}`;
	return `inline:${input.sessionId.trim()}`;
}

export function transcriptCaptureJobId(input: TranscriptCaptureJobInput): string {
	const sourceIdentity = sourceIdentityFor(input, input.transcriptPath?.trim() || null);
	return `tcj_${sha256(`${input.agentId}\0${sourceIdentity}`).slice(0, 32)}`;
}

interface SourceMetadata {
	readonly path: string;
	readonly sizeBytes: number;
	readonly mtimeMs: number;
}

function fallsBackToStoredTranscript(error: unknown): boolean {
	return (
		error instanceof ClientTranscriptRefusedError && (error.code === "missing" || isPermanentTranscriptRefusal(error))
	);
}

async function statSource(path: string, workspaceRoots: readonly string[]): Promise<SourceMetadata> {
	const file = await statClientTranscriptFile(path, { agentsDir: workspaceRoots, admitOversizeLine: true });
	return { path: file.realPath, sizeBytes: file.sizeBytes, mtimeMs: file.mtimeMs };
}

export async function enqueueTranscriptCaptureJob(
	dbAccessor: DbAccessor,
	input: TranscriptCaptureJobInput,
	signal?: AbortSignal,
): Promise<string | null> {
	const rawTranscript = input.rawTranscript ?? null;
	let source: SourceMetadata | null = null;
	if (input.upload) {
		if (!input.expectedSourceSha256 || input.uploadBytes === undefined)
			throw new Error("Missing staged transcript metadata");
		source = { path: `signet-upload:${input.upload.fileId}`, sizeBytes: input.uploadBytes, mtimeMs: 0 };
	} else if (input.transcriptPath?.trim()) {
		try {
			source = await statSource(input.transcriptPath, input.workspaceRoots);
		} catch (error) {
			const sessionKey = input.sessionKey?.trim();
			if (!sessionKey || !fallsBackToStoredTranscript(error)) throw error;
			logger.warn("transcripts", "Transcript file unavailable; using stored transcript", {
				sessionKey,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	const given = input.transcript.trim() ? input.transcript : rawTranscript?.trim() ? rawTranscript : "";
	const stored =
		!source && !given && input.sessionKey?.trim()
			? await getStoredSessionTranscriptInfoAsync(input.sessionKey.trim(), input.agentId, dbAccessor, signal)
			: undefined;
	const inlineTranscript = given || (stored?.content ?? "");
	const sourceIdentity = sourceIdentityFor(input, input.upload ? null : (source?.path ?? null));
	const sourceSha256 = source ? (input.expectedSourceSha256 ?? null) : sha256(inlineTranscript);
	if (!source && inlineTranscript.trim().length === 0) return null;
	const id = transcriptCaptureJobId({ ...input, transcriptPath: input.upload ? null : (source?.path ?? null) });
	const createdAt = nowIso();
	const maxAttempts = normalizeMaxAttempts(input.maxAttempts);
	const lockPath = sourceLockPath(input.basePath, input.agentId, sourceIdentity);
	const submit = async () => {
		const { prepareHookSnapshotComparison, cleanupRejectedHookSnapshot } = await import("./hook-uploads");
		const comparison = input.upload ? await prepareHookSnapshotComparison(input.upload, signal) : null;
		const owner = await getDbOwnerForAccessor(dbAccessor);
		try {
			return await dbOwnerEnqueueTranscriptCapture(
				owner,
				{
					input,
					source,
					sourceIdentity,
					sourceSha256,
					id,
					createdAt,
					maxAttempts,
					comparison,
				},
				{
					operation: "transcript-capture.enqueue",
					signal,
				},
			);
		} catch (error) {
			if (input.upload) await cleanupRejectedHookSnapshot(input.upload);
			throw error;
		}
	};
	const result = await (input.upload ? submit() : withTranscriptFileLock(lockPath, submit));
	activeCaptureWorkers.get(dbAccessor)?.nudge();
	return result;
}

const contendedJobs = new WeakMap<DbAccessor, Map<string, { until: number; delayMs: number }>>();
function contendedFor(dbAccessor: DbAccessor): Map<string, { until: number; delayMs: number }> {
	const existing = contendedJobs.get(dbAccessor);
	if (existing) return existing;
	const created = new Map<string, { until: number; delayMs: number }>();
	contendedJobs.set(dbAccessor, created);
	return created;
}
function deferContendedJob(dbAccessor: DbAccessor, jobId: string): void {
	const contended = contendedFor(dbAccessor);
	const previous = contended.get(jobId);
	const delayMs = previous ? Math.min(previous.delayMs * 2, CONTENTION_RETRY_MAX_MS) : CONTENTION_RETRY_MIN_MS;
	contended.set(jobId, { until: Date.now() + delayMs, delayMs });
}
function backedOffJobIds(dbAccessor: DbAccessor): string[] {
	const contended = contendedJobs.get(dbAccessor);
	if (!contended) return [];
	const now = Date.now();
	const waiting: string[] = [];
	for (const [id, entry] of contended) {
		if (entry.until > now) waiting.push(id);
		else if (now - entry.until > CONTENTION_RETRY_MAX_MS) contended.delete(id);
	}
	return waiting;
}
function nextContentionRetryMs(dbAccessor: DbAccessor): number | null {
	const now = Date.now();
	let next: number | null = null;
	for (const entry of contendedJobs.get(dbAccessor)?.values() ?? []) {
		if (entry.until > now) next = Math.min(next ?? Number.POSITIVE_INFINITY, entry.until - now);
	}
	return next;
}
function lockContended(error: unknown): boolean {
	return error instanceof TranscriptCapturePendingError || error instanceof TranscriptLockTimeoutError;
}

const deferredLiveIndexes = new WeakMap<DbAccessor, number>();
function nextLiveIndexMs(dbAccessor: DbAccessor): number | null {
	const due = deferredLiveIndexes.get(dbAccessor);
	return due === undefined ? null : Math.max(0, due - Date.now());
}

async function leaseJob(dbAccessor: DbAccessor, backedOff: readonly string[]): Promise<TranscriptCaptureJobRow | null> {
	let leased: TranscriptCaptureJobRow | null = null;
	deferredLiveIndexes.delete(dbAccessor);
	await dbOwnerCaptureTransition(
		await getDbOwnerForAccessor(dbAccessor),
		{ action: "promote", at: nowIso() },
		{ operation: "transcript-capture.promote" },
	);
	await runWriteTxAsync(dbAccessor, (db) => {
		const now = Date.now();
		const row = db
			.prepare(
				`SELECT *, CASE WHEN ${LIVE_INDEX_RANGE_SQL} THEN MAX(0, MIN(
					(julianday(updated_at) - 2440587.5) * 86400000.0 + CASE WHEN ended_at IS NULL THEN ? ELSE ? END,
					(julianday(created_at) - 2440587.5) * 86400000.0 + ?) - ?) ELSE 0 END AS defer_ms
				 FROM transcript_capture_jobs
				 WHERE (status = 'pending' OR (status = 'failed' AND (${CRASH_MARKER_SQL}
				   OR (julianday('now') - julianday(updated_at)) * 86400000.0 >= MIN(60000, 1000 << MIN(attempts, 6)))))
				   AND attempts < max_attempts
				   AND id NOT IN (SELECT value FROM json_each(?))
				   AND NOT (${LIVE_TURNS_RANGE_SQL} AND EXISTS (
				     SELECT 1 FROM transcript_capture_jobs earlier
				     WHERE earlier.agent_id = transcript_capture_jobs.agent_id
				       AND earlier.session_key IS transcript_capture_jobs.session_key
				       AND earlier.source_identity >= 'live-turns:' AND earlier.source_identity < 'live-turns;'
				       AND earlier.id <> transcript_capture_jobs.id
				       AND (earlier.created_at < transcript_capture_jobs.created_at
				         OR (earlier.created_at = transcript_capture_jobs.created_at AND earlier.id < transcript_capture_jobs.id))
				       AND (earlier.status IN ('processing', 'deferred')
				         OR (earlier.status IN ('pending', 'failed') AND earlier.attempts < earlier.max_attempts))))
				 ORDER BY defer_ms ASC,
				   CASE WHEN ${LIVE_TURNS_RANGE_SQL} AND NOT EXISTS (
				     SELECT 1 FROM transcript_capture_jobs bulk
				     WHERE bulk.agent_id = transcript_capture_jobs.agent_id
				       AND bulk.session_key IS transcript_capture_jobs.session_key
				       AND NOT (bulk.source_identity >= 'live-turns:' AND bulk.source_identity < 'live-turns;')
				       AND NOT (bulk.source_identity >= 'live-index:' AND bulk.source_identity < 'live-index;')
				       AND bulk.created_at <= transcript_capture_jobs.created_at
				       AND (bulk.status = 'processing'
				         OR (bulk.status IN ('pending', 'failed') AND bulk.attempts < bulk.max_attempts)))
				   THEN 0 ELSE 1 END,
				   created_at ASC
				 LIMIT 1`,
			)
			.get(LIVE_INDEX_UNANSWERED_MS, LIVE_INDEX_IDLE_MS, LIVE_INDEX_MAX_WAIT_MS, now, JSON.stringify(backedOff)) as
			| Record<string, unknown>
			| undefined;
		if (!row) return;
		const deferMs = scalarNumber(row.defer_ms);
		if (deferMs > 0) {
			deferredLiveIndexes.set(dbAccessor, now + Math.ceil(deferMs));
			return;
		}
		const id = scalarString(row.id);
		if (!id) return;
		const claim = db
			.prepare(
				`UPDATE transcript_capture_jobs
			 SET status = 'processing', attempts = attempts + 1, updated_at = ?,
			     lifecycle_token = CASE WHEN lifecycle_token = '' THEN lower(hex(randomblob(16))) ELSE lifecycle_token END,
			     error = CASE WHEN ${CRASH_MARKER_SQL} THEN error ELSE NULL END
			 WHERE id = ? AND status IN ('pending', 'failed') RETURNING lifecycle_token`,
			)
			.get(nowIso(), id);
		if (!claim) return;
		leased = {
			id,
			agentId: scalarString(row.agent_id) ?? "default",
			harness: scalarString(row.harness) ?? "unknown",
			sessionKey: scalarString(row.session_key),
			sessionId: scalarString(row.session_id) ?? id,
			project: scalarString(row.project),
			transcript: scalarString(row.transcript) ?? "",
			rawTranscript: scalarString(row.raw_transcript) ?? "",
			transcriptPath: scalarString(row.transcript_path),
			sourceIdentity: scalarString(row.source_identity),
			sourceSha256: scalarString(row.source_sha256),
			sourceSizeBytes: typeof row.source_size_bytes === "number" ? row.source_size_bytes : null,
			sourceMtimeMs: typeof row.source_mtime_ms === "number" ? row.source_mtime_ms : null,
			capturedAt: scalarString(row.captured_at) ?? nowIso(),
			endedAt: scalarString(row.ended_at),
			attempts: scalarNumber(row.attempts) + 1,
			maxAttempts: scalarNumber(row.max_attempts),
			previouslyCompleted: scalarString(row.completed_at) !== null,
			lifecycleToken: scalarString(claim.lifecycle_token) ?? "",
		};
	});
	return leased;
}

async function currentJobMatches(dbAccessor: DbAccessor, job: TranscriptCaptureJobRow): Promise<boolean> {
	return await dbAccessor.withReadDbAsync(
		async (db) => {
			const row = db
				.prepare(
					"SELECT status, source_sha256, source_size_bytes, source_mtime_ms FROM transcript_capture_jobs WHERE id = ? AND lifecycle_token = ?",
				)
				.get(job.id, job.lifecycleToken) as
				| { status?: unknown; source_sha256?: unknown; source_size_bytes?: unknown; source_mtime_ms?: unknown }
				| undefined;
			if (row?.status !== "processing") return false;
			if (!job.transcriptPath) return row.source_sha256 === job.sourceSha256;
			return row.source_size_bytes === job.sourceSizeBytes && row.source_mtime_ms === job.sourceMtimeMs;
		},
		{ siteToken: "db:transcript.capture.current" },
	);
}

async function sessionTranscript(
	dbAccessor: DbAccessor,
	job: TranscriptCaptureJobRow,
): Promise<{ readonly content: string; readonly completed: boolean }> {
	if (!job.sessionKey) return { content: "", completed: false };
	const stored = await getStoredSessionTranscriptInfoAsync(
		job.sessionKey,
		job.agentId,
		dbAccessor,
		undefined,
		job.transcriptPath === null,
	);
	return {
		content: stored?.content ?? "",
		completed: stored?.completedAt !== null && stored?.completedAt !== undefined,
	};
}

export type WorkspaceRoots = () => readonly string[];

async function readCapturedSource(
	harness: string,
	path: string,
	workspaceRoots: WorkspaceRoots,
	toolOutput: boolean,
	signal?: AbortSignal,
): Promise<TranscriptSourceRead> {
	const source = await computeContent(
		{
			op: "source",
			path,
			agentsDir: workspaceRoots(),
			harness,
			toolOutput,
		},
		signal,
	);
	if (source.links > 1) {
		logger.warn("transcripts", "Transcript file has more than one link", {
			path: source.fingerprint.path,
			links: source.links,
		});
	}
	return source;
}

async function resolveJobTranscript(
	dbAccessor: DbAccessor,
	job: TranscriptCaptureJobRow,
	workspaceRoots: WorkspaceRoots,
	signal?: AbortSignal,
	toolOutput = false,
): Promise<ResolvedTranscript> {
	const stored = await sessionTranscript(dbAccessor, job);
	if (job.transcriptPath) {
		const upload = job.transcriptPath.startsWith("signet-upload:")
			? await readHookUploadTranscript(job.agentId, job.id, job.transcriptPath.slice("signet-upload:".length), signal)
			: null;
		const source = upload
			? {
					...(await computeContent({ op: "normalize", harness: job.harness, raw: upload.raw, toolOutput }, signal)),
					raw: upload.raw,
					fingerprint: {
						path: job.transcriptPath,
						sizeBytes: upload.sizeBytes,
						mtimeMs: job.sourceMtimeMs ?? 0,
						sha256: upload.sha256,
					},
				}
			: await readCapturedSource(job.harness, job.transcriptPath, workspaceRoots, toolOutput, signal);
		if (
			(job.sourceSha256 !== null && source.fingerprint.sha256 !== job.sourceSha256) ||
			(job.sourceSizeBytes !== null && source.fingerprint.sizeBytes !== job.sourceSizeBytes) ||
			(job.sourceMtimeMs !== null && source.fingerprint.mtimeMs !== job.sourceMtimeMs)
		) {
			throw new Error(`transcript source metadata changed before processing: ${source.fingerprint.path}`);
		}
		return {
			...("raw" in source ? { raw: source.raw } : { sourceEvidence: source.evidence, skills: source.skills }),
			snapshot: source.snapshot,
			empty: source.empty,
			sourceFormat: source.sourceFormat,
			sourceSha256: source.fingerprint.sha256,
			sourceSizeBytes: source.fingerprint.sizeBytes,
			sourceMtimeMs: source.fingerprint.mtimeMs,
			sessionCompleted: stored.completed || upload?.everFinalized === true,
			fromStoredContent: false,
		};
	}
	const raw = stored.content || job.rawTranscript || job.transcript;
	const normalized = await computeContent(
		{ op: "normalize", harness: job.harness, raw, transcript: job.transcript },
		signal,
	);
	return {
		raw,
		snapshot: normalized.snapshot,
		empty: normalized.empty,
		sourceFormat: normalized.sourceFormat,
		sourceSha256: job.sourceSha256 ?? normalized.sha256,
		sourceSizeBytes: null,
		sourceMtimeMs: null,
		sessionCompleted: stored.completed,
		fromStoredContent: job.transcript.length === 0 && stored.content.length > 0,
	};
}

async function indexLiveSession(
	dbAccessor: DbAccessor,
	job: TranscriptCaptureJobRow,
	signal?: AbortSignal,
): Promise<void> {
	if (!job.sessionKey) throw new Error("Live capture projection requires a session");
	const stored = await getStoredSessionTranscriptInfoAsync(job.sessionKey, job.agentId, dbAccessor, signal);
	if (!stored) throw new Error("Live capture projection was not committed");
	await indexCanonicalTranscriptJsonl({
		agentId: job.agentId,
		sessionId: job.sessionId,
		sessionKey: job.sessionKey,
		project: job.project,
		harness: job.harness,
		capturedAt: job.capturedAt,
		startedAt: null,
		endedAt: null,
		transcript: stored.content,
		sessionWritten: true,
		signal,
	});
}

function captureResult(auditPath: string | null, resolved: ResolvedTranscript): TranscriptCaptureResult {
	return {
		auditPath,
		sourceFormat: resolved.sourceFormat,
		sourceSha256: resolved.sourceSha256,
		sourceSizeBytes: resolved.sourceSizeBytes,
		sourceMtimeMs: resolved.sourceMtimeMs,
	};
}

async function writeCaptureAudit(
	basePath: string,
	job: TranscriptCaptureJobRow,
	resolved: ResolvedTranscript,
): Promise<string | null> {
	const audit = await captureTranscriptOwned({
		kind: "audit",
		input: {
			basePath,
			agentId: job.agentId,
			sourceIdentity: job.sourceIdentity ?? `legacy:${job.id}`,
			sourcePath: job.transcriptPath,
			sourceSha256: resolved.sourceSha256,
			sourceSizeBytes: resolved.sourceSizeBytes,
			sourceFormat: resolved.sourceFormat,
			sessionId: job.sessionId,
			sessionKey: job.sessionKey,
			preview: !job.transcriptPath && "raw" in resolved ? resolved.raw : undefined,
			capturedAt: job.capturedAt,
		},
	});
	return audit?.latestPath ?? null;
}

async function scanCaptureSkills(
	job: TranscriptCaptureJobRow,
	resolved: ResolvedTranscript,
	signal?: AbortSignal,
): Promise<void> {
	if (job.transcriptPath)
		await recordSkillsFromContent({
			...("raw" in resolved
				? { raw: resolved.raw, size: resolved.sourceSizeBytes ?? Buffer.byteLength(resolved.raw) }
				: { scan: resolved.skills }),
			source: job.transcriptPath,
			harness: job.harness,
			agentId: job.agentId,
			origin: "scan",
			expectedSessionId: job.sessionKey ?? (job.sessionId.startsWith("session-end:") ? undefined : job.sessionId),
			captureJob: {
				id: job.id,
				lifecycleToken: job.lifecycleToken,
				sourceSha256: job.sourceSha256,
				sourceSizeBytes: job.sourceSizeBytes,
				sourceMtimeMs: job.sourceMtimeMs,
			},
			signal,
			deadlineMs: 30_000,
		});
}

async function processTranscriptCaptureJob(
	dbAccessor: DbAccessor,
	basePath: string,
	workspaceRoots: WorkspaceRoots,
	job: TranscriptCaptureJobRow,
	signal?: AbortSignal,
): Promise<TranscriptCaptureResult | null> {
	const liveResult = {
		auditPath: null,
		sourceFormat: "live",
		sourceSha256: sha256(job.transcript),
		sourceSizeBytes: null,
		sourceMtimeMs: null,
	};
	if (job.sourceIdentity?.startsWith(LIVE_INDEX_IDENTITY_PREFIX)) {
		await indexLiveSession(dbAccessor, job, signal);
		return liveResult;
	}
	if (job.sourceIdentity?.startsWith("live-turns:")) {
		if (!job.sessionKey) throw new Error("Live capture projection requires a session");
		const capture = liveCapture.parse(JSON.parse(job.rawTranscript));
		const committed = await captureTranscriptOwned({
			kind: "turns",
			input: {
				basePath,
				agentId: job.agentId,
				harness: job.harness,
				sessionKey: job.sessionKey,
				sessionId: job.sessionId,
				project: job.project,
				capturedAt: job.capturedAt,
				sourceFormat: "live",
				turns: capture.turns,
				exact: capture.turns.some((turn) => turn.role === "user"),
				projection: { author: capture.author, transcript: job.transcript, commit: captureGeneration(job) },
			},
		});
		wakeCaptureWaiters(dbAccessor);
		return committed ? null : liveResult;
	}
	let resolved = await resolveJobTranscript(dbAccessor, job, workspaceRoots, signal);
	signal?.throwIfAborted();
	if (resolved.empty) {
		logger.debug("transcripts", "Transcript capture job completed without canonical turns", {
			jobId: job.id,
			harness: job.harness,
			sessionKey: job.sessionKey,
		});
		const auditPath = await writeCaptureAudit(basePath, job, resolved);
		await scanCaptureSkills(job, resolved, signal);
		return captureResult(auditPath, resolved);
	}
	const sourceBacked = Boolean(job.transcriptPath);
	const uploadedSnapshot = job.transcriptPath?.startsWith("signet-upload:") ?? false;
	const noise = isNoiseSession({
		project: job.project,
		sessionKey: job.sessionKey,
		sessionId: job.sessionId,
		harness: job.harness,
	});
	const writesSession = (source: ResolvedTranscript): boolean =>
		!noise &&
		job.sessionKey !== null &&
		(uploadedSnapshot || !sourceBacked || !source.sessionCompleted || job.previouslyCompleted);
	const storesRows =
		job.sessionKey !== null &&
		(await transcriptStorage(await getDbOwnerForAccessor(dbAccessor), {
			agentId: job.agentId,
			sessionKey: job.sessionKey,
		})) !== "text";
	const completedAt = job.endedAt ?? (uploadedSnapshot ? undefined : job.capturedAt);
	const identity = {
		basePath,
		agentId: job.agentId,
		harness: job.harness,
		sessionKey: job.sessionKey,
		sessionId: job.sessionId,
		capturedAt: job.capturedAt,
	};
	const write = (source: ResolvedTranscript, toolOutput: boolean): Promise<CanonicalSnapshot | null> =>
		writeCanonicalTranscriptFromSnapshot({
			...identity,
			project: job.project,
			...("raw" in source ? { rawTranscript: source.raw } : { sourceEvidence: source.sourceEvidence }),
			toolOutput,
			transcript: source.snapshot,
			prepared: { snapshot: source.snapshot, sourceFormat: source.sourceFormat },
			signal,
			transcriptPath: job.transcriptPath ?? undefined,
			preserveExistingSession: source.sessionCompleted || job.previouslyCompleted,
			replaceSourceSnapshot: uploadedSnapshot,
			captureJobId: job.id,
			projection: noise
				? undefined
				: {
						writeSession: writesSession(source) && !storesRows,
						completedAt,
						endedAt: job.endedAt,
						capturedAt: job.endedAt ?? job.capturedAt,
						preserveExistingContent: !uploadedSnapshot,
						fromStoredContent: source.fromStoredContent,
						index: !storesRows,
					},
		});
	let written = await write(resolved, false);
	if (written === null && sourceBacked) {
		const withToolOutput = await resolveJobTranscript(dbAccessor, job, workspaceRoots, signal, true);
		if (withToolOutput.snapshot !== resolved.snapshot) {
			resolved = withToolOutput;
			written = await write(resolved, true);
		}
	}
	if (written === null) {
		throw new CanonicalTranscriptMismatchError(
			`canonical transcript mismatch: retained JSONL is richer or divergent for session ${job.sessionKey ?? job.sessionId}`,
		);
	}
	const { text, covered } = written;
	const deriveFromSnapshot = async (): Promise<TranscriptCaptureResult> => {
		if (storesRows && !noise)
			await indexCanonicalTranscriptJsonl({
				agentId: job.agentId,
				sessionId: job.sessionId,
				sessionKey: job.sessionKey,
				project: job.project,
				harness: job.harness,
				capturedAt: job.capturedAt,
				startedAt: null,
				endedAt: job.endedAt,
				transcript: text,
				sessionWritten: writesSession(resolved),
				signal,
			});
		const auditPath = await writeCaptureAudit(basePath, job, resolved);
		await scanCaptureSkills(job, resolved, signal);
		return captureResult(auditPath, resolved);
	};
	let turnsStored = false;
	const store = async (result: TranscriptCaptureResult | null): Promise<"stored" | "deleted" | "skipped"> => {
		if (!storesRows || !writesSession(resolved)) return "skipped";
		const outcome = await commitSnapshotRows(
			dbAccessor,
			{
				job: captureGeneration(job),
				identity: { ...identity, sourceFormat: resolved.sourceFormat },
				text: covered,
				mode: turnsStored || resolved.fromStoredContent ? "keep" : uploadedSnapshot ? "replace" : "merge",
				settlement: { kind: "snapshot", capturedAt: job.endedAt ?? job.capturedAt, completedAt, result },
			},
			signal,
		);
		turnsStored = outcome === "stored";
		return outcome;
	};
	if (job.attempts > 1) await store(null);
	const derived = await deriveFromSnapshot().catch(async (error: unknown) => {
		if (!interruptedBy(signal, error)) await store(null);
		throw error;
	});
	const stored = await store(derived).catch(async (error: unknown) => {
		if (!interruptedBy(signal, error) && !lockContended(error)) await attemptAsync(() => store(null));
		throw error;
	});
	if (noise) return derived;
	logger.debug("transcripts", "Transcript capture job completed", {
		jobId: job.id,
		harness: job.harness,
		sessionKey: job.sessionKey,
		path: canonicalTranscriptRelativePath(job.harness),
		transcriptPath: canonicalTranscriptRelativePath(job.harness),
	});
	return stored === "stored" ? null : { ...derived, supersedesLiveIndex: true };
}

function captureGeneration(job: TranscriptCaptureJobRow) {
	return {
		id: job.id,
		lifecycleToken: job.lifecycleToken,
		agentId: job.agentId,
		sourceSha256: job.sourceSha256,
		sourceSizeBytes: job.sourceSizeBytes,
		sourceMtimeMs: job.sourceMtimeMs,
	};
}
async function markDone(
	dbAccessor: DbAccessor,
	job: TranscriptCaptureJobRow,
	result: TranscriptCaptureResult,
): Promise<void> {
	const { supersedesLiveIndex, ...settled } = result;
	await dbOwnerCaptureTransition(
		await getDbOwnerForAccessor(dbAccessor),
		{ action: "complete", job: captureGeneration(job), result: settled, at: nowIso(), supersedesLiveIndex },
		{ operation: "transcript-capture.complete" },
	);
}
const unsettledFailures = new WeakMap<
	DbAccessor,
	Map<string, { job: TranscriptCaptureJobRow; error: string; permanent: boolean }>
>();
async function settleFailures(dbAccessor: DbAccessor): Promise<void> {
	const failures = unsettledFailures.get(dbAccessor);
	if (!failures) return;
	for (const [id, failure] of failures) {
		await dbOwnerCaptureTransition(
			await getDbOwnerForAccessor(dbAccessor),
			{
				action: "fail",
				job: captureGeneration(failure.job),
				terminal: failure.permanent || failure.job.attempts >= failure.job.maxAttempts,
				error: failure.error,
				at: nowIso(),
			},
			{ operation: "transcript-capture.fail" },
		);
		failures.delete(id);
	}
}
function interruptedBy(signal: AbortSignal | undefined, error: unknown): boolean {
	if (!signal?.aborted) return false;
	if (error === signal.reason || error instanceof DbOwnerCancelledError) return true;
	return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}
async function releaseLease(dbAccessor: DbAccessor, job: TranscriptCaptureJobRow): Promise<void> {
	await dbOwnerCaptureTransition(
		await getDbOwnerForAccessor(dbAccessor),
		{ action: "release", job: captureGeneration(job), at: nowIso() },
		{ operation: "transcript-capture.release" },
	);
}
async function markFailed(dbAccessor: DbAccessor, job: TranscriptCaptureJobRow, error: unknown): Promise<void> {
	const failures = unsettledFailures.get(dbAccessor) ?? new Map();
	unsettledFailures.set(dbAccessor, failures);
	failures.set(job.id, {
		job,
		error: error instanceof Error ? error.message : String(error),
		permanent: isPermanentTranscriptRefusal(error),
	});
	await settleFailures(dbAccessor);
}

export async function cleanupTranscriptCaptureStorage(
	dbAccessor: DbAccessor,
): Promise<{ readonly clearedRows: number }> {
	return {
		clearedRows: await dbOwnerCaptureTransition(
			await getDbOwnerForAccessor(dbAccessor),
			{ action: "cleanup", at: nowIso() },
			{ operation: "transcript-capture.cleanup" },
		),
	};
}

async function runTranscriptCaptureOnceInternal(
	dbAccessor: DbAccessor,
	basePath: string,
	workspaceRoots: WorkspaceRoots,
	signal?: AbortSignal,
): Promise<boolean> {
	await settleFailures(dbAccessor);
	const job = await leaseJob(dbAccessor, backedOffJobIds(dbAccessor));
	if (!job) return false;
	const identity = job.sourceIdentity ?? `legacy:${job.id}`;
	const contended = async (): Promise<true> => {
		await releaseLease(dbAccessor, job);
		deferContendedJob(dbAccessor, job.id);
		return true;
	};
	let locked = false;
	try {
		return await withTranscriptFileLock(
			sourceLockPath(basePath, job.agentId, identity),
			async () => {
				locked = true;
				if (!(await currentJobMatches(dbAccessor, job))) return true;
				try {
					const result = await processTranscriptCaptureJob(dbAccessor, basePath, workspaceRoots, job, signal);
					contendedJobs.get(dbAccessor)?.delete(job.id);
					if (result) await markDone(dbAccessor, job, result);
				} catch (error) {
					if (interruptedBy(signal, error)) {
						await releaseLease(dbAccessor, job);
						return false;
					}
					if (lockContended(error)) return await contended();
					contendedJobs.get(dbAccessor)?.delete(job.id);
					await markFailed(dbAccessor, job, error);
					logger.warn("transcripts", "Transcript capture job failed; other captures continue", {
						jobId: job.id,
						attempts: job.attempts,
						maxAttempts: job.maxAttempts,
						error: error instanceof Error ? error.message : String(error),
					});
					return true;
				}
				return true;
			},
			{ signal },
		);
	} catch (error) {
		if (!locked && interruptedBy(signal, error)) {
			await releaseLease(dbAccessor, job);
			return false;
		}
		if (error instanceof TranscriptLockTimeoutError) return await contended();
		await markFailed(dbAccessor, job, error);
		throw error;
	}
}

const captureWaiters = new WeakMap<DbAccessor, Set<() => void>>();
function wakeCaptureWaiters(dbAccessor: DbAccessor): void {
	const waiters = captureWaiters.get(dbAccessor);
	if (!waiters) return;
	captureWaiters.delete(dbAccessor);
	for (const wake of waiters) wake();
}
function nextCaptureSettle(dbAccessor: DbAccessor): {
	readonly wait: (timeoutMs: number) => Promise<void>;
	readonly cancel: () => void;
} {
	const waiters = captureWaiters.get(dbAccessor) ?? new Set<() => void>();
	captureWaiters.set(dbAccessor, waiters);
	let wake = (): void => undefined;
	const settled = new Promise<void>((resolve) => {
		wake = resolve;
	});
	waiters.add(wake);
	const cancel = (): void => {
		waiters.delete(wake);
	};
	return {
		cancel,
		async wait(timeoutMs) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					settled,
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, timeoutMs);
					}),
				]);
			} finally {
				clearTimeout(timer);
				cancel();
			}
		},
	};
}

export async function waitForPendingPromptCaptures(
	accessor: DbAccessor,
	agentId: string,
	sessionKey: string,
	clear?: { readonly harness: string; readonly project: string },
): Promise<void> {
	const waitUntil = Date.now() + SESSION_BARRIER_MS - SESSION_BARRIER_FINAL_CHECK_MS;
	const owner = await getDbOwnerForAccessor(accessor);
	for (;;) {
		const remaining = waitUntil - Date.now();
		const final = remaining <= 0;
		const settle = nextCaptureSettle(accessor);
		try {
			const pending = await dbOwnerCaptureTransition(
				owner,
				{ action: "session-pending", agentId, sessionKey, clear },
				{
					operation: "transcript-capture.session-barrier",
					deadlineMs: final ? SESSION_BARRIER_FINAL_CHECK_MS : remaining,
				},
			).catch((error: unknown) => {
				if (!final && error instanceof DbOwnerDeadlineError) return 1;
				throw error;
			});
			if (!pending) return;
			if (final) throw new TranscriptCapturePressureError("transcript_capture_queue_deadline");
			const worker = activeCaptureWorkers.get(accessor);
			if (!worker) throw new TranscriptCapturePressureError("transcript_capture_queue_full");
			worker.nudge();
			await settle.wait(waitUntil - Date.now());
		} finally {
			settle.cancel();
		}
	}
}

export function nudgeTranscriptCaptureWorker(dbAccessor: DbAccessor): void {
	activeCaptureWorkers.get(dbAccessor)?.nudge();
}

export function scheduleLiveSessionIndex(dbAccessor: DbAccessor): void {
	activeCaptureWorkers.get(dbAccessor)?.wakeIn(LIVE_INDEX_IDLE_MS);
}

export async function runTranscriptCaptureOnce(
	dbAccessor: DbAccessor,
	basePath: string,
	signal?: AbortSignal,
	workspaceRoots: WorkspaceRoots = () => [basePath],
): Promise<boolean> {
	try {
		return await runTranscriptCaptureOnceInternal(dbAccessor, basePath, workspaceRoots, signal);
	} finally {
		wakeCaptureWaiters(dbAccessor);
	}
}

export async function startTranscriptCaptureWorker(
	dbAccessor: DbAccessor,
	basePath: string,
	workspaceRoots: WorkspaceRoots,
): Promise<TranscriptCaptureWorkerHandle> {
	let stopped = false;
	const stopping = new AbortController();
	let running = false;
	let rerun = false;
	let drainFinished = Promise.resolve();
	const runInOwner = AsyncLocalStorage.snapshot();
	let timer: ReturnType<typeof setTimeout> | null = null;
	let timerDue = 0;

	const owner = await getDbOwnerForAccessor(dbAccessor);
	await dbOwnerCaptureTransition(
		owner,
		{ action: "recover", at: nowIso() },
		{ operation: "transcript-capture.recover" },
	);
	await dbOwnerCleanTurnRows(owner, null);
	const cleanup = await cleanupTranscriptCaptureStorage(dbAccessor);
	const auditCleanup = await pruneTranscriptAudit(basePath);
	if (cleanup.clearedRows > 0 || auditCleanup.removedFiles > 0) {
		logger.info("transcripts", "Transcript capture storage cleanup completed", {
			clearedRows: cleanup.clearedRows,
			auditFilesRemoved: auditCleanup.removedFiles,
			auditBytesRemoved: auditCleanup.removedBytes,
		});
	}

	const schedule = (delayMs: number): void => {
		if (stopped) return;
		const due = Date.now() + delayMs;
		if (timer && timerDue <= due) return;
		if (timer) clearTimeout(timer);
		timerDue = due;
		timer = setTimeout(() => {
			timer = null;
			if (running) rerun = true;
			launch();
		}, delayMs);
	};

	const drain = async (): Promise<void> => {
		if (stopped || running) return;
		running = true;
		let nextDelayMs = POLL_INTERVAL_MS;
		try {
			let processed = false;
			let processedThisTick = 0;
			do {
				if (isSystemPressureHigh()) await awaitPressureClear(undefined, stopping.signal);
				if (stopped) break;
				processed = await runTranscriptCaptureOnce(dbAccessor, basePath, stopping.signal, workspaceRoots);
				if (processed && !stopped) {
					processedThisTick++;
					await yieldToEventLoop();
				}
				if (processedThisTick >= MAX_JOBS_PER_DRAIN_TICK) nextDelayMs = 0;
			} while (processed && !stopped && processedThisTick < MAX_JOBS_PER_DRAIN_TICK);
		} finally {
			running = false;
			if (rerun) nextDelayMs = 0;
			rerun = false;
			const settleDelayMs = unsettledFailures.get(dbAccessor)?.size ? FAILURE_SETTLE_RETRY_MS : nextDelayMs;
			schedule(
				Math.min(
					settleDelayMs,
					nextContentionRetryMs(dbAccessor) ?? settleDelayMs,
					nextLiveIndexMs(dbAccessor) ?? settleDelayMs,
				),
			);
			wakeCaptureWaiters(dbAccessor);
		}
	};

	const launch = (): void => {
		if (stopped || running) return;
		drainFinished = drain().catch((error) => {
			logger.error("transcripts", "Transcript capture worker drain failed", undefined, {
				error: error instanceof Error ? error.message : String(error),
			});
		});
	};
	const handle: TranscriptCaptureWorkerHandle = {
		async stop(): Promise<void> {
			if (activeCaptureWorkers.get(dbAccessor) === handle) activeCaptureWorkers.delete(dbAccessor);
			stopped = true;
			stopping.abort();
			if (timer) clearTimeout(timer);
			timer = null;
			wakeCaptureWaiters(dbAccessor);
			await drainFinished;
		},
		nudge(): void {
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			if (running) rerun = true;
			runInOwner(launch);
		},
		wakeIn(delayMs: number): void {
			runInOwner(() => schedule(delayMs));
		},
		get running(): boolean {
			return running;
		},
	};
	activeCaptureWorkers.set(dbAccessor, handle);
	launch();
	return handle;
}

interface TranscriptStatusProjectionRow {
	readonly pending: number;
	readonly processing: number;
	readonly completed: number;
	readonly failed: number;
	readonly dead: number;
	readonly oldestPendingAt: string | null;
	readonly lastError: string | null;
}

const EMPTY_TRANSCRIPT_STATUS: TranscriptCaptureStatusSummary = {
	pending: 0,
	processing: 0,
	completed: 0,
	failed: 0,
	dead: 0,
	oldestPendingAt: null,
	lastError: null,
};

function projectionRowToSummary(row: TranscriptStatusProjectionRow): TranscriptCaptureStatusSummary {
	return {
		pending: row.pending,
		processing: row.processing,
		completed: row.completed,
		failed: row.failed,
		dead: row.dead,
		oldestPendingAt: row.oldestPendingAt ?? null,
		lastError: row.lastError ?? null,
	};
}
export async function getTranscriptCaptureStatus(
	dbAccessor: DbAccessor,
	agentId?: string | null,
): Promise<TranscriptCaptureStatusSummary> {
	return await dbAccessor.withReadDbAsync(
		async (db) => {
			if (agentId) {
				const row = db
					.prepare(
						`SELECT pending, processing, completed, failed, dead,
					        oldest_pending_at AS oldestPendingAt, last_error AS lastError
					 FROM transcript_capture_status
					 WHERE agent_id = ?`,
					)
					.get(agentId) as TranscriptStatusProjectionRow | undefined;
				return row == null ? EMPTY_TRANSCRIPT_STATUS : projectionRowToSummary(row);
			}
			const row = db
				.prepare(
					`SELECT COALESCE(SUM(pending), 0) AS pending,
				        COALESCE(SUM(processing), 0) AS processing,
				        COALESCE(SUM(completed), 0) AS completed,
				        COALESCE(SUM(failed), 0) AS failed,
				        COALESCE(SUM(dead), 0) AS dead,
				        MIN(oldest_pending_at) AS oldestPendingAt,
				        (SELECT last_error FROM transcript_capture_status
				         WHERE last_error_at IS NOT NULL
				         ORDER BY last_error_at DESC LIMIT 1) AS lastError
				 FROM transcript_capture_status`,
				)
				.get() as TranscriptStatusProjectionRow | undefined;
			return row == null ? EMPTY_TRANSCRIPT_STATUS : projectionRowToSummary(row);
		},
		{ siteToken: "db:transcript.capture.status" },
	);
}
export async function countQuarantinedTranscriptCaptures(
	dbAccessor: DbAccessor,
	agentId?: string | null,
	readScope?: ReadScope,
	author?: CaptureAuthor,
	deadlineMs = 2_000,
): Promise<number> {
	return await dbOwnerCaptureTransition(
		await getDbOwnerForAccessor(dbAccessor),
		{ action: "quarantined", agentId: agentId ?? null, readScope, author },
		{ operation: "transcript-capture.quarantined", deadlineMs },
	);
}
export async function countStuckLiveTurnSessions(
	dbAccessor: DbAccessor,
	agentId?: string | null,
	readScope?: ReadScope,
	author?: CaptureAuthor,
	deadlineMs = 2_000,
): Promise<number> {
	return await dbOwnerCaptureTransition(
		await getDbOwnerForAccessor(dbAccessor),
		{ action: "stuck-sessions", agentId: agentId ?? null, readScope, author },
		{ operation: "transcript-capture.stuck-sessions", deadlineMs },
	);
}
export const CAPTURE_WAITING_AFTER_MS = 120_000;
export async function countWaitingTranscriptCaptures(
	dbAccessor: DbAccessor,
	agentId?: string | null,
	readScope?: ReadScope,
	author?: CaptureAuthor,
	deadlineMs = 2_000,
): Promise<number> {
	return await dbOwnerCaptureTransition(
		await getDbOwnerForAccessor(dbAccessor),
		{
			action: "waiting",
			agentId: agentId ?? null,
			olderThan: new Date(Date.now() - CAPTURE_WAITING_AFTER_MS).toISOString(),
			readScope,
			author,
		},
		{ operation: "transcript-capture.waiting", deadlineMs },
	);
}
export async function countDroppedTranscriptCaptures(
	dbAccessor: DbAccessor,
	agentId?: string | null,
	readScope?: ReadScope,
	author?: CaptureAuthor,
	deadlineMs = 2_000,
): Promise<number> {
	return await dbOwnerCaptureTransition(
		await getDbOwnerForAccessor(dbAccessor),
		{ action: "dropped", agentId: agentId ?? null, readScope, author },
		{ operation: "transcript-capture.dropped", deadlineMs },
	);
}
export interface TranscriptCaptureHealth {
	readonly quarantined: number;
	readonly stuckSessions: number;
	readonly waiting: number;
	readonly dropped: number;
}
export async function getTranscriptCaptureHealth(
	dbAccessor: DbAccessor,
	agentId?: string | null,
	readScope?: ReadScope,
	author?: CaptureAuthor,
	options?: { readonly deadlineMs: number },
): Promise<TranscriptCaptureHealth> {
	const deadlineAt = options === undefined ? undefined : performance.now() + options.deadlineMs;
	const remaining = (): number => {
		if (deadlineAt === undefined) return 2_000;
		const budget = Math.ceil(deadlineAt - performance.now());
		if (budget <= 0) throw new DbOwnerDeadlineError("transcript-capture.health");
		return budget;
	};
	return {
		quarantined: await countQuarantinedTranscriptCaptures(dbAccessor, agentId, readScope, author, remaining()),
		stuckSessions: await countStuckLiveTurnSessions(dbAccessor, agentId, readScope, author, remaining()),
		waiting: await countWaitingTranscriptCaptures(dbAccessor, agentId, readScope, author, remaining()),
		dropped: await countDroppedTranscriptCaptures(dbAccessor, agentId, readScope, author, remaining()),
	};
}
export async function getTranscriptCaptureJobStatus(
	dbAccessor: DbAccessor,
	agentId: string,
	id: string,
): Promise<TranscriptCaptureJobReceipt | null> {
	return await dbAccessor.withReadDbAsync(
		async (db) => {
			const row = db
				.prepare(
					`SELECT id, status, error
				 FROM transcript_capture_jobs
				 WHERE id = ? AND agent_id = ?`,
				)
				.get(id, agentId) as { id?: unknown; status?: unknown; error?: unknown } | undefined;
			if (typeof row?.id !== "string" || typeof row.status !== "string") return null;
			return {
				id: row.id,
				status: row.status as TranscriptCaptureJobStatus,
				error: typeof row.error === "string" ? row.error : null,
			};
		},
		{ siteToken: "db:transcript.capture.receipt" },
	);
}
