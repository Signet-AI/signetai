import { createHash, randomUUID } from "node:crypto";
import { normalizeSessionKey, sessionKeyForms } from "../../sessions/end-state";
import { normalizeSkillName, SKILL_INVOCATION_BATCH_SIZE, type SkillInvocationRecord } from "./skill-invocations";
import { TranscriptCapturePressureError } from "./queue";
import type { WriteDb } from "../../db/owner/accessor";
import { prepareTypedStatement } from "../../db/owner/accessor";
import { attempt } from "@signet/core";
import {
	type CaptureCompletion,
	domainParentCall,
	type DomainWriteHeader,
	type PreparedLiveCaptureGrant,
} from "@signet/core-binding";
import { readScopeSql, type ReadScope } from "../../recall/scope/read-scope";
import {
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
export const CAPTURE_LOCK_BACKOFF_MS = 5_000;
export const LIVE_INDEX_IDENTITY_PREFIX = "live-index:";
export const LIVE_INDEX_RANGE_SQL = "source_identity >= 'live-index:' AND source_identity < 'live-index;'";
export class TranscriptCaptureBacklogFullError extends Error {
	readonly code = "TRANSCRIPT_CAPTURE_BACKLOG_FULL" as const;
	readonly retryable = true as const;
	constructor(limitBytes: number) {
		super(`inline transcript capture budget exceeded (${limitBytes} bytes)`);
		this.name = "TranscriptCaptureBacklogFullError";
	}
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

export function prepareCaptureAdmission(
	db: WriteDb,
	prepared: CaptureEnqueueInput,
):
	| { readonly kind: "prepared"; readonly prepared: CaptureEnqueueInput }
	| { readonly kind: "receipt"; readonly id: string | null } {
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
			if (result.queued === false) return { kind: "receipt", id: null };
			if ("transcriptCaptureJobId" in result && typeof result.transcriptCaptureJobId === "string")
				return { kind: "receipt", id: result.transcriptCaptureJobId };
			throw new Error("Invalid upload receipt");
		}
		if (row.storage_state !== "sealed") throw new Error("Transcript upload is not sealed");
		if (row.sha256 !== prepared.sourceSha256 || row.upload_size !== prepared.source?.sizeBytes)
			throw new Error("Transcript upload metadata mismatch");
	}
	return { kind: "prepared", prepared: composeHookSnapshot(db, prepared) };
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
export type LiveTurnDropReason = "backlog_full" | "speaker_conflict";
export const LIVE_TURN_DROP_REASONS = [
	"backlog_full",
	"speaker_conflict",
] as const satisfies readonly LiveTurnDropReason[];
export const LIVE_TURN_DROPPED_MARKER = "[signet: turn not captured (backlog full)]";
const LIVE_TURN_DROPS: Record<LiveTurnDropReason, string> = {
	backlog_full: LIVE_TURN_DROPPED_MARKER,
	speaker_conflict: "[signet: turn not captured (speaker conflict)]",
};
export const LIVE_TURNS_RANGE_SQL = "source_identity >= 'live-turns:' AND source_identity < 'live-turns;'";
export const PROGRESSING_LIVE_TURN_SQL =
	"(status = 'processing' OR (status IN ('pending', 'failed') AND attempts < max_attempts))";
export const UNFINISHED_LIVE_TURN_SQL = `(${PROGRESSING_LIVE_TURN_SQL} OR status = 'deferred')`;
export const LIVE_TURN_SESSION_LIMIT = 32;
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
	readonly grant: PreparedLiveCaptureGrant;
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
export function waitingLiveTurnsInDb(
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
export function planLiveTurnInDb(
	db: WriteDb,
	{ scope, lease }: PreparedLiveCaptureGrant,
	dropped: LiveTurnDropReason | null,
): LiveTurnPlan {
	const { agentId, project, sessionKey, compartmentId } = scope;
	const { jobId } = lease;
	const self = prepareTypedStatement<{
		created_at: string;
		captured_at: string;
		raw_transcript: string | null;
		snapshot: string | null;
	}>(
		db,
		`SELECT created_at, captured_at, raw_transcript,
		 (SELECT CASE WHEN s.status = 'completed' THEN 'stored' WHEN s.status IN ('pending','processing','failed') THEN 'waiting' END FROM transcript_capture_jobs s WHERE s.id = CASE WHEN json_valid(self.raw_transcript) THEN json_extract(self.raw_transcript, '$.inSnapshot') END AND s.agent_id = self.agent_id) AS snapshot
		 FROM transcript_capture_jobs self WHERE id = ? AND agent_id = ? AND session_key IS ? AND project IS ? AND compartment_id IS ? AND lease_token = ? AND lease_generation = ?`,
	).get(jobId, agentId, sessionKey, project, compartmentId, lease.leaseToken, lease.generation);
	if (!self) throw new Error("Transcript capture lease was lost before its turn committed");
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
		 WHERE agent_id = ? AND session_key IS ? AND compartment_id IS ? AND ${LIVE_TURNS_RANGE_SQL} AND id <> ? AND status <> 'dropped'
		   AND (created_at < ? OR (created_at = ? AND id < ?))
		 ORDER BY created_at ASC, id ASC LIMIT 64`,
	).all(agentId, sessionKey, compartmentId, jobId, self.created_at, self.created_at, jobId);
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
								id: jobId,
								capturedAt: self.captured_at,
								marker: LIVE_TURN_DROPS[dropped],
								turns: liveTurnsOf(self.raw_transcript),
							},
						]
					: [],
			),
		marker: liveTurnGapMarker(jobId),
		dropped,
	};
}
export type CaptureGeneration = Pick<PreparedLiveCaptureGrant, "lease" | "scope" | "source" | "lifecycleToken">;
export const LIVE_CAPTURE_REQUIRES_STAGE = 1;

function captureHeader(job: CaptureGeneration, now: string): DomainWriteHeader {
	const { lease, scope, source, lifecycleToken } = job;
	return {
		requestId: `capture:commit-turn:${lease.leaseToken}`,
		now,
		deadlineMs: 5_000,
		actor: { kind: "continuation", continuation: { kind: "capture", lease, source, lifecycleToken } },
		target: { kind: "agent", scope },
	};
}

type WireBatch = {
	readonly retire: readonly WirePosition<Batch["retire"][number]>[];
	readonly insert: readonly WirePosition<Batch["insert"][number]>[];
};

export type TurnStageSettlement =
	| {
			readonly kind: "live";
			readonly author: SessionTranscriptWriteInput["author"];
			readonly answered: boolean;
			readonly contentDigest: string;
	  }
	| {
			readonly kind: "snapshot";
			readonly capturedAt: string;
			readonly completedAt?: string;
			readonly result: CaptureCompletion | null;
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
	readonly transcript: string;
	readonly live: number;
}

function captureStageLease(db: WriteDb, job: CaptureGeneration): TurnStageLeaseRow | null | undefined {
	const { lease, scope, source } = job;
	return prepareTypedStatement<TurnStageLeaseRow>(
		db,
		`SELECT session_key,captured_at,harness,project,transcript,(${LIVE_TURNS_RANGE_SQL}) AS live FROM transcript_capture_jobs
		 WHERE id = ? AND agent_id = ? AND session_key IS ? AND status = 'processing' AND lifecycle_token = ? AND lifecycle_token <> ''
		 AND lease_token = ? AND lease_generation = ? AND julianday(lease_expires_at) > julianday(?)
		 AND source_sha256 IS ? AND source_size_bytes IS ? AND source_mtime_ms IS ?`,
	).get(
		lease.jobId,
		scope.agentId,
		scope.sessionKey,
		job.lifecycleToken,
		lease.leaseToken,
		lease.generation,
		new Date().toISOString(),
		source.sourceSha256,
		source.sourceSizeBytes,
		source.sourceMtimeMs,
	);
}

function writeStageLease({ sessionKey, harness, project, capturedAt }: TurnWriteLease): TurnStageLeaseRow {
	return { session_key: sessionKey, captured_at: capturedAt, harness, project, transcript: "", live: 0 };
}

export function transitionTurnCaptureStageInTx(
	db: WriteDb,
	input: TurnCaptureStageInput,
): OpenedTurnStage | "text" | "changed" | "deleted" | boolean {
	const job =
		"job" in input
			? { id: input.job.lease.jobId, lifecycleToken: input.job.lifecycleToken, agentId: input.job.scope.agentId }
			: { id: "write", lifecycleToken: input.write.token, agentId: input.write.agentId };
	const lease = "job" in input ? captureStageLease(db, input.job) : writeStageLease(input.write);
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
		return db.transaction(() => publishCaptureStageInTx(db, input.job, input, lease, head))();
	} catch (error) {
		if (error instanceof StaleTranscriptWrite) return "changed";
		throw error;
	}
}

function publishCaptureStageInTx(
	db: WriteDb & Parameters<typeof publishTurnStage>[0],
	job: CaptureGeneration,
	{ target, plan, settlement, at }: Extract<TurnCaptureStageInput, { readonly op: "publish" }>,
	{ transcript }: TurnStageLeaseRow,
	head: Omit<LiveIndexTarget, "project"> & { readonly project: string | null },
): true {
	const { stage, scope } = target;
	const header = captureHeader(job, at);
	if (settlement.kind === "snapshot") {
		publishTurnStage(db, scope, stage, plan, settlement.capturedAt, settlement.completedAt);
		updateRowTranscriptInTx(db, scope, head);
		if (settlement.result)
			domainParentCall(db, "capture.finish", header, { outcome: { ...settlement.result, supersedesLiveIndex: true } });
		return true;
	}
	const { author, answered, contentDigest } = settlement;
	const index = { ...head, answered };
	const stores = plan.batchCount > 0;
	const opened = domainParentCall(db, "capture.openLiveTurn", header, {
		target: index,
		transcript,
		author,
		stores,
		contentDigest,
	});
	if (opened.dropped) return true;
	publishTurnStage(db, scope, stage, plan, at, plan.rebuilt ? null : undefined);
	if (stores) updateRowTranscriptInTx(db, scope, { ...head, project: opened.project, author: opened.author ?? author });
	domainParentCall(db, "capture.commitLiveTurn", header, {
		target: { ...index, project: opened.project },
		contentDigest,
	});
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
	| { readonly action: "settle"; readonly idleBefore?: string }
	| ({ readonly action: "quarantined" } & CaptureCountInput)
	| ({ readonly action: "stuck-sessions" } & CaptureCountInput)
	| ({ readonly action: "dropped" } & CaptureCountInput)
	| ({ readonly action: "waiting"; readonly olderThan: string } & CaptureCountInput)
	| { readonly action: "abandon-turn"; readonly job: CaptureGeneration }
	| { readonly action: "mark-in-snapshot"; readonly job: CaptureGeneration; readonly ids: readonly string[] }
	| WaitingLiveTurnsInput
	| { readonly action: "defer-turn"; readonly job: CaptureGeneration; readonly at: string }
	| {
			readonly action: "session-pending";
			readonly agentId: string;
			readonly sessionKey: string;
			readonly clear?: { readonly harness: string; readonly project: string };
	  }
	| LiveTurnPlanInput
	| {
			readonly action: "commit-turn";
			readonly job: PreparedLiveCaptureGrant;
			readonly at: string;
			readonly index: LiveIndexTarget & { readonly answered: boolean };
			readonly projection: SessionTranscriptWriteInput;
			readonly turns: readonly TranscriptTurn[];
			readonly exact: boolean;
			readonly present: boolean;
			readonly superseded?: boolean;
			readonly rebuild: TurnRebuild | null;
	  };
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
export function waitingCapturesStatement(input: CaptureCountInput & { readonly olderThan: string }): {
	readonly sql: string;
	readonly args: unknown[];
} {
	const { agentId, olderThan } = input;
	const readable = captureScopeSql(input.readScope, input.author);
	return {
		sql: `SELECT COUNT(*) AS count FROM transcript_capture_jobs WHERE (status IN ('processing', 'deferred') OR (status IN ('pending', 'failed') AND attempts < max_attempts)) AND created_at < ? AND NOT (${LIVE_INDEX_RANGE_SQL}) AND (? IS NULL OR agent_id = ?)${readable.sql}`,
		args: [olderThan, agentId, agentId, ...readable.args],
	};
}
function countWaitingCapturesInDb(db: WriteDb, input: CaptureCountInput & { readonly olderThan: string }): number {
	const statement = waitingCapturesStatement(input);
	return prepareTypedStatement<{ count: number }>(db, statement.sql).get(...statement.args)?.count ?? 0;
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
					   AND NOT EXISTS (SELECT 1 FROM agent_write_fence WHERE agent_id = ?3)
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
				"SELECT EXISTS(SELECT 1 FROM agents WHERE id = ?1 AND archived_at IS NULL) AND NOT EXISTS(SELECT 1 FROM agent_write_fence WHERE agent_id = ?1) AS active, EXISTS(SELECT 1 FROM skill_invocations WHERE agent_id = ?1 AND harness = ?2 AND session_id IN (?3, 'session:' || ?3) AND tool_use_id = ?4) AS duplicate",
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

export type LiveTurnCommitInput = Extract<CaptureTransitionInput, { readonly action: "commit-turn" }>;

export function liveTurnContentDigest(input: LiveTurnCommitInput): string {
	const { index, projection, turns, exact, present, superseded = false, rebuild } = input;
	const { agentId, sessionKey, harness, project, answered } = index;
	const { userId, credential } = projection.author ?? { userId: null, credential: null };
	const words = (list: readonly TranscriptTurn[]) => list.map(({ role, content }) => [role, content]);
	const content = [
		[agentId, sessionKey, harness, project, answered],
		[userId, credential, projection.transcript],
		words(turns),
		[exact, present, superseded],
		rebuild && [words(rebuild.from), words(rebuild.to)],
	];
	return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

function commitLiveTurnInTx(db: WriteDb, input: LiveTurnCommitInput): number {
	const { job, at, index, projection, exact, rebuild } = input;
	const skipped = input.present || input.superseded === true;
	const header = captureHeader(job, at);
	const contentDigest = liveTurnContentDigest(input);
	if (domainParentCall(db, "capture.replayLiveTurn", header, { contentDigest }) !== null) return 0;
	const opened = domainParentCall(db, "capture.openLiveTurn", header, {
		target: index,
		transcript: projection.transcript,
		author: projection.author,
		stores: rebuild !== null || !skipped,
		contentDigest,
	});
	if (opened.dropped) return 0;
	const target = { ...projection, author: opened.author ?? projection.author, project: opened.project };
	const stored = commitLiveTurnRowsInTx(db, {
		...target,
		at,
		capturedAt: opened.capturedAt,
		exact,
		turns: skipped ? [] : input.turns,
		rebuild,
	});
	if (stored === "stage") return LIVE_CAPTURE_REQUIRES_STAGE;
	if (stored === "text") {
		const row = readLegacyTranscriptRow(db, projection.agentId, projection.sessionKey);
		const from = rebuild && canonicalSessionText(rebuild.from);
		const replace = rebuild && from === row?.content ? { from, to: canonicalSessionText(rebuild.to) } : undefined;
		if (
			writeSessionTranscriptRow(db, {
				...target,
				transcript: replace ? "" : projection.transcript,
				append: true,
				...(replace ? { replace } : {}),
				...(replace && row?.completed_at ? { completedAt: row.completed_at } : {}),
			}) !== "written"
		)
			throw new Error("Transcript append did not write a row");
	}
	domainParentCall(db, "capture.commitLiveTurn", header, {
		target: { ...index, project: opened.project },
		contentDigest,
	});
	return 0;
}

export function transitionTranscriptCaptureInTx(
	db: WriteDb,
	input: Exclude<CaptureTransitionInput, LiveTurnPlanInput | WaitingLiveTurnsInput>,
): number {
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
	if (input.action === "settle") throw new Error("Upload settlement requires the native owner");
	if (input.action === "quarantined") return countQuarantinedCapturesInDb(db, input);
	if (input.action === "stuck-sessions") return countStuckLiveTurnSessionsInDb(db, input);
	if (input.action === "waiting") return countWaitingCapturesInDb(db, input);
	if (input.action === "dropped") return countDroppedCapturesInDb(db, input);
	if (input.action === "session-pending") {
		const target = input.clear ? clearTargetInDb(db, input.agentId, input.sessionKey, input.clear) : null;
		return prepareTypedStatement<{ id: string }>(
			db,
			`SELECT id FROM transcript_capture_jobs WHERE agent_id = ? AND session_key IN (?, ?) AND ${LIVE_TURNS_RANGE_SQL} AND ${UNFINISHED_LIVE_TURN_SQL} AND NOT (status = 'processing' AND attempts = 0) LIMIT 1`,
		).get(input.agentId, input.sessionKey, target ?? input.sessionKey)
			? 1
			: 0;
	}
	if (input.action === "mark-in-snapshot")
		return domainParentCall(db, "capture.holdLiveTurns", captureHeader(input.job, new Date().toISOString()), {
			ids: [...input.ids],
		});
	if (input.action === "commit-turn") return commitLiveTurnInTx(db, input);
	throw new Error("Capture settlement requires the native owner");
}
