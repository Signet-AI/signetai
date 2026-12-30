import { createHash, randomUUID } from "node:crypto";
import { normalizeSessionKey, sessionKeyForms } from "../../sessions/end-state";
import { normalizeSkillName, SKILL_INVOCATION_BATCH_SIZE, type SkillInvocationRecord } from "./skill-invocations";
import { TranscriptCapturePressureError } from "./queue";
import type { WriteDb } from "../../db/owner/accessor";
import { prepareTypedStatement } from "../../db/owner/accessor";
import { attempt } from "@signet/core";
import { readScopeSql, type ReadScope } from "../../recall/scope/read-scope";
import {
	markSessionTranscriptCompletedInTx,
	admitSessionTranscriptInDb,
	commitLiveTurnRowsInTx,
	openRowTranscriptInTx,
	transcriptGenerationInDb,
	updateRowTranscriptInTx,
	writeSessionTranscriptRow,
	type SessionTranscriptWriteInput,
} from "../store/session-transcripts";
import type { TranscriptCaptureJobInput } from "./worker";
import { stagedScopeFilter } from "../import/staged-upload-owner";
import { TranscriptRecordTooLargeError } from "../store/canonical-stream";
import { canonicalSessionText, type TranscriptTurn, type TurnRebuild } from "../store/jsonl";
import {
	readHashlessLegacyText,
	readLegacyTranscriptRow,
	readTranscriptMetadata,
	readTranscriptPrefix,
	transcriptFilledSql,
	transcriptRangeSql,
	transcriptReadableSql,
	isTranscriptReadDb,
	type TranscriptReadPin,
	type WirePosition,
} from "../store/transcript-reader";
import {
	beginTurnStage,
	cleanTurnRows,
	publishTurnStage,
	stageTurnBatch,
	StaleTranscriptWrite,
	type Batch,
	type PlanSummary,
	type Stage,
	type TurnScope,
} from "../store/turn-rows";
export interface CaptureEnqueueInput {
	readonly input: TranscriptCaptureJobInput;
	readonly source: { readonly path: string; readonly sizeBytes: number; readonly mtimeMs: number } | null;
	readonly sourceIdentity: string;
	readonly sourceSha256: string | null;
	readonly id: string;
	readonly createdAt: string;
	readonly maxAttempts: number;
	readonly canonicalBase?: boolean;
	readonly preserveFinalizedHistory?: boolean;
	readonly snapshotBaseId?: string;
	readonly comparison?: {
		readonly headUploadId: string;
		readonly headGeneration: number;
		readonly prefixStamp: string | null;
		readonly hashlessLegacySha256?: string;
		readonly result: "extends" | "rewrite" | "unavailable" | "record_too_large";
	} | null;
}
const MAX_INLINE_CAPTURE_BYTES = 4 * 1024 * 1024;
const MAX_INLINE_CAPTURE_TOTAL_BYTES = 64 * 1024 * 1024;
export const CAPTURE_CRASH_QUARANTINE_BOUND = 2;
export const LIVE_INDEX_IDENTITY_PREFIX = "live-index:";
export const LIVE_INDEX_RANGE_SQL = "source_identity >= 'live-index:' AND source_identity < 'live-index;'";
const CRASH_REASON_PREFIX = "crashed_daemon (";
export const CRASH_MARKER_SQL = `substr(COALESCE(error, ''), 1, ${CRASH_REASON_PREFIX.length}) = '${CRASH_REASON_PREFIX}'`;
function captureCrashCount(error: string | null): number {
	if (!error?.startsWith(CRASH_REASON_PREFIX)) return 0;
	const count = Number.parseInt(error.slice(CRASH_REASON_PREFIX.length), 10);
	return Number.isSafeInteger(count) && count > 0 ? count : 0;
}
function crashReason(crashes: number, quarantined: boolean): string {
	const reason = `${CRASH_REASON_PREFIX}${crashes}/${CAPTURE_CRASH_QUARANTINE_BOUND}): the daemon exited while this capture was processing`;
	return quarantined ? `${reason}; quarantined until an operator retries it` : reason;
}
const scalarString = (value: unknown): string | null =>
	typeof value === "string" && value.trim().length > 0 ? value : null;
function inlineBytes(transcript: string, raw: string | null): number {
	return Buffer.byteLength(transcript) + Buffer.byteLength(raw ?? "");
}
const PROGRESSABLE_CAPTURE_SQL =
	"(status IN ('pending', 'deferred', 'processing') OR (status = 'failed' AND attempts < max_attempts))";
function existingInlineBytes(db: WriteDb, agentId: string, excludeId: string | null): number {
	return (
		prepareTypedStatement<{ bytes: number }>(
			db,
			`SELECT COALESCE(SUM(length(CAST(transcript AS BLOB)) + length(CAST(COALESCE(raw_transcript, '') AS BLOB))), 0) AS bytes FROM transcript_capture_jobs WHERE agent_id = ? AND ${PROGRESSABLE_CAPTURE_SQL} AND (? IS NULL OR id <> ?)`,
		).get(agentId, excludeId, excludeId)?.bytes ?? 0
	);
}
export class TranscriptCaptureBacklogFullError extends Error {
	readonly code = "TRANSCRIPT_CAPTURE_BACKLOG_FULL" as const;
	readonly retryable = true as const;
	constructor(limitBytes: number) {
		super(`inline transcript capture budget exceeded (${limitBytes} bytes)`);
		this.name = "TranscriptCaptureBacklogFullError";
	}
}
function enqueue(db: WriteDb, prepared: CaptureEnqueueInput): string | null {
	const { input, source, sourceIdentity, sourceSha256, id, createdAt, maxAttempts } = prepared;
	const rawTranscript = input.rawTranscript ?? null;
	let resolvedId: string | null = id;
	const existing = prepareTypedStatement<{
		id: string;
		status: string;
		source_sha256: string | null;
		source_size_bytes: number | null;
		source_mtime_ms: number | null;
		completed_at: string | null;
		ended_at: string | null;
	}>(
		db,
		`SELECT id, status, source_sha256, source_size_bytes, source_mtime_ms, completed_at, ended_at FROM transcript_capture_jobs WHERE agent_id = ? AND source_identity = ? ORDER BY created_at ASC LIMIT 1`,
	).get(input.agentId, sourceIdentity);
	resolvedId = scalarString(existing?.id) ?? id;
	const sameGeneration =
		Boolean(existing?.id) &&
		existing?.status !== "dead" &&
		(source
			? (existing?.status === "pending" || existing?.status === "processing") &&
				existing?.source_size_bytes === source.sizeBytes &&
				existing?.source_mtime_ms === source.mtimeMs
			: existing?.source_sha256 === sourceSha256);
	if (sameGeneration) return resolvedId;

	const inline = !source && Boolean(input.transcript.trim() || rawTranscript?.trim());
	const storedTranscript = inline ? input.transcript : "";
	const storedRaw = inline ? rawTranscript : null;
	const payloadBytes = inlineBytes(storedTranscript, storedRaw);
	if (payloadBytes > MAX_INLINE_CAPTURE_BYTES) {
		throw new Error(`inline transcript capture exceeds ${MAX_INLINE_CAPTURE_BYTES} bytes; provide transcriptPath`);
	}
	if (
		existingInlineBytes(db, input.agentId, existing?.id ? String(existing.id) : null) + payloadBytes >
		MAX_INLINE_CAPTURE_TOTAL_BYTES
	) {
		throw new TranscriptCaptureBacklogFullError(MAX_INLINE_CAPTURE_TOTAL_BYTES);
	}
	const preservedCompletedAt =
		source && (!input.upload || existing?.ended_at !== null) ? scalarString(existing?.completed_at) : null;

	const capturedAt = input.capturedAt;
	if (existing?.id) {
		db.prepare(
			`UPDATE transcript_capture_jobs
		 SET harness = ?, session_key = ?, session_id = ?, project = ?,
		     transcript = ?, raw_transcript = ?, transcript_path = ?,
		     source_sha256 = ?, source_size_bytes = ?, source_mtime_ms = ?,
		     source_format = NULL, audit_path = NULL, captured_at = ?, ended_at = ?,
		     summary_status = 'not_requested',
		     status = CASE WHEN status = 'quarantined' THEN 'quarantined' ELSE 'pending' END,
		     attempts = CASE WHEN status = 'quarantined' THEN attempts ELSE 0 END,
		     max_attempts = ?, completed_at = ?,
		     error = CASE WHEN ${CRASH_MARKER_SQL} THEN error ELSE NULL END, updated_at = ?
		 WHERE id = ?`,
		).run(
			input.harness,
			input.sessionKey,
			input.sessionId,
			input.project,
			storedTranscript,
			storedRaw,
			source?.path ?? null,
			sourceSha256,
			source?.sizeBytes ?? null,
			source?.mtimeMs ?? null,
			capturedAt,
			input.endedAt,
			maxAttempts,
			preservedCompletedAt,
			createdAt,
			resolvedId,
		);
		return resolvedId;
	}
	db.prepare(
		`INSERT INTO transcript_capture_jobs (
		id, agent_id, harness, session_key, session_id, project, transcript, raw_transcript,
		transcript_path, source_identity, source_sha256, source_size_bytes, source_mtime_ms,
		source_format, audit_path, captured_at, ended_at, summary_status, status, attempts,
		max_attempts, created_at, updated_at, lifecycle_token
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 'not_requested', 'pending', 0, ?, ?, ?, ?)`,
	).run(
		id,
		input.agentId,
		input.harness,
		input.sessionKey,
		input.sessionId,
		input.project,
		storedTranscript,
		storedRaw,
		source?.path ?? null,
		sourceIdentity,
		sourceSha256,
		source?.sizeBytes ?? null,
		source?.mtimeMs ?? null,
		capturedAt,
		input.endedAt,
		maxAttempts,
		createdAt,
		createdAt,
		randomUUID(),
	);
	return resolvedId;
}
function distinctLiveTimes(
	db: WriteDb,
	agentId: string,
	sessionKey: string,
	capturedAt: string,
	createdAt: string,
): { readonly capturedAt: string; readonly createdAt: string } {
	const latest = prepareTypedStatement<{ captured_at: string | null; created_at: string | null }>(
		db,
		`SELECT MAX(captured_at) AS captured_at, MAX(created_at) AS created_at FROM transcript_capture_jobs WHERE agent_id = ? AND session_key IS ? AND ${LIVE_TURNS_RANGE_SQL}`,
	).get(agentId, sessionKey);
	const after = (value: string, previous: string | null | undefined) =>
		!previous || previous < value ? value : new Date(Date.parse(previous) + 1).toISOString();
	return { capturedAt: after(capturedAt, latest?.captured_at), createdAt: after(createdAt, latest?.created_at) };
}
export class TranscriptSessionClosedError extends Error {
	readonly code = "session_closed";
	constructor() {
		super("Transcript session closed");
	}
}
export class TranscriptBaseMismatchError extends Error {
	readonly code = "transcript_base_mismatch";
	constructor() {
		super("Transcript base mismatch");
	}
}
export class TranscriptRewriteOnClosedSessionError extends Error {
	readonly code = "transcript_rewrite_on_closed_session";
	constructor() {
		super("Transcript rewrite on closed session");
	}
}
export class TranscriptComparisonUnavailableError extends Error {
	readonly code = "transcript_comparison_unavailable";
	constructor() {
		super("Transcript comparison unavailable");
	}
}
const REJECTED_SNAPSHOT_REASONS = [
	[TranscriptSessionClosedError, "session_closed"],
	[TranscriptBaseMismatchError, "transcript_base_mismatch"],
	[TranscriptRewriteOnClosedSessionError, "transcript_rewrite_on_closed_session"],
	[TranscriptComparisonUnavailableError, "transcript_comparison_unavailable"],
	[TranscriptRecordTooLargeError, "transcript_record_too_large"],
] as const;
export function rejectedSnapshotReason(error: unknown): string | null {
	return REJECTED_SNAPSHOT_REASONS.find(([type]) => error instanceof type)?.[1] ?? null;
}
export function throwRejectedSnapshotReason(reason: unknown): void {
	const match = REJECTED_SNAPSHOT_REASONS.find(([, code]) => code === reason);
	if (match) throw new match[0]();
}
function canonicalHookBase(content: Uint8Array, offset: number, sha256: string): Buffer | null {
	const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
	for (const candidate of [
		bytes.subarray(0, offset),
		...(bytes.length + 1 === offset ? [Buffer.concat([bytes, Buffer.from("\n")])] : []),
	]) {
		if (candidate.length === offset && createHash("sha256").update(candidate).digest("hex") === sha256)
			return candidate;
	}
	return null;
}
export function extendsHookHead(
	head: { readonly size_bytes: number | null; readonly sha256: string | null } | null | undefined,
	baseOffset: number,
	baseSha256: string,
): boolean {
	if (!head || baseOffset <= 0) return false;
	return head.size_bytes === baseOffset && head.sha256 === baseSha256;
}
function composeHookSnapshot(db: WriteDb, prepared: CaptureEnqueueInput): CaptureEnqueueInput {
	const scope = prepared.input.upload;
	if (!scope || !prepared.source) return prepared;
	const filter = stagedScopeFilter(scope, "");
	const row = prepareTypedStatement<{
		base_offset: number;
		base_sha256: string;
		boundary: "turn" | "final";
		upload_generation: number;
		upload_size: number;
	}>(
		db,
		`SELECT base_offset,base_sha256,boundary,upload_generation,upload_size FROM hook_transcript_uploads WHERE ${filter.sql}`,
	).get(...filter.params);
	if (!row) throw new Error("Transcript upload not found");
	const head = prepareTypedStatement<{
		upload_id: string;
		size_bytes: number;
		sha256: string;
		principal_id: string;
		harness: string;
		generation: number;
		closed: number;
		ever_finalized: number;
	}>(
		db,
		"SELECT upload_id,size_bytes,sha256,principal_id,harness,generation,closed,ever_finalized FROM hook_transcript_heads WHERE agent_id = ? AND session_key = ?",
	).get(scope.agentId, scope.sessionKey);
	const closed =
		!extendsHookHead(head, row.base_offset, row.base_sha256) &&
		Boolean(
			head?.closed ||
				prepareTypedStatement<{ closed: number }>(
					db,
					"SELECT 1 AS closed FROM session_transcripts WHERE agent_id = ? AND session_key = ? AND completed_at IS NOT NULL LIMIT 1",
				).get(scope.agentId, scope.sessionKey),
		);
	if (head && (head.principal_id !== scope.principalId || head.harness !== scope.harness))
		throw new TranscriptBaseMismatchError();
	if (row.boundary === "turn" && closed && (row.base_offset > 0 || !head)) throw new TranscriptSessionClosedError();
	if (row.base_offset > 0 && (!head || head.size_bytes !== row.base_offset || head.sha256 !== row.base_sha256))
		throw new TranscriptBaseMismatchError();
	const fullSize = row.base_offset + row.upload_size;
	if (!Number.isSafeInteger(fullSize) || fullSize > 256 * 1024 * 1024)
		throw new Error("Transcript snapshot exceeds byte limit");
	const version = (head?.generation ?? 0) + 1;
	const stored =
		row.base_offset > 0 ? readTranscriptPrefix(db, scope.agentId, scope.sessionKey, row.base_offset) : undefined;
	const canonicalBase = stored ? canonicalHookBase(stored, row.base_offset, row.base_sha256) : null;
	const hash = createHash("sha256");
	const deadline = Date.now() + 5000;
	const read = prepareTypedStatement<{ content: string; checksum: string }>(
		db,
		"SELECT hex(content) AS content,checksum FROM hook_transcript_chunks WHERE agent_id = ? AND file_id = ? AND generation = ? AND byte_offset = ?",
	);
	const readChunks = (id: string, generation: number, size: number, sink: (bytes: Buffer) => void) => {
		for (let offset = 0; offset < size; ) {
			if (Date.now() > deadline) throw new Error("Transcript snapshot composition deadline exceeded");
			const chunk = read.get(scope.agentId, id, generation, offset);
			if (!chunk) throw new TranscriptBaseMismatchError();
			const bytes = Buffer.from(chunk.content, "hex");
			if (
				!bytes.length ||
				bytes.length > size - offset ||
				createHash("sha256").update(bytes).digest("hex") !== chunk.checksum
			)
				throw new Error("Transcript snapshot source checksum mismatch");
			sink(bytes);
			offset += bytes.length;
		}
	};
	const copyChunks = (id: string, generation: number, size: number) =>
		readChunks(id, generation, size, (bytes) => hash.update(bytes));
	if ((closed || head?.ever_finalized) && row.base_offset === 0) {
		const proof = prepared.comparison;
		if (proof?.result === "unavailable") throw new TranscriptComparisonUnavailableError();
		if (proof?.result === "record_too_large") throw new TranscriptRecordTooLargeError();
		if (!proof || proof.headUploadId !== (head?.upload_id ?? "") || proof.headGeneration !== (head?.generation ?? 0))
			throw new TranscriptBaseMismatchError();
		const prefix = readTranscriptMetadata(db, scope.agentId, scope.sessionKey);
		if ((prefix?.pin.stamp ?? null) !== proof.prefixStamp) throw new TranscriptBaseMismatchError();
		if (prefix?.pin.mode === 0 && prefix.changeMarker === null) {
			const text = readHashlessLegacyText(db, prefix.pin);
			if (text === undefined) throw new TranscriptBaseMismatchError();
			const sha = createHash("sha256").update(text).digest("hex");
			if (sha !== proof.hashlessLegacySha256) throw new TranscriptBaseMismatchError();
			db.prepare(
				"UPDATE session_transcripts SET content_hash=? WHERE agent_id=? AND session_key=? AND turn_storage=0 AND content_hash IS NULL",
			).run(sha, scope.agentId, scope.sessionKey);
		}
		if (proof.result !== "extends") throw new TranscriptRewriteOnClosedSessionError();
	}
	const copySnapshot = (id: string, size: number, sha256: string, depth: number): void => {
		if (depth > 128 || Date.now() > deadline) throw new TranscriptCapturePressureError("transcript_capture_queue_full");
		const canonical = stored ? canonicalHookBase(stored, size, sha256) : null;
		if (canonical) {
			hash.update(canonical);
			return;
		}
		const parent = prepareTypedStatement<{
			base_offset: number;
			base_sha256: string;
			base_upload_id: string | null;
			upload_generation: number;
			upload_size: number;
			snapshot_generation: number | null;
			snapshot_size: number | null;
			snapshot_sha256: string | null;
			sha256: string;
		}>(
			db,
			"SELECT base_offset,base_sha256,json_extract(result_json,'$.baseUploadId') AS base_upload_id,upload_generation,upload_size,snapshot_generation,snapshot_size,snapshot_sha256,sha256 FROM hook_transcript_uploads WHERE id = ? AND agent_id = ? AND principal_id = ? AND harness = ? AND session_key = ? AND storage_state = 'consumed'",
		).get(id, scope.agentId, scope.principalId, scope.harness, scope.sessionKey);
		if (
			!parent ||
			(parent.snapshot_size ?? parent.upload_size) !== size ||
			(parent.snapshot_sha256 ?? parent.sha256) !== sha256
		)
			throw new TranscriptBaseMismatchError();
		if (parent.snapshot_generation !== null && parent.snapshot_generation > parent.upload_generation) {
			copyChunks(id, parent.snapshot_generation, size);
			return;
		}
		if (parent.base_offset > 0) {
			if (typeof parent.base_upload_id === "string")
				copySnapshot(parent.base_upload_id, parent.base_offset, parent.base_sha256, depth + 1);
			else {
				const prefix = stored ? canonicalHookBase(stored, parent.base_offset, parent.base_sha256) : null;
				if (!prefix) throw new TranscriptBaseMismatchError();
				hash.update(prefix);
			}
		}
		copyChunks(id, parent.upload_generation, parent.upload_size);
	};
	if (canonicalBase) hash.update(canonicalBase);
	else if (row.base_offset > 0 && head) copySnapshot(head.upload_id, row.base_offset, row.base_sha256, 0);
	if (hash.copy().digest("hex") !== row.base_sha256) throw new TranscriptBaseMismatchError();
	if (row.base_offset > 0) copyChunks(scope.fileId, row.upload_generation, row.upload_size);
	const sha256 = row.base_offset > 0 ? hash.digest("hex") : prepared.sourceSha256;
	if (!sha256) throw new Error("Missing snapshot checksum");
	db.prepare(
		`UPDATE hook_transcript_uploads SET snapshot_generation = ?,snapshot_size = ?,snapshot_sha256 = ?,content_hash = ?,size_bytes = ? WHERE ${filter.sql}`,
	).run(row.upload_generation, fullSize, sha256, sha256, fullSize, ...filter.params);
	db.prepare(
		"INSERT INTO hook_transcript_heads(agent_id,session_key,principal_id,harness,upload_id,size_bytes,sha256,generation,closed) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(agent_id,session_key) DO UPDATE SET upload_id = excluded.upload_id,size_bytes = excluded.size_bytes,sha256 = excluded.sha256,generation = excluded.generation,closed = excluded.closed",
	).run(
		scope.agentId,
		scope.sessionKey,
		scope.principalId,
		scope.harness,
		scope.fileId,
		fullSize,
		sha256,
		version,
		row.boundary === "final" ? 1 : 0,
	);
	return {
		...prepared,
		source: { ...prepared.source, sizeBytes: fullSize, mtimeMs: version },
		canonicalBase: Boolean(canonicalBase),
		preserveFinalizedHistory: Boolean(head?.ever_finalized || closed),
		...(row.base_offset > 0 && head && !canonicalBase ? { snapshotBaseId: head.upload_id } : {}),
		sourceSha256: sha256,
		input: { ...prepared.input, endedAt: row.boundary === "turn" ? null : prepared.input.endedAt },
	};
}

export function discardRejectedHookSnapshotInTx(db: WriteDb, prepared: CaptureEnqueueInput, error: unknown): boolean {
	const scope = prepared.input.upload;
	const reason = rejectedSnapshotReason(error);
	if (!scope || !reason) return false;
	const filter = stagedScopeFilter(scope, "");
	db.prepare(
		`INSERT OR IGNORE INTO hook_transcript_receipts (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,size_bytes,boundary,base_offset,base_sha256,result_json) SELECT id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,upload_size,boundary,base_offset,base_sha256,json_object('memoriesSaved',0,'queued',json('false'),'captureFailed',json('true'),'reason',?) FROM hook_transcript_uploads WHERE ${filter.sql} AND storage_state = 'sealed'`,
	).run(reason, ...filter.params);
	db.prepare(
		`UPDATE hook_transcript_uploads SET storage_state = 'purging', reserved_bytes = 0, upload_generation = upload_generation + 1, result_json = json_object('memoriesSaved',0,'queued',json('false'),'captureFailed',json('true'),'reason',?) WHERE ${filter.sql} AND storage_state = 'sealed'`,
	).run(reason, ...filter.params);
	return true;
}

export function enqueueTranscriptCaptureInTx(db: WriteDb, prepared: CaptureEnqueueInput): string | null {
	const scope = prepared.input.upload;
	const filter = scope ? stagedScopeFilter(scope, "") : null;
	if (
		scope &&
		(scope.agentId !== prepared.input.agentId ||
			scope.harness !== prepared.input.harness ||
			scope.sessionKey !== prepared.input.sessionKey ||
			prepared.source?.path !== `signet-upload:${scope.fileId}`)
	)
		throw new Error("Transcript upload binding mismatch");
	if (filter) {
		const row = prepareTypedStatement<{
			storage_state: string;
			result_json: string | null;
			sha256: string;
			upload_size: number | null;
		}>(
			db,
			`SELECT storage_state,result_json,sha256,upload_size FROM hook_transcript_uploads WHERE ${filter.sql} AND (storage_state = 'consumed' OR updated_at > datetime('now','-24 hours')) UNION ALL SELECT 'consumed' AS storage_state,result_json,sha256,size_bytes AS upload_size FROM hook_transcript_receipts WHERE ${filter.sql} AND consumed_at > datetime('now','-7 days') LIMIT 1`,
		).get(...filter.params, ...filter.params);
		if (!row) throw new Error("Transcript upload not found");
		if (row.result_json !== null) {
			const result: unknown = JSON.parse(row.result_json);
			if (typeof result !== "object" || result === null || !("queued" in result))
				throw new Error("Invalid upload receipt");
			if ("reason" in result) throwRejectedSnapshotReason(result.reason);
			if (result.queued === false) return null;
			if ("transcriptCaptureJobId" in result && typeof result.transcriptCaptureJobId === "string")
				return result.transcriptCaptureJobId;
			throw new Error("Invalid upload receipt");
		}
		if (row.storage_state !== "sealed") throw new Error("Transcript upload is not sealed");
		if (row.sha256 !== prepared.sourceSha256 || row.upload_size !== prepared.source?.sizeBytes)
			throw new Error("Transcript upload metadata mismatch");
	}
	if (!admitSessionTranscriptInDb(db, prepared.input)) return null;
	prepared = composeHookSnapshot(db, prepared);
	const id = enqueue(db, prepared);
	if (filter) {
		const receipt = JSON.stringify({
			memoriesSaved: 0,
			queued: Boolean(id),
			...(prepared.canonicalBase ? { canonicalBase: true } : {}),
			preserveFinalizedHistory: prepared.preserveFinalizedHistory === true,
			...(prepared.snapshotBaseId ? { baseUploadId: prepared.snapshotBaseId } : {}),
			transcriptOffset: prepared.source?.sizeBytes,
			transcriptSha256: prepared.sourceSha256,
			...(id ? { transcriptCaptureJobId: id } : {}),
		});
		const published = prepareTypedStatement<{ id: string }>(
			db,
			`UPDATE hook_transcript_uploads SET storage_state = CASE WHEN ? IS NULL THEN 'sealed' ELSE 'consumed' END, result_json = ?, reserved_bytes = CASE WHEN ? IS NULL THEN reserved_bytes ELSE (SELECT COALESCE(SUM(length(content)),0) FROM hook_transcript_chunks WHERE file_id = hook_transcript_uploads.id AND agent_id = hook_transcript_uploads.agent_id) END, updated_at = datetime('now') WHERE ${filter.sql} AND storage_state = 'sealed' RETURNING id`,
		).get(id, receipt, id, ...filter.params);
		if (!published) throw new Error("Transcript upload receipt was not published");
	}
	return id;
}

interface HookUploadPurgeBatch {
	readonly pending: boolean;
	readonly removed: number;
}

export function detachHookUploadSessionBatchInTx(
	db: WriteDb,
	agentId: string,
	sessionKey: string,
): HookUploadPurgeBatch {
	const keys = sessionKeyForms(sessionKey);
	db.prepare(
		"INSERT OR IGNORE INTO session_transcript_deleted_sources (agent_id,session_key,generation,kind,id) SELECT agent_id,session_key,0,'hook-upload',id FROM hook_transcript_uploads WHERE agent_id = ? AND session_key IN (?,?) LIMIT 16",
	).run(agentId, ...keys);
	const uploads = db
		.prepare(
			"DELETE FROM hook_transcript_uploads WHERE agent_id = ? AND id IN (SELECT id FROM session_transcript_deleted_sources WHERE agent_id = ? AND session_key IN (?,?) AND generation = 0 AND kind = 'hook-upload')",
		)
		.run(agentId, agentId, ...keys).changes;
	const receipts = db
		.prepare(
			"DELETE FROM hook_transcript_receipts WHERE agent_id = ? AND id IN (SELECT id FROM hook_transcript_receipts WHERE agent_id = ? AND session_key IN (?,?) LIMIT 16)",
		)
		.run(agentId, agentId, ...keys).changes;
	const remaining = db
		.prepare(
			"SELECT 1 FROM hook_transcript_uploads WHERE agent_id = ? AND session_key IN (?,?) UNION ALL SELECT 1 FROM hook_transcript_receipts WHERE agent_id = ? AND session_key IN (?,?) LIMIT 1",
		)
		.get(agentId, ...keys, agentId, ...keys);
	if (remaining) return { pending: true, removed: uploads + receipts };
	const heads = db
		.prepare("DELETE FROM hook_transcript_heads WHERE agent_id = ? AND session_key IN (?,?)")
		.run(agentId, ...keys).changes;
	return { pending: false, removed: uploads + receipts + heads };
}

export function purgeHookUploadSessionBatchInTx(
	db: WriteDb,
	agentId: string,
	sessionKey: string,
): HookUploadPurgeBatch {
	const keys = sessionKeyForms(sessionKey);
	const rows = prepareTypedStatement<{ file_id: string }>(
		db,
		"DELETE FROM hook_transcript_chunks WHERE (agent_id,file_id,generation,byte_offset) IN (SELECT c.agent_id,c.file_id,c.generation,c.byte_offset FROM session_transcript_deleted_sources d JOIN hook_transcript_chunks c ON c.agent_id = d.agent_id AND c.file_id = d.id WHERE d.agent_id = ? AND d.session_key IN (?,?) AND d.generation = 0 AND d.kind = 'hook-upload' LIMIT 16) RETURNING file_id",
	).all(agentId, ...keys);
	if (rows.length) return { pending: true, removed: rows.length };
	const journals = db
		.prepare(
			"DELETE FROM session_transcript_deleted_sources WHERE (agent_id,session_key,generation,kind,id) IN (SELECT agent_id,session_key,generation,kind,id FROM session_transcript_deleted_sources WHERE agent_id = ? AND session_key IN (?,?) AND generation = 0 AND kind = 'hook-upload' LIMIT 16)",
		)
		.run(agentId, ...keys).changes;
	return { pending: journals > 0, removed: 0 };
}

export interface LiveIndexTarget {
	readonly agentId: string;
	readonly sessionKey: string;
	readonly harness: string;
	readonly project: string | null;
}
export interface LiveTurnIntent extends LiveIndexTarget {
	readonly lifecycleToken: string;
	readonly id: string;
	readonly sourceIdentity: string;
	readonly sourceSha256: string;
	readonly transcript: string;
	readonly rawTranscript: string;
	readonly capturedAt: string;
}
const LIVE_TURN_MAX_ATTEMPTS = 5;
export type LiveTurnDropReason = "backlog_full" | "speaker_conflict";
export const LIVE_TURN_DROP_REASONS = [
	"backlog_full",
	"speaker_conflict",
] as const satisfies readonly LiveTurnDropReason[];
export const LIVE_TURN_DROPPED_MARKER = "[signet: turn not captured (backlog full)]";
const LIVE_TURN_DROPS: Record<LiveTurnDropReason, { readonly marker: string; readonly error: string }> = {
	backlog_full: {
		marker: LIVE_TURN_DROPPED_MARKER,
		error: "transcript capture backlog full: the turn was not captured",
	},
	speaker_conflict: {
		marker: "[signet: turn not captured (speaker conflict)]",
		error: "transcript capture speaker conflict: the session belongs to another speaker, so the turn was not captured",
	},
};
function liveTurnDropReason(value: unknown): LiveTurnDropReason | null {
	return value === "backlog_full" || value === "speaker_conflict" ? value : null;
}
export type LiveTurnRecordOutcome = "inline" | "pending" | "deferred" | "dropped" | "rejected";
export interface LiveTurnRecordInput {
	readonly action: "record-turn";
	readonly at: string;
	readonly intent: LiveTurnIntent;
	readonly inline: boolean;
	readonly admit: boolean;
}
function liveTurnAuthorOf(raw: string | null): { readonly userId: string | null; readonly credential: string } | null {
	const parsed: unknown = raw ? attempt(() => JSON.parse(raw)) : null;
	const author = typeof parsed === "object" && parsed !== null && "author" in parsed ? parsed.author : null;
	if (typeof author !== "object" || author === null || !("userId" in author) || !("credential" in author)) return null;
	const { userId, credential } = author;
	if ((userId !== null && typeof userId !== "string") || typeof credential !== "string") return null;
	return { userId, credential };
}
function droppedLiveTurnPayload(raw: string, reason: LiveTurnDropReason): string {
	const parsed: unknown = attempt(() => JSON.parse(raw));
	const author = typeof parsed === "object" && parsed !== null && "author" in parsed ? parsed.author : null;
	return JSON.stringify({
		schema: "signet.live-turns.v1",
		author,
		dropped: reason,
		turns: liveTurnsOf(raw).map((turn) => ({ role: turn.role, content: "" })),
	});
}
function sessionHasDeferredLiveTurn(db: WriteDb, agentId: string, sessionKey: string): boolean {
	return Boolean(
		prepareTypedStatement<{ found: number }>(
			db,
			`SELECT 1 AS found FROM transcript_capture_jobs WHERE agent_id = ? AND session_key IS ? AND status = 'deferred' AND ${LIVE_TURNS_RANGE_SQL} LIMIT 1`,
		).get(agentId, sessionKey),
	);
}
function recordLiveTurnInTx(db: WriteDb, input: LiveTurnRecordInput): LiveTurnRecordOutcome {
	const { intent, at } = input;
	if (
		input.admit &&
		!admitSessionTranscriptInDb(db, {
			agentId: intent.agentId,
			sessionKey: intent.sessionKey,
			capturedAt: intent.capturedAt,
			live: true,
		})
	)
		return "rejected";
	promoteDeferredLiveTurnsInTx(db, intent.agentId, at);
	const dropped =
		existingInlineBytes(db, intent.agentId, null) + inlineBytes(intent.transcript, intent.rawTranscript) >
		MAX_INLINE_CAPTURE_TOTAL_BYTES;
	const deferred =
		sessionHasDeferredLiveTurn(db, intent.agentId, intent.sessionKey) ||
		liveTurnQueueFull(db, intent.agentId, intent.sessionKey);
	const status = deferred ? "deferred" : input.inline && !dropped ? "processing" : "pending";
	const times = distinctLiveTimes(db, intent.agentId, intent.sessionKey, intent.capturedAt, at);
	const recorded = prepareTypedStatement<{ id: string }>(
		db,
		`INSERT INTO transcript_capture_jobs (
			id, agent_id, harness, session_key, session_id, project, transcript, raw_transcript,
			transcript_path, source_identity, source_sha256, source_format, captured_at, ended_at, summary_status,
			status, attempts, max_attempts, error, created_at, updated_at, lifecycle_token
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, NULL, 'not_requested', ?, 0, ?, ?, ?, ?, ?) RETURNING id`,
	).get(
		intent.id,
		intent.agentId,
		intent.harness,
		intent.sessionKey,
		intent.sessionKey,
		intent.project,
		dropped ? "" : intent.transcript,
		dropped ? droppedLiveTurnPayload(intent.rawTranscript, "backlog_full") : intent.rawTranscript,
		intent.sourceIdentity,
		dropped ? createHash("sha256").update("").digest("hex") : intent.sourceSha256,
		times.capturedAt,
		status,
		LIVE_TURN_MAX_ATTEMPTS,
		dropped ? LIVE_TURN_DROPS.backlog_full.error : null,
		times.createdAt,
		at,
		intent.lifecycleToken,
	);
	if (!recorded) throw new Error("Live turn was not recorded");
	if (dropped) return "dropped";
	if (deferred) return "deferred";
	return status === "processing" ? "inline" : "pending";
}
const PROMOTE_AGENTS_PER_PASS = 32;
const PROMOTE_PER_AGENT = 32;
const PROMOTE_AGENT_SCAN = 4096;
const PROMOTE_WINDOW = 256;
function deferredLiveTurnAgentsInDb(db: WriteDb): string[] {
	return prepareTypedStatement<{ id: string }>(
		db,
		`WITH RECURSIVE ids(id) AS (
			SELECT (SELECT MIN(agent_id) FROM transcript_capture_jobs)
			UNION ALL
			SELECT (SELECT MIN(agent_id) FROM transcript_capture_jobs WHERE agent_id > ids.id) FROM ids WHERE ids.id IS NOT NULL
			LIMIT ${PROMOTE_AGENT_SCAN}
		)
		SELECT id FROM ids
		WHERE id IS NOT NULL
			AND EXISTS (SELECT 1 FROM transcript_capture_jobs d WHERE d.agent_id = ids.id AND d.status = 'deferred' AND ${LIVE_TURNS_RANGE_SQL})
			AND (SELECT COUNT(*) FROM transcript_capture_jobs p WHERE p.agent_id = ids.id AND ${LIVE_TURNS_RANGE_SQL} AND ${PROGRESSING_LIVE_TURN_SQL}) < ${LIVE_TURN_AGENT_LIMIT}
		ORDER BY (SELECT MIN(created_at) FROM transcript_capture_jobs d WHERE d.agent_id = ids.id AND d.status = 'deferred' AND ${LIVE_TURNS_RANGE_SQL}), id
		LIMIT ${PROMOTE_AGENTS_PER_PASS}`,
	)
		.all()
		.map((row) => row.id);
}
function promoteAgentDeferredLiveTurnsInDb(db: WriteDb, agentId: string, at: string): number {
	const counts = prepareTypedStatement<{ session_key: string | null; count: number }>(
		db,
		`SELECT session_key, COUNT(*) AS count FROM transcript_capture_jobs WHERE agent_id = ? AND ${LIVE_TURNS_RANGE_SQL} AND ${PROGRESSING_LIVE_TURN_SQL} GROUP BY session_key`,
	).all(agentId);
	let agentLoad = counts.reduce((total, entry) => total + entry.count, 0);
	if (agentLoad >= LIVE_TURN_AGENT_LIMIT) return 0;
	const sessions = new Map(counts.map((entry) => [entry.session_key, entry.count]));
	const rows = prepareTypedStatement<{ id: string; session_key: string | null }>(
		db,
		`SELECT id, session_key FROM (
			SELECT id, session_key, created_at, ROW_NUMBER() OVER (PARTITION BY session_key ORDER BY created_at ASC, id ASC) AS position
			FROM transcript_capture_jobs WHERE agent_id = ? AND status = 'deferred' AND ${LIVE_TURNS_RANGE_SQL}
		) WHERE position <= ${LIVE_TURN_SESSION_LIMIT} ORDER BY created_at ASC, id ASC LIMIT ${PROMOTE_WINDOW}`,
	).all(agentId);
	const blocked = new Set<string | null>();
	let promoted = 0;
	for (const row of rows) {
		if (promoted >= PROMOTE_PER_AGENT || agentLoad >= LIVE_TURN_AGENT_LIMIT) break;
		if (blocked.has(row.session_key)) continue;
		const session = sessions.get(row.session_key) ?? 0;
		if (session >= LIVE_TURN_SESSION_LIMIT) {
			blocked.add(row.session_key);
			continue;
		}
		if (
			!prepareTypedStatement<{ id: string }>(
				db,
				"UPDATE transcript_capture_jobs SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'deferred' RETURNING id",
			).get(at, row.id)
		) {
			blocked.add(row.session_key);
			continue;
		}
		agentLoad++;
		sessions.set(row.session_key, session + 1);
		promoted++;
	}
	return promoted;
}
export function promoteDeferredLiveTurnsInTx(db: WriteDb, agentId: string | null, at: string): number {
	const agents = agentId === null ? deferredLiveTurnAgentsInDb(db) : [agentId];
	return agents.reduce((total, agent) => total + promoteAgentDeferredLiveTurnsInDb(db, agent, at), 0);
}
export function liveIndexJobId(agentId: string, sessionKey: string): string {
	return `tcj_${createHash("sha256")
		.update(`${agentId}\0${LIVE_INDEX_IDENTITY_PREFIX}${sessionKey}`)
		.digest("hex")
		.slice(0, 32)}`;
}
function markLiveSessionIndexInTx(db: WriteDb, target: LiveIndexTarget, at: string, answered: boolean): void {
	db.prepare(
		`INSERT INTO transcript_capture_jobs (
			id, agent_id, harness, session_key, session_id, project, transcript, raw_transcript,
			transcript_path, source_identity, source_format, captured_at, ended_at, summary_status,
			status, attempts, max_attempts, created_at, updated_at, lifecycle_token
		) VALUES (?, ?, ?, ?, ?, ?, '', NULL, NULL, ?, 'live', ?, ?, 'not_requested', 'pending', 0, 5, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			harness = excluded.harness,
			project = COALESCE(excluded.project, transcript_capture_jobs.project),
			captured_at = excluded.captured_at,
			ended_at = excluded.ended_at,
			status = CASE WHEN status = 'quarantined' THEN 'quarantined' ELSE 'pending' END,
			attempts = CASE WHEN status = 'quarantined' THEN attempts ELSE 0 END,
			error = CASE WHEN ${CRASH_MARKER_SQL} THEN error ELSE NULL END,
			created_at = CASE WHEN status IN ('pending', 'failed', 'quarantined') THEN created_at ELSE excluded.created_at END,
			updated_at = excluded.updated_at`,
	).run(
		liveIndexJobId(target.agentId, target.sessionKey),
		target.agentId,
		target.harness,
		target.sessionKey,
		target.sessionKey,
		target.project,
		`${LIVE_INDEX_IDENTITY_PREFIX}${target.sessionKey}`,
		at,
		answered ? at : null,
		at,
		at,
		randomUUID(),
	);
}
export const LIVE_TURNS_RANGE_SQL = "source_identity >= 'live-turns:' AND source_identity < 'live-turns;'";
export const PROGRESSING_LIVE_TURN_SQL =
	"(status = 'processing' OR (status IN ('pending', 'failed') AND attempts < max_attempts))";
export const UNFINISHED_LIVE_TURN_SQL = `(${PROGRESSING_LIVE_TURN_SQL} OR status = 'deferred')`;
export const LIVE_TURN_SESSION_LIMIT = 32;
export const LIVE_TURN_AGENT_LIMIT = 128;
function liveTurnQueueFull(db: WriteDb, agentId: string, sessionKey: string | null): boolean {
	const queued = prepareTypedStatement<{ session_key: string | null }>(
		db,
		`SELECT session_key FROM transcript_capture_jobs WHERE agent_id = ? AND ${LIVE_TURNS_RANGE_SQL} AND ${PROGRESSING_LIVE_TURN_SQL} LIMIT ${LIVE_TURN_AGENT_LIMIT + 1}`,
	).all(agentId);
	return (
		queued.length >= LIVE_TURN_AGENT_LIMIT ||
		queued.filter((row) => row.session_key === sessionKey).length >= LIVE_TURN_SESSION_LIMIT
	);
}
function countStuckLiveTurnSessionsInDb(db: WriteDb, input: CaptureCountInput): number {
	const { agentId } = input;
	const readable = captureScopeSql(input.readScope, input.author);
	return (
		prepareTypedStatement<{ count: number }>(
			db,
			`SELECT COUNT(*) AS count FROM (SELECT 1 FROM transcript_capture_jobs WHERE ${LIVE_TURNS_RANGE_SQL} AND NOT ${UNFINISHED_LIVE_TURN_SQL} AND status <> 'dropped' AND (? IS NULL OR agent_id = ?)${readable.sql} GROUP BY agent_id, session_key HAVING COUNT(*) >= ${LIVE_TURN_SESSION_LIMIT})`,
		).get(agentId, agentId, ...readable.args)?.count ?? 0
	);
}
type LiveTurnRole = "user" | "assistant" | "unknown";
interface LiveTurn {
	readonly role: LiveTurnRole;
	readonly content: string;
}
export interface LiveTurnPlanInput {
	readonly action: "plan-turn";
	readonly agentId: string;
	readonly jobId: string;
	readonly turns: readonly LiveTurn[];
}
export interface LiveTurnGap {
	readonly id: string;
	readonly capturedAt: string;
	readonly marker: string;
	readonly turns: readonly LiveTurn[];
}
export interface WaitingLiveTurns {
	readonly id: string;
	readonly turns: readonly LiveTurn[];
}
export interface LiveTurnPlan {
	readonly waiting: boolean;
	readonly inSnapshot: boolean;
	readonly gaps: readonly LiveTurnGap[];
	readonly marker: string;
	readonly dropped: LiveTurnDropReason | null;
}
function latestQueuedLiveTurnSessionInDb(
	db: Parameters<typeof prepareTypedStatement>[0],
	input: { readonly agentId: string; readonly harness: string; readonly project: string; readonly exclude: string },
): { readonly sessionKey: string; readonly at: string } | undefined {
	const row = prepareTypedStatement<{ session_key: string; created_at: string }>(
		db,
		`SELECT session_key, created_at FROM transcript_capture_jobs
		 WHERE agent_id = ? AND ${LIVE_TURNS_RANGE_SQL} AND ${UNFINISHED_LIVE_TURN_SQL}
		   AND (? = '' OR harness = ?) AND (? = '' OR project = ?)
		   AND session_key IS NOT NULL AND session_key <> ?
		 ORDER BY created_at DESC LIMIT 1`,
	).get(input.agentId, input.harness, input.harness, input.project, input.project, input.exclude);
	return row ? { sessionKey: row.session_key, at: row.created_at } : undefined;
}
function clearTargetInDb(
	db: WriteDb,
	agentId: string,
	sessionKey: string,
	clear: { readonly harness: string; readonly project: string },
): string | null {
	const direct = prepareTypedStatement<{ found: number }>(
		db,
		`SELECT 1 AS found FROM session_transcripts t WHERE t.agent_id = ? AND t.session_key = ? AND t.completed_at IS NULL AND ${transcriptFilledSql("t")}`,
	).get(agentId, sessionKey);
	if (direct) return null;
	const stored = prepareTypedStatement<{ session_key: string; at: string; filled: number }>(
		db,
		`SELECT session_key, COALESCE(updated_at, created_at) AS at, ${transcriptFilledSql("t")} AS filled
		 FROM session_transcripts t
		 WHERE agent_id = ? AND (? = '' OR harness = ?) AND (? = '' OR project = ?) AND completed_at IS NULL AND ${transcriptReadableSql("t")}
		 ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 1`,
	).get(agentId, clear.harness, clear.harness, clear.project, clear.project);
	const recoverable = stored?.filled ? stored : undefined;
	const queued = latestQueuedLiveTurnSessionInDb(db, { agentId, ...clear, exclude: sessionKey });
	if (!queued || (recoverable && recoverable.at >= queued.at)) return recoverable?.session_key ?? null;
	return queued.sessionKey;
}
export function liveTurnGapMarker(id: string): string {
	return `[signet: turn not captured (capture ${id})]`;
}
function liveTurnsOf(raw: string | null): readonly LiveTurn[] {
	const parsed: unknown = raw ? attempt(() => JSON.parse(raw)) : null;
	if (typeof parsed !== "object" || parsed === null || !("turns" in parsed) || !Array.isArray(parsed.turns))
		return [{ role: "user", content: "" }];
	const turns = parsed.turns.flatMap((turn: unknown): LiveTurn[] =>
		typeof turn === "object" &&
		turn !== null &&
		"role" in turn &&
		(turn.role === "user" || turn.role === "assistant") &&
		"content" in turn &&
		typeof turn.content === "string"
			? [{ role: turn.role, content: turn.content }]
			: [],
	);
	return turns.length > 0 ? turns : [{ role: "user", content: "" }];
}
function waitingLiveTurnsInDb(
	db: WriteDb,
	{ agentId, sessionKey, after }: { readonly agentId: string; readonly sessionKey: string; readonly after: string },
): readonly WaitingLiveTurns[] {
	return prepareTypedStatement<{ id: string; raw_transcript: string | null }>(
		db,
		`SELECT id, raw_transcript FROM transcript_capture_jobs WHERE agent_id = ? AND session_key = ? AND captured_at > ? AND ${LIVE_TURNS_RANGE_SQL} AND ${UNFINISHED_LIVE_TURN_SQL} ORDER BY created_at, id`,
	)
		.all(agentId, sessionKey, after)
		.map(({ id, raw_transcript }) => ({ id, turns: liveTurnsOf(raw_transcript) }));
}
function planLiveTurnInDb(db: WriteDb, input: LiveTurnPlanInput): LiveTurnPlan {
	const self = prepareTypedStatement<{
		session_key: string | null;
		created_at: string;
		captured_at: string;
		raw_transcript: string | null;
		dropped: string | null;
		snapshot: string | null;
	}>(
		db,
		`SELECT session_key, created_at, captured_at, raw_transcript, CASE WHEN json_valid(raw_transcript) THEN json_extract(raw_transcript, '$.dropped') END AS dropped,
		 (SELECT CASE WHEN s.status = 'completed' THEN 'stored' WHEN s.status IN ('pending','processing','failed') THEN 'waiting' END FROM transcript_capture_jobs s WHERE s.id = CASE WHEN json_valid(self.raw_transcript) THEN json_extract(self.raw_transcript, '$.inSnapshot') END AND s.agent_id = self.agent_id) AS snapshot
		 FROM transcript_capture_jobs self WHERE id = ? AND agent_id = ?`,
	).get(input.jobId, input.agentId);
	if (!self) throw new Error("Transcript capture lease was lost before its turn committed");
	const dropped = liveTurnDropReason(self.dropped) ?? dropConflictingLiveTurnInDb(db, input, self);
	const earlier = prepareTypedStatement<{
		id: string;
		status: string;
		attempts: number;
		max_attempts: number;
		captured_at: string;
		raw_transcript: string | null;
	}>(
		db,
		`SELECT id, status, attempts, max_attempts, captured_at, raw_transcript FROM transcript_capture_jobs
		 WHERE agent_id = ? AND session_key IS ? AND ${LIVE_TURNS_RANGE_SQL} AND id <> ? AND status <> 'dropped'
		   AND (created_at < ? OR (created_at = ? AND id < ?))
		 ORDER BY created_at ASC, id ASC LIMIT 64`,
	).all(input.agentId, self.session_key, input.jobId, self.created_at, self.created_at, input.jobId);
	const progressing = (row: (typeof earlier)[number]) =>
		row.status === "processing" ||
		row.status === "deferred" ||
		((row.status === "pending" || row.status === "failed") && row.attempts < row.max_attempts);
	return {
		waiting: earlier.some(progressing) || self.snapshot === "waiting",
		inSnapshot: self.snapshot !== null,
		gaps: earlier
			.filter((row) => !progressing(row))
			.map((row) => {
				return {
					id: row.id,
					capturedAt: row.captured_at,
					marker: liveTurnGapMarker(row.id),
					turns: liveTurnsOf(row.raw_transcript),
				};
			})
			.concat(
				dropped
					? [
							{
								id: input.jobId,
								capturedAt: self.captured_at,
								marker: LIVE_TURN_DROPS[dropped].marker,
								turns: liveTurnsOf(self.raw_transcript),
							},
						]
					: [],
			),
		marker: liveTurnGapMarker(input.jobId),
		dropped,
	};
}
function sessionSpeakerInDb(db: WriteDb, agentId: string, sessionKey: string | null): string | null {
	if (sessionKey === null) return null;
	return (
		prepareTypedStatement<{ speaker_user_id: string | null }>(
			db,
			"SELECT speaker_user_id FROM session_transcripts WHERE agent_id = ? AND session_key = ?",
		).get(agentId, sessionKey)?.speaker_user_id ?? null
	);
}
function dropConflictingLiveTurnInDb(
	db: WriteDb,
	input: LiveTurnPlanInput,
	self: { readonly session_key: string | null; readonly raw_transcript: string | null },
): LiveTurnDropReason | null {
	const author = liveTurnAuthorOf(self.raw_transcript);
	const speaker = sessionSpeakerInDb(db, input.agentId, self.session_key);
	if (!author || speaker === null || speaker === author.userId || self.raw_transcript === null) return null;
	db.prepare(
		"UPDATE transcript_capture_jobs SET transcript = '', raw_transcript = ? WHERE id = ? AND agent_id = ?",
	).run(droppedLiveTurnPayload(self.raw_transcript, "speaker_conflict"), input.jobId, input.agentId);
	return "speaker_conflict";
}
export interface CaptureGeneration {
	readonly lifecycleToken: string;
	readonly id: string;
	readonly agentId: string;
	readonly sourceSha256: string | null;
	readonly sourceSizeBytes: number | null;
	readonly sourceMtimeMs: number | null;
}
export const LIVE_CAPTURE_REQUIRES_STAGE = 1;

const CAPTURE_LEASE_MATCH =
	"WHERE id = ? AND agent_id = ? AND status = 'processing' AND source_sha256 IS ? AND source_size_bytes IS ? AND source_mtime_ms IS ? AND lifecycle_token = ? AND lifecycle_token <> ''";

function captureLeaseParams(job: CaptureGeneration) {
	return [job.id, job.agentId, job.sourceSha256, job.sourceSizeBytes, job.sourceMtimeMs, job.lifecycleToken];
}

type WireBatch = {
	readonly retire: readonly WirePosition<Batch["retire"][number]>[];
	readonly insert: readonly WirePosition<Batch["insert"][number]>[];
};

interface CaptureResult {
	readonly auditPath: string | null;
	readonly sourceFormat: string | null;
	readonly sourceSha256: string;
	readonly sourceSizeBytes: number | null;
	readonly sourceMtimeMs: number | null;
}

export type TurnStageSettlement =
	| {
			readonly kind: "live";
			readonly author: SessionTranscriptWriteInput["author"];
			readonly answered: boolean;
	  }
	| {
			readonly kind: "snapshot";
			readonly capturedAt: string;
			readonly completedAt?: string;
			readonly result: CaptureResult | null;
	  };

export type OpenedTurnStage = {
	readonly stage: Stage;
	readonly scope: TurnScope;
	readonly generation: number;
	readonly pin: TranscriptReadPin;
	readonly turnCount: number;
	readonly capturedAt: string;
};

export type TurnWriteLease = {
	readonly token: string;
	readonly agentId: string;
	readonly sessionKey: string;
	readonly harness: string;
	readonly project: string | null;
	readonly capturedAt: string;
};

export type TurnStageOwner = { readonly job: CaptureGeneration } | { readonly write: TurnWriteLease };

export type TurnCaptureStageInput = TurnStageOwner &
	(
		| { readonly op: "begin"; readonly at: string }
		| ({ readonly target: Pick<OpenedTurnStage, "stage" | "scope" | "generation"> } & (
				| { readonly op: "cleanup" }
				| { readonly op: "batch"; readonly batch: WireBatch; readonly index: number }
				| {
						readonly op: "publish";
						readonly plan: PlanSummary;
						readonly at: string;
						readonly settlement: TurnStageSettlement;
				  }
		  ))
	);

interface TurnStageLeaseRow {
	readonly session_key: string | null;
	readonly captured_at: string;
	readonly harness: string;
	readonly project: string | null;
	readonly raw_transcript: string | null;
	readonly live: number;
}

function captureStageLease(db: WriteDb, job: CaptureGeneration, publishes: boolean) {
	return prepareTypedStatement<TurnStageLeaseRow>(
		db,
		`SELECT session_key,captured_at,harness,project,(${LIVE_TURNS_RANGE_SQL}) AS live,${publishes ? "raw_transcript" : "NULL AS raw_transcript"} FROM transcript_capture_jobs ${CAPTURE_LEASE_MATCH}`,
	).get(...captureLeaseParams(job));
}

function writeStageLease({ sessionKey, harness, project, capturedAt }: TurnWriteLease): TurnStageLeaseRow {
	return { session_key: sessionKey, captured_at: capturedAt, harness, project, raw_transcript: null, live: 0 };
}

export function transitionTurnCaptureStageInTx(
	db: WriteDb,
	input: TurnCaptureStageInput,
): OpenedTurnStage | "text" | "changed" | "deleted" | boolean {
	const job =
		"job" in input ? input.job : { id: "write", lifecycleToken: input.write.token, agentId: input.write.agentId };
	const lease =
		"job" in input ? captureStageLease(db, input.job, input.op === "publish") : writeStageLease(input.write);
	if (!lease?.session_key) throw new Error("Transcript capture lease was lost before its turns were stored");
	const session = { agentId: job.agentId, sessionKey: lease.session_key };
	const generation = transcriptGenerationInDb(db, session.agentId, session.sessionKey);
	if (
		(input.op !== "begin" && input.target.generation !== generation) ||
		!admitSessionTranscriptInDb(db, { ...session, live: lease.live === 1, capturedAt: lease.captured_at })
	)
		return "deleted";
	if (!isTranscriptReadDb(db)) throw new Error("Transcript staging requires an owner transaction");
	const head = { ...session, harness: lease.harness, project: lease.project };
	if (input.op === "begin") {
		const opened = openRowTranscriptInTx(db, head, input.at, true);
		if (!opened) return "text";
		const { scope, revision, count, bytes } = opened;
		return {
			stage: beginTurnStage(db, scope, revision, job),
			scope,
			generation,
			pin: readTranscriptMetadata(db, session.agentId, session.sessionKey)?.pin ?? {
				scope,
				revision,
				generation,
				mode: 1,
				bytes,
				stamp: "",
			},
			turnCount: count,
			capturedAt: lease.captured_at,
		};
	}
	const { stage, scope } = input.target;
	if (
		scope.agentId !== session.agentId ||
		scope.sessionKey !== session.sessionKey ||
		!stage.token.startsWith(`${job.id}.${job.lifecycleToken}.`)
	)
		throw new Error("Transcript stage is not owned by this capture lease");
	try {
		if (input.op === "cleanup") return cleanTurnRows(db, scope, stage);
		if (input.op === "batch") {
			const position = <T extends { position: string }>(row: T) => ({
				...row,
				position: Buffer.from(row.position, "hex"),
			});
			const batch = { retire: input.batch.retire.map(position), insert: input.batch.insert.map(position) };
			stageTurnBatch(db, scope, stage, batch, input.index, lease.captured_at);
			return true;
		}
		if (!("job" in input)) throw new Error("A staged write is published with its write");
		const { settlement, plan, at } = input;
		if (settlement.kind === "live") publishTurnStage(db, scope, stage, plan, at, plan.rebuilt ? null : undefined);
		else publishTurnStage(db, scope, stage, plan, settlement.capturedAt, settlement.completedAt);
	} catch (error) {
		if (error instanceof StaleTranscriptWrite) return "changed";
		throw error;
	}
	const { settlement, plan, at } = input;
	if (settlement.kind === "snapshot") {
		updateRowTranscriptInTx(db, scope, head);
		if (settlement.result)
			transitionTranscriptCaptureInTx(db, {
				action: "complete",
				job: input.job,
				at,
				result: settlement.result,
				supersedesLiveIndex: true,
			});
		return true;
	}
	if (plan.batchCount)
		updateRowTranscriptInTx(db, scope, {
			...head,
			author: liveTurnAuthorOf(lease.raw_transcript) ?? settlement.author,
		});
	db.prepare(`DELETE FROM transcript_capture_jobs ${CAPTURE_LEASE_MATCH}`).run(...captureLeaseParams(input.job));
	markLiveSessionIndexInTx(db, head, at, settlement.answered);
	return true;
}

export interface WaitingLiveTurnsInput {
	readonly action: "waiting-turns";
	readonly agentId: string;
	readonly sessionKey: string;
	readonly after: string;
}

export type CaptureTransitionInput =
	| {
			readonly action: "skill-scan-generation";
			readonly agentId: string;
			readonly sessionId: string;
			readonly startedAt?: string;
	  }
	| { readonly action: "record-skills"; readonly records: readonly SkillInvocationRecord[] }
	| { readonly action: "report-skill"; readonly record: SkillInvocationRecord }
	| { readonly action: "recover"; readonly at: string }
	| { readonly action: "cleanup"; readonly at: string }
	| { readonly action: "release"; readonly job: CaptureGeneration; readonly at: string }
	| { readonly action: "settle"; readonly idleBefore?: string }
	| ({ readonly action: "quarantined" } & CaptureCountInput)
	| ({ readonly action: "stuck-sessions" } & CaptureCountInput)
	| ({ readonly action: "dropped" } & CaptureCountInput)
	| { readonly action: "promote"; readonly at: string }
	| ({ readonly action: "waiting"; readonly olderThan: string } & CaptureCountInput)
	| { readonly action: "abandon-turn"; readonly job: CaptureGeneration }
	| {
			readonly action: "mark-in-snapshot";
			readonly agentId: string;
			readonly snapshotId: string;
			readonly ids: readonly string[];
	  }
	| WaitingLiveTurnsInput
	| { readonly action: "defer-turn"; readonly job: CaptureGeneration; readonly at: string }
	| {
			readonly action: "session-pending";
			readonly agentId: string;
			readonly sessionKey: string;
			readonly clear?: { readonly harness: string; readonly project: string };
	  }
	| LiveTurnPlanInput
	| LiveTurnRecordInput
	| {
			readonly action: "commit-turn";
			readonly job: CaptureGeneration;
			readonly at: string;
			readonly index: LiveIndexTarget & { readonly answered: boolean };
			readonly projection: SessionTranscriptWriteInput;
			readonly turns: readonly TranscriptTurn[];
			readonly exact: boolean;
			readonly present: boolean;
			readonly superseded?: boolean;
			readonly rebuild: TurnRebuild | null;
	  }
	| {
			readonly action: "complete";
			readonly job: CaptureGeneration;
			readonly at: string;
			readonly supersedesLiveIndex?: boolean;
			readonly result: CaptureResult;
	  }
	| {
			readonly action: "fail";
			readonly job: CaptureGeneration;
			readonly at: string;
			readonly error: string;
			readonly terminal: boolean;
	  };
function settleCaptureUpload(db: WriteDb, agentId: string, jobId: string): number {
	const rows = prepareTypedStatement<{ id: string }>(
		db,
		`SELECT id FROM hook_transcript_uploads WHERE agent_id = ? AND json_extract(result_json,'$.transcriptCaptureJobId') = ? AND storage_state = 'consumed' AND (reserved_bytes > 0 OR NOT EXISTS (SELECT 1 FROM hook_transcript_heads h WHERE h.agent_id = hook_transcript_uploads.agent_id AND h.upload_id = hook_transcript_uploads.id AND h.closed = 0)) LIMIT 16`,
	).all(agentId, jobId);
	const job = prepareTypedStatement<{ status: string }>(
		db,
		`SELECT status FROM transcript_capture_jobs WHERE agent_id = ? AND id = ? AND status IN ('completed','dead')`,
	).get(agentId, jobId);
	if (!job) return 0;
	if (job.status === "dead") {
		db.prepare(
			"UPDATE hook_transcript_receipts SET result_json = json_set(result_json,'$.queued',json('false'),'$.captureFailed',json('true')) WHERE agent_id = ? AND json_extract(result_json,'$.transcriptCaptureJobId') = ?",
		).run(agentId, jobId);
		db.prepare(
			"UPDATE hook_transcript_uploads SET result_json = json_set(result_json,'$.queued',json('false'),'$.captureFailed',json('true')) WHERE agent_id = ? AND json_extract(result_json,'$.transcriptCaptureJobId') = ?",
		).run(agentId, jobId);
		const committed = prepareTypedStatement<{ content: Uint8Array | null; size_bytes: number; sha256: string }>(
			db,
			`SELECT ${transcriptRangeSql("t", "0", "h.size_bytes")} AS content,h.size_bytes,h.sha256 FROM hook_transcript_heads h JOIN hook_transcript_uploads u ON u.agent_id = h.agent_id AND u.id = h.upload_id JOIN session_transcripts t ON t.agent_id = h.agent_id AND t.session_key = h.session_key WHERE h.agent_id = ? AND json_extract(u.result_json,'$.transcriptCaptureJobId') = ? LIMIT 1`,
		).get(agentId, jobId);
		if (!committed?.content || !canonicalHookBase(committed.content, committed.size_bytes, committed.sha256)) return 0;
	}
	for (const row of rows) {
		db.prepare("DELETE FROM hook_transcript_chunks WHERE agent_id = ? AND file_id = ?").run(agentId, row.id);
		db.prepare("UPDATE hook_transcript_uploads SET reserved_bytes = 0 WHERE agent_id = ? AND id = ?").run(
			agentId,
			row.id,
		);
		db.prepare(
			"DELETE FROM hook_transcript_uploads WHERE agent_id = ? AND id = ? AND NOT EXISTS (SELECT 1 FROM hook_transcript_heads h WHERE h.agent_id = hook_transcript_uploads.agent_id AND h.upload_id = hook_transcript_uploads.id AND h.closed = 0)",
		).run(agentId, row.id);
	}
	return rows.length;
}
function settleCompletedUploads(db: WriteDb): number {
	const jobs = prepareTypedStatement<{ agent_id: string; id: string }>(
		db,
		`SELECT u.agent_id,json_extract(u.result_json,'$.transcriptCaptureJobId') AS id FROM hook_transcript_uploads u WHERE u.storage_state = 'consumed' AND (u.reserved_bytes > 0 OR NOT EXISTS (SELECT 1 FROM hook_transcript_heads h WHERE h.agent_id = u.agent_id AND h.upload_id = u.id AND h.closed = 0)) AND EXISTS (SELECT 1 FROM transcript_capture_jobs j WHERE j.agent_id = u.agent_id AND j.id = json_extract(u.result_json,'$.transcriptCaptureJobId') AND (j.status = 'completed' OR (j.status = 'dead' AND json_extract(u.result_json,'$.captureFailed') IS NOT 1))) LIMIT 16`,
	).all();
	return jobs.reduce((count, job) => count + settleCaptureUpload(db, job.agent_id, job.id), 0);
}
const RECOVER_BATCH = 64;
function recoverInterruptedCaptures(db: WriteDb, at: string): void {
	for (;;) {
		const rows = prepareTypedStatement<{ id: string; error: string | null; attempts: number; max_attempts: number }>(
			db,
			"SELECT id, error, attempts, max_attempts FROM transcript_capture_jobs WHERE status = 'processing' LIMIT ?",
		).all(RECOVER_BATCH);
		for (const row of rows) {
			const crashes = captureCrashCount(row.error) + 1;
			const quarantined = crashes >= CAPTURE_CRASH_QUARANTINE_BOUND || row.attempts >= row.max_attempts;
			db.prepare(
				"UPDATE transcript_capture_jobs SET status = ?, error = ?, updated_at = ? WHERE id = ? AND status = 'processing'",
			).run(quarantined ? "quarantined" : "failed", crashReason(crashes, quarantined), at, row.id);
		}
		if (rows.length < RECOVER_BATCH) return;
	}
}
function readableCaptureSql(scope: ReadScope | undefined): { readonly sql: string; readonly args: unknown[] } {
	if (!scope) return { sql: "", args: [] };
	const stored = readScopeSql("t", scope, { visibility: null, memory: null, session: "session_key", source: null });
	const session =
		"FROM session_transcripts t WHERE t.agent_id = transcript_capture_jobs.agent_id AND t.session_key = transcript_capture_jobs.session_key";
	const own = scope.reach.kind === "own" ? scope.reach.agentId : scope.reach.kind === "all" ? null : undefined;
	if (scope.compartments !== "all" || own === undefined)
		return { sql: ` AND EXISTS (SELECT 1 ${session}${stored.sql})`, args: stored.args };
	const projects = scope.projects ? JSON.stringify(scope.projects) : null;
	return {
		sql: ` AND (EXISTS (SELECT 1 ${session}${stored.sql}) OR (NOT EXISTS (SELECT 1 ${session}) AND (? IS NULL OR agent_id = ?) AND (? IS NULL OR project IN (SELECT value FROM json_each(?)))))`,
		args: [...stored.args, own, own, projects, projects],
	};
}
export interface CaptureAuthor {
	readonly userId: string;
	readonly uploadPrincipal: string;
}
function authoredCaptureSql(author: CaptureAuthor): { readonly sql: string; readonly args: unknown[] } {
	const upload =
		"FROM hook_transcript_uploads u WHERE u.agent_id = transcript_capture_jobs.agent_id AND json_extract(u.result_json, '$.transcriptCaptureJobId') = transcript_capture_jobs.id";
	return {
		sql: `((${LIVE_TURNS_RANGE_SQL} AND CASE WHEN json_valid(raw_transcript) THEN json_extract(raw_transcript, '$.author.userId') END = ?) OR EXISTS (SELECT 1 ${upload} AND u.principal_id = ?) OR (NOT (${LIVE_TURNS_RANGE_SQL}) AND NOT EXISTS (SELECT 1 ${upload}) AND EXISTS (SELECT 1 FROM agents a WHERE a.id = transcript_capture_jobs.agent_id AND a.owner_user_id = ?)))`,
		args: [author.userId, author.uploadPrincipal, author.userId],
	};
}
function captureScopeSql(
	scope: ReadScope | undefined,
	author: CaptureAuthor | undefined,
): { readonly sql: string; readonly args: unknown[] } {
	const readable = readableCaptureSql(scope);
	if (!author) return readable;
	const authored = authoredCaptureSql(author);
	if (!scope) return { sql: ` AND ${authored.sql}`, args: authored.args };
	return { sql: ` AND (1 = 1${readable.sql} OR ${authored.sql})`, args: [...readable.args, ...authored.args] };
}
interface CaptureCountInput {
	readonly agentId: string | null;
	readonly readScope?: ReadScope;
	readonly author?: CaptureAuthor;
}
function countDroppedCapturesInDb(db: WriteDb, input: CaptureCountInput): number {
	const filter = captureScopeSql(input.readScope, input.author);
	return (
		prepareTypedStatement<{ count: number }>(
			db,
			`SELECT COUNT(*) AS count FROM transcript_capture_jobs WHERE status = 'dropped' AND ${LIVE_TURNS_RANGE_SQL} AND (? IS NULL OR agent_id = ?)${filter.sql}`,
		).get(input.agentId, input.agentId, ...filter.args)?.count ?? 0
	);
}
function countQuarantinedCapturesInDb(db: WriteDb, input: CaptureCountInput): number {
	const { agentId } = input;
	const readable = captureScopeSql(input.readScope, input.author);
	return (
		prepareTypedStatement<{ count: number }>(
			db,
			`SELECT COUNT(*) AS count FROM transcript_capture_jobs WHERE status = 'quarantined' AND (? IS NULL OR agent_id = ?)${readable.sql}`,
		).get(agentId, agentId, ...readable.args)?.count ?? 0
	);
}
function countWaitingCapturesInDb(db: WriteDb, input: CaptureCountInput & { readonly olderThan: string }): number {
	const { agentId, olderThan } = input;
	const readable = captureScopeSql(input.readScope, input.author);
	return (
		prepareTypedStatement<{ count: number }>(
			db,
			`SELECT COUNT(*) AS count FROM transcript_capture_jobs WHERE (status IN ('processing', 'deferred') OR (status IN ('pending', 'failed') AND attempts < max_attempts)) AND created_at < ? AND NOT (${LIVE_INDEX_RANGE_SQL}) AND (? IS NULL OR agent_id = ?)${readable.sql}`,
		).get(olderThan, agentId, agentId, ...readable.args)?.count ?? 0
	);
}
export interface QuarantinedCaptureFilter {
	readonly dryRun: boolean;
	readonly maxBatch: number;
	readonly ids?: readonly string[];
	readonly agentId?: string;
	readonly projects?: readonly string[] | null;
	readonly olderThan?: string;
	readonly errorPattern?: string;
	readonly readScope?: ReadScope;
}
export function requeueQuarantinedCapturesInTx(
	db: WriteDb,
	filter: QuarantinedCaptureFilter,
	at: string,
): { readonly affected: number; readonly preview: readonly string[]; readonly totalMatching: number } {
	const where = `status = 'quarantined'
		AND (? IS NULL OR agent_id = ?)
		AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))
		AND (? IS NULL OR project IN (SELECT value FROM json_each(?)))
		AND (? IS NULL OR updated_at < ?)
		AND (? IS NULL OR error LIKE ?)${readableCaptureSql(filter.readScope).sql}`;
	const ids = filter.ids?.length ? JSON.stringify(filter.ids) : null;
	const projects = filter.projects ? JSON.stringify(filter.projects) : null;
	const pattern = filter.errorPattern ? `%${filter.errorPattern}%` : null;
	const params = [
		filter.agentId ?? null,
		filter.agentId ?? null,
		ids,
		ids,
		projects,
		projects,
		filter.olderThan ?? null,
		filter.olderThan ?? null,
		pattern,
		pattern,
		...readableCaptureSql(filter.readScope).args,
	];
	const totalMatching =
		prepareTypedStatement<{ count: number }>(
			db,
			`SELECT COUNT(*) AS count FROM transcript_capture_jobs WHERE ${where}`,
		).get(...params)?.count ?? 0;
	const selected = prepareTypedStatement<{ id: string }>(
		db,
		`SELECT id FROM transcript_capture_jobs WHERE ${where} ORDER BY updated_at ASC, id ASC LIMIT ?`,
	)
		.all(...params, filter.maxBatch)
		.map((row) => row.id);
	if (filter.dryRun || selected.length === 0) return { affected: 0, preview: selected, totalMatching };
	const affected = prepareTypedStatement<{ id: string }>(
		db,
		"UPDATE transcript_capture_jobs SET status = 'pending', attempts = 0, error = NULL, updated_at = ? WHERE status = 'quarantined' AND id IN (SELECT value FROM json_each(?)) RETURNING id",
	).all(at, JSON.stringify(selected)).length;
	return { affected, preview: [], totalMatching };
}

function optionalText(value: string | undefined): string | null {
	const trimmed = value?.trim();
	return trimmed && trimmed.length > 0 ? trimmed : null;
}
function skillScanGeneration(db: WriteDb, agentId: string, sessionId: string): number {
	const row = prepareTypedStatement<{ generation: number; blocked: number; phase: string }>(
		db,
		"SELECT generation,blocked,phase FROM session_transcript_deletions WHERE agent_id = ? AND session_key = ?",
	).get(agentId, normalizeSessionKey(sessionId));
	if (!row) return 0;
	if (row.blocked !== 0 || row.phase !== "complete") return -1;
	return row.generation;
}
function recordSkillsInTx(db: WriteDb, records: readonly SkillInvocationRecord[], report = false): number {
	if (records.length > SKILL_INVOCATION_BATCH_SIZE) throw new Error("Skill invocation batch exceeds admission limit");
	let total = 0;
	for (const record of records) {
		if (
			record.scanGeneration !== undefined &&
			(record.sessionId === undefined ||
				record.scanGeneration < 0 ||
				skillScanGeneration(db, record.agentId, record.sessionId) !== record.scanGeneration)
		)
			continue;
		if (
			record.origin === "scan" &&
			record.createdAt !== undefined &&
			!admitSessionTranscriptInDb(db, {
				agentId: record.agentId,
				sessionKey: record.sessionId ?? null,
				capturedAt: record.createdAt,
			})
		)
			continue;
		const skill = normalizeSkillName(record.skillName);
		if (skill.length === 0 || record.agentId.trim().length === 0) continue;
		const session = optionalText(record.sessionId);
		const sessionId = session === null ? null : normalizeSessionKey(session);
		const now = optionalText(record.createdAt) ?? new Date().toISOString();
		const id = randomUUID();
		const latency = Number.isFinite(record.latencyMs) && record.latencyMs >= 0 ? Math.round(record.latencyMs) : 0;
		const changed = db
			.prepare(
				`INSERT OR IGNORE INTO skill_invocations
					 (id, skill_name, agent_id, source, latency_ms, success, error_text, created_at,
					  harness, session_id, tool_use_id, cwd, origin, args)
					 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
					 WHERE EXISTS (SELECT 1 FROM agents WHERE id = ?3 AND archived_at IS NULL)
					   AND (?15 IS NULL OR EXISTS (SELECT 1 FROM transcript_capture_jobs WHERE id = ?15 AND agent_id = ?3 AND lifecycle_token = ?16 AND lifecycle_token <> '' AND source_sha256 IS ?17 AND source_size_bytes IS ?18 AND source_mtime_ms IS ?19))
					   AND NOT EXISTS (SELECT 1 FROM skill_invocations WHERE agent_id = ?3 AND harness = ?9 AND session_id IN (?10, 'session:' || ?10) AND tool_use_id = ?11)`,
			)
			.run(
				id,
				skill,
				record.agentId,
				record.source,
				latency,
				record.success ? 1 : 0,
				record.errorText ?? null,
				now,
				optionalText(record.harness),
				sessionId,
				optionalText(record.toolUseId),
				optionalText(record.cwd),
				optionalText(record.origin),
				optionalText(record.args),
				record.captureJob?.id ?? null,
				record.captureJob?.lifecycleToken ?? null,
				record.captureJob?.sourceSha256 ?? null,
				record.captureJob?.sourceSizeBytes ?? null,
				record.captureJob?.sourceMtimeMs ?? null,
			).changes;
		if (report) {
			const outcome = prepareTypedStatement<{ active: number; duplicate: number }>(
				db,
				"SELECT EXISTS(SELECT 1 FROM agents WHERE id = ?1 AND archived_at IS NULL) AS active, EXISTS(SELECT 1 FROM skill_invocations WHERE agent_id = ?1 AND harness = ?2 AND session_id IN (?3, 'session:' || ?3) AND tool_use_id = ?4) AS duplicate",
			).get(record.agentId, optionalText(record.harness), sessionId, optionalText(record.toolUseId));
			if (outcome?.active !== 1) return -1;
			if (changed === 0 && outcome?.duplicate !== 1) throw new Error("Skill invocation was not stored");
		}
		if (changed > 0) {
			db.prepare(
				`UPDATE skill_meta
					 SET use_count = COALESCE(use_count, 0) + 1,
					     last_used_at = CASE WHEN julianday(last_used_at) >= julianday(?) THEN last_used_at ELSE ? END,
					     updated_at = ?
					 WHERE agent_id = ?
					   AND entity_id IN (
						   SELECT id FROM entities
						   WHERE agent_id = ? AND lower(name) = ?
					   )`,
			).run(now, now, now, record.agentId, record.agentId, skill);
		}
		total += changed;
	}
	return total;
}

export function transitionTranscriptCaptureInTx(db: WriteDb, input: LiveTurnPlanInput): LiveTurnPlan;
export function transitionTranscriptCaptureInTx(db: WriteDb, input: LiveTurnRecordInput): LiveTurnRecordOutcome;
export function transitionTranscriptCaptureInTx(
	db: WriteDb,
	input: Exclude<CaptureTransitionInput, LiveTurnPlanInput | LiveTurnRecordInput | WaitingLiveTurnsInput>,
): number;
export function transitionTranscriptCaptureInTx(
	db: WriteDb,
	input: CaptureTransitionInput,
): number | LiveTurnPlan | LiveTurnRecordOutcome | readonly WaitingLiveTurns[];
export function transitionTranscriptCaptureInTx(
	db: WriteDb,
	input: CaptureTransitionInput,
): number | LiveTurnPlan | LiveTurnRecordOutcome | readonly WaitingLiveTurns[] {
	if (input.action === "skill-scan-generation") {
		if (
			input.startedAt !== undefined &&
			!admitSessionTranscriptInDb(db, {
				agentId: input.agentId,
				sessionKey: input.sessionId,
				capturedAt: input.startedAt,
			})
		)
			return -1;
		return skillScanGeneration(db, input.agentId, input.sessionId);
	}
	if (input.action === "record-skills") return recordSkillsInTx(db, input.records);
	if (input.action === "report-skill") return recordSkillsInTx(db, [input.record], true);
	if (input.action === "recover") {
		recoverInterruptedCaptures(db, input.at);
		return settleCompletedUploads(db);
	}
	if (input.action === "cleanup")
		return prepareTypedStatement<{ id: string }>(
			db,
			"UPDATE transcript_capture_jobs SET transcript = '', raw_transcript = NULL, updated_at = ? WHERE status = 'completed' AND (length(CAST(transcript AS BLOB)) > 0 OR raw_transcript IS NOT NULL) RETURNING id",
		).all(input.at).length;
	if (input.action === "settle") {
		if (input.idleBefore) {
			const heads = prepareTypedStatement<{ agent_id: string; session_key: string }>(
				db,
				"SELECT h.agent_id,h.session_key FROM hook_transcript_heads h JOIN hook_transcript_uploads u ON u.id = h.upload_id AND u.agent_id = h.agent_id WHERE h.closed = 0 AND u.updated_at <= datetime(?) AND EXISTS (SELECT 1 FROM transcript_capture_jobs j WHERE j.agent_id = u.agent_id AND j.id = json_extract(u.result_json,'$.transcriptCaptureJobId') AND j.status = 'completed') ORDER BY u.updated_at,u.id LIMIT 16",
			).all(input.idleBefore);
			for (const head of heads) {
				markSessionTranscriptCompletedInTx(db, head.session_key, head.agent_id, new Date().toISOString());
				db.prepare("UPDATE hook_transcript_heads SET closed = 1 WHERE agent_id = ? AND session_key = ?").run(
					head.agent_id,
					head.session_key,
				);
			}
		}
		return settleCompletedUploads(db);
	}
	if (input.action === "quarantined") return countQuarantinedCapturesInDb(db, input);
	if (input.action === "stuck-sessions") return countStuckLiveTurnSessionsInDb(db, input);
	if (input.action === "waiting") return countWaitingCapturesInDb(db, input);
	if (input.action === "dropped") return countDroppedCapturesInDb(db, input);
	if (input.action === "record-turn") return recordLiveTurnInTx(db, input);
	if (input.action === "promote") return promoteDeferredLiveTurnsInTx(db, null, input.at);
	if (input.action === "session-pending") {
		const target = input.clear ? clearTargetInDb(db, input.agentId, input.sessionKey, input.clear) : null;
		return prepareTypedStatement<{ id: string }>(
			db,
			`SELECT id FROM transcript_capture_jobs WHERE agent_id = ? AND session_key IN (?, ?) AND ${LIVE_TURNS_RANGE_SQL} AND ${UNFINISHED_LIVE_TURN_SQL} AND NOT (status = 'processing' AND attempts = 0) LIMIT 1`,
		).get(input.agentId, input.sessionKey, target ?? input.sessionKey)
			? 1
			: 0;
	}
	if (input.action === "plan-turn") return planLiveTurnInDb(db, input);
	if (input.action === "waiting-turns") return waitingLiveTurnsInDb(db, input);
	if (input.action === "mark-in-snapshot") {
		db.prepare(
			`UPDATE transcript_capture_jobs SET raw_transcript = json_set(raw_transcript, '$.inSnapshot', ?) WHERE agent_id = ? AND id IN (SELECT value FROM json_each(?)) AND ${LIVE_TURNS_RANGE_SQL} AND json_valid(raw_transcript)`,
		).run(input.snapshotId, input.agentId, JSON.stringify(input.ids));
		return input.ids.length;
	}
	const job = input.job;
	const params = captureLeaseParams(job);
	const match = CAPTURE_LEASE_MATCH;
	if (
		input.action !== "commit-turn" &&
		!prepareTypedStatement<{ id: string }>(db, `SELECT id FROM transcript_capture_jobs ${match}`).get(...params)
	)
		return 0;
	if (input.action === "abandon-turn")
		return prepareTypedStatement<{ id: string }>(
			db,
			`DELETE FROM transcript_capture_jobs ${match} AND attempts = 0 RETURNING id`,
		).get(...params)
			? 1
			: 0;
	if (input.action === "defer-turn")
		return prepareTypedStatement<{ id: string }>(
			db,
			`UPDATE transcript_capture_jobs SET status = 'pending', updated_at = ? ${match} AND attempts = 0 RETURNING id`,
		).get(input.at, ...params)
			? 1
			: 0;
	if (input.action === "commit-turn") {
		const leased = prepareTypedStatement<{
			dropped: string | null;
			raw_transcript: string | null;
			captured_at: string;
			session_key: string | null;
		}>(
			db,
			`SELECT CASE WHEN json_valid(raw_transcript) THEN json_extract(raw_transcript, '$.dropped') END AS dropped, raw_transcript, captured_at, session_key FROM transcript_capture_jobs ${match}`,
		).get(...params);
		if (!leased || input.projection.agentId !== job.agentId || leased.session_key !== input.projection.sessionKey)
			throw new Error("Transcript capture lease was lost before its turn committed");
		const dropped = liveTurnDropReason(leased.dropped);
		if (dropped) {
			if (
				!prepareTypedStatement<{ id: string }>(
					db,
					`UPDATE transcript_capture_jobs SET status = 'dropped', error = ?, updated_at = ? ${match} RETURNING id`,
				).get(LIVE_TURN_DROPS[dropped].error, input.at, ...params)
			)
				throw new Error("Transcript capture lease was lost before its turn committed");
			return 0;
		}
		const author = liveTurnAuthorOf(leased.raw_transcript) ?? input.projection.author;
		const skipped = input.present || input.superseded;
		const stored = commitLiveTurnRowsInTx(db, {
			...input.projection,
			author,
			at: input.at,
			capturedAt: leased.captured_at,
			exact: input.exact,
			turns: skipped ? [] : input.turns,
			rebuild: input.rebuild,
		});
		if (stored === "stage") return LIVE_CAPTURE_REQUIRES_STAGE;
		if (stored === "text") {
			const row = readLegacyTranscriptRow(db, input.projection.agentId, input.projection.sessionKey);
			const from = input.rebuild && canonicalSessionText(input.rebuild.from);
			const rebuild =
				input.rebuild && from === row?.content ? { from, to: canonicalSessionText(input.rebuild.to) } : null;
			if (
				writeSessionTranscriptRow(db, {
					...input.projection,
					author,
					transcript: rebuild ? "" : input.projection.transcript,
					append: true,
					...(rebuild ? { replace: rebuild } : {}),
					...(rebuild && row?.completed_at ? { completedAt: row.completed_at } : {}),
				}) !== "written"
			)
				throw new Error("Transcript append did not write a row");
		}
		const committed = prepareTypedStatement<{ id: string }>(
			db,
			`DELETE FROM transcript_capture_jobs ${match} RETURNING id`,
		).get(...params);
		if (!committed) throw new Error("Transcript capture lease was lost before its turn committed");
		markLiveSessionIndexInTx(db, input.index, input.at, input.index.answered);
		return 0;
	}
	if (input.action === "release") {
		db.prepare(
			`UPDATE transcript_capture_jobs SET status = 'pending', attempts = MAX(attempts - 1, 0), updated_at = ? ${match}`,
		).run(input.at, ...params);
		return 0;
	}
	if (input.action === "complete") {
		const result = input.result;
		const lease = input.supersedesLiveIndex
			? prepareTypedStatement<{ session_key: string | null; updated_at: string }>(
					db,
					`SELECT session_key, updated_at FROM transcript_capture_jobs ${match}`,
				).get(...params)
			: undefined;
		db.prepare(
			`UPDATE transcript_capture_jobs SET status = 'completed', completed_at = ?, updated_at = ?, error = NULL, transcript = '', raw_transcript = NULL, audit_path = ?, source_format = ?, source_sha256 = ?, source_size_bytes = ?, source_mtime_ms = ? ${match}`,
		).run(
			input.at,
			input.at,
			result.auditPath,
			result.sourceFormat,
			result.sourceSha256,
			result.sourceSizeBytes,
			result.sourceMtimeMs,
			...params,
		);
		db.prepare(
			`DELETE FROM transcript_capture_jobs WHERE id = ? AND agent_id = ? AND ((source_identity >= 'live-turns:' AND source_identity < 'live-turns;') OR (${LIVE_INDEX_RANGE_SQL})) AND status = 'completed'`,
		).run(job.id, job.agentId);
		if (lease?.session_key)
			db.prepare(
				"DELETE FROM transcript_capture_jobs WHERE id = ? AND agent_id = ? AND status <> 'processing' AND updated_at < ?",
			).run(liveIndexJobId(job.agentId, lease.session_key), job.agentId, lease.updated_at);
	} else {
		db.prepare(`UPDATE transcript_capture_jobs SET status = ?, error = ?, updated_at = ? ${match}`).run(
			input.terminal ? "dead" : "failed",
			input.error.slice(0, 2000),
			input.at,
			...params,
		);
	}
	return settleCaptureUpload(db, job.agentId, job.id);
}
