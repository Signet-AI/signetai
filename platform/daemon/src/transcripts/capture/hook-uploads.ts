import { createHash } from "node:crypto";
import {
	CanonicalTranscriptFingerprinter,
	SnapshotCanonicalComparison,
	TranscriptRecordTooLargeError,
	type CanonicalTranscriptFingerprint,
} from "../store/canonical-stream";
import { TranscriptCapturePressureError } from "./queue";
import type { CaptureEnqueueInput } from "./owner";
import {
	extendsHookHead,
	TranscriptBaseMismatchError,
	TranscriptSessionClosedError,
	throwRejectedSnapshotReason,
} from "./owner";
import { withWritePrincipal } from "@signet/core";
import { admitWriteDestination } from "../../auth/write-destination";
import type { SessionEndResponse } from "../../http/hooks/hooks";
import type { Principal } from "../../auth/principal";
import { principalAccess, resolveWriteAgent } from "../../auth/agent-access";
import { dbOwnerQuery, dbOwnerTransaction, dbOwnerCaptureTransition, getDbOwner } from "../../db/owner/runtime";
import {
	createStagingOwner,
	stagedScopeFilter,
	stagedChunkStatements,
	readStagedChunks,
	purgeStagedChunkBatch,
	TRANSCRIPT_CHUNK_BYTES,
	TRANSCRIPT_READ_BYTES,
	UploadOffsetConflict,
	type TranscriptUpload,
	type StagedChunk,
	type StoredStagedChunk,
	type StagedChunkScope,
} from "../import/staged-upload-owner";

export const HOOK_TRANSCRIPT_BYTES = 256 * 1024 * 1024;
export const HOOK_TRANSCRIPT_CHUNK_OVERHEAD_BYTES = 4096;
const UNSEALED_IDLE_SECONDS = 120;
const UNSEALED_RESERVATION_BYTES =
	HOOK_TRANSCRIPT_BYTES +
	Math.ceil(HOOK_TRANSCRIPT_BYTES / TRANSCRIPT_CHUNK_BYTES) * HOOK_TRANSCRIPT_CHUNK_OVERHEAD_BYTES;
const IDLE_UPLOAD_SQL = `(updated_at <= datetime('now','-24 hours') OR (storage_state = 'uploading' AND updated_at <= datetime('now','-${UNSEALED_IDLE_SECONDS} seconds')))`;
const RELEASE_UNRECEIVED_SQL = `reserved_bytes = MIN(reserved_bytes, upload_offset + ((upload_offset + ${TRANSCRIPT_CHUNK_BYTES} - 1) / ${TRANSCRIPT_CHUNK_BYTES}) * ${HOOK_TRANSCRIPT_CHUNK_OVERHEAD_BYTES})`;
async function expireIdleUploads(principal?: string): Promise<void> {
	await dbOwnerTransaction(
		[
			{
				sql: "DELETE FROM hook_transcript_uploads WHERE id IN (SELECT id FROM hook_transcript_uploads WHERE storage_state = 'uploading' AND upload_offset = 0 AND updated_at <= datetime('now',?) ORDER BY updated_at,id LIMIT 256)",
				params: [`-${UNSEALED_IDLE_SECONDS} seconds`],
				result: "run",
			},
			{
				sql: `UPDATE hook_transcript_uploads SET storage_state = 'purging', upload_generation = upload_generation + 1, ${RELEASE_UNRECEIVED_SQL} WHERE id IN (SELECT id FROM hook_transcript_uploads WHERE storage_state = 'uploading' AND upload_offset > 0 AND updated_at <= datetime('now',?) ORDER BY updated_at,id LIMIT 256)`,
				params: [`-${UNSEALED_IDLE_SECONDS} seconds`],
				result: "run",
			},
		],
		write,
	);
	if (principal === undefined) return;
	const rows = await dbOwnerQuery<HookUploadRow[]>(
		{
			sql: "SELECT *, 1 AS expired FROM hook_transcript_uploads WHERE principal_id = ? AND storage_state = 'purging' ORDER BY updated_at,id LIMIT 8",
			params: [principal],
			result: "all",
			readonly: true,
		},
		read,
	);
	const deadline = Date.now() + 5000;
	for (const row of rows) {
		if (Date.now() >= deadline) return;
		await purge(row, () => Date.now() < deadline);
	}
}
export class HookUploadMissing extends Error {}
export class HookUploadChecksumMismatch extends Error {}
export class HookUploadBusy extends Error {}
export interface HookUploadRow extends TranscriptUpload {
	readonly id: string;
	readonly agent_id: string;
	readonly principal_id: string;
	readonly credential_kind: string;
	readonly credential_id: string;
	readonly harness: string;
	readonly session_key: string;
	readonly sha256: string;
	readonly boundary: "turn" | "final";
	readonly base_offset: number;
	readonly base_sha256: string;
	readonly snapshot_generation: number | null;
	readonly snapshot_size: number | null;
	readonly snapshot_sha256: string | null;
	readonly updated_at: string;
	readonly result_json: string | null;
	readonly expired: number;
}
export type HookUploadScope = Extract<StagedChunkScope, { kind: "hook" }>;
interface WriteScope extends HookUploadScope {
	readonly generation: number;
	readonly signal?: AbortSignal;
}
const read = { operation: "hooks.upload.read", lane: "read" } as const;
const write = { operation: "hooks.upload.write", lane: "write" } as const;
export function hookUploadPrincipalId(principal: Principal): string {
	return JSON.stringify([principal.kind, principal.userId ?? principal.credential.id]);
}
export function createHookUploadAdmission(): (principal: Principal) => (() => void) | null {
	let active = 0;
	const principals = new Map<string, number>();
	return (principal) => {
		const key = hookUploadPrincipalId(principal),
			count = principals.get(key) ?? 0;
		if (active >= 16 || count >= 4) return null;
		active++;
		principals.set(key, count + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			active--;
			const remaining = (principals.get(key) ?? 1) - 1;
			if (remaining) principals.set(key, remaining);
			else principals.delete(key);
		};
	};
}
function requireUploadAgent(principal: Principal, agentId: string): void {
	const access = principalAccess(principal);
	if (access) {
		const resolved = resolveWriteAgent(principal, agentId, access);
		if (!resolved.ok || resolved.value !== agentId) throw new HookUploadMissing();
		return;
	}
	if (principal.kind === "user") throw new HookUploadMissing();
	if (principal.kind === "local" || principal.boundAgentId === agentId || principal.role === "admin") return;
	throw new HookUploadMissing();
}
export function hookUploadScope(row: HookUploadRow): HookUploadScope {
	return {
		kind: "hook",
		agentId: row.agent_id,
		fileId: row.id,
		principalId: row.principal_id,
		credentialKind: row.credential_kind,
		credentialId: row.credential_id,
		harness: row.harness,
		sessionKey: row.session_key,
	};
}
async function metadata(scope: HookUploadScope): Promise<HookUploadRow> {
	const filter = stagedScopeFilter(scope, "");
	const row = await dbOwnerQuery<HookUploadRow>(
		{
			sql: `SELECT *, ${IDLE_UPLOAD_SQL} AS expired FROM hook_transcript_uploads WHERE ${filter.sql}`,
			params: filter.params,
			result: "get",
			readonly: true,
		},
		read,
	);
	if (row) return row;
	const receipt = await dbOwnerQuery<HookUploadRow>(
		{
			sql: `SELECT *,0 AS upload_generation,size_bytes AS upload_offset,size_bytes AS upload_size,'' AS upload_digest,'consumed' AS storage_state,sha256 AS content_hash,consumed_at AS updated_at,NULL AS snapshot_generation,json_extract(result_json,'$.transcriptOffset') AS snapshot_size,json_extract(result_json,'$.transcriptSha256') AS snapshot_sha256,0 AS expired FROM hook_transcript_receipts WHERE ${filter.sql} AND consumed_at > datetime('now','-7 days')`,
			params: filter.params,
			result: "get",
			readonly: true,
		},
		read,
	);
	if (!receipt) throw new HookUploadMissing();
	return receipt;
}
async function databasePath(): Promise<string> {
	const row = await dbOwnerQuery<{ file: string }>(
		{ sql: "SELECT file FROM pragma_database_list WHERE name = 'main'", result: "get", readonly: true },
		read,
	);
	if (!row?.file) throw new Error("Upload requires durable database storage");
	return row.file;
}
async function declare(scope: WriteScope, size: number, reservation: number, available: number): Promise<void> {
	const filter = stagedScopeFilter(scope, "");
	await dbOwnerTransaction(
		[
			{
				sql: "UPDATE source_import_capacity SET reserved_bytes = reserved_bytes WHERE id = 1 AND reserved_bytes + ? <= ?",
				params: [reservation, available],
				result: "run",
				requireChanges: true,
			},
			{
				sql: `UPDATE hook_transcript_uploads SET upload_size = ?, reserved_bytes = ? WHERE ${filter.sql} AND upload_generation = ? AND upload_size IS NULL AND storage_state = 'uploading' AND updated_at > datetime('now','-24 hours') AND (base_offset = 0 OR EXISTS (SELECT 1 FROM hook_transcript_heads h WHERE h.agent_id = hook_transcript_uploads.agent_id AND h.session_key = hook_transcript_uploads.session_key AND h.principal_id = hook_transcript_uploads.principal_id AND h.harness = hook_transcript_uploads.harness AND h.size_bytes = base_offset AND h.sha256 = base_sha256))`,
				params: [size, reservation, ...filter.params, scope.generation],
				result: "run",
				requireChanges: true,
			},
		],
		write,
	);
}
async function append(
	scope: WriteScope,
	offset: number,
	length: number,
	digest: string,
	chunks: readonly StagedChunk[],
): Promise<void> {
	const filter = stagedScopeFilter(scope, "");
	await dbOwnerTransaction(
		[
			{
				sql: `UPDATE hook_transcript_uploads SET upload_offset = ?, upload_digest = ?, updated_at = datetime('now') WHERE ${filter.sql} AND upload_generation = ? AND upload_offset = ? AND storage_state = 'uploading' AND updated_at > datetime('now','-24 hours')`,
				params: [offset + length, digest, ...filter.params, scope.generation, offset],
				result: "run",
				requireChanges: true,
			},
			...stagedChunkStatements(scope, scope.generation, chunks),
		],
		write,
	);
}
async function readChunks(scope: WriteScope, start: number, end: number): Promise<readonly StoredStagedChunk[]> {
	return readStagedChunks(scope, scope.generation, start, end);
}
async function seal(scope: WriteScope, sha256: string): Promise<void> {
	const filter = stagedScopeFilter(scope, "");
	const row = await metadata(scope);
	if (row.sha256 !== sha256) {
		await discardHookUpload(row, true);
		throw new HookUploadChecksumMismatch();
	}
	await dbOwnerTransaction(
		[
			{
				sql: `UPDATE hook_transcript_uploads SET storage_state = CASE WHEN storage_state = 'consumed' THEN 'consumed' ELSE 'sealed' END, content_hash = ?, size_bytes = upload_size WHERE ${filter.sql} AND upload_generation = ? AND upload_offset = upload_size AND storage_state IN ('uploading','sealed','consumed') AND sha256 = ? AND updated_at > datetime('now','-24 hours')`,
				params: [sha256, ...filter.params, scope.generation, sha256],
				result: "run",
				requireChanges: true,
			},
		],
		write,
	);
}
async function beginPurge(scope: HookUploadScope): Promise<void> {
	const filter = stagedScopeFilter(scope, "");
	await dbOwnerTransaction(
		[
			{
				sql: `UPDATE hook_transcript_uploads SET storage_state = 'purging', upload_generation = upload_generation + 1, ${RELEASE_UNRECEIVED_SQL} WHERE ${filter.sql} AND storage_state NOT IN ('purging','purged') AND ${IDLE_UPLOAD_SQL}`,
				params: filter.params,
				result: "run",
			},
		],
		write,
	);
}
async function finishPurge(scope: HookUploadScope): Promise<void> {
	const filter = stagedScopeFilter(scope, "");
	await dbOwnerTransaction(
		[
			{
				sql: `UPDATE hook_transcript_uploads SET storage_state = 'purged', reserved_bytes = 0 WHERE ${filter.sql} AND storage_state = 'purging' AND NOT EXISTS (SELECT 1 FROM hook_transcript_chunks WHERE file_id = ? AND agent_id = ?)`,
				params: [...filter.params, scope.fileId, scope.agentId],
				result: "run",
			},
		],
		write,
	);
}
async function discardHookUpload(row: HookUploadRow, checksumFailure: boolean): Promise<void> {
	if (row.storage_state === "consumed") throw new UploadOffsetConflict(row.upload_offset);
	const filter = stagedScopeFilter(hookUploadScope(row), "");
	await dbOwnerTransaction(
		[
			{
				sql: `UPDATE hook_transcript_uploads SET storage_state = 'purging',upload_generation = upload_generation + 1 WHERE ${filter.sql} AND storage_state IN ('uploading','sealed') AND upload_generation = ?`,
				params: [...filter.params, row.upload_generation],
				result: "run",
				requireChanges: true,
			},
			...(checksumFailure
				? [
						{
							sql: `INSERT INTO hook_transcript_receipts (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,size_bytes,boundary,result_json) SELECT id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,upload_offset,boundary,json_object('memoriesSaved',0,'queued',json('false'),'captureFailed',json('true'),'reason','upload_checksum_mismatch') FROM hook_transcript_uploads WHERE ${filter.sql} AND storage_state = 'purging'`,
							params: filter.params,
							result: "run" as const,
						},
					]
				: []),
			{
				sql: `DELETE FROM hook_transcript_chunks WHERE file_id = ? AND agent_id = ? AND EXISTS (SELECT 1 FROM hook_transcript_uploads WHERE ${filter.sql} AND storage_state = 'purging')`,
				params: [row.id, row.agent_id, ...filter.params],
				result: "run",
			},
			{
				sql: `DELETE FROM hook_transcript_uploads WHERE ${filter.sql} AND storage_state = 'purging'`,
				params: filter.params,
				result: "run",
			},
		],
		write,
	);
}
export async function abortHookUpload(principal: Principal, id: string): Promise<void> {
	await discardHookUpload(await getHookUpload(principal, id), false);
}
export const hookUploadStaging = createStagingOwner<HookUploadScope, WriteScope, HookUploadRow>({
	get: metadata,
	reservationBytes: (size) => size + Math.ceil(size / TRANSCRIPT_CHUNK_BYTES) * HOOK_TRANSCRIPT_CHUNK_OVERHEAD_BYTES,
	databasePath,
	declare,
	append,
	read: readChunks,
	seal,
	beginPurge,
	purgeBatch: purgeStagedChunkBatch,
	finishPurge,
});
async function purge(row: HookUploadRow, active: () => boolean): Promise<void> {
	const scope = hookUploadScope(row);
	await hookUploadStaging.purge(scope, active);
	if (!active()) return;
	const filter = stagedScopeFilter(scope, "");
	await dbOwnerTransaction(
		[
			{
				sql: `DELETE FROM hook_transcript_uploads WHERE ${filter.sql} AND storage_state = 'purged'`,
				params: filter.params,
				result: "run",
			},
		],
		write,
	);
}
export async function purgeExpiredHookUploads(options: { readonly idleTtlMs?: number } = {}): Promise<void> {
	const deadline = Date.now() + 5000;
	await expireIdleUploads();
	await dbOwnerCaptureTransition(
		await getDbOwner(),
		{
			action: "settle",
			...(options.idleTtlMs === undefined
				? {}
				: { idleBefore: new Date(Date.now() - options.idleTtlMs).toISOString() }),
		},
		{ operation: "hooks.upload.settle" },
	);
	await dbOwnerTransaction(
		[
			{
				sql: "DELETE FROM hook_transcript_receipts WHERE id IN (SELECT id FROM hook_transcript_receipts WHERE consumed_at <= datetime('now','-7 days') ORDER BY consumed_at,id LIMIT 16)",
				result: "run",
			},
		],
		write,
	);
	const rows = await dbOwnerQuery<HookUploadRow[]>(
		{
			sql: "SELECT *, 1 AS expired FROM hook_transcript_uploads WHERE storage_state = 'purging' OR (storage_state <> 'consumed' AND updated_at <= datetime('now','-24 hours')) ORDER BY updated_at,id LIMIT 16",
			result: "all",
			readonly: true,
		},
		read,
	);
	for (const row of rows) {
		if (Date.now() >= deadline) return;
		await purge(row, () => Date.now() < deadline);
	}
}
type SnapshotComparison = NonNullable<CaptureEnqueueInput["comparison"]>;
interface ComparisonHead {
	readonly upload_id: string | null;
	readonly generation: number | null;
	readonly ever_finalized: number | null;
	readonly closed: number | null;
	readonly principal_id: string | null;
	readonly harness: string | null;
	readonly completed: number;
}
interface StoredEvidence {
	readonly content_hash: string | null;
	readonly bytes: number;
}
const COMPARISON_SLICE_BYTES = 64 * 1024;
const STORED_PAGE_BYTES = 384 * 1024;
const COMPARISON_STALL_MS = 30_000;
const COMPARISON_RUNNING_LIMIT = 2;
const COMPARISON_QUEUE_LIMIT = 8;
const COMPARISON_PRINCIPAL_LIMIT = 4;
const COMPARISON_FAILURE_LIMIT = 3;
const COMPARISON_FAILURE_ENTRIES = 1024;
interface ComparisonTicket {
	readonly start: () => void;
	readonly reject: (error: unknown) => void;
}
const snapshotComparisons = new Map<string, Promise<SnapshotComparison>>();
const comparisonControllers = new Set<AbortController>();
const comparisonQueue: ComparisonTicket[] = [];
const comparisonPrincipals = new Map<string, number>();
const comparisonFailures = new Map<string, number>();
let comparisonsRunning = 0;
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
const comparisonDeadline = () => new TranscriptCapturePressureError("transcript_capture_queue_deadline");
const comparisonQueueFull = () => new TranscriptCapturePressureError("transcript_capture_queue_full");
const uploadWorkShutdown = new AbortController();
export const hookUploadShutdown = uploadWorkShutdown.signal;
export function hookUploadWorkSignal(timeoutMs: number): AbortSignal {
	return AbortSignal.any([AbortSignal.timeout(timeoutMs), uploadWorkShutdown.signal]);
}
export function abortHookUploadWork(): void {
	if (!uploadWorkShutdown.signal.aborted) uploadWorkShutdown.abort(comparisonDeadline());
	for (const controller of comparisonControllers) controller.abort(comparisonDeadline());
	for (const ticket of comparisonQueue.splice(0)) ticket.reject(comparisonDeadline());
}
function leaveComparisonPrincipal(principal: string): void {
	const remaining = (comparisonPrincipals.get(principal) ?? 1) - 1;
	if (remaining > 0) comparisonPrincipals.set(principal, remaining);
	else comparisonPrincipals.delete(principal);
}
function startQueuedComparisons(): void {
	while (comparisonsRunning < COMPARISON_RUNNING_LIMIT) {
		const next = comparisonQueue.shift();
		if (!next) return;
		comparisonsRunning++;
		next.start();
	}
}
function admitComparison(principal: string): Promise<() => void> {
	if (uploadWorkShutdown.signal.aborted) return Promise.reject(comparisonDeadline());
	const held = comparisonPrincipals.get(principal) ?? 0;
	if (
		held >= COMPARISON_PRINCIPAL_LIMIT ||
		(comparisonsRunning >= COMPARISON_RUNNING_LIMIT && comparisonQueue.length >= COMPARISON_QUEUE_LIMIT)
	)
		return Promise.reject(comparisonQueueFull());
	comparisonPrincipals.set(principal, held + 1);
	return new Promise((resolve, reject) => {
		comparisonQueue.push({
			start: () => {
				let released = false;
				resolve(() => {
					if (released) return;
					released = true;
					comparisonsRunning--;
					leaveComparisonPrincipal(principal);
					startQueuedComparisons();
				});
			},
			reject: (error) => {
				leaveComparisonPrincipal(principal);
				reject(error);
			},
		});
		startQueuedComparisons();
	});
}
function comparisonFailureKey(scope: HookUploadScope, row: HookUploadRow): string {
	return JSON.stringify([scope.agentId, scope.fileId, row.upload_generation]);
}
function recordComparisonFailure(key: string): void {
	const failures = (comparisonFailures.get(key) ?? 0) + 1;
	comparisonFailures.delete(key);
	comparisonFailures.set(key, failures);
	for (const oldest of comparisonFailures.keys()) {
		if (comparisonFailures.size <= COMPARISON_FAILURE_ENTRIES) break;
		comparisonFailures.delete(oldest);
	}
}
function waitForComparison(pending: Promise<SnapshotComparison>, signal: AbortSignal): Promise<SnapshotComparison> {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		pending.then(
			(value) => {
				signal.removeEventListener("abort", abort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", abort);
				reject(error);
			},
		);
	});
}
async function storedEvidence(scope: HookUploadScope, signal: AbortSignal): Promise<StoredEvidence | null> {
	return (
		(await dbOwnerQuery<StoredEvidence | undefined>(
			{
				sql: "SELECT content_hash,length(CAST(content AS BLOB)) AS bytes FROM session_transcripts WHERE agent_id = ? AND session_key = ?",
				params: [scope.agentId, scope.sessionKey],
				result: "get",
				readonly: true,
			},
			{ ...read, signal },
		)) ?? null
	);
}
async function storedFingerprint(
	scope: HookUploadScope,
	evidence: StoredEvidence | null,
	signal: AbortSignal,
	progress: () => void,
): Promise<{ readonly fingerprint: CanonicalTranscriptFingerprint; readonly sha256: string }> {
	const fingerprint = new CanonicalTranscriptFingerprinter();
	const content = createHash("sha256");
	for (let offset = 0; evidence && offset < evidence.bytes; offset += STORED_PAGE_BYTES) {
		signal.throwIfAborted();
		const page = await dbOwnerQuery<{ page: string; content_hash: string | null } | undefined>(
			{
				sql: "SELECT hex(substr(CAST(content AS BLOB),?,?)) AS page,content_hash FROM session_transcripts WHERE agent_id = ? AND session_key = ?",
				params: [offset + 1, STORED_PAGE_BYTES, scope.agentId, scope.sessionKey],
				result: "get",
				readonly: true,
			},
			{ ...read, signal },
		);
		if (!page || page.content_hash !== evidence.content_hash) throw comparisonDeadline();
		const bytes = Buffer.from(page.page, "hex");
		content.update(bytes);
		fingerprint.write(bytes);
		progress();
		await yieldToEventLoop();
	}
	return { fingerprint: fingerprint.end(), sha256: content.digest("hex") };
}
async function compareHookSnapshot(
	scope: HookUploadScope,
	row: HookUploadRow,
	head: ComparisonHead,
): Promise<SnapshotComparison> {
	const release = await admitComparison(scope.principalId);
	const failureKey = comparisonFailureKey(scope, row);
	const uploadSize = row.upload_size ?? 0;
	const controller = new AbortController();
	const signal = controller.signal;
	let progressed = Date.now();
	const progress = () => {
		progressed = Date.now();
	};
	const watchdog = setInterval(() => {
		if (Date.now() - progressed > COMPARISON_STALL_MS) controller.abort(comparisonDeadline());
	}, 1000);
	comparisonControllers.add(controller);
	if (uploadWorkShutdown.signal.aborted) controller.abort(comparisonDeadline());
	try {
		signal.throwIfAborted();
		const evidence = await storedEvidence(scope, signal);
		progress();
		const stored = await storedFingerprint(scope, evidence, signal, progress);
		const comparison = new SnapshotCanonicalComparison(scope.harness, stored.fingerprint);
		for (let offset = 0; offset < uploadSize; ) {
			signal.throwIfAborted();
			const bytes = await hookUploadStaging.read(
				{ ...scope, generation: row.upload_generation, signal },
				offset,
				Math.min(TRANSCRIPT_READ_BYTES, uploadSize - offset),
			);
			progress();
			if (!bytes.length) throw new Error("source evidence truncated");
			for (let slice = 0; slice < bytes.length; slice += COMPARISON_SLICE_BYTES) {
				comparison.write(bytes.subarray(slice, slice + COMPARISON_SLICE_BYTES));
				progress();
				await yieldToEventLoop();
				signal.throwIfAborted();
			}
			offset += bytes.length;
		}
		signal.throwIfAborted();
		const extendsEvidence = comparison.end();
		const after = await storedEvidence(scope, signal);
		if (after?.content_hash !== evidence?.content_hash || after?.bytes !== evidence?.bytes) throw comparisonDeadline();
		comparisonFailures.delete(failureKey);
		return {
			headUploadId: head.upload_id ?? "",
			headGeneration: head.generation ?? 0,
			prefixSha256: evidence ? (evidence.content_hash ?? stored.sha256) : null,
			prefixBytes: evidence?.bytes ?? 0,
			result: extendsEvidence ? "extends" : "rewrite",
		};
	} catch (error) {
		const failure: unknown = signal.aborted ? signal.reason : error;
		if (failure instanceof TranscriptCapturePressureError && !uploadWorkShutdown.signal.aborted)
			recordComparisonFailure(failureKey);
		if (signal.aborted) throw signal.reason;
		if (error instanceof TranscriptRecordTooLargeError)
			return {
				headUploadId: head.upload_id ?? "",
				headGeneration: head.generation ?? 0,
				prefixSha256: null,
				prefixBytes: 0,
				result: "record_too_large",
			};
		throw error;
	} finally {
		clearInterval(watchdog);
		comparisonControllers.delete(controller);
		release();
	}
}
export async function prepareHookSnapshotComparison(
	scope: HookUploadScope,
	signal?: AbortSignal,
): Promise<CaptureEnqueueInput["comparison"]> {
	const row = await metadata(scope);
	if (row.storage_state !== "sealed" || row.base_offset > 0) return null;
	const head = await dbOwnerQuery<ComparisonHead | undefined>(
		{
			sql: "SELECT h.upload_id,h.generation,h.ever_finalized,h.closed,h.principal_id,h.harness,EXISTS (SELECT 1 FROM session_transcripts t WHERE t.agent_id = ? AND t.session_key = ? AND t.completed_at IS NOT NULL) AS completed FROM (SELECT 1) LEFT JOIN hook_transcript_heads h ON h.agent_id = ? AND h.session_key = ?",
			params: [scope.agentId, scope.sessionKey, scope.agentId, scope.sessionKey],
			result: "get",
			readonly: true,
		},
		read,
	);
	if (
		!head ||
		(!head.ever_finalized && !head.closed && !head.completed) ||
		(head.upload_id !== null && (head.principal_id !== scope.principalId || head.harness !== scope.harness))
	)
		return null;
	const key = JSON.stringify([scope.agentId, scope.fileId, row.upload_generation, head.upload_id, head.generation]);
	let pending = snapshotComparisons.get(key);
	if (!pending) {
		const started = compareHookSnapshot(scope, row, head);
		pending = started.finally(() => snapshotComparisons.delete(key));
		snapshotComparisons.set(key, pending);
	}
	try {
		return signal ? await waitForComparison(pending, signal) : await pending;
	} catch (error) {
		if (
			!(error instanceof TranscriptCapturePressureError) ||
			uploadWorkShutdown.signal.aborted ||
			signal?.aborted ||
			(comparisonFailures.get(comparisonFailureKey(scope, row)) ?? 0) < COMPARISON_FAILURE_LIMIT
		)
			throw error;
		return {
			headUploadId: head.upload_id ?? "",
			headGeneration: head.generation ?? 0,
			prefixSha256: null,
			prefixBytes: 0,
			result: "unavailable",
		};
	}
}
export async function cleanupRejectedHookSnapshot(scope: HookUploadScope): Promise<void> {
	const filter = stagedScopeFilter(scope, "");
	const row = await dbOwnerQuery<HookUploadRow | undefined>(
		{
			sql: `SELECT *, 1 AS expired FROM hook_transcript_uploads WHERE ${filter.sql} AND storage_state = 'purging'`,
			params: filter.params,
			result: "get",
			readonly: true,
		},
		read,
	);
	if (row) await purge(row, () => true);
}

export type HookUploadEndState =
	| (HookUploadRow & { readonly kind: "upload" })
	| {
			readonly kind: "receipt";
			readonly boundary: "turn" | "final";
			readonly id: string;
			readonly agent_id: string;
			readonly harness: string;
			readonly session_key: string;
			readonly result_json: string;
			readonly expired: number;
	  };
export async function getHookUploadForSessionEnd(principal: Principal, id: string): Promise<HookUploadEndState> {
	const row = await dbOwnerQuery<HookUploadEndState>(
		{
			sql: `SELECT CASE WHEN r.id IS NOT NULL THEN 'receipt' ELSE 'upload' END AS kind,
 COALESCE(r.id,u.id) AS id,COALESCE(r.agent_id,u.agent_id) AS agent_id,COALESCE(r.principal_id,u.principal_id) AS principal_id,
 COALESCE(r.credential_kind,u.credential_kind) AS credential_kind,COALESCE(r.credential_id,u.credential_id) AS credential_id,
 COALESCE(r.harness,u.harness) AS harness,COALESCE(r.session_key,u.session_key) AS session_key,COALESCE(r.sha256,u.sha256) AS sha256,
 COALESCE(r.result_json,u.result_json) AS result_json,u.upload_generation,u.upload_offset,u.upload_size,u.upload_digest,u.storage_state,u.content_hash,u.updated_at,COALESCE(r.boundary,u.boundary) AS boundary,u.base_offset,u.base_sha256,u.snapshot_generation,u.snapshot_size,u.snapshot_sha256,
 CASE WHEN r.id IS NOT NULL THEN r.consumed_at <= datetime('now','-7 days') ELSE (u.updated_at <= datetime('now','-24 hours') OR (u.storage_state = 'uploading' AND u.updated_at <= datetime('now','-${UNSEALED_IDLE_SECONDS} seconds'))) END AS expired
 FROM (SELECT ? AS id) target LEFT JOIN hook_transcript_receipts r ON r.id = target.id LEFT JOIN hook_transcript_uploads u ON u.id = target.id
 WHERE (r.id IS NOT NULL OR u.id IS NOT NULL) AND COALESCE(r.principal_id,u.principal_id) = ? AND COALESCE(r.credential_kind,u.credential_kind) = ? AND COALESCE(r.credential_id,u.credential_id) = ?`,
			params: [id, hookUploadPrincipalId(principal), principal.credential.kind, principal.credential.id],
			result: "get",
			readonly: true,
		},
		read,
	);
	if (!row) throw new HookUploadMissing();
	requireUploadAgent(principal, row.agent_id);
	if (row.kind === "receipt") {
		if (!row.expired) return row;
		await purgeExpiredHookUploads();
	} else if (!row.expired && row.storage_state !== "purging" && row.storage_state !== "purged") return row;
	else {
		const deadline = Date.now() + 5000;
		await purge(row, () => Date.now() < deadline);
	}
	throw new HookUploadMissing();
}
export async function getHookUpload(principal: Principal, id: string): Promise<HookUploadRow> {
	const row = await dbOwnerQuery<HookUploadRow>(
		{
			sql: `SELECT *, ${IDLE_UPLOAD_SQL} AS expired FROM hook_transcript_uploads WHERE id = ? AND principal_id = ? AND credential_kind = ? AND credential_id = ?`,
			params: [id, hookUploadPrincipalId(principal), principal.credential.kind, principal.credential.id],
			result: "get",
			readonly: true,
		},
		read,
	);
	if (!row) throw new HookUploadMissing();
	requireUploadAgent(principal, row.agent_id);
	if (
		(row.expired && row.storage_state !== "consumed") ||
		row.storage_state === "purging" ||
		row.storage_state === "purged"
	) {
		const deadline = Date.now() + 5000;
		await purge(row, () => Date.now() < deadline);
		throw new HookUploadMissing();
	}
	return row;
}
export async function createHookUpload(
	principal: Principal,
	agentId: string,
	input: {
		sessionKey: string;
		harness: string;
		totalBytes: number;
		sha256: string;
		boundary?: "turn" | "final";
		baseOffset?: number;
		baseSha256?: string;
	},
): Promise<{ readonly id: string; readonly upload_offset: number }> {
	requireUploadAgent(principal, agentId);
	await withWritePrincipal({ userId: principal.userId }, () =>
		admitWriteDestination(principal, agentId, input, "/api/hooks/session-end/uploads", undefined),
	);
	const boundary = input.boundary ?? "final",
		baseOffset = input.baseOffset ?? 0,
		baseSha256 = input.baseSha256 ?? createHash("sha256").digest("hex");
	if (!Number.isSafeInteger(baseOffset) || baseOffset < 0 || !/^[a-f0-9]{64}$/.test(baseSha256))
		throw new RangeError("Invalid transcript base");
	if (
		!Number.isSafeInteger(input.totalBytes) ||
		input.totalBytes < 0 ||
		input.totalBytes + baseOffset > HOOK_TRANSCRIPT_BYTES
	)
		throw new RangeError("Transcript exceeds upload byte limit");
	const receipt = await dbOwnerQuery<{ id: string; agent_id: string; size_bytes: number }>(
		{
			sql: "SELECT id,agent_id,size_bytes FROM hook_transcript_receipts WHERE principal_id = ? AND credential_kind = ? AND credential_id = ? AND agent_id = ? AND harness = ? AND session_key = ? AND sha256 = ? AND boundary = ? AND base_offset = ? AND base_sha256 = ? AND json_extract(result_json,'$.captureFailed') IS NOT 1 AND NOT EXISTS (SELECT 1 FROM hook_transcript_heads h WHERE h.agent_id = hook_transcript_receipts.agent_id AND h.session_key = hook_transcript_receipts.session_key AND (h.upload_id <> hook_transcript_receipts.id OR h.sha256 <> json_extract(hook_transcript_receipts.result_json,'$.transcriptSha256'))) AND consumed_at > datetime('now','-7 days') ORDER BY consumed_at DESC,id LIMIT 1",
			params: [
				hookUploadPrincipalId(principal),
				principal.credential.kind,
				principal.credential.id,
				agentId,
				input.harness,
				input.sessionKey,
				input.sha256,
				boundary,
				baseOffset,
				baseSha256,
			],
			result: "get",
			readonly: true,
		},
		read,
	);
	if (receipt) {
		if (receipt.agent_id !== agentId || receipt.size_bytes !== input.totalBytes) throw new HookUploadMissing();
		return { id: receipt.id, upload_offset: receipt.size_bytes };
	}
	const state = await dbOwnerQuery<{
		size_bytes: number | null;
		sha256: string | null;
		principal_id: string | null;
		harness: string | null;
		closed: number | null;
		completed: number;
	}>(
		{
			sql: "SELECT h.size_bytes,h.sha256,h.principal_id,h.harness,h.closed,EXISTS (SELECT 1 FROM session_transcripts t WHERE t.agent_id = ? AND t.session_key = ? AND t.completed_at IS NOT NULL) AS completed FROM (SELECT 1) LEFT JOIN hook_transcript_heads h ON h.agent_id = ? AND h.session_key = ?",
			params: [agentId, input.sessionKey, agentId, input.sessionKey],
			result: "get",
			readonly: true,
		},
		read,
	);
	const head = state?.size_bytes === null || state?.size_bytes === undefined ? null : state;
	const extendsHead = extendsHookHead(head, baseOffset, baseSha256);
	if (head && (head.principal_id !== hookUploadPrincipalId(principal) || head.harness !== input.harness))
		throw new TranscriptBaseMismatchError();
	if (boundary === "turn" && !extendsHead && (head?.closed || state?.completed) && (baseOffset > 0 || !head))
		throw new TranscriptSessionClosedError();
	if ((baseOffset > 0 && !extendsHead) || (baseOffset === 0 && baseSha256 !== createHash("sha256").digest("hex")))
		throw new TranscriptBaseMismatchError();
	await dbOwnerTransaction(
		[
			{
				sql: "DELETE FROM hook_transcript_uploads WHERE agent_id = ? AND principal_id = ? AND credential_kind = ? AND credential_id = ? AND harness = ? AND session_key = ? AND sha256 = ? AND boundary = ? AND base_offset = ? AND base_sha256 = ? AND storage_state = 'consumed' AND NOT EXISTS (SELECT 1 FROM hook_transcript_heads h WHERE h.agent_id = hook_transcript_uploads.agent_id AND h.upload_id = hook_transcript_uploads.id) AND NOT EXISTS (SELECT 1 FROM hook_transcript_uploads dependent WHERE dependent.principal_id = hook_transcript_uploads.principal_id AND dependent.agent_id = hook_transcript_uploads.agent_id AND dependent.harness = hook_transcript_uploads.harness AND dependent.session_key = hook_transcript_uploads.session_key AND json_extract(dependent.result_json,'$.baseUploadId') = hook_transcript_uploads.id)",
				params: [
					agentId,
					hookUploadPrincipalId(principal),
					principal.credential.kind,
					principal.credential.id,
					input.harness,
					input.sessionKey,
					input.sha256,
					boundary,
					baseOffset,
					baseSha256,
				],
				result: "run",
			},
		],
		write,
	);
	const existing = await dbOwnerQuery<HookUploadRow>(
		{
			sql: `SELECT *, ${IDLE_UPLOAD_SQL} AS expired FROM hook_transcript_uploads WHERE principal_id = ? AND agent_id = ? AND credential_kind = ? AND credential_id = ? AND harness = ? AND session_key = ? AND sha256 = ? AND boundary = ? AND base_offset = ? AND base_sha256 = ? AND (storage_state <> 'consumed' OR EXISTS (SELECT 1 FROM hook_transcript_heads h WHERE h.agent_id = hook_transcript_uploads.agent_id AND h.upload_id = hook_transcript_uploads.id))`,
			params: [
				hookUploadPrincipalId(principal),
				agentId,
				principal.credential.kind,
				principal.credential.id,
				input.harness,
				input.sessionKey,
				input.sha256,
				boundary,
				baseOffset,
				baseSha256,
			],
			result: "get",
			readonly: true,
		},
		read,
	);
	if (existing) {
		const row = await getHookUpload(principal, existing.id);
		if (row.agent_id !== agentId || (row.upload_size !== null && row.upload_size !== input.totalBytes))
			throw new HookUploadMissing();
		if (row.upload_size === null)
			await hookUploadStaging.begin({ ...hookUploadScope(row), generation: row.upload_generation }, input.totalBytes);
		return getHookUpload(principal, row.id);
	}
	await expireIdleUploads(hookUploadPrincipalId(principal));
	const id = crypto.randomUUID();
	await dbOwnerTransaction(
		[
			{
				sql: "INSERT INTO hook_transcript_uploads (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,boundary,base_offset,base_sha256) SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM (SELECT id FROM hook_transcript_uploads WHERE principal_id = ? AND (storage_state IN ('uploading','sealed','purging') OR (storage_state = 'consumed' AND reserved_bytes > 0)) LIMIT 8)) < 8 AND (SELECT COUNT(*) FROM (SELECT id FROM hook_transcript_uploads WHERE (storage_state IN ('uploading','sealed','purging') OR (storage_state = 'consumed' AND reserved_bytes > 0)) LIMIT 256)) < 256 AND (SELECT COALESCE(SUM(CASE WHEN upload_size IS NULL THEN ? ELSE reserved_bytes END),0) FROM hook_transcript_uploads WHERE principal_id = ? AND storage_state IN ('uploading','purging')) + ? <= ? ON CONFLICT DO NOTHING",
				params: [
					id,
					agentId,
					hookUploadPrincipalId(principal),
					principal.credential.kind,
					principal.credential.id,
					input.harness,
					input.sessionKey,
					input.sha256,
					boundary,
					baseOffset,
					baseSha256,
					hookUploadPrincipalId(principal),
					UNSEALED_RESERVATION_BYTES,
					hookUploadPrincipalId(principal),
					input.totalBytes +
						Math.ceil(input.totalBytes / TRANSCRIPT_CHUNK_BYTES) * HOOK_TRANSCRIPT_CHUNK_OVERHEAD_BYTES,
					UNSEALED_RESERVATION_BYTES,
				],
				result: "run",
			},
		],
		write,
	);
	const inserted = await dbOwnerQuery<{ id: string }>(
		{
			sql: "SELECT id FROM hook_transcript_uploads WHERE principal_id = ? AND agent_id = ? AND credential_kind = ? AND credential_id = ? AND harness = ? AND session_key = ? AND sha256 = ? AND boundary = ? AND base_offset = ? AND base_sha256 = ? AND (storage_state <> 'consumed' OR EXISTS (SELECT 1 FROM hook_transcript_heads h WHERE h.agent_id = hook_transcript_uploads.agent_id AND h.upload_id = hook_transcript_uploads.id))",
			params: [
				hookUploadPrincipalId(principal),
				agentId,
				principal.credential.kind,
				principal.credential.id,
				input.harness,
				input.sessionKey,
				input.sha256,
				boundary,
				baseOffset,
				baseSha256,
			],
			result: "get",
			readonly: true,
		},
		read,
	);
	if (!inserted) throw new HookUploadBusy();
	const row = await getHookUpload(principal, inserted.id);
	if (row.agent_id !== agentId) throw new HookUploadMissing();
	try {
		await hookUploadStaging.begin({ ...hookUploadScope(row), generation: row.upload_generation }, input.totalBytes);
	} catch (error) {
		if (row.id === id) {
			const filter = stagedScopeFilter(hookUploadScope(row), "");
			await dbOwnerTransaction(
				[
					{
						sql: `DELETE FROM hook_transcript_uploads WHERE ${filter.sql} AND upload_size IS NULL AND upload_offset = 0 AND reserved_bytes = 0 AND storage_state = 'uploading'`,
						params: filter.params,
						result: "run",
					},
				],
				write,
			);
		}
		throw error;
	}
	return getHookUpload(principal, row.id);
}

export function hookUploadResult(row: { readonly result_json: unknown }): SessionEndResponse | null {
	if (row.result_json === null) return null;
	if (typeof row.result_json !== "string") throw new Error("Invalid upload receipt");
	const result: unknown = JSON.parse(row.result_json);
	if (
		typeof result !== "object" ||
		result === null ||
		!("memoriesSaved" in result) ||
		result.memoriesSaved !== 0 ||
		!("queued" in result) ||
		typeof result.queued !== "boolean"
	)
		throw new Error("Invalid upload receipt");
	if ("reason" in result) throwRejectedSnapshotReason(result.reason);
	if ("reason" in result && result.reason === "upload_checksum_mismatch") throw new HookUploadChecksumMismatch();
	if (!result.queued)
		return {
			memoriesSaved: 0,
			queued: false,
			...("captureFailed" in result && result.captureFailed === true ? { captureFailed: true } : {}),
		};
	if (!("transcriptCaptureJobId" in result) || typeof result.transcriptCaptureJobId !== "string")
		throw new Error("Invalid upload receipt");
	const acknowledgment =
		"transcriptOffset" in result &&
		typeof result.transcriptOffset === "number" &&
		Number.isSafeInteger(result.transcriptOffset) &&
		result.transcriptOffset >= 0 &&
		"transcriptSha256" in result &&
		typeof result.transcriptSha256 === "string" &&
		/^[a-f0-9]{64}$/.test(result.transcriptSha256)
			? { transcriptOffset: result.transcriptOffset, transcriptSha256: result.transcriptSha256 }
			: {};
	return { memoriesSaved: 0, queued: true, transcriptCaptureJobId: result.transcriptCaptureJobId, ...acknowledgment };
}
export async function readHookUploadTranscript(
	agentId: string,
	jobId: string,
	uploadId: string,
	stopping?: AbortSignal,
): Promise<{ raw: string; sha256: string; sizeBytes: number; everFinalized: boolean }> {
	type Snapshot = HookUploadRow & {
		readonly base_upload_id: string | null;
		readonly canonical_base: number;
		readonly ever_finalized?: number;
	};
	const row = await dbOwnerQuery<Snapshot>(
		{
			sql: "SELECT *, json_extract(result_json,'$.preserveFinalizedHistory') AS ever_finalized,json_extract(result_json,'$.baseUploadId') AS base_upload_id,json_extract(result_json,'$.canonicalBase') AS canonical_base FROM hook_transcript_uploads WHERE id = ? AND agent_id = ? AND storage_state = 'consumed' AND json_extract(result_json,'$.transcriptCaptureJobId') = ?",
			params: [uploadId, agentId, jobId],
			result: "get",
			readonly: true,
		},
		read,
	);
	if (!row) throw new HookUploadMissing();
	const size = row.snapshot_size ?? row.upload_size;
	const expectedHash = row.snapshot_sha256 ?? row.sha256;
	if (size === null || size > HOOK_TRANSCRIPT_BYTES) throw new HookUploadMissing();
	const parts: Buffer[] = [];
	const hash = createHash("sha256");
	const timeout = AbortSignal.timeout(60_000);
	const signal = stopping ? AbortSignal.any([timeout, stopping]) : timeout;
	let sizeBytes = 0;
	const append = (bytes: Buffer) => {
		sizeBytes += bytes.length;
		if (sizeBytes > size) throw new Error("Transcript snapshot exceeds declared size");
		parts.push(bytes);
		hash.update(bytes);
	};
	const chunks = async (snapshot: Snapshot, generation: number, length: number): Promise<void> => {
		const scope = { ...hookUploadScope(snapshot), generation, signal };
		for (let offset = 0; offset < length; ) {
			const expected = Math.min(65536, length - offset);
			const bytes = await hookUploadStaging.read(scope, offset, expected);
			if (bytes.length !== expected) throw new Error("Transcript upload snapshot chunk is truncated");
			append(bytes);
			offset += bytes.length;
		}
	};
	const collect = async (snapshot: Snapshot, length: number, digest: string, depth: number): Promise<void> => {
		signal.throwIfAborted();
		if (depth > 128) throw new Error("Transcript snapshot reference limit exceeded");
		if (
			(snapshot.snapshot_size ?? snapshot.upload_size) !== length ||
			(snapshot.snapshot_sha256 ?? snapshot.sha256) !== digest
		)
			throw new TranscriptBaseMismatchError();
		if (snapshot.snapshot_generation !== null && snapshot.snapshot_generation > snapshot.upload_generation) {
			await chunks(snapshot, snapshot.snapshot_generation, length);
			return;
		}
		if (snapshot.base_offset > 0) {
			if (snapshot.canonical_base) {
				for (let offset = 0; offset < snapshot.base_offset; ) {
					signal.throwIfAborted();
					const length = Math.min(65536, snapshot.base_offset - offset);
					const canonical = await dbOwnerQuery<{ content: string }>(
						{
							sql: "SELECT COALESCE(hex(substr(CAST(content AS BLOB),?,?)),'') AS content FROM session_transcripts WHERE agent_id = ? AND session_key = ?",
							params: [offset + 1, length, agentId, row.session_key],
							result: "get",
							readonly: true,
						},
						read,
					);
					if (!canonical) throw new TranscriptBaseMismatchError();
					const bytes = Buffer.from(canonical.content, "hex");
					if (bytes.length !== length && !(bytes.length + 1 === length && offset + length === snapshot.base_offset))
						throw new TranscriptBaseMismatchError();
					append(bytes);
					if (bytes.length !== length) append(Buffer.from("\n"));
					offset += length;
				}
			} else if (typeof snapshot.base_upload_id === "string") {
				const parent = await dbOwnerQuery<Snapshot>(
					{
						sql: "SELECT *,json_extract(result_json,'$.baseUploadId') AS base_upload_id,json_extract(result_json,'$.canonicalBase') AS canonical_base FROM hook_transcript_uploads WHERE id = ? AND agent_id = ? AND principal_id = ? AND harness = ? AND session_key = ? AND storage_state = 'consumed'",
						params: [snapshot.base_upload_id, agentId, row.principal_id, row.harness, row.session_key],
						result: "get",
						readonly: true,
					},
					read,
				);
				if (!parent) throw new TranscriptBaseMismatchError();
				await collect(parent, snapshot.base_offset, snapshot.base_sha256, depth + 1);
			} else throw new TranscriptBaseMismatchError();
		}
		if (snapshot.upload_size === null) throw new HookUploadMissing();
		await chunks(snapshot, snapshot.upload_generation, snapshot.upload_size);
	};
	await collect(row, size, expectedHash, 0);
	const sha256 = hash.digest("hex");
	if (sha256 !== expectedHash || sizeBytes !== size) throw new Error("Transcript upload checksum mismatch");
	return { raw: Buffer.concat(parts).toString("utf8"), sha256, sizeBytes, everFinalized: row.ever_finalized === 1 };
}
